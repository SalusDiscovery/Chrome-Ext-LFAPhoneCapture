/**
 * background.js — Manifest V3 Service Worker for Chrome-Ext-LFAPhoneCapture.
 *
 * 1. Opens Side Panel on toolbar click.
 * 2. Relays PC-side capture hotkeys to Side Panel -> phone.
 * 3. Runs MAIN-world auto-insert + auto-advance directly into Google Sheets'
 *    `docs-texteventtarget-iframe` (bypassing Chrome's Isolated-World DataTransfer block!)
 *    while also writing to the clipboard & showing a corner toast.
 * 4. Reads the currently selected row from Google Sheets via `chrome.scripting` +
 *    authenticated `/export?format=tsv` for 1-click "Plot Sheet Row".
 */
'use strict';

if (chrome.sidePanel && chrome.sidePanel.setPanelBehavior) {
  chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {});
}

function forwardToSidePanel(payload) {
  chrome.runtime.sendMessage(payload).catch(() => {});
}

/**
 * Injected into Google Sheets to read the active cell from Name Box + URL
 * (works even on already-open Google Sheets tabs without needing a tab reload!).
 */
function injectedReadGoogleSheetCursor() {
  if (location.hostname !== 'docs.google.com') {
    return { ok: false, reason: 'not_google_sheets' };
  }
  const pathMatch = /^(\/spreadsheets(?:\/u\/\d+)?\/d\/[^/]+)/.exec(location.pathname);
  if (!pathMatch) {
    return { ok: false, reason: 'not_google_sheets' };
  }
  const els = [
    document.querySelector('#t-name-box input'),
    document.querySelector('input.waffle-name-box'),
    document.querySelector('.waffle-name-box input'),
    document.querySelector('input[aria-label*="Name box" i]'),
    document.getElementById('t-name-box'),
    document.querySelector('.waffle-name-box')
  ];
  let cellRef = '';
  for (const el of els) {
    if (!el) continue;
    const v = String((typeof el.value === 'string' && el.value) ? el.value : (el.textContent || '')).trim();
    if (v && /\d+/.test(v)) {
      cellRef = v;
      break;
    }
  }
  const rowMatch = /(\d+)/.exec(cellRef);
  if (!rowMatch) {
    return { ok: false, reason: 'no_cell_selected', error: 'Click any cell in a data row in Google Sheets first.' };
  }
  const rowNum = parseInt(rowMatch[1], 10);
  const gidMatch = /[?#&]gid=(\d+)/.exec(`${location.hash}&${location.search}`);
  const gid = gidMatch ? gidMatch[1] : '0';
  return {
    ok: true,
    rowNum,
    cellRef,
    baseUrl: `${location.origin}${pathMatch[1]}`,
    gid
  };
}

/**
 * Executed directly inside Google Sheets' MAIN JS world via chrome.scripting.executeScript
 * so DataTransfer/ClipboardEvent cross zero Isolated-World boundaries and Google Sheets'
 * Closure paste + keyboard handlers receive the exact HTML/TSV table and ArrowDown keyCode!
 */
async function mainWorldAutoInsertSheets(tsv, html, autoAdvance) {
  if (location.hostname !== 'docs.google.com' || !/\/spreadsheets/.test(location.pathname)) {
    return { inserted: false, reason: 'not_google_sheets' };
  }

  const readNameBox = () => {
    const els = [
      document.getElementById('t-name-box'),
      document.querySelector('#t-name-box input'),
      document.querySelector('input[aria-label*="Name box" i]'),
      document.querySelector('.waffle-name-box input')
    ];
    for (const el of els) {
      if (!el) continue;
      const v = String((typeof el.value === 'string' && el.value) ? el.value : (el.textContent || '')).trim();
      if (v) return v;
    }
    return '';
  };

  // Unthrottled yield when tab is hidden/backgrounded, normal short wait when visible
  const pause = (ms) => {
    if (document.hidden) {
      return new Promise((resolve) => {
        try {
          const mc = new MessageChannel();
          mc.port1.onmessage = () => {
            try { mc.port1.close(); mc.port2.close(); } catch (_) {}
            resolve();
          };
          mc.port2.postMessage(0);
        } catch (_) {
          setTimeout(resolve, 0);
        }
      });
    }
    return new Promise((r) => setTimeout(r, ms));
  };

  // Do not interrupt if the user is actively typing in the formula bar or a visible non-empty cell editor
  const activeEl = document.activeElement;
  if (activeEl) {
    const id = (activeEl.id || '').toLowerCase();
    const inFormula = id.includes('formula') || Boolean(activeEl.closest && activeEl.closest('#t-formula-bar-input'));
    if (inFormula && (activeEl.textContent || '').trim().length > 0) {
      return { inserted: false, reason: 'editing_formula' };
    }
    if (!inFormula && activeEl.classList && activeEl.classList.contains('cell-input')) {
      const r = activeEl.getBoundingClientRect();
      if (r.left > -100 && r.top > -100 && (activeEl.textContent || '').length > 0) {
        return { inserted: false, reason: 'editing_cell' };
      }
    }
  }

  const iframe = document.querySelector('iframe.docs-texteventtarget-iframe');
  const win = (iframe && iframe.contentWindow) ? iframe.contentWindow : window;
  const doc = (iframe && iframe.contentDocument) ? iframe.contentDocument : document;
  // Never fall back to document.querySelector('.cell-input') — the first .cell-input in Google Sheets
  // is #t-formula-bar-input (the formula entry bar at the top of the sheet!).
  const target =
    (doc && doc.querySelector('[contenteditable="true"]')) ||
    (doc && doc.body) ||
    ((activeEl && !(activeEl.closest && activeEl.closest('#t-formula-bar-input'))) ? activeEl : null);

  if (!target) {
    return { inserted: false, reason: 'no_target' };
  }

  const startCell = readNameBox();

  try {
    const DT = win.DataTransfer || window.DataTransfer;
    const CE = win.ClipboardEvent || window.ClipboardEvent;
    const KE = win.KeyboardEvent || window.KeyboardEvent;

    const fireKey = (el, key, code, keyCode) => {
      if (!el) return;
      const elWin = (el.ownerDocument && el.ownerDocument.defaultView) ? el.ownerDocument.defaultView : win;
      const K = elWin.KeyboardEvent || KE;
      for (const evType of ['keydown', 'keyup']) {
        const kev = new K(evType, {
          key,
          code,
          keyCode,
          which: keyCode,
          bubbles: true,
          cancelable: true,
          view: elWin
        });
        try { Object.defineProperty(kev, 'keyCode', { value: keyCode }); } catch (_) {}
        try { Object.defineProperty(kev, 'which', { value: keyCode }); } catch (_) {}
        el.dispatchEvent(kev);
      }
    };

    // Ensure Google Sheets is NOT "double-clicked" into Cell Edit Mode before pasting:
    // Escape cleanly exits an open/empty cell editor back to normal cell selection (and is a
    // harmless no-op when already in normal Grid Navigation Mode).
    if (activeEl && activeEl.classList && activeEl.classList.contains('cell-input')) {
      fireKey(activeEl, 'Escape', 'Escape', 27);
    }
    fireKey(target, 'Escape', 'Escape', 27);
    await pause(40);

    try { target.focus({ preventScroll: true }); } catch (_) {}

    const dt = new DT();
    if (html) dt.setData('text/html', html);
    dt.setData('text/plain', tsv);

    const pasteEv = new CE('paste', {
      bubbles: true,
      cancelable: true,
      clipboardData: dt
    });
    if (!pasteEv.clipboardData || !pasteEv.clipboardData.getData('text/plain')) {
      try { Object.defineProperty(pasteEv, 'clipboardData', { value: dt }); } catch (_) {}
    }

    target.dispatchEvent(pasteEv);
    const pasteHandled = Boolean(pasteEv.defaultPrevented);

    // Always allow a real wall-clock settle window after paste (avoid firing ArrowDown 0.1 ms
    // before Sheets finishes committing the pasted row when Chrome is backgrounded on Windows/Mac)
    await new Promise((r) => setTimeout(r, 180));
    const afterPasteCell = readNameBox();
    const rangeExpanded = Boolean(afterPasteCell && afterPasteCell.includes(':'));
    const cellChanged = Boolean(afterPasteCell && startCell && afterPasteCell !== startCell);
    const inserted = pasteHandled || rangeExpanded || cellChanged;

    let nextCell = afterPasteCell || startCell;
    if (inserted && autoAdvance) {
      // When Chrome is in the foreground, Google Sheets can leave focus in the formula bar
      // right after pasting a row. Pressing Escape exits the formula bar back to normal cell
      // selection (harmless no-op if already on the grid), allowing ArrowDown to advance cleanly!
      const curActive = document.activeElement;
      if (curActive && curActive !== target) {
        fireKey(curActive, 'Escape', 'Escape', 27);
      }
      const formulaInput = document.querySelector('#t-formula-bar-input .cell-input') || document.getElementById('t-formula-bar-input');
      if (formulaInput && formulaInput !== curActive && formulaInput !== target) {
        fireKey(formulaInput, 'Escape', 'Escape', 27);
      }
      fireKey(target, 'Escape', 'Escape', 27);
      await pause(60);

      if (doc && doc.activeElement !== target) {
        try { target.focus({ preventScroll: true }); } catch (_) {}
      }
      fireKey(target, 'ArrowDown', 'ArrowDown', 40);
      await pause(120);
      nextCell = readNameBox() || nextCell;

      if (nextCell === afterPasteCell || (nextCell && nextCell.includes(':'))) {
        const curActive2 = document.activeElement;
        if (curActive2 && curActive2 !== target) {
          fireKey(curActive2, 'Escape', 'Escape', 27);
          await pause(50);
        }
        try { target.focus({ preventScroll: true }); } catch (_) {}
        fireKey(target, 'ArrowDown', 'ArrowDown', 40);
        await pause(110);
        nextCell = readNameBox() || nextCell;
      }
    }

    return { inserted, pasteHandled, startCell, afterPasteCell, nextCell };
  } catch (err) {
    return { inserted: false, reason: err && err.message ? err.message : 'main_world_error' };
  }
}

async function runMainWorldAutoInsert(tabId, tsv, html, autoAdvance) {
  if (!chrome.scripting || !chrome.scripting.executeScript || !tabId) {
    return { inserted: false, reason: 'no_scripting_api' };
  }
  try {
    const results = await chrome.scripting.executeScript({
      target: { tabId, frameIds: [0] },
      world: 'MAIN',
      func: mainWorldAutoInsertSheets,
      args: [tsv, html, Boolean(autoAdvance)]
    });
    return (results && results[0] && results[0].result) ? results[0].result : { inserted: false };
  } catch (err) {
    return { inserted: false, reason: err && err.message ? err.message : 'execute_failed' };
  }
}

async function getGoogleSheetCursor(tabId) {
  if (chrome.scripting && chrome.scripting.executeScript && tabId) {
    try {
      const results = await chrome.scripting.executeScript({
        target: { tabId, frameIds: [0] },
        func: injectedReadGoogleSheetCursor
      });
      if (results && results[0] && results[0].result) {
        return results[0].result;
      }
    } catch (_) {}
  }
  return new Promise((resolve) => {
    chrome.tabs.sendMessage(tabId, { type: 'FIA_GET_SHEET_CURSOR' }, { frameId: 0 }, (cursor) => {
      if (chrome.runtime.lastError || !cursor) {
        resolve({ ok: false, reason: 'no_content_script' });
      } else {
        resolve(cursor);
      }
    });
  });
}

// Short-lived TSV cache per Google Sheet tab so moving up/down rows plots instantaneously
// without redundant network fetches; automatically cleared right after every capture insert!
const sheetTsvCache = new Map();

function buildRowResponseFromLines(lines, cursor) {
  const { rowNum, cellRef } = cursor;
  const looksHeader = (cols) => cols.some((c) => /^(T_Peak|C_Peak|px_0|DeviceID|CaptureID|Vector_Marker|Profile_Vector)$/i.test(String(c || '').trim()));
  let headerCols = null;
  let headerRowIdx = -1;
  for (let i = 0; i < Math.min(25, lines.length); i++) {
    const cols = lines[i].split('\t');
    if (looksHeader(cols)) {
      headerCols = cols;
      headerRowIdx = i;
      break;
    }
  }

  const rowLine = lines[rowNum - 1];
  if (rowLine === undefined || !rowLine.replace(/\t/g, '').trim()) {
    return {
      ok: false,
      reason: 'empty_row',
      rowNum,
      cellRef,
      error: `Row ${rowNum} is empty.`
    };
  }
  const rowCols = rowLine.split('\t');
  if (rowNum - 1 === headerRowIdx || looksHeader(rowCols)) {
    return {
      ok: false,
      reason: 'header_row',
      rowNum,
      cellRef,
      error: `Row ${rowNum} is the header row.`
    };
  }
  return {
    ok: true,
    source: 'google_sheets_tsv',
    rowNum,
    cellRef,
    headerCols,
    rowCols
  };
}

async function fetchGoogleSheetRowViaServiceWorker(cursor, opts) {
  const { baseUrl, gid, rowNum, cellRef } = cursor;
  const forceRefresh = Boolean(opts && opts.forceRefresh);
  const cacheKey = `${baseUrl}|${gid}`;
  const now = Date.now();
  const cached = sheetTsvCache.get(cacheKey);

  if (!forceRefresh && cached) {
    const age = now - cached.fetchedAt;
    const withinRows = rowNum <= cached.lines.length;
    if ((withinRows && age < 8000) || (!withinRows && age < 2500)) {
      return buildRowResponseFromLines(cached.lines, cursor);
    }
  }

  // Primary: direct authenticated TSV export (service worker with host_permissions follows
  // Google's 307 redirect to googleusercontent.com cleanly with zero CORS or gviz type mangling!)
  try {
    const tsvUrl = `${baseUrl}/export?format=tsv&gid=${encodeURIComponent(gid)}`;
    const res = await fetch(tsvUrl, { credentials: 'include', cache: 'no-store', redirect: 'follow' });
    if (res.ok) {
      const text = await res.text();
      if (text && !/^\s*<!doctype html/i.test(text) && !/^\s*<html/i.test(text)) {
        const lines = text.split(/\r?\n/);
        sheetTsvCache.set(cacheKey, { fetchedAt: Date.now(), lines });
        return buildRowResponseFromLines(lines, cursor);
      }
    }
  } catch (_) {}

  // Fallback: single-row gviz/tq CSV fetches
  try {
    const base = `${baseUrl}/gviz/tq?tqx=out:csv&headers=0&gid=${encodeURIComponent(gid)}`;
    const [hdrRes, rowRes] = await Promise.all([
      fetch(`${base}&range=1:1`, { credentials: 'include', cache: 'no-store' }),
      fetch(`${base}&range=${rowNum}:${rowNum}`, { credentials: 'include', cache: 'no-store' })
    ]);
    if (!hdrRes.ok || !rowRes.ok) {
      return { ok: false, reason: 'fetch_failed', rowNum, cellRef, error: `Google Sheets read returned HTTP ${rowRes.status}` };
    }
    const [headerCsv, rowCsv] = await Promise.all([hdrRes.text(), rowRes.text()]);
    if (/^\s*<!doctype html/i.test(rowCsv) || /^\s*<html/i.test(rowCsv)) {
      return { ok: false, reason: 'auth_html', rowNum, cellRef, error: 'Google Sheets session requires login or select full row + Cmd+C.' };
    }
    return {
      ok: true,
      source: 'google_sheets_gviz',
      rowNum,
      cellRef,
      headerCsv,
      rowCsv
    };
  } catch (err) {
    return { ok: false, reason: 'network_error', rowNum, cellRef, error: err.message || String(err) };
  }
}

chrome.commands.onCommand.addListener((command) => {
  if (command === 'capture-row') {
    chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
      const tabId = tabs && tabs[0] ? tabs[0].id : null;
      forwardToSidePanel({
        type: 'FIA_CAPTURE_TRIGGER',
        source: 'chrome_command',
        tabId
      });
    });
  }
});

/**
 * Locate the best target Google Sheets tab across ALL Chrome windows — works seamlessly
 * even when Chrome is in the background behind another app or on another display!
 */
async function findTargetTab(preferredTabId, preferGoogleSheets) {
  const isSheetsUrl = (u) => typeof u === 'string' && /^https:\/\/docs\.google\.com\/spreadsheets\//i.test(u);
  if (preferredTabId) {
    try {
      const t = await chrome.tabs.get(preferredTabId);
      if (t && t.id && (!preferGoogleSheets || isSheetsUrl(t.url))) return t.id;
    } catch (_) {}
  }

  // 1. Active tab in last-focused Chrome window (if it's Google Sheets)
  try {
    const activeLast = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    if (activeLast && activeLast[0] && isSheetsUrl(activeLast[0].url)) {
      return activeLast[0].id;
    }
  } catch (_) {}

  // 2. Any open Google Sheets tab across ALL Chrome windows (prefer active, then most recently accessed)
  if (preferGoogleSheets) {
    try {
      const sheetsTabs = await chrome.tabs.query({ url: 'https://docs.google.com/spreadsheets/*' });
      if (sheetsTabs && sheetsTabs.length > 0) {
        sheetsTabs.sort((a, b) => {
          if (Boolean(b.active) !== Boolean(a.active)) return b.active ? 1 : -1;
          return (b.lastAccessed || 0) - (a.lastAccessed || 0);
        });
        return sheetsTabs[0].id;
      }
    } catch (_) {}
  }

  // 3. Fallback: active tab in last-focused window
  try {
    const fallback = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    if (fallback && fallback[0]) return fallback[0].id;
  } catch (_) {}
  try {
    const anyActive = await chrome.tabs.query({ active: true });
    if (anyActive && anyActive[0]) return anyActive[0].id;
  } catch (_) {}
  return null;
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || !msg.type) return;

  if (msg.type === 'FIA_CAPTURE_TRIGGER') {
    const tabId = (sender && sender.tab) ? sender.tab.id : (msg.tabId || null);
    forwardToSidePanel({
      type: 'FIA_CAPTURE_TRIGGER',
      source: msg.source || 'content_hotkey',
      tabId
    });
    sendResponse({ relayed: true });
    return;
  }

  if (msg.type === 'FIA_SHEET_CURSOR_CHANGED' && msg.cursor && msg.cursor.ok) {
    (async () => {
      const rowData = await fetchGoogleSheetRowViaServiceWorker(msg.cursor, { forceRefresh: false });
      forwardToSidePanel({
        type: 'FIA_SHEET_ROW_UPDATED',
        rowData
      });
    })();
    sendResponse({ ok: true });
    return;
  }

  if (msg.type === 'FIA_POLL_ACTIVE_SHEET_CURSOR') {
    (async () => {
      const tabId = await findTargetTab(msg.tabId || null, true);
      if (!tabId) {
        sendResponse({ ok: false, reason: 'no_active_tab' });
        return;
      }
      const cursor = await getGoogleSheetCursor(tabId);
      if (!cursor || !cursor.ok) {
        sendResponse(cursor || { ok: false, reason: 'no_cursor' });
        return;
      }
      const cursorKey = `${tabId}|${cursor.baseUrl}|${cursor.gid}|${cursor.rowNum}`;
      if (msg.lastKey && msg.lastKey === cursorKey) {
        sendResponse({ ok: true, unchanged: true, cursorKey, cursor });
        return;
      }
      const rowData = await fetchGoogleSheetRowViaServiceWorker(cursor, { forceRefresh: false });
      sendResponse({ ok: true, unchanged: false, cursorKey, cursor, rowData });
    })();
    return true;
  }

  if (msg.type === 'FIA_READ_ACTIVE_SHEET_ROW') {
    (async () => {
      const tabId = await findTargetTab(msg.tabId || null, true);
      if (!tabId) {
        sendResponse({ ok: false, reason: 'no_active_tab', error: 'No open Google Sheets tab found.' });
        return;
      }
      const cursor = await getGoogleSheetCursor(tabId);
      if (!cursor || !cursor.ok) {
        sendResponse(cursor || { ok: false, reason: 'no_cursor' });
        return;
      }
      const rowData = await fetchGoogleSheetRowViaServiceWorker(cursor, { forceRefresh: Boolean(msg.forceRefresh) });
      sendResponse(rowData);
    })();
    return true;
  }

  if (msg.type === 'FIA_TOAST_TO_TAB' || msg.type === 'FIA_CLIPBOARD_AND_TOAST_TO_TAB') {
    (async () => {
      const wantSheets = (msg.type === 'FIA_CLIPBOARD_AND_TOAST_TO_TAB' && Boolean(msg.autoInsert));
      const tabId = await findTargetTab(msg.tabId || null, wantSheets);
      if (!tabId) {
        sendResponse({ ok: false, inserted: false, reason: 'no_sheets_tab' });
        return;
      }
      let insertRes = { inserted: false };
      if (wantSheets && msg.tsv) {
        insertRes = await runMainWorldAutoInsert(tabId, msg.tsv, msg.html || '', Boolean(msg.autoAdvance));
        if (insertRes.inserted) {
          sheetTsvCache.clear();
        }
      }
      const toastText = insertRes.inserted
        ? `✓ Inserted at ${insertRes.startCell || 'sheet'}${insertRes.nextCell && insertRes.nextCell !== insertRes.startCell ? ' → ' + insertRes.nextCell : ''} (also copied)`
        : (msg.text || '');

      // Always allow content-hotkey to mirror to clipboard via navigator.clipboard.write() ONLY
      // when the tab itself has focus (zero focus theft; <textarea> fallback is disabled on Sheets).
      const payload = {
        type: msg.type === 'FIA_CLIPBOARD_AND_TOAST_TO_TAB' ? 'FIA_WRITE_CLIPBOARD_AND_TOAST' : 'FIA_SHOW_TOAST',
        ok: Boolean(msg.ok),
        text: toastText,
        tsv: msg.tsv || '',
        html: msg.html || ''
      };
      chrome.tabs.sendMessage(tabId, payload, { frameId: 0 }, () => {
        void chrome.runtime.lastError;
        sendResponse({ ok: true, ...insertRes });
      });
    })();
    return true;
  }
});
