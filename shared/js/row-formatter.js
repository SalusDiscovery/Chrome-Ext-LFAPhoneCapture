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

  const SPARK_BLOCKS = ['\u2581', '\u2582', '\u2583', '\u2584', '\u2585', '\u2586', '\u2587', '\u2588'];

  /**
   * Peak-preserving downsample of a numeric slice (ignoring nulls) into `bins` buckets.
   * Uses bucket max so sharp LFA peaks stay crisp even in a compact 24-48 point cell sparkline.
   */
  function downsamplePeakPreserving(values, bins) {
    if (!Array.isArray(values) || values.length === 0) return [];
    // Trim leading/trailing nulls so the sparkline spans the real measured strip
    let lo = 0;
    let hi = values.length - 1;
    while (lo <= hi && (values[lo] === null || !Number.isFinite(values[lo]))) lo++;
    while (hi >= lo && (values[hi] === null || !Number.isFinite(values[hi]))) hi--;
    const span = hi - lo + 1;
    if (span <= 0) return [];
    const n = Math.min(bins, span);
    const out = new Array(n);
    for (let b = 0; b < n; b++) {
      const i0 = lo + Math.floor((b * span) / n);
      const i1 = Math.max(i0, lo + Math.floor(((b + 1) * span) / n) - 1);
      let mx = 0;
      for (let i = i0; i <= i1; i++) {
        const v = values[i];
        if (v !== null && Number.isFinite(v) && v > mx) mx = v;
      }
      out[b] = mx;
    }
    return out;
  }

  /**
   * Build a universal UTF-8 Unicode block sparkline (works in Google Sheets, Apple Numbers,
   * Excel Desktop, Excel Web, and CSV with zero formula errors).
   */
  function buildUnicodeSparkline(values, bins) {
    const pts = downsamplePeakPreserving(values, bins || 28);
    if (pts.length === 0) return '';
    let hi = 25; // Floor prevents noise-only strips from blowing up to full height
    for (let i = 0; i < pts.length; i++) {
      if (pts[i] > hi) hi = pts[i];
    }
    let out = '';
    for (let i = 0; i < pts.length; i++) {
      const norm = Math.max(0, Math.min(1, pts[i] / hi));
      const idx = Math.min(SPARK_BLOCKS.length - 1, Math.floor(norm * (SPARK_BLOCKS.length - 1) + 0.5));
      out += SPARK_BLOCKS[idx];
    }
    return out;
  }

  /**
   * Build a row-independent Google Sheets inline =SPARKLINE({...}) formula that renders a
   * real vector line chart directly inside the pasted cell on any row.
   */
  function buildSheetsSparklineFormula(values, bins) {
    const pts = downsamplePeakPreserving(values, bins || 44);
    if (pts.length < 2) return '';
    const list = pts.map((v) => Math.max(0, v).toFixed(1)).join(',');
    return `=SPARKLINE({${list}},{"charttype","line";"linewidth",2;"color","#0284c7";"ymin",0})`;
  }

  /**
   * Build a row- and column-independent Google Sheets =SPARKLINE() formula that plots the
   * actual pasted raw pixel profile cells (px_-N .. px_+M) on the same row via R1C1 INDIRECT!
   */
  function buildSheetsRowSparklineFormula(colOffsetStart, colOffsetEnd) {
    if (!Number.isInteger(colOffsetStart) || !Number.isInteger(colOffsetEnd) || colOffsetEnd <= colOffsetStart) {
      return '';
    }
    return `=SPARKLINE(INDIRECT("RC[${colOffsetStart}]:RC[${colOffsetEnd}]",FALSE),{"charttype","line";"linewidth",2;"color","#0284c7";"ymin",0})`;
  }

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

    // ALWAYS use the vector's OWN x_mm grid spacing (canonical 24 px/mm in auto/guided mode, or
    // camera px/mm in FixedRoi mode) so *_Peak_px / *_Left_px / *_Right_px align 1:1 with px_-N..px_+M!
    const vecPpm = (len > 1 && Math.abs(xMm[len - 1] - xMm[0]) > 1e-6)
      ? (len - 1) / Math.abs(xMm[len - 1] - xMm[0])
      : NaN;
    const ppm = (Number.isFinite(vecPpm) && vecPpm > 0.5)
      ? vecPpm
      : ((packet && packet.data && packet.data.pose && Number.isFinite(packet.data.pose.px_per_mm) && packet.data.pose.px_per_mm > 0)
          ? packet.data.pose.px_per_mm
          : 24.0);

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

    // 5. Vector Span Metadata + Vector Marker (4 cols — constant header row ends here!
    //    Raw pixel data follows immediately to the right of '*' in each data row, so rows
    //    can have different widths and plot reliably even with missing headers or prepended cols.)
    cols.push('Vec_Source', 'Px_Test_Side', 'Px_Other_Side', 'Vector_Marker');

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

    // 5. Span metadata + '*' vector_marker denoting that raw pixel data immediately follows
    cols.push(cleanCell(slice.sourceKey), String(slice.pxTestSide), String(slice.pxOtherSide), '*');

    // 6. Exact raw pixel vector values (right of '*')
    for (let i = 0; i < slice.values.length; i++) {
      const v = slice.values[i];
      cols.push(v === null ? '' : v.toFixed(dec));
    }

    return {
      cols,
      tsv: cols.join('\t'),
      html: rowsToHtmlTable([cols]),
      sparkline: buildUnicodeSparkline(slice.values, 28),
      captureId,
      timestamp,
      slice
    };
  }

  /**
   * Parse RFC-4180 CSV text into a 2D array of strings.
   */
  function parseCsvText(csvText) {
    const rows = [];
    let row = [];
    let field = '';
    let inQuotes = false;
    const s = String(csvText || '');
    for (let i = 0; i < s.length; i++) {
      const ch = s[i];
      if (inQuotes) {
        if (ch === '"') {
          if (i + 1 < s.length && s[i + 1] === '"') {
            field += '"';
            i++;
          } else {
            inQuotes = false;
          }
        } else {
          field += ch;
        }
      } else {
        if (ch === '"') {
          inQuotes = true;
        } else if (ch === ',') {
          row.push(field);
          field = '';
        } else if (ch === '\r') {
          // handled by \n or end
        } else if (ch === '\n') {
          row.push(field);
          rows.push(row);
          row = [];
          field = '';
        } else {
          field += ch;
        }
      }
    }
    if (field.length > 0 || row.length > 0) {
      row.push(field);
      rows.push(row);
    }
    return rows;
  }

  /**
   * Parse TSV or CSV clipboard text into { headerCols, rowCols }.
   */
  function parseClipboardTableText(rawText) {
    const trimmed = String(rawText || '').trim();
    if (!trimmed) return null;
    const isTsv = trimmed.includes('\t');
    const rows = isTsv
      ? trimmed.split(/\r?\n/).filter((l) => l.trim().length > 0).map((l) => l.split('\t'))
      : parseCsvText(trimmed).filter((r) => r.some((c) => String(c).trim().length > 0));
    if (rows.length === 0) return null;
    const looksLikeHeader = (r) => r.some((c) => /^(T_Peak|C_Peak|px_0|CaptureID|Vector_Marker)$/i.test(String(c).trim()));
    if (rows.length >= 2 && looksLikeHeader(rows[0])) {
      return { headerCols: rows[0], rowCols: rows[rows.length - 1] };
    }
    if (looksLikeHeader(rows[0])) {
      return { headerCols: rows[0], rowCols: null };
    }
    return { headerCols: null, rowCols: rows[0] };
  }

  /**
   * Reconstruct a standard fia ResultPacket + binary Float32Array vectors directly from a
   * spreadsheet row (with optional or completely missing header row!) so FiaPlot can plot it.
   *
   * Supports BOTH:
   *   1. New `Vector_Marker` (`*`) rows: locates `*` cell, reads pixel vector to the right
   *      (using `Px_Test_Side` / Control index to set pixel 0) and searches left of `*` for
   *      stats — 100% resilient to missing headers, prepended columns, and mixed row widths!
   *   2. Legacy `px_<k>` header rows (full backward compatibility).
   */
  function parseSpreadsheetRow(headerCols, rowCols, fallbackOpts) {
    if (!Array.isArray(rowCols) || rowCols.length === 0) {
      return { ok: false, error: 'Empty row data.' };
    }

    const providedHeaders = (Array.isArray(headerCols) && headerCols.length > 0)
      ? headerCols.map((h) => String(h || '').trim())
      : null;

    // Locate '*' vector_marker cell (must be followed by >= 4 numeric samples to its right)
    let starIdx = -1;
    for (let i = 0; i < rowCols.length; i++) {
      if (String(rowCols[i] == null ? '' : rowCols[i]).trim() !== '*') continue;
      let numRight = 0;
      for (let j = i + 1; j < rowCols.length && numRight < 4; j++) {
        const s = String(rowCols[j] == null ? '' : rowCols[j]).trim();
        if (s !== '' && Number.isFinite(parseFloat(s))) numRight++;
      }
      if (numRight >= 4) {
        starIdx = i;
        break;
      }
    }

    const hasPxHeaders = Boolean(providedHeaders && providedHeaders.some((h) => /^px_[+-]?\d+$/.test(h)));
    const hasStatHeaders = Boolean(providedHeaders && providedHeaders.some((h) => /^(T_Peak|C_Peak|CaptureID|Vector_Marker)$/i.test(h)));

    const idxMap = new Map();
    const canonHeaders = buildHeaderColumns(null, fallbackOpts || {});

    if (starIdx >= 0) {
      // Anchor canonical stat column positions relative to '*' (searching LEFT of '*'),
      // so parsing succeeds even with ZERO headers AND arbitrary prepended condition columns!
      const markerPosInCanon = canonHeaders.indexOf('Vector_Marker');
      if (markerPosInCanon >= 0) {
        const offset = starIdx - markerPosInCanon;
        for (let i = 0; i < canonHeaders.length; i++) {
          const colIdx = i + offset;
          if (colIdx >= 0 && colIdx <= starIdx && canonHeaders[i]) {
            idxMap.set(canonHeaders[i], colIdx);
          }
        }
      }
      // If a real header row is also present, let its exact names override (supports multi-line T_A/T_B!)
      if (hasStatHeaders && providedHeaders) {
        for (let i = 0; i < providedHeaders.length; i++) {
          if (providedHeaders[i]) idxMap.set(providedHeaders[i], i);
        }
      }
    } else {
      const headers = hasPxHeaders ? providedHeaders : canonHeaders;
      for (let i = 0; i < headers.length; i++) {
        if (headers[i]) idxMap.set(headers[i], i);
      }
    }

    const activeHeaders = (hasStatHeaders || hasPxHeaders) && providedHeaders
      ? providedHeaders
      : Array.from(idxMap.keys());

    const getStr = (...names) => {
      for (const n of names) {
        const idx = idxMap.get(n);
        if (idx !== undefined && idx < rowCols.length) {
          const val = String(rowCols[idx] == null ? '' : rowCols[idx]).trim();
          if (val !== '') return val;
        }
      }
      return '';
    };

    const getNum = (...names) => {
      const s = getStr(...names);
      if (!s) return NaN;
      const v = parseFloat(s);
      return Number.isFinite(v) ? v : NaN;
    };

    // Collect pixel profile samples `{ k, val }` where k = 0 is the Control line peak!
    const pxEntries = [];
    if (starIdx >= 0) {
      // Vector sits strictly to the RIGHT of '*' (`j = 0, 1, 2, ...` from `starIdx + 1`)
      const rawVec = [];
      let lastNonEmpty = -1;
      for (let i = starIdx + 1; i < rowCols.length; i++) {
        const rawV = String(rowCols[i] == null ? '' : rowCols[i]).trim();
        const v = rawV === '' ? NaN : parseFloat(rawV);
        rawVec.push(Number.isFinite(v) ? v : null);
        if (Number.isFinite(v)) lastNonEmpty = rawVec.length - 1;
      }
      if (lastNonEmpty >= 0) rawVec.length = lastNonEmpty + 1;

      const pxTestCol = getNum('Px_Test_Side');
      let zeroIdx = Number.isFinite(pxTestCol) && pxTestCol >= 0 && pxTestCol < rawVec.length
        ? Math.round(pxTestCol)
        : -1;
      if (zeroIdx < 0) {
        // Fallback if Px_Test_Side is absent: locate Control peak near the right half (or global max)
        let bestIdx = 0;
        let bestVal = -Infinity;
        const startScan = Math.floor(rawVec.length * 0.45);
        for (let j = startScan; j < rawVec.length; j++) {
          if (rawVec[j] !== null && rawVec[j] > bestVal) {
            bestVal = rawVec[j];
            bestIdx = j;
          }
        }
        zeroIdx = bestIdx;
      }

      for (let j = 0; j < rawVec.length; j++) {
        if (rawVec[j] !== null) {
          pxEntries.push({ k: j - zeroIdx, val: rawVec[j] });
        }
      }
    } else if (hasPxHeaders && providedHeaders) {
      // Legacy `px_<k>` header-based extraction
      for (let i = 0; i < providedHeaders.length && i < rowCols.length; i++) {
        const m = /^px_([+-]?\d+)$/.exec(providedHeaders[i]);
        if (!m) continue;
        const k = parseInt(m[1], 10);
        const rawV = String(rowCols[i] == null ? '' : rowCols[i]).trim();
        if (rawV === '') continue;
        const val = parseFloat(rawV);
        if (Number.isFinite(val)) {
          pxEntries.push({ k, val });
        }
      }
    }

    if (pxEntries.length < 4) {
      return {
        ok: false,
        error: 'Selected row does not contain LFA pixel profile data (no "*" vector_marker or px_* columns).'
      };
    }

    pxEntries.sort((a, b) => a.k - b.k);
    const n = pxEntries.length;

    // Determine exact pixel/mm scale for feature coordinates (featPpm) vs px_* vector grid (vecPpm).
    // New rows use canonical vecPpm (24 px/mm) for BOTH *_px columns and vector indices.
    // Legacy rows stored camera pose.px_per_mm in *_px while px_* was sampled at 24.0 px/mm;
    // detect and auto-correct that scale ratio so BOTH legacy and new rows align pixel-for-pixel!
    const scaleCol = getNum('Scale_px_mm');
    const firstLineId = (() => {
      for (const h of activeHeaders) {
        const m = /^(T_[A-Za-z0-9]+)_Peak_px$/.exec(h);
        if (m) return m[1];
      }
      return 'T_A';
    })();
    const probePkPx = getNum(`${firstLineId}_Peak_px`);
    const probePkMm = getNum(`${firstLineId}_Peak_mm`);
    const probeTSig = getNum('T_Peak', `${firstLineId}_Peak`);

    const inferredFeatPpm = (Number.isFinite(probePkPx) && Number.isFinite(probePkMm) && Math.abs(probePkMm) > 0.5)
      ? Math.abs(probePkPx / probePkMm)
      : NaN;
    const featPpm = (Number.isFinite(inferredFeatPpm) && inferredFeatPpm > 0.5)
      ? inferredFeatPpm
      : ((Number.isFinite(scaleCol) && scaleCol > 0.5) ? scaleCol : 24.0);

    // Helper: lookup profile value near integer offset k
    const valAtK = (targetK) => {
      let best = 0;
      let bestDist = Infinity;
      for (let i = 0; i < n; i++) {
        const d = Math.abs(pxEntries[i].k - targetK);
        if (d < bestDist) {
          bestDist = d;
          best = pxEntries[i].val;
        }
      }
      return bestDist <= 3 ? best : 0;
    };

    let vecPpm = featPpm;
    if (Number.isFinite(probePkMm) && Math.abs(probePkMm) > 1.0 &&
        Number.isFinite(probeTSig) && probeTSig > 10.0 &&
        Math.abs(featPpm - 24.0) > 0.6) {
      const yAtFeat = valAtK(probePkMm * featPpm);
      const yAtCanon = valAtK(probePkMm * 24.0);
      if (Math.abs(yAtCanon - probeTSig) + 5.0 < Math.abs(yAtFeat - probeTSig) && yAtCanon > yAtFeat * 1.15) {
        vecPpm = 24.0;
      }
    }

    const x_mm = new Float32Array(n);
    const smooth = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      x_mm[i] = pxEntries[i].k / vecPpm;
      smooth[i] = pxEntries[i].val;
    }

    // Reconstruct Control measurement in exact millimeter coordinates
    const cSig = getNum('C_Peak');
    const cAuc = getNum('C_AUC', 'C_AUC_px');
    const cPeakPx = getNum('C_Peak_px');
    const cLeftPx = getNum('C_Left_px');
    const cRightPx = getNum('C_Right_px');
    const cPeakMm = Number.isFinite(getNum('C_Peak_mm'))
      ? getNum('C_Peak_mm')
      : (Number.isFinite(cPeakPx) ? cPeakPx / featPpm : 0.0);
    const cLeftMm = Number.isFinite(cLeftPx) ? cLeftPx / featPpm : -0.8;
    const cRightMm = Number.isFinite(cRightPx) ? cRightPx / featPpm : 0.8;

    // Discover test line IDs from headers (e.g. T_A_Peak_px, T_B_Peak_px, or fallback ['T_A'])
    const lineIdSet = [];
    for (const h of activeHeaders) {
      const m = /^(T_[A-Za-z0-9]+)_Peak_px$/.exec(h);
      if (m && !lineIdSet.includes(m[1])) lineIdSet.push(m[1]);
    }
    if (lineIdSet.length === 0) lineIdSet.push('T_A');

    const singleLine = (lineIdSet.length === 1);
    const lines = lineIdSet.map((id) => {
      const sig = singleLine ? getNum('T_Peak', `${id}_Peak`) : getNum(`${id}_Peak`);
      const ratio = singleLine ? getNum('TC_Peak', `${id}_TC_Peak`, `${id}_TC_Peak_Ratio`) : getNum(`${id}_TC_Peak`, `${id}_TC_Peak_Ratio`);
      const auc = singleLine ? getNum('T_AUC', `${id}_AUC`, `${id}_AUC_px`) : getNum(`${id}_AUC`, `${id}_AUC_px`);
      const aucRatio = singleLine ? getNum('TC_AUC', `${id}_TC_AUC`, `${id}_TC_AUC_Ratio`) : getNum(`${id}_TC_AUC`, `${id}_TC_AUC_Ratio`);

      const pkPx = getNum(`${id}_Peak_px`);
      const expPx = getNum(`${id}_Expected_px`);
      const lPx = getNum(`${id}_Left_px`);
      const rPx = getNum(`${id}_Right_px`);
      const pkMmCol = getNum(`${id}_Peak_mm`);
      const expMmCol = getNum(`${id}_Expected_mm`);
      const pkMm = Number.isFinite(pkMmCol) ? pkMmCol : (Number.isFinite(pkPx) ? pkPx / featPpm : -5.0);
      const expMm = Number.isFinite(expMmCol) ? expMmCol : (Number.isFinite(expPx) ? expPx / featPpm : -5.0);
      const lMm = Number.isFinite(lPx) ? lPx / featPpm : (Number.isFinite(pkMm) ? pkMm - 0.8 : -5.8);
      const rMm = Number.isFinite(rPx) ? rPx / featPpm : (Number.isFinite(pkMm) ? pkMm + 0.8 : -4.2);

      return {
        id,
        signal: Number.isFinite(sig) ? sig : 0,
        ratio_to_control: Number.isFinite(ratio) ? ratio : (Number.isFinite(sig) && Number.isFinite(cSig) && cSig > 0 ? sig / cSig : 0),
        auc: Number.isFinite(auc) ? auc : 0,
        auc_ratio_to_control: Number.isFinite(aucRatio) ? aucRatio : (Number.isFinite(auc) && Number.isFinite(cAuc) && cAuc > 0 ? auc / cAuc : 0),
        peak_x_mm: pkMm,
        expected_x_mm: expMm,
        left_x_mm: Math.min(lMm, rMm),
        right_x_mm: Math.max(lMm, rMm),
        edges_valid: Number.isFinite(lPx) && Number.isFinite(rPx),
        snr: Number.isFinite(getNum(`${id}_SNR`)) ? getNum(`${id}_SNR`) : 0,
        confidence: Number.isFinite(getNum(`${id}_Conf`)) ? getNum(`${id}_Conf`) : 0
      };
    });

    const ppm = vecPpm;

    const captureId = getStr('CaptureID') || 'Sheet Row';
    const timestamp = getStr('Timestamp') || '';
    const statusStr = (getStr('Status') || 'LOCKED').toLowerCase();
    const bgMad = getNum('BG_Noise_MAD');
    const rollingN = getNum('Rolling_N');
    const culled = getNum('Culled');
    const vecSource = getStr('Vec_Source') || 'smooth';

    // Determine sensible Y-max so strong peaks never clip off the top of the plot
    let maxVal = 150;
    for (let i = 0; i < n; i++) {
      if (smooth[i] > maxVal) maxVal = smooth[i];
    }
    const yMax = Math.max(150, Math.ceil((maxVal * 1.12) / 25) * 25);

    const packet = {
      schema_version: '1.0',
      meta: { frame_index: 0, timestamp_ms: 0 },
      status: { state: statusStr, ok: true, stable: statusStr === 'locked', confidence: 1.0, message: captureId },
      data: {
        pose: { valid: true, px_per_mm: ppm, angle_deg: 0 },
        display: { plot_y_max: yMax, plot_asinh: false, plot_asinh_cofactor: 5.0 },
        quality: {
          bg_noise_mad: Number.isFinite(bgMad) ? bgMad : 0,
          rolling_buffer_count: Number.isFinite(rollingN) ? rollingN : 1,
          rolling_culled: Number.isFinite(culled) ? culled : 0
        },
        control: {
          id: 'C',
          signal: Number.isFinite(cSig) ? cSig : 0,
          auc: Number.isFinite(cAuc) ? cAuc : 0,
          peak_x_mm: cPeakMm,
          left_x_mm: cLeftMm,
          right_x_mm: cRightMm,
          edges_valid: Number.isFinite(cLeftPx) && Number.isFinite(cRightPx)
        },
        lines
      }
    };

    const vectors = { x_mm, smooth, sig_rel: smooth };
    return {
      ok: true,
      captureId,
      timestamp,
      vecSource,
      pxCount: n,
      yMax,
      packet,
      vectors
    };
  }

  function escHtml(v) {
    return String(v === null || v === undefined ? '' : v)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function rowsToHtmlTable(rows2D, htmlOpts) {
    const sparkIdx = (htmlOpts && Number.isInteger(htmlOpts.sparkColIdx)) ? htmlOpts.sparkColIdx : -1;
    const trs = rows2D.map((cols) =>
      `<tr>${cols.map((c, idx) => {
        if (idx === sparkIdx && c) {
          return `<td style="font-family:monospace;color:#0284c7;letter-spacing:-1px;white-space:nowrap;">${escHtml(c)}</td>`;
        }
        return `<td>${escHtml(c)}</td>`;
      }).join('')}</tr>`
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
    buildUnicodeSparkline,
    buildSheetsSparklineFormula,
    buildSheetsRowSparklineFormula,
    parseCsvText,
    parseClipboardTableText,
    parseSpreadsheetRow,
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
