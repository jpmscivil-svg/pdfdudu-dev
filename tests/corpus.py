"""
The Lab corpus: 10 representative PDFs, generated (nothing personal, nothing downloaded), so the
emulator experiments and the benchmarks always run on the same documents.

Chromium-printed files have real subset-embedded TrueType fonts (the case that matters most for
native text editing); pdf-lib files cover scans, photos, forms and standard (non-embedded) fonts;
pypdf adds incremental revisions and rotations; one signed file is written byte by byte.

Run:  python tests/corpus.py <output dir>
"""
import base64, io, json, socket, sys, threading
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import pypdf
sys.path.insert(0, str(Path(__file__).parent))
from helpers import App, WEB_STUB, WWW, sync_playwright
from test_tools import JPEG_CANVAS
from test_review13 import signed_by_hand

PARA = ("O arrendatário obriga-se a pagar a renda até ao dia oito de cada mês, por transferência bancária, "
        "e a manter o locado em bom estado de conservação. As partes acordam ainda que qualquer alteração "
        "a este contrato será feita por escrito e assinada por ambas. ")

def report_html(pages, title):
    rows = "".join(f"<tr><td>{i}</td><td>Item {i}</td><td>{i*37 % 1000},{i % 100:02d} €</td></tr>" for i in range(1, 16))
    svg = ('<svg width="520" height="180" xmlns="http://www.w3.org/2000/svg"><rect width="520" height="180" fill="#f4f0f6"/>'
           + "".join(f'<rect x="{20+i*48}" y="{170-(i*29 % 140)}" width="30" height="{i*29 % 140}" fill="#c2185b"/>' for i in range(10))
           + '<polyline fill="none" stroke="#222" stroke-width="2" points="' + " ".join(f"{35+i*48},{160-(i*41 % 120)}" for i in range(10)) + '"/></svg>')
    body = []
    for p in range(pages):
        body.append(f"<section><h1>{title} — secção {p+1}</h1>" + "".join(f"<p>{PARA}</p>" for _ in range(4))
                    + (f"<table><tr><th>N.º</th><th>Descrição</th><th>Valor</th></tr>{rows}</table>" if p % 2 == 0 else svg)
                    + "</section>")
    css = ("body{font-family:'DejaVu Serif','Liberation Serif',serif;font-size:11pt;margin:0} section{page-break-after:always}"
           "h1{font-family:'DejaVu Sans','Liberation Sans',sans-serif;font-size:16pt;color:#880e4f}"
           "table{border-collapse:collapse;width:100%} td,th{border:1px solid #999;padding:3px 6px}")
    return f"<html><head><meta charset='utf-8'><style>{css}</style></head><body>{''.join(body)}</body></html>"

def main(out):
    out = Path(out); out.mkdir(parents=True, exist_ok=True)
    s = socket.socket(); s.bind(("127.0.0.1", 0)); port = s.getsockname()[1]; s.close()
    class Q(SimpleHTTPRequestHandler):
        def log_message(self, *a): pass
    h = ThreadingHTTPServer(("127.0.0.1", port), partial(Q, directory=str(WWW))); threading.Thread(target=h.serve_forever, daemon=True).start()
    with sync_playwright() as p:
        b = p.chromium.launch()
        a = App(b, f"http://127.0.0.1:{port}/index.html", WEB_STUB, out)
        a.ctx.set_default_timeout(240000)
        def chromium_pdf(name, html):
            pg = a.ctx.new_page(); pg.set_content(html); data = pg.pdf(format="A4", margin={"top": "18mm", "bottom": "18mm", "left": "18mm", "right": "18mm"}); pg.close()
            (out / name).write_bytes(data); return out / name
        c01 = chromium_pdf("c01-report.pdf", report_html(5, "Relatório"))
        chromium_pdf("c02-large-200p.pdf", report_html(200, "Manual"))
        a.make_pdf("c03-scan-300ppi.pdf", JPEG_CANVAS + "for (let i=0;i<3;i++){ const jb=await jpegCanvas(2480,3508,(x,w,h)=>textScan(x,w,h,i*.7),.85); const img=await d.embedJpg(jb); d.addPage([595.28,841.89]).drawImage(img,{x:0,y:0,width:595.28,height:841.89}); }")
        a.make_pdf("c04-photo-brochure.pdf", JPEG_CANVAS + "for (let i=0;i<4;i++){ const png=await pngCanvas(1800,1200,(x,w,h)=>{ x.translate(-i*211,-i*97); photo(x,w+800,h+400); }); const img=await d.embedPng(png), p=d.addPage([595.28,841.89]); p.drawImage(img,{x:40,y:300,width:515,height:343}); p.drawText('Brochura, página '+(i+1),{x:40,y:760,size:18,font:f}); }")
        a.make_pdf("c05-form.pdf", """const form=d.getForm(); for (let i=0;i<2;i++){ const p=d.addPage([595,842]); p.drawText('Formulário de candidatura '+(i+1),{x:56,y:780,size:16,font:f});
            for (let k=0;k<6;k++){ p.drawText('Campo '+k,{x:56,y:712-k*48,size:11,font:f}); const t=form.createTextField('c'+i+'_'+k); t.setText(k%2?'':'valor '+k); t.addToPage(p,{x:160,y:700-k*48,width:280,height:24}); }
            const c=form.createCheckBox('ok'+i); c.addToPage(p,{x:56,y:380,width:16,height:16}); }""")
        (out / "c06-signed.pdf").write_bytes(signed_by_hand())
        w = pypdf.PdfWriter(io.BytesIO(c01.read_bytes()), incremental=True); w.add_metadata({"/Title": "Relatório revisto"}); o = io.BytesIO(); w.write(o)
        (out / "c07-incremental.pdf").write_bytes(o.getvalue())
        r = pypdf.PdfReader(io.BytesIO(c01.read_bytes())); w = pypdf.PdfWriter()
        for i, pg in enumerate(r.pages):
            w.add_page(pg)
            if i % 3 == 1: w.pages[-1].rotate(90)
            if i % 3 == 2: w.pages[-1].rotate(180)
        o = io.BytesIO(); w.write(o); (out / "c08-rotated.pdf").write_bytes(o.getvalue())
        a.make_pdf("c09-standard-fonts.pdf", "for (let i=0;i<20;i++){ const p=d.addPage([595.28,841.89]); for (let k=0;k<40;k++) p.drawText('Cláusula '+(i*40+k)+': as partes acordam o seguinte, nos termos da lei.',{x:50,y:790-k*18,size:10,font:f}); }")
        chromium_pdf("c10-vector-chart.pdf", report_html(2, "Gráficos").replace("<table", "<table style='display:none'"))
        a.close(); b.close()
    meta = {f.name: {"bytes": f.stat().st_size, "pages": len(pypdf.PdfReader(str(f)).pages)} for f in sorted(out.glob("c*.pdf"))}
    (out / "corpus.json").write_text(json.dumps(meta, indent=1)); print(json.dumps(meta, indent=1))
    h.shutdown()

if __name__ == "__main__":
    main(sys.argv[1] if len(sys.argv) > 1 else "corpus")
