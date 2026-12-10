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
  const elPhoneVersionBadge = $('phoneVersionBadge');
  const elVideoCornerMsg = $('videoCornerMsg');
  const elCamSelect = $('camSelect');
  const elBtnGuideToggle = $('btnGuideToggle');
  const elBtnZoom = $('btnZoom');
  const elBtnTorch = $('btnTorch');
  const elBtnToggleCam = $('btnToggleCam');
  const elBtnHeroStart = $('btnHeroStart');
  const elVideo = $('videoEl');
  const elStageZoomWrap = $('stageZoomWrap');
  const elOverlayLayer = $('overlayLayer');
  const elStageCta = $('stageCta');
  const elLivePlot = $('livePlot');
  const elBtnCaptureSend = $('btnCaptureSend');

  const GUIDE_CYCLE = [
    { value: 'portrait',  label: '⇅ Port' },
    { value: 'landscape', label: '⇄ Land' },
    { value: 'auto',      label: '✦ Auto' }
  ];

  const ZOOM_CYCLE = [2.0, 3.0, 1.0];
  const SCREEN_TICK_NORM = 0.68; // Visual Control guide position on screen (68% right in Land, 68% down in Port -> C below T)

  let link = null;
  let camera = null;
  let stream = null;
  let camRunning = false;
  let targetZoom = 2.0; // Pure browser-side 2x pseudo-zoom (native 1x lens -> zero camera switching & zero clipping!)
  let torchWanted = true; // Auto-enable rear camera light for consistent LFA illumination
  let lastPacket = null;
  let lastVectors = null;
  let lastTelemetryMs = 0;
  let requireLocked = true;
  let awaitingAck = false;
  let ackTimeoutTimer = null;
  let audioCtx = null;
  let audioUnlocked = false;
  let sfxAudio = null;
  let wavUrls = null;

  // Single corner message state: temporary alert overrides live strip status for 2.6 s
  let overrideMsgUntil = 0;
  let overrideMsgText = '';
  let overrideMsgKind = ''; // 'ok' | 'track' | 'warn' | ''
  let liveStatusText = 'Ready — start camera';
  let liveStatusKind = '';

  const lfaConfig = {
    registration_mode: 'guide_assisted',
    guide_orientation: 'portrait',
    calibration_mode: 'legacy',
    control_side: 'auto',
    hydration_state: 'wet',
    strip_length_mm: 26.0,
    strip_width_mm: 4.5,
    control_guess_norm_x: 0.66,
    fiducial_rect_l_mm: 25.0,
    fiducial_rect_w_mm: 23.0,
    fiducial_square_mm: 6.0,
    channel: 'G',
    conjugate_color: 'magenta',
    profile_width_ratio: 0.6,
    local_bg_mode: 'warrick',
    rolling_frames: 9,
    rolling_outlier_confidence: 0.99,
    test_offset_mm: -5.0,
    test_min_dist_mm: 3.5,
    test_beta_mode_t: 0.2,
    test_use_beta: true,
    test_search_sigma_mm: 1.5,
    min_peak_mad_mult: 0.0,
    compute_auc: true
  };

  function syncGuideForZoom() {
    const z = Math.max(1.0, Number(targetZoom) || 1.0);
    // Map desired on-screen tick position (SCREEN_TICK_NORM) into full 1x sensor coordinates so the
    // dot and stroke stay visually identical under CSS scale(z) while WASM sees the full uncropped 1x frame!
    lfaConfig.guide_tick_norm = +(0.5 + (SCREEN_TICK_NORM - 0.5) / z).toFixed(4);
    lfaConfig.guide_line_width = +(12.0 / z).toFixed(2);
    lfaConfig.guide_tick_len_frac = +(0.16 / z).toFixed(4);
    lfaConfig.guide_dot_radius = +(24.0 / z).toFixed(2);
    lfaConfig.guide_pos_sigma_frac = +(0.075 / z).toFixed(4);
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
    syncGuideForZoom();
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

  // --- Mobile-Safe Audio Engine (iOS Safari + Android Chrome + Active Camera) ---
  function buildToneWavUrl(notes, sampleRate) {
    const sr = sampleRate || 22050;
    let totalSec = 0;
    for (const n of notes) totalSec = Math.max(totalSec, (n.start || 0) + (n.dur || 0));
    const numSamples = Math.max(1, Math.ceil(totalSec * sr));
    const buf = new ArrayBuffer(44 + numSamples * 2);
    const dv = new DataView(buf);
    const writeStr = (off, s) => { for (let i = 0; i < s.length; i++) dv.setUint8(off + i, s.charCodeAt(i)); };
    writeStr(0, 'RIFF');
    dv.setUint32(4, 36 + numSamples * 2, true);
    writeStr(8, 'WAVE');
    writeStr(12, 'fmt ');
    dv.setUint32(16, 16, true);
    dv.setUint16(20, 1, true);
    dv.setUint16(22, 1, true);
    dv.setUint32(24, sr, true);
    dv.setUint32(28, sr * 2, true);
    dv.setUint16(32, 2, true);
    dv.setUint16(34, 16, true);
    writeStr(36, 'data');
    dv.setUint32(40, numSamples * 2, true);

    for (let i = 0; i < numSamples; i++) {
      const t = i / sr;
      let sample = 0;
      for (const n of notes) {
        const dt = t - (n.start || 0);
        if (dt < 0 || dt > n.dur || !n.freq) continue;
        const env = Math.min(1, dt / 0.008) * Math.exp(-3.2 * (dt / n.dur));
        const base = Math.sin(2 * Math.PI * n.freq * dt);
        const harm = n.bell ? (0.28 * Math.sin(4 * Math.PI * n.freq * dt)) : 0;
        sample += (base + harm) * (n.amp || 0.6) * env;
      }
      const clamped = Math.max(-0.98, Math.min(0.98, sample));
      dv.setInt16(44 + i * 2, Math.round(clamped * 32767), true);
    }
    return URL.createObjectURL(new Blob([buf], { type: 'audio/wav' }));
  }

  function ensureSoundAssets() {
    if (wavUrls) return;
    try {
      wavUrls = {
        silence: buildToneWavUrl([{ freq: 0, start: 0, dur: 0.02, amp: 0 }]),
        inserted: buildToneWavUrl([
          { freq: 880, start: 0.0, dur: 0.11, amp: 0.72, bell: true },
          { freq: 1318.5, start: 0.095, dur: 0.18, amp: 0.80, bell: true }
        ])
      };
      sfxAudio = new Audio();
      sfxAudio.setAttribute('playsinline', '');
      sfxAudio.preload = 'auto';
      sfxAudio.volume = 1.0;
    } catch (_) {}
  }

  function unlockAudio() {
    ensureSoundAssets();
    try {
      if (navigator.audioSession && 'type' in navigator.audioSession) {
        navigator.audioSession.type = 'playback';
      }
    } catch (_) {}
    try {
      const AC = window.AudioContext || window.webkitAudioContext;
      if (AC) {
        if (!audioCtx) audioCtx = new AC();
        if (audioCtx.state === 'suspended') audioCtx.resume().catch(() => {});
        // 1-sample silent WebAudio pulse unlocks iOS Safari AudioContext inside user gesture
        if (!audioUnlocked && audioCtx.state !== 'closed') {
          const b = audioCtx.createBuffer(1, 1, 22050);
          const src = audioCtx.createBufferSource();
          src.buffer = b;
          src.connect(audioCtx.destination);
          src.start(0);
        }
      }
    } catch (_) {}
    if (!audioUnlocked && sfxAudio && wavUrls && wavUrls.silence) {
      try {
        sfxAudio.src = wavUrls.silence;
        const p = sfxAudio.play();
        if (p && typeof p.then === 'function') {
          p.then(() => { audioUnlocked = true; }).catch(() => {});
        } else {
          audioUnlocked = true;
        }
      } catch (_) {}
    }
  }

  async function playWebAudioSuccess() {
    try {
      const AC = window.AudioContext || window.webkitAudioContext;
      if (!AC) return;
      if (!audioCtx) audioCtx = new AC();
      if (audioCtx.state === 'suspended') await audioCtx.resume();
      const now = audioCtx.currentTime;
      const tone = (freq, start, dur, amp) => {
        const osc = audioCtx.createOscillator();
        const gain = audioCtx.createGain();
        osc.type = 'sine';
        osc.frequency.setValueAtTime(freq, now + start);
        gain.gain.setValueAtTime(0.001, now + start);
        gain.gain.linearRampToValueAtTime(amp, now + start + 0.008);
        gain.gain.exponentialRampToValueAtTime(0.001, now + start + dur);
        osc.connect(gain);
        gain.connect(audioCtx.destination);
        osc.start(now + start);
        osc.stop(now + start + dur + 0.01);
      };
      tone(880, 0.0, 0.10, 0.55);
      tone(1318.5, 0.09, 0.17, 0.62);
    } catch (_) {}
  }

  // Single unambiguous round-trip success chime (silence = did not land in sheet)
  function playSuccessChime() {
    ensureSoundAssets();
    if (sfxAudio && wavUrls && wavUrls.inserted) {
      try {
        sfxAudio.pause();
        sfxAudio.src = wavUrls.inserted;
        sfxAudio.currentTime = 0;
        const p = sfxAudio.play();
        if (p && typeof p.catch === 'function') {
          p.catch(() => { playWebAudioSuccess(); });
        }
        return;
      } catch (_) {}
    }
    playWebAudioSuccess();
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
    elBtnCaptureSend.disabled = !connected || !hasStrip || awaitingAck;
    elBtnCaptureSend.classList.toggle('ready-lock', connected && isLocked && !awaitingAck);
    if (awaitingAck) {
      elBtnCaptureSend.textContent = 'SAVING TO SHEET...';
    } else if (!connected) {
      elBtnCaptureSend.textContent = 'WAITING FOR PC LINK...';
    } else if (!hasStrip) {
      elBtnCaptureSend.textContent = 'ALIGN STRIP IN GUIDE...';
    } else if (isLocked) {
      elBtnCaptureSend.textContent = 'CAPTURE → SHEET';
    } else {
      elBtnCaptureSend.textContent = requireLocked ? 'HOLD STEADY TO LOCK...' : 'CAPTURE → SHEET';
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
    const cal = packet?.data?.calibration;
    const devId = packet?.data?.device_id || (cal && cal.device_id) || '';
    const devTag = devId ? ` · #${devId}` : '';
    const glareWarn = Boolean(cal && cal.glare_warning);
    if (glareWarn) {
      liveStatusText = `⚠ ${cal.glare_warning_reason || st.message || 'Glare/clip — tilt slightly'}${devTag}`;
      liveStatusKind = 'warn';
    } else {
      liveStatusText = `${stateLbl} · N=${bc}/${bt}${culled > 0 ? ` (-${culled})` : ''}${devTag}`;
      liveStatusKind = stateStr === 'locked' ? 'ok' : stateStr === 'tracking' ? 'track' : stateStr === 'degraded' ? 'warn' : '';
    }
    renderCornerMsg();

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

  // --- Send Full-Resolution Capture to PC Clipboard / Google Sheets (Round-Trip Confirmed) ---
  async function sendCaptureToPc(forceRequireLocked) {
    unlockAudio();
    if (!isLinkReady()) {
      showCornerAlert('warn', 'Not paired with PC — scan QR in Chrome.');
      return;
    }
    if (!lastPacket || !lastPacket.data || !lastPacket.data.control) {
      showCornerAlert('warn', 'No LFA strip detected yet.');
      link.send({ type: 'capture_rejected', reason: 'No LFA strip detected on phone.' }).catch(() => {});
      return;
    }
    const mustLock = (typeof forceRequireLocked === 'boolean') ? forceRequireLocked : requireLocked;
    const stateStr = String(lastPacket.status?.state || '').toLowerCase();
    if (mustLock && stateStr !== 'locked') {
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
      awaitingAck = true;
      updateCaptureButtonState();
      await link.send(payload);
      clearTimeout(ackTimeoutTimer);
      ackTimeoutTimer = setTimeout(() => {
        if (!awaitingAck) return;
        awaitingAck = false;
        updateCaptureButtonState();
      }, 2000);
    } catch (e) {
      awaitingAck = false;
      clearTimeout(ackTimeoutTimer);
      updateCaptureButtonState();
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
    // Pure browser-side pseudo-zoom: keeps camera at native 1x (zero lens switching!) and
    // feeds the full uncropped 1x frame to WASM so real image data extends past the preview edge!
    if (elStageZoomWrap) {
      elStageZoomWrap.style.transform = targetZoom > 1.01 ? `scale(${targetZoom})` : '';
    }
    syncGuideForZoom();
    if (stream && stream.ready) {
      if (typeof stream.setDigitalZoom === 'function') stream.setDigitalZoom(1.0);
      await stream.updateConfig(lfaConfig);
      await stream.reset();
    }
    if (announce) {
      showCornerAlert('track', `View Zoom: ${targetZoom}×`, 1400);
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
    unlockAudio();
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
      // Re-resume AudioContext in case getUserMedia temporarily paused audio on iOS Safari
      if (audioCtx && audioCtx.state === 'suspended') {
        audioCtx.resume().catch(() => {});
      }
    } catch (e) {
      elStageCta.style.display = 'flex';
      showCornerAlert('warn', `Camera error: ${e.message || e}`, 3500);
    }
  }

  function stopCamera() {
    if (stream) {
      stream.stopVideo();
      stream.reset().catch(() => {});
    }
    if (camera) camera.stop();
    camRunning = false;
    lastPacket = null;
    lastVectors = null;
    if (elOverlayLayer) elOverlayLayer.innerHTML = '';
    elBtnToggleCam.textContent = 'Start';
    elBtnToggleCam.classList.add('btn-primary');
    updateTorchUI();
    updateCaptureButtonState();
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
          if (window.CHROME_EXT_VERSION && window.CHROME_EXT_VERSION.tag) {
            link.send({ type: 'phone_hello_meta', version: window.CHROME_EXT_VERSION.tag }).catch(() => {});
          }
        } else if (mode === 'relay') {
          elLinkBadge.textContent = 'E2E RELAY';
          elLinkBadge.className = 'link-pill pill-relay';
          showCornerAlert('ok', 'Paired via E2E Relay!', 2200);
          if (window.CHROME_EXT_VERSION && window.CHROME_EXT_VERSION.tag) {
            link.send({ type: 'phone_hello_meta', version: window.CHROME_EXT_VERSION.tag }).catch(() => {});
          }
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
            const prevCal = lfaConfig.calibration_mode;
            const prevCtrlSide = lfaConfig.control_side;
            Object.assign(lfaConfig, msg.lfaConfig);
            if (lfaConfig.calibration_mode === 'smart_fiducial') {
              lfaConfig.control_side = 'auto';
            }
            if (lfaConfig.guide_orientation !== 'auto' && Number.isFinite(lfaConfig.test_offset_mm)) {
              lfaConfig.test_offset_mm = -Math.abs(lfaConfig.test_offset_mm);
            }
            // In SmartFiducial mode, the 4 corner fiducial boxes span ~74% of the 1x frame:
            // switch view zoom to 1x so all 4 boxes fit inside the mobile viewport (and avoid coaxial flash glare).
            if (lfaConfig.calibration_mode === 'smart_fiducial' && prevCal !== 'smart_fiducial') {
              if (targetZoom > 1.01) {
                targetZoom = 1.0;
                updateZoomUI();
                if (elStageZoomWrap) elStageZoomWrap.style.transform = '';
                showCornerAlert('track', 'Smart Fiducial · 1× View', 1800);
              }
              if (camera && camRunning && camera.torchOn) {
                torchWanted = false;
                camera.setTorch(false).then(updateTorchUI).catch(() => {});
              }
            }
            syncGuideForZoom();
            updateGuideButtonUI();
            if (stream && stream.ready) {
              await stream.updateConfig(lfaConfig);
              if (lfaConfig.guide_orientation !== prevOrient ||
                  lfaConfig.calibration_mode !== prevCal ||
                  lfaConfig.control_side !== prevCtrlSide) {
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
          awaitingAck = false;
          clearTimeout(ackTimeoutTimer);
          updateCaptureButtonState();
          if (msg.inserted) {
            playSuccessChime();
            if (navigator.vibrate) navigator.vibrate(45);
            const cellInfo = msg.startCell
              ? `${msg.startCell}${msg.nextCell && msg.nextCell !== msg.startCell ? '→' + msg.nextCell : ''}`
              : 'Sheet';
            const devPrefix = msg.deviceId ? `#${msg.deviceId} ` : '';
            showCornerAlert('ok', `✓ Saved ${devPrefix}(${cellInfo})`, 2200);
          } else {
            const why = msg.reason ? ` (${msg.reason})` : '';
            showCornerAlert('warn', `Not inserted${why}`, 2600);
          }
        }
      }
    });
    await link.start();
  }

  // Unlock audio on the very first tap anywhere on the phone page (iOS Safari / Android Chrome requirement)
  const onFirstGesture = () => { unlockAudio(); };
  window.addEventListener('pointerdown', onFirstGesture, { capture: true, passive: true });
  window.addEventListener('touchstart', onFirstGesture, { capture: true, passive: true });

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
    if (elPhoneVersionBadge && window.CHROME_EXT_VERSION && window.CHROME_EXT_VERSION.tag) {
      elPhoneVersionBadge.textContent = window.CHROME_EXT_VERSION.tag;
    }
    syncGuideForZoom();
    if (elStageZoomWrap && targetZoom > 1.01) {
      elStageZoomWrap.style.transform = `scale(${targetZoom})`;
    }
    updateGuideButtonUI();
    updateZoomUI();
    await initWasm();
    await connectFromUrl();
    updateCaptureButtonState();
  })();
})();
