// PDF Dudu for Windows: the native bridge. It offers app.js the same methods as the Android app's
// AndroidBridge, backed by the Rust side (src-tauri/src/main.rs). Loaded only in the Windows build.
(() => {
  const T = window.__TAURI__, D = window.__DUDU_DESKTOP__;
  if (!T || !D) return;   // not inside the Windows app
  const invoke = T.core.invoke;
  const unb64 = b64 => { const s = atob(b64), u = new Uint8Array(s.length); for (let i = 0; i < s.length; i++) u[i] = s.charCodeAt(i); return u; };
  const call = (fn, ...a) => { try { const f = window[fn]; if (typeof f === 'function') f(...a); } catch (e) { console.error(e); } };

  // Files to open (double-click / "Open with", or a second launch; dropping uses the page's own handler) are announced by
  // the Rust side as tokens; the bytes are fetched once per token, never by path from here.
  let jsReady = false; const waiting = [];
  async function openToken(f) {
    try {
      const buf = await invoke('take_open_file', { token: f.token });
      const url = URL.createObjectURL(new Blob([buf], { type: 'application/pdf' }));
      await window.__openFromUrl(url, f.name);
      setTimeout(() => URL.revokeObjectURL(url), 60000);
    } catch (e) { console.error(e); }
  }
  const announce = files => files.forEach(f => jsReady ? openToken(f) : waiting.push(f));
  T.event.listen('dudu-open', e => announce(e.payload || []));

  window.DesktopBridge = {
    caps: () => JSON.stringify({ platform: 'windows', webPrint: true, bin: false, pdfEdit: false }),
    version: () => D.version,
    openReleases: () => { invoke('open_releases').catch(console.error); },
    theme: dark => { invoke('set_theme', { dark: !!dark }).catch(() => {}); },
    ready: () => {
      jsReady = true; waiting.splice(0).forEach(openToken);
      invoke('js_ready').then(announce).catch(console.error);
    },
    // Save: the Windows Save dialog, then a checked write (temporary file, read back, replace)
    saveBytes: (id, filename, u8) => {
      invoke('save_pdf', u8, { headers: { 'x-filename': encodeURIComponent(filename) } })
        .then(r => call('__saveDone', id, r), e => { console.error(e); call('__saveDone', id, 'error'); });
    },
    save: (id, filename, b64) => window.DesktopBridge.saveBytes(id, filename, unb64(b64)),
    // OCR: Windows' own offline text recognition
    ocrBytes: (id, jpg) => {
      invoke('ocr_image', jpg).then(json => call('__ocrDone', id, json, null), e => call('__ocrDone', id, null, String(e)));
    },
    ocr: (id, b64) => window.DesktopBridge.ocrBytes(id, unb64(b64)),
  };

  // Leaving with unsaved changes: the window's close button asks first (the draft is kept either way)
  T.event.listen('dudu-close', async () => {
    let dirty = false; try { dirty = !!(window.__isDirty && window.__isDirty()); } catch {}
    invoke('close_window', { dirty }).catch(console.error);
  });

  // Keyboard: PC shortcuts for the app's own buttons; browser shortcuts that would print or reload the
  // app itself are switched off.
  const click = sel => { const b = document.querySelector(sel); if (b && !b.hidden && !b.disabled) { b.click(); return true; } return false; };
  addEventListener('keydown', e => {
    const k = e.key.toLowerCase(), ctrl = e.ctrlKey || e.metaKey;
    if (k === 'f5' || (ctrl && (k === 'r' || k === 'p' || k === 'u' || k === 'j' || k === 'g')) || (ctrl && e.shiftKey && k === 'i')) {
      e.preventDefault();
      if (ctrl && k === 'p') click('nav [data-a="print"]');
      return;
    }
    if (!ctrl) return;
    if (k === 's') { e.preventDefault(); click('#bSave'); }
    else if (k === 'o') { e.preventDefault(); const i = document.getElementById('fOpen'); if (i) i.click(); }
  }, true);
  // No browser context menu (Back, Reload, Print…) except where text can be edited
  addEventListener('contextmenu', e => { if (!e.target.closest('input, textarea, [contenteditable="true"]')) e.preventDefault(); });
  // Nothing opens a web page inside the app: links to the internet go nowhere, the releases page opens in the browser
  window.open = () => null;
  addEventListener('click', e => { const a = e.target.closest && e.target.closest('a[href]'); if (a && !a.href.startsWith(location.origin)) e.preventDefault(); }, true);
})();
