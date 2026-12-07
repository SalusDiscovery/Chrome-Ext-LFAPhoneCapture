/**
 * content-hotkey.js — Lightweight capture-phase hotkey listener for
 * Google Sheets & Microsoft Excel for the Web (.xlsx).
 *
 * Runs with all_frames: true so shortcuts work inside Excel Online iframes too.
 * Automatically avoids hijacking keystrokes while the user is actively typing
 * inside a visible cell text editor or formula bar.
 */
(function() {
  'use strict';

  const util = window.FIAHotkeyUtil;
  if (!util) return;

  let activeHotkey = util.DEFAULT_HOTKEY;
  let lastTriggerMs = 0;

  function loadHotkey() {
    if (!chrome || !chrome.storage || !chrome.storage.local) return;
    chrome.storage.local.get([util.STORAGE_KEY], (res) => {
      if (res && res[util.STORAGE_KEY]) {
        activeHotkey = res[util.STORAGE_KEY];
      }
    });
  }

  loadHotkey();
  if (chrome && chrome.storage && chrome.storage.onChanged) {
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area === 'local' && changes[util.STORAGE_KEY] && changes[util.STORAGE_KEY].newValue) {
        activeHotkey = changes[util.STORAGE_KEY].newValue;
      }
    });
  }

  /**
   * Detect whether the user is actively editing text (formula bar, modal dialog,
   * or an open cell editor) vs. simply navigating/highlighting cells on the grid.
   */
  function isActivelyTypingText() {
    const el = document.activeElement;
    if (!el || el === document.body || el === document.documentElement) return false;

    // Formula bars in Google Sheets and Excel Web
    const id = (el.id || '').toLowerCase();
    const aria = (el.getAttribute && (el.getAttribute('aria-label') || '')).toLowerCase();
    if (id.includes('formula') || aria.includes('formula')) {
      return true;
    }

    const tag = (el.tagName || '').toUpperCase();
    const isEditable = tag === 'INPUT' || tag === 'TEXTAREA' || el.isContentEditable;
    if (!isEditable) return false;

    // Google Sheets / Excel Web keep a tiny hidden offscreen textarea/div focused during grid navigation.
    // Only treat it as "actively typing" when it has visible editor geometry AND non-empty editing text or visible caret box.
    const rect = el.getBoundingClientRect ? el.getBoundingClientRect() : { width: 0, height: 0 };
    const visibleBox = rect.width > 24 && rect.height > 12;
    if (!visibleBox) return false;

    // In Google Sheets, .cell-input sits inside .cell-input-wrapper which stays invisible until edit mode starts
    if (el.classList && el.classList.contains('cell-input')) {
      const style = window.getComputedStyle(el);
      if (style.visibility === 'hidden' || style.opacity === '0') return false;
      // If text is present in the inline cell input, user is editing that cell
      if ((el.textContent || '').length > 0) return true;
      // Check parent wrapper visibility (Google Sheets hides wrapper at left:-10000px when idle)
      if (rect.left < -100 || rect.top < -100) return false;
      return true;
    }

    // Standard visible form inputs (e.g. Share dialog, Sheet rename, Search bar)
    if (rect.left < -100 || rect.top < -100) return false;
    return true;
  }

  window.addEventListener('keydown', (ev) => {
    if (!activeHotkey) return;
    if (!util.matchesHotkey(ev, activeHotkey)) return;
    if (isActivelyTypingText()) return;

    const now = Date.now();
    if (now - lastTriggerMs < 250) {
      ev.preventDefault();
      ev.stopPropagation();
      return;
    }
    lastTriggerMs = now;

    ev.preventDefault();
    ev.stopImmediatePropagation();

    chrome.runtime.sendMessage({
      type: 'FIA_CAPTURE_TRIGGER',
      source: 'content_hotkey'
    }).catch(() => {});
  }, { capture: true });

  // Only show the compact floating toast in the top-level spreadsheet window
  let toastTimer = null;
  function showCornerToast(ok, text) {
    if (window.top !== window) return;
    let el = document.getElementById('fia-lfa-sheet-toast');
    if (!el) {
      el = document.createElement('div');
      el.id = 'fia-lfa-sheet-toast';
      el.style.cssText = [
        'position:fixed;right:18px;bottom:18px;z-index:2147483647;',
        'padding:9px 14px;border-radius:10px;font-family:system-ui,-apple-system,sans-serif;',
        'font-size:12.5px;font-weight:600;box-shadow:0 8px 24px rgba(0,0,0,0.35);',
        'pointer-events:none;transition:opacity 0.2s ease;'
      ].join('');
      document.documentElement.appendChild(el);
    }
    el.style.background = ok ? '#065f46' : '#92400e';
    el.style.color = '#f8fafc';
    el.style.border = ok ? '1px solid #34d399' : '1px solid #fbbf24';
    el.textContent = text;
    el.style.opacity = '1';
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      if (el) el.style.opacity = '0';
    }, 2200);
  }

  async function writeClipboardInFocusedTab(text, html) {
    if (!text) return false;
    try {
      if (html && navigator.clipboard && navigator.clipboard.write && typeof ClipboardItem !== 'undefined') {
        await navigator.clipboard.write([
          new ClipboardItem({
            'text/html': new Blob([html], { type: 'text/html' }),
            'text/plain': new Blob([text], { type: 'text/plain' })
          })
        ]);
        return true;
      }
      if (navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(text);
        return true;
      }
    } catch (_) {}
    // NEVER steal focus with a temporary <textarea> inside Google Sheets — doing so blurs
    // docs-texteventtarget-iframe and breaks subsequent auto-inserts (Side Panel already wrote clipboard!).
    if (location.hostname === 'docs.google.com') {
      return false;
    }
    try {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.cssText = 'position:fixed;left:-9999px;top:0;opacity:0;';
      document.body.appendChild(ta);
      ta.focus();
      ta.select();
      const onCopy = (ev) => {
        ev.preventDefault();
        ev.clipboardData.setData('text/plain', text);
        if (html) ev.clipboardData.setData('text/html', html);
      };
      document.addEventListener('copy', onCopy, { once: true });
      const ok = document.execCommand('copy');
      document.removeEventListener('copy', onCopy);
      ta.remove();
      return ok;
    } catch (_) {
      return false;
    }
  }

  function readNameBoxValue() {
    const candidates = [
      document.querySelector('#t-name-box input'),
      document.querySelector('input.waffle-name-box'),
      document.querySelector('.waffle-name-box input'),
      document.querySelector('input[aria-label*="Name box" i]'),
      document.getElementById('t-name-box'),
      document.querySelector('.waffle-name-box')
    ];
    for (const el of candidates) {
      if (!el) continue;
      const v = String((typeof el.value === 'string' && el.value) ? el.value : (el.textContent || '')).trim();
      if (v && /\d+/.test(v)) return v;
    }
    return '';
  }

  /**
   * Read the currently selected cell / row number from Google Sheets' Name Box + URL.
   * Background service worker then performs the authenticated TSV export fetch cleanly
   * across Google's 307 redirect to googleusercontent.com (zero CORS issues, zero gviz mangling!).
   */
  function readGoogleSheetCursor() {
    if (location.hostname !== 'docs.google.com') {
      return { ok: false, reason: 'not_google_sheets' };
    }
    const pathMatch = /^(\/spreadsheets(?:\/u\/\d+)?\/d\/[^/]+)/.exec(location.pathname);
    if (!pathMatch) {
      return { ok: false, reason: 'not_google_sheets' };
    }

    const cellRef = readNameBoxValue();
    const rowMatch = /(\d+)/.exec(cellRef);
    if (!rowMatch) {
      return {
        ok: false,
        reason: 'no_cell_selected',
        error: 'Click any cell in a data row in Google Sheets first.'
      };
    }
    const rowNum = parseInt(rowMatch[1], 10);
    if (!Number.isFinite(rowNum) || rowNum < 1) {
      return { ok: false, reason: 'no_cell_selected', error: 'Could not read selected row number.' };
    }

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

  if (chrome && chrome.runtime && chrome.runtime.onMessage) {
    chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
      if (!msg) return;
      if (msg.type === 'FIA_SHOW_TOAST') {
        showCornerToast(Boolean(msg.ok), msg.text || '');
      } else if (msg.type === 'FIA_WRITE_CLIPBOARD_AND_TOAST') {
        const canWrite = location.hostname === 'docs.google.com'
          ? document.hasFocus()
          : (document.hasFocus() || window.top === window);
        if (canWrite && msg.tsv) {
          writeClipboardInFocusedTab(msg.tsv, msg.html || '');
        }
        showCornerToast(Boolean(msg.ok), msg.text || '');
        sendResponse({ ok: true });
      } else if (msg.type === 'FIA_GET_SHEET_CURSOR') {
        if (window.top !== window) return;
        sendResponse(readGoogleSheetCursor());
      }
    });
  }

  // Live Google Sheets row-selection watcher: notifies the Side Panel whenever the selected
  // row or sheet tab changes (in ANY column, including prepended condition columns!) so the
  // profile plot follows your cursor automatically without needing to click a Plot button.
  if (window.top === window && location.hostname === 'docs.google.com' && /\/spreadsheets/.test(location.pathname)) {
    let lastRowKey = '';
    let emitTimer = null;

    const checkRowSelection = () => {
      const cur = readGoogleSheetCursor();
      if (!cur || !cur.ok) return;
      const key = `${cur.gid}:${cur.rowNum}`;
      if (key === lastRowKey) return;
      lastRowKey = key;
      clearTimeout(emitTimer);
      emitTimer = setTimeout(() => {
        const latest = readGoogleSheetCursor();
        if (!latest || !latest.ok) return;
        try {
          chrome.runtime.sendMessage({
            type: 'FIA_SHEET_CURSOR_CHANGED',
            cursor: latest
          }).catch(() => {});
        } catch (_) {}
      }, 110);
    };

    const scheduleCheck = () => { setTimeout(checkRowSelection, 30); };
    window.addEventListener('mouseup', scheduleCheck, { passive: true });
    window.addEventListener('keyup', scheduleCheck, { passive: true });
    window.addEventListener('click', scheduleCheck, { passive: true });
    window.addEventListener('hashchange', scheduleCheck, { passive: true });
    setInterval(checkRowSelection, 300);
  }
})();
