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
    document.getElementById('t-name-box'),
    document.querySelector('#t-name-box input'),
    document.querySelector('input[aria-label*="Name box" i]'),
    document.querySelector('input.waffle-name-box'),
    document.querySelector('.waffle-name-box input'),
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

  // Do not interrupt if the user is actively typing in a visible cell editor or formula bar
  const activeEl = document.activeElement;
  if (activeEl) {
    const id = (activeEl.id || '').toLowerCase();
    if (id.includes('formula')) return { inserted: false, reason: 'editing_formula' };
    if (activeEl.classList && activeEl.classList.contains('cell-input')) {
      const r = activeEl.getBoundingClientRect();
      if (r.left > -100 && r.top > -100 && (activeEl.textContent || '').length > 0) {
        return { inserted: false, reason: 'editing_cell' };
      }
    }
  }

  const iframe = document.querySelector('iframe.docs-texteventtarget-iframe');
  const win = (iframe && iframe.contentWindow) ? iframe.contentWindow : window;
  const doc = (iframe && iframe.contentDocument) ? iframe.contentDocument : document;
  const target =
    (doc && doc.querySelector('[contenteditable="true"]')) ||
    (doc && doc.body) ||
    document.querySelector('.cell-input') ||
    document.activeElement;

  if (!target) {
    return { inserted: false, reason: 'no_target' };
  }

  const startCell = readNameBox();

  try {
    try { target.focus({ preventScroll: true }); } catch (_) {}

    const DT = win.DataTransfer || window.DataTransfer;
    const CE = win.ClipboardEvent || window.ClipboardEvent;
    const KE = win.KeyboardEvent || window.KeyboardEvent;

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

    await new Promise((r) => setTimeout(r, 180));
    const afterPasteCell = readNameBox();
    const rangeExpanded = Boolean(afterPasteCell && afterPasteCell.includes(':'));
    const cellChanged = Boolean(afterPasteCell && startCell && afterPasteCell !== startCell);
    const inserted = pasteHandled || rangeExpanded || cellChanged;

    let nextCell = afterPasteCell || startCell;
    if (inserted && autoAdvance) {
      const fireArrowDown = (el) => {
        for (const evType of ['keydown', 'keyup']) {
          const kev = new KE(evType, {
            key: 'ArrowDown',
            code: 'ArrowDown',
            keyCode: 40,
            which: 40,
            bubbles: true,
            cancelable: true,
            view: win
          });
          try { Object.defineProperty(kev, 'keyCode', { value: 40 }); } catch (_) {}
          try { Object.defineProperty(kev, 'which', { value: 40 }); } catch (_) {}
          el.dispatchEvent(kev);
        }
      };

      fireArrowDown(target);
      await new Promise((r) => setTimeout(r, 110));
      nextCell = readNameBox() || nextCell;

      if (nextCell === afterPasteCell && document.activeElement && document.activeElement !== target) {
        fireArrowDown(document.activeElement);
        await new Promise((r) => setTimeout(r, 100));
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

async function fetchGoogleSheetRowViaServiceWorker(cursor) {
  const { baseUrl, gid, rowNum, cellRef } = cursor;

  // Primary: direct authenticated TSV export (service worker with host_permissions follows
  // Google's 307 redirect to googleusercontent.com cleanly with zero CORS or gviz type mangling!)
  try {
    const tsvUrl = `${baseUrl}/export?format=tsv&gid=${encodeURIComponent(gid)}`;
    const res = await fetch(tsvUrl, { credentials: 'include', cache: 'no-store', redirect: 'follow' });
    if (res.ok) {
      const text = await res.text();
      if (text && !/^\s*<!doctype html/i.test(text) && !/^\s*<html/i.test(text)) {
        const lines = text.split(/\r?\n/);
        const rowLine = lines[rowNum - 1];
        if (rowLine === undefined) {
          return { ok: false, reason: 'empty_row', error: `Row ${rowNum} is empty in Google Sheets (wait 1 s after pasting if just added).` };
        }
        const rowCols = rowLine.split('\t');
        const looksHeader = (cols) => cols.some((c) => /^(T_Peak|C_Peak|px_0|CaptureID)$/i.test(String(c || '').trim()));
        let headerCols = null;
        for (let i = 0; i < Math.min(5, lines.length); i++) {
          const cols = lines[i].split('\t');
          if (looksHeader(cols)) {
            headerCols = cols;
            break;
          }
        }
        if (!headerCols && lines.length > 0) headerCols = lines[0].split('\t');
        return {
          ok: true,
          source: 'google_sheets_tsv',
          rowNum,
          cellRef,
          headerCols,
          rowCols
        };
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
      return { ok: false, reason: 'fetch_failed', error: `Google Sheets read returned HTTP ${rowRes.status}` };
    }
    const [headerCsv, rowCsv] = await Promise.all([hdrRes.text(), rowRes.text()]);
    if (/^\s*<!doctype html/i.test(rowCsv) || /^\s*<html/i.test(rowCsv)) {
      return { ok: false, reason: 'auth_html', error: 'Google Sheets session requires login or select full row + Cmd+C.' };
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
    return { ok: false, reason: 'network_error', error: err.message || String(err) };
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

  if (msg.type === 'FIA_READ_ACTIVE_SHEET_ROW') {
    chrome.tabs.query({ active: true, currentWindow: true }, async (tabs) => {
      const tab = tabs && tabs[0];
      if (!tab || !tab.id) {
        sendResponse({ ok: false, reason: 'no_active_tab' });
        return;
      }
      const cursor = await getGoogleSheetCursor(tab.id);
      if (!cursor || !cursor.ok) {
        sendResponse(cursor || { ok: false, reason: 'no_cursor' });
        return;
      }
      const rowData = await fetchGoogleSheetRowViaServiceWorker(cursor);
      sendResponse(rowData);
    });
    return true;
  }

  if (msg.type === 'FIA_TOAST_TO_TAB' || msg.type === 'FIA_CLIPBOARD_AND_TOAST_TO_TAB') {
    const handleTab = async (tabId) => {
      if (!tabId) {
        sendResponse({ ok: false, inserted: false });
        return;
      }
      let insertRes = { inserted: false };
      if (msg.type === 'FIA_CLIPBOARD_AND_TOAST_TO_TAB' && msg.autoInsert && msg.tsv) {
        insertRes = await runMainWorldAutoInsert(tabId, msg.tsv, msg.html || '', Boolean(msg.autoAdvance));
      }
      const toastText = insertRes.inserted
        ? `✓ Inserted at ${insertRes.startCell || 'sheet'}${insertRes.nextCell && insertRes.nextCell !== insertRes.startCell ? ' → ' + insertRes.nextCell : ''} (also copied)`
        : (msg.text || '');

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
    };

    if (msg.tabId) {
      handleTab(msg.tabId);
    } else {
      chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
        if (tabs && tabs[0]) handleTab(tabs[0].id);
        else sendResponse({ ok: false, inserted: false });
      });
    }
    return true;
  }
});
