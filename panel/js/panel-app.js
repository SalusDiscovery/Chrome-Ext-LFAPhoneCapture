/**
 * panel-app.js — PC Chrome Side Panel Controller for Chrome-Ext-LFAPhoneCapture.
 *
 * Manages QR pairing, WebRTC P2P DataChannel (+ encrypted relay fallback),
 * live phone telemetry mirror, incoming phone captures -> PC clipboard + spreadsheet toast,
 * PC remote-capture hotkeys, and First-Acquisition Smart Pixel Span checks.
 */
(function() {
  'use strict';

  const SETTINGS_KEY = 'fia_phone_capture_settings_v1';
  const HK = window.FIAHotkeyUtil;
  const FMT = window.LFARowFormatter;
  const P2P = window.FIAP2P;
  const QR = window.FIAQrSvg;
  const isExt = Boolean(typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.id);

  const $ = (id) => document.getElementById(id);
  const elLinkBadge = $('linkBadge');
  const elStripBadge = $('stripBadge');
  const elHotkeyBadge = $('hotkeyBadge');
  const elBtnHotkeyLabel = $('btnHotkeyLabel');
  const elLinkDetail = $('linkDetail');
  const elQrBody = $('qrBody');
  const elQrFrame = $('qrFrame');
  const elBtnToggleQr = $('btnToggleQr');
  const elBtnNewRoom = $('btnNewRoom');
  const elBtnCopyPairUrl = $('btnCopyPairUrl');
  const elBtnOpenLocalSim = $('btnOpenLocalSim');
  const elLivePlot = $('livePlot');
  const elCapturePlot = $('capturePlot');
  const elCaptureBox = $('captureBox');
  const elBtnRemoteCapture = $('btnRemoteCapture');
  const elBtnCopyHeader = $('btnCopyHeader');
  const elChkRequireLocked = $('chkRequireLocked');
  const elChkChime = $('chkChime');
  const elColCountLabel = $('colCountLabel');
  const elToast = $('toastBanner');

  const elSpanAlert = $('spanAlert');
  const elSpanAlertReasons = $('spanAlertReasons');
  const elSpanAlertSuggestion = $('spanAlertSuggestion');
  const elBtnApplySpan = $('btnApplySpan');
  const elBtnIgnoreSpan = $('btnIgnoreSpan');

  const elInPhoneUrl = $('inPhoneUrl');
  const elInSignalServer = $('inSignalServer');
  const elHotkeyPreset = $('hotkeyPresetSelect');
  const elBtnRecordHotkey = $('btnRecordHotkey');
  const elInPxTestSide = $('inPxTestSide');
  const elInPxOtherSide = $('inPxOtherSide');
  const elSelVectorSource = $('selVectorSource');
  const elBtnRearmSpan = $('btnRearmSpan');
  const elSelRollingN = $('selRollingN');
  const elSelEsd = $('selEsd');
  const elSelLocalBg = $('selLocalBg');
  const elSelGuide = $('selGuide');
  const elSelConjugate = $('selConjugate');
  const elInTestOffset = $('inTestOffset');
  const elInTestSigma = $('inTestSigma');
  const elInMadMult = $('inMadMult');

  const elHistoryCount = $('historyCount');
  const elHistoryList = $('historyList');
  const elBtnCopyAll = $('btnCopyAll');
  const elBtnClearHistory = $('btnClearHistory');

  let link = null;
  let roomCreds = null;
  let currentPairingUrl = '';
  let lastLivePacket = null;
  let captureSeq = 0;
  let sessionCaptures = [];
  let spanCheckDone = false;
  let pendingSpanSuggestion = null;
  let recordingHotkey = false;
  let audioCtx = null;
  let pendingRemoteTabId = null;

  const DEFAULT_PHONE_URL = 'https://salusdiscovery.github.io/Chrome-Ext-LFAPhoneCapture/';
  const LEGACY_PLACEHOLDER_URL = 'https://jaywarrick.github.io/Chrome-Ext-LFAPhoneCapture/';

  const ROOM_KEY = 'fia_phone_capture_room_v1';
  const state = {
    phoneBaseUrl: DEFAULT_PHONE_URL,
    signalServer: P2P.DEFAULT_SIGNAL_SERVER,
    hotkey: HK.DEFAULT_HOTKEY,
    pxTestSide: 160,
    pxOtherSide: 50,
    vectorSource: 'smooth',
    requireLocked: true,
    chime: true,
    lfaConfig: {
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
    }
  };

  function playChime(ok) {
    if (!state.chime) return;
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
      if (ok) {
        osc.type = 'sine';
        osc.frequency.setValueAtTime(880, now);
        osc.frequency.setValueAtTime(1175, now + 0.065);
        gain.gain.setValueAtTime(0.09, now);
        gain.gain.exponentialRampToValueAtTime(0.001, now + 0.16);
        osc.start(now);
        osc.stop(now + 0.17);
      } else {
        osc.type = 'triangle';
        osc.frequency.setValueAtTime(240, now);
        osc.frequency.setValueAtTime(190, now + 0.09);
        gain.gain.setValueAtTime(0.11, now);
        gain.gain.exponentialRampToValueAtTime(0.001, now + 0.22);
        osc.start(now);
        osc.stop(now + 0.23);
      }
    } catch (_) {}
  }

  function saveSettings() {
    const payload = {
      phoneBaseUrl: state.phoneBaseUrl,
      signalServer: state.signalServer,
      hotkey: state.hotkey,
      pxTestSide: state.pxTestSide,
      pxOtherSide: state.pxOtherSide,
      vectorSource: state.vectorSource,
      requireLocked: state.requireLocked,
      chime: state.chime,
      lfaConfig: state.lfaConfig
    };
    try { localStorage.setItem(SETTINGS_KEY, JSON.stringify(payload)); } catch (_) {}
    if (isExt && chrome.storage && chrome.storage.local) {
      chrome.storage.local.set({ [SETTINGS_KEY]: payload, [HK.STORAGE_KEY]: state.hotkey });
    }
  }

  function loadSettings() {
    return new Promise((resolve) => {
      const apply = (s) => {
        if (!s) return;
        if (s.phoneBaseUrl && s.phoneBaseUrl !== LEGACY_PLACEHOLDER_URL) state.phoneBaseUrl = s.phoneBaseUrl;
        if (s.signalServer && s.signalServer !== P2P.LEGACY_NTFY_SERVER && s.signalServer !== 'https://ntfy.sh/') {
          state.signalServer = s.signalServer;
        }
        if (s.hotkey) state.hotkey = s.hotkey;
        if (Number.isFinite(s.pxTestSide)) state.pxTestSide = s.pxTestSide;
        if (Number.isFinite(s.pxOtherSide)) state.pxOtherSide = s.pxOtherSide;
        if (s.vectorSource) state.vectorSource = s.vectorSource;
        if (typeof s.requireLocked === 'boolean') state.requireLocked = s.requireLocked;
        if (typeof s.chime === 'boolean') state.chime = s.chime;
        if (s.lfaConfig) {
          Object.assign(state.lfaConfig, s.lfaConfig);
          if (state.lfaConfig.test_search_sigma_mm === 3.15) state.lfaConfig.test_search_sigma_mm = 1.0;
          if (state.lfaConfig.test_offset_mm === -5.5) state.lfaConfig.test_offset_mm = -5.0;
        }
      };
      try {
        const raw = localStorage.getItem(SETTINGS_KEY);
        if (raw) apply(JSON.parse(raw));
      } catch (_) {}
      if (isExt && chrome.storage && chrome.storage.local) {
        chrome.storage.local.get([SETTINGS_KEY, HK.STORAGE_KEY], (res) => {
          if (res && res[SETTINGS_KEY]) apply(res[SETTINGS_KEY]);
          if (res && res[HK.STORAGE_KEY]) state.hotkey = res[HK.STORAGE_KEY];
          resolve();
        });
      } else resolve();
    });
  }

  let toastTimer = null;
  function showToast(ok, text) {
    elToast.className = `toast-banner show ${ok ? 'toast-ok' : 'toast-warn'}`;
    elToast.textContent = text;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => elToast.classList.remove('show'), 3600);
  }

  async function writeClipboardLocal(text, html) {
    const richHtml = html || (text && text.includes('\t') ? FMT.tsvToHtmlTable(text) : '');
    try {
      if (richHtml && navigator.clipboard && navigator.clipboard.write && typeof ClipboardItem !== 'undefined') {
        await navigator.clipboard.write([
          new ClipboardItem({
            'text/html': new Blob([richHtml], { type: 'text/html' }),
            'text/plain': new Blob([text], { type: 'text/plain' })
          })
        ]);
        return true;
      }
      if (navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(text);
        return true;
      }
    } catch (_) {}
    try {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.cssText = 'position:fixed;left:-9999px;top:0;opacity:0;';
      document.body.appendChild(ta);
      ta.focus();
      ta.select();
      const onCopy = (ev) => {
        ev.preventDefault();
        ev.clipboardData.setData('text/plain', text);
        if (richHtml) ev.clipboardData.setData('text/html', richHtml);
      };
      document.addEventListener('copy', onCopy, { once: true });
      const ok = document.execCommand('copy');
      document.removeEventListener('copy', onCopy);
      ta.remove();
      return ok;
    } catch (_) {
      return false;
    }
  }

  function updateColCount() {
    const cols = FMT.buildHeaderColumns(lastLivePacket, {
      pxTestSide: state.pxTestSide,
      pxOtherSide: state.pxOtherSide,
      vectorSource: state.vectorSource
    });
    elColCountLabel.textContent = `${cols.length} cols (${state.pxTestSide}+1+${state.pxOtherSide} px)`;
  }

  function updateHotkeyUI() {
    const lbl = HK.formatHotkeyLabel(state.hotkey);
    elHotkeyBadge.textContent = lbl;
    elBtnHotkeyLabel.textContent = lbl;
    const preset = HK.PRESETS.find((p) => p.label === lbl);
    elHotkeyPreset.value = preset ? preset.id : 'custom';
  }

  function syncInputsFromState() {
    elInPhoneUrl.value = state.phoneBaseUrl;
    elInSignalServer.value = state.signalServer;
    updateHotkeyUI();
    elInPxTestSide.value = String(state.pxTestSide);
    elInPxOtherSide.value = String(state.pxOtherSide);
    elSelVectorSource.value = state.vectorSource;
    elChkRequireLocked.checked = state.requireLocked;
    elChkChime.checked = state.chime;

    const c = state.lfaConfig;
    elSelRollingN.value = String(c.rolling_frames);
    elSelEsd.value = String(c.rolling_outlier_confidence);
    elSelLocalBg.value = c.local_bg_mode;
    elSelGuide.value = c.guide_orientation;
    elSelConjugate.value = c.conjugate_color;
    elInTestOffset.value = String(c.test_offset_mm);
    elInTestSigma.value = String(c.test_search_sigma_mm);
    elInMadMult.value = String(c.min_peak_mad_mult);
    updateColCount();
  }

  function setQrVisible(visible) {
    elQrBody.classList.toggle('collapsed', !visible);
    elBtnToggleQr.textContent = visible ? 'Hide QR' : 'Show QR';
  }

  function renderQr() {
    if (!roomCreds) return;
    currentPairingUrl = P2P.buildPairingUrl(state.phoneBaseUrl, {
      roomId: roomCreds.roomId,
      keyB64: roomCreds.keyB64,
      signalServer: state.signalServer
    });
    try {
      const { svg } = QR.renderSvg(currentPairingUrl, { quietZone: 3 });
      elQrFrame.innerHTML = svg;
    } catch (e) {
      elQrFrame.textContent = `QR Error: ${e.message}`;
    }
  }

  async function dataUrlToCropObject(dataUrl, cropMeta) {
    if (!dataUrl) return null;
    return new Promise((resolve) => {
      const img = new Image();
      img.onload = () => {
        const canvas = document.createElement('canvas');
        canvas.width = img.naturalWidth;
        canvas.height = img.naturalHeight;
        canvas.getContext('2d').drawImage(img, 0, 0);
        resolve(Object.assign({ canvas }, cropMeta || {}));
      };
      img.onerror = () => resolve(null);
      img.src = dataUrl;
    });
  }

  function reconstructFloatVectors(plainVecs) {
    if (!plainVecs) return null;
    const out = {};
    for (const [k, arr] of Object.entries(plainVecs)) {
      if (Array.isArray(arr)) out[k] = new Float32Array(arr);
    }
    return out;
  }

  function saveRoomCreds(creds) {
    try { localStorage.setItem(ROOM_KEY, JSON.stringify(creds)); } catch (_) {}
    if (isExt && chrome.storage && chrome.storage.local) {
      chrome.storage.local.set({ [ROOM_KEY]: creds });
    }
  }

  function loadRoomCreds() {
    return new Promise((resolve) => {
      let found = null;
      try {
        const raw = localStorage.getItem(ROOM_KEY);
        if (raw) found = JSON.parse(raw);
      } catch (_) {}
      if (isExt && chrome.storage && chrome.storage.local) {
        chrome.storage.local.get([ROOM_KEY], (res) => {
          resolve((res && res[ROOM_KEY]) || found);
        });
      } else {
        resolve(found);
      }
    });
  }

  // --- P2P Session Lifecycle ---
  async function startNewPairingSession(forceFresh) {
    if (link) link.close();
    const savedRoom = forceFresh ? null : await loadRoomCreds();
    roomCreds = (savedRoom && savedRoom.roomId && savedRoom.keyB64)
      ? savedRoom
      : P2P.generateRoomCredentials();
    saveRoomCreds(roomCreds);
    renderQr();
    setQrVisible(true);

    link = new P2P.FIAP2PLink({
      role: 'pc',
      roomId: roomCreds.roomId,
      keyB64: roomCreds.keyB64,
      signalServer: state.signalServer,
      onStateChange: (mode, detail) => {
        elLinkDetail.textContent = detail;
        if (mode === 'p2p') {
          elLinkBadge.textContent = 'P2P WI-FI';
          elLinkBadge.className = 'pill pill-p2p';
          elBtnRemoteCapture.disabled = false;
          setQrVisible(false);
          pushConfigToPhone();
          playChime(true);
        } else if (mode === 'relay') {
          elLinkBadge.textContent = 'E2E RELAY';
          elLinkBadge.className = 'pill pill-relay';
          elBtnRemoteCapture.disabled = false;
          setQrVisible(false);
          pushConfigToPhone();
          playChime(true);
        } else if (mode === 'connecting') {
          elLinkBadge.textContent = 'PAIRING...';
          elLinkBadge.className = 'pill pill-warn';
          elBtnRemoteCapture.disabled = true;
        } else {
          elLinkBadge.textContent = 'WAIT QR';
          elLinkBadge.className = 'pill pill-wait';
          elBtnRemoteCapture.disabled = true;
        }
      },
      onMessage: handlePhoneMessage
    });
    await link.start();
  }

  function pushConfigToPhone() {
    if (!link || (link.mode !== 'p2p' && link.mode !== 'relay')) return;
    link.send({
      type: 'config_update',
      lfaConfig: state.lfaConfig,
      requireLocked: state.requireLocked
    }).catch(() => {});
  }

  async function handlePhoneMessage(msg) {
    if (!msg || !msg.type) return;

    if (msg.type === 'live_telemetry' && msg.packet) {
      lastLivePacket = msg.packet;
      const st = msg.packet.status || {};
      const stateStr = (st.state || 'idle').toLowerCase();
      elStripBadge.textContent = st.ok ? stateStr.toUpperCase() : (st.codes?.[0] || stateStr.toUpperCase());
      elStripBadge.className = 'pill ' + (
        stateStr === 'locked' ? 'pill-p2p' :
        stateStr === 'tracking' ? 'pill-relay' :
        stateStr === 'degraded' ? 'pill-warn' : ''
      );
      const vecs = reconstructFloatVectors(msg.vectors);
      const crop = msg.cropDataUrl ? await dataUrlToCropObject(msg.cropDataUrl, msg.cropMeta) : null;
      elLivePlot.update(msg.packet, vecs, crop);
      updateColCount();
      return;
    }

    if (msg.type === 'phone_guide_changed' && msg.guide_orientation) {
      state.lfaConfig.guide_orientation = msg.guide_orientation;
      state.lfaConfig.registration_mode = msg.guide_orientation === 'auto' ? 'auto_strip' : 'guide_assisted';
      elSelGuide.value = msg.guide_orientation;
      saveSettings();
      return;
    }

    if (msg.type === 'capture_rejected') {
      playChime(false);
      const reason = msg.reason || 'Phone strip not LOCKED yet.';
      showToast(false, reason);
      if (isExt) {
        chrome.runtime.sendMessage({
          type: 'FIA_TOAST_TO_TAB',
          tabId: pendingRemoteTabId,
          ok: false,
          text: `⚠ ${reason}`
        }).catch(() => {});
      }
      pendingRemoteTabId = null;
      return;
    }

    if (msg.type === 'capture_payload' && msg.packet) {
      await handleIncomingPhoneCapture(msg);
    }
  }

  async function handleIncomingPhoneCapture(msg) {
    const packet = msg.packet;
    const vectors = reconstructFloatVectors(msg.vectors);
    const crop = msg.cropDataUrl ? await dataUrlToCropObject(msg.cropDataUrl, msg.cropMeta) : null;

    captureSeq++;
    const spanOpts = {
      pxTestSide: state.pxTestSide,
      pxOtherSide: state.pxOtherSide,
      vectorSource: state.vectorSource,
      seqNum: captureSeq
    };
    const rowRes = FMT.formatRowTsv(packet, vectors, spanOpts);
    const headersTsv = FMT.formatHeaderTsv(packet, spanOpts);

    const t = packet.data?.lines?.[0];
    const cVal = packet.data?.control?.signal;
    const shortStats = Number.isFinite(cVal)
      ? `C=${cVal.toFixed(1)}${t ? `, T=${t.signal.toFixed(1)}, T/C=${t.ratio_to_control.toFixed(3)}` : ''}`
      : 'Captured';
    const toastMsg = `✓ Phone captured ${rowRes.captureId} (${shortStats}) — Press Cmd+V, ↓`;

    // Write directly to PC clipboard as dual-MIME (text/html <table> + text/plain TSV)
    // so plain Cmd+V splits cleanly across columns in Google Sheets, Apple Numbers, AND Excel!
    await writeClipboardLocal(rowRes.tsv, rowRes.html);
    if (isExt) {
      chrome.runtime.sendMessage({
        type: 'FIA_CLIPBOARD_AND_TOAST_TO_TAB',
        tabId: pendingRemoteTabId,
        ok: true,
        tsv: rowRes.tsv,
        html: rowRes.html,
        text: toastMsg
      }).catch(() => {});
    }
    pendingRemoteTabId = null;

    // Acknowledge back to phone so phone plays confirmation chime + shows CaptureID
    if (link) {
      link.send({
        type: 'capture_ack',
        captureId: rowRes.captureId,
        shortStats
      }).catch(() => {});
    }

    playChime(true);
    showToast(true, toastMsg);
    elCapturePlot.setResult(packet, crop, null, vectors);

    const entry = {
      id: rowRes.captureId,
      timestamp: rowRes.timestamp,
      packet,
      vectors,
      crop,
      tsv: rowRes.tsv,
      headersTsv,
      shortStats
    };
    sessionCaptures.unshift(entry);
    renderHistory(entry.id);

    // First-Acquisition Smart Span Check
    if (!spanCheckDone) {
      const check = FMT.evaluateSpanSuggestion(packet, vectors, spanOpts);
      if (check.shouldAlert) {
        pendingSpanSuggestion = { check, entry };
        elSpanAlertReasons.innerHTML = check.reasons.map((r) => `<li>${r}</li>`).join('');
        elSpanAlertSuggestion.innerHTML =
          `Suggested bounds for phone zoom (<strong>${check.ppm.toFixed(1)} px/mm</strong>): ` +
          `<strong>Test side = ${check.suggestedTestSide} px</strong>, ` +
          `<strong>Opposite side = ${check.suggestedOtherSide} px</strong>.`;
        elSpanAlert.classList.add('show');
      } else {
        spanCheckDone = true;
      }
    }
  }

  function requestRemoteCapture(tabId) {
    if (!link || (link.mode !== 'p2p' && link.mode !== 'relay')) {
      playChime(false);
      showToast(false, 'No phone paired yet — scan the QR code first.');
      return;
    }
    pendingRemoteTabId = tabId || null;
    link.send({
      type: 'remote_capture_request',
      requireLocked: state.requireLocked
    }).catch(() => {});
  }

  function renderHistory(activeId) {
    elHistoryCount.textContent = String(sessionCaptures.length);
    elBtnCopyAll.disabled = sessionCaptures.length === 0;
    elBtnClearHistory.disabled = sessionCaptures.length === 0;
    if (!sessionCaptures.length) {
      elHistoryList.innerHTML = '<div class="hint" style="text-align:center;padding:8px 0;">Pair your phone and tap Capture to start.</div>';
      return;
    }
    elHistoryList.innerHTML = '';
    for (const item of sessionCaptures) {
      const row = document.createElement('div');
      row.className = 'history-item' + (item.id === activeId ? ' active' : '');
      row.innerHTML = `
        <div class="history-meta">
          <span class="history-id">${item.id}</span>
          <span class="history-vals">${item.shortStats}</span>
        </div>
        <div class="history-btns">
          <button type="button" class="btn btn-sm" data-act="inspect">View</button>
          <button type="button" class="btn btn-sm" data-act="copy">Copy</button>
        </div>
      `;
      row.querySelector('[data-act="inspect"]').addEventListener('click', () => {
        elCapturePlot.setResult(item.packet, item.crop, null, item.vectors);
        elCaptureBox.open = true;
        renderHistory(item.id);
      });
      row.querySelector('[data-act="copy"]').addEventListener('click', async () => {
        await writeClipboardLocal(item.tsv);
        playChime(true);
        showToast(true, `Re-copied ${item.id} — Press Cmd+V, ↓`);
      });
      elHistoryList.appendChild(row);
    }
  }

  // --- UI Events ---
  elBtnToggleQr.addEventListener('click', () => {
    setQrVisible(elQrBody.classList.contains('collapsed'));
  });
  elBtnNewRoom.addEventListener('click', () => startNewPairingSession(true));
  elBtnCopyPairUrl.addEventListener('click', async () => {
    await writeClipboardLocal(currentPairingUrl);
    showToast(true, 'Phone pairing URL copied!');
  });
  elBtnOpenLocalSim.addEventListener('click', () => {
    if (!roomCreds) return;
    const localBase = isExt
      ? chrome.runtime.getURL('docs/index.html')
      : new URL('../docs/index.html', window.location.href).href;
    const localUrl = P2P.buildPairingUrl(localBase, {
      roomId: roomCreds.roomId,
      keyB64: roomCreds.keyB64,
      signalServer: state.signalServer
    });
    window.open(localUrl, '_blank');
  });

  elBtnRemoteCapture.addEventListener('click', () => requestRemoteCapture(null));
  elBtnCopyHeader.addEventListener('click', async () => {
    const hdr = FMT.formatHeaderTsv(lastLivePacket, {
      pxTestSide: state.pxTestSide,
      pxOtherSide: state.pxOtherSide,
      vectorSource: state.vectorSource
    });
    await writeClipboardLocal(hdr);
    playChime(true);
    showToast(true, 'Header row copied! Paste into Row 1 of your spreadsheet.');
  });

  elChkRequireLocked.addEventListener('change', () => {
    state.requireLocked = elChkRequireLocked.checked;
    saveSettings();
    pushConfigToPhone();
  });
  elChkChime.addEventListener('change', () => {
    state.chime = elChkChime.checked;
    saveSettings();
  });

  elBtnApplySpan.addEventListener('click', async () => {
    if (!pendingSpanSuggestion) return;
    const { check, entry } = pendingSpanSuggestion;
    state.pxTestSide = check.suggestedTestSide;
    state.pxOtherSide = check.suggestedOtherSide;
    elInPxTestSide.value = String(state.pxTestSide);
    elInPxOtherSide.value = String(state.pxOtherSide);
    saveSettings();
    updateColCount();

    const reOpts = {
      pxTestSide: state.pxTestSide,
      pxOtherSide: state.pxOtherSide,
      vectorSource: state.vectorSource,
      captureId: entry.id,
      timestamp: entry.timestamp
    };
    const fresh = FMT.formatRowTsv(entry.packet, entry.vectors, reOpts);
    entry.tsv = fresh.tsv;
    entry.headersTsv = FMT.formatHeaderTsv(entry.packet, reOpts);
    await writeClipboardLocal(entry.tsv);
    spanCheckDone = true;
    pendingSpanSuggestion = null;
    elSpanAlert.classList.remove('show');
    playChime(true);
    showToast(true, `Updated span (${state.pxTestSide} / ${state.pxOtherSide} px) & re-copied ${entry.id}!`);
  });
  elBtnIgnoreSpan.addEventListener('click', () => {
    spanCheckDone = true;
    pendingSpanSuggestion = null;
    elSpanAlert.classList.remove('show');
  });

  elInPhoneUrl.addEventListener('change', () => {
    state.phoneBaseUrl = elInPhoneUrl.value.trim() || state.phoneBaseUrl;
    saveSettings();
    renderQr();
  });
  elInSignalServer.addEventListener('change', () => {
    state.signalServer = elInSignalServer.value.trim() || P2P.DEFAULT_SIGNAL_SERVER;
    saveSettings();
    startNewPairingSession();
  });

  // Hotkey picker
  elHotkeyPreset.addEventListener('change', () => {
    const preset = HK.PRESETS.find((p) => p.id === elHotkeyPreset.value);
    if (preset) {
      state.hotkey = preset;
      updateHotkeyUI();
      saveSettings();
      showToast(true, `PC remote hotkey set to ${preset.label}`);
    } else if (elHotkeyPreset.value === 'custom') {
      startRecord();
    }
  });
  function startRecord() {
    recordingHotkey = true;
    elBtnRecordHotkey.textContent = 'Press keys...';
    elBtnRecordHotkey.classList.add('btn-warn');
  }
  elBtnRecordHotkey.addEventListener('click', () => {
    if (recordingHotkey) {
      recordingHotkey = false;
      elBtnRecordHotkey.textContent = 'Record Key';
      elBtnRecordHotkey.classList.remove('btn-warn');
      updateHotkeyUI();
    } else startRecord();
  });
  window.addEventListener('keydown', (ev) => {
    if (recordingHotkey) {
      ev.preventDefault();
      ev.stopPropagation();
      if (ev.code === 'Escape') {
        recordingHotkey = false;
        elBtnRecordHotkey.textContent = 'Record Key';
        elBtnRecordHotkey.classList.remove('btn-warn');
        updateHotkeyUI();
        return;
      }
      const hk = HK.eventToHotkey(ev);
      if (!hk) return;
      state.hotkey = hk;
      recordingHotkey = false;
      elBtnRecordHotkey.textContent = 'Record Key';
      elBtnRecordHotkey.classList.remove('btn-warn');
      updateHotkeyUI();
      saveSettings();
      showToast(true, `Custom hotkey saved: ${hk.label}`);
      return;
    }
    const tag = (document.activeElement && document.activeElement.tagName) || '';
    if (tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA') return;
    if (HK.matchesHotkey(ev, state.hotkey)) {
      ev.preventDefault();
      requestRemoteCapture(null);
    }
  });

  // Pixel span inputs
  const onSpanChange = () => {
    const t = parseInt(elInPxTestSide.value, 10);
    const o = parseInt(elInPxOtherSide.value, 10);
    if (Number.isFinite(t) && t >= 0) state.pxTestSide = t;
    if (Number.isFinite(o) && o >= 0) state.pxOtherSide = o;
    state.vectorSource = elSelVectorSource.value;
    saveSettings();
    updateColCount();
  };
  elInPxTestSide.addEventListener('change', onSpanChange);
  elInPxOtherSide.addEventListener('change', onSpanChange);
  elSelVectorSource.addEventListener('change', onSpanChange);
  elBtnRearmSpan.addEventListener('click', () => {
    spanCheckDone = false;
    showToast(true, 'Span check re-armed for next capture.');
  });

  // Remote LFA config sync
  const onLfaChange = () => {
    state.lfaConfig.rolling_frames = parseInt(elSelRollingN.value, 10) || 9;
    state.lfaConfig.rolling_outlier_confidence = parseFloat(elSelEsd.value) || 0;
    state.lfaConfig.local_bg_mode = elSelLocalBg.value;
    state.lfaConfig.guide_orientation = elSelGuide.value;
    state.lfaConfig.registration_mode = elSelGuide.value === 'auto' ? 'auto_strip' : 'guide_assisted';
    state.lfaConfig.conjugate_color = elSelConjugate.value;
    const off = parseFloat(elInTestOffset.value);
    if (Number.isFinite(off)) state.lfaConfig.test_offset_mm = off;
    const sig = parseFloat(elInTestSigma.value);
    if (Number.isFinite(sig) && sig > 0) state.lfaConfig.test_search_sigma_mm = sig;
    const mad = parseFloat(elInMadMult.value);
    if (Number.isFinite(mad) && mad > 0) state.lfaConfig.min_peak_mad_mult = mad;
    saveSettings();
    pushConfigToPhone();
  };
  for (const el of [elSelRollingN, elSelEsd, elSelLocalBg, elSelGuide, elSelConjugate, elInTestOffset, elInTestSigma, elInMadMult]) {
    el.addEventListener('change', onLfaChange);
  }

  elBtnCopyAll.addEventListener('click', async () => {
    if (!sessionCaptures.length) return;
    const chronological = [...sessionCaptures].reverse();
    const tsvAll = [chronological[0].headersTsv, ...chronological.map((c) => c.tsv)].join('\n');
    await writeClipboardLocal(tsvAll);
    playChime(true);
    showToast(true, `Copied header + ${chronological.length} rows to PC clipboard!`);
  });
  elBtnClearHistory.addEventListener('click', () => {
    sessionCaptures = [];
    renderHistory(null);
  });

  if (isExt && chrome.runtime && chrome.runtime.onMessage) {
    chrome.runtime.onMessage.addListener((msg) => {
      if (msg && msg.type === 'FIA_CAPTURE_TRIGGER') {
        requestRemoteCapture(msg.tabId || null);
      }
    });
  }

  // Boot
  (async function boot() {
    await loadSettings();
    syncInputsFromState();
    saveSettings();
    elLivePlot.setOptions({ panels: 1, yMax: 150, asinh: false, asinhCofactor: 5 });
    elCapturePlot.setOptions({ panels: 1, yMax: 150, asinh: false, asinhCofactor: 5 });
    await startNewPairingSession();
  })();
})();
