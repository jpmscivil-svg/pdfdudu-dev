
// Windows smoke test (only in builds with the "selftest" feature, only when PDFDUDU_SELFTEST is set).
// CI starts the app with a PDF on the command line; this checks the native parts on real Windows:
// opening from the command line, the bridge, saving (and replacing) through the checked write,
// Windows OCR, that the page cannot reach the internet, and that Print/OCR are offered.
(() => {
  const R = { steps: [] }, log = (k, v) => { R[k] = v; R.steps.push(k); };
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  const until = async (fn, ms, what) => { const t = Date.now(); for (;;) { try { const v = await fn(); if (v) return v; } catch {} if (Date.now() - t > ms) throw new Error('timeout: ' + what); await sleep(100); } };
  const finish = () => window.__TAURI__.core.invoke('selftest_done', { report: JSON.stringify(R) });
  addEventListener('load', async () => {
    try {
      await until(() => window.__dudu && window.DesktopBridge && document.querySelector('.pg'), 30000, 'app start');
      const D = window.__dudu;
      log('caps', D.CAPS); log('version', window.DesktopBridge.version());
      await until(() => D.S.name === 'input.pdf', 20000, 'command-line file opened');
      log('opened', { name: D.S.name, pages: D.S.pages.length });
      log('buttons', ['print', 'ocr', 'scan'].reduce((o, a) => (o[a] = !document.querySelector(`nav [data-a="${a}"]`)?.hidden, o), {}));

      // The page must not reach the internet
      const net = async u => { try { await Promise.race([fetch(u, { cache: 'no-store' }), sleep(8000).then(() => { throw new Error('hang'); })]); return 'reached'; } catch (e) { return 'blocked'; } };
      log('network', { https: await net('https://example.com/'), http: await net('http://example.com/') });

      // Save twice to the same path (the second replaces the first), with an edit so export runs
      const saves = [], prevDone = window.__saveDone;
      window.__saveDone = (id, r) => { saves.push(r); return prevDone(id, r); };
      D.S.pages[0].ann.push({ t: 'tx', x: 60, y: 120, s: 28, c: '#d81b60', txt: 'Saved on Windows', r: D.S.pages[0].rot || 0 });
      D.S.rev++; await D.build();
      for (let n = 1; n <= 2; n++) {
        document.getElementById('bSave').click();
        await until(() => saves.length >= n, 30000, 'save ' + n);
        if (n === 1) { D.S.pages[0].ann.push({ t: 'tx', x: 60, y: 170, s: 20, c: '#000000', txt: 'Second save', r: 0 }); D.S.rev++; await D.build(); await sleep(300); }
      }
      log('saves', saves); log('dirtyAfter', window.__isDirty());

      // Windows OCR on a known image
      const c = document.createElement('canvas'); c.width = 1800; c.height = 500;
      const x = c.getContext('2d'); x.fillStyle = '#fff'; x.fillRect(0, 0, c.width, c.height);
      x.fillStyle = '#000'; x.font = 'bold 96px Arial'; x.fillText('PDF DUDU WINDOWS', 60, 170); x.font = '80px Arial'; x.fillText('Optical test 2026', 60, 360);
      const jpg = new Uint8Array(await (await new Promise(r => c.toBlob(r, 'image/jpeg', 0.92))).arrayBuffer());
      const ocr = await new Promise(res => { const prev = window.__ocrDone; window.__ocrDone = (id, json, err) => { if (id === 'st-ocr') { window.__ocrDone = prev; res({ json, err }); } else prev(id, json, err); }; window.DesktopBridge.ocrBytes('st-ocr', jpg); });
      log('ocr', ocr.json ? JSON.parse(ocr.json) : { error: ocr.err });
    } catch (e) { log('error', String(e && e.stack || e)); }
    finish();
  });
})();
