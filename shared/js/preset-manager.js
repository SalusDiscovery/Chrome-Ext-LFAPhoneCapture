/**
 * preset-manager.js — Version-Controlled Assay Preset Manager & Dirty-State Tracker
 *
 * Separates shareable assay/analysis parameters (version-controlled JSON files in `presets/`
 * or saved/loaded from disk) from machine-local preferences (hotkey, chime, broker URL).
 * Provides deterministic dirty-state detection ("EDITED" badge + exact changed parameter list)
 * and clean git-ready JSON serialization.
 *
 * Works in both Browser / Chrome Side Panel (window.FIAPresetManager) and Node.js (CommonJS).
 */
(function(global) {
  'use strict';

  const TOP_KEYS = [
    'pxTestSide',
    'pxOtherSide',
    'vectorSource',
    'autoInsertSheets',
    'autoAdvanceRow',
    'requireLocked'
  ];

  const LFA_KEYS = [
    'registration_mode',
    'guide_orientation',
    'fiducial_guide_fill_frac',
    'guide_roi_along_frac',
    'guide_roi_perp_frac',
    'guide_pos_sigma_frac',
    'fiducial_roi_tighten_frac',
    'calibration_mode',
    'control_side',
    'hydration_state',
    'strip_length_mm',
    'strip_width_mm',
    'control_guess_norm_x',
    'fiducial_rect_l_mm',
    'fiducial_rect_w_mm',
    'fiducial_square_mm',
    'fiducial_offset_l_mm',
    'fiducial_offset_w_mm',
    'channel',
    'conjugate_color',
    'profile_width_ratio',
    'local_bg_mode',
    'als_lambda_factor',
    'als_p',
    'local_als_lambda_mult',
    'peak_smooth_mult',
    'adaptive_peak_window',
    'adaptive_auc_gain_thresh',
    'peak_win_mult',
    'rolling_frames',
    'rolling_outlier_confidence',
    'test_offset_mm',
    'test_min_dist_mm',
    'test_beta_mode_t',
    'test_use_beta',
    'test_search_sigma_mm',
    'magenta_ratio_penalty',
    'min_peak_mad_mult',
    'lock_max_ctrl_rel_dev',
    'lock_max_culled_outliers',
    'lock_require_zero_outliers',
    'compute_auc'
  ];

  function normVal(v) {
    if (typeof v === 'number') {
      if (!Number.isFinite(v)) return null;
      // Round to 6 significant digits to avoid floating-point false dirty flags (e.g. 10^-5.5 vs 3.16227766e-6)
      return Number(v.toPrecision(6));
    }
    return v;
  }

  function valuesEqual(a, b) {
    const na = normVal(a);
    const nb = normVal(b);
    if (typeof na === 'number' && typeof nb === 'number') {
      const tol = Math.max(1e-9, Math.abs(na) * 1e-5, Math.abs(nb) * 1e-5);
      return Math.abs(na - nb) <= tol;
    }
    return na === nb;
  }

  /**
   * Extract a normalized, deep-cloned snapshot of ONLY the preset-controlled assay parameters
   * from a full Side Panel `state` object.
   */
  function extractPresetPayload(state) {
    const out = { lfaConfig: {} };
    if (!state || typeof state !== 'object') return out;
    for (const k of TOP_KEYS) {
      if (state[k] !== undefined) out[k] = state[k];
    }
    const lc = (state.lfaConfig && typeof state.lfaConfig === 'object') ? state.lfaConfig : {};
    for (const k of LFA_KEYS) {
      if (lc[k] !== undefined) out.lfaConfig[k] = lc[k];
    }
    return out;
  }

  /**
   * Apply a parsed preset object (either `{ settings: { ... } }` or `{ lfaConfig: { ... } }`
   * or a raw `lfaConfig` JSON) into `state`, leaving machine-local preferences untouched.
   */
  function applyPresetToState(state, presetObj) {
    if (!state || !presetObj || typeof presetObj !== 'object') return state;
    const src = (presetObj.settings && typeof presetObj.settings === 'object')
      ? presetObj.settings
      : presetObj;

    for (const k of TOP_KEYS) {
      if (src[k] !== undefined) state[k] = src[k];
    }
    const lcSrc = (src.lfaConfig && typeof src.lfaConfig === 'object')
      ? src.lfaConfig
      : src;
    if (!state.lfaConfig || typeof state.lfaConfig !== 'object') state.lfaConfig = {};
    for (const k of LFA_KEYS) {
      if (lcSrc[k] !== undefined) state.lfaConfig[k] = lcSrc[k];
    }
    // Keep registration_mode consistent with guide_orientation
    if (state.lfaConfig.guide_orientation) {
      state.lfaConfig.registration_mode =
        state.lfaConfig.guide_orientation === 'auto' ? 'auto_strip' : 'guide_assisted';
    }
    // In calibrated SmartFiducial mode, manual control_side is auto/disabled
    if (state.lfaConfig.calibration_mode === 'smart_fiducial') {
      state.lfaConfig.control_side = 'auto';
    }
    return state;
  }

  /**
   * Compare current `state` against a stored `baselinePayload` snapshot.
   * Returns `{ dirty: boolean, changedKeys: string[] }`.
   */
  function diffAgainstBaseline(state, baselinePayload) {
    if (!baselinePayload || typeof baselinePayload !== 'object') {
      return { dirty: false, changedKeys: [] };
    }
    const cur = extractPresetPayload(state);
    const base = extractPresetPayload(baselinePayload);
    const changed = [];

    for (const k of TOP_KEYS) {
      if (base[k] === undefined) continue;
      if (!valuesEqual(cur[k], base[k])) changed.push(k);
    }
    const curLc = cur.lfaConfig || {};
    const baseLc = base.lfaConfig || {};
    for (const k of LFA_KEYS) {
      if (baseLc[k] === undefined) continue;
      if (!valuesEqual(curLc[k], baseLc[k])) changed.push(k);
    }
    return { dirty: changed.length > 0, changedKeys: changed };
  }

  /**
   * Validate and parse a JSON preset string loaded from disk, repo, or URL.
   */
  function parsePresetJson(rawText, fallbackName) {
    const parsed = JSON.parse(String(rawText || ''));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('Preset JSON must be an object.');
    }
    const settingsObj = (parsed.settings && typeof parsed.settings === 'object')
      ? parsed.settings
      : parsed;
    const lc = (settingsObj.lfaConfig && typeof settingsObj.lfaConfig === 'object')
      ? settingsObj.lfaConfig
      : settingsObj;

    const hasKnownKey =
      TOP_KEYS.some((k) => settingsObj[k] !== undefined) ||
      LFA_KEYS.some((k) => lc[k] !== undefined);
    if (!hasKnownKey) {
      throw new Error('JSON file does not contain any recognized LFA parameters.');
    }

    const cleanName = String(parsed.name || fallbackName || 'Custom Preset').trim();
    const cleanId = String(parsed.id || cleanName.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'custom');

    return {
      schema_version: String(parsed.schema_version || '1.0'),
      id: cleanId,
      name: cleanName,
      description: String(parsed.description || '').trim(),
      settings: extractPresetPayload({
        ...settingsObj,
        lfaConfig: lc
      })
    };
  }

  /**
   * Serialize current assay parameters into a clean, version-controllable JSON string.
   */
  function serializePresetJson(meta, state) {
    const m = meta || {};
    const payload = {
      schema_version: '1.0',
      id: String(m.id || 'custom-lfa'),
      name: String(m.name || 'Custom LFA Preset'),
      description: String(m.description || 'Exported from FIA LFA Phone Capture'),
      saved_at: new Date().toISOString(),
      ext_version: String(m.extVersion || ''),
      settings: extractPresetPayload(state)
    };
    return JSON.stringify(payload, null, 2) + '\n';
  }

  const api = {
    TOP_KEYS,
    LFA_KEYS,
    extractPresetPayload,
    applyPresetToState,
    diffAgainstBaseline,
    parsePresetJson,
    serializePresetJson
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  } else {
    global.FIAPresetManager = api;
  }
})(typeof window !== 'undefined' ? window : globalThis);
