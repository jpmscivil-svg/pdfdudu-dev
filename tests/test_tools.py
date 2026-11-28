"""
PDF Dudu 1.2 — Document Inspector, Smart Optimisation, Scan Cleaning and Privacy tools.

Every test asserts its outcome. Fixtures are generated on the fly (pdf-lib inside the page, pypdf for
encryption and incremental revisions), covering the 15 document types of the development brief.
Engine checks call PDFTools directly in the page; UI checks drive the inspector screen.
"""
import base64, io, json, time
import pypdf
import pytest
from helpers import App, WEB_STUB, ANDROID_STUB, pdf_text, raw_contains

# ---------------------------------------------------------------- helpers

def b64(path): return base64.b64encode(path.read_bytes()).decode()

def engine(app, fn, path_or_bytes, opts=None):
    """Run PDFTools.<fn>(bytes, opts) in the page; returns (result_json, out_bytes|None)."""
    data = path_or_bytes.read_bytes() if hasattr(path_or_bytes, "read_bytes") else path_or_bytes
    r = app.ev("""async ([fn, b, o]) => { const u=Uint8Array.from(atob(b), c=>c.charCodeAt(0));
      const r = await PDFTools[fn](u, o||{}); const out = r.bytes; if (out) delete r.bytes;
      let s=''; if (out) for (let i=0;i<out.length;i+=0x8000) s+=String.fromCharCode.apply(null, out.subarray(i,i+0x8000));
      return {r: JSON.parse(JSON.stringify(r)), b: out ? btoa(s) : null}; }""", [fn, base64.b64encode(data).decode(), opts or {}])
    return r["r"], (base64.b64decode(r["b"]) if r["b"] else None)

def inspect(app, path): return engine(app, "inspect", path, {"name": path.name})[0]

def dismiss_info(app):
    if app.ev("document.getElementById('mInfo').classList.contains('show')"): app.pg.click("#iOk")

def open_inspector(app, path):
    app.open(path); time.sleep(.4); dismiss_info(app)
    app.menu("Inspetor e otimização"); app.pg.wait_for_function("window.__dudu.IS.R", timeout=30000)

JPEG_CANVAS = """async function jpegCanvas(w, h, draw, q=.9){ const c=document.createElement('canvas'); c.width=w; c.height=h; const x=c.getContext('2d'); draw(x,w,h);
  const ab=await new Promise(r=>c.toBlob(b=>b.arrayBuffer().then(r),'image/jpeg',q)); c.width=c.height=0; return new Uint8Array(ab); }
  async function pngCanvas(w, h, draw){ const c=document.createElement('canvas'); c.width=w; c.height=h; const x=c.getContext('2d'); draw(x,w,h);
  const ab=await new Promise(r=>c.toBlob(b=>b.arrayBuffer().then(r),'image/png')); c.width=c.height=0; return new Uint8Array(ab); }
  const textScan=(x,w,h,ang=0)=>{ x.fillStyle='#ece7dc'; x.fillRect(0,0,w,h); x.save(); x.translate(w/2,h/2); x.rotate(ang*Math.PI/180); x.translate(-w/2,-h/2);
    x.fillStyle='#1c1c1c'; x.font=Math.round(w/40)+'px serif'; for (let i=0;i<34;i++) x.fillText('Linha '+i+' do documento digitalizado, com detalhe fino.', w*.08, h*.08+i*h/38); x.restore(); };
  const photo=(x,w,h)=>{ const g=x.createLinearGradient(0,0,w,h); g.addColorStop(0,'#3a7bd5'); g.addColorStop(.5,'#f2c14e'); g.addColorStop(1,'#c0392b'); x.fillStyle=g; x.fillRect(0,0,w,h);
    for (let i=0;i<900;i++){ x.fillStyle=`hsl(${(i*37)%360},70%,${30+(i*13)%50}%)`; x.beginPath(); x.arc((i*97)%w,(i*57)%h,6+(i%23),0,7); x.fill(); } };
"""

def mk(app, name, body):
    return app.make_pdf(name, JPEG_CANVAS + body)

def scan_pdf(app, name="scan600.pdf", ppi=600, page=(297.6, 419.5), extra=""):
    w, h = round(page[0] / 72 * ppi), round(page[1] / 72 * ppi)
    return mk(app, name, f"""const jb=await jpegCanvas({w},{h},(x,w,h)=>textScan(x,w,h));
      const img=await d.embedJpg(jb), p=d.addPage([{page[0]},{page[1]}]); p.drawImage(img,{{x:0,y:0,width:{page[0]},height:{page[1]}}}); {extra}""")

# ---------------------------------------------------------------- 1. vector contract / inspector basics

def test_inspector_digital_contract_properties_and_metadata(web):
    path = mk(web, "contrato.pdf", """d.setTitle('Contrato de prestação'); d.setAuthor('Rita Advogada'); d.setSubject('Serviços'); d.setKeywords(['contrato','2026']);
      d.setLanguage('pt-PT'); for (let i=0;i<3;i++){ const p=d.addPage([595,842]); p.drawText('Cláusula '+(i+1)+': o prestador obriga-se a cumprir.',{x:56,y:760,size:12,font:f});
      p.drawRectangle({x:56,y:700,width:300,height:2,color:rgb(0,0,0)}); }""")
    open_inspector(web, path)
    R = web.ev("__dudu.IS.R")
    assert R["file"]["pages"] == 3 and R["summary"]["digital"] == 3 and R["summary"]["scans"] == 0
    assert R["info"]["Title"] == "Contrato de prestação" and R["info"]["Author"] == "Rita Advogada" and R["lang"] == "pt-PT"
    assert any(f["name"] == "Helvetica" and f["standard"] for f in R["fonts"])
    assert any("Não há imagens" in r for r in R["recs"])
    assert any(p["cat"] == "autor" and "Rita Advogada" in p["values"] for p in R["privacy"])
    web.pg.click("[data-tab=meta]")
    assert web.pg.input_value("#mTitle") == "Contrato de prestação"
    body = web.pg.text_content("#inBody")
    assert "Data do ficheiro" in body and "Dentro do PDF" in body and "sem XMP" in body       # filesystem vs embedded, unknown shown as such


def test_effective_ppi_follows_scale_and_rotation(web):
    path = mk(web, "ppi.pdf", """const jb=await jpegCanvas(1200,1200,(x,w,h)=>photo(x,w,h)); const img=await d.embedJpg(jb), p=d.addPage([595,842]);
      p.drawImage(img,{x:20,y:20,width:288,height:288});                                   // 4 in → 300 PPI
      p.drawImage(img,{x:400,y:400,width:144,height:144,rotate:PDFLib.degrees(90)});      // 2 in, rotated → 600 PPI""")
    R = inspect(web, path)
    im = R["images"][0]
    assert (im["minPpi"], im["maxPpi"]) == (300, 600)
    assert len(im["uses"]) == 2


# ---------------------------------------------------------------- 2. A4-type scan at 600 PPI, UI flow

def test_optimise_600ppi_scan_via_ui_is_smaller_and_keeps_metadata(web):
    path = scan_pdf(web, extra="d.setAuthor('Autor Original'); d.setProducer('Scanner XYZ');")
    open_inspector(web, path)
    assert web.ev("__dudu.IS.R.images[0].minPpi") == 600
    assert any("75%" in r for r in web.ev("__dudu.IS.R.recs"))                    # 600 → 300 PPI removes 75 % of the pixels
    web.pg.click("[data-tab=opt]"); web.pg.click("[data-act=opt]")
    web.pg.wait_for_function("window.__dudu.IS.opt", timeout=60000)
    st = web.ev("__dudu.IS.opt.stats")
    assert st["target"] == 300 and st["effMin"] == 300 and st["images"] == 1
    assert st["reduction"] > 0.5, st
    web.pg.click("[data-act=saveopt]"); name, data = web.saved(1)
    assert name == "scan600-otimizado.pdf"
    r = pypdf.PdfReader(io.BytesIO(data)); assert len(r.pages) == 1
    assert r.metadata["/Author"] == "Autor Original" and r.metadata["/Producer"] == "Scanner XYZ"   # metadata not overwritten
    img = r.pages[0].images[0]; assert img.image.size == (1240, 1748)
    assert web.ev("__dudu.S.srcs[0].bytes.length") == path.stat().st_size                # the open document is untouched


# ---------------------------------------------------------------- 3. colour photos (Flate) → JPEG, structures preserved

def test_optimise_preserves_forms_links_bookmarks_and_ocr_layer(web):
    path = mk(web, "estrutura.pdf", """const png=await pngCanvas(1500,1100,(x,w,h)=>photo(x,w,h)); const img=await d.embedPng(png);
      const p=d.addPage([595,842]); p.drawImage(img,{x:40,y:300,width:500,height:366.7});
      const tf=d.getForm().createTextField('nome'); tf.setText('Maria Silva'); tf.addToPage(p,{x:56,y:200,width:220,height:22});
      p.pushOperators(PDFLib.pushGraphicsState(), PDFLib.setTextRenderingMode(PDFLib.TextRenderingMode.Invisible));
      p.drawText('Texto reconhecido por OCR invisivel',{x:60,y:250,size:12,font:f}); p.pushOperators(PDFLib.popGraphicsState());
      const link=d.context.register(d.context.obj({Type:'Annot',Subtype:'Link',Rect:[56,100,260,120],Border:[0,0,0],A:{Type:'Action',S:'URI',URI:PDFLib.PDFString.of('https://exemplo.pt/termos')}}));
      p.node.set(PDFLib.PDFName.of('Annots'), d.context.obj([...(p.node.Annots()?.asArray()||[]), link]));
      const o=d.context.nextRef(), it=d.context.nextRef(); d.context.assign(it, d.context.obj({Title:PDFLib.PDFString.of('Capítulo 1'),Parent:o,Dest:[p.ref,'Fit']}));
      d.context.assign(o, d.context.obj({Type:'Outlines',First:it,Last:it,Count:1})); d.catalog.set(PDFLib.PDFName.of('Outlines'), o);""")
    R = inspect(web, path)
    assert R["pages"][0]["invText"] > 20 and R["images"][0]["filter"] == "FlateDecode"
    st, out = engine(web, "optimise", path, {"preset": "standard"})
    st = st["stats"]
    assert out and len(out) < path.stat().st_size * 0.5, st                    # Flate photo → JPEG
    assert st["changed"] and "JPEG" in st["changed"][0]["how"]
    r = pypdf.PdfReader(io.BytesIO(out))
    assert r.get_fields()["nome"]["/V"] == "Maria Silva"
    assert any(a.get_object().get("/A", {}).get("/URI") == "https://exemplo.pt/termos" for a in r.pages[0]["/Annots"])
    assert r.outline and r.outline[0].title == "Capítulo 1"
    assert "Texto reconhecido por OCR" in pdf_text(out)
    assert all(v["ok"] for v in st["verify"]), st["verify"]            # structure re-checked on the copy itself


# ---------------------------------------------------------------- lossless, dedup, never larger

def test_lossless_merges_duplicates_without_touching_pixels(web):
    path = mk(web, "dup.pdf", """const jb=await jpegCanvas(800,600,(x,w,h)=>photo(x,w,h)); for (let i=0;i<3;i++){ const img=await d.embedJpg(jb); d.addPage([595,842]).drawImage(img,{x:50,y:300,width:400,height:300}); }""")
    R = inspect(web, path)
    assert sum(len(g) for g in R["duplicates"]) == 3
    st, out = engine(web, "optimise", path, {"preset": "lossless"}); st = st["stats"]
    assert any("repetidos juntados" in o for o in st["ops"]) and st["images"] == 0
    r = pypdf.PdfReader(io.BytesIO(out))
    xo = [p["/Resources"]["/XObject"] for p in r.pages]
    refs = {v.idnum for x in xo for v in x.values()}
    assert len(refs) == 1                                                   # one image object shared by the three pages
    orig = pypdf.PdfReader(io.BytesIO(path.read_bytes())).pages[0].images[0].data
    assert r.pages[0].images[0].data == orig                                # JPEG bytes identical
    assert len(out) < path.stat().st_size


def test_low_resolution_is_warned_not_upscaled(web):
    path = mk(web, "baixa.pdf", """const jb=await jpegCanvas(400,566,(x,w,h)=>textScan(x,w,h)); const img=await d.embedJpg(jb); d.addPage([595,842]).drawImage(img,{x:0,y:0,width:595,height:842});""")
    st, out = engine(web, "optimise", path, {"preset": "standard"}); st = st["stats"]
    assert any("abaixo dos 300" in w for w in st["warnings"])
    assert pypdf.PdfReader(io.BytesIO(out)).pages[0].images[0].image.size == (400, 566)


def test_print_size_changes_the_pixels_needed_not_the_page(web):
    path = scan_pdf(web, "a4.pdf", ppi=300, page=(595.28, 841.89))
    st, out = engine(web, "optimise", path, {"preset": "standard", "print": "A5"}); st = st["stats"]
    w = pypdf.PdfReader(io.BytesIO(out)).pages[0].images[0].image.size[0]
    assert abs(w - 2480 * 148 / 210) < 6, w                                   # 300 PPI at A5 size
    p = pypdf.PdfReader(io.BytesIO(out)).pages[0]; assert round(float(p.mediabox.width)) == 595


def test_no_gain_is_reported(web):
    path = mk(web, "pequeno.pdf", "d.addPage([595,842]).drawText('Só texto',{x:50,y:700,size:12,font:f});")
    st, out = engine(web, "optimise", path, {"preset": "standard"})
    assert any("manter o original" in w for w in st["stats"]["warnings"])


# ---------------------------------------------------------------- scan cleaning: faint content survives

CLEAN_FIXTURE = """(ops, strength) => { const W=1200, H=1600, c=document.createElement('canvas'); c.width=W; c.height=H; const x=c.getContext('2d');
  const g=x.createLinearGradient(0,0,W,0); g.addColorStop(0,'rgb(150,146,140)'); g.addColorStop(.08,'rgb(212,207,198)'); g.addColorStop(1,'rgb(238,234,226)'); x.fillStyle=g; x.fillRect(0,0,W,H);
  x.fillStyle='#151515'; x.font='34px serif'; for (let i=0;i<12;i++) x.fillText('Texto do contrato linha '+i, 150, 120+i*60);
  x.fillRect(560,118,4,4);                                                      // a full stop right after the text
  x.strokeStyle='rgb(188,188,186)'; x.lineWidth=3; x.beginPath(); x.moveTo(200,1100); x.lineTo(900,1160); x.stroke();      // faint pencil
  x.strokeStyle='rgb(30,40,120)'; x.lineWidth=2; x.beginPath(); x.moveTo(700,1300); x.bezierCurveTo(760,1240,820,1360,900,1290); x.stroke();   // signature
  x.fillStyle='rgb(200,40,40)'; x.beginPath(); x.arc(900,500,80,0,7); x.fill();  // stamp
  x.fillStyle='#000'; x.fillRect(600,1450,2,2); x.fillRect(1000,1520,2,2);       // isolated specks
  const pen=(id)=>{ const L=(X,Y)=>{ const o=(Y*W+X)*4; return (id.data[o]*299+id.data[o+1]*587+id.data[o+2]*114)/1000; }; let a=0,b=0; for (let k=0;k<=20;k++){ const X=Math.round(200+700*k/20), Y=Math.round(1100+60*k/20); a+=Math.min(L(X,Y),L(X,Y+1),L(X,Y-1))/21; b+=L(X,Y+14)/21; } return 1-a/b; };
  const id=x.getImageData(0,0,W,H); const penBefore=pen(id); const rep=PDFTools.cleanScan(id, ops, strength, 300); const penAfter=pen(id);
  const L=(X,Y)=>{ const o=(Y*W+X)*4; return (id.data[o]*299+id.data[o+1]*587+id.data[o+2]*114)/1000; }, P=(X,Y)=>{ const o=(Y*W+X)*4; return [id.data[o],id.data[o+1],id.data[o+2]]; };
  let paper=0; for (let X=1000;X<1100;X+=5) for (let Y=1380;Y<1440;Y+=5) paper+=L(X,Y)/240;
  let pencil=0; for (let k=0;k<=20;k++){ const X=Math.round(200+700*k/20), Y=Math.round(1100+60*k/20); pencil+=Math.min(L(X,Y),L(X,Y+1),L(X,Y-1))/21; }
  let shadow=0; for (let Y=1380;Y<1440;Y+=5) shadow+=L(20,Y)/12;
  let sig=255, sigBlue=0; for (let Y=1240;Y<1370;Y++) for (let X=700;X<905;X++){ const v=L(X,Y); if (v<sig){ sig=v; const p=P(X,Y); sigBlue=p[2]-p[0]; } }
  return {rep, paper, pencil, shadow, penBefore, penAfter, stamp:P(900,500), speck:[L(601,1451), L(1001,1521)], stop:L(562,120), sig, sigBlue };
}"""

def test_gentle_cleaning_whitens_paper_but_keeps_pencil_stamp_signature_and_dots(web):
    r = web.ev(f"({CLEAN_FIXTURE})({{shadows:true, whiten:true, speckles:true, contrast:true}}, 'gentle')")
    assert r["paper"] >= 245, r                      # paper is white
    assert r["shadow"] >= 225, r                     # the dark shadow at the edge is lifted
    assert r["penAfter"] >= 0.7 * r["penBefore"] and r["penAfter"] > 0.05, r   # faint pencil keeps most of its contrast
    R, G, B = r["stamp"]; assert R >= 150 and G <= 110, r   # stamp still red
    assert r["stop"] < 110, r                        # full stop next to the text kept
    assert min(r["speck"]) >= 240, r                 # isolated specks removed
    assert r["sig"] < 110 and r["sigBlue"] > 40, r                # blue signature still dark and still blue


def test_grey_and_black_white_warn_about_colour(web):
    r = web.ev(f"({CLEAN_FIXTURE})({{bw:true}}, 'gentle')")
    assert r["rep"]["mono"] and any("colorido" in w for w in r["rep"]["warnings"])
    assert r["pencil"] < 200, r                      # Sauvola keeps faint pencil in gentle mode


def test_deskew_rotates_page_content_and_ocr_text_together(web):
    path = mk(web, "torto.pdf", """const jb=await jpegCanvas(1240,1754,(x,w,h)=>textScan(x,w,h,2)); const img=await d.embedJpg(jb), p=d.addPage([595.28,841.89]);
      p.drawImage(img,{x:0,y:0,width:595.28,height:841.89});
      p.pushOperators(PDFLib.pushGraphicsState(), PDFLib.setTextRenderingMode(PDFLib.TextRenderingMode.Invisible));
      p.drawText('Camada OCR alinhada com a imagem',{x:60,y:700,size:12,font:f,rotate:PDFLib.degrees(-2)}); p.pushOperators(PDFLib.popGraphicsState());""")
    st, out = engine(web, "optimise", path, {"preset": "standard", "clean": {"ops": {"deskew": True}, "strength": "gentle"}}); st = st["stats"]
    assert any("endireitada" in o for o in st["ops"]), st
    assert "Camada OCR alinhada" in pdf_text(out)
    # render the result and measure the remaining skew
    left = web.ev("""async (b) => { const u=Uint8Array.from(atob(b), c=>c.charCodeAt(0)); const doc=await __dudu.pdfjs.getDocument({data:u}).promise; const pg=await doc.getPage(1);
      const v=pg.getViewport({scale:1.5}), c=document.createElement('canvas'); c.width=v.width; c.height=v.height; const x=c.getContext('2d'); x.fillStyle='#fff'; x.fillRect(0,0,c.width,c.height);
      await pg.render({canvasContext:x, viewport:v}).promise; const id=x.getImageData(0,0,c.width,c.height); const a=PDFTools.skewAngle(id); return a.ok ? a.deg : 0; }""", base64.b64encode(out).decode())
    assert abs(left) < 0.5, left


def test_cleaning_preview_before_after(web):
    path = scan_pdf(web, "prev.pdf", ppi=300)
    open_inspector(web, path); web.pg.click("[data-tab=opt]")
    for op in ("whiten", "contrast"): web.pg.locator(f"[data-op={op}]").check()
    web.pg.click("[data-act=prev]"); web.pg.wait_for_function("window.__dudu.IS.prev && window.__dudu.IS.prev.urls", timeout=30000)
    assert web.pg.locator(".ba img").count() == 2
    assert web.ev("__dudu.IS.prev.rep.ops.length") == 2


# ---------------------------------------------------------------- 9/10. metadata, XMP, incremental revisions, privacy

def privacy_fixture(app, tmp):
    p0 = mk(app, "priv0.pdf", """d.setAuthor('Joana Secreta'); d.setTitle('Rascunho confidencial antigo'); d.setCreator('Word 2019'); d.setProducer('Acrobat Distiller');
      d.getInfoDict().set(PDFLib.PDFName.of('Company'), PDFLib.PDFString.of('ACME Lda'));
      const x='<?xpacket begin=""?><x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"><rdf:Description rdf:about="" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:xmpMM="http://ns.adobe.com/xap/1.0/mm/"><dc:creator><rdf:Seq><rdf:li>Joana Secreta</rdf:li></rdf:Seq></dc:creator><dc:title><rdf:Alt><rdf:li xml:lang="x-default">Rascunho confidencial antigo</rdf:li></rdf:Alt></dc:title><xmpMM:DocumentID>uuid:1234</xmpMM:DocumentID></rdf:Description></rdf:RDF></x:xmpmeta><?xpacket end="w"?>';
      d.catalog.set(PDFLib.PDFName.of('Metadata'), d.context.register(d.context.stream(x,{Type:'Metadata',Subtype:'XML'})));
      const p=d.addPage([595,842]); p.drawText('Conteúdo normal do documento.',{x:56,y:760,size:12,font:f});
      const note=d.context.register(d.context.obj({Type:'Annot',Subtype:'Text',Rect:[100,600,120,620],Contents:PDFLib.PDFString.of('Rever isto'),T:PDFLib.PDFString.of('Joana Secreta')}));
      const lnk=d.context.register(d.context.obj({Type:'Annot',Subtype:'Link',Rect:[56,100,260,120],A:{S:'URI',URI:PDFLib.PDFString.of('https://interno.acme.pt')}}));
      p.node.set(PDFLib.PDFName.of('Annots'), d.context.obj([note, lnk]));
      await d.attach(new TextEncoder().encode('dados anexos secretos'), 'anexo.txt', {mimeType:'text/plain'});
      d.catalog.set(PDFLib.PDFName.of('OpenAction'), d.context.obj({S:'JavaScript', JS:PDFLib.PDFString.of('app.alert(1)')}));""")
    w = pypdf.PdfWriter(io.BytesIO(p0.read_bytes()), incremental=True); w.add_metadata({"/Title": "Versão final"})
    out = tmp / "privado.pdf"; buf = io.BytesIO(); w.write(buf); out.write_bytes(buf.getvalue())
    return out


def test_inspector_privacy_history_and_forensics(web, tmp_path):
    path = privacy_fixture(web, tmp_path)
    R = inspect(web, path)
    assert R["file"]["revisions"] == 2 and R["file"]["redefined"] >= 1
    assert R["file"]["older"][0]["info"]["Title"] == "Rascunho confidencial antigo"     # what the previous version said
    cats = {p["cat"] for p in R["privacy"]}
    assert {"autor", "organização", "software", "oculto", "comentários", "anexos", "revisões", "ligações", "scripts"} <= cats, cats
    assert R["xmp"]["creator"] == ["Joana Secreta"] and R["xmp"]["documentID"] == "uuid:1234"
    assert any("Título difere" in f["text"] for f in R["forensic"])         # Info says "Versão final", XMP the old title
    assert any("gravações incrementais" in f["text"] for f in R["forensic"])
    assert "não provam" in R["forensicNote"]
    assert R["scripts"]["openAction"] == "JavaScript" and R["attachments"][0]["name"] == "anexo.txt"


def test_privacy_clean_metadata_only_then_everything(web, tmp_path):
    path = privacy_fixture(web, tmp_path)
    r, out = engine(web, "privacyClean", path, {"info": True, "xmp": True, "private": True})
    assert not raw_contains(out, b"Rascunho confidencial") and not raw_contains(out, b"ACME")      # old revision and custom field gone
    A = inspect(web, _tmp(tmp_path, "a.pdf", out))
    assert A["info"] == {} and A["xmp"] is None and A["file"]["revisions"] == 1
    assert A["annots"]["comments"] == 1 and A["attachments"]                                       # content kept: separate, destructive option
    vals = next(x for x in r["residual"] if x["cat"] == "values")
    assert vals["status"] == "retained" and any("Joana Secreta" in f for f in vals["found"])      # honest: the name is still in the comment
    r2, out2 = engine(web, "privacyClean", path, {"info": True, "xmp": True, "private": True, "comments": True, "attachments": True, "scripts": True, "links": True})
    B = inspect(web, _tmp(tmp_path, "b.pdf", out2))
    assert all(x["status"] == "removed" for x in r2["residual"] if x["cat"] != "values"), r2["residual"]
    assert B["annots"]["comments"] == 0 and not B["attachments"] and not B["annots"]["uris"]
    assert B["scripts"]["openAction"] is None and not B["scripts"]["actions"].get("JavaScript")
    assert not raw_contains(out2, b"dados anexos secretos")
    assert "Conteúdo normal" in pdf_text(out2)


def _tmp(d, n, data): p = d / n; p.write_bytes(data); return p


def test_privacy_ui_flow_saves_clean_copy(web, tmp_path):
    path = privacy_fixture(web, tmp_path)
    open_inspector(web, path)
    assert web.pg.locator("#inBody li.lv-warn").first.is_visible()              # forensic warnings are shown on the summary
    web.pg.click("[data-tab=priv]")
    web.pg.click("[data-act=priv]"); web.pg.wait_for_function("window.__dudu.IS.priv", timeout=30000)
    assert "Verificado no ficheiro novo" in web.pg.text_content("#inBody")
    web.pg.click("[data-act=savepriv]"); name, data = web.saved(1)
    assert name == "privado-limpo.pdf" and pypdf.PdfReader(io.BytesIO(data)).metadata in (None, {}) or not pypdf.PdfReader(io.BytesIO(data)).metadata.get("/Author")


def test_metadata_edit_keeps_info_and_xmp_consistent(web, tmp_path):
    path = privacy_fixture(web, tmp_path)
    open_inspector(web, path); web.pg.click("[data-tab=meta]")
    web.pg.fill("#mTitle", "Título novo & revisto"); web.pg.fill("#mAuthor", "Ana Nova")
    web.pg.click("[data-act=meta]"); web.pg.click("#inClose")
    assert web.ev("__isDirty()")
    web.pg.click("#bSave"); _, data = web.saved(1)
    r = pypdf.PdfReader(io.BytesIO(data))
    assert r.metadata["/Title"] == "Título novo & revisto" and r.metadata["/Author"] == "Ana Nova"
    assert r.metadata["/Creator"] == "Word 2019" and r.metadata["/Producer"] == "Acrobat Distiller"    # history kept
    x = r.xmp_metadata; assert x.dc_title["x-default"] == "Título novo & revisto" and x.dc_creator == ["Ana Nova"]
    web.pg.click("#bUndo"); assert web.ev("__dudu.S.meta") is None


def test_normal_save_no_longer_overwrites_producer(web):
    path = mk(web, "prod.pdf", "d.setProducer('LibreOffice 7'); d.setCreator('Writer'); d.addPage([595,842]);")
    web.open(path); web.stroke(); web.pg.click("#bSave"); _, data = web.saved(1)
    m = pypdf.PdfReader(io.BytesIO(data)).metadata
    assert m["/Producer"] == "LibreOffice 7" and m["/Creator"] == "Writer" and m["/ModDate"]


def test_report_markdown_warns_and_contains_sections(web):
    path = scan_pdf(web, "rel.pdf", ppi=450, extra="d.setAuthor('Pessoa X');")
    open_inspector(web, path)
    web.pg.click("[data-act=md]"); web.pg.wait_for_selector("#mAsk.show")
    assert "confidencial" in web.pg.text_content("#aBody")
    web.pg.locator(".choice", has_text="Exportar na mesma").click(); name, data = web.saved(1)
    md = data.decode()
    assert name == "rel-relatorio.md"
    for h in ["## Resumo", "## Metadados", "### Imagens e resolução efetiva", "## Privacidade", "## Histórico e indícios", "| 450 |"]: assert h in md, h


# ---------------------------------------------------------------- 11/12. signatures and passwords

def signed_pdf(app):
    return mk(app, "assinado.pdf", """const p=d.addPage([595,842]); p.drawText('Documento assinado',{x:56,y:760,size:14,font:f});
      const sig=d.context.register(d.context.obj({Type:'Sig',Filter:'Adobe.PPKLite',SubFilter:'adbe.pkcs7.detached',ByteRange:[0,100,300,50],Contents:PDFLib.PDFHexString.of('00'.repeat(64)),M:PDFLib.PDFString.of('D:20250101120000Z'),Name:PDFLib.PDFString.of('Ana Assinante')}));
      const fld=d.context.register(d.context.obj({FT:'Sig',T:PDFLib.PDFString.of('Assinatura1'),V:sig,Type:'Annot',Subtype:'Widget',Rect:[0,0,0,0],P:p.ref,F:132}));
      p.node.set(PDFLib.PDFName.of('Annots'), d.context.obj([fld])); d.catalog.set(PDFLib.PDFName.of('AcroForm'), d.context.obj({Fields:[fld],SigFlags:3}));""")


def test_signature_detected_not_validated_and_edits_warned(web):
    path = signed_pdf(web)
    R = inspect(web, path)
    s = R["forms"]["signatures"][0]
    assert s["signed"] and s["name"] == "Ana Assinante" and s["coverage"] == "malformado"      # the synthetic ByteRange does not frame a Contents string
    assert any("Não foi validada" in f["text"] for f in R["forensic"]) and any("ByteRange inválido" in f["text"] for f in R["forensic"])
    open_inspector(web, path); web.pg.click("[data-tab=meta]"); web.pg.fill("#mTitle", "Mudar"); web.pg.click("[data-act=meta]")
    web.pg.wait_for_selector("#mAsk.show"); assert "assinatura digital" in web.pg.text_content("#aBody")
    web.pg.click("#aCancel"); assert web.ev("__dudu.S.meta") is None


def test_password_protected_pdf_shows_properties_only(web, files, tmp_path):
    src = mk(web, "base.pdf", "d.addPage([595,842]).drawText('Secreto',{x:50,y:700,size:12,font:f});")
    w = pypdf.PdfWriter(clone_from=str(src)); w.encrypt(user_password="abc", owner_password="dono", algorithm="RC4-128")
    path = tmp_path / "protegido.pdf"; w.write(str(path))
    web.pg.set_input_files("#fOpen", str(path)); web.pg.wait_for_selector("#mAsk.show")
    assert web.pg.text_content("#aTitle") == "PDF protegido por palavra-passe"
    web.pg.locator(".choice", has_text="Ver propriedades").click(); web.pg.wait_for_function("window.__dudu.IS.R", timeout=20000)
    R = web.ev("__dudu.IS.R")
    assert R["encrypted"]["filter"] == "Standard" and R["encrypted"]["bits"] == 128
    web.pg.click("[data-tab=opt]"); assert "cifrado" in web.pg.text_content("#inBody")
    assert web.pg.locator("#inFoot button").count() == 0


def test_permissions_only_pdf_reports_restrictions_and_refuses_rewrite(web, tmp_path):
    src = mk(web, "base2.pdf", "d.addPage([595,842]).drawText('Restrito',{x:50,y:700,size:12,font:f});")
    w = pypdf.PdfWriter(clone_from=str(src)); w.encrypt(user_password="", owner_password="dono", permissions_flag=0b1111_1111_1111_1111_1111_0000_1100_0000 & ~(1 << 2), algorithm="RC4-128")
    path = tmp_path / "restrito.pdf"; w.write(str(path))
    R = inspect(web, path)
    assert R["encrypted"] and "imprimir" in R["encrypted"]["denied"]
    r = web.ev("""async (b) => { try { await PDFTools.optimise(Uint8Array.from(atob(b), c=>c.charCodeAt(0)), {}); return 'ok'; } catch(e){ return e.user; } }""", b64(path))
    assert "cifrado" in r


# ---------------------------------------------------------------- 8, 13, 14, 15. rotation/crop, 100+ pages, mixed, redaction

def test_rotation_and_cropbox_reported_and_preserved(web):
    path = mk(web, "rodado.pdf", """const jb=await jpegCanvas(2480,3508,(x,w,h)=>textScan(x,w,h)); const img=await d.embedJpg(jb), p=d.addPage([595.28,841.89]);
      p.drawImage(img,{x:0,y:0,width:595.28,height:841.89}); p.setRotation(PDFLib.degrees(90)); p.setCropBox(40,40,500,760);""")
    R = inspect(web, path); p = R["pages"][0]
    assert p["rotate"] == 90 and p["cropDiffers"] and p["orientation"] == "horizontal"
    st, out = engine(web, "optimise", path, {"preset": "standard"})
    q = pypdf.PdfReader(io.BytesIO(out)).pages[0]
    assert q.rotation == 90 and [round(float(v)) for v in q.cropbox] == [40, 40, 540, 800]   # pdf-lib setCropBox(x, y, width, height)


def test_large_document_inspects_quickly(web):
    path = mk(web, "grande.pdf", "for (let i=0;i<120;i++) d.addPage([595,842]).drawText('Página '+(i+1)+' de um documento longo com texto suficiente',{x:50,y:700,size:12,font:f});")
    t = time.time(); R = inspect(web, path); dt = time.time() - t
    assert R["file"]["pages"] == 120 and R["summary"]["digital"] == 120 and dt < 15, dt


def test_mixed_scanned_and_digital_pages(web):
    path = mk(web, "misto.pdf", """d.addPage([595,842]).drawText('Página digital com texto vetorial bem legível',{x:50,y:700,size:12,font:f});
      const jb=await jpegCanvas(1240,1754,(x,w,h)=>textScan(x,w,h)); const img=await d.embedJpg(jb); d.addPage([595,842]).drawImage(img,{x:0,y:0,width:595,height:842});""")
    R = inspect(web, path)
    assert [p["kind"] for p in R["pages"]] == ["digital", "digitalizada"]
    assert R["summary"]["digital"] == 1 and R["summary"]["scans"] == 1


def test_covered_text_cannot_come_back_through_optimisation(web):
    path = mk(web, "segredo.pdf", """const p=d.addPage([595,842]); p.drawText('NIF: SEGREDO_987654',{x:56,y:700,size:14,font:f}); p.drawText('Resto visível',{x:56,y:600,size:14,font:f});""")
    web.open(path); b = web.page_box(); h = b["height"]
    web.cover(0, 20, h * (1 - 712 / 842), b["width"] - 20, h * (1 - 690 / 842))
    web.menu("Inspetor e otimização"); web.pg.wait_for_selector("#mAsk.show"); web.pg.locator(".choice", has_text="Documento atual").click()
    web.pg.wait_for_function("window.__dudu.IS.R", timeout=20000)
    assert not web.ev("JSON.stringify(__dudu.IS.R)").count("SEGREDO")                     # the session itself is the redacted copy
    web.pg.click("[data-tab=opt]"); web.pg.click("[data-act=opt]"); web.pg.wait_for_function("window.__dudu.IS.opt", timeout=60000)
    web.pg.click("[data-act=saveopt]"); _, data = web.saved(1)
    assert not raw_contains(data, b"SEGREDO") and pdf_text(data).strip() == ""
    web.pg.click("[data-tab=priv]"); web.pg.click("[data-act=priv]"); web.pg.wait_for_function("window.__dudu.IS.priv", timeout=30000)
    web.pg.click("[data-act=savepriv]"); _, data2 = web.saved(2)
    assert not raw_contains(data2, b"SEGREDO")


def test_cancel_leaves_everything_untouched(web):
    path = mk(web, "lento.pdf", """for (let i=0;i<6;i++){ const jb=await jpegCanvas(2480,3508,(x,w,h)=>textScan(x,w,h)); const img=await d.embedJpg(jb); d.addPage([297.6,419.5]).drawImage(img,{x:0,y:0,width:297.6,height:419.5}); }""")
    open_inspector(web, path); web.pg.click("[data-tab=opt]"); web.pg.click("[data-act=opt]")
    web.pg.wait_for_selector("#inProg:not([hidden])"); web.pg.click("#inCancel")
    web.idle(); assert web.ev("__dudu.IS.opt") is None and web.ev("(window.__saves||[]).length") == 0
    assert web.ev("__dudu.S.srcs[0].bytes.length") == path.stat().st_size
    web.pg.click("[data-act=opt]"); web.pg.wait_for_function("window.__dudu.IS.opt", timeout=90000)   # the worker restarts
    assert web.ev("__dudu.IS.opt.stats.images") == 6


def test_android_save_of_optimised_copy_uses_bridge(android):
    path = scan_pdf(android, "and.pdf", ppi=500)
    open_inspector(android, path); android.pg.click("[data-tab=opt]"); android.pg.click("[data-act=opt]")
    android.pg.wait_for_function("window.__dudu.IS.opt", timeout=60000); android.pg.click("[data-act=saveopt]")
    android.pg.wait_for_function("__calls.some(c=>c[0]==='save' && c[2]==='and-otimizado.pdf')")
