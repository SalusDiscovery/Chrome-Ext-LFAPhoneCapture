/**
 * hotkey-util.js — Shared configurable keyboard shortcut helpers for
 * content-hotkey.js and app/js/sidepanel-app.js.
 */
(function(global) {
  'use strict';

  const STORAGE_KEY = 'fia_capture_hotkey_v1';

  const PRESETS = [
    { id: 'shift_space', label: 'Shift+Space', code: 'Space', key: ' ', shiftKey: true, ctrlKey: false, altKey: false, metaKey: false },
    { id: 'shift_enter', label: 'Shift+Enter', code: 'Enter', key: 'Enter', shiftKey: true, ctrlKey: false, altKey: false, metaKey: false },
    { id: 'alt_space', label: 'Alt+Space', code: 'Space', key: ' ', shiftKey: false, ctrlKey: false, altKey: true, metaKey: false },
    { id: 'f8', label: 'F8', code: 'F8', key: 'F8', shiftKey: false, ctrlKey: false, altKey: false, metaKey: false },
    { id: 'f9', label: 'F9', code: 'F9', key: 'F9', shiftKey: false, ctrlKey: false, altKey: false, metaKey: false }
  ];

  const DEFAULT_HOTKEY = PRESETS[0];

  function formatHotkeyLabel(hk) {
    if (!hk) return DEFAULT_HOTKEY.label;
    const parts = [];
    if (hk.ctrlKey) parts.push('Ctrl');
    if (hk.altKey) parts.push('Alt');
    if (hk.metaKey) parts.push('Cmd');
    if (hk.shiftKey) parts.push('Shift');
    let keyName = hk.code || hk.key || '';
    if (keyName === 'Space' || keyName === ' ') keyName = 'Space';
    else if (keyName.startsWith('Key')) keyName = keyName.slice(3);
    else if (keyName.startsWith('Digit')) keyName = keyName.slice(5);
    parts.push(keyName);
    return parts.join('+');
  }

  function eventToHotkey(ev) {
    const modCodes = new Set(['ShiftLeft', 'ShiftRight', 'ControlLeft', 'ControlRight', 'AltLeft', 'AltRight', 'MetaLeft', 'MetaRight']);
    if (!ev || modCodes.has(ev.code)) return null;
    const hk = {
      id: 'custom',
      code: ev.code,
      key: ev.key,
      shiftKey: Boolean(ev.shiftKey),
      ctrlKey: Boolean(ev.ctrlKey),
      altKey: Boolean(ev.altKey),
      metaKey: Boolean(ev.metaKey)
    };
    hk.label = formatHotkeyLabel(hk);
    return hk;
  }

  function matchesHotkey(ev, hk) {
    if (!ev || !hk) return false;
    if (Boolean(ev.shiftKey) !== Boolean(hk.shiftKey)) return false;
    if (Boolean(ev.ctrlKey) !== Boolean(hk.ctrlKey)) return false;
    if (Boolean(ev.altKey) !== Boolean(hk.altKey)) return false;
    if (Boolean(ev.metaKey) !== Boolean(hk.metaKey)) return false;
    if (hk.code && ev.code) return ev.code === hk.code;
    return String(ev.key || '').toLowerCase() === String(hk.key || '').toLowerCase();
  }

  const api = { STORAGE_KEY, PRESETS, DEFAULT_HOTKEY, formatHotkeyLabel, eventToHotkey, matchesHotkey };
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  } else {
    global.FIAHotkeyUtil = api;
  }
})(typeof window !== 'undefined' ? window : globalThis);
