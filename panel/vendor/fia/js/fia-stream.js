/**
 * FIAStream: Video-to-ResultPacket Real-Time Pipeline Engine (wasm/js/fia-stream.js)
 *
 * Connects any HTMLVideoElement / Image / Canvas source to a Web Worker-hosted WASM computer:
 *   - Single-in-flight drop-if-busy backpressure (never queues lag)
 *   - Orientation baking (0/90/180/270 deg + flipH/flipV) matching USBCamera
 *   - Instant 0ms local overlay rendering
 *   - Atomic paired capture (exact frame + full-res ResultPacket, or pose-registered burst average!)
 */
(function(global) {
  'use strict';

  class FIAStream {
    constructor(options) {
      this.options = Object.assign({
        workerUrl: './fia-worker.js',
        wasmJsUrl: '../dist/lfa_computer.js',
        factoryName: 'createFiaLfaModule',
        createFnName: '_fia_lfa_create',
        config: {},
        fps: 15,
        rotation: 0,
        flipH: false,
        flipV: false,
        digitalZoom: 1.0,
        overlayContainerEl: null,
        viewport: null,
        onResult: null,
        onError: null
      }, options || {});
      this.viewport = this.options.viewport || null;

      this.worker = null;
      this.ready = false;
      this.running = false;
      this.inFlight = false;
      this.frameIndex = 0;
      this.lastTickMs = 0;
      this.rafId = null;
      this.videoEl = null;

      this.sampleCanvas = document.createElement('canvas');
      this.sampleCtx = this.sampleCanvas.getContext('2d', { colorSpace: 'srgb', willReadFrequently: true });

      this.lastPacket = null;
      this.lastVectors = null;
      this.lastBurstCount = 0;
      this._resetEpoch = 0;
      this._inFlightEpoch = 0;
      this.pendingRequests = new Map();
      this.nextReqId = 1;
    }

    init() {
      return new Promise((resolve, reject) => {
        this.worker = new Worker(this.options.workerUrl);
        const reqId = this.nextReqId++;
        this.pendingRequests.set(reqId, { resolve, reject });

        this.worker.onmessage = (ev) => this._handleWorkerMessage(ev.data);
        this.worker.onerror = (err) => {
          if (this.options.onError) this.options.onError(err);
        };

        this.worker.postMessage({
          type: 'init',
          requestId: reqId,
          wasmJsUrl: new URL(this.options.wasmJsUrl, window.location.href).href,
          factoryName: this.options.factoryName,
          createFnName: this.options.createFnName,
          config: this.options.config
        });
      });
    }

    _handleWorkerMessage(msg) {
      if (!msg) return;

      if (msg.requestId && this.pendingRequests.has(msg.requestId)) {
        const { resolve, reject } = this.pendingRequests.get(msg.requestId);
        this.pendingRequests.delete(msg.requestId);
        if (msg.type === 'error') {
          reject(new Error(msg.error));
        } else {
          if (msg.type === 'ready') this.ready = true;
          resolve(msg);
        }
        return;
      }

      if (msg.type === 'result') {
        this.inFlight = false;
        if (this._inFlightEpoch !== this._resetEpoch) return;
        this.lastPacket = msg.packet;
        this.lastVectors = msg.vectors;
        this.lastBurstCount = msg.burstCount || 0;

        if (this.viewport && typeof this.viewport.setOrientedSize === 'function' && msg.packet && msg.packet.meta) {
          this.viewport.setOrientedSize(msg.packet.meta.width, msg.packet.meta.height);
        }
        if (this.options.overlayContainerEl && global.FIAOverlay) {
          global.FIAOverlay.renderOverlaysToContainer(
            this.options.overlayContainerEl,
            msg.packet.overlays,
            msg.packet.meta.width,
            msg.packet.meta.height,
            this.viewport ? { viewport: this.viewport } : undefined
          );
        }
        if (this.options.onResult) {
          this.options.onResult(msg.packet, msg.vectors, { burstCount: this.lastBurstCount });
        }
      } else if (msg.type === 'error') {
        this.inFlight = false;
        if (this.options.onError) this.options.onError(new Error(msg.error));
      }
    }

    updateConfig(config) {
      if (!this.worker || !this.ready) return Promise.resolve({ ok: false });
      this.options.config = Object.assign({}, this.options.config, config || {});
      return new Promise((resolve, reject) => {
        const reqId = this.nextReqId++;
        this.pendingRequests.set(reqId, { resolve, reject });
        this.worker.postMessage({ type: 'configure', requestId: reqId, config: this.options.config });
      });
    }

    setViewport(viewport) {
      this.viewport = viewport || null;
      if (this.viewport && typeof this.viewport.setOrientation === 'function') {
        this.viewport.setOrientation(this.options.rotation, this.options.flipH, this.options.flipV);
      }
    }

    setOrientation(rotation, flipH, flipV) {
      this.options.rotation = parseInt(rotation, 10) || 0;
      this.options.flipH = Boolean(flipH);
      this.options.flipV = Boolean(flipV);
      if (this.viewport && typeof this.viewport.setOrientation === 'function') {
        this.viewport.setOrientation(this.options.rotation, this.options.flipH, this.options.flipV);
      }
    }

    setDigitalZoom(factor) {
      const z = Number(factor);
      this.options.digitalZoom = (Number.isFinite(z) && z > 1.0) ? Math.min(4.0, z) : 1.0;
    }

    reset() {
      this._resetEpoch++;
      this.inFlight = false;
      this.lastPacket = null;
      this.lastVectors = null;
      this.lastBurstCount = 0;
      this.lastTickMs = 0;
      if (this.options.overlayContainerEl) {
        this.options.overlayContainerEl.innerHTML = '';
      }
      if (!this.worker || !this.ready) return Promise.resolve();
      return new Promise((resolve, reject) => {
        const reqId = this.nextReqId++;
        this.pendingRequests.set(reqId, { resolve, reject });
        this.worker.postMessage({ type: 'reset', requestId: reqId });
      });
    }

    _drawOrientedToCanvas(sourceEl, srcW, srcH) {
      const rot = ((this.options.rotation % 360) + 360) % 360;
      const sideways = (rot === 90 || rot === 270);
      const dz = Math.max(1.0, Number(this.options.digitalZoom) || 1.0);
      const cropW = dz > 1.01 ? Math.max(64, Math.round(srcW / dz)) : srcW;
      const cropH = dz > 1.01 ? Math.max(64, Math.round(srcH / dz)) : srcH;
      const sx = Math.round((srcW - cropW) * 0.5);
      const sy = Math.round((srcH - cropH) * 0.5);

      const cw = sideways ? cropH : cropW;
      const ch = sideways ? cropW : cropH;

      if (this.sampleCanvas.width !== cw || this.sampleCanvas.height !== ch) {
        this.sampleCanvas.width = cw;
        this.sampleCanvas.height = ch;
      }

      const ctx = this.sampleCtx;
      ctx.save();
      ctx.translate(cw / 2, ch / 2);
      ctx.rotate((rot * Math.PI) / 180);
      ctx.scale(this.options.flipH ? -1 : 1, this.options.flipV ? -1 : 1);
      ctx.drawImage(sourceEl, sx, sy, cropW, cropH, -cropW / 2, -cropH / 2, cropW, cropH);
      ctx.restore();

      return { width: cw, height: ch };
    }

    analyzeElementOnce(sourceEl) {
      if (!this.worker || !this.ready) return Promise.reject(new Error('FIAStream not initialized'));
      const srcW = sourceEl.videoWidth || sourceEl.naturalWidth || sourceEl.width;
      const srcH = sourceEl.videoHeight || sourceEl.naturalHeight || sourceEl.height;
      if (!srcW || !srcH) return Promise.reject(new Error('Source element has zero dimensions'));

      const { width, height } = this._drawOrientedToCanvas(sourceEl, srcW, srcH);
      const imgData = this.sampleCtx.getImageData(0, 0, width, height);
      const rgbaBuf = imgData.data.buffer;

      return new Promise((resolve, reject) => {
        const reqId = this.nextReqId++;
        this.pendingRequests.set(reqId, {
          resolve: (msg) => {
            this.lastPacket = msg.packet;
            this.lastVectors = msg.vectors;
            this.lastBurstCount = msg.burstCount || 0;
            if (this.viewport && typeof this.viewport.setOrientedSize === 'function') {
              this.viewport.setOrientedSize(width, height);
            }
            if (this.options.overlayContainerEl && global.FIAOverlay) {
              global.FIAOverlay.renderOverlaysToContainer(
                this.options.overlayContainerEl,
                msg.packet.overlays,
                width,
                height,
                this.viewport ? { viewport: this.viewport } : undefined
              );
            }
            resolve(msg);
          },
          reject
        });
        this.worker.postMessage({
          type: 'frame',
          requestId: reqId,
          rgbaBuffer: rgbaBuf,
          width,
          height,
          frameIndex: ++this.frameIndex,
          timestampMs: performance.now(),
          jsonVectorMode: 0,
          extractBinaryVectors: true
        }, [rgbaBuf]);
      });
    }

    startVideo(videoEl) {
      this.videoEl = videoEl;
      if (this.running) return;
      this.running = true;
      this.lastTickMs = 0;

      const step = (now) => {
        if (!this.running) return;
        const intervalMs = 1000 / Math.max(1, this.options.fps || 15);
        if (this.ready && !this.inFlight && (now - this.lastTickMs) >= intervalMs &&
            this.videoEl && this.videoEl.readyState >= 2 && this.videoEl.videoWidth > 0) {
          this.lastTickMs = now;
          this.inFlight = true;
          this._inFlightEpoch = this._resetEpoch;
          const { width, height } = this._drawOrientedToCanvas(
            this.videoEl, this.videoEl.videoWidth, this.videoEl.videoHeight
          );
          const imgData = this.sampleCtx.getImageData(0, 0, width, height);
          const rgbaBuf = imgData.data.buffer;

          this.worker.postMessage({
            type: 'frame',
            rgbaBuffer: rgbaBuf,
            width,
            height,
            frameIndex: ++this.frameIndex,
            timestampMs: now,
            jsonVectorMode: 0,
            extractBinaryVectors: true
          }, [rgbaBuf]);
        }
        this.rafId = requestAnimationFrame(step);
      };

      this.rafId = requestAnimationFrame(step);
    }

    stopVideo() {
      this.running = false;
      this._resetEpoch++;
      this.inFlight = false;
      this.lastPacket = null;
      this.lastVectors = null;
      this.lastBurstCount = 0;
      if (this.rafId !== null) {
        cancelAnimationFrame(this.rafId);
        this.rafId = null;
      }
      if (this.options.overlayContainerEl) {
        this.options.overlayContainerEl.innerHTML = '';
      }
    }

    /**
     * Atomic Paired Capture: returns the current oriented image paired with either the
     * latest full-res analysis result or the pose-registered multi-frame burst average!
     */
    async capturePaired(opts) {
      const options = Object.assign({
        format: 'png',
        quality: 0.95,
        useBurstAverage: true,
        maxBurstFrames: 16
      }, opts || {});

      const mime = options.format === 'jpeg' ? 'image/jpeg' : 'image/png';
      const dataUrl = this.sampleCanvas.width > 0 ? this.sampleCanvas.toDataURL(mime, options.quality) : null;

      let result = this.lastPacket;
      let vectors = this.lastVectors;

      if (options.useBurstAverage && this.lastBurstCount >= 2 && this.worker && this.ready) {
        const burstMsg = await new Promise((resolve, reject) => {
          const reqId = this.nextReqId++;
          this.pendingRequests.set(reqId, { resolve, reject });
          this.worker.postMessage({
            type: 'burstCapture',
            requestId: reqId,
            maxFrames: options.maxBurstFrames,
            jsonVectorMode: 2
          });
        });
        result = burstMsg.packet;
        vectors = burstMsg.vectors;
      }

      return {
        dataUrl,
        width: this.sampleCanvas.width,
        height: this.sampleCanvas.height,
        result,
        vectors,
        timestamp: Date.now()
      };
    }

    destroy() {
      this.stopVideo();
      if (this.worker) {
        this.worker.postMessage({ type: 'destroy' });
        this.worker.terminate();
        this.worker = null;
      }
      this.ready = false;
    }
  }

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = { FIAStream };
  } else {
    global.FIAStream = FIAStream;
  }
})(typeof window !== 'undefined' ? window : globalThis);
