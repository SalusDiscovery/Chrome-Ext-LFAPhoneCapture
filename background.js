/**
 * background.js — Manifest V3 Service Worker for Chrome-Ext-LFAPhoneCapture.
 *
 * 1. Opens Side Panel on toolbar click.
 * 2. Relays PC-side capture hotkeys (Shift+Space / Shift+Enter / Alt+Shift+P) to Side Panel,
 *    which forwards remote capture triggers over P2P to the paired phone.
 * 3. Relays phone-initiated captures from the Side Panel into the active Google Sheets /
 *    Excel Web tab's clipboard + floating corner toast (so phone taps copy reliably to PC clipboard
 *    even while the spreadsheet tab has focus!).
 */
'use strict';

if (chrome.sidePanel && chrome.sidePanel.setPanelBehavior) {
  chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {});
}

function forwardToSidePanel(payload) {
  chrome.runtime.sendMessage(payload).catch(() => {});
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
    chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
      const tab = tabs && tabs[0];
      if (!tab || !tab.id) {
        sendResponse({ ok: false, reason: 'no_active_tab' });
        return;
      }
      chrome.tabs.sendMessage(tab.id, { type: 'FIA_GET_SHEET_CURSOR' }, { frameId: 0 }, (cursor) => {
        if (chrome.runtime.lastError || !cursor) {
          sendResponse({ ok: false, reason: 'no_content_script' });
          return;
        }
        if (!cursor.ok) {
          sendResponse(cursor);
          return;
        }
        fetchGoogleSheetRowViaServiceWorker(cursor).then(sendResponse);
      });
    });
    return true; // Async sendResponse
  }

  if (msg.type === 'FIA_TOAST_TO_TAB' || msg.type === 'FIA_CLIPBOARD_AND_TOAST_TO_TAB') {
    const sendTo = (tabId) => {
      if (!tabId) {
        sendResponse({ ok: false, inserted: false });
        return;
      }
      const payload = {
        type: msg.type === 'FIA_CLIPBOARD_AND_TOAST_TO_TAB' ? 'FIA_WRITE_CLIPBOARD_AND_TOAST' : 'FIA_SHOW_TOAST',
        ok: Boolean(msg.ok),
        text: msg.text || '',
        tsv: msg.tsv || '',
        html: msg.html || '',
        autoInsert: Boolean(msg.autoInsert),
        autoAdvance: Boolean(msg.autoAdvance)
      };
      chrome.tabs.sendMessage(tabId, payload, { frameId: 0 }, (resp) => {
        if (chrome.runtime.lastError || !resp) {
          sendResponse({ ok: true, inserted: false });
          return;
        }
        sendResponse(resp);
      });
    };
    if (msg.tabId) {
      sendTo(msg.tabId);
    } else {
      chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
        if (tabs && tabs[0]) sendTo(tabs[0].id);
        else sendResponse({ ok: false, inserted: false });
      });
    }
    return true; // Async sendResponse so Side Panel gets exact { inserted, startCell, nextCell }!
  }
});
