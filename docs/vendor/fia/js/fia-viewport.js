/**
 * FIAViewport: Single-Source-of-Truth Video & SVG Overlay Viewport Controller (wasm/js/fia-viewport.js)
 *
 * Guarantees exact 1:1 pixel lock between a live <video> / <canvas> / <img> element and any
 * SVG overlay authored in oriented raw-frame pixel coordinates [0..W] x [0..H], across:
 *   - Any container aspect ratio & live resizing (via ResizeObserver)
 *   - Any camera stream aspect ratio (portrait or landscape)
 *   - Any orientation (0 / 90 / 180 / 270 deg rotation + flipH / flipV)
 *   - Two independent zoom controls:
 *       1. viewZoom   (pure client viewport magnification of the raw stream; never alters raw pixels or ROIs)
 *       2. cameraZoom (hardware MediaStreamTrack zoom via FIACameraSource; default 1.0)
 *
 * Zero framework dependencies; usable in standalone web apps, Chrome extensions, and R-Package-USBCamera.
 */
(function(global) {
  'use strict';

  function clamp(v, lo, hi) {
    return v < lo ? lo : (v > hi ? hi : v);
  }

  /**
   * Pure deterministic viewport mapping function (also unit-testable in Node without DOM!).
   *
   * Given container CSS size (containerW, containerH), raw unrotated source size (rawW, rawH),
   * orientation (rotation, flipH, flipV), fitMode ('contain' | 'cover'), viewZoom (>= 1),
   * and optional normalized pan offsets (panNormX, panNormY), returns exact video layout and
   * matching SVG viewBox in oriented raw-frame pixel coordinates [0..orientedW] x [0..orientedH].
   */
  function computeViewportMapping(params) {
    const p = params || {};
    const rawW = Math.max(1, Number(p.rawW) || 1280);
    const rawH = Math.max(1, Number(p.rawH) || 960);
    const rot = (((parseInt(p.rotation, 10) || 0) % 360) + 360) % 360;
    const sideways = (rot === 90 || rot === 270);
    const flipH = Boolean(p.flipH);
    const flipV = Boolean(p.flipV);
    const orientedW = sideways ? rawH : rawW;
    const orientedH = sideways ? rawW : rawH;

    const containerW = Math.max(0, Number(p.containerW) || 0);
    const containerH = Math.max(0, Number(p.containerH) || 0);
    const viewZoom = clamp(Number(p.viewZoom) || 1.0, 1.0, 8.0);
    const cameraZoom = clamp(Number(p.cameraZoom) || 1.0, 1.0, 16.0);
    const fitMode = p.fitMode === 'cover' ? 'cover' : 'contain';

    if (containerW <= 0 || containerH <= 0) {
      return {
        valid: false,
        rawW,
        rawH,
        orientedW,
        orientedH,
        rotation: rot,
        flipH,
        flipV,
        containerW,
        containerH,
        viewZoom,
        cameraZoom,
        fitMode,
        fitScale: 1.0,
        cssPxPerRawPx: 1.0,
        videoCssWidth: rawW,
        videoCssHeight: rawH,
        panCssX: 0,
        panCssY: 0,
        viewBox: { x: 0, y: 0, width: orientedW, height: orientedH },
        visibleRect: { x: 0, y: 0, width: orientedW, height: orientedH }
      };
    }

    const sxFit = containerW / orientedW;
    const syFit = containerH / orientedH;
    const fitScale = fitMode === 'cover' ? Math.max(sxFit, syFit) : Math.min(sxFit, syFit);
    const cssPxPerRawPx = fitScale * viewZoom;

    const videoCssWidth = rawW * cssPxPerRawPx;
    const videoCssHeight = rawH * cssPxPerRawPx;
    const orientedCssW = orientedW * cssPxPerRawPx;
    const orientedCssH = orientedH * cssPxPerRawPx;

    // Clamp optional pan so the frame never pans off into empty space beyond its scaled overflow
    const maxPanCssX = Math.max(0, 0.5 * (orientedCssW - containerW));
    const maxPanCssY = Math.max(0, 0.5 * (orientedCssH - containerH));
    const reqPanX = (Number(p.panNormX) || 0) * orientedCssW;
    const reqPanY = (Number(p.panNormY) || 0) * orientedCssH;
    const panCssX = clamp(reqPanX, -maxPanCssX, maxPanCssX);
    const panCssY = clamp(reqPanY, -maxPanCssY, maxPanCssY);

    // Exact raw-pixel viewBox mapped 1:1 onto [0..containerW] x [0..containerH]
    const vbW = containerW / cssPxPerRawPx;
    const vbH = containerH / cssPxPerRawPx;
    const vbX = 0.5 * orientedW - 0.5 * vbW - panCssX / cssPxPerRawPx;
    const vbY = 0.5 * orientedH - 0.5 * vbH - panCssY / cssPxPerRawPx;

    // Clamped visible subset of [0..orientedW] x [0..orientedH] actually on screen
    const visX0 = clamp(vbX, 0, orientedW);
    const visY0 = clamp(vbY, 0, orientedH);
    const visX1 = clamp(vbX + vbW, 0, orientedW);
    const visY1 = clamp(vbY + vbH, 0, orientedH);

    return {
      valid: true,
      rawW,
      rawH,
      orientedW,
      orientedH,
      rotation: rot,
      flipH,
      flipV,
      containerW,
      containerH,
      viewZoom,
      cameraZoom,
      fitMode,
      fitScale,
      cssPxPerRawPx,
      videoCssWidth,
      videoCssHeight,
      panCssX,
      panCssY,
      viewBox: { x: vbX, y: vbY, width: vbW, height: vbH },
      visibleRect: {
        x: visX0,
        y: visY0,
        width: Math.max(0, visX1 - visX0),
        height: Math.max(0, visY1 - visY0)
      }
    };
  }

  /**
   * Apply a computed ViewportMapping to an existing <svg> element so its coordinates
   * stay locked 1:1 with the media element regardless of zoom, rotation, flip, or resize.
   *
   * If the SVG was authored at a different natural pixel size (e.g. a static 1280x960 guide
   * rendered over a 640x480 stream), it automatically scales the viewBox proportionally!
   */
  function syncSvgToMapping(svgEl, mapping) {
    if (!svgEl || !mapping) return;
    if (!mapping.valid) return;

    let natW = Number(svgEl.getAttribute('data-natural-width'));
    let natH = Number(svgEl.getAttribute('data-natural-height'));
    if (!(natW > 0 && natH > 0)) {
      const vbAttr = (svgEl.getAttribute('viewBox') || '').trim().split(/[\s,]+/).map(Number);
      if (vbAttr.length === 4 && vbAttr[2] > 0 && vbAttr[3] > 0) {
        natW = vbAttr[2];
        natH = vbAttr[3];
        svgEl.setAttribute('data-natural-width', String(natW));
        svgEl.setAttribute('data-natural-height', String(natH));
      } else {
        natW = mapping.orientedW;
        natH = mapping.orientedH;
      }
    }

    const scaleX = natW / Math.max(1, mapping.orientedW);
    const scaleY = natH / Math.max(1, mapping.orientedH);
    const vb = mapping.viewBox;
    const x = (vb.x * scaleX).toFixed(3);
    const y = (vb.y * scaleY).toFixed(3);
    const w = (vb.width * scaleX).toFixed(3);
    const h = (vb.height * scaleY).toFixed(3);
    svgEl.setAttribute('viewBox', `${x} ${y} ${w} ${h}`);
    svgEl.setAttribute('preserveAspectRatio', 'none');
  }

  class FIAViewport {
    constructor(options) {
      const opts = options || {};
      this.stageEl = opts.stageEl || null;
      this.mediaEls = [];
      if (opts.videoEl) this.mediaEls.push(opts.videoEl);
      if (Array.isArray(opts.mediaEls)) {
        for (const el of opts.mediaEls) {
          if (el && this.mediaEls.indexOf(el) === -1) this.mediaEls.push(el);
        }
      }
      this.overlayContainerEl = opts.overlayContainerEl || null;
      this.cameraSource = opts.cameraSource || null;
      this.onChange = typeof opts.onChange === 'function' ? opts.onChange : null;

      this.state = {
        rawW: Number(opts.rawW) || 1280,
        rawH: Number(opts.rawH) || 960,
        rotation: parseInt(opts.rotation, 10) || 0,
        flipH: Boolean(opts.flipH),
        flipV: Boolean(opts.flipV),
        viewZoom: clamp(Number(opts.viewZoom) || 1.0, 1.0, 8.0),
        cameraZoom: clamp(Number(opts.cameraZoom) || 1.0, 1.0, 16.0),
        fitMode: opts.fitMode === 'cover' ? 'cover' : 'contain',
        panNormX: 0,
        panNormY: 0
      };

      this.lastMapping = null;
      this._resizeObserver = null;
      this._boundResize = () => this.refresh();
      this._boundMeta = () => this._syncMediaDimensionsAndRefresh();

      this._attachObservers();
      this.refresh();
    }

    _attachObservers() {
      if (typeof ResizeObserver !== 'undefined' && this.stageEl) {
        this._resizeObserver = new ResizeObserver(() => this.refresh());
        this._resizeObserver.observe(this.stageEl);
      } else if (typeof window !== 'undefined') {
        window.addEventListener('resize', this._boundResize);
      }
      for (const el of this.mediaEls) {
        if (el && el.tagName === 'VIDEO') {
          el.addEventListener('loadedmetadata', this._boundMeta);
          el.addEventListener('resize', this._boundMeta);
        }
      }
    }

    _detectActiveSourceSize() {
      for (const el of this.mediaEls) {
        if (!el) continue;
        if (el.style && el.style.display === 'none') continue;
        const w = el.videoWidth || el.naturalWidth || el.width || 0;
        const h = el.videoHeight || el.naturalHeight || el.height || 0;
        if (w > 0 && h > 0) return { rawW: w, rawH: h };
      }
      return null;
    }

    _syncMediaDimensionsAndRefresh() {
      const dims = this._detectActiveSourceSize();
      if (dims) {
        this.state.rawW = dims.rawW;
        this.state.rawH = dims.rawH;
      }
      return this.refresh();
    }

    setSourceSize(rawW, rawH) {
      const w = Number(rawW) || 0;
      const h = Number(rawH) || 0;
      if (w > 0 && h > 0 && (w !== this.state.rawW || h !== this.state.rawH)) {
        this.state.rawW = w;
        this.state.rawH = h;
        return this.refresh();
      }
      return this.lastMapping || this.refresh();
    }

    setOrientedSize(orientedW, orientedH) {
      const rot = (((this.state.rotation % 360) + 360) % 360);
      const sideways = (rot === 90 || rot === 270);
      return this.setSourceSize(sideways ? orientedH : orientedW, sideways ? orientedW : orientedH);
    }

    setOrientation(rotation, flipH, flipV) {
      if (rotation !== undefined) this.state.rotation = parseInt(rotation, 10) || 0;
      if (flipH !== undefined) this.state.flipH = Boolean(flipH);
      if (flipV !== undefined) this.state.flipV = Boolean(flipV);
      return this.refresh();
    }

    setViewZoom(factor) {
      this.state.viewZoom = clamp(Number(factor) || 1.0, 1.0, 8.0);
      return this.refresh();
    }

    setPan(panNormX, panNormY) {
      this.state.panNormX = Number(panNormX) || 0;
      this.state.panNormY = Number(panNormY) || 0;
      return this.refresh();
    }

    setFitMode(fitMode) {
      this.state.fitMode = fitMode === 'cover' ? 'cover' : 'contain';
      return this.refresh();
    }

    setCameraSource(cameraSource) {
      this.cameraSource = cameraSource || null;
    }

    async setCameraZoom(factor) {
      const target = clamp(Number(factor) || 1.0, 1.0, 16.0);
      if (this.cameraSource && typeof this.cameraSource.setZoom === 'function') {
        const res = await this.cameraSource.setZoom(target);
        this.state.cameraZoom = (res && Number.isFinite(res.applied)) ? res.applied : 1.0;
        this.refresh();
        return res;
      }
      this.state.cameraZoom = 1.0;
      this.refresh();
      return { ok: false, applied: 1.0, min: 1, max: 1 };
    }

    getMapping() {
      const dims = this._detectActiveSourceSize();
      if (dims) {
        this.state.rawW = dims.rawW;
        this.state.rawH = dims.rawH;
      }
      const rect = this.stageEl ? this.stageEl.getBoundingClientRect() : null;
      const containerW = rect ? rect.width : 0;
      const containerH = rect ? rect.height : 0;
      return computeViewportMapping({
        rawW: this.state.rawW,
        rawH: this.state.rawH,
        rotation: this.state.rotation,
        flipH: this.state.flipH,
        flipV: this.state.flipV,
        containerW,
        containerH,
        viewZoom: this.state.viewZoom,
        cameraZoom: this.state.cameraZoom,
        fitMode: this.state.fitMode,
        panNormX: this.state.panNormX,
        panNormY: this.state.panNormY
      });
    }

    applyToMediaElements(mapping) {
      const m = mapping || this.lastMapping;
      if (!m || !m.valid) return;
      const sx = m.flipH ? -1 : 1;
      const sy = m.flipV ? -1 : 1;
      const tx = `translate(-50%, -50%) translate(${m.panCssX.toFixed(2)}px, ${m.panCssY.toFixed(2)}px) rotate(${m.rotation}deg) scale(${sx}, ${sy})`;

      for (const el of this.mediaEls) {
        if (!el) continue;
        el.style.position = 'absolute';
        el.style.left = '50%';
        el.style.top = '50%';
        el.style.width = `${m.videoCssWidth.toFixed(2)}px`;
        el.style.height = `${m.videoCssHeight.toFixed(2)}px`;
        el.style.maxWidth = 'none';
        el.style.maxHeight = 'none';
        el.style.objectFit = 'fill';
        el.style.transformOrigin = 'center center';
        el.style.transform = tx;
      }
    }

    syncOverlayContainer(mapping) {
      const m = mapping || this.lastMapping;
      if (!m || !m.valid || !this.overlayContainerEl) return;
      const svgs = this.overlayContainerEl.querySelectorAll('svg');
      for (let i = 0; i < svgs.length; i++) {
        syncSvgToMapping(svgs[i], m);
      }
    }

    refresh() {
      const m = this.getMapping();
      this.lastMapping = m;
      if (m.valid) {
        this.applyToMediaElements(m);
        this.syncOverlayContainer(m);
      }
      if (this.onChange) this.onChange(m);
      return m;
    }

    destroy() {
      if (this._resizeObserver) {
        this._resizeObserver.disconnect();
        this._resizeObserver = null;
      }
      if (typeof window !== 'undefined') {
        window.removeEventListener('resize', this._boundResize);
      }
      for (const el of this.mediaEls) {
        if (el && el.tagName === 'VIDEO') {
          el.removeEventListener('loadedmetadata', this._boundMeta);
          el.removeEventListener('resize', this._boundMeta);
        }
      }
    }
  }

  const api = {
    FIAViewport,
    computeViewportMapping,
    syncSvgToMapping
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  } else {
    global.FIAViewport = FIAViewport;
    global.FIAViewportUtils = api;
  }
})(typeof window !== 'undefined' ? window : globalThis);
