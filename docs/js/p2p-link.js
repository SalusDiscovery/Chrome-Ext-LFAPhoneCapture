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

  const DEFAULT_SIGNAL_SERVER = 'wss://broker.emqx.io:8084/mqtt';
  const LEGACY_NTFY_SERVER = 'https://ntfy.sh';
  const STUN_SERVERS = [
    { urls: 'stun:stun.l.google.com:19302' },
    { urls: 'stun:stun1.l.google.com:19302' }
  ];

  // --- Minimal Pure-JS MQTT 3.1.1 Over WebSocket Codec (Zero Dependencies, Zero HTTP 429s) ---
  function utf8Encode(str) {
    return new TextEncoder().encode(str);
  }
  function utf8Decode(bytes) {
    return new TextDecoder().decode(bytes);
  }
  function mqttEncodeVarInt(n) {
    const out = [];
    let x = n;
    do {
      let b = x % 128;
      x = Math.floor(x / 128);
      if (x > 0) b |= 0x80;
      out.push(b);
    } while (x > 0);
    return out;
  }
  function mqttDecodeVarInt(buf, offset) {
    let mult = 1, value = 0, i = offset;
    while (i < buf.length && i < offset + 4) {
      const b = buf[i++];
      value += (b & 0x7f) * mult;
      if ((b & 0x80) === 0) return { value, bytesRead: i - offset };
      mult *= 128;
    }
    return null;
  }
  function mqttEncodeStr(str) {
    const b = utf8Encode(str);
    const out = new Uint8Array(2 + b.length);
    out[0] = (b.length >> 8) & 0xff;
    out[1] = b.length & 0xff;
    out.set(b, 2);
    return out;
  }
  function mqttBuildPacket(headerByte, chunks) {
    let bodyLen = 0;
    for (const c of chunks) bodyLen += c.length;
    const rl = mqttEncodeVarInt(bodyLen);
    const pkt = new Uint8Array(1 + rl.length + bodyLen);
    pkt[0] = headerByte;
    pkt.set(rl, 1);
    let pos = 1 + rl.length;
    for (const c of chunks) {
      pkt.set(c, pos);
      pos += c.length;
    }
    return pkt;
  }
  function mqttConnectPacket(clientId, keepAliveSec) {
    const ka = keepAliveSec || 30;
    const vh = new Uint8Array([0x00, 0x04, 0x4d, 0x51, 0x54, 0x54, 0x04, 0x02, (ka >> 8) & 0xff, ka & 0xff]);
    return mqttBuildPacket(0x10, [vh, mqttEncodeStr(clientId)]);
  }
  function mqttSubscribePacket(pktId, topic) {
    const vh = new Uint8Array([(pktId >> 8) & 0xff, pktId & 0xff]);
    return mqttBuildPacket(0x82, [vh, mqttEncodeStr(topic), new Uint8Array([0x00])]);
  }
  function mqttPublishPacket(topic, payloadStr) {
    return mqttBuildPacket(0x30, [mqttEncodeStr(topic), utf8Encode(payloadStr)]);
  }
  function isMqttUrl(url) {
    return /^wss?:\/\//i.test(String(url || '').trim());
  }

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
      this.pingTimer = null;
      this.helloAttempts = 0;
      this.msgSeq = 0;
      this.sigSeq = 0;
      this.mqttConnected = false;
      this.mqttBuf = new Uint8Array(0);
      this.mqttOutQueue = [];
      this.reassembler = new ChunkReassembler();
      this.sigReassembler = new ChunkReassembler();
      this.seenPeer = false;
      this.remotePeerId = null;
      this.handshakeInProgress = false;
    }

    _useMqtt() {
      return isMqttUrl(this.signalServer);
    }

    _mqttTopic() {
      return `fia-lfa/v1/${this.roomId}`;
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
      if (this._useMqtt()) {
        const pkt = mqttPublishPacket(this._mqttTopic(), body);
        if (this.ws && this.ws.readyState === 1 && this.mqttConnected) {
          this.ws.send(pkt);
        } else {
          this.mqttOutQueue.push(pkt);
          if (this.mqttOutQueue.length > 24) this.mqttOutQueue.shift();
        }
        return;
      }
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
     * Send any signaling message safely over MQTT WSS (single frame up to 64 KB, zero 429s)
     * or chunked <= 2,000 chars over legacy ntfy.sh HTTP POST.
     */
    async _postSignal(payload) {
      if (this._useMqtt()) {
        await this._postRawEncrypted(Object.assign({ from: this.peerId, role: this.role }, payload));
        return;
      }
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
        // Slow down gently after 12 fast attempts rather than giving up permanently
        const delayMs = this.helloAttempts < 12 ? 2500 : 5000;
        this.helloTimer = setTimeout(sendHello, delayMs);
      };
      sendHello();
    }

    _stopHelloLoop() {
      if (this.helloTimer) {
        clearTimeout(this.helloTimer);
        this.helloTimer = null;
      }
    }

    async _onEncryptedWireText(encStr) {
      try {
        const msg = await decryptJson(encStr, this.cryptoKey);
        if (!msg || msg.from === this.peerId) return;

        if (msg.sig === 'sig_chunk' && msg.chunk) {
          const fullStr = this.sigReassembler.push(msg.chunk);
          if (fullStr !== null) {
            const inner = JSON.parse(fullStr);
            inner.from = msg.from;
            inner.role = msg.role;
            await this._handleSignal(inner);
          }
          return;
        }

        await this._handleSignal(msg);
      } catch (_) {
        // Ignore non-matching or undecryptable noise
      }
    }

    _onSignalingReady() {
      if (this.role === 'phone') {
        if (this.mode !== 'p2p' && this.mode !== 'relay') {
          this._startHelloLoop();
        }
      } else {
        if (this.mode !== 'p2p' && this.mode !== 'relay') {
          this._setMode('waiting', 'Scan QR code with phone');
        }
        // Notify any already-open phone page on this room to re-handshake immediately
        this._postSignal({ sig: 'pc_ready' }).catch(() => {});
      }
    }

    async _drainMqttBuffer() {
      while (this.mqttBuf.length >= 2) {
        const rl = mqttDecodeVarInt(this.mqttBuf, 1);
        if (!rl) return;
        const totalLen = 1 + rl.bytesRead + rl.value;
        if (this.mqttBuf.length < totalLen) return;
        const pkt = this.mqttBuf.subarray(0, totalLen);
        this.mqttBuf = this.mqttBuf.slice(totalLen);

        const b0 = pkt[0];
        const pktType = b0 >> 4;
        if (pktType === 2) {
          // CONNACK
          if (pkt.length >= 4 && pkt[3] === 0x00) {
            this.mqttConnected = true;
            this.ws.send(mqttSubscribePacket(1, this._mqttTopic()));
            while (this.mqttOutQueue.length > 0 && this.ws && this.ws.readyState === 1) {
              this.ws.send(this.mqttOutQueue.shift());
            }
            this._onSignalingReady();
          }
        } else if (pktType === 3) {
          // PUBLISH
          const qos = (b0 >> 1) & 0x03;
          let pos = 1 + rl.bytesRead;
          if (pos + 2 <= totalLen) {
            const topicLen = (pkt[pos] << 8) | pkt[pos + 1];
            pos += 2 + topicLen;
            if (qos > 0) pos += 2;
            if (pos <= totalLen) {
              const payloadStr = utf8Decode(pkt.subarray(pos, totalLen));
              await this._onEncryptedWireText(payloadStr);
            }
          }
        }
      }
    }

    _connectSignalingWs() {
      if (this.closed) return;
      clearInterval(this.pingTimer);
      this.mqttConnected = false;
      this.mqttBuf = new Uint8Array(0);

      const useMqtt = this._useMqtt();
      const ws = useMqtt
        ? new WebSocket(this.signalServer, 'mqtt')
        : new WebSocket(this._wsUrl());
      if (useMqtt) ws.binaryType = 'arraybuffer';
      this.ws = ws;

      ws.onopen = () => {
        if (useMqtt) {
          const cid = `fia-${this.peerId}-${Math.random().toString(36).slice(2, 6)}`;
          ws.send(mqttConnectPacket(cid, 30));
          this.pingTimer = setInterval(() => {
            if (this.ws === ws && ws.readyState === 1 && this.mqttConnected) {
              try { ws.send(new Uint8Array([0xc0, 0x00])); } catch (_) {}
            }
          }, 22000);
        } else {
          this._onSignalingReady();
        }
      };

      ws.onmessage = async (ev) => {
        if (useMqtt) {
          let bytes;
          if (ev.data instanceof ArrayBuffer) {
            bytes = new Uint8Array(ev.data);
          } else if (typeof Blob !== 'undefined' && ev.data instanceof Blob) {
            bytes = new Uint8Array(await ev.data.arrayBuffer());
          } else {
            return;
          }
          const merged = new Uint8Array(this.mqttBuf.length + bytes.length);
          merged.set(this.mqttBuf, 0);
          merged.set(bytes, this.mqttBuf.length);
          this.mqttBuf = merged;
          await this._drainMqttBuffer();
          return;
        }
        try {
          const outer = JSON.parse(ev.data);
          if (!outer || outer.event !== 'message' || !outer.message) return;
          await this._onEncryptedWireText(outer.message);
        } catch (_) {}
      };

      ws.onerror = () => {
        if (this.mode !== 'p2p') {
          this._setMode('disconnected', 'Signaling connection error');
        }
      };

      ws.onclose = () => {
        clearInterval(this.pingTimer);
        this.mqttConnected = false;
        // Always keep signaling WS alive (even during P2P) so reloading the phone
        // immediately reaches the PC without requiring a PC side-panel refresh!
        if (!this.closed) {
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
        const isNewPc = Boolean(msg.from && msg.from !== this.remotePeerId);
        if (isNewPc || (this.mode !== 'p2p' && this.mode !== 'relay')) {
          if (isNewPc) {
            this._teardownPc();
            this.mode = 'connecting';
          }
          this._startHelloLoop();
        }
        return;
      }

      if (msg.sig === 'hello' && this.role === 'pc') {
        // If the phone reloaded (new peerId!), ALWAYS tear down any stale green P2P
        // channel and immediately accept the reloaded phone's fresh handshake!
        const isNewPhone = Boolean(msg.from && msg.from !== this.remotePeerId);
        if (!isNewPhone && this.mode === 'p2p' && this.dc && this.dc.readyState === 'open') return;
        if (!isNewPhone && this.handshakeInProgress) return;
        this.remotePeerId = msg.from || null;
        this.handshakeInProgress = true;
        this._teardownPc();
        this._setMode('connecting', 'Phone found — opening P2P Wi-Fi link...');
        this._armRelayFallback();
        try {
          await this._createOffer();
        } catch (e) {
          this._setMode('relay', 'P2P unavailable — using E2E Relay');
          this._postSignal({ sig: 'relay_ready' }).catch(() => {});
        } finally {
          setTimeout(() => { this.handshakeInProgress = false; }, 2200);
        }
        return;
      }

      if (msg.sig === 'offer' && this.role === 'phone') {
        this.remotePeerId = msg.from || null;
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
        if (this.remotePeerId && msg.from && msg.from !== this.remotePeerId) return;
        try {
          await this.pc.setRemoteDescription(new RTCSessionDescription(msg.sdp));
        } catch (_) {}
        return;
      }

      if (msg.sig === 'relay_ready') {
        const isNewPeer = Boolean(msg.from && msg.from !== this.remotePeerId);
        if (this.mode !== 'p2p' || isNewPeer) {
          if (isNewPeer) {
            this.remotePeerId = msg.from;
            this._teardownPc();
          }
          this._stopHelloLoop();
          clearTimeout(this.fallbackTimer);
          this._setMode('relay', 'Connected via E2E Encrypted Relay');
        }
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

    _attachIceWatch(pc) {
      pc.oniceconnectionstatechange = () => {
        if (this.pc !== pc || this.closed) return;
        const st = pc.iceConnectionState;
        if (st === 'failed' || st === 'closed') {
          this._teardownPc();
          if (this.mode === 'p2p') {
            this._setMode('waiting', 'P2P link closed — ready to reconnect');
            if (this.role === 'phone') this._startHelloLoop();
          }
        } else if (st === 'disconnected') {
          // Give brief Wi-Fi hiccups 3 s to recover before clearing stale green P2P state
          setTimeout(() => {
            if (this.pc === pc && !this.closed &&
                (pc.iceConnectionState === 'disconnected' || pc.iceConnectionState === 'failed')) {
              this._teardownPc();
              if (this.mode === 'p2p') {
                this._setMode('waiting', 'Phone disconnected — ready to reconnect');
                if (this.role === 'phone') this._startHelloLoop();
              }
            }
          }, 3000);
        }
      };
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
      this._attachIceWatch(pc);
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
      this._attachIceWatch(pc);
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
        const chunkLimit = this._useMqtt() ? 48000 : 2000;
        const frames = splitChunks(jsonStr, chunkLimit, msgId);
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
      clearInterval(this.pingTimer);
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
    LEGACY_NTFY_SERVER,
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
