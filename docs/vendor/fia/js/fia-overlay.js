/**
 * FIA Overlay Renderer (wasm/js/fia-overlay.js)
 *
 * Converts standardized ROI OverlayPrimitives (`schema_version: "1.0"`) into either:
 *   1. 1:1 sensor-pixel-locked SVG (`viewBox="0 0 W H" preserveAspectRatio="xMidYMid meet"`), or
 *   2. Fast HTML5 Canvas2D vector graphics.
 *
 * Zero framework dependencies; usable in standalone web apps, Firebase PWAs, and R-Package-USBCamera.
 */
(function(global) {
  'use strict';

  const SVG_NS = 'http://www.w3.org/2000/svg';

  function escAttr(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;')
      .replace(/"/g, '&quot;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;');
  }

  /**
   * Build a self-contained SVG string from an array of OverlayPrimitives.
   *
   * @param {Array} overlays OverlayPrimitive list in oriented raw-frame pixel coordinates [0..width] x [0..height]
   * @param {number} width   Oriented raw-frame pixel width
   * @param {number} height  Oriented raw-frame pixel height
   * @param {string|Object} [extraStyleOrOpts] Optional extra CSS style string OR { extraStyle, viewport }
   */
  function overlaysToSVGString(overlays, width, height, extraStyleOrOpts) {
    const w = Math.max(1, Math.round(width || 1280));
    const h = Math.max(1, Math.round(height || 960));
    const isObj = Boolean(extraStyleOrOpts && typeof extraStyleOrOpts === 'object');
    const extraStyle = isObj ? (extraStyleOrOpts.extraStyle || '') : (extraStyleOrOpts || '');
    const vpArg = isObj ? extraStyleOrOpts.viewport : null;
    const mapping = vpArg
      ? (typeof vpArg.getMapping === 'function' ? vpArg.getMapping() : vpArg)
      : null;

    let vbAttr = `0 0 ${w} ${h}`;
    let parAttr = 'xMidYMid meet';
    let zoomDiv = 1.0;
    if (mapping && mapping.valid && mapping.viewBox) {
      const scaleX = w / Math.max(1, mapping.orientedW || w);
      const scaleY = h / Math.max(1, mapping.orientedH || h);
      const vb = mapping.viewBox;
      vbAttr = `${(vb.x * scaleX).toFixed(3)} ${(vb.y * scaleY).toFixed(3)} ${(vb.width * scaleX).toFixed(3)} ${(vb.height * scaleY).toFixed(3)}`;
      parAttr = 'none';
      zoomDiv = Math.max(1.0, Number(mapping.viewZoom) || 1.0);
    }

    const parts = [
      `<svg xmlns="${SVG_NS}" viewBox="${vbAttr}" preserveAspectRatio="${parAttr}" ` +
      `data-natural-width="${w}" data-natural-height="${h}" ` +
      `class="fia-svg-overlay usb-camera-svg-overlay" ` +
      `style="position:absolute;top:0;left:0;width:100%;height:100%;pointer-events:none;${escAttr(extraStyle)}">`
    ];

    const list = Array.isArray(overlays) ? overlays : [];
    for (let i = 0; i < list.length; i++) {
      const ov = list[i];
      if (!ov || !Array.isArray(ov.coords)) continue;
      const c = ov.coords;
      const color = escAttr(ov.color || '#22c55e');
      const swRaw = Number.isFinite(ov.stroke_width) ? ov.stroke_width : 2;
      const sw = +(Math.max(0.6, swRaw / zoomDiv)).toFixed(2);
      const dash = ov.dashed ? ` stroke-dasharray="${+(sw * 3).toFixed(2)} ${+(sw * 2).toFixed(2)}"` : '';
      const role = escAttr(ov.role || '');

      let labelX = null;
      let labelY = null;

      if (ov.kind === 'line' && c.length >= 4) {
        parts.push(`<line data-role="${role}" x1="${c[0]}" y1="${c[1]}" x2="${c[2]}" y2="${c[3]}" stroke="${color}" stroke-width="${sw}"${dash} />`);
        labelX = c[0];
        labelY = Math.min(c[1], c[3]) - 6 / zoomDiv;
      } else if (ov.kind === 'rect' && c.length >= 4) {
        parts.push(`<rect data-role="${role}" x="${c[0]}" y="${c[1]}" width="${c[2]}" height="${c[3]}" fill="none" stroke="${color}" stroke-width="${sw}"${dash} />`);
        labelX = c[0] + 4 / zoomDiv;
        labelY = c[1] - 6 / zoomDiv;
      } else if ((ov.kind === 'polygon' || ov.kind === 'polyline') && c.length >= 4) {
        const pts = [];
        let minY = Infinity;
        let anchorX = c[0];
        for (let k = 0; k + 1 < c.length; k += 2) {
          pts.push(`${c[k]},${c[k + 1]}`);
          if (c[k + 1] < minY) {
            minY = c[k + 1];
            anchorX = c[k];
          }
        }
        const tag = ov.kind === 'polygon' ? 'polygon' : 'polyline';
        parts.push(`<${tag} data-role="${role}" points="${pts.join(' ')}" fill="none" stroke="${color}" stroke-width="${sw}"${dash} />`);
        labelX = anchorX;
        labelY = minY - 6 / zoomDiv;
      } else if (ov.kind === 'circle' && c.length >= 3) {
        parts.push(`<circle data-role="${role}" cx="${c[0]}" cy="${c[1]}" r="${c[2]}" fill="none" stroke="${color}" stroke-width="${sw}"${dash} />`);
        labelX = c[0] - c[2];
        labelY = c[1] - c[2] - 6 / zoomDiv;
      } else if (ov.kind === 'point' && c.length >= 2) {
        parts.push(`<circle data-role="${role}" cx="${c[0]}" cy="${c[1]}" r="${+(Math.max(2, sw * 1.5)).toFixed(2)}" fill="${color}" />`);
        labelX = c[0] + 6 / zoomDiv;
        labelY = c[1] - 6 / zoomDiv;
      } else if (ov.kind === 'text' && c.length >= 2) {
        labelX = c[0];
        labelY = c[1];
      }

      if (ov.label && labelX !== null && labelY !== null) {
        const baseFont = Math.max(8, Math.round((Math.min(w, h) * 0.022) / zoomDiv));
        const isLineTag = (role === 'control_line_label' || role === 'test_line_label');
        const fontSize = isLineTag ? Math.round(baseFont * 2.2) : baseFont;
        const fontWeight = isLineTag ? '700' : '600';
        const fontFamily = isLineTag
          ? 'Verdana, Arial, Liberation Sans, sans-serif'
          : 'system-ui, -apple-system, sans-serif';
        const labelStrokeW = +(Math.max(1.0, 3.0 / zoomDiv)).toFixed(2);
        const strokeAttrs = isLineTag
          ? ''
          : ` stroke="rgba(0,0,0,0.75)" stroke-width="${labelStrokeW}" paint-order="stroke"`;
        const ty = Math.max(fontSize + 2, labelY);
        parts.push(
          `<text data-role="${role}-label" x="${labelX}" y="${ty}" fill="${color}" ` +
          `font-size="${fontSize}px" font-family="${fontFamily}" font-weight="${fontWeight}"` +
          `${strokeAttrs}>${escAttr(ov.label)}</text>`
        );
      }
    }

    parts.push('</svg>');
    return parts.join('');
  }

  /**
   * Render OverlayPrimitives directly into a container DOM element as a pixel-locked SVG.
   */
  function renderOverlaysToContainer(containerEl, overlays, width, height, opts) {
    if (!containerEl) return;
    if (!overlays || overlays.length === 0) {
      containerEl.innerHTML = '';
      return;
    }
    containerEl.innerHTML = overlaysToSVGString(overlays, width, height, opts);
  }

  /**
   * Draw OverlayPrimitives onto a 2D canvas context sized to (width x height).
   */
  function renderOverlaysToCanvas(ctx, overlays, width, height) {
    if (!ctx) return;
    ctx.clearRect(0, 0, width, height);
    const list = Array.isArray(overlays) ? overlays : [];
    const fontSize = Math.max(12, Math.round(Math.min(width, height) * 0.022));

    for (let i = 0; i < list.length; i++) {
      const ov = list[i];
      if (!ov || !Array.isArray(ov.coords)) continue;
      const c = ov.coords;
      const color = ov.color || '#22c55e';
      const sw = Number.isFinite(ov.stroke_width) ? ov.stroke_width : 2;

      ctx.save();
      ctx.strokeStyle = color;
      ctx.fillStyle = color;
      ctx.lineWidth = sw;
      ctx.setLineDash(ov.dashed ? [Math.round(sw * 3), Math.round(sw * 2)] : []);

      let labelX = null;
      let labelY = null;

      if (ov.kind === 'line' && c.length >= 4) {
        ctx.beginPath();
        ctx.moveTo(c[0], c[1]);
        ctx.lineTo(c[2], c[3]);
        ctx.stroke();
        labelX = c[0];
        labelY = Math.min(c[1], c[3]) - 6;
      } else if (ov.kind === 'rect' && c.length >= 4) {
        ctx.strokeRect(c[0], c[1], c[2], c[3]);
        labelX = c[0] + 4;
        labelY = c[1] - 6;
      } else if ((ov.kind === 'polygon' || ov.kind === 'polyline') && c.length >= 4) {
        ctx.beginPath();
        ctx.moveTo(c[0], c[1]);
        let minY = c[1];
        let anchorX = c[0];
        for (let k = 2; k + 1 < c.length; k += 2) {
          ctx.lineTo(c[k], c[k + 1]);
          if (c[k + 1] < minY) {
            minY = c[k + 1];
            anchorX = c[k];
          }
        }
        if (ov.kind === 'polygon') ctx.closePath();
        ctx.stroke();
        labelX = anchorX;
        labelY = minY - 6;
      } else if (ov.kind === 'circle' && c.length >= 3) {
        ctx.beginPath();
        ctx.arc(c[0], c[1], c[2], 0, Math.PI * 2);
        ctx.stroke();
        labelX = c[0] - c[2];
        labelY = c[1] - c[2] - 6;
      } else if (ov.kind === 'point' && c.length >= 2) {
        ctx.beginPath();
        ctx.arc(c[0], c[1], Math.max(3, sw * 1.5), 0, Math.PI * 2);
        ctx.fill();
        labelX = c[0] + 6;
        labelY = c[1] - 6;
      } else if (ov.kind === 'text' && c.length >= 2) {
        labelX = c[0];
        labelY = c[1];
      }

      if (ov.label && labelX !== null && labelY !== null) {
        const isLineTag = (ov.role === 'control_line_label' || ov.role === 'test_line_label');
        const drawFont = isLineTag ? Math.round(fontSize * 2.4) : fontSize;
        const drawWeight = isLineTag ? '700' : '600';
        const drawFamily = isLineTag
          ? 'Verdana, Arial, Liberation Sans, sans-serif'
          : 'system-ui, -apple-system, sans-serif';
        ctx.setLineDash([]);
        ctx.font = `${drawWeight} ${drawFont}px ${drawFamily}`;
        const ty = Math.max(drawFont + 2, labelY);
        if (!isLineTag) {
          ctx.strokeStyle = 'rgba(0,0,0,0.78)';
          ctx.lineWidth = 3;
          ctx.strokeText(ov.label, labelX, ty);
        }
        ctx.fillText(ov.label, labelX, ty);
      }

      ctx.restore();
    }
  }

  const api = {
    overlaysToSVGString,
    renderOverlaysToContainer,
    renderOverlaysToCanvas
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  } else {
    global.FIAOverlay = api;
  }
})(typeof window !== 'undefined' ? window : globalThis);
