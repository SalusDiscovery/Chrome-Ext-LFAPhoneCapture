/**
 * panel-app.js — Focused PC Chrome Side Panel Controller for Chrome-Ext-LFAPhoneCapture.
 *
 * Primary workflow above the fold:
 *   - Connection indicator & QR pairing
 *   - Remote capture button + global spreadsheet quick-key
 *   - Persistent "Last Copied" notification card (timestamp, KPIs, thumbnail, sparkline)
 * Below:
 *   - Clean linear categorized settings synced live to the paired phone.
 */
(function() {
  'use strict';

  const SETTINGS_KEY = 'fia_phone_capture_settings_v1';
  const ROOM_KEY = 'fia_phone_capture_room_v1';
  const DEFAULT_PHONE_URL = 'https://salusdiscovery.github.io/Chrome-Ext-LFAPhoneCapture/';
  const LEGACY_PLACEHOLDER_URL = 'https://jaywarrick.github.io/Chrome-Ext-LFAPhoneCapture/';

  const HK = window.FIAHotkeyUtil;
  const FMT = window.LFARowFormatter;
  const RE1D = window.LFAReanalyze1D;
  const P2P = window.FIAP2P;
  const PM = window.FIAPresetManager;
  const QR = window.FIAQrSvg;
  const isExt = Boolean(typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.id);

  const $ = (id) => document.getElementById(id);

  // Header & QR
  const elBrandDot = $('brandDot');
  const elExtVersionBadge = $('extVersionBadge');
  const elLinkBadge = $('linkBadge');
  const elStripBadge = $('stripBadge');
  const elLinkDetail = $('linkDetail');
  const elQrBody = $('qrBody');
  const elQrFrame = $('qrFrame');
  const elBtnToggleQr = $('btnToggleQr');
  const elBtnNewRoom = $('btnNewRoom');
  const elBtnCopyPairUrl = $('btnCopyPairUrl');

  // Remote capture, sheet plotter & toast
  const elBtnRemoteCapture = $('btnRemoteCapture');
  const elBtnPlotRow = $('btnPlotRow');
  const elEmptyHotkeyLabel = $('emptyHotkeyLabel');
  const elToast = $('toastBanner');

  const elSheetPlotCard = $('sheetPlotCard');
  const elSheetPlotTitle = $('sheetPlotTitle');
  const elSheetPlotMeta = $('sheetPlotMeta');
  const elBtnSheetAsinh = $('btnSheetAsinh');
  const elSheetRowPlot = $('sheetRowPlot');
  const elReanalyzeWinBadge = $('reanalyzeWinBadge');
  const elReAlsLambda = $('reAlsLambda');
  const elReAlsLogP = $('reAlsLogP');
  const elReLocalLambda = $('reLocalLambda');
  const elRePeakSmooth = $('rePeakSmooth');
  const elReAdaptiveWin = $('reAdaptiveWin');
  const elReGainPct = $('reGainPct');
  const elRePeakWinMult = $('rePeakWinMult');
  const elBtnApplyReanalyzeToPhone = $('btnApplyReanalyzeToPhone');
  const elBtnResetReanalyze = $('btnResetReanalyze');

  // Last Copied notification card
  const elCopiedCard = $('copiedCard');
  const elCopiedTimestamp = $('copiedTimestamp');
  const elCopiedEmpty = $('copiedEmpty');
  const elCopiedBody = $('copiedBody');
  const elCopiedId = $('copiedId');
  const elCopiedColInfo = $('copiedColInfo');
  const elKpiTPeak = $('kpiTPeak');
  const elKpiCPeak = $('kpiCPeak');
  const elKpiTCPeak = $('kpiTCPeak');
  const elKpiTAuc = $('kpiTAuc');
  const elKpiCAuc = $('kpiCAuc');
  const elKpiTCAuc = $('kpiTCAuc');
  const elCopiedThumbWrap = $('copiedThumbWrap');
  const elCopiedThumbImg = $('copiedThumbImg');
  const elCopiedSparkline = $('copiedSparkline');
  const elBtnRecopyLast = $('btnRecopyLast');
  const elBtnCopyHeader = $('btnCopyHeader');
  const elBtnCopyAll = $('btnCopyAll');
  const elHistoryCount = $('historyCount');

  // Span alert
  const elSpanAlert = $('spanAlert');
  const elSpanAlertReasons = $('spanAlertReasons');
  const elSpanAlertSuggestion = $('spanAlertSuggestion');
  const elBtnApplySpan = $('btnApplySpan');
  const elBtnIgnoreSpan = $('btnIgnoreSpan');

  // Linear Categorized Settings
  const elPresetStatusPill = $('presetStatusPill');
  const elSelPreset = $('selPreset');
  const elPresetMetaLine = $('presetMetaLine');
  const elBtnReloadPreset = $('btnReloadPreset');
  const elBtnLoadPresetFile = $('btnLoadPresetFile');
  const elBtnSavePresetFile = $('btnSavePresetFile');
  const elPresetFileInput = $('presetFileInput');

  const elChkAutoInsert = $('chkAutoInsert');
  const elChkAutoAdvance = $('chkAutoAdvance');
  const elChkRequireLocked = $('chkRequireLocked');
  const elChkChime = $('chkChime');
  const elHotkeyPreset = $('hotkeyPresetSelect');
  const elBtnRecordHotkey = $('btnRecordHotkey');

  const elSelVectorSource = $('selVectorSource');
  const elInPxTestSide = $('inPxTestSide');
  const elInPxOtherSide = $('inPxOtherSide');
  const elColCountLabel = $('colCountLabel');
  const elBtnRearmSpan = $('btnRearmSpan');

  const elSelGuide = $('selGuide');
  const elSelCalibration = $('selCalibration');
  const elSelControlSide = $('selControlSide');
  const elSelHydration = $('selHydration');
  const elSelConjugate = $('selConjugate');
  const elInGuideRoiPerp = $('inGuideRoiPerp');
  const elInGuideRoiAlong = $('inGuideRoiAlong');
  const elInGuidePosSigma = $('inGuidePosSigma');
  const elInFidRoiTighten = $('inFidRoiTighten');
  const elInProfileWidthRatio = $('inProfileWidthRatio');
  const elInTestOffset = $('inTestOffset');
  const elInTestMinDist = $('inTestMinDist');
  const elInBetaModeT = $('inBetaModeT');
  const elInTestSigma = $('inTestSigma');
  const elInMagentaPenalty = $('inMagentaPenalty');
  const elInMadMult = $('inMadMult');
  const elInStripLengthMm = $('inStripLengthMm');
  const elInStripWidthMm = $('inStripWidthMm');
  const elInControlGuessX = $('inControlGuessX');
  const elInFidRectL = $('inFidRectL');
  const elInFidRectW = $('inFidRectW');
  const elInFidSquare = $('inFidSquare');

  const elSelRollingN = $('selRollingN');
  const elSelEsd = $('selEsd');
  const elSelLocalBg = $('selLocalBg');
  const elInAlsLambda = $('inAlsLambda');
  const elInAlsLogP = $('inAlsLogP');
  const elInLocalLambda = $('inLocalLambda');
  const elInPeakSmooth = $('inPeakSmooth');
  const elChkAdaptiveWin = $('chkAdaptiveWin');
  const elInAdaptiveGainPct = $('inAdaptiveGainPct');
  const elInPeakWinMult = $('inPeakWinMult');
  const elInLockDevPct = $('inLockDevPct');
  const elInLockMaxCulled = $('inLockMaxCulled');

  const elInPhoneUrl = $('inPhoneUrl');
  const elInSignalServer = $('inSignalServer');
  const elBtnOpenLocalSim = $('btnOpenLocalSim');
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
  let captureQueue = Promise.resolve();
  let sheetPlotAsinh = false;
  let lastPlottedSheet = null;
  let originalPlottedSheet = null;
  let lastPolledCursorKey = '';
  let sheetPollInFlight = false;

  const state = {
    phoneBaseUrl: DEFAULT_PHONE_URL,
    signalServer: P2P.DEFAULT_SIGNAL_SERVER,
    hotkey: HK.DEFAULT_HOTKEY,
    pxTestSide: 160,
    pxOtherSide: 50,
    vectorSource: 'smooth',
    autoInsertSheets: true,
    autoAdvanceRow: true,
    requireLocked: true,
    chime: true,
    lfaConfig: {
      registration_mode: 'guide_assisted',
      guide_orientation: 'portrait',
      guide_roi_along_frac: 0.20,
      guide_roi_perp_frac: 0.09,
      guide_pos_sigma_frac: 0.065,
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
      fiducial_offset_l_mm: 0.0,
      fiducial_offset_w_mm: 0.0,
      channel: 'G',
      conjugate_color: 'magenta',
      profile_width_ratio: 0.6,
      local_bg_mode: 'warrick',
      als_lambda_factor: 8.0,
      als_p: 3.16227766e-6,
      local_als_lambda_mult: 2.0,
      peak_smooth_mult: 0.35,
      adaptive_peak_window: true,
      adaptive_auc_gain_thresh: 0.055,
      peak_win_mult: 3.2,
      rolling_frames: 9,
      rolling_outlier_confidence: 0.99,
      test_offset_mm: -5.0,
      test_min_dist_mm: 3.5,
      test_beta_mode_t: 0.2,
      test_use_beta: true,
      test_search_sigma_mm: 1.5,
      magenta_ratio_penalty: 2.0,
      min_peak_mad_mult: 0.0,
      lock_max_ctrl_rel_dev: 0.06,
      lock_max_culled_outliers: 2,
      lock_require_zero_outliers: false,
      compute_auc: true
    }
  };

  function getLocalExtVersion() {
    let manifestVer = '';
    try {
      if (isExt && chrome.runtime && chrome.runtime.getManifest) {
        const mf = chrome.runtime.getManifest();
        manifestVer = mf.version_name || (mf.version ? `v${mf.version}` : '');
      }
    } catch (_) {}
    const jsVer = window.CHROME_EXT_VERSION || null;
    const tag = manifestVer || (jsVer && jsVer.tag) || 'v1.0.0';
    return {
      tag,
      commit: (jsVer && jsVer.commit) || '',
      updatedAt: (jsVer && jsVer.updatedAt) || ''
    };
  }

  const localVersionInfo = getLocalExtVersion();
  let phoneVersionTag = '';
  let repoPresetsCatalog = [];
  let repoPresetById = new Map();
  let presetMeta = {
    id: 'default-lfa',
    name: 'Default LFA (Standard)',
    source: 'repo',
    loadedAt: '',
    baseline: null
  };
  let repoPresetUpdateAvailable = false;

  function renderVersionBadge() {
    if (!elExtVersionBadge) return;
    const mismatch = Boolean(phoneVersionTag && phoneVersionTag !== localVersionInfo.tag);
    elExtVersionBadge.textContent = localVersionInfo.tag;
    elExtVersionBadge.classList.toggle('ver-mismatch', mismatch);
    const parts = [`PC Ext: ${localVersionInfo.tag}`];
    if (localVersionInfo.commit && localVersionInfo.commit !== 'local') parts.push(`commit ${localVersionInfo.commit}`);
    if (phoneVersionTag) {
      parts.push(`Phone: ${phoneVersionTag}${mismatch ? ' (version mismatch — refresh phone or git pull + Reload PC extension)' : ' (matched)'}`);
    }
    elExtVersionBadge.title = parts.join(' · ');
  }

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
      autoInsertSheets: state.autoInsertSheets,
      autoAdvanceRow: state.autoAdvanceRow,
      requireLocked: state.requireLocked,
      chime: state.chime,
      lfaConfig: state.lfaConfig,
      presetMeta
    };
    try { localStorage.setItem(SETTINGS_KEY, JSON.stringify(payload)); } catch (_) {}
    if (isExt && chrome.storage && chrome.storage.local) {
      chrome.storage.local.set({ [SETTINGS_KEY]: payload, [HK.STORAGE_KEY]: state.hotkey });
    }
    updatePresetDirtyUI();
  }

  function loadSettings() {
    return new Promise((resolve) => {
      let foundSaved = false;
      const apply = (s) => {
        if (!s) return;
        foundSaved = true;
        if (s.phoneBaseUrl && s.phoneBaseUrl !== LEGACY_PLACEHOLDER_URL) state.phoneBaseUrl = s.phoneBaseUrl;
        if (s.signalServer && s.signalServer !== P2P.LEGACY_NTFY_SERVER && s.signalServer !== 'https://ntfy.sh/') {
          state.signalServer = s.signalServer;
        }
        if (s.hotkey) state.hotkey = s.hotkey;
        if (Number.isFinite(s.pxTestSide)) state.pxTestSide = s.pxTestSide;
        if (Number.isFinite(s.pxOtherSide)) state.pxOtherSide = s.pxOtherSide;
        if (s.vectorSource) state.vectorSource = s.vectorSource;
        if (typeof s.autoInsertSheets === 'boolean') state.autoInsertSheets = s.autoInsertSheets;
        if (typeof s.autoAdvanceRow === 'boolean') state.autoAdvanceRow = s.autoAdvanceRow;
        if (typeof s.requireLocked === 'boolean') state.requireLocked = s.requireLocked;
        if (typeof s.chime === 'boolean') state.chime = s.chime;
        if (s.lfaConfig) {
          Object.assign(state.lfaConfig, s.lfaConfig);
          if (state.lfaConfig.test_search_sigma_mm === 3.15) state.lfaConfig.test_search_sigma_mm = 1.5;
          if (state.lfaConfig.test_offset_mm === -5.5) state.lfaConfig.test_offset_mm = -5.0;
          if (state.lfaConfig.lock_max_ctrl_rel_dev === 0.03) state.lfaConfig.lock_max_ctrl_rel_dev = 0.06;
          if (s.lfaConfig.lock_max_culled_outliers === undefined) {
            state.lfaConfig.lock_max_culled_outliers = 2;
            state.lfaConfig.lock_require_zero_outliers = false;
          }
        }
        if (s.presetMeta && typeof s.presetMeta === 'object') {
          presetMeta = Object.assign({}, presetMeta, s.presetMeta);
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
          resolve(foundSaved);
        });
      } else resolve(foundSaved);
    });
  }

  // --- Version-Controlled Repo Presets + Save/Load JSON + Live EDITED Indicator ---
  function getPresetUrl(relPath) {
    if (isExt && chrome.runtime && chrome.runtime.getURL) {
      return chrome.runtime.getURL(`presets/${relPath}`);
    }
    return `../presets/${relPath}`;
  }

  async function fetchRepoPreset(entry) {
    const res = await fetch(getPresetUrl(entry.file), { cache: 'no-store' });
    if (!res.ok) throw new Error(`HTTP ${res.status} loading ${entry.file}`);
    const text = await res.text();
    return PM.parsePresetJson(text, entry.name);
  }

  function populatePresetSelect() {
    if (!elSelPreset) return;
    elSelPreset.innerHTML = '';
    for (const p of repoPresetsCatalog) {
      const opt = document.createElement('option');
      opt.value = p.id;
      opt.textContent = p.name;
      elSelPreset.appendChild(opt);
    }
    if (presetMeta.source === 'file' && !repoPresetById.has(presetMeta.id)) {
      const opt = document.createElement('option');
      opt.value = presetMeta.id;
      opt.textContent = `Custom: ${presetMeta.name}`;
      elSelPreset.appendChild(opt);
    }
    elSelPreset.value = presetMeta.id;
  }

  function updatePresetDirtyUI() {
    if (!PM || !elPresetStatusPill || !elPresetMetaLine) return;
    const diff = PM.diffAgainstBaseline(state, presetMeta.baseline);
    const isRepo = repoPresetById.has(presetMeta.id);
    if (elBtnReloadPreset) elBtnReloadPreset.disabled = !isRepo;

    if (diff.dirty) {
      elPresetStatusPill.textContent = `EDITED (${diff.changedKeys.length})`;
      elPresetStatusPill.className = 'pill preset-pill-edited';
      elPresetStatusPill.title = `Modified from "${presetMeta.name}": ${diff.changedKeys.join(', ')}`;
      elPresetMetaLine.textContent = `Edited vs. "${presetMeta.name}" (${diff.changedKeys.slice(0, 4).join(', ')}${diff.changedKeys.length > 4 ? '…' : ''}) — Save JSON or Reload Preset.`;
    } else if (repoPresetUpdateAvailable) {
      elPresetStatusPill.textContent = 'REPO UPDATED';
      elPresetStatusPill.className = 'pill preset-pill-update';
      elPresetStatusPill.title = `The repo file for "${presetMeta.name}" changed after git pull/Reload. Click Reload Preset to adopt.`;
      elPresetMetaLine.textContent = `Repo updated "${presetMeta.name}" — click Reload Preset to pull the latest defaults.`;
    } else {
      elPresetStatusPill.textContent = 'PRESET CLEAN';
      elPresetStatusPill.className = 'pill preset-pill-clean';
      elPresetStatusPill.title = `Parameters match "${presetMeta.name}" (${presetMeta.source === 'file' ? 'loaded JSON' : 'repo preset'})`;
      elPresetMetaLine.textContent = `Matches "${presetMeta.name}" · Local edits persist across restarts & reloads.`;
    }
  }

  async function applyLoadedPreset(parsed, source, announce) {
    PM.applyPresetToState(state, parsed);
    presetMeta = {
      id: parsed.id,
      name: parsed.name,
      source: source || 'repo',
      loadedAt: new Date().toISOString(),
      baseline: PM.extractPresetPayload(state)
    };
    repoPresetUpdateAvailable = false;
    populatePresetSelect();
    syncInputsFromState();
    saveSettings();
    pushConfigToPhone();
    if (announce) {
      showToast(true, `Loaded preset "${parsed.name}"`);
    }
  }

  async function initPresets(hadSavedSettings) {
    if (!PM) return;
    try {
      const idxRes = await fetch(getPresetUrl('index.json'), { cache: 'no-store' });
      if (idxRes.ok) {
        const idx = await idxRes.json();
        repoPresetsCatalog = Array.isArray(idx.presets) ? idx.presets : [];
        repoPresetById = new Map(repoPresetsCatalog.map((p) => [p.id, p]));
      }
    } catch (_) {}

    const activeRepoEntry = repoPresetById.get(presetMeta.id) || repoPresetsCatalog[0] || null;
    if (activeRepoEntry) {
      try {
        const freshRepoPreset = await fetchRepoPreset(activeRepoEntry);
        if (!hadSavedSettings) {
          await applyLoadedPreset(freshRepoPreset, 'repo', false);
          return;
        }
        if (!presetMeta.baseline) {
          presetMeta.id = freshRepoPreset.id;
          presetMeta.name = freshRepoPreset.name;
          presetMeta.source = 'repo';
          presetMeta.baseline = freshRepoPreset.settings;
          saveSettings();
        } else if (presetMeta.source === 'repo') {
          const repoChanged = PM.diffAgainstBaseline(
            { ...freshRepoPreset.settings, lfaConfig: freshRepoPreset.settings.lfaConfig },
            presetMeta.baseline
          );
          repoPresetUpdateAvailable = repoChanged.dirty;
        }
      } catch (_) {}
    } else if (!presetMeta.baseline) {
      presetMeta.baseline = PM.extractPresetPayload(state);
    }

    populatePresetSelect();
    updatePresetDirtyUI();
  }

  let toastTimer = null;
  function showToast(ok, text) {
    elToast.className = `toast-banner show ${ok ? 'toast-ok' : 'toast-warn'}`;
    elToast.textContent = text;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => elToast.classList.remove('show'), 3600);
  }

  async function writeClipboardLocal(text, html, opts) {
    const noFocusSteal = Boolean(opts && opts.noFocusSteal);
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
    // When Chrome is in the foreground with Google Sheets focused, calling ta.focus() inside
    // the Side Panel steals window focus away from the Google Sheets tab and breaks ArrowDown!
    if (noFocusSteal && !document.hasFocus()) {
      return false;
    }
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

  function currentFormatOpts(extra) {
    return Object.assign({
      pxTestSide: state.pxTestSide,
      pxOtherSide: state.pxOtherSide,
      vectorSource: state.vectorSource
    }, extra || {});
  }

  function updateColCount() {
    const hdrCols = FMT.buildHeaderColumns(lastLivePacket, currentFormatOpts());
    const pxTotal = state.pxTestSide + 1 + state.pxOtherSide;
    elColCountLabel.textContent = `${hdrCols.length} cols (≤${pxTotal} px in Profile_Vector)`;
  }

  function updateHotkeyUI() {
    const lbl = HK.formatHotkeyLabel(state.hotkey);
    if (elBtnRemoteCapture) {
      elBtnRemoteCapture.title = `Trigger capture on paired phone (Shortcut: ${lbl})`;
    }
    elEmptyHotkeyLabel.textContent = lbl;
    const preset = HK.PRESETS.find((p) => p.label === lbl);
    elHotkeyPreset.value = preset ? preset.id : 'custom';
  }

  function syncControlSideUI() {
    if (!elSelControlSide) return;
    const isCalibrated = state.lfaConfig.calibration_mode === 'smart_fiducial';
    if (isCalibrated) {
      elSelControlSide.value = 'auto';
      elSelControlSide.disabled = true;
      elSelControlSide.title = 'Auto-disabled in Calibrated (Smart Fiducial) mode: fiducial marks determine orientation';
    } else {
      elSelControlSide.disabled = false;
      elSelControlSide.value = state.lfaConfig.control_side || 'auto';
      elSelControlSide.title = '';
    }
  }

  function syncInputsFromState() {
    elChkAutoInsert.checked = state.autoInsertSheets;
    elChkAutoAdvance.checked = state.autoAdvanceRow;
    elChkRequireLocked.checked = state.requireLocked;
    elChkChime.checked = state.chime;
    updateHotkeyUI();

    elSelVectorSource.value = state.vectorSource;
    elInPxTestSide.value = String(state.pxTestSide);
    elInPxOtherSide.value = String(state.pxOtherSide);

    const c = state.lfaConfig;
    elSelGuide.value = c.guide_orientation;
    if (elSelCalibration) elSelCalibration.value = c.calibration_mode || 'legacy';
    syncControlSideUI();
    if (elSelHydration) elSelHydration.value = c.hydration_state || 'wet';
    elSelConjugate.value = c.conjugate_color;
    if (elInGuideRoiPerp) elInGuideRoiPerp.value = String(c.guide_roi_perp_frac ?? 0.09);
    if (elInGuideRoiAlong) elInGuideRoiAlong.value = String(c.guide_roi_along_frac ?? 0.20);
    if (elInGuidePosSigma) elInGuidePosSigma.value = String(c.guide_pos_sigma_frac ?? 0.065);
    if (elInFidRoiTighten) elInFidRoiTighten.value = String(c.fiducial_roi_tighten_frac ?? 0.45);
    elInProfileWidthRatio.value = String(c.profile_width_ratio ?? 0.6);
    elInTestOffset.value = String(c.test_offset_mm);
    elInTestMinDist.value = String(c.test_min_dist_mm ?? 3.5);
    elInBetaModeT.value = String(c.test_beta_mode_t ?? 0.2);
    elInTestSigma.value = String(c.test_search_sigma_mm);
    elInMagentaPenalty.value = String(c.magenta_ratio_penalty ?? 2.0);
    elInMadMult.value = String(c.min_peak_mad_mult ?? 0);
    if (elInStripLengthMm) elInStripLengthMm.value = String(c.strip_length_mm ?? 26.0);
    if (elInStripWidthMm) elInStripWidthMm.value = String(c.strip_width_mm ?? 4.5);
    if (elInControlGuessX) elInControlGuessX.value = String(c.control_guess_norm_x ?? 0.66);
    if (elInFidRectL) elInFidRectL.value = String(c.fiducial_rect_l_mm ?? 25.0);
    if (elInFidRectW) elInFidRectW.value = String(c.fiducial_rect_w_mm ?? 23.0);
    if (elInFidSquare) elInFidSquare.value = String(c.fiducial_square_mm ?? 6.0);

    elSelRollingN.value = String(c.rolling_frames);
    elSelEsd.value = String(c.rolling_outlier_confidence);
    elSelLocalBg.value = c.local_bg_mode;
    elInAlsLambda.value = String(c.als_lambda_factor ?? 8.0);
    elInAlsLogP.value = String(Math.round(Math.log10(Math.max(1e-10, c.als_p || 3.162e-6)) * 10) / 10);
    elInLocalLambda.value = String(c.local_als_lambda_mult ?? 2.0);
    elInPeakSmooth.value = String(c.peak_smooth_mult ?? 0.35);
    elChkAdaptiveWin.checked = c.adaptive_peak_window !== false;
    elInAdaptiveGainPct.value = String(Math.round((c.adaptive_auc_gain_thresh ?? 0.055) * 1000) / 10);
    elInPeakWinMult.value = String(c.peak_win_mult ?? 3.2);
    elInLockDevPct.value = String(Math.round((c.lock_max_ctrl_rel_dev ?? 0.06) * 1000) / 10);
    elInLockMaxCulled.value = String(c.lock_max_culled_outliers ?? 2);

    syncReanalyzeInputsFromConfig();

    elInPhoneUrl.value = state.phoneBaseUrl;
    elInSignalServer.value = state.signalServer;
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
          elBrandDot.className = 'brand-dot dot-p2p';
          elLinkBadge.textContent = 'P2P WI-FI';
          elLinkBadge.className = 'pill pill-p2p';
          elBtnRemoteCapture.disabled = false;
          setQrVisible(false);
          pushConfigToPhone();
          playChime(true);
        } else if (mode === 'relay') {
          elBrandDot.className = 'brand-dot dot-relay';
          elLinkBadge.textContent = 'E2E RELAY';
          elLinkBadge.className = 'pill pill-relay';
          elBtnRemoteCapture.disabled = false;
          setQrVisible(false);
          pushConfigToPhone();
          playChime(true);
        } else if (mode === 'connecting') {
          elBrandDot.className = 'brand-dot dot-warn';
          elLinkBadge.textContent = 'PAIRING...';
          elLinkBadge.className = 'pill pill-warn';
          elBtnRemoteCapture.disabled = true;
        } else {
          elBrandDot.className = 'brand-dot dot-wait';
          elLinkBadge.textContent = 'WAIT QR';
          elLinkBadge.className = 'pill pill-wait';
          elStripBadge.textContent = 'IDLE';
          elStripBadge.className = 'pill';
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
      updateColCount();
      return;
    }

    if (msg.type === 'phone_hello_meta' && msg.version) {
      phoneVersionTag = String(msg.version).trim();
      renderVersionBadge();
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
      captureQueue = captureQueue
        .then(() => handleIncomingPhoneCapture(msg))
        .catch((err) => {
          showToast(false, `Capture error: ${err && err.message ? err.message : err}`);
        });
      await captureQueue;
    }
  }

  function fmtKpi(v, dec) {
    return (typeof v === 'number' && Number.isFinite(v)) ? v.toFixed(dec) : '—';
  }

  function updateCopiedCard(entry) {
    elHistoryCount.textContent = String(sessionCaptures.length);
    elBtnCopyAll.disabled = sessionCaptures.length === 0;
    elBtnClearHistory.disabled = sessionCaptures.length === 0;
    elBtnRecopyLast.disabled = !entry;

    if (!entry) {
      elCopiedCard.classList.remove('has-data', 'copied-flash');
      elCopiedTimestamp.textContent = 'Waiting for capture...';
      elCopiedEmpty.hidden = false;
      elCopiedBody.hidden = true;
      return;
    }

    const ctrl = entry.packet?.data?.control || {};
    const t = entry.packet?.data?.lines?.[0] || {};

    elCopiedCard.classList.add('has-data');
    elCopiedTimestamp.textContent = entry.timestamp;
    elCopiedEmpty.hidden = true;
    elCopiedBody.hidden = false;

    elCopiedId.textContent = entry.label || entry.id;
    elCopiedColInfo.textContent = entry.insertSummary || `${entry.colCount} cols · Ready to Cmd+V`;

    elKpiTPeak.textContent = fmtKpi(t.signal, 1);
    elKpiCPeak.textContent = fmtKpi(ctrl.signal, 1);
    elKpiTCPeak.textContent = fmtKpi(t.ratio_to_control, 3);
    elKpiTAuc.textContent = fmtKpi(t.auc, 0);
    elKpiCAuc.textContent = fmtKpi(ctrl.auc, 0);
    elKpiTCAuc.textContent = fmtKpi(t.auc_ratio_to_control, 3);

    if (entry.cropDataUrl) {
      elCopiedThumbImg.src = entry.cropDataUrl;
      elCopiedThumbWrap.hidden = false;
    } else {
      elCopiedThumbWrap.hidden = true;
    }
    elCopiedSparkline.textContent = entry.sparkline || '';
    elCopiedSparkline.hidden = !entry.sparkline;

    // Visual flash pulse indicating fresh data landed on clipboard
    elCopiedCard.classList.remove('copied-flash');
    void elCopiedCard.offsetWidth;
    elCopiedCard.classList.add('copied-flash');
    setTimeout(() => elCopiedCard.classList.remove('copied-flash'), 1200);
  }

  async function handleIncomingPhoneCapture(msg) {
    const packet = msg.packet;
    const vectors = reconstructFloatVectors(msg.vectors);

    captureSeq++;
    const spanOpts = currentFormatOpts({ seqNum: captureSeq });
    const rowRes = FMT.formatRowTsv(packet, vectors, spanOpts);
    const headersTsv = FMT.formatHeaderTsv(packet, spanOpts);

    const t = packet.data?.lines?.[0];
    const cVal = packet.data?.control?.signal;
    const shortStats = Number.isFinite(cVal)
      ? `T=${t ? t.signal.toFixed(1) : '—'}, C=${cVal.toFixed(1)}, T/C=${t ? t.ratio_to_control.toFixed(3) : '—'}`
      : 'Captured';
    const idLabel = rowRes.deviceId ? `#${rowRes.deviceId} (${rowRes.captureId})` : rowRes.captureId;
    const toastMsg = `✓ Copied ${idLabel} (${shortStats}) — Press Cmd+V, ↓`;

    // Run Google Sheets auto-insert FIRST before touching the Side Panel clipboard so we NEVER
    // steal foreground Chrome focus away from the active Google Sheets tab mid-capture!
    let insertRes = { inserted: false };
    if (isExt) {
      insertRes = await new Promise((resolve) => {
        try {
          chrome.runtime.sendMessage({
            type: 'FIA_CLIPBOARD_AND_TOAST_TO_TAB',
            tabId: pendingRemoteTabId,
            ok: true,
            tsv: rowRes.tsv,
            html: rowRes.html,
            text: toastMsg,
            autoInsert: state.autoInsertSheets,
            autoAdvance: state.autoAdvanceRow
          }, (r) => resolve(chrome.runtime.lastError || !r ? { inserted: false } : r));
        } catch (_) {
          resolve({ inserted: false });
        }
      });
    }
    if (insertRes.inserted) {
      lastPolledCursorKey = '';
    }
    pendingRemoteTabId = null;

    // Also mirror to OS clipboard without stealing foreground focus from Google Sheets
    await writeClipboardLocal(rowRes.tsv, rowRes.html, { noFocusSteal: true });

    if (link) {
      link.send({
        type: 'capture_ack',
        captureId: rowRes.captureId,
        deviceId: rowRes.deviceId || '',
        inserted: Boolean(insertRes.inserted),
        startCell: insertRes.startCell || '',
        nextCell: insertRes.nextCell || '',
        reason: insertRes.reason || '',
        shortStats: insertRes.inserted
          ? `${shortStats} · Inserted ${insertRes.startCell || ''}`
          : shortStats
      }).catch(() => {});
    }

    playChime(true);
    const skipNote = (!insertRes.inserted && insertRes.reason && state.autoInsertSheets)
      ? ` (${insertRes.reason})`
      : '';
    const insertSummary = insertRes.inserted
      ? `Inserted at ${insertRes.startCell || 'sheet'}${insertRes.nextCell && insertRes.nextCell !== insertRes.startCell ? ' → ' + insertRes.nextCell : ''} · Copied`
      : `${rowRes.cols.length} cols · Copied${skipNote}`;
    showToast(
      true,
      insertRes.inserted
        ? `✓ Inserted at ${insertRes.startCell || 'sheet'}${insertRes.nextCell && insertRes.nextCell !== insertRes.startCell ? ' → ' + insertRes.nextCell : ''} (${rowRes.timestamp})`
        : `Copied at ${rowRes.timestamp}${skipNote} — Press Cmd+V, ↓`
    );

    const entry = {
      id: rowRes.captureId,
      deviceId: rowRes.deviceId || '',
      label: idLabel,
      timestamp: rowRes.timestamp,
      packet,
      vectors,
      cropDataUrl: msg.cropDataUrl || null,
      sparkline: rowRes.sparkline || '',
      colCount: rowRes.cols.length,
      insertSummary,
      tsv: rowRes.tsv,
      html: rowRes.html,
      headersTsv,
      shortStats
    };
    sessionCaptures.unshift(entry);
    updateCopiedCard(entry);

    // First-Acquisition Smart Span Check
    if (!spanCheckDone) {
      const check = FMT.evaluateSpanSuggestion(packet, vectors, spanOpts);
      if (check.shouldAlert) {
        pendingSpanSuggestion = { check, entry };
        elSpanAlertReasons.innerHTML = check.reasons.map((r) => `<li>${r}</li>`).join('');
        elSpanAlertSuggestion.innerHTML =
          `Suggested for zoom (<strong>${check.ppm.toFixed(1)} px/mm</strong>): ` +
          `<strong>Test = ${check.suggestedTestSide} px</strong>, ` +
          `<strong>Opposite = ${check.suggestedOtherSide} px</strong>.`;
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

  // --- UI Events ---
  elBtnToggleQr.addEventListener('click', () => {
    setQrVisible(elQrBody.classList.contains('collapsed'));
  });
  elBtnNewRoom.addEventListener('click', () => startNewPairingSession(true));
  elBtnCopyPairUrl.addEventListener('click', async () => {
    await writeClipboardLocal(currentPairingUrl);
    showToast(true, 'Pairing URL copied!');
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

  // --- Pull & Plot Selected Row from Google Sheets (or Clipboard fallback) ---
  function syncReanalyzeInputsFromConfig() {
    const c = state.lfaConfig;
    elReAlsLambda.value = String(c.als_lambda_factor ?? 8.0);
    elReAlsLogP.value = String(Math.round(Math.log10(Math.max(1e-10, c.als_p || 3.162e-6)) * 10) / 10);
    elReLocalLambda.value = String(c.local_als_lambda_mult ?? 2.0);
    elRePeakSmooth.value = String(c.peak_smooth_mult ?? 0.35);
    elReAdaptiveWin.checked = c.adaptive_peak_window !== false;
    elReGainPct.value = String(Math.round((c.adaptive_auc_gain_thresh ?? 0.055) * 1000) / 10);
    elRePeakWinMult.value = String(c.peak_win_mult ?? 3.2);
  }

  function readReanalyzeParams() {
    const logP = parseFloat(elReAlsLogP.value);
    const gainPct = parseFloat(elReGainPct.value);
    return {
      als_lambda_factor: Math.max(0.5, parseFloat(elReAlsLambda.value) || 8.0),
      als_p: Number.isFinite(logP) ? Math.pow(10, logP) : 3.162e-6,
      local_als_lambda_mult: Math.max(0.25, parseFloat(elReLocalLambda.value) || 2.0),
      peak_smooth_mult: Math.max(0, parseFloat(elRePeakSmooth.value) || 0),
      adaptive_peak_window: elReAdaptiveWin.checked,
      adaptive_auc_gain_thresh: (Number.isFinite(gainPct) && gainPct > 0) ? gainPct / 100.0 : 0.055,
      peak_win_mult: Math.max(0.8, parseFloat(elRePeakWinMult.value) || 3.2),
      local_bg_mode: state.lfaConfig.local_bg_mode,
      test_offset_mm: state.lfaConfig.test_offset_mm,
      test_min_dist_mm: state.lfaConfig.test_min_dist_mm,
      test_beta_mode_t: state.lfaConfig.test_beta_mode_t,
      test_search_sigma_mm: state.lfaConfig.test_search_sigma_mm
    };
  }

  function renderBlankSheetPlot(titleText, metaText) {
    originalPlottedSheet = null;
    lastPlottedSheet = null;
    elSheetPlotTitle.textContent = titleText || 'Sheet Row Plot';
    elSheetPlotMeta.textContent = metaText || 'Select a data row in Google Sheets to inspect its profile.';
    elReanalyzeWinBadge.textContent = '';
    elSheetPlotCard.hidden = false;
    elSheetRowPlot.setOptions({
      yMax: 150,
      asinh: sheetPlotAsinh,
      asinhCofactor: 5.0
    });
    elSheetRowPlot.setResult(null, null, null, null);
  }

  function renderParsedSheetPlot(parsed, sourceLabel, isReanalyzed) {
    lastPlottedSheet = { parsed, sourceLabel };
    const rowIdLbl = parsed.deviceId ? `#${parsed.deviceId} · ${parsed.captureId}` : parsed.captureId;
    elSheetPlotTitle.textContent = `${sourceLabel} · ${rowIdLbl}${isReanalyzed ? ' (Re-analyzed)' : ''}`;
    const t = parsed.packet?.data?.lines?.[0];
    const c = parsed.packet?.data?.control;
    const winPx = parsed.peakWindowPx || parsed.packet?.data?.quality?.peak_window_px || 0;
    const winTxt = winPx > 0 ? ` · W=${winPx}px` : '';
    elReanalyzeWinBadge.textContent = winPx > 0 ? `W=${winPx} px (~${(parsed.peakWindowMm || (winPx / 24)).toFixed(2)} mm)` : '';
    const stats = `T=${fmtKpi(t?.signal, 1)}  C=${fmtKpi(c?.signal, 1)}  T/C=${fmtKpi(t?.ratio_to_control, 3)}  AUC=${fmtKpi(t?.auc, 0)}/${fmtKpi(c?.auc, 0)}${winTxt}`;
    elSheetPlotMeta.textContent = stats;
    elSheetPlotCard.hidden = false;

    elSheetRowPlot.setOptions({
      yMax: parsed.yMax,
      asinh: sheetPlotAsinh,
      asinhCofactor: 5.0
    });
    elSheetRowPlot.setResult(parsed.packet, null, null, parsed.vectors);
  }

  function runLiveSheetReanalyze() {
    if (!originalPlottedSheet || !RE1D) return;
    const params = readReanalyzeParams();
    const updated = RE1D.reanalyzeParsedRow(originalPlottedSheet.parsed, params);
    renderParsedSheetPlot(updated, originalPlottedSheet.sourceLabel, true);
  }

  function applySheetRowResponse(resp, opts) {
    const silent = Boolean(opts && opts.silent);
    const rowLabel = (resp && resp.rowNum)
      ? `Row ${resp.rowNum}${resp.cellRef ? ' (' + resp.cellRef + ')' : ''}`
      : 'Sheet Row';

    if (!resp || !resp.ok) {
      const reason = resp && resp.reason;
      if (reason === 'empty_row' || reason === 'header_row') {
        const msg = reason === 'header_row'
          ? 'Header row — no profile data'
          : 'No LFA profile data in this row';
        renderBlankSheetPlot(rowLabel, msg);
        return { handled: true, plotted: false };
      }
      if (resp && resp.rowNum) {
        renderBlankSheetPlot(rowLabel, resp.error || `Could not read row (${reason || 'unknown'})`);
      }
      return { handled: false, plotted: false, reason, error: resp && resp.error };
    }

    const looksHeader = (r) => r.some((cell) => /^(T_Peak|C_Peak|px_0|DeviceID|CaptureID|Vector_Marker|Profile_Vector)$/i.test(String(cell || '').trim()));
    let headerCols = null;
    let rowCols = null;
    if (Array.isArray(resp.rowCols)) {
      headerCols = resp.headerCols || null;
      rowCols = resp.rowCols;
    } else if (resp.rowCsv) {
      const hdrRows = FMT.parseCsvText(resp.headerCsv || '');
      const dataRows = FMT.parseCsvText(resp.rowCsv || '');
      headerCols = hdrRows.find(looksHeader) || hdrRows[0] || null;
      rowCols = dataRows[0] || null;
    }

    if (!rowCols || looksHeader(rowCols)) {
      renderBlankSheetPlot(rowLabel, 'Header row — no profile data');
      return { handled: true, plotted: false };
    }

    const parsed = FMT.parseSpreadsheetRow(headerCols, rowCols, currentFormatOpts());
    if (!parsed.ok) {
      renderBlankSheetPlot(rowLabel, 'No LFA profile data in this row');
      return { handled: true, plotted: false };
    }

    originalPlottedSheet = { parsed, sourceLabel: rowLabel };
    syncReanalyzeInputsFromConfig();
    renderParsedSheetPlot(parsed, rowLabel, false);
    if (!silent) {
      playChime(true);
      showToast(true, `Plotted ${rowLabel} (${parsed.captureId})`);
    }
    return { handled: true, plotted: true };
  }

  async function pullAndPlotSheetRow(opts) {
    const silent = Boolean(opts && opts.silent);
    const forceRefresh = Boolean(opts && opts.forceRefresh);
    elBtnPlotRow.disabled = true;
    const prevLbl = elBtnPlotRow.textContent;
    if (!silent) elBtnPlotRow.textContent = '…';
    try {
      let sheetReason = null;
      let sheetError = null;

      // Tier 1: Pull currently selected row directly from Google Sheets (handles extra prepended columns!)
      if (isExt && chrome.runtime && chrome.runtime.sendMessage) {
        const resp = await new Promise((resolve) => {
          try {
            chrome.runtime.sendMessage({ type: 'FIA_READ_ACTIVE_SHEET_ROW', forceRefresh }, (r) => {
              resolve(chrome.runtime.lastError ? null : r);
            });
          } catch (_) {
            resolve(null);
          }
        });

        const res = applySheetRowResponse(resp, { silent });
        if (res.handled) return;
        sheetReason = res.reason || null;
        if (res.error && res.reason !== 'not_google_sheets' && res.reason !== 'no_content_script' && res.reason !== 'no_active_tab') {
          sheetError = res.error;
        }
      }

      if (silent) {
        renderBlankSheetPlot('Sheet Row Plot', 'Select a data row in Google Sheets to inspect its profile.');
        return;
      }

      // Tier 2: Clipboard fallback ONLY when explicitly refreshing outside Google Sheets (e.g., Excel/Numbers)
      if (navigator.clipboard && navigator.clipboard.readText) {
        try {
          const clip = await navigator.clipboard.readText();
          const parsedClip = FMT.parseClipboardTableText(clip);
          if (parsedClip && parsedClip.rowCols && parsedClip.rowCols.length >= 10) {
            const parsed = FMT.parseSpreadsheetRow(parsedClip.headerCols, parsedClip.rowCols, currentFormatOpts());
            if (parsed.ok) {
              originalPlottedSheet = { parsed, sourceLabel: 'Clipboard Row' };
              syncReanalyzeInputsFromConfig();
              renderParsedSheetPlot(parsed, 'Clipboard Row', false);
              playChime(true);
              showToast(true, `Plotted Clipboard Row (${parsed.captureId})`);
              return;
            }
          }
        } catch (_) {}
      }

      renderBlankSheetPlot('Sheet Row Plot', sheetError || 'No LFA profile data found.');
      if (sheetError || sheetReason) {
        showToast(false, sheetError || 'Click any cell in a Google Sheets data row to auto-plot.');
      }
    } finally {
      elBtnPlotRow.disabled = false;
      elBtnPlotRow.textContent = prevLbl;
    }
  }

  elBtnRemoteCapture.addEventListener('click', () => requestRemoteCapture(null));
  elBtnPlotRow.addEventListener('click', () => pullAndPlotSheetRow({ forceRefresh: true, silent: false }));
  elBtnSheetAsinh.addEventListener('click', () => {
    sheetPlotAsinh = !sheetPlotAsinh;
    elBtnSheetAsinh.textContent = sheetPlotAsinh ? 'Asinh' : 'Linear';
    if (lastPlottedSheet) {
      renderParsedSheetPlot(lastPlottedSheet.parsed, lastPlottedSheet.sourceLabel, lastPlottedSheet.parsed !== originalPlottedSheet?.parsed);
    } else {
      elSheetRowPlot.setOptions({ yMax: 150, asinh: sheetPlotAsinh, asinhCofactor: 5.0 });
    }
  });
  for (const el of [elReAlsLambda, elReAlsLogP, elReLocalLambda, elRePeakSmooth, elReAdaptiveWin, elReGainPct, elRePeakWinMult]) {
    el.addEventListener('change', runLiveSheetReanalyze);
  }
  elBtnResetReanalyze.addEventListener('click', () => {
    if (!originalPlottedSheet) return;
    syncReanalyzeInputsFromConfig();
    renderParsedSheetPlot(originalPlottedSheet.parsed, originalPlottedSheet.sourceLabel, false);
  });
  elBtnApplyReanalyzeToPhone.addEventListener('click', () => {
    const p = readReanalyzeParams();
    Object.assign(state.lfaConfig, {
      als_lambda_factor: p.als_lambda_factor,
      als_p: p.als_p,
      local_als_lambda_mult: p.local_als_lambda_mult,
      peak_smooth_mult: p.peak_smooth_mult,
      adaptive_peak_window: p.adaptive_peak_window,
      adaptive_auc_gain_thresh: p.adaptive_auc_gain_thresh,
      peak_win_mult: p.peak_win_mult
    });
    syncInputsFromState();
    saveSettings();
    pushConfigToPhone();
    playChime(true);
    showToast(true, 'Applied tuned analysis parameters to Phone!');
  });

  elBtnRecopyLast.addEventListener('click', async () => {
    const latest = sessionCaptures[0];
    if (!latest) return;
    await writeClipboardLocal(latest.tsv, latest.html);
    playChime(true);
    showToast(true, `Re-copied ${latest.id} (${latest.timestamp})`);
  });

  elBtnCopyHeader.addEventListener('click', async () => {
    const hdr = FMT.formatHeaderTsv(lastLivePacket, currentFormatOpts());
    await writeClipboardLocal(hdr);
    playChime(true);
    showToast(true, 'Header row copied — paste into Row 1.');
  });

  elBtnCopyAll.addEventListener('click', async () => {
    if (!sessionCaptures.length) return;
    const chronological = [...sessionCaptures].reverse();
    const tsvAll = [chronological[0].headersTsv, ...chronological.map((c) => c.tsv)].join('\n');
    await writeClipboardLocal(tsvAll);
    playChime(true);
    showToast(true, `Copied header + ${chronological.length} rows!`);
  });

  elBtnClearHistory.addEventListener('click', () => {
    sessionCaptures = [];
    updateCopiedCard(null);
  });

  // Span Advisor
  elBtnApplySpan.addEventListener('click', async () => {
    if (!pendingSpanSuggestion) return;
    const { check, entry } = pendingSpanSuggestion;
    state.pxTestSide = check.suggestedTestSide;
    state.pxOtherSide = check.suggestedOtherSide;
    elInPxTestSide.value = String(state.pxTestSide);
    elInPxOtherSide.value = String(state.pxOtherSide);
    saveSettings();
    updateColCount();

    const reOpts = currentFormatOpts({ captureId: entry.id, timestamp: entry.timestamp });
    const fresh = FMT.formatRowTsv(entry.packet, entry.vectors, reOpts);
    entry.tsv = fresh.tsv;
    entry.html = fresh.html;
    entry.colCount = fresh.cols.length;
    entry.sparkline = fresh.sparkline || '';
    entry.headersTsv = FMT.formatHeaderTsv(entry.packet, reOpts);
    await writeClipboardLocal(entry.tsv, entry.html);
    updateCopiedCard(entry);
    spanCheckDone = true;
    pendingSpanSuggestion = null;
    elSpanAlert.classList.remove('show');
    playChime(true);
    showToast(true, `Updated span (${state.pxTestSide}/${state.pxOtherSide} px) & re-copied ${entry.id}`);
  });
  elBtnIgnoreSpan.addEventListener('click', () => {
    spanCheckDone = true;
    pendingSpanSuggestion = null;
    elSpanAlert.classList.remove('show');
  });

  // Category 0: Assay Presets (Select / Reload / Load JSON / Save JSON)
  if (elSelPreset) {
    elSelPreset.addEventListener('change', async () => {
      const entry = repoPresetById.get(elSelPreset.value);
      if (!entry) return;
      try {
        const parsed = await fetchRepoPreset(entry);
        await applyLoadedPreset(parsed, 'repo', true);
      } catch (err) {
        showToast(false, `Could not load preset: ${err.message || err}`);
      }
    });
  }
  if (elBtnReloadPreset) {
    elBtnReloadPreset.addEventListener('click', async () => {
      const entry = repoPresetById.get(presetMeta.id) || repoPresetsCatalog[0];
      if (!entry) {
        showToast(false, 'No repo preset available to reload.');
        return;
      }
      try {
        const parsed = await fetchRepoPreset(entry);
        await applyLoadedPreset(parsed, 'repo', true);
      } catch (err) {
        showToast(false, `Reload failed: ${err.message || err}`);
      }
    });
  }
  if (elBtnLoadPresetFile && elPresetFileInput) {
    elBtnLoadPresetFile.addEventListener('click', () => {
      elPresetFileInput.value = '';
      elPresetFileInput.click();
    });
    elPresetFileInput.addEventListener('change', async () => {
      const file = elPresetFileInput.files && elPresetFileInput.files[0];
      if (!file) return;
      try {
        const text = await file.text();
        const fallbackName = file.name.replace(/\.json$/i, '');
        const parsed = PM.parsePresetJson(text, fallbackName);
        await applyLoadedPreset(parsed, 'file', true);
      } catch (err) {
        showToast(false, `Invalid preset JSON: ${err.message || err}`);
      }
    });
  }
  if (elBtnSavePresetFile) {
    elBtnSavePresetFile.addEventListener('click', () => {
      if (!PM) return;
      const baseId = (presetMeta.id || 'custom-lfa').replace(/[^a-z0-9_-]/gi, '-');
      const jsonText = PM.serializePresetJson({
        id: baseId,
        name: presetMeta.name || 'Custom LFA Preset',
        extVersion: localVersionInfo.tag
      }, state);
      const blob = new Blob([jsonText], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `${baseId}.json`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      presetMeta.baseline = PM.extractPresetPayload(state);
      presetMeta.loadedAt = new Date().toISOString();
      repoPresetUpdateAvailable = false;
      saveSettings();
      showToast(true, `Saved ${baseId}.json (drop into presets/ to commit to GitHub)`);
    });
  }

  // Category 1: Capture & Hotkey
  elChkAutoInsert.addEventListener('change', () => {
    state.autoInsertSheets = elChkAutoInsert.checked;
    saveSettings();
  });
  elChkAutoAdvance.addEventListener('change', () => {
    state.autoAdvanceRow = elChkAutoAdvance.checked;
    saveSettings();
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
  elHotkeyPreset.addEventListener('change', () => {
    const preset = HK.PRESETS.find((p) => p.id === elHotkeyPreset.value);
    if (preset) {
      state.hotkey = preset;
      updateHotkeyUI();
      saveSettings();
      showToast(true, `Quick-key set to ${preset.label}`);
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
      elBtnRecordHotkey.textContent = 'Record';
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
        elBtnRecordHotkey.textContent = 'Record';
        elBtnRecordHotkey.classList.remove('btn-warn');
        updateHotkeyUI();
        return;
      }
      const hk = HK.eventToHotkey(ev);
      if (!hk) return;
      state.hotkey = hk;
      recordingHotkey = false;
      elBtnRecordHotkey.textContent = 'Record';
      elBtnRecordHotkey.classList.remove('btn-warn');
      updateHotkeyUI();
      saveSettings();
      showToast(true, `Quick-key saved: ${hk.label}`);
      return;
    }
    const tag = (document.activeElement && document.activeElement.tagName) || '';
    if (tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA') return;
    if (HK.matchesHotkey(ev, state.hotkey)) {
      ev.preventDefault();
      requestRemoteCapture(null);
    }
  });

  // Category 2: Spreadsheet & Clipboard Output
  const onOutputChange = () => {
    state.vectorSource = elSelVectorSource.value || 'smooth';
    const t = parseInt(elInPxTestSide.value, 10);
    const o = parseInt(elInPxOtherSide.value, 10);
    if (Number.isFinite(t) && t >= 0) state.pxTestSide = t;
    if (Number.isFinite(o) && o >= 0) state.pxOtherSide = o;
    saveSettings();
    updateColCount();
  };
  for (const el of [elSelVectorSource, elInPxTestSide, elInPxOtherSide]) {
    el.addEventListener('change', onOutputChange);
  }
  elBtnRearmSpan.addEventListener('click', () => {
    spanCheckDone = false;
    showToast(true, 'Span check re-armed for next capture.');
  });

  // Categories 3 & 4: LFA Detection, Guide, Rolling Filter & Lock (Synced Live to Phone)
  const onLfaChange = () => {
    const c = state.lfaConfig;
    c.guide_orientation = elSelGuide.value;
    c.registration_mode = elSelGuide.value === 'auto' ? 'auto_strip' : 'guide_assisted';
    if (elSelCalibration) {
      c.calibration_mode = elSelCalibration.value;
      if (c.calibration_mode === 'smart_fiducial') {
        c.control_side = 'auto';
      } else if (elSelControlSide) {
        c.control_side = elSelControlSide.value;
      }
      syncControlSideUI();
    } else if (elSelControlSide) {
      c.control_side = elSelControlSide.value;
    }
    if (elSelHydration) c.hydration_state = elSelHydration.value;
    c.conjugate_color = elSelConjugate.value;
    if (elInGuideRoiPerp) {
      const v = parseFloat(elInGuideRoiPerp.value);
      if (Number.isFinite(v) && v >= 0.02 && v <= 0.60) c.guide_roi_perp_frac = v;
    }
    if (elInGuideRoiAlong) {
      const v = parseFloat(elInGuideRoiAlong.value);
      if (Number.isFinite(v) && v >= 0.04 && v <= 0.60) c.guide_roi_along_frac = v;
    }
    if (elInGuidePosSigma) {
      const v = parseFloat(elInGuidePosSigma.value);
      if (Number.isFinite(v) && v >= 0.015 && v <= 0.40) c.guide_pos_sigma_frac = v;
    }
    if (elInFidRoiTighten) {
      const v = parseFloat(elInFidRoiTighten.value);
      if (Number.isFinite(v) && v >= 0.15 && v <= 1.0) c.fiducial_roi_tighten_frac = v;
    }
    const pwr = parseFloat(elInProfileWidthRatio.value);
    if (Number.isFinite(pwr) && pwr >= 0.05 && pwr <= 1.0) {
      c.profile_width_ratio = Math.max(0.10, Math.min(0.85, pwr));
    }

    const off = parseFloat(elInTestOffset.value);
    if (Number.isFinite(off)) {
      c.test_offset_mm = (c.guide_orientation !== 'auto') ? -Math.abs(off) : off;
      elInTestOffset.value = String(c.test_offset_mm);
    }
    const minD = parseFloat(elInTestMinDist.value);
    if (Number.isFinite(minD) && minD >= 0) c.test_min_dist_mm = minD;
    const modeT = parseFloat(elInBetaModeT.value);
    if (Number.isFinite(modeT) && modeT >= 0.05 && modeT <= 0.95) c.test_beta_mode_t = modeT;
    const sig = parseFloat(elInTestSigma.value);
    if (Number.isFinite(sig) && sig > 0) c.test_search_sigma_mm = sig;
    const mPen = parseFloat(elInMagentaPenalty.value);
    if (Number.isFinite(mPen) && mPen >= 0) c.magenta_ratio_penalty = mPen;
    const mad = parseFloat(elInMadMult.value);
    if (Number.isFinite(mad) && mad >= 0) c.min_peak_mad_mult = mad;

    if (elInStripLengthMm) {
      const v = parseFloat(elInStripLengthMm.value);
      if (Number.isFinite(v) && v >= 6.0) c.strip_length_mm = v;
    }
    if (elInStripWidthMm) {
      const v = parseFloat(elInStripWidthMm.value);
      if (Number.isFinite(v) && v >= 1.5) c.strip_width_mm = v;
    }
    if (elInControlGuessX) {
      const v = parseFloat(elInControlGuessX.value);
      if (Number.isFinite(v) && v >= 0.1 && v <= 0.95) c.control_guess_norm_x = v;
    }
    if (elInFidRectL) {
      const v = parseFloat(elInFidRectL.value);
      if (Number.isFinite(v) && v >= 6.0) c.fiducial_rect_l_mm = v;
    }
    if (elInFidRectW) {
      const v = parseFloat(elInFidRectW.value);
      if (Number.isFinite(v) && v >= 6.0) c.fiducial_rect_w_mm = v;
    }
    if (elInFidSquare) {
      const v = parseFloat(elInFidSquare.value);
      if (Number.isFinite(v) && v >= 2.0) c.fiducial_square_mm = v;
    }

    c.rolling_frames = parseInt(elSelRollingN.value, 10) || 9;
    c.rolling_outlier_confidence = parseFloat(elSelEsd.value) || 0;
    c.local_bg_mode = elSelLocalBg.value;
    const alsL = parseFloat(elInAlsLambda.value);
    if (Number.isFinite(alsL) && alsL >= 0.5) c.als_lambda_factor = alsL;
    const alsLogP = parseFloat(elInAlsLogP.value);
    if (Number.isFinite(alsLogP)) c.als_p = Math.pow(10, alsLogP);
    const locL = parseFloat(elInLocalLambda.value);
    if (Number.isFinite(locL) && locL >= 0.25) c.local_als_lambda_mult = locL;
    const pkSm = parseFloat(elInPeakSmooth.value);
    if (Number.isFinite(pkSm) && pkSm >= 0) c.peak_smooth_mult = pkSm;
    c.adaptive_peak_window = elChkAdaptiveWin.checked;
    const gPct = parseFloat(elInAdaptiveGainPct.value);
    if (Number.isFinite(gPct) && gPct > 0) c.adaptive_auc_gain_thresh = gPct / 100.0;
    const pkWin = parseFloat(elInPeakWinMult.value);
    if (Number.isFinite(pkWin) && pkWin >= 0.8) c.peak_win_mult = pkWin;

    const devPct = parseFloat(elInLockDevPct.value);
    if (Number.isFinite(devPct) && devPct > 0) c.lock_max_ctrl_rel_dev = devPct / 100.0;
    const maxCulled = parseInt(elInLockMaxCulled.value, 10);
    if (Number.isFinite(maxCulled) && maxCulled >= 0) {
      c.lock_max_culled_outliers = Math.min(7, maxCulled);
      c.lock_require_zero_outliers = false;
    }

    saveSettings();
    pushConfigToPhone();
  };
  for (const el of [
    elSelGuide, elSelCalibration, elSelControlSide, elSelHydration,
    elSelConjugate, elInGuideRoiPerp, elInGuideRoiAlong, elInGuidePosSigma, elInFidRoiTighten,
    elInProfileWidthRatio, elInTestOffset, elInTestMinDist, elInBetaModeT,
    elInTestSigma, elInMagentaPenalty, elInMadMult,
    elInStripLengthMm, elInStripWidthMm, elInControlGuessX,
    elInFidRectL, elInFidRectW, elInFidSquare,
    elSelLocalBg, elInAlsLambda, elInAlsLogP, elInLocalLambda, elInPeakSmooth,
    elChkAdaptiveWin, elInAdaptiveGainPct, elInPeakWinMult,
    elSelRollingN, elSelEsd, elInLockDevPct, elInLockMaxCulled
  ]) {
    if (el) el.addEventListener('change', onLfaChange);
  }

  // Category 5: Connection & Session
  elInPhoneUrl.addEventListener('change', () => {
    state.phoneBaseUrl = elInPhoneUrl.value.trim() || state.phoneBaseUrl;
    saveSettings();
    renderQr();
  });
  elInSignalServer.addEventListener('change', () => {
    state.signalServer = elInSignalServer.value.trim() || P2P.DEFAULT_SIGNAL_SERVER;
    saveSettings();
    startNewPairingSession(false);
  });

  if (isExt && chrome.runtime && chrome.runtime.onMessage) {
    chrome.runtime.onMessage.addListener((msg) => {
      if (!msg) return;
      if (msg.type === 'FIA_CAPTURE_TRIGGER') {
        requestRemoteCapture(msg.tabId || null);
      } else if (msg.type === 'FIA_SHEET_ROW_UPDATED' && msg.rowData) {
        const rd = msg.rowData;
        if (rd && rd.rowNum) {
          lastPolledCursorKey = ''; // allow next poll to sync key cleanly
        }
        applySheetRowResponse(rd, { silent: true });
      }
    });
  }

  // Lightweight Side Panel cursor poller via chrome.scripting (works even on already-open
  // Google Sheets tabs after extension reload AND when switching between Google Sheets tabs!).
  // Only fetches sheet TSV when (tabId, spreadsheet, gid, rowNum) actually changes.
  function startSheetCursorPoller() {
    if (!isExt || !chrome.runtime || !chrome.runtime.sendMessage) return;
    setInterval(() => {
      if (sheetPollInFlight || document.hidden) return;
      sheetPollInFlight = true;
      try {
        chrome.runtime.sendMessage(
          { type: 'FIA_POLL_ACTIVE_SHEET_CURSOR', lastKey: lastPolledCursorKey },
          (res) => {
            sheetPollInFlight = false;
            if (chrome.runtime.lastError || !res || !res.ok) return;
            if (res.unchanged) return;
            lastPolledCursorKey = res.cursorKey || '';
            if (res.rowData) {
              applySheetRowResponse(res.rowData, { silent: true });
            }
          }
        );
      } catch (_) {
        sheetPollInFlight = false;
      }
    }, 350);
  }

  // Boot
  (async function boot() {
    renderVersionBadge();
    renderBlankSheetPlot();
    const hadSaved = await loadSettings();
    await initPresets(hadSaved);
    syncInputsFromState();
    saveSettings();
    pullAndPlotSheetRow({ silent: true, forceRefresh: false });
    startSheetCursorPoller();
    await startNewPairingSession(false);
  })();
})();
