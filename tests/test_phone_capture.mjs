#!/usr/bin/env node
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const require = createRequire(import.meta.url);

const QR = require('../shared/js/qr-svg.js');
const P2P = require('../shared/js/p2p-link.js');
const FMT = require('../shared/js/row-formatter.js');
const HK = require('../shared/js/hotkey-util.js');

// 1. Manifest V3 & Vendored Artifact Integrity (both panel/ and docs/ for GitHub Pages!)
{
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'manifest.json'), 'utf8'));
  assert.equal(manifest.manifest_version, 3);
  assert.ok(manifest.permissions.includes('sidePanel'));
  assert.ok(manifest.permissions.includes('clipboardWrite'));
  assert.ok(manifest.content_security_policy.extension_pages.includes("'wasm-unsafe-eval'"));
  assert.ok(fs.existsSync(path.join(ROOT, manifest.side_panel.default_path)));
  assert.ok(fs.existsSync(path.join(ROOT, manifest.background.service_worker)));
  assert.equal(manifest.content_scripts[0].all_frames, true);

  for (const base of ['panel/vendor/fia', 'docs/vendor/fia']) {
    for (const rel of [
      'dist/lfa_computer.js',
      'dist/lfa_computer.wasm',
      'js/fia-camera-source.js',
      'js/fia-viewport.js',
      'js/fia-overlay.js',
      'js/fia-plot.js',
      'js/fia-stream.js',
      'js/fia-worker.js',
      'VERSION.json'
    ]) {
      assert.ok(fs.existsSync(path.join(ROOT, base, rel)), `Missing ${base}/${rel}`);
    }
  }
  assert.ok(fs.existsSync(path.join(ROOT, 'docs/index.html')));
  assert.ok(fs.existsSync(path.join(ROOT, 'docs/js/p2p-link.js')));
  assert.ok(fs.existsSync(path.join(ROOT, 'docs/js/phone-app.js')));
}

// 2. Pure-JS ISO/IEC 18004 QR Code SVG Generator Tests
{
  const creds = P2P.generateRoomCredentials();
  assert.ok(creds.roomId.startsWith('fia-'));
  assert.ok(creds.keyB64.length >= 20);

  const pairUrl = P2P.buildPairingUrl('https://jaywarrick.github.io/Chrome-Ext-LFAPhoneCapture/', {
    roomId: creds.roomId,
    keyB64: creds.keyB64,
    signalServer: P2P.DEFAULT_SIGNAL_SERVER
  });
  const parsed = P2P.parsePairingUrl(pairUrl);
  assert.equal(parsed.roomId, creds.roomId);
  assert.equal(parsed.keyB64, creds.keyB64);
  assert.equal(parsed.signalServer, P2P.DEFAULT_SIGNAL_SERVER);

  // Encode pairing URL into QR matrix & verify finder patterns + dark module + SVG output
  const mat = QR.encodeMatrix(pairUrl);
  assert.ok(mat.version >= 4 && mat.version <= 8, `Expected QR v4..v8 for pairing URL, got v${mat.version}`);
  assert.equal(mat.size, mat.version * 4 + 17);
  // Top-left 7x7 finder core (rows 2..4, cols 2..4) must be solid dark
  for (let r = 2; r <= 4; r++) {
    for (let c = 2; c <= 4; c++) {
      assert.equal(mat.modules[r][c], 1, `Finder core at (${r},${c}) must be dark`);
    }
  }
  // Standard ISO dark module at (size - 8, 8)
  assert.equal(mat.modules[mat.size - 8][8], 1, 'ISO dark module must be 1');

  const { svg } = QR.renderSvg(pairUrl, { quietZone: 3 });
  assert.ok(svg.startsWith('<svg ') && svg.endsWith('</svg>'));

  // Test longer URL triggering Version >= 7 (Golay version bits path!)
  const longUrl = pairUrl + '&extra=' + 'x'.repeat(80);
  const longMat = QR.encodeMatrix(longUrl);
  assert.ok(longMat.version >= 7, `Long URL should select QR version >= 7, got v${longMat.version}`);
}

// 3. End-to-End AES-128-GCM Encryption & Multi-Chunk Reassembly Tests
{
  const { keyB64 } = P2P.generateRoomCredentials();
  const key = await P2P.importAesKey(keyB64);
  const sampleMsg = { sig: 'offer', sdp: { type: 'offer', sdp: 'v=0\r\no=- 12345 2 IN IP4 127.0.0.1' } };
  const encrypted = await P2P.encryptJson(sampleMsg, key);
  assert.ok(!encrypted.includes('127.0.0.1'), 'Ciphertext must not leak plaintext SDP');
  const decrypted = await P2P.decryptJson(encrypted, key);
  assert.deepEqual(decrypted, sampleMsg, 'AES-GCM decrypt must match original object exactly');

  // Wrong key must fail decryption
  const wrongKey = await P2P.importAesKey(P2P.generateRoomCredentials().keyB64);
  await assert.rejects(() => P2P.decryptJson(encrypted, wrongKey), 'Wrong AES key must reject');

  // Chunking & reassembly of a 42 KB payload (simulating full-res capture + JPEG crop over relay!)
  const bigStr = JSON.stringify({ type: 'capture_payload', data: 'A'.repeat(42000) });
  const chunks = P2P.splitChunks(bigStr, 2200, 'msg-42');
  assert.ok(chunks.length >= 19, '42 KB payload should split into >= 19 relay-safe chunks');
  const reasm = new P2P.ChunkReassembler();
  let assembled = null;
  // Deliver slightly out-of-order to verify order-independent reassembly!
  const reordered = [chunks[1], chunks[0], ...chunks.slice(2)];
  for (const ch of reordered) {
    assembled = reasm.push(ch);
  }
  assert.equal(assembled, bigStr, 'ChunkReassembler must reconstruct exact 42 KB payload');
}

// 4. End-to-End Phone WASM -> P2P JSON Wire Transfer -> PC Raw Pixel TSV Formatting!
{
  const createFiaLfaModule = require('../docs/vendor/fia/dist/lfa_computer.js');
  const mod = await createFiaLfaModule();
  const handle = mod._fia_lfa_create();

  // Render strip with Control at x = 416 (0.65 guide dot) and Test line ~84 px (~5.4 mm) to the left
  const W = 640, H = 480;
  const rgba = new Uint8Array(W * H * 4);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const i = (y * W + x) * 4;
      let r = 35, g = 40, b = 45;
      if (x >= 166 && x <= 536 && y >= 205 && y <= 275) {
        r = 242; g = 242; b = 240;
        const cInk = Math.exp(-0.5 * ((x - 416) / 5.0) ** 2);
        const tInk = 0.78 * Math.exp(-0.5 * ((x - 332) / 5.2) ** 2);
        const ink = Math.max(cInk, tInk);
        r = Math.round(r - ink * 45);
        g = Math.round(g - ink * 185);
        b = Math.round(b - ink * 70);
      }
      rgba[i] = r; rgba[i + 1] = g; rgba[i + 2] = b; rgba[i + 3] = 255;
    }
  }

  const cfgStr = JSON.stringify({
    registration_mode: 'guide_assisted',
    guide_orientation: 'landscape',
    local_bg_mode: 'warrick',
    rolling_frames: 1,
    compute_auc: true
  });
  const cfgPtr = mod._fia_alloc(cfgStr.length + 1);
  mod.stringToUTF8(cfgStr, cfgPtr, cfgStr.length + 1);
  assert.equal(mod._fia_configure(handle, cfgPtr), 1);
  mod._fia_free(cfgPtr);

  const imgPtr = mod._fia_alloc(rgba.length);
  mod.HEAPU8.set(rgba, imgPtr);
  const jsonPtr = mod._fia_compute_rgba(handle, imgPtr, W, H, 1, 100.0, 0, 256);
  const phonePacket = JSON.parse(mod.UTF8ToString(jsonPtr));

  // Simulate phone-app.js wire serialization -> P2P chunked JSON -> panel-app.js deserialization
  const wireVecs = {};
  const vc = mod._fia_result_vector_count(handle);
  for (let i = 0; i < vc; i++) {
    const name = mod.UTF8ToString(mod._fia_result_vector_name(handle, i));
    const len = mod._fia_result_vector_length(handle, i);
    const ptr = mod._fia_result_vector_ptr(handle, i);
    wireVecs[name] = Array.from(new Float32Array(mod.HEAPF32.buffer, ptr, len), (v) => Math.round(v * 1000) / 1000);
  }
  mod._fia_free(imgPtr);
  mod._fia_destroy(handle);

  const wireJson = JSON.stringify({ type: 'capture_payload', packet: phonePacket, vectors: wireVecs });
  const received = JSON.parse(wireJson);
  const pcVecs = {};
  for (const [k, arr] of Object.entries(received.vectors)) pcVecs[k] = new Float32Array(arr);

  const opts = { pxTestSide: 160, pxOtherSide: 50, vectorSource: 'smooth', seqNum: 1, deviceId: '0104' };
  const headers = FMT.buildHeaderColumns(received.packet, opts);
  const row = FMT.formatRowTsv(received.packet, pcVecs, opts);
  const markerIdx = headers.indexOf('Vector_Marker');
  const vecIdx = headers.indexOf('Profile_Vector');
  assert.equal(headers.length, 33, 'Fixed single-line header must have 33 columns (incl. DeviceID)');
  assert.equal(headers[6], 'DeviceID', 'DeviceID must sit immediately before CaptureID (index 6)');
  assert.equal(headers[7], 'CaptureID', 'CaptureID must sit at index 7');
  assert.equal(row.cols[6], '0104', 'Row DeviceID cell must preserve decoded barcode ID');
  assert.equal(row.deviceId, '0104', 'row.deviceId must return decoded barcode ID');
  assert.equal(markerIdx, headers.length - 2, 'Constant header row must end with Vector_Marker, Profile_Vector');
  assert.equal(vecIdx, headers.length - 1, 'Profile_Vector must be immediately after Vector_Marker');
  assert.equal(row.cols[markerIdx], '*', 'Vector_Marker cell must be "*"');
  assert.equal(row.cols.length, headers.length, 'Header and every data row must have identical fixed column count (R read.table ready!)');
  assert.deepEqual(headers.slice(0, 6), ['T_Peak', 'C_Peak', 'TC_Peak', 'T_AUC', 'C_AUC', 'TC_AUC']);
  const packedStr = row.cols[vecIdx];
  assert.ok(packedStr.startsWith('[') && packedStr.endsWith(']'), 'Profile_Vector must be bracketed [...]');
  assert.ok(!/[\t\r\n "'#]/.test(packedStr), 'Profile_Vector must contain no tabs, spaces, quotes, or # (TSV/JSON/R read.table safe)');
  assert.ok(Array.isArray(JSON.parse(packedStr)), 'Profile_Vector must be a valid JSON numeric array [v0,v1,...]');
  const unpacked = FMT.parsePackedVectorCell(packedStr);
  const actualTestPx = parseInt(row.cols[headers.indexOf('Px_Test_Side')], 10);
  const actualOtherPx = parseInt(row.cols[headers.indexOf('Px_Other_Side')], 10);
  assert.equal(unpacked.length, actualTestPx + 1 + actualOtherPx, 'Packed vector must have zero blank padding cells');
  assert.ok(unpacked[actualTestPx] > 80, 'Control pixel 0 (at index Px_Test_Side inside Profile_Vector) must land directly on Control peak');
  assert.ok(parseFloat(row.cols[headers.indexOf('T_Peak')]) > 50, 'PC T_Peak must preserve strong test signal');

  // Round-trip test 1: with header row (single-cell packed Profile_Vector + DeviceID)
  const parsedWithHdr = FMT.parseSpreadsheetRow(headers, row.cols);
  assert.equal(parsedWithHdr.ok, true, 'parseSpreadsheetRow must succeed on single-cell packed row');
  assert.equal(parsedWithHdr.deviceId, '0104', 'parseSpreadsheetRow must round-trip DeviceID');
  assert.ok(parsedWithHdr.pxCount > 100, `Expected >100 parsed pixels, got ${parsedWithHdr.pxCount}`);
  assert.ok(Math.abs(parsedWithHdr.packet.data.control.signal - received.packet.data.control.signal) < 0.2);
  assert.ok(Math.abs(parsedWithHdr.packet.data.lines[0].signal - received.packet.data.lines[0].signal) < 0.2);

  // Round-trip test 2: COMPLETELY HEADERLESS + 4 prepended experimental-condition columns + different vector length!
  const wideRow = FMT.formatRowTsv(received.packet, pcVecs, { pxTestSide: 190, pxOtherSide: 65, vectorSource: 'smooth', seqNum: 2 });
  assert.equal(wideRow.cols.length, headers.length, 'Rows with different vector lengths still have identical column count!');
  const prefixedNoHdrRow = ['Sample-42', '25 ng/mL', 'PBS-T', 'Rep 3', ...wideRow.cols];
  const parsedNoHdr = FMT.parseSpreadsheetRow(null, prefixedNoHdrRow);
  assert.equal(parsedNoHdr.ok, true, 'parseSpreadsheetRow must succeed with NO header and prepended columns');
  assert.ok(Math.abs(parsedNoHdr.packet.data.control.signal - received.packet.data.control.signal) < 0.2);
  assert.ok(Math.abs(parsedNoHdr.packet.data.lines[0].signal - received.packet.data.lines[0].signal) < 0.2);
  assert.ok(parsedNoHdr.captureId.endsWith('-0002'), `Expected captureId ending -0002, got ${parsedNoHdr.captureId}`);

  // Round-trip test 3: Backward compatibility with multi-column '*' rows that had leading blank cells!
  {
    const multiCols = [
      ...row.cols.slice(0, vecIdx),
      '', '', '', '', '', // 5 simulated leading blank cells
      ...unpacked.map((v) => v.toFixed(2))
    ];
    multiCols[headers.indexOf('Px_Test_Side')] = String(actualTestPx + 5);
    const parsedMulti = FMT.parseSpreadsheetRow(null, multiCols);
    assert.equal(parsedMulti.ok, true, 'parseSpreadsheetRow must still parse legacy multi-column "*" rows with leading blanks');
    assert.ok(Math.abs(parsedMulti.packet.data.control.signal - received.packet.data.control.signal) < 0.2);
  }

  // Verify T_A shoulder bounds strictly bracket the actual curve peak in x_mm!
  {
    const ln = parsedWithHdr.packet.data.lines[0];
    const xArr = parsedWithHdr.vectors.x_mm;
    const yArr = parsedWithHdr.vectors.smooth;
    let bestY = -1, bestX = 0;
    for (let i = 0; i < xArr.length; i++) {
      if (xArr[i] < -2.0 && yArr[i] > bestY) {
        bestY = yArr[i];
        bestX = xArr[i];
      }
    }
    assert.ok(
      ln.left_x_mm < bestX && bestX < ln.right_x_mm,
      `T_A shoulders [${ln.left_x_mm.toFixed(2)}, ${ln.right_x_mm.toFixed(2)}] must bracket actual peak at ${bestX.toFixed(2)} mm!`
    );
  }

  // Verify legacy-row auto-correction (camera Scale_px_mm = 32.0 stored in *_px while px_* was 24.0 px/mm!)
  {
    const legacyRow = row.cols.slice();
    const camPpm = 32.0;
    const origPeakMm = received.packet.data.lines[0].peak_x_mm;
    const origLeftMm = received.packet.data.lines[0].left_x_mm;
    const origRightMm = received.packet.data.lines[0].right_x_mm;
    legacyRow[headers.indexOf('Scale_px_mm')] = camPpm.toFixed(2);
    legacyRow[headers.indexOf('T_A_Peak_px')] = (origPeakMm * camPpm).toFixed(1);
    legacyRow[headers.indexOf('T_A_Left_px')] = (origLeftMm * camPpm).toFixed(1);
    legacyRow[headers.indexOf('T_A_Right_px')] = (origRightMm * camPpm).toFixed(1);
    const parsedLegacy = FMT.parseSpreadsheetRow(headers, legacyRow);
    assert.equal(parsedLegacy.ok, true);
    const ln = parsedLegacy.packet.data.lines[0];
    const xArr = parsedLegacy.vectors.x_mm;
    const yArr = parsedLegacy.vectors.smooth;
    let bestY = -1, bestX = 0;
    for (let i = 0; i < xArr.length; i++) {
      if (xArr[i] < -2.0 && yArr[i] > bestY) { bestY = yArr[i]; bestX = xArr[i]; }
    }
    assert.ok(
      ln.left_x_mm < bestX && bestX < ln.right_x_mm && Math.abs(ln.peak_x_mm - bestX) < 0.25,
      `Legacy row shoulders [${ln.left_x_mm.toFixed(2)}, ${ln.right_x_mm.toFixed(2)}] must bracket peak at ${bestX.toFixed(2)} mm!`
    );
  }

  // Also verify headerless clipboard TSV round-trip + CSV parser
  const parsedClip = FMT.parseClipboardTableText(headers.join('\t') + '\n' + row.tsv);
  assert.ok(parsedClip && parsedClip.headerCols && parsedClip.rowCols);
  const parsedFromCsv = FMT.parseCsvText(`"T_Peak","C_Peak","px_-1","px_0","px_+1","px_+2"\n"12.5","88.0","1.0","88.0","2.0","0.5"`);
  assert.equal(parsedFromCsv.length, 2);
  const parsedSmall = FMT.parseSpreadsheetRow(parsedFromCsv[0], parsedFromCsv[1]);
  assert.equal(parsedSmall.ok, true);
  assert.equal(parsedSmall.pxCount, 4);

  // Verify 1D interactive re-analyzer (LFAReanalyze1D) runs cleanly & computes adaptive window!
  const RE1D = require('../shared/js/lfa-reanalyze-1d.js');
  const reanalyzed = RE1D.reanalyzeParsedRow(parsedWithHdr, {
    als_lambda_factor: 8.0,
    als_p: 3.162e-6,
    local_als_lambda_mult: 2.0,
    peak_smooth_mult: 0.35,
    adaptive_peak_window: true,
    adaptive_auc_gain_thresh: 0.055
  });
  assert.equal(reanalyzed.ok, true);
  assert.ok(reanalyzed.peakWindowPx >= 15 && reanalyzed.peakWindowPx <= 115, `Adaptive window px out of range: ${reanalyzed.peakWindowPx}`);
  assert.ok(reanalyzed.packet.data.control.signal > 80);
  assert.ok(reanalyzed.packet.data.lines[0].signal > 50);

  // Verify Portrait default puts Control BELOW Test (guide tick y > 0.5*H, C below T!)
  {
    const modP = await createFiaLfaModule();
    const hP = modP._fia_lfa_create();
    const pCfg = JSON.stringify({
      registration_mode: 'guide_assisted',
      guide_orientation: 'portrait',
      calibration_mode: 'legacy',
      control_side: 'auto',
      local_bg_mode: 'warrick',
      rolling_frames: 1,
      test_search_sigma_mm: 1.5,
      min_peak_mad_mult: 0.0
    });
    const pCfgPtr = modP._fia_alloc(pCfg.length + 1);
    modP.stringToUTF8(pCfg, pCfgPtr, pCfg.length + 1);
    assert.equal(modP._fia_configure(hP, pCfgPtr), 1);
    modP._fia_free(pCfgPtr);

    const PW = 480, PH = 640;
    const pRgba = new Uint8Array(PW * PH * 4);
    const ctrlY = Math.round(0.65 * (PH - 1)); // ~415 (BELOW center)
    const testY = ctrlY - 84;                  // ~331 (ABOVE Control)
    for (let y = 0; y < PH; y++) {
      for (let x = 0; x < PW; x++) {
        const i = (y * PW + x) * 4;
        let r = 35, g = 40, b = 45;
        if (x >= 205 && x <= 275 && y >= 104 && y <= 474) {
          r = 242; g = 242; b = 240;
          const cInk = Math.exp(-0.5 * ((y - ctrlY) / 5.0) ** 2);
          const tInk = 0.65 * Math.exp(-0.5 * ((y - testY) / 5.2) ** 2);
          const ink = Math.max(cInk, tInk);
          r = Math.round(r - ink * 45);
          g = Math.round(g - ink * 185);
          b = Math.round(b - ink * 70);
        }
        pRgba[i] = r; pRgba[i + 1] = g; pRgba[i + 2] = b; pRgba[i + 3] = 255;
      }
    }
    const pImgPtr = modP._fia_alloc(pRgba.length);
    modP.HEAPU8.set(pRgba, pImgPtr);
    const pJsonPtr = modP._fia_compute_rgba(hP, pImgPtr, PW, PH, 1, 100.0, 0, 256);
    const pPkt = JSON.parse(modP.UTF8ToString(pJsonPtr));
    modP._fia_free(pImgPtr);
    modP._fia_destroy(hP);

    const tickOv = pPkt.overlays.find((o) => o.role === 'guide_tick');
    const cOv = pPkt.overlays.find((o) => o.role === 'control_line');
    const tOv = pPkt.overlays.find((o) => o.role === 'test_line');
    assert.ok(tickOv && tickOv.coords[1] > 0.55 * PH, `Portrait Control tick must be BELOW center, got y=${tickOv?.coords[1]}`);
    assert.ok(cOv && tOv && cOv.coords[1] > tOv.coords[1] + 50, `Portrait Control (${cOv?.coords[1]}) must be BELOW Test (${tOv?.coords[1]})`);
  }

  // Verify Preset Manager + Smart Fiducial Cassette preset round-trip!
  {
    const PM = require('../shared/js/preset-manager.js');
    const idx = JSON.parse(fs.readFileSync(path.join(ROOT, 'presets/index.json'), 'utf8'));
    assert.ok(idx.presets.some((p) => p.id === 'smart-fiducial-cassette'), 'presets/index.json must include smart-fiducial-cassette');
    for (const p of idx.presets) {
      const raw = fs.readFileSync(path.join(ROOT, 'presets', p.file), 'utf8');
      const parsed = PM.parsePresetJson(raw, p.name);
      assert.equal(parsed.settings.lfaConfig.test_search_sigma_mm, 1.5, `${p.file} must use test_search_sigma_mm=1.5`);
      assert.equal(parsed.settings.lfaConfig.min_peak_mad_mult, 0.0, `${p.file} must use min_peak_mad_mult=0.0`);
    }
    const sfRaw = fs.readFileSync(path.join(ROOT, 'presets/smart-fiducial-cassette.json'), 'utf8');
    const sfParsed = PM.parsePresetJson(sfRaw, 'Smart Fiducial Cassette');
    const st = { lfaConfig: {} };
    PM.applyPresetToState(st, sfParsed);
    assert.equal(st.lfaConfig.calibration_mode, 'smart_fiducial');
    assert.equal(st.lfaConfig.control_side, 'auto');
    assert.equal(st.lfaConfig.strip_length_mm, 11.4);
    assert.equal(st.lfaConfig.fiducial_rect_l_mm, 25.0);
  }

  // Verify FIAViewport exact pixel lock between <video> and <svg viewBox> across 1x/2x/3x viewZoom & 0/90/180/270 deg!
  {
    const VP = require('../docs/vendor/fia/js/fia-viewport.js');
    const OV = require('../docs/vendor/fia/js/fia-overlay.js');

    // Phone portrait raw 960x1280 inside landscape 360x240 stage across viewZoom = 1, 2, 3
    for (const z of [1.0, 2.0, 3.0]) {
      const m = VP.computeViewportMapping({
        rawW: 960, rawH: 1280, rotation: 0, flipH: false, flipV: false,
        containerW: 360, containerH: 240, viewZoom: z, cameraZoom: 1.0
      });
      assert.equal(m.valid, true);
      // Verify arbitrary raw pixel (px, py) lands at IDENTICAL CSS coordinate in <video> and <svg viewBox>
      for (const [px, py] of [[480, 640], [342, 490], [618, 790], [100, 300]]) {
        const vidCssX = 0.5 * m.containerW + (px - 0.5 * m.orientedW) * m.cssPxPerRawPx;
        const vidCssY = 0.5 * m.containerH + (py - 0.5 * m.orientedH) * m.cssPxPerRawPx;
        const svgCssX = ((px - m.viewBox.x) / m.viewBox.width) * m.containerW;
        const svgCssY = ((py - m.viewBox.y) / m.viewBox.height) * m.containerH;
        assert.ok(Math.abs(vidCssX - svgCssX) < 1e-6, `X mismatch at z=${z}: ${vidCssX} vs ${svgCssX}`);
        assert.ok(Math.abs(vidCssY - svgCssY) < 1e-6, `Y mismatch at z=${z}: ${vidCssY} vs ${svgCssY}`);
      }
      // Verify 0.37 SmartFiducial guide (355 x 380 raw px centered at 480, 640) fits 100% inside visibleRect at 1x, 2x, AND 3x!
      const guideHalfW = 0.5 * 29 * (0.37 * 960 / 29); // 177.6 px
      const guideHalfH = 0.5 * 31 * (0.37 * 960 / 29); // 189.8 px
      assert.ok(480 - guideHalfW >= m.visibleRect.x && 480 + guideHalfW <= m.visibleRect.x + m.visibleRect.width,
        `Fiducial guide X must fit inside visible viewport at ${z}x`);
      assert.ok(640 - guideHalfH >= m.visibleRect.y && 640 + guideHalfH <= m.visibleRect.y + m.visibleRect.height,
        `Fiducial guide Y must fit inside visible viewport at ${z}x`);

      // Verify FIAOverlay emits matching viewBox + preserveAspectRatio="none" + crisp zoomed strokes
      const svgStr = OV.overlaysToSVGString(
        [{ kind: 'rect', coords: [302, 450, 355, 380], color: '#ef4444', stroke_width: 3, dashed: true }],
        960, 1280, { viewport: m }
      );
      assert.ok(svgStr.includes('preserveAspectRatio="none"'));
      assert.ok(svgStr.includes('data-natural-width="960"'));
    }

    // Verify 90 deg rotation swaps oriented dimensions cleanly (1280x960 -> 960x1280)
    const m90 = VP.computeViewportMapping({
      rawW: 1280, rawH: 960, rotation: 90, flipH: false, flipV: false,
      containerW: 400, containerH: 300, viewZoom: 1.5
    });
    assert.equal(m90.orientedW, 960);
    assert.equal(m90.orientedH, 1280);
    assert.ok(Math.abs(m90.viewBox.width / m90.viewBox.height - 400 / 300) < 1e-6);
  }

  assert.equal(HK.matchesHotkey({ code: 'Space', key: ' ', shiftKey: true, ctrlKey: false, altKey: false, metaKey: false }, HK.DEFAULT_HOTKEY), true);
  console.log(`[PASS] Chrome-Ext-LFAPhoneCapture full suite passed! (QR v${QR.encodeMatrix('https://example.com/?r=fia-1234567890abcdef#k=1234567890123456789012').version}, AES-GCM E2E OK, Portrait C-below-T OK, SmartFiducial preset OK, Phone WASM -> P2P -> PC TSV: C=${received.packet.data.control.signal.toFixed(1)}, T_A=${received.packet.data.lines[0].signal.toFixed(1)}, cols=${row.cols.length})`);
}
