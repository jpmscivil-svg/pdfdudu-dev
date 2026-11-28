"""
P0 on desktop Chromium: the app's own benchmark (window.__dudu.bench) over the Lab corpus, with the
binary-channel stub standing in for Android. Same code path as on the emulator; different machine.

Run:  python tests/lab/desktop_bench.py <corpus dir> <output dir>
"""
import json, shutil, socket, sys, threading
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from helpers import App, BIN_STUB, WWW, sync_playwright

def main(corpus, out):
    corpus, out = Path(corpus), Path(out); out.mkdir(parents=True, exist_ok=True)
    lab = WWW / "lab"; lab.mkdir(exist_ok=True)
    files = sorted(corpus.glob("c*.pdf"))
    for f in files: shutil.copy(f, lab / f.name)
    s = socket.socket(); s.bind(("127.0.0.1", 0)); port = s.getsockname()[1]; s.close()
    class Q(SimpleHTTPRequestHandler):
        def log_message(self, *a): pass
    h = ThreadingHTTPServer(("127.0.0.1", port), partial(Q, directory=str(WWW))); threading.Thread(target=h.serve_forever, daemon=True).start()
    try:
        with sync_playwright() as p:
            b = p.chromium.launch(args=["--enable-precise-memory-info"])
            a = App(b, f"http://127.0.0.1:{port}/index.html", BIN_STUB, out); a.ctx.set_default_timeout(1800000)
            a.pg.wait_for_function("window.__r===1")
            r = a.ev("async (l) => await __dudu.bench(l, {})", [{"name": f.name, "url": f"lab/{f.name}"} for f in files])
            a.ctx.close(); b.close()
    finally:
        shutil.rmtree(lab, ignore_errors=True); h.shutdown()
    (out / "desktop_bench.json").write_text(json.dumps(r, indent=1, ensure_ascii=False))
    cols = ["name", "bytes", "pages", "firstPageMs", "exportMs", "verifyMs", "verifyOk", "b64Ms", "binMs", "inspectMs", "optimiseMs", "heapMB", "error"]
    md = ["| " + " | ".join(cols) + " |", "|" + "---|" * len(cols)]
    for d in r: md.append("| " + " | ".join(str(d.get(c, "")) for c in cols) + " |")
    (out / "desktop_bench.md").write_text("\n".join(md) + "\n"); print("\n".join(md))

if __name__ == "__main__":
    main(*sys.argv[1:3])
