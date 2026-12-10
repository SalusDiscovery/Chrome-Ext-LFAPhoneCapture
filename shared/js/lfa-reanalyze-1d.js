/**
 * lfa-reanalyze-1d.js — Exact Zero-Dependency 1D Re-Analysis Engine for Plotted Sheet Rows.
 *
 * Mirrors C++ fia::tools (Pentadiagonal LDL^T baselineALS, rollGaussian1D, Warrick
 * evalWindowAUC, Control-driven adaptive window knee optimization, and finite-support
 * Beta Test-line prior) so users can interactively tune background subtraction, peak
 * smoothing, and shoulder window parameters directly on any plotted spreadsheet row!
 */
(function(global) {
  'use strict';

  function clamp(v, lo, hi) {
    return v < lo ? lo : (v > hi ? hi : v);
  }

  function rollGaussian1D(arr, widthPx) {
    const n = arr.length;
    if (n === 0 || !(widthPx > 0.5)) return Float32Array.from(arr);
    const sigma = Math.max(0.4, widthPx / 2.35482);
    const rad = Math.max(1, Math.ceil(3.0 * sigma));
    const k = new Float64Array(2 * rad + 1);
    let ksum = 0;
    for (let j = -rad; j <= rad; j++) {
      const w = Math.exp(-0.5 * (j * j) / (sigma * sigma));
      k[j + rad] = w;
      ksum += w;
    }
    for (let j = 0; j < k.length; j++) k[j] /= ksum;

    const out = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      let s = 0;
      for (let j = -rad; j <= rad; j++) {
        const idx = clamp(i + j, 0, n - 1);
        s += arr[idx] * k[j + rad];
      }
      out[i] = s;
    }
    return out;
  }

  // Exact illumination-invariant baseline-relative contrast stretch (matches tools/src/signal.cpp adjustIntensity):
  // Maps local membrane baseline bg[i] -> 0 while pinning full darkness 255 -> 255:
  //   sig_rel[i] = (x[i] - bg[i]) * (255 / (255 - bg[i]))
  function adjustIntensityVec(x, bgVec, oldMax, newMin, newMax) {
    const n = Math.min(x.length, bgVec.length);
    const out = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      const denom = oldMax - bgVec[i];
      const ratio = Math.abs(denom) > 1e-6 ? ((newMax - newMin) / denom) : 0.0;
      out[i] = (x[i] - bgVec[i]) * ratio + newMin;
    }
    return out;
  }

  // Exact O(N) Pentadiagonal SPD LDL^T Asymmetric Least Squares baseline (matches tools/src/signal.cpp)
  function baselineALS(y, lambda, p, maxIter, presmoothW) {
    const n = y.length;
    const sm = (presmoothW > 0.5) ? rollGaussian1D(y, presmoothW) : Float32Array.from(y);
    if (n < 3) return { baseline: sm, corrected: new Float32Array(n), smoothed: sm };

    const g0 = new Float64Array(n).fill(6.0 * lambda);
    const g1 = new Float64Array(n - 1).fill(-4.0 * lambda);
    const g2 = new Float64Array(n - 2).fill(1.0 * lambda);
    if (n === 3) {
      g0[0] = lambda; g0[1] = 4 * lambda; g0[2] = lambda;
      g1[0] = -2 * lambda; g1[1] = -2 * lambda;
    } else {
      g0[0] = lambda; g0[1] = 5 * lambda; g0[n - 2] = 5 * lambda; g0[n - 1] = lambda;
      g1[0] = -2 * lambda; g1[n - 2] = -2 * lambda;
    }

    const w = new Float64Array(n).fill(1.0);
    const dBuf = new Float64Array(n);
    const l1 = new Float64Array(n - 1);
    const l2 = new Float64Array(n - 2);
    const yBuf = new Float64Array(n);
    const z = new Float64Array(n);
    const nIter = Math.max(1, maxIter || 25);

    for (let it = 0; it < nIter; it++) {
      for (let i = 0; i < n; i++) {
        let d = w[i] + g0[i];
        if (i >= 1) d -= l1[i - 1] * l1[i - 1] * dBuf[i - 1];
        if (i >= 2) d -= l2[i - 2] * l2[i - 2] * dBuf[i - 2];
        if (d < 1e-18) d = 1e-18;
        dBuf[i] = d;
        if (i + 1 < n) {
          let b = g1[i];
          if (i >= 1) b -= l2[i - 1] * l1[i - 1] * dBuf[i - 1];
          l1[i] = b / d;
        }
        if (i + 2 < n) l2[i] = g2[i] / d;
      }
      for (let i = 0; i < n; i++) {
        let rhs = w[i] * sm[i];
        if (i >= 1) rhs -= l1[i - 1] * yBuf[i - 1];
        if (i >= 2) rhs -= l2[i - 2] * yBuf[i - 2];
        yBuf[i] = rhs;
      }
      for (let i = n - 1; i >= 0; i--) {
        let zv = yBuf[i] / dBuf[i];
        if (i + 1 < n) zv -= l1[i] * z[i + 1];
        if (i + 2 < n) zv -= l2[i] * z[i + 2];
        z[i] = zv;
      }
      let changed = false;
      for (let i = 0; i < n; i++) {
        const nw = (sm[i] > z[i]) ? p : ((sm[i] < z[i]) ? (1.0 - p) : 0.0);
        if (nw !== w[i]) { w[i] = nw; changed = true; }
      }
      if (!changed && it > 0) break;
    }

    const baseline = new Float32Array(n);
    const corrected = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      baseline[i] = z[i];
      corrected[i] = y[i] - z[i];
    }
    return { baseline, corrected, smoothed: sm };
  }

  function evalWindowAUC(y, winStart, winWidth, subtractChord, prec) {
    const nTotal = y.length;
    if (winWidth < 3 || winStart < 0 || winStart + winWidth > nTotal) return null;
    const n = winWidth;
    const y0 = y[winStart];
    const yn = y[winStart + n - 1];
    const m = (yn - y0) / (n - 1);
    const pTol = Math.max(0, prec || 1e-4);
    const center = (n - 1) >> 1;
    const lineAt = (k) => y0 + m * k;
    const diffAt = (k) => y[winStart + k] - lineAt(k);

    let x1 = -1;
    for (let k = center; k >= 0; k--) {
      if (!(diffAt(k) > pTol)) { x1 = k; break; }
    }
    if (x1 < 0) return null;
    if (diffAt(x1) < -pTol) x1 += 1;

    let x2 = -1;
    for (let k = center; k < n; k++) {
      if (!(diffAt(k) > pTol)) { x2 = k; break; }
    }
    if (x2 < 0) return null;
    if (diffAt(x2) < -pTol) x2 -= 1;
    if (x1 >= x2 || x1 < 0 || x2 >= n) return null;

    let bestK = x1;
    let bestV = y[winStart + x1];
    for (let k = x1 + 1; k <= x2; k++) {
      const v = y[winStart + k];
      if (v > bestV) { bestV = v; bestK = k; }
    }

    const gx1 = winStart + x1;
    const gx2 = winStart + x2;
    const gpeak = winStart + bestK;
    let aucZero = 0;
    for (let i = gx1; i < gx2; i++) {
      aucZero += 0.5 * (Math.max(0, y[i]) + Math.max(0, y[i + 1]));
    }
    const chordArea = 0.5 * (lineAt(x1) + lineAt(x2)) * (x2 - x1);
    const aucChord = aucZero - chordArea;
    return {
      valid: true,
      x1: gx1,
      x2: gx2,
      peakIndex: gpeak,
      peakMax: bestV,
      chordAtPeak: lineAt(bestK),
      auc: subtractChord ? Math.max(0, aucChord) : Math.max(0, aucZero),
      aucZero: Math.max(0, aucZero),
      aucChord
    };
  }

  function evalBetaPosWeight(candXmm, expOffMm, dMin, modeT, sigMm) {
    const dirSign = expOffMm >= 0 ? 1 : -1;
    const dMm = candXmm * dirSign;
    const dMode = Math.abs(expOffMm);
    const mt = clamp(modeT, 0.05, 0.95);
    const s = Math.max(0.25, sigMm);
    if (dMode > dMin + 0.1) {
      const winLen = (dMode - dMin) / mt;
      const dMax = dMin + winLen;
      if (dMm <= dMin || dMm >= dMax) return 0;
      const t = (dMm - dMin) / winLen;
      const ratio = winLen / s;
      const k = clamp(mt * (1 - mt) * ratio * ratio, 2.0, 40.0);
      return Math.exp(k * (mt * Math.log(t / mt) + (1 - mt) * Math.log((1 - t) / (1 - mt))));
    }
    const err = candXmm - expOffMm;
    return Math.exp(-0.5 * (err * err) / (s * s));
  }

  /**
   * Re-analyze an already-parsed spreadsheet row (`parsed.vectors.x_mm` & `smooth`)
   * with user-editable background subtraction, peak smoothing, and adaptive/fixed Warrick
   * window parameters!
   */
  function reanalyzeParsedRow(parsed, params) {
    if (!parsed || !parsed.ok || !parsed.vectors || !parsed.vectors.x_mm) {
      return parsed;
    }
    const xArr = parsed.vectors.x_mm;
    const rawIn = parsed.vectors.smooth;
    const L = xArr.length;
    if (L < 16) return parsed;

    const ppm = (L > 1 && Math.abs(xArr[L - 1] - xArr[0]) > 1e-6)
      ? (L - 1) / Math.abs(xArr[L - 1] - xArr[0])
      : 24.0;
    const swPx = Math.max(5, Math.round(0.9 * ppm));

    const p = Object.assign({
      als_lambda_factor: 8.0,
      als_p: 3.162e-6,
      local_als_lambda_mult: 2.0,
      local_bg_win_mult: 1.5,
      peak_smooth_mult: 0.35,
      adaptive_peak_window: true,
      adaptive_auc_gain_thresh: 0.055,
      peak_win_mult: 3.2,
      local_bg_mode: 'warrick',
      test_offset_mm: -5.0,
      test_min_dist_mm: 3.5,
      test_beta_mode_t: 0.2,
      test_search_sigma_mm: 1.5,
      presmooth_w: 0
    }, params || {});

    // 1. Step-1 Global ALS baseline + illumination-invariant scaling (for raw rows) or residual correction
    const globalLambda = Math.max(1.0, swPx * p.als_lambda_factor);
    const step1 = baselineALS(rawIn, globalLambda, p.als_p, 25, p.presmooth_w);
    const isRawSource = String(parsed.vecSource || '').toLowerCase() === 'raw';
    const sigRel = isRawSource
      ? adjustIntensityVec(step1.smoothed, step1.baseline, 255.0, 0.0, 255.0)
      : step1.corrected;

    // 2. Peak Gaussian smoothing
    const quantW = p.peak_smooth_mult > 0.01 ? Math.max(1.5, p.peak_smooth_mult * swPx) : 0;
    const z3 = quantW > 0 ? rollGaussian1D(sigRel, quantW) : Float32Array.from(sigRel);

    // Locate Control peak near x_mm == 0
    let cIdx = 0, bestA = Infinity;
    for (let i = 0; i < L; i++) {
      const a = Math.abs(xArr[i]);
      if (a < bestA) { bestA = a; cIdx = i; }
    }
    const cSrch = Math.max(2, Math.floor(0.5 * swPx));
    for (let i = Math.max(1, cIdx - cSrch); i <= Math.min(L - 2, cIdx + cSrch); i++) {
      if (z3[i] > z3[cIdx]) cIdx = i;
    }

    // 3. Adaptive or fixed Warrick window width on Control peak
    let wAuc = Math.max(5, Math.round(p.peak_win_mult * swPx));
    if (wAuc % 2 === 0) wAuc++;
    wAuc = Math.min(wAuc, Math.max(5, L - 2));

    if (p.adaptive_peak_window && L >= 24 && z3[cIdx] >= 8.0) {
      let wMin = Math.max(9, Math.round(1.2 * swPx));
      if (wMin % 2 === 0) wMin++;
      let wMax = Math.max(wMin + 4, Math.round(4.6 * swPx));
      if (p.test_min_dist_mm > 0.5) {
        const sepCap = Math.round(0.95 * p.test_min_dist_mm * ppm);
        if (sepCap > wMin + 4) wMax = Math.min(wMax, sepCap);
      }
      wMax = Math.min(wMax, Math.max(wMin, L - 4));
      if (wMax % 2 === 0) wMax--;

      const stepW = Math.max(2, 2 * Math.max(1, Math.round(0.14 * swPx)));
      const cHeight = z3[cIdx];
      let prevAuc = -1, prevSpan = -1, prevW = wMin, bestW = wAuc, found = false;

      for (let wt = wMin; wt <= wMax; wt += stepW) {
        let bestWp = null;
        const halfT = (wt - 1) >> 1;
        for (let sh = -2; sh <= 2; sh++) {
          const st = cIdx + sh - halfT;
          const wp = evalWindowAUC(z3, st, wt, false, 1e-4);
          if (!wp || cIdx < wp.x1 || cIdx > wp.x2) continue;
          if (!bestWp || wp.aucZero > bestWp.aucZero) bestWp = wp;
        }
        if (!bestWp) continue;
        const span = bestWp.x2 - bestWp.x1;
        if (prevAuc >= 0) {
          if (span < prevSpan - 2 || bestWp.aucZero < prevAuc) {
            bestW = prevW; found = true; break;
          }
          const normGain = ((bestWp.aucZero - prevAuc) / Math.max(1, wt - prevW)) / cHeight;
          if (normGain <= p.adaptive_auc_gain_thresh) {
            bestW = wt; found = true; break;
          }
        }
        prevAuc = bestWp.aucZero;
        prevSpan = span;
        prevW = wt;
      }
      if (!found && prevAuc >= 0) bestW = prevW;
      if (bestW % 2 === 0) bestW++;
      wAuc = clamp(bestW, 9, Math.max(9, L - 2));
    }

    const halfW = wAuc >> 1;
    const bgHalfW = Math.max(p.local_bg_win_mult * swPx, 0.72 * wAuc);
    const localLambda = globalLambda * Math.max(0.25, p.local_als_lambda_mult);

    const quantifyAt = (anchorIdx, isControl, sLoLim, sHiLim) => {
      const winLo = clamp(Math.floor(anchorIdx - bgHalfW), 0, L - 1);
      const winHi = clamp(Math.ceil(anchorIdx + bgHalfW), 0, L - 1);
      const slice = sigRel.subarray(winLo, winHi + 1);
      const lAls = baselineALS(slice, localLambda, p.als_p, 25, 0);

      const halfSearch = isControl ? (0.5 * swPx) : (0.5 * bgHalfW);
      const sLoG = clamp(Math.ceil(Math.max(anchorIdx - halfSearch, sLoLim)), 0, L - 1);
      const sHiG = clamp(Math.floor(Math.min(anchorIdx + halfSearch, sHiLim)), sLoG, L - 1);

      const padLo = clamp(sLoG - halfW, 0, L - 1);
      const padHi = clamp(sHiG + halfW, padLo, L - 1);
      const diffPad = new Float32Array(padHi - padLo + 1);
      for (let gi = padLo; gi <= padHi; gi++) {
        const bi = clamp(gi - winLo, 0, lAls.baseline.length - 1);
        diffPad[gi - padLo] = z3[gi] - lAls.baseline[bi];
      }

      const effW = Math.min(wAuc, diffPad.length);
      let bestWp = null;
      if (effW >= 5) {
        for (let st = 0; st + effW <= diffPad.length; st++) {
          const wp = evalWindowAUC(diffPad, st, effW, false, 1e-4);
          if (!wp) continue;
          const gp = padLo + wp.peakIndex;
          if (gp < sLoG || gp > sHiG) continue;
          if (!bestWp || wp.auc > bestWp.auc) {
            bestWp = { ...wp, x1: wp.x1 + padLo, x2: wp.x2 + padLo, peakIndex: gp };
          }
        }
      }

      if (bestWp) {
        const bi = clamp(bestWp.peakIndex - winLo, 0, lAls.baseline.length - 1);
        const bgAtPk = lAls.baseline[bi];
        return {
          signal: Math.max(0, z3[bestWp.peakIndex] - bgAtPk),
          auc: bestWp.auc,
          peak_x_mm: xArr[bestWp.peakIndex],
          left_x_mm: xArr[bestWp.x1],
          right_x_mm: xArr[bestWp.x2],
          edges_valid: true
        };
      }
      // Fallback max in range
      let bestI = sLoG;
      for (let gi = sLoG + 1; gi <= sHiG; gi++) if (z3[gi] > z3[bestI]) bestI = gi;
      const bi = clamp(bestI - winLo, 0, lAls.baseline.length - 1);
      return {
        signal: Math.max(0, z3[bestI] - lAls.baseline[bi]),
        auc: 0,
        peak_x_mm: xArr[bestI],
        left_x_mm: xArr[sLoG],
        right_x_mm: xArr[sHiG],
        edges_valid: false
      };
    };

    // Quantify Control
    const cMeas = quantifyAt(cIdx, true, Math.max(2, cIdx - swPx), Math.min(L - 3, cIdx + swPx));

    // Locate & quantify Test line using finite Beta prior along assumed negative direction
    const expOff = -Math.abs(p.test_offset_mm || 5.0);
    const dMin = Math.max(0, p.test_min_dist_mm);
    const modeT = clamp(p.test_beta_mode_t, 0.05, 0.95);
    const dMax = dMin + (Math.abs(expOff) - dMin) / modeT;
    const zLo = clamp(Math.ceil(cIdx - dMax * ppm), 2, L - 3);
    const zHi = clamp(Math.floor(cIdx - dMin * ppm), zLo, L - 3);

    let bestTIdx = clamp(Math.round(cIdx + expOff * ppm), zLo, zHi);
    let bestScore = -1;
    if (p.local_bg_mode === 'warrick' && wAuc >= 5 && zHi > zLo + 2) {
      // Unified Pure-Warrick candidate discovery matching C++ lfa_computer.cpp:
      // rank every valid Warrick peak in [dMin, dMax] by local chord prominence * W_Beta(d).
      const stLo = Math.max(0, zLo - halfW);
      const stHi = Math.min(L - wAuc, zHi - halfW);
      for (let st = stLo; st <= stHi; st++) {
        const wp = evalWindowAUC(z3, st, wAuc, true, 1e-4);
        if (!wp || wp.peakIndex < zLo || wp.peakIndex > zHi) continue;
        const prom = Math.max(0, wp.peakMax - wp.chordAtPeak);
        if (!(prom > 0)) continue;
        const w = evalBetaPosWeight(xArr[wp.peakIndex], expOff, dMin, modeT, p.test_search_sigma_mm);
        const sc = prom * w;
        if (sc > bestScore) { bestScore = sc; bestTIdx = wp.peakIndex; }
      }
    }
    if (bestScore < 0) {
      for (let i = zLo + 1; i < zHi; i++) {
        if (z3[i] >= z3[i - 1] && z3[i] >= z3[i + 1] && z3[i] > 0) {
          const w = evalBetaPosWeight(xArr[i], expOff, dMin, modeT, p.test_search_sigma_mm);
          const sc = z3[i] * w;
          if (sc > bestScore) { bestScore = sc; bestTIdx = i; }
        }
      }
    }
    const tMeas = quantifyAt(bestTIdx, false, zLo, zHi);

    const cSig = cMeas.signal;
    const cAuc = cMeas.auc;
    let maxVal = 150;
    for (let i = 0; i < L; i++) if (z3[i] > maxVal) maxVal = z3[i];
    const yMax = Math.max(150, Math.ceil((maxVal * 1.12) / 25) * 25);

    const newPkt = JSON.parse(JSON.stringify(parsed.packet));
    newPkt.data.display.plot_y_max = yMax;
    newPkt.data.quality.peak_window_px = wAuc;
    newPkt.data.quality.peak_window_mm = Number((wAuc / ppm).toFixed(2));
    newPkt.data.control = Object.assign({}, newPkt.data.control, cMeas);
    const baseLine = (newPkt.data.lines && newPkt.data.lines[0]) || { id: 'T_A' };
    newPkt.data.lines = [Object.assign({}, baseLine, tMeas, {
      expected_x_mm: expOff,
      ratio_to_control: cSig > 1e-6 ? tMeas.signal / cSig : 0,
      auc_ratio_to_control: cAuc > 1e-6 ? tMeas.auc / cAuc : 0
    })];

    return {
      ...parsed,
      yMax,
      peakWindowPx: wAuc,
      peakWindowMm: wAuc / ppm,
      packet: newPkt,
      vectors: {
        x_mm: xArr,
        sig_rel: sigRel,
        smooth: z3,
        raw: rawIn,
        bg: step1.baseline
      }
    };
  }

  const api = {
    rollGaussian1D,
    baselineALS,
    evalWindowAUC,
    reanalyzeParsedRow
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  } else {
    global.LFAReanalyze1D = api;
  }
})(typeof window !== 'undefined' ? window : globalThis);
