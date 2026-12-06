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
      chrome.tabs.sendMessage(tab.id, { type: 'FIA_FETCH_SELECTED_ROW' }, (resp) => {
        if (chrome.runtime.lastError || !resp) {
          sendResponse({ ok: false, reason: 'no_content_script' });
          return;
        }
        sendResponse(resp);
      });
    });
    return true; // Async sendResponse
  }

  if (msg.type === 'FIA_TOAST_TO_TAB' || msg.type === 'FIA_CLIPBOARD_AND_TOAST_TO_TAB') {
    const sendTo = (tabId) => {
      if (!tabId) return;
      chrome.tabs.sendMessage(tabId, {
        type: msg.type === 'FIA_CLIPBOARD_AND_TOAST_TO_TAB' ? 'FIA_WRITE_CLIPBOARD_AND_TOAST' : 'FIA_SHOW_TOAST',
        ok: Boolean(msg.ok),
        text: msg.text || '',
        tsv: msg.tsv || '',
        html: msg.html || ''
      }).catch(() => {});
    };
    if (msg.tabId) {
      sendTo(msg.tabId);
    } else {
      chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
        if (tabs && tabs[0]) sendTo(tabs[0].id);
      });
    }
    sendResponse({ ok: true });
  }
});
