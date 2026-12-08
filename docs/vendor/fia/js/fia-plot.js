/**
 * FIA Fast Real-Time Plot & Capture Views (wasm/js/fia-plot.js)
 *
 * Zero-dependency, 60 FPS HTML5 Canvas2D plotting + strip-cropper module for streaming
 * FIA LFA ResultPackets (`schema_version: "1.0"`). Works identically in standalone web apps,
 * Firebase PWAs, and R Shiny (R-Package-USBCamera) with zero server round-trips.
 *
 * Exports (window.FiaPlot / CommonJS):
 *   - FiaPlot.asinhScale(y, cofactor)
 *   - FiaPlot.extractAlignedStripCrop(sourceEl, packet, opts)
 *   - FiaPlot.createProfileCanvas(canvasEl, opts)   // Low-level Canvas2D renderer
 *   - FiaPlot.createLiveView(containerEl, opts)     // Fast View #2: Rolling Live Packet View
 *   - FiaPlot.createCaptureView(containerEl, opts)  // Fast View #3: Captured Result + Crosshair
 *   - Custom Elements: <fia-lfa-plot> and <fia-lfa-capture>
 */
(function(global) {
  'use strict';

  function clamp(v, lo, hi) {
    return v < lo ? lo : (v > hi ? hi : v);
  }

  function asinhTransform(y, cofactor) {
    const c = Math.max(0.1, Number(cofactor) || 5.0);
    return Math.asinh(y / c);
  }

  function fmt(v, d) {
    return (typeof v === 'number' && Number.isFinite(v)) ? v.toFixed(d) : '—';
  }

  /**
   * Extract an oriented, horizontally-aligned cropped image of the detected LFA strip
   * from a <video>, <canvas>, or <img> source using `packet.data.pose`.
   *
   * Default padding: 10 px transverse (`padTransPx`), 30 px at each longitudinal end (`padLongPx`).
   * Returns `{ canvas, padLongPx, padTransPx, stripLengthPx, stripWidthPx, totalLengthPx, totalWidthPx }`.
   */
  function extractAlignedStripCrop(sourceEl, packet, opts) {
    if (!sourceEl || !packet || !packet.data || !packet.data.pose || !packet.data.pose.valid) {
      return null;
    }
    const pose = packet.data.pose;
    const disp = packet.data.display || {};
    const o = opts || {};

    const padTransPx = Number.isFinite(o.padTransPx) ? o.padTransPx
      : (Number.isFinite(disp.crop_pad_trans_px) ? disp.crop_pad_trans_px : 10);
    const padLongPx = Number.isFinite(o.padLongPx) ? o.padLongPx
      : (Number.isFinite(disp.crop_pad_long_px) ? disp.crop_pad_long_px : 30);

    const ppm = Math.max(1.0, pose.px_per_mm || 15.0);
    const stripLenPx = Math.max(40, pose.strip_length_px || (22.0 * ppm));
    const stripWidPx = Math.max(12, pose.strip_width_px || (4.5 * ppm));

    const totalW = Math.max(16, Math.round(stripLenPx + 2 * padLongPx));
    const totalH = Math.max(12, Math.round(stripWidPx + 2 * padTransPx));

    const canvas = (typeof document !== 'undefined') ? document.createElement('canvas') : null;
    if (!canvas) return null;
    canvas.width = totalW;
    canvas.height = totalH;
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;

    ctx.fillStyle = '#0b1220';
    ctx.fillRect(0, 0, totalW, totalH);

    const rad = ((pose.angle_deg || 0) * Math.PI) / 180.0;
    const ctrlNormX = Number.isFinite(pose.control_norm_x) ? clamp(pose.control_norm_x, 0.05, 0.95) : 0.66;
    const hasProfileCtrl = Number.isFinite(pose.control_x) && Number.isFinite(pose.control_y);
    const ctrlCropX = padLongPx + ctrlNormX * stripLenPx;

    ctx.save();
    if (hasProfileCtrl) {
      // Anchor the crop directly on the 1D profile's refined Control peak (not raw box center)
      // so the strip image aligns pixel-for-pixel with x = 0 in the profile plot!
      ctx.translate(ctrlCropX, totalH * 0.5);
      ctx.rotate(-rad);
      ctx.translate(-pose.control_x, -pose.control_y);
    } else {
      ctx.translate(totalW * 0.5, totalH * 0.5);
      ctx.rotate(-rad);
      ctx.translate(-pose.cx, -pose.cy);
    }
    ctx.drawImage(sourceEl, 0, 0);
    ctx.restore();

    return {
      canvas,
      padLongPx,
      padTransPx,
      stripLengthPx: stripLenPx,
      stripWidthPx: stripWidPx,
      totalLengthPx: totalW,
      totalWidthPx: totalH,
      ctrlCropX,
      pxPerMm: ppm
    };
  }

  /**
   * Low-level 60 FPS Canvas2D LFA profile plotter:
   *  - Control-line anchored X-axis (zero horizontal jitter during live video!)
   *  - Fixed Y-axis with optional asinh(y / cofactor) transform
   *  - Toggleable 1-panel / 2-panel layout (fixed height, never reflows)
   *  - Un-numbered X-axis at fixed vertical position with flush aligned strip image underneath
   *  - Shaded Warrick peak bands + crisp shoulder point markers [left_x_mm, right_x_mm]
   *  - Optional interactive mouseover crosshair (ideal for Captured Result view)
   */
  function createProfileCanvas(canvasEl, options) {
    const isMobileDefault = (typeof window !== 'undefined') ? (window.innerWidth < 768) : false;
    const state = {
      panels: (options && options.panels) ? options.panels : (isMobileDefault ? 1 : 2),
      yMax: (options && Number.isFinite(options.yMax)) ? options.yMax : 150,
      yMin: (options && Number.isFinite(options.yMin)) ? options.yMin : -12,
      asinh: Boolean(options && options.asinh),
      asinhCofactor: (options && Number.isFinite(options.asinhCofactor)) ? options.asinhCofactor : 5.0,
      stripBandH: (options && Number.isFinite(options.stripBandH)) ? options.stripBandH : 48,
      enableCrosshair: Boolean(options && options.enableCrosshair),
      showShoulderBands: options?.showShoulderBands !== false,
      showShoulderPoints: options?.showShoulderPoints !== false,
      anchorControlFrac: (options && Number.isFinite(options.anchorControlFrac)) ? options.anchorControlFrac : null,
      packet: null,
      vectors: null,
      stripCrop: null,
      hoverCssX: null,
      hoverCssY: null,
      rafPending: false,
      lastGeom: null
    };

    function getVectors(pkt, vecOverride) {
      if (vecOverride && vecOverride.x_mm && vecOverride.x_mm.length >= 4) return vecOverride;
      if (pkt && pkt.vectors && pkt.vectors.x_mm && pkt.vectors.x_mm.length >= 4) return pkt.vectors;
      return null;
    }

    function mapY(val, yMin, yMax, yTop, plotH, useAsinh, cofactor) {
      if (useAsinh) {
        const tMin = asinhTransform(yMin, cofactor);
        const tMax = asinhTransform(yMax, cofactor);
        const tVal = asinhTransform(val, cofactor);
        const f = (tVal - tMin) / Math.max(1e-6, tMax - tMin);
        return yTop + plotH - clamp(f, -0.08, 1.05) * plotH;
      }
      const f = (val - yMin) / Math.max(1e-6, yMax - yMin);
      return yTop + plotH - clamp(f, -0.08, 1.05) * plotH;
    }

    function computeYAxisTicks(yMax, useAsinh, cofactor) {
      if (useAsinh) {
        const candidates = [0, Math.round(cofactor), Math.round(cofactor * 3), 25, 50, 100, 150, 200, 250];
        const ticks = [];
        for (const t of candidates) {
          if (t <= yMax && (ticks.length === 0 || t > ticks[ticks.length - 1])) {
            ticks.push(t);
          }
        }
        if (ticks[ticks.length - 1] !== yMax && yMax > ticks[ticks.length - 1] * 1.15) ticks.push(Math.round(yMax));
        return ticks;
      }
      const step = yMax <= 60 ? 15 : (yMax <= 160 ? 50 : 60);
      const ticks = [0];
      for (let v = step; v < yMax; v += step) ticks.push(v);
      if (yMax - ticks[ticks.length - 1] >= step * 0.4) ticks.push(Math.round(yMax));
      return ticks;
    }

    function drawNow() {
      state.rafPending = false;
      if (!canvasEl) return;
      const rect = canvasEl.getBoundingClientRect();
      const cssW = Math.max(240, Math.round(rect.width || canvasEl.width || 540));
      const cssH = Math.max(160, Math.round(rect.height || canvasEl.height || 260));
      const dpr = (typeof window !== 'undefined' && window.devicePixelRatio) ? Math.min(2, window.devicePixelRatio) : 1;
      if (canvasEl.width !== Math.round(cssW * dpr) || canvasEl.height !== Math.round(cssH * dpr)) {
        canvasEl.width = Math.round(cssW * dpr);
        canvasEl.height = Math.round(cssH * dpr);
      }

      const ctx = canvasEl.getContext('2d');
      if (!ctx) return;
      ctx.save();
      ctx.scale(dpr, dpr);

      // Background
      ctx.fillStyle = '#0b1220';
      ctx.fillRect(0, 0, cssW, cssH);

      const padL = 42;
      const padR = 14;
      const padT = 18;
      const stripH = Math.max(0, state.stripBandH);
      const padB = 6;
      const xAxisY = cssH - padB - stripH; // FIXED vertical X-axis coordinate!
      const plotW = Math.max(40, cssW - padL - padR);
      const totalPlotH = Math.max(60, xAxisY - padT);

      const pkt = state.packet;
      const vec = getVectors(pkt, state.vectors);

      if (!pkt || !vec) {
        ctx.strokeStyle = '#1e293b';
        ctx.strokeRect(padL, padT, plotW, totalPlotH);
        ctx.fillStyle = '#64748b';
        ctx.font = '12px system-ui, -apple-system, sans-serif';
        ctx.textAlign = 'center';
        ctx.fillText('Waiting for LFA strip profile...', padL + plotW * 0.5, padT + totalPlotH * 0.5);
        // Draw reserved strip image slot border
        if (stripH > 0) {
          ctx.fillStyle = '#070c16';
          ctx.fillRect(padL, xAxisY, plotW, stripH);
          ctx.strokeStyle = '#1e293b';
          ctx.strokeRect(padL, xAxisY, plotW, stripH);
        }
        ctx.restore();
        return;
      }

      const xArr = vec.x_mm;
      const nPts = xArr.length;
      const xMin = xArr[0];
      const xMax = xArr[nPts - 1];
      const xSpan = Math.max(1e-4, xMax - xMin);

      // Anchor Control line (x = 0) at a FIXED horizontal screen fraction so C never jitters!
      const ctrlNormRaw = (0 - xMin) / xSpan;
      const defaultAnchor = (ctrlNormRaw >= 0.5) ? 0.70 : 0.30;
      const anchorFrac = (state.anchorControlFrac !== null) ? state.anchorControlFrac : defaultAnchor;

      // Map profile coordinates onto [padL .. padL + plotW] keeping x = 0 fixed at anchorX,
      // while fitting the full strip span cleanly inside the plot area!
      const anchorX = padL + anchorFrac * plotW;
      const leftNeed = Math.max(1e-3, -xMin);
      const rightNeed = Math.max(1e-3, xMax);
      const pxPerUnit = Math.min(
        (anchorX - padL) / Math.max(leftNeed, 1e-3),
        (padL + plotW - anchorX) / Math.max(rightNeed, 1e-3)
      );
      const sx = (xv) => anchorX + xv * pxPerUnit;
      const stripLeftX = sx(xMin);
      const stripRightX = sx(xMax);

      const twoPanel = (state.panels === 2 && totalPlotH >= 130);
      const gap = twoPanel ? 20 : 0;
      const topH = twoPanel ? Math.round((totalPlotH - gap) * 0.38) : 0;
      const botY = twoPanel ? (padT + topH + gap) : padT;
      const botH = xAxisY - botY;

      // --- TOP PANEL (2-panel mode): Raw & Step-1 Global ALS Baseline ---
      if (twoPanel && vec.raw) {
        ctx.fillStyle = '#0f172a';
        ctx.fillRect(padL, padT, plotW, topH);
        ctx.strokeStyle = '#1e293b';
        ctx.lineWidth = 1;
        ctx.strokeRect(padL, padT, plotW, topH);

        let rMin = Infinity, rMax = -Infinity;
        for (let i = 0; i < nPts; i++) {
          if (vec.raw[i] < rMin) rMin = vec.raw[i];
          if (vec.raw[i] > rMax) rMax = vec.raw[i];
        }
        rMin = Math.min(rMin - 5, 0);
        rMax = Math.max(rMax + 8, 60);

        // Y-axis grid & labels
        ctx.fillStyle = '#64748b';
        ctx.font = '10px system-ui, -apple-system, sans-serif';
        ctx.textAlign = 'right';
        ctx.fillText(Math.round(rMax).toString(), padL - 5, padT + 9);
        ctx.fillText(Math.round(rMin).toString(), padL - 5, padT + topH - 2);

        ctx.textAlign = 'left';
        ctx.fillStyle = '#94a3b8';
        ctx.fillText('Raw Profile (slate) & Global ALS Baseline (amber)', padL + 4, padT - 4);

        const drawLineTop = (arr, color, lw, dash) => {
          ctx.save();
          ctx.beginPath();
          ctx.rect(padL, padT, plotW, topH);
          ctx.clip();
          ctx.strokeStyle = color;
          ctx.lineWidth = lw;
          ctx.setLineDash(dash || []);
          ctx.beginPath();
          for (let i = 0; i < nPts; i++) {
            const px = sx(xArr[i]);
            const py = mapY(arr[i], rMin, rMax, padT, topH, false, 5);
            if (i === 0) ctx.moveTo(px, py);
            else ctx.lineTo(px, py);
          }
          ctx.stroke();
          ctx.restore();
        };

        drawLineTop(vec.raw, '#cbd5e1', 1.3);
        if (vec.bg) drawLineTop(vec.bg, '#f59e0b', 1.3, [4, 3]);

        // Control anchor dashed line
        ctx.strokeStyle = 'rgba(239,68,68,0.45)';
        ctx.setLineDash([3, 3]);
        ctx.beginPath();
        ctx.moveTo(anchorX, padT);
        ctx.lineTo(anchorX, padT + topH);
        ctx.stroke();
        ctx.setLineDash([]);
      }

      // --- MAIN / BOTTOM PANEL: Baseline-Subtracted Signal, Smooth & Peak Shoulders ---
      ctx.fillStyle = '#0f172a';
      ctx.fillRect(padL, botY, plotW, botH);
      ctx.strokeStyle = '#334155';
      ctx.lineWidth = 1;
      ctx.strokeRect(padL, botY, plotW, botH);

      const yMax = state.yMax;
      const yMin = state.yMin;
      const useAsinh = state.asinh;
      const cof = state.asinhCofactor;
      const sy = (v) => mapY(v, yMin, yMax, botY, botH, useAsinh, cof);
      const yZero = sy(0);

      // Horizontal Y-axis gridlines & ticks
      const ticks = computeYAxisTicks(yMax, useAsinh, cof);
      ctx.font = '10px system-ui, -apple-system, sans-serif';
      ctx.textAlign = 'right';
      for (const tv of ticks) {
        const ty = sy(tv);
        if (ty < botY + 3 || ty > botY + botH - 2) continue;
        ctx.strokeStyle = (tv === 0) ? '#475569' : 'rgba(51,65,85,0.55)';
        ctx.lineWidth = (tv === 0) ? 1.2 : 1.0;
        ctx.beginPath();
        ctx.moveTo(padL, ty);
        ctx.lineTo(padL + plotW, ty);
        ctx.stroke();
        ctx.fillStyle = (tv === 0) ? '#cbd5e1' : '#64748b';
        ctx.fillText(String(tv), padL - 5, ty + 3);
      }

      // Title label
      ctx.textAlign = 'left';
      ctx.fillStyle = '#94a3b8';
      const scaleTag = useAsinh ? `asinh(y/${cof})` : `linear 0..${Math.round(yMax)}`;
      ctx.fillText(`Signal (cyan) & Smooth (violet)  •  ${scaleTag}`, padL + 4, botY - 4);

      const sigArr = vec.sig_rel || vec.smooth;
      const smArr = vec.smooth || vec.sig_rel;

      // Helper to sample smooth curve at arbitrary x_mm for shoulder point markers
      const sampleCurveAtX = (arr, xq) => {
        if (!arr || nPts < 2) return 0;
        if (xq <= xArr[0]) return arr[0];
        if (xq >= xArr[nPts - 1]) return arr[nPts - 1];
        let lo = 0, hi = nPts - 1;
        while (hi - lo > 1) {
          const mid = (lo + hi) >> 1;
          if (xArr[mid] <= xq) lo = mid; else hi = mid;
        }
        const f = (xq - xArr[lo]) / Math.max(1e-6, xArr[hi] - xArr[lo]);
        return arr[lo] * (1 - f) + arr[hi] * f;
      };

      ctx.save();
      ctx.beginPath();
      ctx.rect(padL, botY, plotW, botH);
      ctx.clip();

      // 1. Shaded Warrick peak shoulder bands [left_x_mm, right_x_mm]
      const drawPeakRegion = (ln, fillColor, strokeColor) => {
        if (!ln || !ln.edges_valid || !Number.isFinite(ln.left_x_mm) || !Number.isFinite(ln.right_x_mm)) return;
        if (ln.right_x_mm <= ln.left_x_mm) return;
        const xl = sx(ln.left_x_mm);
        const xr = sx(ln.right_x_mm);

        if (state.showShoulderBands) {
          // Subtle vertical shoulder band + area fill under smooth curve
          ctx.fillStyle = fillColor;
          ctx.globalAlpha = 0.14;
          ctx.fillRect(xl, botY, xr - xl, botH);

          ctx.beginPath();
          ctx.moveTo(xl, clamp(yZero, botY, botY + botH));
          for (let i = 0; i < nPts; i++) {
            if (xArr[i] >= ln.left_x_mm && xArr[i] <= ln.right_x_mm) {
              ctx.lineTo(sx(xArr[i]), sy(smArr[i]));
            }
          }
          ctx.lineTo(xr, clamp(yZero, botY, botY + botH));
          ctx.closePath();
          ctx.globalAlpha = 0.24;
          ctx.fill();
          ctx.globalAlpha = 1.0;

          // Subtle vertical shoulder edges
          ctx.strokeStyle = strokeColor;
          ctx.globalAlpha = 0.45;
          ctx.lineWidth = 1;
          ctx.setLineDash([2, 2]);
          ctx.beginPath();
          ctx.moveTo(xl, botY); ctx.lineTo(xl, botY + botH);
          ctx.moveTo(xr, botY); ctx.lineTo(xr, botY + botH);
          ctx.stroke();
          ctx.setLineDash([]);
          ctx.globalAlpha = 1.0;
        }
      };

      const ctrl = pkt.data?.control;
      const lines = pkt.data?.lines || [];
      drawPeakRegion(ctrl, '#ef4444', '#f87171');
      for (const ln of lines) drawPeakRegion(ln, '#a855f7', '#c084fc');

      // 2. Control & Test peak vertical guides
      ctx.strokeStyle = 'rgba(239,68,68,0.65)';
      ctx.lineWidth = 1.2;
      ctx.setLineDash([4, 3]);
      ctx.beginPath();
      ctx.moveTo(anchorX, botY);
      ctx.lineTo(anchorX, botY + botH);
      ctx.stroke();

      for (const ln of lines) {
        if (!Number.isFinite(ln.peak_x_mm)) continue;
        const tx = sx(ln.peak_x_mm);
        ctx.strokeStyle = 'rgba(168,85,247,0.75)';
        ctx.beginPath();
        ctx.moveTo(tx, botY);
        ctx.lineTo(tx, botY + botH);
        ctx.stroke();
      }
      ctx.setLineDash([]);

      // 3. Plot sig_rel (cyan) & smooth (violet)
      if (sigArr) {
        ctx.strokeStyle = 'rgba(56,189,248,0.65)';
        ctx.lineWidth = 1.1;
        ctx.beginPath();
        for (let i = 0; i < nPts; i++) {
          const px = sx(xArr[i]);
          const py = sy(sigArr[i]);
          if (i === 0) ctx.moveTo(px, py); else ctx.lineTo(px, py);
        }
        ctx.stroke();
      }
      if (smArr) {
        ctx.strokeStyle = '#c084fc';
        ctx.lineWidth = 2.0;
        ctx.beginPath();
        for (let i = 0; i < nPts; i++) {
          const px = sx(xArr[i]);
          const py = sy(smArr[i]);
          if (i === 0) ctx.moveTo(px, py); else ctx.lineTo(px, py);
        }
        ctx.stroke();
      }

      // 4. Crisp shoulder point markers on the smooth curve at left_x_mm and right_x_mm
      if (state.showShoulderPoints) {
        const drawShoulderDots = (ln, color) => {
          if (!ln || !ln.edges_valid) return;
          for (const xm of [ln.left_x_mm, ln.right_x_mm]) {
            if (!Number.isFinite(xm)) continue;
            const px = sx(xm);
            const py = sy(sampleCurveAtX(smArr, xm));
            ctx.beginPath();
            ctx.arc(px, py, 3.2, 0, Math.PI * 2);
            ctx.fillStyle = '#0b1220';
            ctx.fill();
            ctx.strokeStyle = color;
            ctx.lineWidth = 1.8;
            ctx.stroke();
          }
        };
        drawShoulderDots(ctrl, '#f87171');
        for (const ln of lines) drawShoulderDots(ln, '#c084fc');
      }

      ctx.restore(); // end bottom plot clip

      // Crisp un-numbered X-axis line at fixed vertical coordinate `xAxisY`
      ctx.strokeStyle = '#64748b';
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.moveTo(padL, xAxisY);
      ctx.lineTo(padL + plotW, xAxisY);
      ctx.stroke();

      // --- FLUSH-ALIGNED CROPPED STRIP IMAGE DIRECTLY UNDER UN-NUMBERED X-AXIS ---
      // Serves as the visual X-axis reference; clipped cleanly if it extends past bottom!
      if (stripH > 0) {
        ctx.save();
        ctx.beginPath();
        ctx.rect(padL, xAxisY + 1, plotW, stripH - 1);
        ctx.clip();
        ctx.fillStyle = '#070c16';
        ctx.fillRect(padL, xAxisY + 1, plotW, stripH - 1);

        const crop = state.stripCrop;
        if (crop && crop.canvas) {
          // Lock the profile's Control peak pixel (`ctrlCropX`) directly onto `anchorX` (x = 0)
          // using exact 1:1 mm-to-pixel scaling so the strip photo never drifts relative to the plot!
          const cropPpm = (Number.isFinite(crop.pxPerMm) && crop.pxPerMm > 0.5)
            ? crop.pxPerMm
            : ((pose && Number.isFinite(pose.px_per_mm) && pose.px_per_mm > 0.5) ? pose.px_per_mm : 0);
          const scaleRatio = (cropPpm > 0 && Number.isFinite(crop.ctrlCropX))
            ? (pxPerUnit / cropPpm)
            : (Math.max(10, stripRightX - stripLeftX) / Math.max(1, crop.stripLengthPx));
          const drawX = Number.isFinite(crop.ctrlCropX)
            ? (anchorX - crop.ctrlCropX * scaleRatio)
            : (stripLeftX - crop.padLongPx * scaleRatio);
          const drawW = crop.totalLengthPx * scaleRatio;
          const drawH = Math.min(stripH - 2, crop.totalWidthPx * scaleRatio);
          // Bump directly up against the underside of the X-axis; overflows are cropped by clip rect!
          ctx.drawImage(crop.canvas, drawX, xAxisY + 1, drawW, drawH);

          // Dashed yellow pixel bounds showing the exact transverse profile_width_ratio band quantified
          const disp = (pkt && pkt.data && pkt.data.display) || {};
          const profRatio = Number.isFinite(disp.profile_width_ratio)
            ? clamp(disp.profile_width_ratio, 0.05, 1.0)
            : 0.60;
          const stripWidPx = Math.max(4, crop.stripWidthPx || (pose && pose.strip_width_px) || (crop.totalWidthPx * 0.7));
          const bandPx = clamp(profRatio * stripWidPx, 3.0, stripWidPx * 0.85);
          const scaleY = drawH / Math.max(1, crop.totalWidthPx);
          const stripMidY = (xAxisY + 1) + 0.5 * drawH;
          const halfBandDraw = 0.5 * bandPx * scaleY;
          const bx0 = Math.max(padL, drawX);
          const bx1 = Math.min(padL + plotW, drawX + drawW);
          if (bx1 > bx0 + 2 && halfBandDraw >= 1.0) {
            ctx.save();
            ctx.strokeStyle = 'rgba(250, 204, 21, 0.95)';
            ctx.lineWidth = 1.25;
            ctx.setLineDash([4, 3]);
            ctx.beginPath();
            ctx.moveTo(bx0, stripMidY - halfBandDraw);
            ctx.lineTo(bx1, stripMidY - halfBandDraw);
            ctx.moveTo(bx0, stripMidY + halfBandDraw);
            ctx.lineTo(bx1, stripMidY + halfBandDraw);
            ctx.stroke();
            ctx.restore();
          }

          // Tiny tick marks on strip image showing exact C and T_A positions
          ctx.strokeStyle = 'rgba(239,68,68,0.85)';
          ctx.lineWidth = 1.5;
          ctx.beginPath();
          ctx.moveTo(anchorX, xAxisY + 1);
          ctx.lineTo(anchorX, xAxisY + 9);
          ctx.stroke();
          for (const ln of lines) {
            if (!Number.isFinite(ln.peak_x_mm)) continue;
            const tx = sx(ln.peak_x_mm);
            ctx.strokeStyle = 'rgba(168,85,247,0.9)';
            ctx.beginPath();
            ctx.moveTo(tx, xAxisY + 1);
            ctx.lineTo(tx, xAxisY + 9);
            ctx.stroke();
          }
        } else {
          ctx.fillStyle = '#475569';
          ctx.font = '10px system-ui, -apple-system, sans-serif';
          ctx.textAlign = 'center';
          ctx.fillText('Aligned strip image axis (shown on capture / live crop)', padL + plotW * 0.5, xAxisY + stripH * 0.55);
        }
        ctx.restore();
      }

      // Save geometry for mouseover crosshair hit-testing
      state.lastGeom = { padL, plotW, padT, botY, botH, xAxisY, anchorX, pxPerUnit, xMin, xMax, xArr, vec, sy };

      // --- INTERACTIVE MOUSEOVER CROSSHAIR (Captured Result View) ---
      if (state.enableCrosshair && state.hoverCssX !== null &&
          state.hoverCssX >= padL && state.hoverCssX <= padL + plotW &&
          state.hoverCssY >= padT && state.hoverCssY <= xAxisY) {
        const hx = state.hoverCssX;
        const xq = (hx - anchorX) / Math.max(1e-6, pxPerUnit);
        if (xq >= xMin && xq <= xMax) {
          const vSm = sampleCurveAtX(smArr, xq);
          const vSig = sampleCurveAtX(sigArr, xq);
          const vRaw = vec.raw ? sampleCurveAtX(vec.raw, xq) : NaN;
          const vBg = vec.bg ? sampleCurveAtX(vec.bg, xq) : NaN;
          const pySm = sy(vSm);

          ctx.strokeStyle = 'rgba(248,250,252,0.55)';
          ctx.lineWidth = 1;
          ctx.setLineDash([3, 3]);
          ctx.beginPath();
          ctx.moveTo(hx, padT);
          ctx.lineTo(hx, xAxisY + stripH);
          ctx.stroke();
          ctx.setLineDash([]);

          // Highlight dot on smooth curve
          ctx.beginPath();
          ctx.arc(hx, clamp(pySm, botY, botY + botH), 4, 0, Math.PI * 2);
          ctx.fillStyle = '#f8fafc';
          ctx.fill();
          ctx.strokeStyle = '#a855f7';
          ctx.lineWidth = 2;
          ctx.stroke();

          // Compute exact pixel offset from Control matching spreadsheet px_<k> columns 1:1
          const vecPpm = (nPts > 1 && Math.abs(xArr[nPts - 1] - xArr[0]) > 1e-6)
            ? (nPts - 1) / Math.abs(xArr[nPts - 1] - xArr[0])
            : ((pose && Number.isFinite(pose.px_per_mm) && pose.px_per_mm > 0.5) ? pose.px_per_mm : 24.0);
          const pxOff = Math.round(xq * vecPpm);
          const pxSignStr = pxOff > 0 ? `+${pxOff}` : `${pxOff}`;
          const sameSigSm = (sigArr === smArr);

          // Sleek HUD readout box (pixel position first to match sheet px_* columns, followed by ~mm)
          const linesTxt = [
            `px_${pxSignStr} (~${fmt(xq, 2)} mm)`,
            sameSigSm ? `Signal: ${fmt(vSm, 1)}` : `Smooth: ${fmt(vSm, 1)}  |  SigRel: ${fmt(vSig, 1)}`,
            Number.isFinite(vRaw) ? `Raw: ${fmt(vRaw, 1)}  |  ALS BG: ${fmt(vBg, 1)}` : ''
          ].filter(Boolean);
          ctx.font = '10.5px ui-monospace, SFMono-Regular, Menlo, monospace';
          let boxW = 0;
          for (const lt of linesTxt) boxW = Math.max(boxW, ctx.measureText(lt).width);
          boxW += 14;
          const boxH = linesTxt.length * 14 + 8;
          const bx = (hx + 12 + boxW < padL + plotW) ? (hx + 12) : (hx - 12 - boxW);
          const by = botY + 6;
          ctx.fillStyle = 'rgba(2,6,23,0.90)';
          ctx.strokeStyle = '#475569';
          ctx.lineWidth = 1;
          ctx.fillRect(bx, by, boxW, boxH);
          ctx.strokeRect(bx, by, boxW, boxH);
          ctx.fillStyle = '#e2e8f0';
          ctx.textAlign = 'left';
          for (let li = 0; li < linesTxt.length; li++) {
            ctx.fillText(linesTxt[li], bx + 7, by + 15 + li * 14);
          }
        }
      }

      ctx.restore();
    }

    function scheduleDraw() {
      if (state.rafPending) return;
      state.rafPending = true;
      if (typeof requestAnimationFrame === 'function') {
        requestAnimationFrame(drawNow);
      } else {
        drawNow();
      }
    }

    if (canvasEl && state.enableCrosshair && typeof canvasEl.addEventListener === 'function') {
      canvasEl.addEventListener('mousemove', (ev) => {
        const r = canvasEl.getBoundingClientRect();
        state.hoverCssX = ev.clientX - r.left;
        state.hoverCssY = ev.clientY - r.top;
        scheduleDraw();
      });
      canvasEl.addEventListener('mouseleave', () => {
        state.hoverCssX = null;
        state.hoverCssY = null;
        scheduleDraw();
      });
    }

    return {
      update(packet, vectors, stripCrop) {
        state.packet = packet;
        state.vectors = vectors || null;
        if (stripCrop !== undefined) state.stripCrop = stripCrop;
        // Apply computer display defaults once if caller did not explicitly lock them
        if (packet?.data?.display && options?.syncFromPacketDisplay) {
          const d = packet.data.display;
          if (Number.isFinite(d.plot_y_max)) state.yMax = d.plot_y_max;
          if (typeof d.plot_asinh === 'boolean') state.asinh = d.plot_asinh;
          if (Number.isFinite(d.plot_asinh_cofactor)) state.asinhCofactor = d.plot_asinh_cofactor;
        }
        scheduleDraw();
      },
      setOptions(patch) {
        Object.assign(state, patch || {});
        scheduleDraw();
      },
      getOptions() {
        return {
          panels: state.panels,
          yMax: state.yMax,
          asinh: state.asinh,
          asinhCofactor: state.asinhCofactor,
          stripBandH: state.stripBandH
        };
      },
      redraw: drawNow
    };
  }

  function injectBaseStyles() {
    if (typeof document === 'undefined' || document.getElementById('fia-plot-styles')) return;
    const st = document.createElement('style');
    st.id = 'fia-plot-styles';
    st.textContent = `
      .fia-view { background:#0b1220; border:1px solid #1e293b; border-radius:10px; padding:8px 10px; color:#e2e8f0; font-family:system-ui,-apple-system,sans-serif; box-sizing:border-box; }
      .fia-view-head { display:flex; flex-wrap:nowrap; align-items:center; justify-content:space-between; gap:6px; margin-bottom:6px; font-size:11.5px; min-height:24px; overflow:hidden; }
      .fia-view-title { font-weight:700; color:#f8fafc; font-size:12px; display:flex; align-items:center; gap:5px; min-width:0; white-space:nowrap; overflow:hidden; }
      .fia-pill { display:inline-block; padding:2px 6px; border-radius:999px; font-size:10px; font-weight:600; background:#1e293b; color:#cbd5e1; white-space:nowrap; max-width:96px; overflow:hidden; text-overflow:ellipsis; }
      .fia-pill-locked { background:#14532d; color:#86efac; }
      .fia-pill-tracking { background:#0c4a6e; color:#7dd3fc; }
      .fia-pill-degraded { background:#78350f; color:#fde68a; }
      .fia-controls { display:flex; flex-wrap:nowrap; align-items:center; gap:5px; font-size:10.5px; color:#94a3b8; flex-shrink:0; white-space:nowrap; }
      .fia-controls label { display:inline-flex; align-items:center; gap:3px; cursor:pointer; }
      .fia-controls input[type="number"] { width:42px; background:#020617; color:#e2e8f0; border:1px solid #334155; border-radius:5px; padding:1px 4px; font-size:10.5px; }
      .fia-controls button { background:#1e293b; color:#e2e8f0; border:1px solid #334155; border-radius:5px; padding:2px 6px; font-size:10.5px; cursor:pointer; }
      .fia-controls button:hover { background:#334155; }
      .fia-canvas-wrap { position:relative; width:100%; overflow:hidden; border-radius:6px; flex-shrink:0; }
      .fia-canvas-wrap canvas { display:block; width:100%; }
      .fia-kpi-bar { display:grid; grid-template-columns:repeat(2,minmax(0,1fr)); gap:5px; margin-top:6px; }
      @media (min-width: 560px) { .fia-kpi-bar { grid-template-columns:repeat(4,minmax(0,1fr)); } }
      .fia-kpi { background:#0f172a; border:1px solid #1e293b; border-radius:6px; padding:5px 7px; height:52px; overflow:hidden; display:flex; flex-direction:column; justify-content:center; }
      .fia-kpi-lbl { font-size:9.5px; color:#94a3b8; text-transform:uppercase; letter-spacing:0.04em; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; line-height:1.2; }
      .fia-kpi-val { font-size:13.5px; font-weight:700; color:#f8fafc; font-variant-numeric:tabular-nums; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; line-height:1.25; }
      .fia-kpi-sub { font-size:9.5px; color:#64748b; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; line-height:1.2; }
    `;
    document.head.appendChild(st);
  }

  function buildPanelDOM(containerEl, opts) {
    injectBaseStyles();
    const isMobile = (typeof window !== 'undefined') ? (window.innerWidth < 768) : false;
    const initPanels = opts?.panels || (isMobile ? 1 : 2);
    const fixedH = opts?.height || (initPanels === 2 ? 290 : 210);
    const title = opts?.title || (opts?.isCapture ? 'Captured Result' : 'Live Rolling Profile');
    const initYMax = Number.isFinite(opts?.yMax) ? opts.yMax : 150;
    const initAsinh = Boolean(opts?.asinh);
    const initCof = Number.isFinite(opts?.asinhCofactor) ? opts.asinhCofactor : 5;

    const hidePills = Boolean(opts?.hidePills);

    containerEl.innerHTML = `
      <div class="fia-view">
        <div class="fia-view-head">
          <div class="fia-view-title">
            <span>${title}</span>
            <span class="fia-pill" data-el="status" ${hidePills ? 'style="display:none"' : ''}>Idle</span>
            <span class="fia-pill" data-el="rolling" ${hidePills ? 'style="display:none"' : ''}>1/1</span>
          </div>
          <div class="fia-controls">
            <button type="button" data-el="toggle-panels">${initPanels === 2 ? '2-Panel' : '1-Panel'}</button>
            <label>Y-Max <input type="number" data-el="ymax" min="20" max="300" step="10" value="${initYMax}"/></label>
            <label><input type="checkbox" data-el="asinh" ${initAsinh ? 'checked' : ''}/> asinh</label>
            <label>c <input type="number" data-el="cofactor" min="0.5" max="50" step="0.5" value="${initCof}"/></label>
          </div>
        </div>
        <div class="fia-canvas-wrap" style="height:${fixedH}px;">
          <canvas data-el="canvas" style="height:${fixedH}px;"></canvas>
        </div>
        <div class="fia-kpi-bar" data-el="kpis"></div>
      </div>
    `;

    const q = (sel) => containerEl.querySelector(`[data-el="${sel}"]`);
    const canvasEl = q('canvas');
    const statusEl = q('status');
    const rollingEl = q('rolling');
    const kpiEl = q('kpis');
    const btnPanels = q('toggle-panels');
    const inYMax = q('ymax');
    const inAsinh = q('asinh');
    const inCof = q('cofactor');

    const plotter = createProfileCanvas(canvasEl, {
      panels: initPanels,
      yMax: initYMax,
      asinh: initAsinh,
      asinhCofactor: initCof,
      stripBandH: opts?.stripBandH ?? 48,
      enableCrosshair: Boolean(opts?.enableCrosshair)
    });

    btnPanels.addEventListener('click', () => {
      const next = plotter.getOptions().panels === 2 ? 1 : 2;
      btnPanels.textContent = next === 2 ? '2-Panel' : '1-Panel';
      plotter.setOptions({ panels: next });
    });
    inYMax.addEventListener('change', () => {
      const v = parseFloat(inYMax.value);
      if (Number.isFinite(v) && v >= 10) plotter.setOptions({ yMax: v });
    });
    inAsinh.addEventListener('change', () => {
      plotter.setOptions({ asinh: inAsinh.checked });
    });
    inCof.addEventListener('change', () => {
      const v = parseFloat(inCof.value);
      if (Number.isFinite(v) && v >= 0.1) plotter.setOptions({ asinhCofactor: v });
    });

    let lastPacket = null;
    let lastCrop = null;

    function updateMetrics(packet) {
      if (!packet) {
        statusEl.textContent = 'Idle';
        statusEl.className = 'fia-pill';
        rollingEl.textContent = '—';
        renderKpiCards(null, null, null);
        return;
      }
      const st = packet.status || {};
      const stateStr = (st.state || 'idle').toLowerCase();
      statusEl.textContent = st.ok ? stateStr.toUpperCase() : (st.codes?.[0] || stateStr.toUpperCase());
      statusEl.className = 'fia-pill ' + (
        stateStr === 'locked' ? 'fia-pill-locked' :
        stateStr === 'tracking' ? 'fia-pill-tracking' :
        stateStr === 'degraded' ? 'fia-pill-degraded' : ''
      );

      const qual = packet.data?.quality;
      if (qual) {
        const bc = qual.rolling_buffer_count ?? qual.burst_frames ?? 1;
        const bt = qual.rolling_target ?? bc;
        const culled = qual.rolling_culled ?? 0;
        rollingEl.textContent = `N=${bc}/${bt}${culled > 0 ? ` (-${culled})` : ''}`;
      }

      const c = packet.data?.control || null;
      const t = packet.data?.lines?.[0] || null;
      const pose = packet.data?.pose || null;
      renderKpiCards(c, t, pose);
    }

    function renderKpiCards(c, t, pose) {
      kpiEl.innerHTML = `
        <div class="fia-kpi">
          <div class="fia-kpi-lbl">Control (C)</div>
          <div class="fia-kpi-val">${c ? fmt(c.signal, 1) : '—'}</div>
          <div class="fia-kpi-sub">AUC: ${c ? fmt(c.auc, 0) + ' px' : '—'}</div>
        </div>
        <div class="fia-kpi">
          <div class="fia-kpi-lbl">${t ? t.id : 'T_A'} Peak</div>
          <div class="fia-kpi-val">${t ? fmt(t.signal, 1) : '—'}</div>
          <div class="fia-kpi-sub">AUC: ${t ? fmt(t.auc, 0) + ' px' : '—'}</div>
        </div>
        <div class="fia-kpi">
          <div class="fia-kpi-lbl">T/C (Peak)</div>
          <div class="fia-kpi-val">${t ? fmt(t.ratio_to_control, 3) : '—'}</div>
          <div class="fia-kpi-sub">SNR: ${t ? fmt(t.snr, 1) : '—'} • c ${t ? fmt(t.confidence, 2) : '—'}</div>
        </div>
        <div class="fia-kpi">
          <div class="fia-kpi-lbl">T/C (AUC)</div>
          <div class="fia-kpi-val">${t ? fmt(t.auc_ratio_to_control, 3) : '—'}</div>
          <div class="fia-kpi-sub">Scale: ${pose ? fmt(pose.px_per_mm, 1) + ' px/mm' : '—'}</div>
        </div>
      `;
    }
    // Pre-populate fixed-height KPI cards immediately so layout never shifts on lock/unlock!
    renderKpiCards(null, null, null);

    return {
      update(packet, vectors, stripCrop) {
        lastPacket = packet;
        if (stripCrop !== undefined) lastCrop = stripCrop;
        updateMetrics(packet);
        plotter.update(packet, vectors, stripCrop);
      },
      setOptions(patch) {
        if (patch.yMax !== undefined) inYMax.value = String(patch.yMax);
        if (patch.asinh !== undefined) inAsinh.checked = Boolean(patch.asinh);
        if (patch.asinhCofactor !== undefined) inCof.value = String(patch.asinhCofactor);
        if (patch.panels !== undefined) btnPanels.textContent = patch.panels === 2 ? '2-Panel' : '1-Panel';
        plotter.setOptions(patch);
      },
      exportSnapshot() {
        return {
          packet: lastPacket,
          cropDataUrl: (lastCrop && lastCrop.canvas) ? lastCrop.canvas.toDataURL('image/png') : null,
          cropMeta: lastCrop ? {
            padLongPx: lastCrop.padLongPx,
            padTransPx: lastCrop.padTransPx,
            stripLengthPx: lastCrop.stripLengthPx,
            stripWidthPx: lastCrop.stripWidthPx
          } : null
        };
      },
      plotter
    };
  }

  function createLiveView(containerEl, opts) {
    return buildPanelDOM(containerEl, Object.assign({ isCapture: false, enableCrosshair: false }, opts));
  }

  function createCaptureView(containerEl, opts) {
    return buildPanelDOM(containerEl, Object.assign({ isCapture: true, enableCrosshair: true }, opts));
  }

  // Register Zero-Dependency Web Components for one-tag embedding in R Shiny & Firebase PWAs!
  if (typeof customElements !== 'undefined' && typeof HTMLElement !== 'undefined') {
    if (!customElements.get('fia-lfa-plot')) {
      class FiaLfaPlotElement extends HTMLElement {
        connectedCallback() {
          if (this._view) return;
          this._view = createLiveView(this, {
            title: this.getAttribute('title') || 'Live Rolling Profile',
            height: parseInt(this.getAttribute('height') || '0', 10) || undefined,
            yMax: parseFloat(this.getAttribute('y-max') || '150'),
            asinh: this.hasAttribute('asinh'),
            asinhCofactor: parseFloat(this.getAttribute('asinh-cofactor') || '5'),
            hidePills: this.hasAttribute('hide-pills')
          });
        }
        update(packet, vectors, stripCrop) {
          if (!this._view) this.connectedCallback();
          this._view.update(packet, vectors, stripCrop);
        }
        setOptions(patch) {
          if (!this._view) this.connectedCallback();
          this._view.setOptions(patch);
        }
      }
      customElements.define('fia-lfa-plot', FiaLfaPlotElement);
    }

    if (!customElements.get('fia-lfa-capture')) {
      class FiaLfaCaptureElement extends HTMLElement {
        connectedCallback() {
          if (this._view) return;
          this._view = createCaptureView(this, {
            title: this.getAttribute('title') || 'Captured LFA Result',
            height: parseInt(this.getAttribute('height') || '0', 10) || undefined,
            yMax: parseFloat(this.getAttribute('y-max') || '150'),
            asinh: this.hasAttribute('asinh'),
            asinhCofactor: parseFloat(this.getAttribute('asinh-cofactor') || '5')
          });
        }
        setResult(packet, sourceElOrCrop, cropOpts, vectors) {
          if (!this._view) this.connectedCallback();
          let crop = null;
          if (sourceElOrCrop && sourceElOrCrop.canvas) {
            crop = sourceElOrCrop;
          } else if (sourceElOrCrop) {
            crop = extractAlignedStripCrop(sourceElOrCrop, packet, cropOpts);
          }
          this._view.update(packet, vectors || null, crop);
        }
        setOptions(patch) {
          if (!this._view) this.connectedCallback();
          this._view.setOptions(patch);
        }
        exportSnapshot() {
          return this._view ? this._view.exportSnapshot() : null;
        }
      }
      customElements.define('fia-lfa-capture', FiaLfaCaptureElement);
    }
  }

  const api = {
    asinhTransform,
    extractAlignedStripCrop,
    createProfileCanvas,
    createLiveView,
    createCaptureView
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  } else {
    global.FiaPlot = api;
  }
})(typeof window !== 'undefined' ? window : globalThis);
