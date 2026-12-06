/**
 * FIA Generic Web Worker Host (wasm/js/fia-worker.js)
 *
 * Runs any compiled FastImageAnalysis `.wasm` computer off the main UI thread
 * with zero-copy RGBA input buffer reuse and binary Float32Array vector side-channels.
 */
'use strict';

let mod = null;
let handle = 0;
let rgbaPtr = 0;
let rgbaCapacity = 0;

function ensureRgbaBuffer(numBytes) {
  if (numBytes <= rgbaCapacity && rgbaPtr !== 0) return rgbaPtr;
  if (rgbaPtr !== 0) {
    mod._fia_free(rgbaPtr);
    rgbaPtr = 0;
    rgbaCapacity = 0;
  }
  rgbaPtr = mod._fia_alloc(numBytes);
  rgbaCapacity = numBytes;
  return rgbaPtr;
}

function writeCString(str) {
  const len = mod.lengthBytesUTF8(str) + 1;
  const ptr = mod._fia_alloc(len);
  mod.stringToUTF8(str, ptr, len);
  return ptr;
}

function extractBinaryVectors() {
  const vectors = {};
  const transferables = [];
  const count = mod._fia_result_vector_count(handle);
  for (let i = 0; i < count; i++) {
    const namePtr = mod._fia_result_vector_name(handle, i);
    const name = mod.UTF8ToString(namePtr);
    const len = mod._fia_result_vector_length(handle, i);
    const ptr = mod._fia_result_vector_ptr(handle, i);
    if (len > 0 && ptr !== 0) {
      // Copy out of WASM linear memory into a dedicated transferable Float32Array
      const view = new Float32Array(mod.HEAPF32.buffer, ptr, len);
      const copy = new Float32Array(len);
      copy.set(view);
      vectors[name] = copy;
      transferables.push(copy.buffer);
    }
  }
  return { vectors, transferables };
}

self.onmessage = async function(ev) {
  const msg = ev.data || {};
  try {
    if (msg.type === 'init') {
      const wasmJsUrl = new URL(msg.wasmJsUrl, self.location.href).href;
      const factoryName = msg.factoryName || 'createFiaLfaModule';
      const createFnName = msg.createFnName || '_fia_lfa_create';

      importScripts(wasmJsUrl);
      const factory = self[factoryName];
      if (typeof factory !== 'function') {
        throw new Error(`WASM module factory '${factoryName}' not found after loading ${wasmJsUrl}`);
      }
      // Inside a Web Worker, Emscripten defaults scriptDirectory to self.location.href
      // (fia-worker.js), so locateFile must resolve .wasm artifacts relative to wasmJsUrl
      // and preserve any cache-busting query string (?v=...) on the .wasm fetch!
      const wasmSearch = new URL(wasmJsUrl).search || '';
      mod = await factory({
        locateFile: (filePath) => {
          const u = new URL(filePath, wasmJsUrl);
          if (wasmSearch && !u.search) u.search = wasmSearch;
          return u.href;
        }
      });
      if (typeof mod[createFnName] !== 'function') {
        throw new Error(`Computer creator '${createFnName}' not exported by WASM module`);
      }
      handle = mod[createFnName]();

      if (msg.config) {
        const cfgStr = typeof msg.config === 'string' ? msg.config : JSON.stringify(msg.config);
        const cfgPtr = writeCString(cfgStr);
        const ok = mod._fia_configure(handle, cfgPtr);
        mod._fia_free(cfgPtr);
        if (!ok) {
          const err = mod.UTF8ToString(mod._fia_last_error(handle));
          throw new Error(`Configuration error: ${err}`);
        }
      }

      self.postMessage({ type: 'ready', requestId: msg.requestId });
      return;
    }

    if (!mod || !handle) {
      throw new Error('FIA Worker not initialized.');
    }

    if (msg.type === 'configure') {
      const cfgStr = typeof msg.config === 'string' ? msg.config : JSON.stringify(msg.config || {});
      const cfgPtr = writeCString(cfgStr);
      const ok = mod._fia_configure(handle, cfgPtr);
      mod._fia_free(cfgPtr);
      const err = ok ? null : mod.UTF8ToString(mod._fia_last_error(handle));
      self.postMessage({ type: 'configured', ok: Boolean(ok), error: err, requestId: msg.requestId });
      return;
    }

    if (msg.type === 'reset') {
      mod._fia_reset(handle);
      self.postMessage({ type: 'reset_done', requestId: msg.requestId });
      return;
    }

    if (msg.type === 'frame') {
      const rgba = new Uint8Array(msg.rgbaBuffer);
      const ptr = ensureRgbaBuffer(rgba.byteLength);
      mod.HEAPU8.set(rgba, ptr);

      // vectorMode: 0 = binary side-channel (fastest!), 1 = downsampled JSON, 2 = full JSON
      const vMode = msg.jsonVectorMode || 0;
      const maxPts = msg.maxVectorPoints || 256;
      const jsonPtr = mod._fia_compute_rgba(
        handle, ptr, msg.width, msg.height,
        msg.frameIndex >>> 0, msg.timestampMs || 0,
        vMode, maxPts
      );
      const packet = JSON.parse(mod.UTF8ToString(jsonPtr));

      const transferables = [];
      let vectors = null;
      if (msg.extractBinaryVectors !== false) {
        const ext = extractBinaryVectors();
        vectors = ext.vectors;
        for (const buf of ext.transferables) transferables.push(buf);
      }

      const burstCount = mod._fia_burst_frame_count ? mod._fia_burst_frame_count(handle) : 0;
      self.postMessage(
        { type: 'result', packet, vectors, burstCount, requestId: msg.requestId },
        transferables
      );
      return;
    }

    if (msg.type === 'burstCapture') {
      const vMode = msg.jsonVectorMode !== undefined ? msg.jsonVectorMode : 2;
      const maxPts = msg.maxVectorPoints || 0;
      const jsonPtr = mod._fia_compute_burst_average(handle, msg.maxFrames || 0, vMode, maxPts);
      const packet = JSON.parse(mod.UTF8ToString(jsonPtr));
      const ext = extractBinaryVectors();
      self.postMessage(
        { type: 'burst_result', packet, vectors: ext.vectors, requestId: msg.requestId },
        ext.transferables
      );
      return;
    }

    if (msg.type === 'destroy') {
      if (rgbaPtr !== 0) mod._fia_free(rgbaPtr);
      if (handle !== 0) mod._fia_destroy(handle);
      rgbaPtr = 0;
      rgbaCapacity = 0;
      handle = 0;
      self.postMessage({ type: 'destroyed', requestId: msg.requestId });
    }
  } catch (err) {
    self.postMessage({
      type: 'error',
      error: err && err.message ? err.message : String(err),
      requestId: msg.requestId
    });
  }
};
