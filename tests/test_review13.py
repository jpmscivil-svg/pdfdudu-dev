"""
PDF Dudu 1.3 — regression tests for GPT review 1.2 (P-01 … P-20). Each test names the finding it guards.
"""
import base64, hashlib, io, json, re, time, zlib
import xml.etree.ElementTree as ET
import numpy as np
import pypdf
import pytest
from PIL import Image
from helpers import App, WEB_STUB, ANDROID_STUB, pdf_text, raw_contains
from test_tools import mk, engine, inspect, open_inspector, dismiss_info, scan_pdf, JPEG_CANVAS, _tmp

def img_of(out, page=0, k=0):
    return pypdf.PdfReader(io.BytesIO(out)).pages[page].images[k]

def choose(app, label):
    app.pg.wait_for_selector("#mAsk.show"); app.pg.locator(".choice", has_text=label).first.click()

# ---------------------------------------------------------------- P-01: no automatic 1-bit on almost-white pages

def test_p01_faint_colour_marks_never_thresholded(web):
    path = mk(web, "quase-branco.pdf", """const png=await pngCanvas(2480,3508,(x,w,h)=>{ x.fillStyle='#fff'; x.fillRect(0,0,w,h);
        x.fillStyle='rgb(220,220,220)'; x.fillRect(300,300,600,40);                       // faint grey mark
        x.fillStyle='rgb(210,30,30)'; x.beginPath(); x.arc(1500,800,18,0,7); x.fill();      // small red dot
        x.strokeStyle='rgb(30,40,160)'; x.lineWidth=3; x.beginPath(); x.moveTo(400,2000); x.bezierCurveTo(500,1900,700,2100,900,1980); x.stroke(); });
      const img=await d.embedPng(png); d.addPage([297.6,419.5]).drawImage(img,{x:0,y:0,width:297.6,height:419.5});""")
    st, out = engine(web, "optimise", path, {"preset": "standard"})
    im = img_of(out).image.convert("RGB"); a = np.asarray(im).astype(int)
    assert img_of(out).image.mode != "1", st["stats"]["changed"]
    sx, sy = im.size[0] / 2480, im.size[1] / 3508
    assert 200 <= a[int(320*sy), int(600*sx)].mean() <= 235                                  # faint grey still there
    r, g, b = a[int(800*sy), int(1500*sx)]; assert r > 150 and g < 100                        # still red
    sig = a[int(1900*sy):int(2100*sy), int(400*sx):int(900*sx)]; assert (sig[..., 2] - sig[..., 0] > 60).any()   # blue stroke kept

def test_p01_true_black_white_is_stored_1bit(web):
    path = mk(web, "pb.pdf", """const png=await pngCanvas(2480,3508,(x,w,h)=>{ x.fillStyle='#fff'; x.fillRect(0,0,w,h); x.fillStyle='#000'; let r=7; for (let i=0;i<60000;i++){ r=(r*1103515245+12345)&0x7fffffff; x.fillRect(r%w, (r>>8)%h, 3, 3); } });
      const img=await d.embedPng(png); d.addPage([297.6,419.5]).drawImage(img,{x:0,y:0,width:297.6,height:419.5});""")
    st, out = engine(web, "optimise", path, {"preset": "lossless"})
    assert st["stats"]["images"] == 0                                                         # lossless never touches pixels
    st, out = engine(web, "optimise", path, {"preset": "archival"})
    assert "1-bit" in json.dumps(st["stats"]["changed"]) and img_of(out).image.mode == "1"     # pixels already pure black/white → exact 1-bit

# ---------------------------------------------------------------- P-02: lossless is lossless; cleaning refused

def test_p02_lossless_keeps_exact_samples_and_compresses_raw(web):
    path = mk(web, "cru.pdf", """const W=600,H=400, raw=new Uint8Array(W*H*3); for (let i=0;i<W*H;i++){ const v=100+(i%97); raw[i*3]=v; raw[i*3+1]=v+1; raw[i*3+2]=v; }
      const s=d.context.stream(raw,{Type:'XObject',Subtype:'Image',Width:W,Height:H,ColorSpace:'DeviceRGB',BitsPerComponent:8}); const ref=d.context.register(s);
      const p=d.addPage([595,842]); p.node.setXObject(PDFLib.PDFName.of('Im0'), ref); p.pushOperators(PDFLib.pushGraphicsState(), PDFLib.concatTransformationMatrix(400,0,0,266,50,300), PDFLib.drawObject('Im0'), PDFLib.popGraphicsState());""")
    st, out = engine(web, "optimise", path, {"preset": "lossless"})
    a = pypdf.PdfReader(io.BytesIO(path.read_bytes())).pages[0]["/Resources"]["/XObject"]["/Im0"].get_object().get_data()
    b = pypdf.PdfReader(io.BytesIO(out)).pages[0]["/Resources"]["/XObject"]["/Im0"].get_object()
    assert b.get_data() == a and b["/ColorSpace"] == "/DeviceRGB"                             # identical samples, channels included
    assert b["/Filter"] == "/FlateDecode" and len(out) < path.stat().st_size / 3
    r = web.ev("""async (b) => { try { await PDFTools.optimise(Uint8Array.from(atob(b), c=>c.charCodeAt(0)), {preset:'lossless', clean:{ops:{whiten:true}, strength:'gentle'}}); return 'ok'; } catch(e){ return e.user; } }""", base64.b64encode(path.read_bytes()).decode())
    assert "não permite limpar" in r

# ---------------------------------------------------------------- P-03: what is inspected is what is transformed

def two_docs(app):
    a = mk(app, "A.pdf", "d.setTitle('Documento A'); for (let i=0;i<2;i++) d.addPage([595,842]).drawText('Página A'+i+' com texto suficiente aqui',{x:50,y:700,size:12,font:f});")
    b = mk(app, "B.pdf", """d.setTitle('Documento B'); const p=d.addPage([595,842]); p.drawText('Página B assinada com texto suficiente',{x:50,y:700,size:12,font:f});
      const sig=d.context.register(d.context.obj({Type:'Sig',Filter:'Adobe.PPKLite',ByteRange:[0,10,20,30],Contents:PDFLib.PDFHexString.of('00'.repeat(32))}));
      const fld=d.context.register(d.context.obj({FT:'Sig',T:PDFLib.PDFString.of('S1'),V:sig,Type:'Annot',Subtype:'Widget',Rect:[0,0,0,0],P:p.ref}));
      p.node.set(PDFLib.PDFName.of('Annots'), d.context.obj([fld])); d.catalog.set(PDFLib.PDFName.of('AcroForm'), d.context.obj({Fields:[fld]}));""")
    return a, b

def test_p03_scope_original_file_vs_current_document(web):
    a, b = two_docs(web)
    web.open(a); web.pg.set_input_files("#fMerge", str(b)); web.idle(); time.sleep(.6); dismiss_info(web)
    assert web.ev("__dudu.S.pages.length") == 3
    web.menu("Inspetor e otimização"); choose(web, "Ficheiro original: A.pdf")
    web.pg.wait_for_function("window.__dudu.IS.R", timeout=20000)
    assert web.ev("__dudu.IS.R.file.pages") == 2 and web.ev("__dudu.IS.src.scope") == "source"
    assert "Para editar metadados" in (web.pg.click("[data-tab=meta]") or web.pg.text_content("#inBody"))
    web.pg.click("[data-tab=opt]"); web.pg.click("[data-act=opt]"); web.pg.wait_for_function("window.__dudu.IS.opt", timeout=60000)
    web.pg.click("[data-act=saveopt]"); name, data = web.saved(1)
    assert name == "A-otimizado.pdf" and len(pypdf.PdfReader(io.BytesIO(data)).pages) == 2
    web.pg.click("#inClose")
    web.menu("Inspetor e otimização"); choose(web, "Documento atual"); web.pg.wait_for_function("window.__dudu.IS.R", timeout=20000)
    assert web.ev("__dudu.IS.R.file.pages") == 3
    web.pg.click("[data-tab=opt]"); web.pg.click("[data-act=opt]")
    web.pg.wait_for_selector("#mAsk.show"); assert "assinatura digital" in web.pg.text_content("#aBody")    # B is signed, even if not inspected first
    web.pg.click("#aCancel")

def test_p03_new_document_closes_the_session(android, server):
    a, b = two_docs(android); android.open(a)
    android.menu("Inspetor e otimização"); android.pg.wait_for_function("window.__dudu.IS.R", timeout=20000)
    android.ev(f"setTimeout(()=>window.__openFromUrl({json.dumps(server.replace('index.html','sample.pdf'))}, 'outro.pdf'))")
    android.pg.wait_for_function("document.getElementById('name').textContent==='outro.pdf'")
    assert not android.ev("document.getElementById('insp').classList.contains('show')") and android.ev("__dudu.IS.src") is None

# ---------------------------------------------------------------- P-04 / P-05: action chains, attachments, honest residual

def actions_pdf(app):
    return mk(app, "acoes.pdf", """d.setAuthor('Joana Secreta'); const p=d.addPage([595,842]); p.drawText('Assinado: Joana Secreta',{x:50,y:700,size:14,font:f});
      const C=d.context, S=PDFLib.PDFString.of, N=PDFLib.PDFName.of;
      const js=C.register(C.obj({S:'JavaScript', JS:S('app.alert(1)')}));
      d.catalog.set(N('OpenAction'), C.obj({S:'GoTo', D:[p.ref,'Fit'], Next:js}));
      const o=C.nextRef(), it=C.nextRef(); C.assign(it, C.obj({Title:S('Ir para o site'), Parent:o, A:{S:'URI', URI:S('https://x.pt'), Next:[{S:'Launch', F:S('calc.exe')}]}}));
      C.assign(o, C.obj({Type:'Outlines', First:it, Last:it, Count:1})); d.catalog.set(N('Outlines'), o);
      const ef=C.register(C.stream('anexo secreto',{Type:'EmbeddedFile'})), fs=C.register(C.obj({Type:'Filespec', F:S('a.txt'), EF:{F:ef}}));
      const lnk=C.register(C.obj({Type:'Annot',Subtype:'Link',Rect:[50,100,200,120],A:{S:'SubmitForm', F:S('https://x.pt/s'), Next:{S:'GoToE', T:{R:'C', N:S('a.txt')}, F:fs}}}));
      const fa=C.register(C.obj({Type:'Annot',Subtype:'FileAttachment',Rect:[300,100,320,120],FS:fs}));
      p.node.set(N('Annots'), C.obj([lnk, fa])); p.node.set(N('AF'), C.obj([fs]));""")

def reachable_types(data):
    r = pypdf.PdfReader(io.BytesIO(data)); found, seen = set(), set(); st = [r.trailer]
    while st:
        o = st.pop()
        if isinstance(o, pypdf.generic.IndirectObject):
            if o.idnum in seen: continue
            seen.add(o.idnum); o = o.get_object()
        if isinstance(o, dict):
            if "/S" in o: found.add(str(o["/S"]))
            if o.get("/Type") == "/EmbeddedFile": found.add("EmbeddedFile")
            if "/EF" in o: found.add("EF")
            st.extend(v for k, v in o.items() if k not in ("/Parent", "/P"))
        elif isinstance(o, list): st.extend(o)
    return found

def test_p04_action_chains_and_attachments_removed_and_verified(web):
    path = actions_pdf(web)
    before = reachable_types(path.read_bytes()); assert {"/JavaScript", "/Launch", "/SubmitForm", "/GoToE", "/URI", "EmbeddedFile"} <= before
    r, out = engine(web, "privacyClean", path, {"scripts": True, "attachments": True, "links": True})
    after = reachable_types(out)
    assert not ({"/JavaScript", "/Launch", "/SubmitForm", "/GoToE", "/URI", "EmbeddedFile", "EF"} & after), after
    assert "/GoTo" in after                                                                   # the harmless part of the chain survives
    rd = pypdf.PdfReader(io.BytesIO(out)); assert rd.outline[0].title == "Ir para o site"   # bookmark kept, its actions gone
    assert all(x["status"] == "removed" for x in r["residual"] if x["cat"] in ("scripts", "attachments", "links")), r["residual"]

def test_p05_values_in_page_hex_strings_are_reported_not_hidden(web):
    path = actions_pdf(web)
    r, out = engine(web, "privacyClean", path, {"info": True, "xmp": True, "private": True})
    v = next(x for x in r["residual"] if x["cat"] == "values")
    assert v["status"] == "retained" and any("Joana Secreta" in f for f in v["found"])       # it is on the page (hex-encoded text)
    info = next(x for x in r["residual"] if x["cat"] == "info"); assert info["status"] == "removed"
    old = pypdf.PdfReader(io.BytesIO(path.read_bytes())).trailer.get("/ID"); new = pypdf.PdfReader(io.BytesIO(out)).trailer.get("/ID")
    assert new is not None and old != new                                                     # file identifier replaced

# ---------------------------------------------------------------- P-06: no original metadata in reports of the safe copy

def test_p06_reports_after_redaction_do_not_leak(web):
    path = mk(web, "titulo-secreto.pdf", """d.setTitle('NIF SEGREDO_555'); d.setAuthor('Pessoa Confidencial'); const p=d.addPage([595,842]);
      p.drawText('NIF: SEGREDO_555',{x:56,y:700,size:14,font:f}); p.drawText('Resto do documento visível',{x:56,y:600,size:14,font:f});""")
    web.open(path); b = web.page_box(); h = b["height"]; web.cover(0, 20, h*(1-712/842), b["width"]-20, h*(1-690/842))
    web.menu("Inspetor e otimização"); choose(web, "Documento atual"); web.pg.wait_for_function("window.__dudu.IS.R", timeout=20000)
    web.pg.click("[data-act=md]"); choose(web, "Exportar na mesma"); _, md = web.saved(1)
    assert b"SEGREDO" not in md and b"Pessoa Confidencial" not in md
    web.pg.click("[data-tab=opt]"); web.pg.click("[data-act=opt]"); web.pg.wait_for_function("window.__dudu.IS.opt", timeout=60000)
    web.pg.click("[data-act=mdopt]"); choose(web, "Exportar"); name, md2 = web.saved(2)
    assert name.endswith("-otimizado-relatorio.md") and b"SEGREDO" not in md2 and b"Pessoa Confidencial" not in md2
    web.pg.click("[data-act=saveopt]"); _, pdf = web.saved(3)
    m = pypdf.PdfReader(io.BytesIO(pdf)).metadata or {}
    assert "SEGREDO" not in json.dumps({k: str(v) for k, v in m.items()}) and not raw_contains(pdf, b"SEGREDO")
    web.pg.click("#inClose"); web.menu("Inspetor e otimização"); choose(web, "Ficheiro original")
    web.pg.wait_for_function("window.__dudu.IS.R", timeout=20000); web.pg.click("[data-act=md]")
    web.pg.wait_for_selector("#mAsk.show"); assert web.pg.text_content("#aTitle") == "Relatório do ficheiro ORIGINAL"

def test_p06_saving_with_real_erase_drops_typed_metadata(web):
    path = mk(web, "m.pdf", "d.setTitle('Antigo'); const p=d.addPage([595,842]); p.drawText('Linha com SEGREDO_1',{x:56,y:700,size:14,font:f});")
    web.open(path); web.ev("__dudu.S.meta={title:'Título escrito antes'}")
    b = web.page_box(); h = b["height"]; web.cover(0, 20, h*(1-712/842), b["width"]-20, h*(1-690/842))
    web.pg.click("#bSave"); choose(web, "Apagar de verdade"); _, data = web.saved(1)
    m = pypdf.PdfReader(io.BytesIO(data)).metadata
    assert "/Title" not in m and m["/Producer"] == "PDF Dudu"

# ---------------------------------------------------------------- P-07 / P-08: unknown uses and transparency are never touched

def test_p07_image_also_used_in_annotation_appearance_is_kept(web):
    path = mk(web, "ap.pdf", """const jb=await jpegCanvas(2400,2400,(x,w,h)=>photo(x,w,h)); const img=await d.embedJpg(jb), p=d.addPage([595,842]);
      p.drawImage(img,{x:50,y:600,width:100,height:100});                                    // small use on the page (1728 PPI)
      const C=d.context, ap=C.register(C.stream('q 500 0 0 500 0 0 cm /Im1 Do Q',{Type:'XObject',Subtype:'Form',BBox:[0,0,500,500],Resources:{XObject:{Im1:img.ref}}}));
      const an=C.register(C.obj({Type:'Annot',Subtype:'Stamp',Rect:[40,40,540,540],AP:{N:ap}})); p.node.set(PDFLib.PDFName.of('Annots'), C.obj([an]));""")
    R = inspect(web, path); assert R["images"][0]["complete"] is False
    st, out = engine(web, "optimise", path, {"preset": "standard"})
    assert st["stats"]["images"] == 0 and any("anotações" in k["why"] for k in st["stats"]["skipped"])
    assert img_of(out).image.size == (2400, 2400)

def test_p08_images_with_transparency_are_kept(web):
    path = mk(web, "alfa.pdf", """const png=await pngCanvas(2000,2000,(x,w,h)=>{ photo(x,w,h); x.clearRect(0,0,600,600); }); const img=await d.embedPng(png);
      d.addPage([595,842]).drawImage(img,{x:0,y:200,width:200,height:200});""")
    st, out = engine(web, "optimise", path, {"preset": "standard"})
    assert st["stats"]["images"] == 0 and any("transparência" in k["why"] for k in st["stats"]["skipped"])

# ---------------------------------------------------------------- P-09: XMP editing

XMP_ALIAS = """<?xpacket begin=""?><x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">
<rdf:Description rdf:about="" xmlns:d="http://purl.org/dc/elements/1.1/"><d:title><rdf:Alt><rdf:li xml:lang="x-default">Antigo</rdf:li><rdf:li xml:lang="pt">Antigo PT</rdf:li><rdf:li xml:lang="en">Old EN</rdf:li></rdf:Alt></d:title></rdf:Description>
</rdf:RDF></x:xmpmeta><?xpacket end="w"?>"""

def xmp_title(app, xmp, title):
    return app.ev("""async ([x, t]) => { const d=await PDFLib.PDFDocument.create(); d.addPage();
      d.catalog.set(PDFLib.PDFName.of('Metadata'), d.context.register(d.context.stream(x,{Type:'Metadata',Subtype:'XML'})));
      const rep=PDFTools.applyMeta(d, {title:t}); const m=d.context.lookup(d.catalog.get(PDFLib.PDFName.of('Metadata')));
      return {rep, xmp:new TextDecoder().decode(m.contents)}; }""", [xmp, title])

def test_p09_xmp_dollar_patterns_prefix_alias_and_languages(web):
    r = xmp_title(web, XMP_ALIAS, "Preço $1 $& $` fim")
    assert r["rep"]["xmp"] == "atualizado"
    root = ET.fromstring(re.sub(r"<\?xpacket[^>]*\?>", "", r["xmp"]))
    DC = "{http://purl.org/dc/elements/1.1/}"; RDF = "{http://www.w3.org/1999/02/22-rdf-syntax-ns#}"; XML = "{http://www.w3.org/XML/1998/namespace}"
    titles = root.findall(f".//{DC}title"); assert len(titles) == 1                           # no duplicate dc:title under another prefix
    lis = {li.get(f"{XML}lang"): li.text for li in titles[0].iter(f"{RDF}li")}
    assert lis == {"x-default": "Preço $1 $& $` fim", "pt": "Antigo PT", "en": "Old EN"}

def test_p09_unsupported_xmp_is_not_written(web):
    bad = XMP_ALIAS.replace("</rdf:Description>", "")                                      # malformed
    r = xmp_title(web, bad, "Novo")
    assert r["rep"]["xmp"].startswith("não atualizado") and r["xmp"] == bad

# ---------------------------------------------------------------- P-10: predictors

def png_filter(rows, bpp, ft):
    out, prev = bytearray(), bytes(len(rows[0]))
    for r in rows:
        line = bytearray([ft])
        for i, v in enumerate(r):
            a = r[i-bpp] if i >= bpp else 0; b = prev[i]; c = prev[i-bpp] if i >= bpp else 0
            if ft == 0: p = 0
            elif ft == 1: p = a
            elif ft == 2: p = b
            elif ft == 3: p = (a + b) // 2
            else:
                pp = a + b - c; pa, pb, pc = abs(pp-a), abs(pp-b), abs(pp-c); p = a if pa <= pb and pa <= pc else b if pb <= pc else c
            line.append((v - p) & 255)
        out += line; prev = r
    return bytes(out)

def unpredict(app, data, parms):
    return app.ev("""async ([b, p]) => { const d=await PDFLib.PDFDocument.create(); try { const u=PDFTools.unpredict(Uint8Array.from(atob(b),c=>c.charCodeAt(0)), d.context.obj(p), d.context); return Array.from(u); } catch(e){ return 'refused'; } }""",
                  [base64.b64encode(data).decode(), parms])

def test_p10_png_predictors_match_an_independent_encoder_and_reject_malformed(web):
    rng = np.random.default_rng(1); W, H = 7, 5
    rows = [bytes(rng.integers(0, 256, W*3, dtype=np.uint8)) for _ in range(H)]
    for ft in range(5):
        assert unpredict(web, png_filter(rows, 3, ft), {"Predictor": 15, "Colors": 3, "Columns": W}) == list(b"".join(rows)), ft
    good = png_filter(rows, 3, 4)
    assert unpredict(web, good[:-1], {"Predictor": 15, "Colors": 3, "Columns": W}) == "refused"          # truncated row
    assert unpredict(web, bytes([9]) + good[1:], {"Predictor": 15, "Colors": 3, "Columns": W}) == "refused"   # filter type 9
    assert unpredict(web, good, {"Predictor": 7, "Colors": 3, "Columns": W}) == "refused"                # not a predictor
    tiff = bytes(rng.integers(0, 256, 30, dtype=np.uint8))
    assert unpredict(web, tiff[:-1], {"Predictor": 2, "Colors": 3, "Columns": 5}) == "refused"

# ---------------------------------------------------------------- P-11: deskew only where safe

def test_p11_page_with_link_is_not_rotated(web):
    path = mk(web, "torto-link.pdf", """const jb=await jpegCanvas(1240,1754,(x,w,h)=>textScan(x,w,h,2)); const img=await d.embedJpg(jb), p=d.addPage([595.28,841.89]);
      p.drawImage(img,{x:0,y:0,width:595.28,height:841.89});
      const l=d.context.register(d.context.obj({Type:'Annot',Subtype:'Link',Rect:[50,50,200,70],A:{S:'URI',URI:PDFLib.PDFString.of('https://x.pt')}})); p.node.set(PDFLib.PDFName.of('Annots'), d.context.obj([l]));""")
    st, out = engine(web, "optimise", path, {"preset": "standard", "clean": {"ops": {"deskew": True}, "strength": "gentle"}})
    assert not any("endireitada" in o for o in st["stats"]["ops"]) and any("não endireitada" in w for w in st["stats"]["warnings"])

def skew_numpy(png_bytes):
    """Independent skew estimate (projection profile with numpy, not the app's code). Degrees, + = lines go down to the right."""
    a = np.asarray(Image.open(io.BytesIO(png_bytes)).convert("L")); ys, xs = np.nonzero(a < 110)
    def score(t): b = np.round(ys - xs*np.tan(np.radians(t))).astype(int); return (np.bincount(b - b.min())**2).sum()
    ts = np.arange(-4, 4.001, .05); return float(ts[np.argmax([score(t) for t in ts])])

def render_png(app, pdf):
    b64 = app.ev("""async (b) => { const u=Uint8Array.from(atob(b), c=>c.charCodeAt(0)); const doc=await __dudu.pdfjs.getDocument({data:u}).promise; const pg=await doc.getPage(1);
      const v=pg.getViewport({scale:1.2}), c=document.createElement('canvas'); c.width=v.width; c.height=v.height; const x=c.getContext('2d'); x.fillStyle='#fff'; x.fillRect(0,0,c.width,c.height);
      await pg.render({canvasContext:x, viewport:v}).promise; return c.toDataURL('image/png').split(',')[1]; }""", base64.b64encode(pdf).decode())
    return base64.b64decode(b64)

def test_p11_p20_deskew_measured_independently(web):
    path = mk(web, "torto2.pdf", """const jb=await jpegCanvas(1240,1754,(x,w,h)=>textScan(x,w,h,2)); const img=await d.embedJpg(jb), p=d.addPage([595.28,841.89]);
      p.drawImage(img,{x:0,y:0,width:595.28,height:841.89});""")
    before = skew_numpy(render_png(web, path.read_bytes())); assert abs(before - 2) < .3, before
    st, out = engine(web, "optimise", path, {"preset": "standard", "clean": {"ops": {"deskew": True}, "strength": "gentle"}})
    after = skew_numpy(render_png(web, out)); assert abs(after) < .3, after

# ---------------------------------------------------------------- P-12: dedupe / sweep safety

def test_p12_same_size_streams_differing_in_one_byte_are_not_merged(web):
    path = mk(web, "quase-iguais.pdf", """const W=300,H=200; for (let k=0;k<2;k++){ const raw=new Uint8Array(W*H*3).fill(128); raw[W*H*3-1]=k; const s=d.context.flateStream(raw,{Type:'XObject',Subtype:'Image',Width:W,Height:H,ColorSpace:'DeviceRGB',BitsPerComponent:8});
      const ref=d.context.register(s); const p=d.addPage([595,842]); p.node.setXObject(PDFLib.PDFName.of('Im0'), ref); p.pushOperators(PDFLib.pushGraphicsState(), PDFLib.concatTransformationMatrix(300,0,0,200,50,300), PDFLib.drawObject('Im0'), PDFLib.popGraphicsState()); }""")
    st, out = engine(web, "optimise", path, {"preset": "lossless"})
    r = pypdf.PdfReader(io.BytesIO(out)); refs = {p["/Resources"]["/XObject"].raw_get("/Im0").idnum for p in r.pages}
    assert len(refs) == 2

def test_p12_deeply_nested_reference_survives_sweep(web):
    path = mk(web, "fundo.pdf", """const keep=d.context.register(d.context.obj({Marker:PDFLib.PDFString.of('ainda aqui')}));
      let o={Deep:keep}; for (let i=0;i<90;i++) o={Next:o}; d.catalog.set(PDFLib.PDFName.of('Custom'), d.context.obj(o)); d.addPage([595,842]);""")
    st, out = engine(web, "optimise", path, {"preset": "lossless"})
    o = pypdf.PdfReader(io.BytesIO(out)).trailer["/Root"]["/Custom"]
    for _ in range(90): o = o["/Next"]
    assert o["/Deep"].get_object()["/Marker"] == "ainda aqui"

# ---------------------------------------------------------------- P-13: revisions and ByteRange

def test_p13_marker_text_inside_a_stream_is_not_a_revision(web):
    path = mk(web, "marcador.pdf", """d.addPage([595,842]); d.catalog.set(PDFLib.PDFName.of('Nota'), d.context.register(d.context.stream('texto startxref\\n123\\n%%EOF e mais 9 0 obj',{})));""")
    R = inspect(web, path)
    assert R["file"]["revisions"] == 1 and "cadeia" in R["file"]["revisionsMethod"]

def signed_by_hand(extra=b""):
    """A minimal PDF written byte by byte, so the signature's ByteRange can frame /Contents exactly."""
    objs = [b"<< /Type /Catalog /Pages 2 0 R /AcroForm << /Fields [4 0 R] /SigFlags 3 >> >>",
            b"<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
            b"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Annots [4 0 R] >>",
            b"<< /FT /Sig /T (A1) /V 5 0 R /Type /Annot /Subtype /Widget /Rect [0 0 0 0] /P 3 0 R >>",
            b"<< /Type /Sig /Filter /Adobe.PPKLite /SubFilter /adbe.pkcs7.detached /ByteRange [0 0000000000 0000000000 0000000000] /Contents <" + b"0"*128 + b"> >>"]
    out = bytearray(b"%PDF-1.7\n"); offs = []
    for n, o in enumerate(objs, 1): offs.append(len(out)); out += b"%d 0 obj\n" % n + o + b"\nendobj\n"
    x = len(out); out += b"xref\n0 6\n0000000000 65535 f \n" + b"".join(b"%010d 00000 n \n" % o for o in offs)
    out += b"trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n%d\n%%%%EOF\n" % x
    l1 = out.index(b"/Contents <") + len(b"/Contents "); o2 = out.index(b">", l1) + 1
    m = re.search(rb"\[0 0000000000 0000000000 0000000000\]", out)
    out[m.start():m.end()] = b"[0 %010d %010d %010d]" % (l1, o2, len(out) - o2)
    return bytes(out)

def test_p13_byterange_whole_file_then_later_revision(web, tmp_path):
    p = tmp_path / "assinado-ok.pdf"; p.write_bytes(signed_by_hand())
    R = inspect(web, p); assert R["forms"]["signatures"][0]["coverage"] == "inteiro" and R["file"]["revisions"] == 1
    w2 = pypdf.PdfWriter(io.BytesIO(p.read_bytes()), incremental=True); w2.add_metadata({"/Title": "depois"}); o = io.BytesIO(); w2.write(o)
    p2 = tmp_path / "assinado-depois.pdf"; p2.write_bytes(o.getvalue())
    R = inspect(web, p2); assert R["forms"]["signatures"][0]["coverage"] == "revisão anterior" and R["file"]["revisions"] == 2
    assert any("versão anterior" in f["text"] for f in R["forensic"])

# ---------------------------------------------------------------- P-14 / P-15: limits, resolution policy, verification

def test_p14_absurd_dimensions_are_refused_before_decoding(web):
    path = mk(web, "enorme.pdf", """const s=d.context.flateStream(new Uint8Array(3000),{Type:'XObject',Subtype:'Image',Width:20000,Height:20000,ColorSpace:'DeviceRGB',BitsPerComponent:8});
      const ref=d.context.register(s); const p=d.addPage([595,842]); p.node.setXObject(PDFLib.PDFName.of('Im0'), ref); p.pushOperators(PDFLib.pushGraphicsState(), PDFLib.concatTransformationMatrix(500,0,0,500,50,200), PDFLib.drawObject('Im0'), PDFLib.popGraphicsState());""")
    st, out = engine(web, "optimise", path, {"preset": "standard"})
    assert any("demasiado grande" in k["why"] for k in st["stats"]["skipped"]) and out

def test_p15_small_gain_keeps_resolution_and_values_are_validated(web):
    path = mk(web, "320.pdf", """const png=await pngCanvas(1333,1333,(x,w,h)=>photo(x,w,h)); const img=await d.embedPng(png); d.addPage([595,842]).drawImage(img,{x:50,y:300,width:300,height:300});""")
    st, out = engine(web, "optimise", path, {"preset": "standard"})                         # 320 → 300 PPI is < 13 % gain
    assert img_of(out).image.size == (1333, 1333) and all(v["ok"] for v in st["stats"]["verify"])
    for bad in ({"preset": "custom", "ppi": 0}, {"preset": "standard", "print": [0, -5]}):
        r = web.ev("""async ([b,o]) => { try { await PDFTools.optimise(Uint8Array.from(atob(b), c=>c.charCodeAt(0)), o); return 'ok'; } catch(e){ return e.user; } }""", [base64.b64encode(path.read_bytes()).decode(), bad])
        assert r and r != "ok"

# ---------------------------------------------------------------- P-16: failed append leaves the document exactly as it was

def test_p16_failed_merge_rolls_back_completely(web):
    a, b = two_docs(web); web.open(a); web.stroke()
    before = web.ev("JSON.stringify({p:__dudu.S.pages.map(p=>p.id), s:__dudu.S.srcs.length, h:__dudu.S.hist.length, r:__dudu.S.rev})")
    web.ev("__dudu.failNextCommit = true")
    web.pg.set_input_files("#fMerge", str(b)); web.info(); web.idle()
    assert web.ev("JSON.stringify({p:__dudu.S.pages.map(p=>p.id), s:__dudu.S.srcs.length, h:__dudu.S.hist.length, r:__dudu.S.rev})") == before
    web.pg.click("#bSave"); _, data = web.saved(1); assert len(pypdf.PdfReader(io.BytesIO(data)).pages) == 2

# ---------------------------------------------------------------- P-17: cancellation and stale results

def test_p17_cancel_discards_result_and_original_hash_unchanged(web):
    path = mk(web, "lento2.pdf", """for (let i=0;i<5;i++){ const jb=await jpegCanvas(2480,3508,(x,w,h)=>textScan(x,w,h)); const img=await d.embedJpg(jb); d.addPage([297.6,419.5]).drawImage(img,{x:0,y:0,width:297.6,height:419.5}); }""")
    h0 = hashlib.sha256(path.read_bytes()).hexdigest()
    open_inspector(web, path); web.pg.click("[data-tab=opt]"); web.pg.click("[data-act=opt]")
    web.pg.wait_for_selector("#inProg:not([hidden])"); web.pg.click("#inCancel"); time.sleep(3)
    assert web.ev("__dudu.IS.opt") is None and web.ev("(window.__saves||[]).length") == 0
    src = base64.b64decode(web.ev("(()=>{ const b=__dudu.S.srcs[0].bytes; let s=''; for (let i=0;i<b.length;i+=0x8000) s+=String.fromCharCode.apply(null,b.subarray(i,i+0x8000)); return btoa(s); })()"))
    assert hashlib.sha256(src).hexdigest() == h0
    web.pg.click("#inClose"); assert web.ev("__dudu.IS.R") is None                          # buffers released on close

# ---------------------------------------------------------------- P-18 / P-19: native OCR busy, draft failures

def test_p18_native_ocr_busy_is_reported(android):
    path = scan_pdf(android, "ocr.pdf", ppi=150); android.open(path); android.ev("window.__ocrMode='busy'")
    android.menu("Reconhecer texto"); title, body = android.info()
    assert "anterior ainda está a terminar" in body

def test_p19_draft_failure_warns_and_saving_still_works(web):
    path = mk(web, "quota.pdf", "d.addPage([595,842]).drawText('Texto',{x:50,y:700,size:12,font:f});")
    web.open(path)
    web.ev("(() => { IDBObjectStore.prototype.put = function(){ throw new DOMException('cheio', 'QuotaExceededError'); }; })()")
    web.stroke(); web.pg.wait_for_function("document.getElementById('toast').textContent.includes('cópia de segurança')", timeout=8000)
    web.pg.click("#bSave"); name, data = web.saved(1); assert len(pypdf.PdfReader(io.BytesIO(data)).pages) == 1
