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
      document.getElementById('t-name-box'),
      document.querySelector('#t-name-box input'),
      document.querySelector('input[aria-label*="Name box" i]'),
      document.querySelector('input.waffle-name-box'),
      document.querySelector('.waffle-name-box input'),
      document.querySelector('.waffle-name-box')
    ];
    for (const el of candidates) {
      if (!el) continue;
      const v = String((typeof el.value === 'string' && el.value) ? el.value : (el.textContent || '')).trim();
      if (v) return v;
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

  /**
   * Directly insert a captured TSV/HTML row into Google Sheets at the currently selected cell
   * by dispatching a native ClipboardEvent('paste') into Google Sheets' event target iframe
   * (docs-texteventtarget-iframe), then verifying via #t-name-box and optionally advancing
   * down one row (ArrowDown) for hands-free sequential acquisition!
   */
  async function autoInsertIntoGoogleSheets(tsv, html, autoAdvance) {
    if (location.hostname !== 'docs.google.com' || !/\/spreadsheets/.test(location.pathname)) {
      return { inserted: false, reason: 'not_google_sheets' };
    }
    if (isActivelyTypingText()) {
      return { inserted: false, reason: 'editing_cell' };
    }

    const iframe = document.querySelector('iframe.docs-texteventtarget-iframe');
    let target = null;
    try {
      if (iframe && iframe.contentDocument) {
        target = iframe.contentDocument.querySelector('[contenteditable="true"]') || iframe.contentDocument.body;
      }
    } catch (_) {}
    if (!target) {
      target = document.querySelector('.cell-input') || document.activeElement;
    }
    if (!target) {
      return { inserted: false, reason: 'no_target' };
    }

    const startCell = readNameBoxValue();

    try {
      const dt = new DataTransfer();
      if (html) dt.setData('text/html', html);
      dt.setData('text/plain', tsv);

      // Focus Sheets' hidden input target so its paste listener is active even when Side Panel had focus
      try { target.focus({ preventScroll: true }); } catch (_) {}

      const pasteEv = new ClipboardEvent('paste', {
        bubbles: true,
        cancelable: true,
        clipboardData: dt
      });
      target.dispatchEvent(pasteEv);

      // Wait briefly for Google Sheets to apply the multi-column paste (Name Box expands e.g. A2 -> A2:IG2)
      await new Promise((r) => setTimeout(r, 140));
      const afterPasteCell = readNameBoxValue();
      const rangeExpanded = Boolean(afterPasteCell && afterPasteCell.includes(':'));
      const cellChanged = Boolean(afterPasteCell && startCell && afterPasteCell !== startCell);
      const inserted = rangeExpanded || cellChanged;

      let nextCell = afterPasteCell || startCell;
      if (inserted && autoAdvance) {
        const downOpts = {
          key: 'ArrowDown',
          code: 'ArrowDown',
          keyCode: 40,
          which: 40,
          bubbles: true,
          cancelable: true
        };
        target.dispatchEvent(new KeyboardEvent('keydown', downOpts));
        target.dispatchEvent(new KeyboardEvent('keyup', downOpts));
        await new Promise((r) => setTimeout(r, 90));
        nextCell = readNameBoxValue() || nextCell;
      }

      return { inserted, startCell, afterPasteCell, nextCell };
    } catch (err) {
      return { inserted: false, reason: err.message || 'dispatch_failed' };
    }
  }

  if (chrome && chrome.runtime && chrome.runtime.onMessage) {
    chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
      if (!msg) return;
      if (msg.type === 'FIA_SHOW_TOAST') {
        showCornerToast(Boolean(msg.ok), msg.text || '');
      } else if (msg.type === 'FIA_WRITE_CLIPBOARD_AND_TOAST') {
        if (window.top !== window) {
          if (document.hasFocus() && msg.tsv) writeClipboardInFocusedTab(msg.tsv, msg.html || '');
          return;
        }
        (async () => {
          if (msg.tsv) {
            await writeClipboardInFocusedTab(msg.tsv, msg.html || '');
          }
          let insertRes = { inserted: false };
          if (msg.autoInsert && msg.tsv) {
            insertRes = await autoInsertIntoGoogleSheets(msg.tsv, msg.html || '', Boolean(msg.autoAdvance));
          }
          const toastText = insertRes.inserted
            ? `✓ Inserted at ${insertRes.startCell || 'sheet'}${insertRes.nextCell && insertRes.nextCell !== insertRes.startCell ? ' → ' + insertRes.nextCell : ''} (also copied)`
            : (msg.text || '');
          showCornerToast(Boolean(msg.ok), toastText);
          sendResponse({ ok: true, ...insertRes });
        })();
        return true; // Async sendResponse
      } else if (msg.type === 'FIA_GET_SHEET_CURSOR') {
        if (window.top !== window) return;
        sendResponse(readGoogleSheetCursor());
      }
    });
  }
})();
