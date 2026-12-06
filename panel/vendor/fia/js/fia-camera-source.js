/**
 * FIACameraSource: Standalone WebRTC Camera Manager (wasm/js/fia-camera-source.js)
 *
 * Works with USB microscopes (Dino-Lite Edge 3.0 with 400ms Cypress FX3 cooldown),
 * desktop webcams, and mobile rear cameras (`facingMode: "environment"`), with zero Shiny dependency.
 */
(function(global) {
  'use strict';

  class FIACameraSource {
    constructor(videoEl, options) {
      this.videoEl = videoEl;
      this.options = Object.assign({
        filter: '',
        preferredWidth: 1280,
        preferredHeight: 960,
        facingMode: 'environment',
        cooldownMs: 400
      }, options || {});
      this.stream = null;
      this.devices = [];
      this.activeDeviceId = null;
      this.torchOn = false;
      this.zoom = 1.0;
    }

    async listDevices(probeIfMasked) {
      if (!navigator.mediaDevices || !navigator.mediaDevices.enumerateDevices) {
        throw new Error('MediaDevices API unavailable (requires HTTPS or localhost).');
      }
      let all = await navigator.mediaDevices.enumerateDevices();
      let cams = all.filter(d => d.kind === 'videoinput');
      const hasLabels = cams.some(d => d.label && d.label.length > 0);

      if ((!hasLabels || cams.length === 0) && probeIfMasked !== false) {
        const probe = await navigator.mediaDevices.getUserMedia({ video: true, audio: false });
        all = await navigator.mediaDevices.enumerateDevices();
        cams = all.filter(d => d.kind === 'videoinput');
        probe.getTracks().forEach(t => t.stop());
        await new Promise(r => setTimeout(r, this.options.cooldownMs));
      }
      this.devices = cams;
      return cams;
    }

    async start(deviceId) {
      this.stop();
      await new Promise(r => setTimeout(r, this.options.cooldownMs));

      const videoConstraints = {
        width: { ideal: this.options.preferredWidth },
        height: { ideal: this.options.preferredHeight }
      };
      if (deviceId) {
        videoConstraints.deviceId = { exact: deviceId };
      } else if (this.options.filter) {
        const cams = await this.listDevices(true);
        const re = new RegExp(this.options.filter, 'i');
        const match = cams.find(d => re.test(d.label || ''));
        if (match) videoConstraints.deviceId = { exact: match.deviceId };
      } else if (this.options.facingMode) {
        videoConstraints.facingMode = { ideal: this.options.facingMode };
      }

      try {
        this.stream = await navigator.mediaDevices.getUserMedia({ video: videoConstraints, audio: false });
      } catch (e) {
        // Fallback to generic video constraints
        this.stream = await navigator.mediaDevices.getUserMedia({ video: true, audio: false });
      }

      const track = this.stream.getVideoTracks()[0];
      this.activeDeviceId = track && track.getSettings ? track.getSettings().deviceId : (deviceId || null);

      if (this.videoEl) {
        this.videoEl.muted = true;
        this.videoEl.playsInline = true;
        this.videoEl.srcObject = this.stream;
        await this.videoEl.play();
      }
      return {
        label: track ? track.label : 'Camera',
        width: this.videoEl ? this.videoEl.videoWidth : 0,
        height: this.videoEl ? this.videoEl.videoHeight : 0,
        torchSupported: this.getTorchSupported(),
        zoomCapabilities: this.getZoomCapabilities()
      };
    }

    getZoomCapabilities() {
      try {
        const track = this.stream && this.stream.getVideoTracks()[0];
        if (!track || typeof track.getCapabilities !== 'function') {
          return { supported: false, min: 1, max: 1, step: 0.1, current: 1 };
        }
        const caps = track.getCapabilities();
        if (!caps || !caps.zoom || typeof caps.zoom.max !== 'number' || caps.zoom.max <= caps.zoom.min) {
          return { supported: false, min: 1, max: 1, step: 0.1, current: 1 };
        }
        const settings = typeof track.getSettings === 'function' ? track.getSettings() : {};
        return {
          supported: true,
          min: caps.zoom.min,
          max: caps.zoom.max,
          step: caps.zoom.step || 0.1,
          current: Number.isFinite(settings.zoom) ? settings.zoom : caps.zoom.min
        };
      } catch (_) {
        return { supported: false, min: 1, max: 1, step: 0.1, current: 1 };
      }
    }

    async setZoom(factor) {
      const caps = this.getZoomCapabilities();
      if (!caps.supported) {
        this.zoom = 1.0;
        return { ok: false, applied: 1.0, min: 1, max: 1 };
      }
      const target = Math.max(caps.min, Math.min(caps.max, Number(factor) || caps.min));
      try {
        const track = this.stream && this.stream.getVideoTracks()[0];
        if (!track || typeof track.applyConstraints !== 'function') {
          return { ok: false, applied: 1.0, min: caps.min, max: caps.max };
        }
        await track.applyConstraints({ advanced: [{ zoom: target }] });
        const settings = typeof track.getSettings === 'function' ? track.getSettings() : {};
        this.zoom = Number.isFinite(settings.zoom) ? settings.zoom : target;
        return { ok: true, applied: this.zoom, min: caps.min, max: caps.max };
      } catch (_) {
        this.zoom = 1.0;
        return { ok: false, applied: 1.0, min: caps.min, max: caps.max };
      }
    }

    getTorchSupported() {
      try {
        const track = this.stream && this.stream.getVideoTracks()[0];
        if (!track || typeof track.getCapabilities !== 'function') return false;
        const caps = track.getCapabilities();
        return Boolean(caps && caps.torch);
      } catch (_) {
        return false;
      }
    }

    async setTorch(on) {
      const want = Boolean(on);
      try {
        const track = this.stream && this.stream.getVideoTracks()[0];
        if (!track || typeof track.applyConstraints !== 'function') return false;
        await track.applyConstraints({ advanced: [{ torch: want }] });
        this.torchOn = want;
        return true;
      } catch (_) {
        return false;
      }
    }

    stop() {
      this.torchOn = false;
      this.zoom = 1.0;
      if (this.stream) {
        this.stream.getTracks().forEach(t => t.stop());
        this.stream = null;
      }
      if (this.videoEl) {
        this.videoEl.srcObject = null;
      }
    }
  }

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = { FIACameraSource };
  } else {
    global.FIACameraSource = FIACameraSource;
  }
})(typeof window !== 'undefined' ? window : globalThis);
