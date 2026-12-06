/**
 * row-formatter.js — Zero-Interpolation Raw Pixel-Indexed TSV Row Formatter
 * & First-Acquisition Span Advisor for Chrome-Ext-LFACapture.
 *
 * Works in both Browser / Chrome Side Panel (window.LFARowFormatter) and Node.js (CommonJS).
 */
(function(global) {
  'use strict';

  const DEFAULT_OPTIONS = {
    pxTestSide: 160,
    pxOtherSide: 50,
    vectorSource: 'smooth', // 'smooth' | 'sig_rel' | 'raw'
    decimals: 2,
    ratioDecimals: 3
  };

  function cleanCell(v) {
    if (v === null || v === undefined) return '';
    if (typeof v === 'number') {
      return Number.isFinite(v) ? String(v) : '';
    }
    return String(v).replace(/[\t\r\n]+/g, ' ').trim();
  }

  function fmtNum(v, d) {
    if (typeof v !== 'number' || !Number.isFinite(v)) return '';
    return v.toFixed(d);
  }

  function sanitizeSpan(n, fallback) {
    const v = Math.round(Number(n));
    if (!Number.isFinite(v) || v < 0) return fallback;
    return Math.min(2000, v);
  }

  function pad2(n) {
    return n < 10 ? '0' + n : String(n);
  }

  function makeCaptureId(seqNum, dateObj) {
    const d = dateObj || new Date();
    const ymd = `${d.getFullYear()}${pad2(d.getMonth() + 1)}${pad2(d.getDate())}`;
    const seq = String(Math.max(1, seqNum | 0)).padStart(4, '0');
    return `${ymd}-${seq}`;
  }

  function formatTimestamp(dateObj) {
    const d = dateObj || new Date();
    return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
  }

  /**
   * Resolve full-resolution profile arrays (preferring zero-copy binary Float32Array
   * side-channel from fia-worker.js, falling back to packet.vectors).
   */
  function resolveVectors(packet, vectors) {
    const src = (vectors && vectors.x_mm && vectors.x_mm.length)
      ? vectors
      : (packet && packet.vectors ? packet.vectors : null);
    if (!src || !src.x_mm || src.x_mm.length === 0) return null;
    return src;
  }

  /**
   * Determine the exact integer Control peak index (idxC) and flip-invariant
   * step direction toward the Test-line side so Test is ALWAYS negative offsets.
   */
  function resolveControlGeometry(packet, vecObj) {
    const xMm = vecObj.x_mm;
    const len = xMm.length;
    let idxC = 0;
    let bestAbs = Infinity;
    for (let i = 0; i < len; i++) {
      const a = Math.abs(xMm[i]);
      if (a < bestAbs) {
        bestAbs = a;
        idxC = i;
      }
    }

    const dx = len > 1 ? (xMm[len - 1] - xMm[0]) : 1;
    const xIncreasesWithIdx = dx >= 0;

    // Determine which side of x_mm = 0 holds the Test line(s)
    const lines = (packet && packet.data && Array.isArray(packet.data.lines)) ? packet.data.lines : [];
    const firstLine = lines[0] || null;
    let testIsNegMm = true;
    if (firstLine && Number.isFinite(firstLine.expected_x_mm) && Math.abs(firstLine.expected_x_mm) > 1e-4) {
      testIsNegMm = firstLine.expected_x_mm < 0;
    } else if (firstLine && Number.isFinite(firstLine.peak_x_mm) && Math.abs(firstLine.peak_x_mm) > 1e-4) {
      testIsNegMm = firstLine.peak_x_mm < 0;
    } else if (packet && packet.data && packet.data.pose && Number.isFinite(packet.data.pose.control_norm_x)) {
      testIsNegMm = packet.data.pose.control_norm_x >= 0.5;
    }

    // Index increment stepping 1 pixel from Control TOWARD the Test-line side
    let testStep;
    if (xIncreasesWithIdx) {
      testStep = testIsNegMm ? -1 : 1;
    } else {
      testStep = testIsNegMm ? 1 : -1;
    }

    // Sign multiplier converting packet x_mm into canonical output sign (Test = negative, Other = positive)
    const mmToCanonicalSign = testIsNegMm ? 1 : -1;

    // Available valid raw samples strictly to each side of idxC
    const availTestPx = (testStep === -1) ? idxC : (len - 1 - idxC);
    const availOtherPx = (testStep === -1) ? (len - 1 - idxC) : idxC;

    const ppm = (packet && packet.data && packet.data.pose && Number.isFinite(packet.data.pose.px_per_mm) && packet.data.pose.px_per_mm > 0)
      ? packet.data.pose.px_per_mm
      : (len > 1 && Math.abs(xMm[len - 1] - xMm[0]) > 1e-6 ? (len - 1) / Math.abs(xMm[len - 1] - xMm[0]) : 10.0);

    return {
      len,
      idxC,
      testStep,
      mmToCanonicalSign,
      availTestPx,
      availOtherPx,
      ppm
    };
  }

  /**
   * Convert a pair of left/right mm boundaries (or single mm position) into exact
   * pixel offsets relative to Control peak (Test side ALWAYS negative).
   */
  function mmToPx(mm, geom) {
    if (typeof mm !== 'number' || !Number.isFinite(mm)) return null;
    return mm * geom.ppm * geom.mmToCanonicalSign;
  }

  function rangeMmToPx(leftMm, rightMm, geom) {
    const a = mmToPx(leftMm, geom);
    const b = mmToPx(rightMm, geom);
    if (a === null || b === null) return { leftPx: null, rightPx: null };
    return {
      leftPx: Math.min(a, b),
      rightPx: Math.max(a, b)
    };
  }

  /**
   * Extract exact, uninterpolated raw profile samples relative to Control peak (offset 0).
   * Offsets run from -pxTestSide (Test side) .. 0 (Control) .. +pxOtherSide (Opposite side).
   */
  function extractRawPixelSlice(packet, vectors, options) {
    const opts = Object.assign({}, DEFAULT_OPTIONS, options || {});
    const pxTestSide = sanitizeSpan(opts.pxTestSide, DEFAULT_OPTIONS.pxTestSide);
    const pxOtherSide = sanitizeSpan(opts.pxOtherSide, DEFAULT_OPTIONS.pxOtherSide);
    const sourceKey = opts.vectorSource || 'smooth';

    const vecObj = resolveVectors(packet, vectors);
    if (!vecObj) {
      return {
        ok: false,
        geom: null,
        pxTestSide,
        pxOtherSide,
        sourceKey,
        values: new Array(pxTestSide + pxOtherSide + 1).fill(null),
        emptyTestCount: pxTestSide,
        emptyOtherCount: pxOtherSide
      };
    }

    const arr = vecObj[sourceKey] || vecObj.smooth || vecObj.sig_rel || vecObj.raw;
    const geom = resolveControlGeometry(packet, vecObj);
    const total = pxTestSide + pxOtherSide + 1;
    const values = new Array(total);
    let emptyTestCount = 0;
    let emptyOtherCount = 0;

    for (let i = 0; i < total; i++) {
      const k = i - pxTestSide; // -pxTestSide .. 0 .. +pxOtherSide
      // Negative k moves toward Test side (testStep), positive k moves away (-testStep)
      const rawIdx = geom.idxC + (-k) * geom.testStep;
      if (arr && rawIdx >= 0 && rawIdx < arr.length && Number.isFinite(arr[rawIdx])) {
        values[i] = arr[rawIdx];
      } else {
        values[i] = null;
        if (k < 0) emptyTestCount++;
        else if (k > 0) emptyOtherCount++;
      }
    }

    return {
      ok: true,
      geom,
      pxTestSide,
      pxOtherSide,
      sourceKey,
      values,
      emptyTestCount,
      emptyOtherCount
    };
  }

  function roundUp10(v) {
    return Math.max(20, Math.ceil(v / 10) * 10);
  }

  function roundNearest10(v) {
    return Math.max(20, Math.round(v / 10) * 10);
  }

  /**
   * Smart first-acquisition check: verifies that configured (pxTestSide, pxOtherSide)
   * safely encompass the Test peak + Warrick shoulders and Control outer shoulder
   * without leaving excessive empty padded columns.
   */
  function evaluateSpanSuggestion(packet, vectors, options) {
    const opts = Object.assign({}, DEFAULT_OPTIONS, options || {});
    const pxTestSide = sanitizeSpan(opts.pxTestSide, DEFAULT_OPTIONS.pxTestSide);
    const pxOtherSide = sanitizeSpan(opts.pxOtherSide, DEFAULT_OPTIONS.pxOtherSide);

    const vecObj = resolveVectors(packet, vectors);
    if (!vecObj || !packet || !packet.data || !packet.data.control) {
      return { shouldAlert: false, reasons: [], suggestedTestSide: pxTestSide, suggestedOtherSide: pxOtherSide };
    }

    const geom = resolveControlGeometry(packet, vecObj);
    const ctrl = packet.data.control;
    const lines = Array.isArray(packet.data.lines) ? packet.data.lines : [];
    const swPx = Math.max(6, 0.9 * geom.ppm); // nominal ~0.9 mm stripe width in px

    // Control outer shoulder on the +Other side
    const cRange = rangeMmToPx(ctrl.left_x_mm, ctrl.right_x_mm, geom);
    const cOuterPx = (cRange.rightPx !== null) ? Math.max(0, cRange.rightPx) : (1.5 * swPx);
    const reqOtherPx = Math.ceil(Math.max(cOuterPx + Math.max(10, 0.7 * swPx), 2.0 * swPx));

    // Furthest Test feature + Warrick shoulder on the -Test side
    let furthestTestPx = 0;
    for (const ln of lines) {
      const tRange = rangeMmToPx(ln.left_x_mm, ln.right_x_mm, geom);
      const tPeakPx = mmToPx(ln.peak_x_mm, geom);
      const tExpPx = mmToPx(ln.expected_x_mm, geom);

      if (tRange.leftPx !== null) furthestTestPx = Math.max(furthestTestPx, Math.abs(Math.min(0, tRange.leftPx)));
      if (tPeakPx !== null) furthestTestPx = Math.max(furthestTestPx, Math.abs(Math.min(0, tPeakPx)) + 1.5 * swPx);
      if (tExpPx !== null) furthestTestPx = Math.max(furthestTestPx, Math.abs(Math.min(0, tExpPx)) + 2.5 * swPx);
    }
    if (furthestTestPx === 0) {
      furthestTestPx = Math.round(7.5 * geom.ppm);
    }
    const reqTestPx = Math.ceil(furthestTestPx + Math.max(15, 1.0 * swPx));

    // Proposed ideal bounds (prefer full clean capture within available strip pixels)
    const idealTestRaw = Math.min(geom.availTestPx, Math.max(reqTestPx, Math.round(furthestTestPx + 2.0 * swPx)));
    const idealOtherRaw = Math.min(geom.availOtherPx, Math.max(reqOtherPx, Math.round(cOuterPx + 1.5 * swPx)));

    const suggestedTestSide = roundUp10(Math.min(geom.availTestPx, Math.max(reqTestPx, idealTestRaw)));
    const suggestedOtherSide = roundNearest10(Math.min(geom.availOtherPx, Math.max(reqOtherPx, idealOtherRaw)));

    const reasons = [];
    const testClipped = pxTestSide < reqTestPx && geom.availTestPx >= reqTestPx;
    const testClippedAtEdge = pxTestSide < furthestTestPx;
    const otherClipped = pxOtherSide < reqOtherPx && geom.availOtherPx >= reqOtherPx;

    const emptyTestPx = Math.max(0, pxTestSide - geom.availTestPx);
    const emptyOtherPx = Math.max(0, pxOtherSide - geom.availOtherPx);
    const testOverPadded = emptyTestPx > 25 && (emptyTestPx / Math.max(1, pxTestSide)) > 0.30;
    const otherOverPadded = emptyOtherPx > 20 && (emptyOtherPx / Math.max(1, pxOtherSide)) > 0.35;

    if (testClipped || testClippedAtEdge) {
      reasons.push(`Test side (${pxTestSide} px) clips the Test peak/shoulder corridor (needs ≥ ${reqTestPx} px at ${geom.ppm.toFixed(1)} px/mm).`);
    } else if (testOverPadded) {
      reasons.push(`Test side (${pxTestSide} px) extends ${emptyTestPx} px past the visible strip (${geom.availTestPx} px available), leaving empty cells.`);
    }

    if (otherClipped) {
      reasons.push(`Opposite side (${pxOtherSide} px) is tight for the Control outer shoulder (needs ≥ ${reqOtherPx} px).`);
    } else if (otherOverPadded) {
      reasons.push(`Opposite side (${pxOtherSide} px) extends ${emptyOtherPx} px past the visible strip (${geom.availOtherPx} px available).`);
    }

    return {
      shouldAlert: reasons.length > 0,
      reasons,
      ppm: geom.ppm,
      availTestPx: geom.availTestPx,
      availOtherPx: geom.availOtherPx,
      reqTestPx,
      reqOtherPx,
      suggestedTestSide: Math.max(20, suggestedTestSide),
      suggestedOtherSide: Math.max(20, suggestedOtherSide)
    };
  }

  /**
   * Build the exact list of test line IDs from a packet (or fallback ['T_A']).
   */
  function resolveLineIds(packet, explicitLineIds) {
    if (Array.isArray(explicitLineIds) && explicitLineIds.length > 0) {
      return explicitLineIds;
    }
    if (packet && packet.data && Array.isArray(packet.data.lines) && packet.data.lines.length > 0) {
      return packet.data.lines.map((l, idx) => l.id || `T_${idx + 1}`);
    }
    return ['T_A'];
  }

  function buildHeaderColumns(packet, options) {
    const opts = Object.assign({}, DEFAULT_OPTIONS, options || {});
    const pxTestSide = sanitizeSpan(opts.pxTestSide, DEFAULT_OPTIONS.pxTestSide);
    const pxOtherSide = sanitizeSpan(opts.pxOtherSide, DEFAULT_OPTIONS.pxOtherSide);
    const lineIds = resolveLineIds(packet, opts.lineIds);

    const cols = [];

    // 1. Critical Quantitative KPIs FIRST: T_Peak, C_Peak, TC_Peak, T_AUC, C_AUC, TC_AUC
    const singleLine = (lineIds.length === 1);
    for (const id of lineIds) {
      cols.push(singleLine ? 'T_Peak' : `${id}_Peak`);
    }
    cols.push('C_Peak');
    for (const id of lineIds) {
      cols.push(singleLine ? 'TC_Peak' : `${id}_TC_Peak`);
    }
    for (const id of lineIds) {
      cols.push(singleLine ? 'T_AUC' : `${id}_AUC`);
    }
    cols.push('C_AUC');
    for (const id of lineIds) {
      cols.push(singleLine ? 'TC_AUC' : `${id}_TC_AUC`);
    }

    // 2. Identity & Quality Metadata (9 cols)
    cols.push(
      'CaptureID', 'Timestamp', 'Status', 'Rolling_N', 'Culled',
      'Scale_px_mm', 'BG_Noise_MAD', 'Focus_Var', 'Glare_Frac'
    );

    // 3. Control Feature Locations (4 cols)
    cols.push('C_Peak_px', 'C_Left_px', 'C_Right_px', 'C_Peak_mm');

    // 4. Test Line Feature Locations & Quality (8 cols each)
    for (const id of lineIds) {
      cols.push(
        `${id}_Peak_px`,
        `${id}_Expected_px`,
        `${id}_Left_px`,
        `${id}_Right_px`,
        `${id}_Peak_mm`,
        `${id}_Expected_mm`,
        `${id}_SNR`,
        `${id}_Conf`
      );
    }

    // 5. Vector Span Metadata (3 cols)
    cols.push('Vec_Source', 'Px_Test_Side', 'Px_Other_Side');

    // 6. Exact Raw Pixel Profile Columns (px_-pxTestSide .. px_0 .. px_+pxOtherSide)
    for (let k = -pxTestSide; k <= pxOtherSide; k++) {
      cols.push(k > 0 ? `px_+${k}` : `px_${k}`);
    }

    return cols;
  }

  function buildRowColumns(packet, vectors, options) {
    const opts = Object.assign({}, DEFAULT_OPTIONS, options || {});
    const dec = opts.decimals;
    const rDec = opts.ratioDecimals;
    const slice = extractRawPixelSlice(packet, vectors, opts);
    const geom = slice.geom;
    const lineIds = resolveLineIds(packet, opts.lineIds);

    const st = (packet && packet.status) || {};
    const data = (packet && packet.data) || {};
    const pose = data.pose || {};
    const qual = data.quality || {};
    const ctrl = data.control || {};
    const lines = Array.isArray(data.lines) ? data.lines : [];

    const captureId = opts.captureId || makeCaptureId(opts.seqNum || 1, opts.dateObj);
    const timestamp = opts.timestamp || formatTimestamp(opts.dateObj);
    const statusStr = String(st.state || 'unknown').toUpperCase();
    const rollingN = qual.rolling_buffer_count ?? qual.burst_frames ?? 1;
    const culled = qual.rolling_culled ?? 0;

    const cRangePx = geom ? rangeMmToPx(ctrl.left_x_mm, ctrl.right_x_mm, geom) : { leftPx: null, rightPx: null };
    const cPeakPx = geom ? mmToPx(ctrl.peak_x_mm ?? 0, geom) : 0;

    const resolvedLines = lineIds.map((id, i) => lines.find((x) => x && x.id === id) || lines[i] || null);
    const cols = [];

    // 1. Critical Quantitative KPIs FIRST: T_Peak, C_Peak, TC_Peak, T_AUC, C_AUC, TC_AUC
    for (const ln of resolvedLines) {
      cols.push(ln ? fmtNum(ln.signal, dec) : '');
    }
    cols.push(fmtNum(ctrl.signal, dec));
    for (const ln of resolvedLines) {
      cols.push(ln ? fmtNum(ln.ratio_to_control, rDec) : '');
    }
    for (const ln of resolvedLines) {
      cols.push(ln ? fmtNum(ln.auc, 1) : '');
    }
    cols.push(fmtNum(ctrl.auc, 1));
    for (const ln of resolvedLines) {
      cols.push(ln ? fmtNum(ln.auc_ratio_to_control, rDec) : '');
    }

    // 2. Identity & Quality Metadata
    cols.push(
      cleanCell(captureId),
      cleanCell(timestamp),
      cleanCell(statusStr),
      cleanCell(rollingN),
      cleanCell(culled),
      fmtNum(pose.px_per_mm, 2),
      fmtNum(qual.bg_noise_mad, 3),
      fmtNum(qual.focus_var, 1),
      fmtNum(qual.glare_fraction, 4)
    );

    // 3. Control Feature Locations
    cols.push(
      fmtNum(cPeakPx, 1),
      fmtNum(cRangePx.leftPx, 1),
      fmtNum(cRangePx.rightPx, 1),
      fmtNum(ctrl.peak_x_mm ?? 0, 2)
    );

    // 4. Test Line Feature Locations & Quality
    for (const ln of resolvedLines) {
      if (!ln) {
        for (let j = 0; j < 8; j++) cols.push('');
        continue;
      }
      const tRangePx = geom ? rangeMmToPx(ln.left_x_mm, ln.right_x_mm, geom) : { leftPx: null, rightPx: null };
      const tPeakPx = geom ? mmToPx(ln.peak_x_mm, geom) : null;
      const tExpPx = geom ? mmToPx(ln.expected_x_mm, geom) : null;
      const tPeakMmCanon = (geom && Number.isFinite(ln.peak_x_mm)) ? ln.peak_x_mm * geom.mmToCanonicalSign : ln.peak_x_mm;
      const tExpMmCanon = (geom && Number.isFinite(ln.expected_x_mm)) ? ln.expected_x_mm * geom.mmToCanonicalSign : ln.expected_x_mm;

      cols.push(
        fmtNum(tPeakPx, 1),
        fmtNum(tExpPx, 1),
        fmtNum(tRangePx.leftPx, 1),
        fmtNum(tRangePx.rightPx, 1),
        fmtNum(tPeakMmCanon, 2),
        fmtNum(tExpMmCanon, 2),
        fmtNum(ln.snr, 1),
        fmtNum(ln.confidence, 2)
      );
    }

    // 5. Span metadata
    cols.push(cleanCell(slice.sourceKey), String(slice.pxTestSide), String(slice.pxOtherSide));

    // 6. Exact raw pixel vector values
    for (let i = 0; i < slice.values.length; i++) {
      const v = slice.values[i];
      cols.push(v === null ? '' : v.toFixed(dec));
    }

    return {
      cols,
      tsv: cols.join('\t'),
      html: rowsToHtmlTable([cols]),
      captureId,
      timestamp,
      slice
    };
  }

  function escHtml(v) {
    return String(v === null || v === undefined ? '' : v)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function rowsToHtmlTable(rows2D) {
    const trs = rows2D.map((cols) =>
      `<tr>${cols.map((c) => `<td>${escHtml(c)}</td>`).join('')}</tr>`
    ).join('');
    return `<meta charset="utf-8"><table><tbody>${trs}</tbody></table>`;
  }

  function tsvToHtmlTable(tsvStr) {
    if (!tsvStr) return '';
    const rows = String(tsvStr).split(/\r?\n/).map((line) => line.split('\t'));
    return rowsToHtmlTable(rows);
  }

  function formatHeaderTsv(packet, options) {
    return buildHeaderColumns(packet, options).join('\t');
  }

  function formatHeaderHtml(packet, options) {
    return rowsToHtmlTable([buildHeaderColumns(packet, options)]);
  }

  function formatRowTsv(packet, vectors, options) {
    return buildRowColumns(packet, vectors, options);
  }

  const api = {
    DEFAULT_OPTIONS,
    makeCaptureId,
    formatTimestamp,
    resolveControlGeometry,
    extractRawPixelSlice,
    evaluateSpanSuggestion,
    buildHeaderColumns,
    buildRowColumns,
    rowsToHtmlTable,
    tsvToHtmlTable,
    formatHeaderTsv,
    formatHeaderHtml,
    formatRowTsv
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  } else {
    global.LFARowFormatter = api;
  }
})(typeof window !== 'undefined' ? window : globalThis);
