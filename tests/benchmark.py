"""
PDF Dudu optimisation benchmark (not a gate): builds representative documents in Chromium, runs every
preset and records size, time, effective resolution and an objective image-quality score.

Quality = PSNR (dB) of the page rendered at 300 dpi of the printed size, original vs optimised, on luminance.
Higher is closer; above ~40 dB differences are rarely visible on paper. This is a proxy, not a print test.
For '+clean' rows a low PSNR is expected: cleaning changes the page on purpose (white paper, stronger text).

Run:  python tests/benchmark.py  → tests/bench/bench.md and bench.json
"""
import base64, json, socket, sys, threading, time
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
sys.path.insert(0, str(Path(__file__).parent))
from helpers import App, WEB_STUB, WWW, sync_playwright
from test_tools import JPEG_CANVAS

OUT = Path(__file__).parent / "bench"; OUT.mkdir(exist_ok=True)
DOCS = {
  "A4 colour scan, 600 PPI": "const jb=await jpegCanvas(4961,7016,(x,w,h)=>{ textScan(x,w,h); x.fillStyle='rgba(200,40,40,.9)'; x.beginPath(); x.arc(w*.7,h*.8,300,0,7); x.fill(); },.9); const img=await d.embedJpg(jb); d.addPage([595.28,841.89]).drawImage(img,{x:0,y:0,width:595.28,height:841.89});",
  "A4 grey scan, 300 PPI (already right)": "const jb=await jpegCanvas(2480,3508,(x,w,h)=>{ textScan(x,w,h); const id=x.getImageData(0,0,w,h); for (let i=0;i<id.data.length;i+=4){ const l=(id.data[i]+id.data[i+1]+id.data[i+2])/3; id.data[i]=id.data[i+1]=id.data[i+2]=l; } x.putImageData(id,0,0); }); const img=await d.embedJpg(jb); d.addPage([595.28,841.89]).drawImage(img,{x:0,y:0,width:595.28,height:841.89});",
  "Photo brochure, 4 pages (lossless PNG photos)": "for (let i=0;i<4;i++){ const png=await pngCanvas(1800,1200,(x,w,h)=>{ x.fillStyle='#fff'; x.fillRect(0,0,w,h); x.translate(-i*211,-i*97); photo(x,w+800,h+400); }); const img=await d.embedPng(png), p=d.addPage([595.28,841.89]); p.drawImage(img,{x:40,y:300,width:515,height:343}); p.drawText('Página '+(i+1)+' da brochura',{x:40,y:760,size:18,font:f}); }",
  "Vector contract, 20 pages": "for (let i=0;i<20;i++){ const p=d.addPage([595.28,841.89]); for (let k=0;k<40;k++) p.drawText('Cláusula '+(i*40+k)+': as partes acordam o seguinte, nos termos da lei.',{x:50,y:790-k*18,size:10,font:f}); }",
  "Mixed: 3 digital + 3 scanned (450 PPI)": "for (let i=0;i<3;i++){ d.addPage([595.28,841.89]).drawText('Página digital '+i,{x:50,y:780,size:14,font:f}); const jb=await jpegCanvas(3720,5262,(x,w,h)=>{ textScan(x,w,h); x.fillStyle='#333'; x.font='120px serif'; x.fillText('Folha '+i, 300, h-300); }); const img=await d.embedJpg(jb); d.addPage([595.28,841.89]).drawImage(img,{x:0,y:0,width:595.28,height:841.89}); }",
}
PRESETS = ["screen", "standard", "high", "archival", "lossless"]

def psnr_js():
    """PSNR on RGB over every page (up to 6) at 300 dpi of the page, mean and worst 256-px tile."""
    return """async ([a,b]) => { const dec=s=>Uint8Array.from(atob(s),c=>c.charCodeAt(0)); const docs=await Promise.all([a,b].map(x=>__dudu.pdfjs.getDocument({data:dec(x)}).promise));
      let tot=0, n=0, worst=99; const pages=Math.min(docs[0].numPages, 6);
      for (let p=1;p<=pages;p++){ const I=[]; let W=0,H=0; for (const d of docs){ const pg=await d.getPage(p), v=pg.getViewport({scale:300/72}); const c=document.createElement('canvas'); c.width=W=Math.floor(v.width); c.height=H=Math.floor(v.height);
          const x=c.getContext('2d'); x.fillStyle='#fff'; x.fillRect(0,0,c.width,c.height); await pg.render({canvasContext:x, viewport:v}).promise; I.push(x.getImageData(0,0,W,H).data); c.width=c.height=0; }
        const T=256; for (let ty=0; ty<H; ty+=T) for (let tx=0; tx<W; tx+=T){ let se=0, k=0;
          for (let y=ty; y<Math.min(H,ty+T); y++) for (let x=tx; x<Math.min(W,tx+T); x++){ const o=(y*W+x)*4; for (let c=0;c<3;c++){ const e=I[0][o+c]-I[1][o+c]; se+=e*e; } k+=3; }
          tot+=se; n+=k; const m=se/k; worst=Math.min(worst, m<1e-9 ? 99 : 10*Math.log10(255*255/m)); } }
      const mse=tot/n; return [mse<1e-9 ? 99 : 10*Math.log10(255*255/mse), worst]; }"""

def main():
    s = socket.socket(); s.bind(("127.0.0.1", 0)); port = s.getsockname()[1]; s.close()
    class Q(SimpleHTTPRequestHandler):
        def log_message(self, *a): pass
    h = ThreadingHTTPServer(("127.0.0.1", port), partial(Q, directory=str(WWW))); threading.Thread(target=h.serve_forever, daemon=True).start()
    rows = []
    with sync_playwright() as p:
        b = p.chromium.launch()
        a = App(b, f"http://127.0.0.1:{port}/index.html", WEB_STUB, OUT)
        a.ctx.set_default_timeout(240000)
        for name, body in DOCS.items():
            path = a.make_pdf("bench.pdf", JPEG_CANVAS + body); src = base64.b64encode(path.read_bytes()).decode()
            for preset in PRESETS + ["standard+clean"]:
                opts = {"preset": preset.split("+")[0]}
                if "clean" in preset: opts["clean"] = {"ops": {"shadows": True, "whiten": True, "contrast": True}, "strength": "gentle"}
                t = time.time()
                r = a.ev("""async ([b,o]) => { const u=Uint8Array.from(atob(b),c=>c.charCodeAt(0)); const r=await PDFTools.optimise(u,o); let s=''; for (let i=0;i<r.bytes.length;i+=0x8000) s+=String.fromCharCode.apply(null, r.bytes.subarray(i,i+0x8000)); return {st:r.stats, b:btoa(s)}; }""", [src, opts])
                dt = time.time() - t
                q = a.ev(psnr_js(), [src, r["b"]])
                st = r["st"]
                rows.append({"doc": name, "preset": preset, "worst_tile_db": round(q[1], 1), "original": st["original"], "optimised": st["optimised"], "reduction": st["reduction"], "seconds": round(dt, 2),
                             "engine_ms": st["ms"], "eff_ppi": [st["effMin"], st["effMax"]], "images": f'{st["images"]}/{st["imagesTotal"]}', "psnr_db": round(q[0], 1), "ops": st["ops"], "warnings": st["warnings"]})
                print(name, preset, rows[-1]["reduction"], rows[-1]["psnr_db"], rows[-1]["worst_tile_db"], dt, flush=True)
        b.close()
    h.shutdown()
    (OUT / "bench.json").write_text(json.dumps(rows, ensure_ascii=False, indent=1))
    kb = lambda x: f"{x/1048576:.2f} MB" if x >= 1048576 else f"{x/1024:.0f} KB"
    md = ["# PDF Dudu — optimisation benchmark", "", f"Run {time.strftime('%Y-%m-%d %H:%M UTC', time.gmtime())}, headless Chromium (desktop CPU), synthetic documents generated by the script.",
          "Quality = PSNR on RGB of every page (up to 6) rendered at 300 dpi of the page size, original vs optimised: the mean and the worst 256-px area. 99 dB = identical pixels. A proxy, not a printed test. Cleaning rows differ on purpose (whiter paper), so their PSNR is low by design.", "",
          "| Document | Preset | Original | Optimised | Reduction | Effective PPI | Images changed | PSNR RGB (mean) | Worst 256-px area | Time |", "|---|---|---|---|---|---|---|---|---|---|"]
    for r in rows:
        e = r["eff_ppi"]; md.append(f'| {r["doc"]} | {r["preset"]} | {kb(r["original"])} | {kb(r["optimised"])} | {r["reduction"]*100:.1f}% | {"—" if e[0] is None else (e[0] if e[0]==e[1] else f"{e[0]}–{e[1]}")} | {r["images"]} | {r["psnr_db"]} dB | {r["worst_tile_db"]} dB | {r["seconds"]} s |')
    md += ["", "Warnings raised:", ""] + sorted({f'- {r["doc"]} / {r["preset"]}: {w}' for r in rows for w in r["warnings"]})
    (OUT / "bench.md").write_text("\n".join(md)); print("\n".join(md))

if __name__ == "__main__": main()
