"""
PDF Dudu for Windows: the web side of the desktop app (desktop/desktop.js + the shared app.js), in Chromium,
with the Rust side (window.__TAURI__) simulated. The native parts (Save dialog and checked write, Windows OCR,
command-line files, no internet) are tested on real Windows by the smoke test in .github/workflows/desktop.yml.
"""
import base64, io, json, subprocess, threading, time
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
import socket

import pypdf
import pytest

from helpers import App, pdf_text

ROOT = Path(__file__).resolve().parents[1]
DIST = ROOT / "desktop/dist"

TAURI_STUB = """window.__inv=[]; window.__saves=[]; window.__listeners={}; window.__fileBytes={};
window.__DUDU_DESKTOP__ = Object.freeze({version:'1.4.5 (build 77) for Windows'});
const b64 = u8 => { let s=''; for (let i=0;i<u8.length;i+=0x8000) s+=String.fromCharCode.apply(null, u8.subarray(i,i+0x8000)); return btoa(s); };
window.__handlers = {
  save_pdf: (a, o) => { __saves.push({filename: decodeURIComponent(o.headers['x-filename']), b64: b64(a)}); return window.__saveResult || 'saved'; },
  ocr_image: a => { if (window.__ocrErr) throw window.__ocrErr; return JSON.stringify({lines:[{t:'Hello from Windows OCR', k:0, b:[120,150,900,210]}, {t:'Second paragraph', k:1, b:[120,400,800,450]}]}); },
  js_ready: () => window.__pending || [],
  take_open_file: ({token}) => { const b=__fileBytes[token]; if (!b) throw 'unknown'; delete __fileBytes[token]; return b.buffer; },
};
window.__TAURI__ = {
  core: { invoke: (cmd, args, opts) => { __inv.push({cmd, args: args instanceof Uint8Array ? {bytes: args.length} : args, headers: opts && opts.headers});
    const h = __handlers[cmd]; return new Promise((res, rej) => setTimeout(() => { try { res(h ? h(args, opts) : null); } catch(e){ rej(e); } }, 20)); } },
  event: { listen: (n, f) => { (__listeners[n] = __listeners[n] || []).push(f); return Promise.resolve(() => {}); } },
};
window.__fire = (n, payload) => (__listeners[n] || []).forEach(f => f({payload}));
window.print = () => { window.__printed = [...document.querySelectorAll('#printArea .pp')].map(d => ({w:+d.dataset.w, h:+d.dataset.h, px: d.querySelector('img').naturalWidth, cls: d.className}));
  window.__printCss = document.querySelector('#printArea style').textContent; };
"""


@pytest.fixture(scope="session")
def desktop_server():
    subprocess.run(["node", str(ROOT / "desktop/prepare.mjs")], check=True, capture_output=True)
    s = socket.socket(); s.bind(("127.0.0.1", 0)); p = s.getsockname()[1]; s.close()
    class Quiet(SimpleHTTPRequestHandler):
        def log_message(self, *a): pass
    httpd = ThreadingHTTPServer(("127.0.0.1", p), partial(Quiet, directory=str(DIST)))
    threading.Thread(target=httpd.serve_forever, daemon=True).start()
    yield f"http://127.0.0.1:{p}/index.html"
    httpd.shutdown()


def _app(browser, desktop_server, files, extra=""):
    a = App(browser, desktop_server, TAURI_STUB + extra, files)
    a.ctx.set_default_timeout(10000)
    return a


@pytest.fixture
def desk(browser, desktop_server, files):
    a = _app(browser, desktop_server, files); yield a; a.close()


def doc(a):
    """A real document (the welcome sample never counts as unsaved)."""
    a.open(a.make_pdf("two.pdf", "for (const t of ['One','Two']) d.addPage([595.28, 841.89]).drawText(t, {x:60, y:700, size:40, font:f});"))
    return a


def scanned(a):
    jpg = base64.b64encode((a.files / "photo.jpg").read_bytes()).decode()
    a.open(a.make_pdf("scan.pdf", f"""const img=await d.embedJpg(Uint8Array.from(atob('{jpg}'),c=>c.charCodeAt(0)));
      d.addPage([595,446]).drawImage(img,{{x:0,y:0,width:595,height:446}});"""))
    return a


def inv(a, cmd): return [c for c in a.ev("window.__inv") if c["cmd"] == cmd]


def test_dist_is_the_android_web_app_plus_desktop_js():
    subprocess.run(["node", str(ROOT / "desktop/prepare.mjs")], check=True, capture_output=True)
    www = ROOT / "app/src/main/assets/www"
    for f in www.iterdir():
        if f.name != "index.html": assert (DIST / f.name).read_bytes() == f.read_bytes(), f.name
    html = (DIST / "index.html").read_text()
    assert html.replace('<script src="desktop.js"></script>\n', "") == (www / "index.html").read_text()
    assert html.index("desktop.js") < html.index('src="app.js"')
    v = json.loads((ROOT / "desktop/src-tauri/tauri.version.json").read_text())["version"]
    assert f'val appVersion = "{v}"' in (ROOT / "app/build.gradle.kts").read_text()


def test_windows_bridge_offers_print_and_ocr_and_says_windows(desk):
    a = desk
    assert a.ev("__dudu.CAPS.platform") == "windows"
    vis = a.ev("""Object.fromEntries([...document.querySelectorAll('#tools button[data-a]')].map(b=>[b.dataset.a, !b.hidden]))""")
    assert vis["print"] and vis["ocr"] and vis["scan"], vis
    assert a.ev("document.getElementById('bShare').hidden")   # no share sheet on Windows
    assert inv(a, "js_ready"), "the Rust side is told the page is ready"
    a.menu("About PDF Dudu"); body = a.pg.text_content("#mAsk.show")
    assert "1.4.5 (build 77) for Windows" in body
    a.pg.locator("#mAsk.show .choice").first.click(); time.sleep(0.2)
    assert inv(a, "open_releases"), "the releases page opens in the browser, not in the app"


def test_save_goes_through_the_native_save_and_marks_saved(desk):
    a = doc(desk); a.stroke(); assert a.ev("window.__isDirty()")
    a.pg.click("#bSave"); fn, data = a.saved(1); a.idle()
    assert fn.endswith(".pdf") and data[:5] == b"%PDF-"
    c = inv(a, "save_pdf")[0]
    assert c["args"]["bytes"] == len(data), "bytes go to Rust as binary, not base64"
    assert not a.ev("window.__isDirty()")


def test_locked_destination_is_explained_and_nothing_marked_saved(desk):
    a = doc(desk); a.stroke(); a.ev("window.__saveResult='locked'")
    a.pg.click("#bSave"); title, body = a.info(); a.idle()
    assert title == "Not saved" and "another program" in body and "draft is still kept" in body
    assert a.ev("window.__isDirty()")


def test_unsure_save_says_windows_not_android(desk):
    a = doc(desk); a.stroke(); a.ev("window.__handlers.save_pdf = () => { throw 'x' }; 1")
    a.pg.click("#bSave"); title, body = a.info(); a.idle()
    assert title == "Could not save" and "Android" not in body
    assert a.ev("window.__isDirty()")


def test_print_draws_each_page_at_its_own_paper_size(desk):
    a = desk
    p = a.make_pdf("sizes.pdf", """d.addPage([595.28, 841.89]).drawText('A4 portrait', {x:50, y:700, size:30, font:f});
      d.addPage([792, 612]).drawText('Letter landscape', {x:50, y:500, size:30, font:f});""")
    a.open(p); a.stroke()
    a.menu("Print"); a.pg.wait_for_function("window.__printed", timeout=30000); a.idle()
    pr = a.ev("window.__printed")
    assert len(pr) == 2
    assert (round(pr[0]["w"]), round(pr[0]["h"])) == (210, 297)
    assert (round(pr[1]["w"], 1), round(pr[1]["h"], 1)) == (279.4, 215.9)
    assert abs(pr[0]["px"] - 2480) <= 2, pr[0]   # 300 PPI on A4
    css = a.ev("window.__printCss")
    assert "size:210mm 297mm" in css and "size:279.4mm 215.9mm" in css and "body>*:not(#printArea){display:none!important}" in css
    assert a.ev("window.__isDirty()"), "printing does not count as saving"
    a.ev("dispatchEvent(new Event('afterprint'))"); assert a.ev("!document.getElementById('printArea')")


def test_ctrl_p_prints_the_document_not_the_app(desk):
    a = desk; a.ev("window.__marker = 1")
    a.pg.keyboard.press("Control+p"); a.pg.wait_for_function("window.__printed", timeout=30000); a.idle()
    assert len(a.ev("window.__printed")) == 2
    a.pg.keyboard.press("F5"); a.pg.keyboard.press("Control+r"); time.sleep(0.5)
    assert a.ev("window.__marker") == 1, "F5 / Ctrl+R must not reload the app"


def test_ctrl_s_saves(desk):
    a = doc(desk); a.stroke(); a.pg.keyboard.press("Control+s"); a.saved(1); a.idle()
    assert not a.ev("window.__isDirty()")


def test_ocr_uses_windows_and_keeps_paragraphs(desk, files):
    a = scanned(desk)
    a.menu("Recognise text"); a.pg.wait_for_selector("#mAsk.show")
    assert "Text recognised on" in a.pg.text_content("#mAsk.show")
    a.pg.locator("#mAsk.show .choice", has_text="Done").click(); a.idle()
    assert a.ev("__dudu.S.ocr.size") >= 1
    c = inv(a, "ocr_image")[0]; assert c["args"]["bytes"] > 1000, "the page image goes to Rust as binary"
    lines = a.ev("[...__dudu.S.ocr.values()][0].lines.map(l=>[l.t,l.k])")
    assert ["Hello from Windows OCR", 0] in lines and ["Second paragraph", 1] in lines


def test_ocr_not_installed_tells_how_to_add_it(desk):
    a = scanned(desk); a.ev("window.__ocrErr = 'unavailable'")
    a.menu("Recognise text"); title, body = a.info(); a.idle()
    assert title == "Recognition stopped" and "Optical character recognition" in body and "phone" not in body


def test_file_from_explorer_opens(desk, files):
    a = desk
    p = a.make_pdf("from-explorer.pdf", "d.addPage([300,300]).drawText('Explorer', {x:20, y:150, size:30, font:f});")
    a.ev("([t, b]) => { __fileBytes[t] = Uint8Array.from(atob(b), c => c.charCodeAt(0)); }", ["f9", base64.b64encode(p.read_bytes()).decode()])
    a.ev("__fire('dudu-open', [{name:'from-explorer.pdf', token:'f9'}])")
    a.pg.wait_for_function("document.getElementById('name').textContent==='from-explorer.pdf'"); a.idle()
    assert a.ev("__dudu.S.pages.length") == 1


def test_file_given_at_start_opens_after_the_app_is_ready(browser, desktop_server, files):
    w = pypdf.PdfWriter(); w.add_blank_page(200, 200); buf = io.BytesIO(); w.write(buf)
    extra = f"window.__pending=[{{name:'start.pdf', token:'f1'}}]; __fileBytes.f1=Uint8Array.from(atob('{base64.b64encode(buf.getvalue()).decode()}'), c=>c.charCodeAt(0));"
    a = _app(browser, desktop_server, files, extra)
    try:
        a.pg.wait_for_function("document.getElementById('name').textContent==='start.pdf'"); a.idle()
        assert [c["args"] for c in inv(a, "take_open_file")] == [{"token": "f1"}]
    finally: a.close()


def test_close_button_asks_only_with_unsaved_changes(desk):
    a = doc(desk)
    a.ev("__fire('dudu-close')"); a.pg.wait_for_function("__inv.some(c=>c.cmd==='close_window')")
    assert inv(a, "close_window")[-1]["args"] == {"dirty": False}
    a.stroke(); a.ev("__fire('dudu-close')"); a.pg.wait_for_function("__inv.filter(c=>c.cmd==='close_window').length===2")
    assert inv(a, "close_window")[-1]["args"] == {"dirty": True}


def test_links_and_popups_cannot_open_web_pages_in_the_app(desk):
    a = desk
    assert a.ev("window.open('https://example.com')") is None
    a.ev("""const l=document.createElement('a'); l.href='https://example.com/'; l.id='lnk'; l.textContent='x'; document.body.append(l);""")
    url = a.pg.url; a.pg.click("#lnk", force=True); time.sleep(0.5)
    assert a.pg.url == url


def test_android_build_is_unchanged_by_the_desktop_code(android):
    a = android
    assert a.ev("__dudu.CAPS.platform") is None
    assert not a.ev("'DesktopBridge' in window")
    a.stroke(); a.ev("window.__saveResult='weird'"); a.pg.click("#bSave"); a.saved(1); title, body = a.info(); a.idle()
    assert title == "Could not save"


def test_wide_window_shows_every_tool_and_wheel_scrolls_a_narrow_bar(desk):
    a = desk
    a.pg.set_viewport_size({"width": 1180, "height": 840}); time.sleep(0.6)
    fit = a.ev("(() => { const n=document.getElementById('tools'); const r=n.getBoundingClientRect();"
               " return {sw:n.scrollWidth, cw:n.clientWidth, out:[...n.querySelectorAll('button:not([hidden])')].filter(b=>{const q=b.getBoundingClientRect(); return q.left<r.left-1||q.right>r.right+1;}).length}; })()")
    assert fit["sw"] <= fit["cw"] + 1 and fit["out"] == 0, fit
    a.pg.set_viewport_size({"width": 390, "height": 780}); time.sleep(0.6)
    box = a.pg.locator("#tools").bounding_box()
    a.pg.mouse.move(box["x"] + 100, box["y"] + 20); a.pg.mouse.wheel(0, 300); time.sleep(0.4)
    assert a.ev("document.getElementById('tools').scrollLeft") > 0
