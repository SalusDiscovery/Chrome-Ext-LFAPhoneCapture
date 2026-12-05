/**
 * p2p-link.js — Direct Local-WiFi WebRTC Peer-to-Peer DataChannel +
 * End-to-End AES-GCM Encrypted Relay Fallback for Chrome-Ext-LFAPhoneCapture.
 *
 * How it works:
 *   1. PC Side Panel generates a 128-bit random room ID + 128-bit AES-GCM key
 *      (key travels ONLY inside the QR URL's `#k=` fragment, never sent to HTTP servers).
 *   2. Phone scans QR code -> both peers open a short-lived WebSocket signaling channel
 *      (default: https://ntfy.sh, or any user-configured ntfy server) to exchange bundled
 *      WebRTC SDP Offer/Answer with local LAN ICE candidates.
 *   3. Once WebRTC RTCDataChannel opens, 100% of live LFA telemetry & capture packets
 *      flow directly Phone <-> PC over same-WiFi LAN (<15 ms, DTLS encrypted).
 *   4. If strict university/hospital Wi-Fi AP isolation blocks direct LAN P2P after 4.5 s,
 *      transport automatically falls back to E2E AES-GCM encrypted chunked relay over the
 *      signaling WebSocket so bench work never stalls!
 */
(function(global) {
  'use strict';

  const DEFAULT_SIGNAL_SERVER = 'https://ntfy.sh';
  const STUN_SERVERS = [
    { urls: 'stun:stun.l.google.com:19302' },
    { urls: 'stun:stun1.l.google.com:19302' }
  ];

  // --- Crypto & Random Utilities (Web Crypto API) ---
  function randomBytes(n) {
    const out = new Uint8Array(n);
    if (global.crypto && global.crypto.getRandomValues) {
      global.crypto.getRandomValues(out);
    } else {
      for (let i = 0; i < n; i++) out[i] = Math.floor(Math.random() * 256);
    }
    return out;
  }

  function bytesToBase64Url(bytes) {
    let bin = '';
    for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
    const b64 = (typeof btoa === 'function')
      ? btoa(bin)
      : Buffer.from(bytes).toString('base64');
    return b64.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
  }

  function base64UrlToBytes(str) {
    const pad = '='.repeat((4 - (str.length % 4)) % 4);
    const b64 = str.replace(/-/g, '+').replace(/_/g, '/') + pad;
    if (typeof atob === 'function') {
      const bin = atob(b64);
      const out = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
      return out;
    }
    return new Uint8Array(Buffer.from(b64, 'base64'));
  }

  function generateRoomCredentials() {
    const roomBytes = randomBytes(12);
    const keyBytes = randomBytes(16); // 128-bit AES-GCM key
    const roomId = 'fia-' + Array.from(roomBytes).map(b => b.toString(16).padStart(2, '0')).join('');
    const keyB64 = bytesToBase64Url(keyBytes);
    return { roomId, keyB64 };
  }

  function buildPairingUrl(phoneBaseUrl, { roomId, keyB64, signalServer }) {
    const base = String(phoneBaseUrl || '').trim();
    const sep = base.includes('?') ? '&' : '?';
    let url = `${base}${sep}r=${encodeURIComponent(roomId)}`;
    if (signalServer && signalServer !== DEFAULT_SIGNAL_SERVER) {
      url += `&s=${encodeURIComponent(signalServer)}`;
    }
    url += `#k=${encodeURIComponent(keyB64)}`;
    return url;
  }

  function parsePairingUrl(href) {
    const u = new URL(href);
    const roomId = u.searchParams.get('r') || u.searchParams.get('room') || '';
    const signalServer = u.searchParams.get('s') || u.searchParams.get('sig') || DEFAULT_SIGNAL_SERVER;
    const hashParams = new URLSearchParams((u.hash || '').replace(/^#/, ''));
    const keyB64 = hashParams.get('k') || hashParams.get('key') || '';
    return { roomId, signalServer, keyB64 };
  }

  async function importAesKey(keyB64) {
    const subtle = global.crypto && global.crypto.subtle;
    if (!subtle || !keyB64) return null;
    const raw = base64UrlToBytes(keyB64);
    return subtle.importKey('raw', raw, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
  }

  async function encryptJson(obj, cryptoKey) {
    const plain = JSON.stringify(obj);
    if (!cryptoKey || !global.crypto || !global.crypto.subtle) {
      return plain;
    }
    const iv = randomBytes(12);
    const data = new TextEncoder().encode(plain);
    const cipherBuf = await global.crypto.subtle.encrypt({ name: 'AES-GCM', iv }, cryptoKey, data);
    return JSON.stringify({
      e: 1,
      iv: bytesToBase64Url(iv),
      d: bytesToBase64Url(new Uint8Array(cipherBuf))
    });
  }

  async function decryptJson(str, cryptoKey) {
    const parsed = JSON.parse(str);
    if (!parsed || parsed.e !== 1) return parsed;
    if (!cryptoKey || !global.crypto || !global.crypto.subtle) {
      throw new Error('Missing E2E decryption key');
    }
    const iv = base64UrlToBytes(parsed.iv);
    const ct = base64UrlToBytes(parsed.d);
    const plainBuf = await global.crypto.subtle.decrypt({ name: 'AES-GCM', iv }, cryptoKey, ct);
    return JSON.parse(new TextDecoder().decode(plainBuf));
  }

  // --- Chunking helper (transparent across WebRTC DataChannel & ntfy relay) ---
  function splitChunks(str, maxChunkChars, msgId) {
    if (str.length <= maxChunkChars) {
      return [{ _c: 1, id: msgId, i: 0, n: 1, p: str }];
    }
    const total = Math.ceil(str.length / maxChunkChars);
    const frames = [];
    for (let i = 0; i < total; i++) {
      frames.push({
        _c: 1,
        id: msgId,
        i,
        n: total,
        p: str.slice(i * maxChunkChars, (i + 1) * maxChunkChars)
      });
    }
    return frames;
  }

  class ChunkReassembler {
    constructor() {
      this.pending = new Map();
    }
    push(frame) {
      if (!frame || frame._c !== 1) return null;
      if (frame.n === 1) return frame.p;
      let entry = this.pending.get(frame.id);
      if (!entry) {
        entry = { parts: new Array(frame.n), count: 0, ts: Date.now() };
        this.pending.set(frame.id, entry);
      }
      if (entry.parts[frame.i] === undefined) {
        entry.parts[frame.i] = frame.p;
        entry.count++;
      }
      // Prune stale incomplete messages (>30 s)
      if (this.pending.size > 12) {
        const now = Date.now();
        for (const [k, v] of this.pending.entries()) {
          if (now - v.ts > 30000) this.pending.delete(k);
        }
      }
      if (entry.count === frame.n) {
        this.pending.delete(frame.id);
        return entry.parts.join('');
      }
      return null;
    }
  }

  function waitIceGatheringComplete(pc, timeoutMs) {
    return new Promise((resolve) => {
      if (pc.iceGatheringState === 'complete') {
        resolve();
        return;
      }
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        pc.removeEventListener('icegatheringstatechange', onState);
        clearTimeout(timer);
        resolve();
      };
      const onState = () => {
        if (pc.iceGatheringState === 'complete') finish();
      };
      pc.addEventListener('icegatheringstatechange', onState);
      const timer = setTimeout(finish, timeoutMs || 1400);
    });
  }

  /**
   * FIAP2PLink — Bidirectional P2P DataChannel with automatic encrypted relay fallback.
   */
  class FIAP2PLink {
    constructor(opts) {
      this.role = opts.role; // 'pc' | 'phone'
      this.roomId = opts.roomId;
      this.keyB64 = opts.keyB64 || '';
      this.signalServer = (opts.signalServer || DEFAULT_SIGNAL_SERVER).replace(/\/+$/, '');
      this.onMessage = opts.onMessage || (() => {});
      this.onStateChange = opts.onStateChange || (() => {});

      this.peerId = `${this.role}-${Math.random().toString(36).slice(2, 8)}`;
      this.cryptoKey = null;
      this.ws = null;
      this.pc = null;
      this.dc = null;
      this.mode = 'disconnected'; // 'waiting' | 'connecting' | 'p2p' | 'relay' | 'disconnected'
      this.closed = false;
      this.fallbackTimer = null;
      this.msgSeq = 0;
      this.reassembler = new ChunkReassembler();
      this.seenPeer = false;
    }

    _setMode(mode, detail) {
      this.mode = mode;
      this.onStateChange(mode, detail || '');
    }

    async start() {
      this.closed = false;
      this.cryptoKey = await importAesKey(this.keyB64);
      this._setMode('waiting', 'Listening for peer...');
      this._connectSignalingWs();
    }

    _wsUrl() {
      const wsBase = this.signalServer.replace(/^http:/i, 'ws:').replace(/^https:/i, 'wss:');
      return `${wsBase}/${encodeURIComponent(this.roomId)}/ws`;
    }

    _postUrl() {
      return `${this.signalServer}/${encodeURIComponent(this.roomId)}`;
    }

    async _postSignal(payload) {
      const envelope = Object.assign({ from: this.peerId, role: this.role }, payload);
      const body = await encryptJson(envelope, this.cryptoKey);
      const res = await fetch(this._postUrl(), {
        method: 'POST',
        headers: { 'Content-Type': 'text/plain; charset=utf-8' },
        body
      });
      if (!res.ok) {
        throw new Error(`Signaling POST failed (${res.status})`);
      }
    }

    _connectSignalingWs() {
      if (this.closed) return;
      const ws = new WebSocket(this._wsUrl());
      this.ws = ws;

      ws.onopen = () => {
        if (this.role === 'phone') {
          this._setMode('connecting', 'Pairing with PC...');
          this._postSignal({ sig: 'hello' }).catch((e) => {
            this._setMode('disconnected', e.message);
          });
          this._armRelayFallback();
        } else {
          this._setMode('waiting', 'Scan QR code with phone');
        }
      };

      ws.onmessage = async (ev) => {
        try {
          const outer = JSON.parse(ev.data);
          if (!outer || outer.event !== 'message' || !outer.message) return;
          const msg = await decryptJson(outer.message, this.cryptoKey);
          if (!msg || msg.from === this.peerId) return;
          await this._handleSignal(msg);
        } catch (_) {
          // Ignore non-matching or undecryptable noise on topic
        }
      };

      ws.onerror = () => {
        if (this.mode !== 'p2p') {
          this._setMode('disconnected', 'Signaling connection error');
        }
      };

      ws.onclose = () => {
        if (!this.closed && this.mode !== 'p2p') {
          setTimeout(() => this._connectSignalingWs(), 2000);
        }
      };
    }

    _armRelayFallback() {
      clearTimeout(this.fallbackTimer);
      this.fallbackTimer = setTimeout(() => {
        if (this.closed || this.mode === 'p2p') return;
        if (this.seenPeer) {
          this._setMode('relay', 'Connected via E2E Encrypted Relay (Wi-Fi AP isolation fallback)');
          this._postSignal({ sig: 'relay_ready' }).catch(() => {});
        }
      }, 4500);
    }

    async _handleSignal(msg) {
      this.seenPeer = true;

      if (msg.sig === 'hello' && this.role === 'pc') {
        this._setMode('connecting', 'Phone found — opening P2P Wi-Fi link...');
        this._armRelayFallback();
        await this._createOffer();
        return;
      }

      if (msg.sig === 'offer' && this.role === 'phone') {
        this._setMode('connecting', 'PC found — opening P2P Wi-Fi link...');
        this._armRelayFallback();
        await this._acceptOffer(msg.sdp);
        return;
      }

      if (msg.sig === 'answer' && this.role === 'pc' && this.pc) {
        try {
          await this.pc.setRemoteDescription(new RTCSessionDescription(msg.sdp));
        } catch (_) {}
        return;
      }

      if (msg.sig === 'relay_ready' && this.mode !== 'p2p') {
        clearTimeout(this.fallbackTimer);
        this._setMode('relay', 'Connected via E2E Encrypted Relay');
        return;
      }

      if (msg.sig === 'relay_chunk') {
        if (this.mode !== 'p2p' && this.mode !== 'relay') {
          this._setMode('relay', 'Connected via E2E Encrypted Relay');
        }
        const fullStr = this.reassembler.push(msg.chunk);
        if (fullStr !== null) {
          try {
            this.onMessage(JSON.parse(fullStr));
          } catch (_) {}
        }
      }
    }

    _teardownPc() {
      if (this.dc) {
        try { this.dc.close(); } catch (_) {}
        this.dc = null;
      }
      if (this.pc) {
        try { this.pc.close(); } catch (_) {}
        this.pc = null;
      }
    }

    _wireDataChannel(dc) {
      this.dc = dc;
      dc.onopen = () => {
        clearTimeout(this.fallbackTimer);
        this._setMode('p2p', 'Direct P2P Wi-Fi Connected');
      };
      dc.onclose = () => {
        if (!this.closed) {
          this._setMode('waiting', 'Phone disconnected — ready to reconnect');
        }
      };
      dc.onmessage = (ev) => {
        try {
          const parsed = JSON.parse(ev.data);
          if (parsed && parsed._c === 1) {
            const fullStr = this.reassembler.push(parsed);
            if (fullStr !== null) this.onMessage(JSON.parse(fullStr));
          } else {
            this.onMessage(parsed);
          }
        } catch (_) {}
      };
    }

    async _createOffer() {
      this._teardownPc();
      if (typeof RTCPeerConnection === 'undefined') {
        this._setMode('relay', 'WebRTC unavailable — using E2E Relay');
        return;
      }
      const pc = new RTCPeerConnection({ iceServers: STUN_SERVERS });
      this.pc = pc;
      const dc = pc.createDataChannel('fia-lfa', { ordered: true });
      this._wireDataChannel(dc);

      const offer = await pc.createOffer();
      await pc.setLocalDescription(offer);
      await waitIceGatheringComplete(pc, 1500);
      await this._postSignal({ sig: 'offer', sdp: pc.localDescription });
    }

    async _acceptOffer(remoteSdp) {
      this._teardownPc();
      if (typeof RTCPeerConnection === 'undefined') {
        this._setMode('relay', 'WebRTC unavailable — using E2E Relay');
        return;
      }
      const pc = new RTCPeerConnection({ iceServers: STUN_SERVERS });
      this.pc = pc;
      pc.ondatachannel = (ev) => this._wireDataChannel(ev.channel);

      await pc.setRemoteDescription(new RTCSessionDescription(remoteSdp));
      const answer = await pc.createAnswer();
      await pc.setLocalDescription(answer);
      await waitIceGatheringComplete(pc, 1500);
      await this._postSignal({ sig: 'answer', sdp: pc.localDescription });
    }

    /**
     * Send any JSON object to the peer (automatically chunked & routed over
     * direct P2P WebRTC DataChannel when open, or E2E encrypted relay fallback).
     */
    async send(obj) {
      const jsonStr = JSON.stringify(obj);
      const msgId = `${this.peerId}-${++this.msgSeq}`;

      if (this.dc && this.dc.readyState === 'open') {
        const frames = splitChunks(jsonStr, 14000, msgId);
        for (const f of frames) {
          this.dc.send(JSON.stringify(f));
        }
        return 'p2p';
      }

      if (this.mode === 'relay') {
        // Keep each encrypted ntfy POST comfortably under 4 KB
        const frames = splitChunks(jsonStr, 2200, msgId);
        for (const f of frames) {
          await this._postSignal({ sig: 'relay_chunk', chunk: f });
        }
        return 'relay';
      }

      return null;
    }

    close() {
      this.closed = true;
      clearTimeout(this.fallbackTimer);
      this._teardownPc();
      if (this.ws) {
        try { this.ws.close(); } catch (_) {}
        this.ws = null;
      }
      this._setMode('disconnected', 'Session closed');
    }
  }

  const api = {
    DEFAULT_SIGNAL_SERVER,
    generateRoomCredentials,
    buildPairingUrl,
    parsePairingUrl,
    importAesKey,
    encryptJson,
    decryptJson,
    splitChunks,
    ChunkReassembler,
    FIAP2PLink
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  } else {
    global.FIAP2P = api;
  }
})(typeof window !== 'undefined' ? window : globalThis);
