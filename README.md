# Chrome-Ext-LFAPhoneCapture

Turn any **smartphone** into a real-time, zero-lag **Lateral Flow Assay (LFA)** scanner paired directly to your PC's **Chrome Side Panel** via a single **QR code scan** over local Wi-Fi—pushing exact single-row TSV quantification packets straight to your **PC's clipboard** for **Google Sheets**, **Microsoft Excel for the Web (`.xlsx`)**, or **Desktop Excel**.

---

## Why On-Phone WASM + Peer-to-Peer DataChannel?

Instead of streaming compressed video (which suffers from YUV 4:2:0 chroma loss, motion blur, and Wi-Fi frame drops), the **`~273 KB` `fia` C++17 → WASM engine runs directly on the phone** at 30–60 FPS on raw uncompressed camera frames:

1. **Zero dropped frames & zero viewfinder lag** in your hand while aligning strips.
2. **1-Scan QR Pairing:** The PC Side Panel generates an offline SVG QR code with a 128-bit random session ID and a 128-bit AES-GCM key inside the URL `#k=` fragment (never sent to HTTP servers).
3. **Direct Same-Wi-Fi WebRTC P2P (`RTCDataChannel`):** Once paired, live telemetry (~4 Hz) and full-resolution capture packets (~15–25 KB) fly directly **Phone ↔ PC over local LAN (<15 ms)**.
4. **Automatic University/Hospital Wi-Fi Fallback:** If strict Wi-Fi AP client isolation blocks direct P2P packets, transport seamlessly falls back to end-to-end **AES-GCM encrypted chunked relay** over WebSockets (`ntfy.sh` default, or your own self-hosted `ntfy` URL) so bench work never stalls.
5. **Tap Capture on Phone → PC Clipboard Ready:** Tapping the big thumb button on your phone (or pressing **`Shift+Space`** / **`Shift+Enter`** on your PC!) copies the exact zero-interpolation raw pixel TSV row straight to your **PC's clipboard** with a chime + corner toast on your spreadsheet—just hit **`Cmd+V`, `Down Arrow`**!

---

## Quick Setup (2 Steps)

### Step 1: Load the Chrome Side Panel Extension on Your PC
1. Open `chrome://extensions` in Chrome and enable **Developer mode**.
2. Click **Load unpacked** and select this `Chrome-Ext-LFAPhoneCapture` directory.
3. Open a **Google Sheet** or **Microsoft Excel for the Web (`.xlsx`)** tab and click the **FIA LFA Phone Capture** toolbar icon.

### Step 2: Host `docs/` Over HTTPS for Your Phone (Free, 2 Clicks on GitHub Pages)
Mobile browsers (iOS Safari & Android Chrome) strictly require **HTTPS** to open the phone's rear camera:
1. Push this repository to GitHub.
2. Go to **Repo Settings → Pages → Source: Deploy from a branch → Branch: `main` → Folder: `/docs` → Save**.
3. Copy your GitHub Pages URL (default: `https://salusdiscovery.github.io/Chrome-Ext-LFAPhoneCapture/`) into **Settings → Hosted HTTPS Phone App URL** inside the Chrome Side Panel.
4. Scan the QR code with your phone camera!

> **Instant Local Testing (Before Enabling GitHub Pages):** Click **`Test in Local Tab`** right under the QR code in the Chrome Side Panel to open the phone app in a local Chrome tab and verify the full QR-URL → WebRTC P2P → Capture → PC Clipboard flow immediately!

---

## Single-Row Spreadsheet Output (Zero Interpolation)

Matches `Chrome-Ext-LFACapture` 1:1—exact raw profile values indexed by integer pixel offset relative to the Control peak (`px_-N ... px_0 ... px_+M`, Test side always negative), paired with exact pixel & mm peak/Warrick-shoulder locations and the **First-Acquisition Smart Span Check**.

---

## Syncing Upstream `C-Library-FastImageAnalysis` Dependencies

```bash
./scripts/sync_fia_deps.sh
```

## Automated Tests

```bash
node tests/test_phone_capture.mjs
```
