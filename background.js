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

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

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

  const readFormulaText = () => {
    const el =
      document.querySelector('#t-formula-bar-input .cell-input') ||
      document.getElementById('t-formula-bar-input');
    return el ? String(el.textContent || '') : '';
  };

  const findVisibleCellInput = () => {
    const inputs = document.querySelectorAll('.cell-input');
    for (const el of inputs) {
      if (el.closest && el.closest('#t-formula-bar-input')) continue;
      const st = window.getComputedStyle(el);
      if (st.display === 'none' || st.visibility === 'hidden' || st.opacity === '0') continue;
      const r = el.getBoundingClientRect();
      if (r.left > -100 && r.top > -100 && r.width > 10 && r.height > 10) {
        return el;
      }
    }
    return null;
  };

  // Do not interrupt if the user is actively typing in the formula bar or a non-empty cell editor
  const activeEl = document.activeElement;
  if (activeEl) {
    const id = (activeEl.id || '').toLowerCase();
    if (id.includes('formula') || (activeEl.closest && activeEl.closest('#t-formula-bar-input'))) {
      return { inserted: false, reason: 'editing_formula' };
    }
  }

  const iframe = document.querySelector('iframe.docs-texteventtarget-iframe');
  const win = (iframe && iframe.contentWindow) ? iframe.contentWindow : window;
  const doc = (iframe && iframe.contentDocument) ? iframe.contentDocument : document;
  const target =
    (doc && doc.querySelector('[contenteditable="true"]')) ||
    (doc && doc.body) ||
    document.activeElement;

  if (!target) {
    return { inserted: false, reason: 'no_target' };
  }

  const DT = win.DataTransfer || window.DataTransfer;
  const CE = win.ClipboardEvent || window.ClipboardEvent;
  const KE = win.KeyboardEvent || window.KeyboardEvent;

  const fireKey = (el, key, code, keyCode, mods) => {
    const m = mods || {};
    const elWin = (el && el.ownerDocument && el.ownerDocument.defaultView) ? el.ownerDocument.defaultView : win;
    const K = elWin.KeyboardEvent || KE;
    for (const evType of ['keydown', 'keyup']) {
      const kev = new K(evType, {
        key,
        code,
        keyCode,
        which: keyCode,
        ctrlKey: Boolean(m.ctrlKey),
        metaKey: Boolean(m.metaKey),
        shiftKey: Boolean(m.shiftKey),
        bubbles: true,
        cancelable: true,
        view: elWin
      });
      try { Object.defineProperty(kev, 'keyCode', { value: keyCode }); } catch (_) {}
      try { Object.defineProperty(kev, 'which', { value: keyCode }); } catch (_) {}
      el.dispatchEvent(kev);
    }
  };

  // If a cell editor is open onscreen: abort if user typed text; exit via Escape if empty so
  // pasting multi-column TSV never collapses into a single cell!
  const openEditor = findVisibleCellInput();
  if (openEditor) {
    if ((openEditor.textContent || '').trim().length > 0) {
      return { inserted: false, reason: 'editing_cell' };
    }
    fireKey(openEditor, 'Escape', 'Escape', 27);
    await sleep(60);
  }

  const startCell = readNameBox();
  const cols = String(tsv || '').split('\t');
  const isMultiCol = cols.length > 1;
  const firstCol = cols[0] || '';
  const idCol = cols[6] || cols[1] || '';

  const looksCollapsedIntoOneCell = (txt) => {
    if (!isMultiCol || !txt) return false;
    if (txt.includes('\t')) return true;
    if (txt.length >= 40 && firstCol && txt.startsWith(firstCol) && idCol && txt.includes(idCol)) return true;
    return false;
  };

  const focusPasteTarget = async () => {
    try { if (iframe && iframe.focus) iframe.focus({ preventScroll: true }); } catch (_) {}
    try { target.focus({ preventScroll: true }); } catch (_) {}
    // Clear any stale text left inside the hidden docs-texteventtarget-iframe sink
    if (iframe && target && target.ownerDocument === doc && target.textContent) {
      try { target.textContent = ''; } catch (_) {}
    }
    await sleep(40);
  };

  const dispatchPasteAndPoll = async () => {
    await focusPasteTarget();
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

    let afterCell = readNameBox();
    for (let i = 0; i < 12; i++) {
      await sleep(35);
      afterCell = readNameBox();
      if (isMultiCol && afterCell && afterCell.includes(':')) break;
      if (!isMultiCol && afterCell && startCell && afterCell !== startCell) break;
    }
    return { pasteHandled, afterCell };
  };

  try {
    let { pasteHandled, afterCell: afterPasteCell } = await dispatchPasteAndPoll();
    let rangeExpanded = Boolean(afterPasteCell && afterPasteCell.includes(':'));
    let cellChanged = Boolean(afterPasteCell && startCell && afterPasteCell !== startCell);

    // Self-heal guard: if a multi-column TSV collapsed into ONE cell instead of expanding A#:HT#,
    // cancel/undo that single-cell blob, restore Grid Navigation Mode, and retry cleanly once!
    if (isMultiCol && !rangeExpanded) {
      const edAfter = findVisibleCellInput();
      const edTxt = edAfter ? String(edAfter.textContent || '') : '';
      const fTxt = readFormulaText();
      if (looksCollapsedIntoOneCell(edTxt) || looksCollapsedIntoOneCell(fTxt)) {
        if (edAfter) {
          fireKey(edAfter, 'Escape', 'Escape', 27);
          await sleep(70);
        }
        if (looksCollapsedIntoOneCell(readFormulaText())) {
          await focusPasteTarget();
          const isMac = /mac/i.test(navigator.platform || navigator.userAgent || '');
          fireKey(target, 'z', 'KeyZ', 90, isMac ? { metaKey: true } : { ctrlKey: true });
          await sleep(140);
        }
        const retry = await dispatchPasteAndPoll();
        pasteHandled = retry.pasteHandled;
        afterPasteCell = retry.afterCell;
        rangeExpanded = Boolean(afterPasteCell && afterPasteCell.includes(':'));
        cellChanged = Boolean(afterPasteCell && startCell && afterPasteCell !== startCell);

        // If retry STILL collapsed into one cell, undo it cleanly and refuse to advance!
        if (!rangeExpanded) {
          const ed2 = findVisibleCellInput();
          if (ed2 && looksCollapsedIntoOneCell(String(ed2.textContent || ''))) {
            fireKey(ed2, 'Escape', 'Escape', 27);
            await sleep(50);
          }
          if (looksCollapsedIntoOneCell(readFormulaText())) {
            await focusPasteTarget();
            const isMac = /mac/i.test(navigator.platform || navigator.userAgent || '');
            fireKey(target, 'z', 'KeyZ', 90, isMac ? { metaKey: true } : { ctrlKey: true });
          }
          return { inserted: false, reason: 'single_cell_prevented', startCell, afterPasteCell };
        }
      }
    }

    // For multi-column rows, require actual horizontal range expansion (or single-col confirmation)
    const inserted = isMultiCol
      ? rangeExpanded
      : (pasteHandled || cellChanged);

    let nextCell = afterPasteCell || startCell;
    if (inserted && autoAdvance) {
      fireKey(target, 'ArrowDown', 'ArrowDown', 40);
      for (let i = 0; i < 6; i++) {
        await sleep(35);
        nextCell = readNameBox() || nextCell;
        if (nextCell && nextCell !== afterPasteCell && !nextCell.includes(':')) break;
      }

      if (nextCell === afterPasteCell || (nextCell && nextCell.includes(':'))) {
        await focusPasteTarget();
        fireKey(target, 'ArrowDown', 'ArrowDown', 40);
        await sleep(100);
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

      // When auto-insert succeeded, show toast ONLY so content-hotkey never steals focus
      // out of Google Sheets' docs-texteventtarget-iframe with a clipboard fallback!
      const shouldWriteInTab = (msg.type === 'FIA_CLIPBOARD_AND_TOAST_TO_TAB') && !insertRes.inserted;
      const payload = {
        type: shouldWriteInTab ? 'FIA_WRITE_CLIPBOARD_AND_TOAST' : 'FIA_SHOW_TOAST',
        ok: Boolean(msg.ok),
        text: toastText,
        tsv: shouldWriteInTab ? (msg.tsv || '') : '',
        html: shouldWriteInTab ? (msg.html || '') : ''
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
