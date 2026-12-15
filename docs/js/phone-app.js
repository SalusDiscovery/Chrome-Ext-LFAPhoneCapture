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
  const elVideoStage = $('videoStage');
  const elVideo = $('videoEl');
  const elOverlayLayer = $('overlayLayer');
  const elStageCta = $('stageCta');
  const elLivePlot = $('livePlot');
  const elBtnCaptureSend = $('btnCaptureSend');
  const elBtnDebugBurst = $('btnDebugBurst');

  const GUIDE_CYCLE = [
    { value: 'portrait',  label: '⇅ Port' },
    { value: 'landscape', label: '⇄ Land' },
    { value: 'auto',      label: '✦ Auto' }
  ];

  const ZOOM_CYCLE = [2.0, 3.0, 1.0];

  let link = null;
  let camera = null;
  let viewport = null;
  let stream = null;
  let camRunning = false;
  let targetViewZoom = 2.0; // Pure UI viewport zoom (magnifies live feed + overlay via exact SVG viewBox; keeps camera at native 1x & raw ROIs invariant!)
  let torchWanted = false; // Default NO camera light (ambient light avoids coaxial macro specular glare; tap Light to enable)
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

  // 9-frame lossless raw-frame + ResultPacket debug burst recorder
  const DEBUG_TARGET_FRAMES = 9;
  let dbgState = 'idle'; // 'idle' | 'recording' | 'packing' | 'ready'
  let dbgEntries = [];
  let dbgReadyFile = null;
  let dbgReadyUrl = null;
  let dbgReadyFilename = '';
  let dbgResetTimer = null;

  // Single corner message state: temporary alert overrides live strip status for 2.6 s
  let overrideMsgUntil = 0;
  let overrideMsgText = '';
  let overrideMsgKind = ''; // 'ok' | 'track' | 'warn' | ''
  let liveStatusText = 'Ready — start camera';
  let liveStatusKind = '';

  const lfaConfig = {
    registration_mode: 'guide_assisted',
    guide_orientation: 'portrait',
    fiducial_guide_fill_frac: 0.37,
    guide_tick_norm: 0.59,
    guide_tick_len_frac: 0.08,
    guide_roi_along_frac: 0.14,
    guide_roi_perp_frac: 0.06,
    guide_pos_sigma_frac: 0.045,
    fiducial_roi_tighten_frac: 0.45,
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

  function updateDebugButtonUI() {
    if (!elBtnDebugBurst) return;
    elBtnDebugBurst.classList.remove('dbg-rec', 'dbg-pack', 'dbg-ready');
    if (dbgState === 'recording') {
      elBtnDebugBurst.disabled = false;
      elBtnDebugBurst.classList.add('dbg-rec');
      elBtnDebugBurst.textContent = `REC ${dbgEntries.length}/${DEBUG_TARGET_FRAMES}`;
    } else if (dbgState === 'packing') {
      elBtnDebugBurst.disabled = true;
      elBtnDebugBurst.classList.add('dbg-pack');
      elBtnDebugBurst.textContent = 'PACK…';
    } else if (dbgState === 'ready' && dbgReadyFile) {
      elBtnDebugBurst.disabled = false;
      elBtnDebugBurst.classList.add('dbg-ready');
      elBtnDebugBurst.textContent = 'SAVE 9f';
    } else {
      elBtnDebugBurst.disabled = !camRunning;
      elBtnDebugBurst.textContent = '9f DBG';
    }
  }

  function clearDebugReadyAsset() {
    clearTimeout(dbgResetTimer);
    dbgResetTimer = null;
    if (dbgReadyUrl) {
      try { URL.revokeObjectURL(dbgReadyUrl); } catch (_) {}
      dbgReadyUrl = null;
    }
    dbgReadyFile = null;
    dbgReadyFilename = '';
    if (dbgState === 'ready') dbgState = 'idle';
    updateDebugButtonUI();
  }

  function triggerBlobDownload(url, filename) {
    try {
      const a = document.createElement('a');
      a.href = url;
      a.download = filename;
      a.style.display = 'none';
      document.body.appendChild(a);
      a.click();
      setTimeout(() => { try { a.remove(); } catch (_) {} }, 100);
      return true;
    } catch (_) {
      return false;
    }
  }

  async function shareOrDownloadDebugBurst() {
    if (!dbgReadyFile || !dbgReadyUrl) return;
    const filename = dbgReadyFilename;
    const file = dbgReadyFile;
    try {
      if (navigator.share && navigator.canShare && navigator.canShare({ files: [file] })) {
        await navigator.share({
          files: [file],
          title: filename,
          text: 'FIA LFA 9-frame raw debug snapshot'
        });
        showCornerAlert('ok', `Shared ${filename}`, 2400);
        clearDebugReadyAsset();
        return;
      }
    } catch (err) {
      if (err && err.name === 'AbortError') {
        showCornerAlert('track', 'Share canceled — tap SAVE 9f to retry', 2200);
        return;
      }
    }
    triggerBlobDownload(dbgReadyUrl, filename);
    showCornerAlert('ok', `Saved ${filename}`, 2400);
    clearDebugReadyAsset();
  }

  async function finalizeDebugBurst() {
    dbgState = 'packing';
    updateDebugButtonUI();
    showCornerAlert('track', 'Packing 9 raw PNG frames + packets…', 3000);

    // Yield one frame so the PACK… UI updates cleanly before PNG encoding
    await new Promise((r) => requestAnimationFrame(r));

    const captured = dbgEntries.slice();
    dbgEntries = [];

    let camSettings = null;
    let camCaps = null;
    try {
      const track = camera && camera.track ? camera.track : (elVideo.srcObject && elVideo.srcObject.getVideoTracks()[0]);
      if (track) {
        if (typeof track.getSettings === 'function') camSettings = track.getSettings();
        if (typeof track.getCapabilities === 'function') camCaps = track.getCapabilities();
      }
    } catch (_) {}

    const frames = [];
    for (let i = 0; i < captured.length; i++) {
      const item = captured[i];
      let pngUrl = null;
      if (item.canvas && item.canvas.width > 0) {
        pngUrl = item.canvas.toDataURL('image/png');
        // Free backing store immediately
        item.canvas.width = 0;
        item.canvas.height = 0;
      }
      frames.push({
        seq: i,
        captured_ms: item.captured_ms,
        frame_index: item.packet?.meta?.frame_index ?? null,
        timestamp_ms: item.packet?.meta?.timestamp_ms ?? null,
        width: item.width,
        height: item.height,
        image_png_data_url: pngUrl,
        packet: item.packet,
        vectors: item.vectors
      });
    }

    const now = new Date();
    const pad2 = (n) => String(n).padStart(2, '0');
    const stamp = `${now.getFullYear()}${pad2(now.getMonth() + 1)}${pad2(now.getDate())}-${pad2(now.getHours())}${pad2(now.getMinutes())}${pad2(now.getSeconds())}`;
    const filename = `lfa-debug-9f-${stamp}.json`;

    const bundle = {
      schema_version: 'fia-debug-burst-1.0',
      captured_at: now.toISOString(),
      app_version: (window.CHROME_EXT_VERSION && window.CHROME_EXT_VERSION.tag) || 'dev',
      fia_build_id: window.FIA_WASM_BUILD || 'unknown',
      user_agent: navigator.userAgent,
      view_zoom: targetViewZoom,
      camera_zoom: 1.0,
      viewport_mapping: viewport && typeof viewport.getMapping === 'function' ? viewport.getMapping() : null,
      camera_settings: camSettings,
      camera_capabilities: camCaps,
      lfa_config: JSON.parse(JSON.stringify(lfaConfig)),
      frames
    };

    const jsonText = JSON.stringify(bundle);
    const blob = new Blob([jsonText], { type: 'application/json' });
    const sizeMb = (blob.size / (1024 * 1024)).toFixed(1);

    clearDebugReadyAsset();
    dbgReadyFilename = filename;
    dbgReadyUrl = URL.createObjectURL(blob);
    try {
      dbgReadyFile = new File([blob], filename, { type: 'application/json' });
    } catch (_) {
      dbgReadyFile = blob;
    }
    dbgState = 'ready';
    updateDebugButtonUI();

    // Auto-download on desktop/Android; keep SAVE 9f ready for 90s so iOS Safari can AirDrop via user gesture!
    const isIOS = /iPad|iPhone|iPod/.test(navigator.userAgent) ||
                  (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
    if (!isIOS) {
      triggerBlobDownload(dbgReadyUrl, filename);
      showCornerAlert('ok', `Saved ${filename} (${sizeMb} MB) · tap SAVE 9f to share`, 4200);
    } else {
      showCornerAlert('ok', `9f ready (${sizeMb} MB) — tap SAVE 9f to AirDrop/Save`, 6000);
    }
    if (navigator.vibrate) navigator.vibrate([35, 45, 35]);

    dbgResetTimer = setTimeout(() => { clearDebugReadyAsset(); }, 90000);
  }

  function startOrHandleDebugBurstClick() {
    unlockAudio();
    if (dbgState === 'ready' && dbgReadyFile) {
      shareOrDownloadDebugBurst();
      return;
    }
    if (dbgState === 'recording') {
      dbgState = 'idle';
      dbgEntries = [];
      updateDebugButtonUI();
      showCornerAlert('track', 'Debug recording canceled', 1500);
      return;
    }
    if (!camRunning || dbgState === 'packing') return;
    clearDebugReadyAsset();
    dbgEntries = [];
    dbgState = 'recording';
    updateDebugButtonUI();
    showCornerAlert('track', `Recording ${DEBUG_TARGET_FRAMES} raw frames + packets…`, 1800);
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
    viewport = new window.FIAViewport({
      stageEl: elVideoStage,
      videoEl: elVideo,
      overlayContainerEl: elOverlayLayer,
      viewZoom: targetViewZoom
    });
    const bv = encodeURIComponent(window.FIA_WASM_BUILD || String(Date.now()));
    stream = new window.FIAStream({
      workerUrl: `./vendor/fia/js/fia-worker.js?v=${bv}`,
      wasmJsUrl: `./vendor/fia/dist/lfa_computer.js?v=${bv}`,
      config: lfaConfig,
      fps: 15,
      overlayContainerEl: elOverlayLayer,
      viewport,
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
    const missingFids = Array.isArray(st.codes) && st.codes.includes('FIDUCIALS_NOT_FOUND');
    if (glareWarn) {
      const wCode = cal.warning_code ? `${cal.warning_code}: ` : '';
      liveStatusText = `⚠ ${wCode}${cal.warning_message || st.message || 'Glare/clip — tilt slightly'}${devTag}`;
      liveStatusKind = 'warn';
    } else if (missingFids) {
      liveStatusText = `ALIGN 4 FIDUCIALS · N=${bc}/${bt}${devTag}`;
      liveStatusKind = 'track';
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

    // Capture exact raw sampleCanvas frame paired 1:1 with this ResultPacket when debug recording is active
    if (dbgState === 'recording' && stream && stream.sampleCanvas && stream.sampleCanvas.width > 0) {
      const w = stream.sampleCanvas.width;
      const h = stream.sampleCanvas.height;
      const snap = document.createElement('canvas');
      snap.width = w;
      snap.height = h;
      const sctx = snap.getContext('2d');
      if (sctx) sctx.drawImage(stream.sampleCanvas, 0, 0);
      dbgEntries.push({
        captured_ms: Date.now(),
        width: w,
        height: h,
        canvas: snap,
        packet: JSON.parse(JSON.stringify(packet)),
        vectors: serializeFullVectors(vectors)
      });
      updateDebugButtonUI();
      if (dbgEntries.length >= DEBUG_TARGET_FRAMES) {
        finalizeDebugBurst().catch((err) => {
          dbgState = 'idle';
          dbgEntries = [];
          updateDebugButtonUI();
          showCornerAlert('warn', `Debug pack failed: ${err.message || err}`, 3500);
        });
      }
    }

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
        preferredWidth: 1600,
        preferredHeight: 1200,
        facingMode: 'environment'
      });
      if (viewport) viewport.setCameraSource(camera);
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
    if (elBtnZoom) elBtnZoom.textContent = `${targetViewZoom}×`;
  }

  async function applyViewZoom(factor, announce) {
    targetViewZoom = Number(factor) || 2.0;
    updateZoomUI();
    // Pure UI viewport zoom via FIAViewport: keeps camera at native 1x (cameraZoom=1.0) and feeds
    // the exact uncropped 1x raw frame to WASM with ZERO change to raw-pixel guides or search ROIs!
    if (viewport) {
      viewport.setViewZoom(targetViewZoom);
    }
    if (stream && stream.ready && typeof stream.setDigitalZoom === 'function') {
      stream.setDigitalZoom(1.0);
    }
    if (announce) {
      showCornerAlert('track', `View Zoom: ${targetViewZoom}×`, 1400);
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

      // Apply current UI viewZoom (keeps hardware cameraZoom at native 1.0x!)
      if (viewport) viewport.refresh();
      await applyViewZoom(targetViewZoom, false);

      // Auto-turn on camera light (torch) for even, shadow-free LFA illumination when supported!
      if (torchWanted && camera.getTorchSupported()) {
        await camera.setTorch(true);
      }
      updateTorchUI();
      updateDebugButtonUI();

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
    if (dbgState === 'recording') {
      dbgState = 'idle';
      dbgEntries = [];
    }
    updateDebugButtonUI();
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
            // In SmartFiducial mode, keep user's active viewZoom (raw guide scale is invariant to viewZoom!)
            // and turn off coaxial torch if on to avoid macro glare.
            if (lfaConfig.calibration_mode === 'smart_fiducial' && prevCal !== 'smart_fiducial') {
              if (camera && camRunning && camera.torchOn) {
                torchWanted = false;
                camera.setTorch(false).then(updateTorchUI).catch(() => {});
              }
            }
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
      const idx = ZOOM_CYCLE.indexOf(targetViewZoom);
      const next = ZOOM_CYCLE[(idx + 1) % ZOOM_CYCLE.length];
      applyViewZoom(next, true);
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
  if (elBtnDebugBurst) {
    elBtnDebugBurst.addEventListener('click', () => startOrHandleDebugBurstClick());
  }

  // Boot
  (async function boot() {
    if (elPhoneVersionBadge && window.CHROME_EXT_VERSION && window.CHROME_EXT_VERSION.tag) {
      elPhoneVersionBadge.textContent = window.CHROME_EXT_VERSION.tag;
    }
    updateGuideButtonUI();
    updateZoomUI();
    updateDebugButtonUI();
    await initWasm();
    await connectFromUrl();
    updateCaptureButtonState();
  })();
})();
