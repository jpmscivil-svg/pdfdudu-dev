"""
Shared helpers for the PDF Dudu tests (the App driver, Android stub, PDF checks).
PDF Dudu — regression tests for the editor (app/src/main/assets/www), run in headless Chromium.

Each test asserts its outcome; a test that only prints is not a test. Fixtures (PDFs, photos)
are generated here, so the suite runs anywhere: locally and in GitHub Actions before every release.
The Android side is simulated with a stub of window.AndroidBridge; ML Kit, the camera, printing
and the real file pickers still need the manual checklist on the phone.

Run:  pip install pytest playwright pypdf pillow && playwright install chromium && pytest -q tests
"""
import base64, io, json, re, socket, subprocess, sys, threading, time, zlib
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import pypdf
import pytest
from PIL import Image, ImageDraw
from playwright.sync_api import sync_playwright

WWW = Path(__file__).resolve().parents[1] / "app/src/main/assets/www"

WEB_STUB = """window.__saves = [];   /* defined up front, so drivers can poll it before the first save (GPT QA suite) */
window.claude = {use: async n => n==='downloads' ? {save: async ({filename,data}) => {
  const b = new Uint8Array(await data.arrayBuffer()); let s=''; for (const x of b) s+=String.fromCharCode(x);
  (window.__saves=window.__saves||[]).push({filename, b64: btoa(s)}); return {status:'saved'}; }} : null};"""

# Android bridge stub. OCR answers with two lines (with corner points) unless told otherwise.
ANDROID_STUB = """window.__calls=[]; window.__saves=[];
window.AndroidBridge={
  ready(){ window.__r=1 },
  theme(d){ __calls.push(['theme',d]) },
  save(id,n,b){ __calls.push(['save',id,n]); __saves.push({filename:n, b64:b}); setTimeout(()=>window.__saveDone(id, window.__saveResult||'saved'), window.__saveDelay||30) },
  share(n,b){ __calls.push(['share',n]) },
  print(n,b,c){ __calls.push(['print',n,c]) },
  scanNative(){ __calls.push(['scan']) },
  ocr(id,b){ __calls.push(['ocr',id]); if (window.__ocrMode==='never') return; if (window.__ocrMode==='busy'){ setTimeout(()=>window.__ocrDone(id, null, 'busy'), 20); return; }
    const lines = window.__ocrMode==='empty' ? [] : [
      {t:'Contrato de arrendamento', k:0, b:[120,150,900,210], c:[[120,150],[900,150],[900,210],[120,210]]},
      {t:'Renda mensal 950 euros', k:1, b:[120,400,800,450], c:[[120,400],[800,400],[800,450],[120,450]]}];
    setTimeout(()=>window.__ocrDone(id, JSON.stringify({lines}), ''), 30) } };"""


# Android with the 1.4 binary channel: caps() reports it and AndroidBin receives begin / chunks / end.
# The stub checks the SHA-256 like the phone does, then behaves like the base64 bridge (saves land in __saves).
BIN_STUB = ANDROID_STUB + """
window.AndroidBridge.caps = () => JSON.stringify({sdk:36, extS:18, pdfEdit:true, bin:true, debug:true});
window.__bin = {msgs:0, chunks:0, bytes:0, log:[]};
window.AndroidBin = { onmessage:null, cur:null, expect:-1,
  reply(o){ __bin.log.push(o.r); if (window.__binDrop===o.r) return; setTimeout(()=>this.onmessage && this.onmessage({data: JSON.stringify(o)}), window.__binDelay||2); },
  cancel(why){ const c=this.cur; this.cur=null; this.expect=-1; if (c && why) this.reply({id:c.id, r:why}); },
  postMessage(m){ __bin.msgs++; const c=this.cur;
    if (m instanceof ArrayBuffer){ if (!c || this.expect!==m.byteLength) return this.cancel('protocol');
      c.parts.push(new Uint8Array(m)); __bin.chunks++; __bin.bytes += m.byteLength; const seq=c.next++; this.expect=-1; this.reply({id:c.id, r:'ack', seq}); return; }
    const j = JSON.parse(m);
    if (j.t==='status'){ __bin.log.push('status'); return this.reply({id:j.id, r: window.__binStatus || ((window.__binDoneIds||[]).includes(j.id) ? 'committed' : 'unknown')}); }
    if (j.t==='commit' && (window.__binDoneIds||[]).includes(j.id)) return this.reply({id:j.id, r:'committed'});
    if (j.t==='begin'){ if (c) this.cancel('superseded'); if (j.v!==2 || j.id.length<8) return this.reply({id:j.id, r:'protocol'});
      this.cur = {...j, parts:[], next:0, state:'recv'}; return this.reply({id:j.id, r:'ready'}); }
    if (!c || c.id!==j.id) return this.reply({id:j.id, r:'protocol'});
    if (j.t==='chunk'){ if (j.seq!==c.next || c.state!=='recv') return this.cancel('protocol'); this.expect=j.size; return; }
    if (j.t==='abort'){ __bin.log.push('aborted'); this.cur=null; return; }
    if (j.t==='end'){ const n = c.parts.reduce((a,p)=>a+p.length,0), all = new Uint8Array(n); let o=0; for (const p of c.parts){ all.set(p,o); o+=p.length; }
      c.state='verify'; crypto.subtle.digest('SHA-256', all).then(h => { if (this.cur!==c) return; const hex=[...new Uint8Array(h)].map(b=>b.toString(16).padStart(2,'0')).join('');
        if (n!==c.size || hex!==(window.__binCorrupt ? 'x' : j.sha256)) return this.cancel('corrupt'); c.all=all; c.state='ready'; this.reply({id:j.id, r:'received', bytes:n}); }); return; }
    if (j.t==='commit'){ if (c.state!=='ready') return this.cancel('protocol'); this.cur=null; (window.__binDoneIds ||= []).push(c.id); __bin.dispatched=(__bin.dispatched||0)+1; this.reply({id:c.id, r:'committed'});
      const all=c.all; let s=''; for (let i=0;i<all.length;i+=0x8000) s+=String.fromCharCode.apply(null, all.subarray(i,i+0x8000)); const b64=btoa(s);
      if (c.kind==='save'){ __calls.push(['save',c.id,c.meta.filename,'bin']); __saves.push({filename:c.meta.filename, b64}); setTimeout(()=>window.__saveDone(c.id, window.__saveResult||'saved'), window.__saveDelay||30); }
      else if (c.kind==='share' || c.kind==='print'){ __calls.push([c.kind, c.meta.filename, 'bin', all.length]); }
      else if (c.kind==='ocr'){ window.AndroidBridge.ocr(c.id, 'bin'); } } } };"""


@pytest.fixture(scope="session")
def server():
    port = socket.socket(); port.bind(("127.0.0.1", 0)); p = port.getsockname()[1]; port.close()
    class Quiet(SimpleHTTPRequestHandler):
        def log_message(self, *a): pass
    httpd = ThreadingHTTPServer(("127.0.0.1", p), partial(Quiet, directory=str(WWW)))
    threading.Thread(target=httpd.serve_forever, daemon=True).start()
    yield f"http://127.0.0.1:{p}/index.html"
    httpd.shutdown()


@pytest.fixture(scope="session")
def browser():
    with sync_playwright() as p:
        b = p.chromium.launch()
        yield b
        b.close()


@pytest.fixture(scope="session")
def files(tmp_path_factory):
    d = tmp_path_factory.mktemp("fx")
    im = Image.new("RGB", (1600, 1200), (60, 52, 45)); dr = ImageDraw.Draw(im)
    dr.polygon([(380, 140), (1250, 210), (1180, 1080), (300, 1000)], fill=(225, 222, 210))
    for k in range(12): dr.line([(450, 260 + k * 57), (1100, 300 + k * 57)], fill=(40, 40, 40), width=6)
    im.save(d / "photo.jpg", quality=90)
    Image.new("RGBA", (300, 120), (255, 61, 139, 255)).save(d / "stamp.png")
    (d / "corrupt.pdf").write_bytes(b"%PDF-1.7\n garbage garbage\n%%EOF")
    return d


class App:
    """One page of the editor with helpers."""
    def __init__(self, browser, server, stub, files, dark=False, touch=False):
        self.ctx = browser.new_context(viewport={"width": 390, "height": 780}, device_scale_factor=2,
                                       color_scheme="dark" if dark else "light", has_touch=touch)
        self.ctx.set_default_timeout(8000)
        self.pg = self.ctx.new_page(); self.errors = []; self.files = files
        self.pg.on("pageerror", lambda e: self.errors.append(str(e)))
        self.pg.on("dialog", lambda d: d.accept())
        self.pg.add_init_script(stub + "window.__ocrTimeout=800;")
        self.pg.goto(server)
        self.pg.wait_for_function("document.querySelectorAll('.pg').length===2 && !window.__dudu.op")
        self.pg.wait_for_function("!document.getElementById('mAsk').classList.contains('show') || true")

    def ev(self, js, arg=None): return self.pg.evaluate(js, arg) if arg is not None else self.pg.evaluate(js)
    def idle(self, t=15000): self.pg.wait_for_function("!window.__dudu.op", timeout=t)

    def make_pdf(self, name, body):
        """Build a PDF inside the page with pdf-lib; `body` is JS run with d (doc), f (font)."""
        b64 = self.ev("""async (body) => { const {PDFDocument, StandardFonts, rgb}=PDFLib; const d=await PDFDocument.create(), f=await d.embedFont(StandardFonts.Helvetica);
          await (new Function('d','f','rgb','PDFLib', 'return (async()=>{'+body+'\\n})()'))(d,f,rgb,PDFLib);
          const by=await d.save(); let s=''; for (const x of by) s+=String.fromCharCode(x); return btoa(s); }""", body)
        path = self.files / name; path.write_bytes(base64.b64decode(b64)); return path

    def open(self, path, name=None):
        self.pg.set_input_files("#fOpen", str(path))
        self.pg.wait_for_function(f"document.getElementById('name').textContent==={json.dumps(name or path.name)}")
        self.idle(); time.sleep(0.4)

    def tool(self, t): self.pg.click(f"[data-t={t}]")
    def page_box(self, i=0):
        # The progressive layout may replace a page element between finding it and scrolling to it:
        # look it up again (a few times) instead of failing on a detached element.
        for attempt in range(5):
            try:
                loc = self.pg.locator(".pg").nth(i); loc.wait_for(state="visible"); loc.scroll_into_view_if_needed(timeout=5000)
                self.idle(); box = loc.bounding_box()
                if box: return box
            except Exception:
                if attempt == 4: raise
            time.sleep(0.3)
        raise AssertionError(f"page {i} has no box")

    def stroke(self, i=0, y=None):
        self.tool("pen"); b = self.page_box(i); y = b["height"] * 0.4 if y is None else y
        n = self.ev(f"__dudu.S.pages[{i}].ann.length")
        self.pg.mouse.move(b["x"] + 60, b["y"] + y); self.pg.mouse.down()
        self.pg.mouse.move(b["x"] + 200, b["y"] + y + 30, steps=5); self.pg.mouse.up()
        assert self.ev(f"__dudu.S.pages[{i}].ann.length") == n + 1, "stroke not recorded"

    def cover(self, i, x0, y0, x1, y1):
        self.tool("wo"); b = self.page_box(i)
        self.pg.mouse.move(b["x"] + x0, b["y"] + y0); self.pg.mouse.down()
        self.pg.mouse.move(b["x"] + x1, b["y"] + y1, steps=5); self.pg.mouse.up()

    # The app is in English since 1.4.2; tests written earlier (including GPT's) use the Portuguese names.
    LEGACY = {"Inspetor e otimização": "Inspector and optimisation", "Imprimir": "Print", "Digitalizar": "Scan",
              "Exportar texto": "Export text", "Reconhecer texto": "Recognise text", "Aspeto": "Appearance",
              "Sobre o PDF Dudu": "About PDF Dudu", "Abrir PDF": "Open PDF", "Juntar outro PDF": "Merge another PDF",
              "Fechar PDF": "Close PDF"}

    def menu(self, label):
        label = self.LEGACY.get(label, label)
        # 1.4.1: document tools are in the bottom bar (labelled by aria-label), files in the folder menu,
        # look and "about" in the ⋯ menu. Same entry point for every test.
        btn = self.pg.locator(f'#tools button[data-a][aria-label*="{label}"]:not([hidden])')
        if btn.count():
            btn.first.scroll_into_view_if_needed(); btn.first.click(); return
        for opener in ("#bMenu", "#bMore"):
            self.pg.click(opener)
            item = self.pg.locator("#mAsk.show .choice", has_text=label)
            try: item.first.wait_for(state="visible", timeout=1500)
            except Exception: pass
            if item.count(): item.first.click(); return
            self.pg.click("#aCancel"); self.pg.wait_for_function("!document.querySelector('#mAsk.show')", timeout=5000)
        raise AssertionError(f"no menu entry or tool called {label!r}")

    def saved(self, n, path=None):
        self.pg.wait_for_function(f"(window.__saves||[]).length>={n}", timeout=20000)
        s = self.ev(f"window.__saves[{n-1}]"); data = base64.b64decode(s["b64"])
        if path: Path(path).write_bytes(data)
        return s["filename"], data

    def info(self):
        self.pg.wait_for_selector("#mInfo.show"); t = self.pg.text_content("#iTitle"), self.pg.text_content("#iBody")
        self.pg.click("#iOk"); return t

    def close(self):
        assert not self.errors, self.errors
        self.ctx.close()


@pytest.fixture
def web(browser, server, files):
    a = App(browser, server, WEB_STUB, files); yield a; a.close()


@pytest.fixture
def androidbin(browser, server, files):
    a = App(browser, server, BIN_STUB, files); a.pg.wait_for_function("window.__r===1"); yield a; a.close()


@pytest.fixture
def android(browser, server, files):
    a = App(browser, server, ANDROID_STUB, files); a.pg.wait_for_function("window.__r===1"); yield a; a.close()


def pdf_text(data): return "".join(p.extract_text() or "" for p in pypdf.PdfReader(io.BytesIO(data)).pages)


def raw_contains(data, needle: bytes):
    """Search the whole file, including every decompressed stream."""
    if needle in data: return True
    for m in re.finditer(rb"stream\r?\n(.*?)endstream", data, re.S):
        try:
            if needle in zlib.decompress(m.group(1)): return True
        except Exception: pass
    return False


