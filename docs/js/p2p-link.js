/**
 * p2p-link.js — Direct Local-WiFi WebRTC Peer-to-Peer DataChannel +
 * End-to-End AES-GCM Encrypted Relay Fallback for Chrome-Ext-LFAPhoneCapture.
 *
 * Key reliability guarantees:
 *   1. ALL signaling messages (including large 4-6 KB WebRTC SDP Offers/Answers)
 *      are automatically chunked to <= 2,200 chars BEFORE encryption so every ntfy.sh
 *      POST stays safely under ntfy.sh's 4,096-byte inline text limit.
 *   2. Phone retries `hello` every 2.5 s until paired; PC broadcasts `pc_ready` on WS
 *      open so refreshing either side auto-reconnects without re-scanning the QR code.
 *   3. Explicit `{ type, sdp }` serialization for full iOS Safari RTCSessionDescription compat.
 *   4. Automatic fallback to E2E AES-128-GCM encrypted chunked relay after 4.5 s if strict
 *      university/hospital Wi-Fi AP isolation blocks direct LAN WebRTC ICE.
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
      if (this.pending.size > 16) {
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
      const timer = setTimeout(finish, timeoutMs || 1200);
    });
  }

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
      this.helloTimer = null;
      this.helloAttempts = 0;
      this.msgSeq = 0;
      this.sigSeq = 0;
      this.reassembler = new ChunkReassembler();
      this.sigReassembler = new ChunkReassembler();
      this.seenPeer = false;
      this.handshakeInProgress = false;
    }

    _setMode(mode, detail) {
      this.mode = mode;
      this.onStateChange(mode, detail || '');
    }

    async start() {
      this.closed = false;
      this.cryptoKey = await importAesKey(this.keyB64);
      this._setMode('waiting', 'Connecting signaling channel...');
      this._connectSignalingWs();
    }

    _wsUrl() {
      const wsBase = this.signalServer.replace(/^http:/i, 'ws:').replace(/^https:/i, 'wss:');
      return `${wsBase}/${encodeURIComponent(this.roomId)}/ws`;
    }

    _postUrl() {
      return `${this.signalServer}/${encodeURIComponent(this.roomId)}`;
    }

    async _postRawEncrypted(envelope) {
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

    /**
     * Send any signaling message safely under ntfy.sh's 4,096-byte text limit
     * by automatically splitting large payloads (like 4-6 KB WebRTC SDPs) into
     * 2,000-char encrypted chunks!
     */
    async _postSignal(payload) {
      const rawJson = JSON.stringify(payload);
      if (rawJson.length <= 2200) {
        await this._postRawEncrypted(Object.assign({ from: this.peerId, role: this.role }, payload));
        return;
      }
      const sigId = `s-${this.peerId}-${++this.sigSeq}`;
      const frames = splitChunks(rawJson, 2000, sigId);
      for (const f of frames) {
        await this._postRawEncrypted({
          from: this.peerId,
          role: this.role,
          sig: 'sig_chunk',
          chunk: f
        });
      }
    }

    _startHelloLoop() {
      this._stopHelloLoop();
      this.helloAttempts = 0;
      const sendHello = () => {
        if (this.closed || this.mode === 'p2p' || this.mode === 'relay') {
          this._stopHelloLoop();
          return;
        }
        this.helloAttempts++;
        this._setMode('connecting', `Looking for PC (try ${this.helloAttempts})...`);
        this._postSignal({ sig: 'hello' }).catch((e) => {
          this._setMode('disconnected', e.message);
        });
        if (this.helloAttempts >= 20) {
          this._stopHelloLoop();
        }
      };
      sendHello();
      this.helloTimer = setInterval(sendHello, 2500);
    }

    _stopHelloLoop() {
      if (this.helloTimer) {
        clearInterval(this.helloTimer);
        this.helloTimer = null;
      }
    }

    _connectSignalingWs() {
      if (this.closed) return;
      const ws = new WebSocket(this._wsUrl());
      this.ws = ws;

      ws.onopen = () => {
        if (this.role === 'phone') {
          this._startHelloLoop();
        } else {
          this._setMode('waiting', 'Scan QR code with phone');
          // Notify any already-open phone page on this room to re-handshake immediately
          this._postSignal({ sig: 'pc_ready' }).catch(() => {});
        }
      };

      ws.onmessage = async (ev) => {
        try {
          const outer = JSON.parse(ev.data);
          if (!outer || outer.event !== 'message' || !outer.message) return;
          const msg = await decryptJson(outer.message, this.cryptoKey);
          if (!msg || msg.from === this.peerId) return;

          if (msg.sig === 'sig_chunk' && msg.chunk) {
            const fullStr = this.sigReassembler.push(msg.chunk);
            if (fullStr !== null) {
              const inner = JSON.parse(fullStr);
              await this._handleSignal(inner);
            }
            return;
          }

          await this._handleSignal(msg);
        } catch (_) {
          // Ignore non-matching or undecryptable noise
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
          this._stopHelloLoop();
          this._setMode('relay', 'Connected via E2E Encrypted Relay');
          this._postSignal({ sig: 'relay_ready' }).catch(() => {});
        }
      }, 4500);
    }

    async _handleSignal(msg) {
      this.seenPeer = true;

      if (msg.sig === 'pc_ready' && this.role === 'phone') {
        if (this.mode !== 'p2p' && this.mode !== 'relay') {
          this._startHelloLoop();
        }
        return;
      }

      if (msg.sig === 'hello' && this.role === 'pc') {
        if (this.mode === 'p2p') return;
        if (this.handshakeInProgress) return;
        this.handshakeInProgress = true;
        this._setMode('connecting', 'Phone found — opening P2P Wi-Fi link...');
        this._armRelayFallback();
        try {
          await this._createOffer();
        } catch (e) {
          this._setMode('relay', 'P2P unavailable — using E2E Relay');
          this._postSignal({ sig: 'relay_ready' }).catch(() => {});
        } finally {
          setTimeout(() => { this.handshakeInProgress = false; }, 2500);
        }
        return;
      }

      if (msg.sig === 'offer' && this.role === 'phone') {
        this._stopHelloLoop();
        this._setMode('connecting', 'PC found — establishing P2P Wi-Fi...');
        this._armRelayFallback();
        try {
          await this._acceptOffer(msg.sdp);
        } catch (e) {
          this._setMode('relay', 'P2P unavailable — using E2E Relay');
          this._postSignal({ sig: 'relay_ready' }).catch(() => {});
        }
        return;
      }

      if (msg.sig === 'answer' && this.role === 'pc' && this.pc) {
        try {
          await this.pc.setRemoteDescription(new RTCSessionDescription(msg.sdp));
        } catch (_) {}
        return;
      }

      if (msg.sig === 'relay_ready' && this.mode !== 'p2p') {
        this._stopHelloLoop();
        clearTimeout(this.fallbackTimer);
        this._setMode('relay', 'Connected via E2E Encrypted Relay');
        return;
      }

      if (msg.sig === 'relay_chunk') {
        this._stopHelloLoop();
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
        this._stopHelloLoop();
        clearTimeout(this.fallbackTimer);
        this._setMode('p2p', 'Direct P2P Wi-Fi Connected');
      };
      dc.onclose = () => {
        if (!this.closed) {
          this._setMode('waiting', 'Peer disconnected — ready to reconnect');
          if (this.role === 'phone') this._startHelloLoop();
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
        await this._postSignal({ sig: 'relay_ready' });
        return;
      }
      const pc = new RTCPeerConnection({ iceServers: STUN_SERVERS });
      this.pc = pc;
      const dc = pc.createDataChannel('fia-lfa', { ordered: true });
      this._wireDataChannel(dc);

      const offer = await pc.createOffer();
      await pc.setLocalDescription(offer);
      await waitIceGatheringComplete(pc, 1200);
      const desc = pc.localDescription;
      await this._postSignal({ sig: 'offer', sdp: { type: desc.type, sdp: desc.sdp } });
    }

    async _acceptOffer(remoteSdp) {
      this._teardownPc();
      if (typeof RTCPeerConnection === 'undefined') {
        this._setMode('relay', 'WebRTC unavailable — using E2E Relay');
        await this._postSignal({ sig: 'relay_ready' });
        return;
      }
      const pc = new RTCPeerConnection({ iceServers: STUN_SERVERS });
      this.pc = pc;
      pc.ondatachannel = (ev) => this._wireDataChannel(ev.channel);

      await pc.setRemoteDescription(new RTCSessionDescription(remoteSdp));
      const answer = await pc.createAnswer();
      await pc.setLocalDescription(answer);
      await waitIceGatheringComplete(pc, 1200);
      const desc = pc.localDescription;
      await this._postSignal({ sig: 'answer', sdp: { type: desc.type, sdp: desc.sdp } });
    }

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
        const frames = splitChunks(jsonStr, 2000, msgId);
        for (const f of frames) {
          await this._postRawEncrypted({
            from: this.peerId,
            role: this.role,
            sig: 'relay_chunk',
            chunk: f
          });
        }
        return 'relay';
      }

      return null;
    }

    close() {
      this.closed = true;
      this._stopHelloLoop();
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
