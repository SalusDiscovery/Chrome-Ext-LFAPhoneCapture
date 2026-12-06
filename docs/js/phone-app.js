/**
 * phone-app.js — On-Phone LFA Reader Controller (docs/index.html)
 *
 * Runs the full C++17 -> WASM LfaComputer directly on the phone's raw camera frames
 * (30-60 FPS, zero video compression loss), pairs over local Wi-Fi WebRTC DataChannel
 * using the QR URL params (?r=<room>&s=<sig>#k=<aesKey>), streams compact live
 * telemetry to the PC Side Panel, and pushes full-resolution capture packets straight
 * to the PC's clipboard when you tap Capture (or press Shift+Space on the PC).
 */
(function() {
  'use strict';

  const P2P = window.FIAP2P;
  const $ = (id) => document.getElementById(id);

  const elLinkBadge = $('linkBadge');
  const elStripBadge = $('stripBadge');
  const elRollingBadge = $('rollingBadge');
  const elToast = $('toast');
  const elCamSelect = $('camSelect');
  const elBtnToggleCam = $('btnToggleCam');
  const elBtnHeroStart = $('btnHeroStart');
  const elBtnPhoto = $('btnPhoto');
  const elPhotoInput = $('photoInput');
  const elVideo = $('videoEl');
  const elPhotoCanvas = $('photoCanvas');
  const elOverlayLayer = $('overlayLayer');
  const elStageCta = $('stageCta');
  const elLivePlot = $('livePlot');
  const elBtnCaptureSend = $('btnCaptureSend');

  let link = null;
  let camera = null;
  let stream = null;
  let camRunning = false;
  let photoMode = false;
  let lastPacket = null;
  let lastVectors = null;
  let lastTelemetryMs = 0;
  let requireLocked = true;
  let audioCtx = null;

  const lfaConfig = {
    registration_mode: 'guide_assisted',
    guide_orientation: 'landscape',
    channel: 'G',
    conjugate_color: 'magenta',
    local_bg_mode: 'warrick',
    rolling_frames: 9,
    rolling_outlier_confidence: 0.99,
    test_offset_mm: -5.5,
    test_search_sigma_mm: 3.15,
    min_peak_mad_mult: 3.5,
    compute_auc: true
  };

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

  let toastTimer = null;
  function showToast(ok, text) {
    elToast.className = `toast show ${ok ? 'toast-ok' : 'toast-warn'}`;
    elToast.textContent = text;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => elToast.classList.remove('show'), 3200);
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
    elBtnCaptureSend.classList.toggle('ready-lock', connected && (isLocked || (photoMode && hasStrip)));
    if (!connected) {
      elBtnCaptureSend.textContent = 'WAITING FOR PC LINK...';
    } else if (!hasStrip) {
      elBtnCaptureSend.textContent = 'ALIGN STRIP IN GUIDE...';
    } else if (isLocked || photoMode) {
      elBtnCaptureSend.textContent = 'CAPTURE → PC CLIPBOARD';
    } else {
      elBtnCaptureSend.textContent = requireLocked ? 'HOLD STEADY TO LOCK...' : 'CAPTURE → PC CLIPBOARD';
    }
  }

  // --- WASM Engine ---
  async function initWasm() {
    stream = new window.FIAStream({
      workerUrl: './vendor/fia/js/fia-worker.js',
      wasmJsUrl: './vendor/fia/dist/lfa_computer.js',
      config: lfaConfig,
      fps: 15,
      overlayContainerEl: elOverlayLayer,
      onResult: handleWasmResult,
      onError: (err) => showToast(false, `WASM error: ${err.message || err}`)
    });
    await stream.init();
    elLivePlot.setOptions({ panels: 1, yMax: 150, asinh: false, asinhCofactor: 5 });
  }

  function handleWasmResult(packet, vectors) {
    lastPacket = packet;
    lastVectors = vectors;

    const st = (packet && packet.status) || {};
    const stateStr = (st.state || 'idle').toLowerCase();
    elStripBadge.textContent = st.ok ? stateStr.toUpperCase() : (st.codes?.[0] || stateStr.toUpperCase());
    elStripBadge.className = 'pill ' + (
      stateStr === 'locked' ? 'pill-p2p' :
      stateStr === 'tracking' ? 'pill-relay' :
      stateStr === 'degraded' ? 'pill-warn' : ''
    );

    const qual = packet?.data?.quality;
    if (qual) {
      const bc = qual.rolling_buffer_count ?? qual.burst_frames ?? 1;
      const bt = qual.rolling_target ?? lfaConfig.rolling_frames;
      const culled = qual.rolling_culled ?? 0;
      elRollingBadge.textContent = `N=${bc}/${bt}${culled > 0 ? ` (-${culled})` : ''}`;
    }

    let liveCrop = null;
    if (packet?.data?.pose?.valid && stream && stream.sampleCanvas && stream.sampleCanvas.width > 0) {
      liveCrop = window.FiaPlot.extractAlignedStripCrop(stream.sampleCanvas, packet);
    }
    elLivePlot.update(packet, vectors, liveCrop);
    updateCaptureButtonState();

    // Stream lightweight live telemetry to PC Side Panel (~4 Hz over P2P, ~1 Hz over Relay)
    if (isLinkReady()) {
      const now = performance.now();
      const interval = link.mode === 'p2p' ? 250 : 1200;
      if (now - lastTelemetryMs >= interval) {
        lastTelemetryMs = now;
        const compactPkt = {
          schema_version: packet.schema_version,
          meta: packet.meta,
          status: packet.status,
          data: packet.data
        };
        const previewVecs = (link.mode === 'p2p' && vectors) ? {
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
      showToast(false, 'Not paired with PC yet — scan the QR code in Chrome Side Panel.');
      return;
    }
    if (!lastPacket || !lastPacket.data || !lastPacket.data.control) {
      playBeep(false);
      showToast(false, 'No LFA strip detected yet.');
      link.send({ type: 'capture_rejected', reason: 'No LFA strip detected on phone.' }).catch(() => {});
      return;
    }
    const mustLock = (typeof forceRequireLocked === 'boolean') ? forceRequireLocked : requireLocked;
    const stateStr = String(lastPacket.status?.state || '').toLowerCase();
    if (mustLock && !photoMode && stateStr !== 'locked') {
      playBeep(false);
      const reason = `Phone strip is ${stateStr.toUpperCase()} — hold steady until LOCKED.`;
      showToast(false, reason);
      link.send({ type: 'capture_rejected', reason }).catch(() => {});
      return;
    }

    let cropDataUrl = null;
    let cropMeta = null;
    if (stream && stream.sampleCanvas && stream.sampleCanvas.width > 0) {
      const crop = window.FiaPlot.extractAlignedStripCrop(stream.sampleCanvas, lastPacket);
      if (crop && crop.canvas) {
        // Compact JPEG for fast P2P transfer & visual QC in PC <fia-lfa-capture>
        cropDataUrl = crop.canvas.toDataURL('image/jpeg', 0.84);
        cropMeta = {
          padLongPx: crop.padLongPx,
          padTransPx: crop.padTransPx,
          stripLengthPx: crop.stripLengthPx,
          stripWidthPx: crop.stripWidthPx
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
      showToast(true, `Sent capture to PC via ${transport === 'p2p' ? 'P2P Wi-Fi' : 'E2E Relay'}...`);
    } catch (e) {
      playBeep(false);
      showToast(false, `Send failed: ${e.message || e}`);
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
        elCamSelect.innerHTML = '<option value="">No camera detected</option>';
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

  async function startCamera() {
    if (!camera) await refreshCameras(false);
    photoMode = false;
    elPhotoCanvas.style.display = 'none';
    elVideo.style.display = 'block';
    elStageCta.style.display = 'none';
    try {
      await camera.start(elCamSelect.value || undefined);
      await refreshCameras(false);
      if (camera.activeDeviceId) elCamSelect.value = camera.activeDeviceId;
      camRunning = true;
      elBtnToggleCam.textContent = 'Stop';
      elBtnToggleCam.classList.remove('btn-primary');
      if (stream && stream.ready) {
        await stream.reset();
        stream.startVideo(elVideo);
      }
    } catch (e) {
      elStageCta.style.display = 'flex';
      showToast(false, `Camera error (HTTPS required on mobile): ${e.message || e}`);
    }
  }

  function stopCamera() {
    if (stream) stream.stopVideo();
    if (camera) camera.stop();
    camRunning = false;
    elBtnToggleCam.textContent = 'Start Cam';
    elBtnToggleCam.classList.add('btn-primary');
    if (!photoMode) elStageCta.style.display = 'flex';
  }

  async function loadPhoto(file) {
    if (!file) return;
    stopCamera();
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = async () => {
      URL.revokeObjectURL(url);
      elPhotoCanvas.width = img.naturalWidth;
      elPhotoCanvas.height = img.naturalHeight;
      elPhotoCanvas.getContext('2d').drawImage(img, 0, 0);
      photoMode = true;
      elVideo.style.display = 'none';
      elPhotoCanvas.style.display = 'block';
      elStageCta.style.display = 'none';
      if (stream && stream.ready) {
        await stream.reset();
        const msg = await stream.analyzeElementOnce(elPhotoCanvas);
        handleWasmResult(msg.packet, msg.vectors);
        showToast(true, 'Photo analyzed! Tap CAPTURE → PC CLIPBOARD.');
      }
    };
    img.src = url;
  }

  // --- P2P Connection from QR URL ---
  async function connectFromUrl() {
    const params = P2P.parsePairingUrl(window.location.href);
    if (!params.roomId) {
      elLinkBadge.textContent = 'NO QR ROOM';
      elLinkBadge.className = 'pill pill-warn';
      showToast(false, 'Open this page by scanning the QR code in the Chrome Side Panel.');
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
          elLinkBadge.className = 'pill pill-p2p';
          showToast(true, 'Paired directly with PC over Wi-Fi!');
        } else if (mode === 'relay') {
          elLinkBadge.textContent = 'E2E RELAY';
          elLinkBadge.className = 'pill pill-relay';
          showToast(true, 'Paired with PC via E2E Encrypted Relay!');
        } else if (mode === 'connecting') {
          elLinkBadge.textContent = 'PAIRING...';
          elLinkBadge.className = 'pill pill-warn';
          if (detail) elBtnCaptureSend.textContent = detail.toUpperCase();
        } else {
          elLinkBadge.textContent = 'OFFLINE';
          elLinkBadge.className = 'pill pill-warn';
          if (detail) showToast(false, detail);
        }
        updateCaptureButtonState();
        if (mode === 'connecting' && detail) {
          elBtnCaptureSend.textContent = detail;
        }
      },
      onMessage: async (msg) => {
        if (!msg || !msg.type) return;
        if (msg.type === 'config_update') {
          if (msg.lfaConfig) {
            Object.assign(lfaConfig, msg.lfaConfig);
            if (stream && stream.ready) {
              await stream.updateConfig(lfaConfig);
              if (photoMode && elPhotoCanvas.width > 0) {
                await stream.reset();
                const res = await stream.analyzeElementOnce(elPhotoCanvas);
                handleWasmResult(res.packet, res.vectors);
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
          showToast(true, `✓ PC Clipboard Ready: ${msg.captureId} (${msg.shortStats})`);
        }
      }
    });
    await link.start();
  }

  // UI Wire-up
  elBtnToggleCam.addEventListener('click', () => (camRunning ? stopCamera() : startCamera()));
  elBtnHeroStart.addEventListener('click', () => startCamera());
  elCamSelect.addEventListener('change', () => { if (camRunning) startCamera(); });
  elBtnPhoto.addEventListener('click', () => elPhotoInput.click());
  elPhotoInput.addEventListener('change', () => {
    if (elPhotoInput.files && elPhotoInput.files[0]) {
      loadPhoto(elPhotoInput.files[0]);
      elPhotoInput.value = '';
    }
  });
  elBtnCaptureSend.addEventListener('click', () => sendCaptureToPc());

  // Boot
  (async function boot() {
    await initWasm();
    await connectFromUrl();
    updateCaptureButtonState();
  })();
})();
