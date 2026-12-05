#!/usr/bin/env node
/**
 * Generates clean 16x16, 48x48, and 128x128 PNG extension icons depicting
 * a smartphone-to-PC LFA strip icon on a deep navy/emerald rounded tile.
 */
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const OUT_DIR = path.resolve(__dirname, '../icons');
fs.mkdirSync(OUT_DIR, { recursive: true });

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i];
    for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const t = Buffer.from(type, 'ascii');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([t, data])), 0);
  return Buffer.concat([len, t, data, crc]);
}

function encodePng(size, rgba) {
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  const raw = Buffer.alloc(size * (size * 4 + 1));
  for (let y = 0; y < size; y++) {
    raw[y * (size * 4 + 1)] = 0;
    rgba.copy(raw, y * (size * 4 + 1) + 1, y * size * 4, (y + 1) * size * 4);
  }
  const idat = zlib.deflateSync(raw);
  return Buffer.concat([sig, pngChunk('IHDR', ihdr), pngChunk('IDAT', idat), pngChunk('IEND', Buffer.alloc(0))]);
}

function renderIcon(size) {
  const rgba = Buffer.alloc(size * size * 4);
  const rCorner = size * 0.22;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const idx = (y * size + x) * 4;
      const nx = (x + 0.5) / size;
      const ny = (y + 0.5) / size;
      const dx = Math.max(0, Math.abs(x + 0.5 - size / 2) - (size / 2 - rCorner));
      const dy = Math.max(0, Math.abs(y + 0.5 - size / 2) - (size / 2 - rCorner));
      const dist = Math.hypot(dx, dy);
      if (dist > rCorner) { rgba[idx + 3] = 0; continue; }

      // Deep indigo/emerald gradient background
      let r = 15, g = 23 + Math.round(ny * 26), b = 46 + Math.round(ny * 30), a = 255;

      // Emerald wireless border
      if (dist > rCorner - Math.max(1.2, size * 0.05) || nx < 0.05 || nx > 0.95 || ny < 0.05 || ny > 0.95) {
        r = 16; g = 185; b = 129;
      }

      // Phone silhouette frame centered
      const inPhoneOuter = nx >= 0.24 && nx <= 0.76 && ny >= 0.12 && ny <= 0.88;
      const inPhoneScreen = nx >= 0.29 && nx <= 0.71 && ny >= 0.20 && ny <= 0.80;
      if (inPhoneOuter) { r = 51; g = 65; b = 85; }
      if (inPhoneScreen) {
        r = 248; g = 250; b = 252;
        // Vertical LFA lines inside phone screen
        if (ny >= 0.34 && ny <= 0.42) { r = 190; g = 24; b = 93; } // C line
        if (ny >= 0.57 && ny <= 0.65) { r = 219; g = 39; b = 119; } // T line
      }

      // Wi-Fi dot at top right
      const dDot = Math.hypot(nx - 0.82, ny - 0.18);
      if (dDot < 0.08) { r = 56; g = 189; b = 248; }

      rgba[idx] = r; rgba[idx + 1] = g; rgba[idx + 2] = b; rgba[idx + 3] = a;
    }
  }
  return encodePng(size, rgba);
}

for (const sz of [16, 48, 128]) {
  const out = path.join(OUT_DIR, `icon${sz}.png`);
  fs.writeFileSync(out, renderIcon(sz));
  console.log(`Generated ${out}`);
}
