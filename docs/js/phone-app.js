/**
 * phone-app.js — On-Phone LFA Reader Controller (docs/index.html)
 *
 * Fixed-height jitter-free mobile layout with a single overlaid corner status/message
 * badge inside the video frame, direct Landscape/Portrait/Auto guide toggle, on-phone
 * fia WASM execution, and P2P DataChannel / E2E Relay capture push to PC clipboard.
 */
(function() {
  'use strict';

  const P2P = window.FIAP2P;
  const $ = (id) => document.getElementById(id);

  const elLinkBadge = $('linkBadge');
  const elVideoCornerMsg = $('videoCornerMsg');
  const elCamSelect = $('camSelect');
  const elBtnGuideToggle = $('btnGuideToggle');
  const elBtnZoom = $('btnZoom');
  const elBtnTorch = $('btnTorch');
  const elBtnToggleCam = $('btnToggleCam');
  const elBtnHeroStart = $('btnHeroStart');
  const elVideo = $('videoEl');
  const elZoomCanvas = $('zoomCanvas');
  const zoomCtx = elZoomCanvas ? elZoomCanvas.getContext('2d') : null;
  const elOverlayLayer = $('overlayLayer');
  const elStageCta = $('stageCta');
  const elLivePlot = $('livePlot');
  const elBtnCaptureSend = $('btnCaptureSend');

  const GUIDE_CYCLE = [
    { value: 'landscape', label: '⇄ Land' },
    { value: 'portrait',  label: '⇅ Port' },
    { value: 'auto',      label: '✦ Auto' }
  ];

  const ZOOM_CYCLE = [2.0, 3.0, 1.0];

  let link = null;
  let camera = null;
  let stream = null;
  let camRunning = false;
  let targetZoom = 2.0; // Default 2x zoom removes background clutter & eases guide alignment
  let activeDigitalZoom = 1.0;
  let torchWanted = true; // Auto-enable rear camera light for consistent LFA illumination
  let lastPacket = null;
  let lastVectors = null;
  let lastTelemetryMs = 0;
  let requireLocked = true;
  let audioCtx = null;

  // Single corner message state: temporary alert overrides live strip status for 2.6 s
  let overrideMsgUntil = 0;
  let overrideMsgText = '';
  let overrideMsgKind = ''; // 'ok' | 'track' | 'warn' | ''
  let liveStatusText = 'Ready — start camera';
  let liveStatusKind = '';

  const lfaConfig = {
    registration_mode: 'guide_assisted',
    guide_orientation: 'landscape',
    channel: 'G',
    conjugate_color: 'magenta',
    local_bg_mode: 'warrick',
    rolling_frames: 9,
    rolling_outlier_confidence: 0.99,
    test_offset_mm: -5.0,
    test_min_dist_mm: 3.5,
    test_beta_mode_t: 0.2,
    test_use_beta: true,
    test_search_sigma_mm: 1.0,
    min_peak_mad_mult: 3.5,
    compute_auc: true
  };

  function setZoomCanvasVisible(show) {
    if (!elZoomCanvas) return;
    elZoomCanvas.hidden = !show;
    elZoomCanvas.style.display = show ? 'block' : 'none';
  }

  function renderCornerMsg() {
    const useOverride = Date.now() < overrideMsgUntil && overrideMsgText;
    const text = useOverride ? overrideMsgText : liveStatusText;
    const kind = useOverride ? overrideMsgKind : liveStatusKind;
    elVideoCornerMsg.textContent = text;
    elVideoCornerMsg.className = 'video-corner-msg' + (kind ? ` msg-${kind}` : '');
  }

  let overrideTimer = null;
  function showCornerAlert(kind, text, durationMs) {
    overrideMsgText = text;
    overrideMsgKind = kind;
    overrideMsgUntil = Date.now() + (durationMs || 2600);
    renderCornerMsg();
    clearTimeout(overrideTimer);
    overrideTimer = setTimeout(() => {
      overrideMsgUntil = 0;
      renderCornerMsg();
    }, durationMs || 2600);
  }

  function updateGuideButtonUI() {
    const item = GUIDE_CYCLE.find((g) => g.value === lfaConfig.guide_orientation) || GUIDE_CYCLE[0];
    elBtnGuideToggle.textContent = item.label;
  }

  async function applyGuideOrientation(orient, notifyPc) {
    lfaConfig.guide_orientation = orient;
    lfaConfig.registration_mode = orient === 'auto' ? 'auto_strip' : 'guide_assisted';
    updateGuideButtonUI();
    if (stream && stream.ready) {
      await stream.updateConfig(lfaConfig);
      await stream.reset();
    }
    showCornerAlert('track', `Guide: ${orient.toUpperCase()}`, 1400);
    if (notifyPc && isLinkReady()) {
      link.send({ type: 'phone_guide_changed', guide_orientation: orient }).catch(() => {});
    }
  }

  function playBeep(ok) {
    try {
      const AC = window.AudioContext || window.webkitAudioContext;
      if (!AC) return;
      if (!audioCtx) audioCtx = new AC();
      if (audioCtx.state === 'suspended') audioCtx.resume();
      const now = audioCtx.currentTime;
      const osc = audioCtx.createOscillator();
      const gain = audioCtx.createGain();
      osc.connect(gain);
      gain.connect(audioCtx.destination);
      osc.type = ok ? 'sine' : 'triangle';
      osc.frequency.setValueAtTime(ok ? 980 : 220, now);
      if (ok) osc.frequency.setValueAtTime(1320, now + 0.06);
      gain.gain.setValueAtTime(0.1, now);
      gain.gain.exponentialRampToValueAtTime(0.001, now + 0.16);
      osc.start(now);
      osc.stop(now + 0.17);
    } catch (_) {}
  }

  function downsampleArray(typedArr, maxPts) {
    if (!typedArr || !typedArr.length) return [];
    const n = typedArr.length;
    if (n <= maxPts) return Array.from(typedArr, (v) => Math.round(v * 100) / 100);
    const out = new Array(maxPts);
    for (let i = 0; i < maxPts; i++) {
      const idx = Math.round((i * (n - 1)) / (maxPts - 1));
      out[i] = Math.round(typedArr[idx] * 100) / 100;
    }
    return out;
  }

  function serializeFullVectors(vecs) {
    if (!vecs) return null;
    const out = {};
    for (const key of ['x_mm', 'smooth', 'sig_rel', 'raw', 'bg']) {
      if (vecs[key] && vecs[key].length) {
        out[key] = Array.from(vecs[key], (v) => Math.round(v * 1000) / 1000);
      }
    }
    return out;
  }

  function isLinkReady() {
    return Boolean(link && (link.mode === 'p2p' || link.mode === 'relay'));
  }

  function updateCaptureButtonState() {
    const connected = isLinkReady();
    const hasStrip = Boolean(lastPacket && lastPacket.data && lastPacket.data.control);
    const isLocked = Boolean(lastPacket && lastPacket.status && String(lastPacket.status.state || '').toLowerCase() === 'locked');
    elBtnCaptureSend.disabled = !connected || !hasStrip;
    elBtnCaptureSend.classList.toggle('ready-lock', connected && isLocked);
    if (!connected) {
      elBtnCaptureSend.textContent = 'WAITING FOR PC LINK...';
    } else if (!hasStrip) {
      elBtnCaptureSend.textContent = 'ALIGN STRIP IN GUIDE...';
    } else if (isLocked) {
      elBtnCaptureSend.textContent = 'CAPTURE → PC CLIPBOARD';
    } else {
      elBtnCaptureSend.textContent = requireLocked ? 'HOLD STEADY TO LOCK...' : 'CAPTURE → PC CLIPBOARD';
    }
  }

  // --- WASM Engine ---
  async function initWasm() {
    const bv = encodeURIComponent(window.FIA_WASM_BUILD || String(Date.now()));
    stream = new window.FIAStream({
      workerUrl: `./vendor/fia/js/fia-worker.js?v=${bv}`,
      wasmJsUrl: `./vendor/fia/dist/lfa_computer.js?v=${bv}`,
      config: lfaConfig,
      fps: 15,
      overlayContainerEl: elOverlayLayer,
      onResult: handleWasmResult,
      onError: (err) => showCornerAlert('warn', `WASM error: ${err.message || err}`)
    });
    await stream.init();
    elLivePlot.setOptions({ panels: 1, yMax: 150, asinh: false, asinhCofactor: 5 });
  }

  function handleWasmResult(packet, vectors) {
    lastPacket = packet;
    lastVectors = vectors;

    const st = (packet && packet.status) || {};
    const stateStr = (st.state || 'idle').toLowerCase();
    const qual = packet?.data?.quality;
    const bc = qual ? (qual.rolling_buffer_count ?? qual.burst_frames ?? 1) : 0;
    const bt = qual ? (qual.rolling_target ?? lfaConfig.rolling_frames) : lfaConfig.rolling_frames;
    const culled = qual ? (qual.rolling_culled ?? 0) : 0;

    const stateLbl = st.ok ? stateStr.toUpperCase() : (st.codes?.[0] || stateStr.toUpperCase());
    liveStatusText = `${stateLbl} · N=${bc}/${bt}${culled > 0 ? ` (-${culled})` : ''}`;
    liveStatusKind = stateStr === 'locked' ? 'ok' : stateStr === 'tracking' ? 'track' : stateStr === 'degraded' ? 'warn' : '';
    renderCornerMsg();

    // If digital center-crop zoom fallback is active, mirror exact cropped frame onto zoomCanvas
    // so display pixels align 1:1 with the SVG guide & strip box overlays.
    if (activeDigitalZoom > 1.01 && elZoomCanvas && zoomCtx && stream && stream.sampleCanvas && stream.sampleCanvas.width > 0) {
      if (elZoomCanvas.width !== stream.sampleCanvas.width || elZoomCanvas.height !== stream.sampleCanvas.height) {
        elZoomCanvas.width = stream.sampleCanvas.width;
        elZoomCanvas.height = stream.sampleCanvas.height;
      }
      zoomCtx.drawImage(stream.sampleCanvas, 0, 0);
      setZoomCanvasVisible(true);
    } else {
      setZoomCanvasVisible(false);
    }

    let liveCrop = null;
    if (packet?.data?.pose?.valid && stream && stream.sampleCanvas && stream.sampleCanvas.width > 0) {
      liveCrop = window.FiaPlot.extractAlignedStripCrop(stream.sampleCanvas, packet);
    }
    elLivePlot.update(packet, vectors, liveCrop);
    updateCaptureButtonState();

    // Stream lightweight live telemetry to PC Side Panel (~4 Hz over P2P, ~1.2 Hz over MQTT WSS relay;
    // skip continuous telemetry over legacy HTTP ntfy relay to avoid 429 rate limits).
    if (isLinkReady() && (link.mode === 'p2p' || link._useMqtt())) {
      const now = performance.now();
      const interval = link.mode === 'p2p' ? 250 : 800;
      if (now - lastTelemetryMs >= interval) {
        lastTelemetryMs = now;
        const compactPkt = {
          schema_version: packet.schema_version,
          meta: packet.meta,
          status: packet.status,
          data: packet.data
        };
        const previewVecs = vectors ? {
          x_mm: downsampleArray(vectors.x_mm, 120),
          sig_rel: downsampleArray(vectors.sig_rel, 120),
          smooth: downsampleArray(vectors.smooth, 120)
        } : null;
        link.send({
          type: 'live_telemetry',
          packet: compactPkt,
          vectors: previewVecs
        }).catch(() => {});
      }
    }
  }

  // --- Send Full-Resolution Capture to PC Clipboard ---
  async function sendCaptureToPc(forceRequireLocked) {
    if (!isLinkReady()) {
      playBeep(false);
      showCornerAlert('warn', 'Not paired with PC — scan QR in Chrome.');
      return;
    }
    if (!lastPacket || !lastPacket.data || !lastPacket.data.control) {
      playBeep(false);
      showCornerAlert('warn', 'No LFA strip detected yet.');
      link.send({ type: 'capture_rejected', reason: 'No LFA strip detected on phone.' }).catch(() => {});
      return;
    }
    const mustLock = (typeof forceRequireLocked === 'boolean') ? forceRequireLocked : requireLocked;
    const stateStr = String(lastPacket.status?.state || '').toLowerCase();
    if (mustLock && stateStr !== 'locked') {
      playBeep(false);
      const reason = `Strip ${stateStr.toUpperCase()} — hold steady to LOCK.`;
      showCornerAlert('warn', reason);
      link.send({ type: 'capture_rejected', reason }).catch(() => {});
      return;
    }

    let cropDataUrl = null;
    let cropMeta = null;
    if (stream && stream.sampleCanvas && stream.sampleCanvas.width > 0) {
      const crop = window.FiaPlot.extractAlignedStripCrop(stream.sampleCanvas, lastPacket);
      if (crop && crop.canvas) {
        cropDataUrl = crop.canvas.toDataURL('image/jpeg', 0.84);
        cropMeta = {
          padLongPx: crop.padLongPx,
          padTransPx: crop.padTransPx,
          stripLengthPx: crop.stripLengthPx,
          stripWidthPx: crop.stripWidthPx,
          totalLengthPx: crop.totalLengthPx,
          totalWidthPx: crop.totalWidthPx,
          ctrlCropX: crop.ctrlCropX,
          pxPerMm: crop.pxPerMm
        };
      }
    }

    const payload = {
      type: 'capture_payload',
      packet: {
        schema_version: lastPacket.schema_version,
        meta: lastPacket.meta,
        status: lastPacket.status,
        data: lastPacket.data
      },
      vectors: serializeFullVectors(lastVectors),
      cropDataUrl,
      cropMeta
    };

    try {
      const transport = await link.send(payload);
      if (navigator.vibrate) navigator.vibrate(35);
      playBeep(true);
      showCornerAlert('ok', `Sent via ${transport === 'p2p' ? 'P2P Wi-Fi' : 'E2E Relay'}...`, 2000);
    } catch (e) {
      playBeep(false);
      showCornerAlert('warn', `Send failed: ${e.message || e}`);
    }
  }

  // --- Camera & Photo Controls ---
  async function refreshCameras(probe) {
    if (!camera) {
      camera = new window.FIACameraSource(elVideo, {
        preferredWidth: 1280,
        preferredHeight: 960,
        facingMode: 'environment'
      });
    }
    try {
      const devs = await camera.listDevices(probe);
      elCamSelect.innerHTML = '';
      if (!devs.length) {
        elCamSelect.innerHTML = '<option value="">No camera</option>';
        return;
      }
      let rearIdx = -1;
      devs.forEach((d, i) => {
        const opt = document.createElement('option');
        opt.value = d.deviceId;
        opt.textContent = d.label || `Camera ${i + 1}`;
        if (/back|rear|environment/i.test(opt.textContent) && rearIdx === -1) rearIdx = i;
        elCamSelect.appendChild(opt);
      });
      if (rearIdx >= 0) elCamSelect.selectedIndex = rearIdx;
    } catch (_) {}
  }

  function updateZoomUI() {
    if (elBtnZoom) elBtnZoom.textContent = `${targetZoom}×`;
  }

  async function applyZoom(factor, announce) {
    targetZoom = Number(factor) || 2.0;
    updateZoomUI();
    activeDigitalZoom = 1.0;
    if (camera && camRunning) {
      let hwApplied = 1.0;
      const hwRes = await camera.setZoom(targetZoom);
      if (hwRes && hwRes.ok && hwRes.applied > 1.01) {
        hwApplied = hwRes.applied;
      }
      // If hardware zoom isn't available (or maxed out below targetZoom), apply exact center-crop digital zoom
      const rem = targetZoom / Math.max(1.0, hwApplied);
      activeDigitalZoom = rem > 1.05 ? Math.min(4.0, rem) : 1.0;
    }
    if (stream && typeof stream.setDigitalZoom === 'function') {
      stream.setDigitalZoom(activeDigitalZoom);
    }
    if (activeDigitalZoom <= 1.01) {
      setZoomCanvasVisible(false);
    }
    if (announce) {
      const modeLbl = activeDigitalZoom > 1.01 ? 'digital' : 'optical';
      showCornerAlert('track', `Zoom: ${targetZoom}× (${modeLbl})`, 1400);
    }
  }

  function updateTorchUI() {
    const supported = Boolean(camera && camRunning && camera.getTorchSupported());
    elBtnTorch.disabled = !supported;
    const on = Boolean(supported && camera.torchOn);
    elBtnTorch.classList.toggle('torch-on', on);
    elBtnTorch.textContent = on ? 'Light On' : 'Light';
  }

  async function startCamera() {
    if (!camera) await refreshCameras(false);
    elStageCta.style.display = 'none';
    try {
      await camera.start(elCamSelect.value || undefined);
      await refreshCameras(false);
      if (camera.activeDeviceId) elCamSelect.value = camera.activeDeviceId;
      camRunning = true;
      elBtnToggleCam.textContent = 'Stop';
      elBtnToggleCam.classList.remove('btn-primary');

      // Auto-apply default 2x zoom (native hardware zoom if supported, else lossless center-crop digital zoom)
      await applyZoom(targetZoom, false);

      // Auto-turn on camera light (torch) for even, shadow-free LFA illumination when supported!
      if (torchWanted && camera.getTorchSupported()) {
        await camera.setTorch(true);
      }
      updateTorchUI();

      if (stream && stream.ready) {
        await stream.reset();
        stream.startVideo(elVideo);
      }
    } catch (e) {
      elStageCta.style.display = 'flex';
      showCornerAlert('warn', `Camera error: ${e.message || e}`, 3500);
    }
  }

  function stopCamera() {
    if (stream) stream.stopVideo();
    if (camera) camera.stop();
    camRunning = false;
    elBtnToggleCam.textContent = 'Start';
    elBtnToggleCam.classList.add('btn-primary');
    setZoomCanvasVisible(false);
    activeDigitalZoom = 1.0;
    if (stream && typeof stream.setDigitalZoom === 'function') stream.setDigitalZoom(1.0);
    updateTorchUI();
    elStageCta.style.display = 'flex';
  }

  // --- P2P Connection from QR URL ---
  async function connectFromUrl() {
    const params = P2P.parsePairingUrl(window.location.href);
    if (!params.roomId) {
      elLinkBadge.textContent = 'NO QR';
      elLinkBadge.className = 'link-pill pill-warn';
      showCornerAlert('warn', 'Scan the QR code in Chrome Side Panel.', 5000);
      return;
    }

    link = new P2P.FIAP2PLink({
      role: 'phone',
      roomId: params.roomId,
      keyB64: params.keyB64,
      signalServer: params.signalServer,
      onStateChange: (mode, detail) => {
        if (mode === 'p2p') {
          elLinkBadge.textContent = 'P2P WI-FI';
          elLinkBadge.className = 'link-pill pill-p2p';
          showCornerAlert('ok', 'Paired over local Wi-Fi!', 2200);
        } else if (mode === 'relay') {
          elLinkBadge.textContent = 'E2E RELAY';
          elLinkBadge.className = 'link-pill pill-relay';
          showCornerAlert('ok', 'Paired via E2E Relay!', 2200);
        } else if (mode === 'connecting') {
          elLinkBadge.textContent = 'PAIRING';
          elLinkBadge.className = 'link-pill pill-warn';
          if (detail) showCornerAlert('track', detail, 2400);
        } else {
          elLinkBadge.textContent = 'OFFLINE';
          elLinkBadge.className = 'link-pill pill-warn';
          if (detail) showCornerAlert('warn', detail, 3000);
        }
        updateCaptureButtonState();
      },
      onMessage: async (msg) => {
        if (!msg || !msg.type) return;
        if (msg.type === 'config_update') {
          if (msg.lfaConfig) {
            const prevOrient = lfaConfig.guide_orientation;
            Object.assign(lfaConfig, msg.lfaConfig);
            if (lfaConfig.guide_orientation !== 'auto' && Number.isFinite(lfaConfig.test_offset_mm)) {
              lfaConfig.test_offset_mm = -Math.abs(lfaConfig.test_offset_mm);
            }
            updateGuideButtonUI();
            if (stream && stream.ready) {
              await stream.updateConfig(lfaConfig);
              if (lfaConfig.guide_orientation !== prevOrient) {
                await stream.reset();
              }
            }
          }
          if (typeof msg.requireLocked === 'boolean') {
            requireLocked = msg.requireLocked;
            updateCaptureButtonState();
          }
        } else if (msg.type === 'remote_capture_request') {
          await sendCaptureToPc(msg.requireLocked);
        } else if (msg.type === 'capture_ack') {
          showCornerAlert('ok', `✓ Copied ${msg.captureId} (${msg.shortStats})`, 3000);
        }
      }
    });
    await link.start();
  }

  // UI Wire-up
  elBtnGuideToggle.addEventListener('click', () => {
    const idx = GUIDE_CYCLE.findIndex((g) => g.value === lfaConfig.guide_orientation);
    const next = GUIDE_CYCLE[(idx + 1) % GUIDE_CYCLE.length];
    applyGuideOrientation(next.value, true);
  });
  if (elBtnZoom) {
    elBtnZoom.addEventListener('click', () => {
      const idx = ZOOM_CYCLE.indexOf(targetZoom);
      const next = ZOOM_CYCLE[(idx + 1) % ZOOM_CYCLE.length];
      applyZoom(next, true);
    });
  }
  elBtnTorch.addEventListener('click', async () => {
    if (!camera || !camRunning) return;
    torchWanted = !camera.torchOn;
    const ok = await camera.setTorch(torchWanted);
    updateTorchUI();
    showCornerAlert(ok ? 'ok' : 'warn', ok ? (camera.torchOn ? 'Camera light ON' : 'Camera light OFF') : 'Torch not supported on this browser', 1400);
  });
  elBtnToggleCam.addEventListener('click', () => (camRunning ? stopCamera() : startCamera()));
  elBtnHeroStart.addEventListener('click', () => startCamera());
  elCamSelect.addEventListener('change', () => { if (camRunning) startCamera(); });
  elBtnCaptureSend.addEventListener('click', () => sendCaptureToPc());

  // Boot
  (async function boot() {
    setZoomCanvasVisible(false);
    updateGuideButtonUI();
    updateZoomUI();
    await initWasm();
    await connectFromUrl();
    updateCaptureButtonState();
  })();
})();
