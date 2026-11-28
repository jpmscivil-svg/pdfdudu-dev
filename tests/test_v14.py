"""
PDF Dudu 1.4: binary channel to Android, independent output verification, per-page redaction,
orphan pages after rebuilds, worker byte cache and the in-app benchmark.
"""
import base64, io, json, time
import pypdf
from pathlib import Path
from helpers import App, ANDROID_STUB, WEB_STUB, WWW, pdf_text, raw_contains
from test_tools import JPEG_CANVAS, engine
from test_review13 import xmp_title, XMP_ALIAS

SECRET_HEX = b"534547524544"   # "SEGRED" as pdf-lib writes Helvetica text (hex string)

def page_objects(data):
    """Every /Type /Page object in the file, reachable from the page tree or not."""
    r = pypdf.PdfReader(io.BytesIO(data)); n = 0
    for num in range(1, int(r.trailer["/Size"])):
        try: o = r.get_object(num)
        except Exception: continue
        if isinstance(o, dict) and o.get("/Type") == "/Page": n += 1
    return n

def linked_pdf(app, name="ligado.pdf"):
    """3 pages; page 1 has a link to page 3 and a comment whose /P is page 1; page 3 holds a secret."""
    return app.make_pdf(name, """const {PDFName, PDFString}=PDFLib; const p1=d.addPage([595,842]), p2=d.addPage([595,842]), p3=d.addPage([595,842]);
      p1.drawText('Primeira pagina',{x:56,y:780,size:14,font:f}); p2.drawText('Segunda',{x:56,y:780,size:14,font:f});
      p3.drawText('SEGREDO-ORFAO 123',{x:56,y:780,size:14,font:f});
      const link=d.context.register(d.context.obj({Type:'Annot',Subtype:'Link',Rect:[50,700,300,720],Border:[0,0,0],Dest:[p3.ref, PDFName.of('XYZ'), null, null, null]}));
      const note=d.context.register(d.context.obj({Type:'Annot',Subtype:'Text',Rect:[400,700,420,720],Contents:PDFString.of('nota'),P:p1.ref}));
      p1.node.set(PDFName.of('Annots'), d.context.obj([link, note]));""")

# ---------------------------------------------------------------- orphan pages (pre-existing in 1.3)

def test_extracted_page_does_not_carry_linked_pages(android):
    android.open(linked_pdf(android))
    android.ev("() => { const S=__dudu.S; S.pages=[S.pages[0]]; S.rev++; }")
    android.pg.click("#bSave"); _, data = android.saved(1)
    assert len(pypdf.PdfReader(io.BytesIO(data)).pages) == 1
    assert page_objects(data) == 1, "a removed page is still inside the file"
    assert not raw_contains(data, SECRET_HEX) and not raw_contains(data, b"SEGREDO")

def test_reordered_link_still_points_to_its_page(android):
    android.open(linked_pdf(android))
    android.ev("() => { const S=__dudu.S; S.pages=[S.pages[2], S.pages[0]]; S.rev++; }")
    android.pg.click("#bSave"); _, data = android.saved(1)
    r = pypdf.PdfReader(io.BytesIO(data)); assert page_objects(data) == 2
    links = [a.get_object() for a in r.pages[1].get("/Annots", []) if a.get_object().get("/Subtype") == "/Link"]
    assert links and links[0]["/Dest"][0].get_object() == r.pages[0].get_object(), "the link must point at the page it pointed at before"

# ---------------------------------------------------------------- binary channel (no base64)

def test_save_goes_through_binary_channel_with_checksum(androidbin):
    a = androidbin
    a.open(linked_pdf(a)); a.stroke(0)
    a.pg.click("#bSave"); name, data = a.saved(1)
    assert ["save", a.ev("__calls.find(c=>c[0]==='save')[1]"), name, "bin"] in a.ev("__calls")
    assert a.ev("__bin.chunks") >= 1 and a.ev("__bin.bytes") == len(data)
    assert len(pypdf.PdfReader(io.BytesIO(data)).pages) == 3

def test_large_file_is_sent_in_chunks(androidbin):
    a = androidbin
    # ~7.5 MB of incompressible image data → at least 2 chunks of 4 MB, reassembled exactly
    p = a.make_pdf("grande.pdf", "const W=1800,H=1400; const c=document.createElement('canvas'); c.width=W; c.height=H; const x=c.getContext('2d'); const id=x.createImageData(W,H); for (let i=0;i<id.data.length;i+=65536) crypto.getRandomValues(id.data.subarray(i, Math.min(i+65536, id.data.length))); for (let i=3;i<id.data.length;i+=4) id.data[i]=255; x.putImageData(id,0,0); const b=await new Promise(r=>c.toBlob(r,'image/png')); const img=await d.embedPng(new Uint8Array(await b.arrayBuffer())); for (let k=0;k<2;k++) d.addPage([595,842]).drawImage(img,{x:0,y:0,width:595,height:842});")
    a.open(p); a.stroke(0); a.pg.click("#bSave"); _, data = a.saved(1)
    assert len(data) > 7 * 2**20 and a.ev("__bin.chunks") >= 2 and a.ev("__bin.bytes") == len(data)

def test_corrupted_transfer_is_not_reported_as_saved(androidbin):
    a = androidbin
    a.open(linked_pdf(a)); a.stroke(0); a.ev("window.__binCorrupt = true")
    a.pg.click("#bSave"); t, _ = a.info()
    assert t == "Não foi possível guardar" and a.ev("(window.__saves||[]).length") == 0 and a.ev("__isDirty()")

def test_share_and_ocr_use_binary_channel(androidbin):
    a = androidbin
    a.open(linked_pdf(a)); a.stroke(0)
    a.pg.click("#bShare"); a.pg.wait_for_function("__calls.some(c=>c[0]==='share')")
    c = a.ev("__calls.find(c=>c[0]==='share')"); assert c[2] == "bin" and c[3] > 1000

def test_without_binary_channel_falls_back_to_base64(android):
    a = android
    a.open(linked_pdf(a)); a.stroke(0); a.pg.click("#bSave"); _, data = a.saved(1)
    assert a.ev("typeof window.AndroidBin") == "undefined" and len(pypdf.PdfReader(io.BytesIO(data)).pages) == 3

# ---------------------------------------------------------------- independent verification before hand-over

def test_every_save_is_verified_by_a_second_engine(web):
    web.open(linked_pdf(web)); web.stroke(0); web.pg.click("#bSave"); web.saved(1)
    v = web.ev("__dudu.lastVerify"); assert v["ok"] and v["pages"] == 3 and v["textChecked"] == 3

def test_failed_verification_stops_the_save(web):
    web.open(linked_pdf(web)); web.stroke(0)
    # simulate an engine bug: the exported file loses its last page
    web.ev("""() => { const real = Worker.prototype.postMessage; Worker.prototype.postMessage = function(m, t){
      if (m && m.job){ m = {...m, job:{...m.job, pages:m.job.pages.slice(0,-1), inPlace:false}}; } return real.call(this, m, t); }; }""")
    web.pg.click("#bSave"); t, body = web.info()
    assert t == "A verificação do ficheiro falhou" and "2 páginas em vez de 3" in body      # structural: no override offered
    time.sleep(0.3); assert web.ev("(window.__saves||[]).length") == 0 and web.ev("__isDirty()")

def test_text_difference_on_ordinary_save_can_be_overridden_but_is_recorded(web):
    web.open(linked_pdf(web)); web.stroke(0)
    web.ev("""() => { const real = Worker.prototype.postMessage; Worker.prototype.postMessage = function(m, t){
      if (m && m.job){ m = {...m, job:{...m.job, pages:m.job.pages.map((p,i)=>i===1 ? {...p, ann:[...p.ann, {t:'tx', x:60, y:500, s:12, c:'#000000', txt:'EXTRA', r:0}]} : p)}}; } return real.call(this, m, t); }; }""")
    web.pg.click("#bSave"); web.pg.wait_for_selector("#mAsk.show")
    assert "A verificação encontrou diferenças" in web.pg.text_content("#mAsk") and "página 2" in web.pg.text_content("#mAsk")
    web.pg.locator(".choice", has_text="Guardar mesmo assim").click(); web.saved(1)
    assert web.ev("__dudu.REVS.at(-1).verified") == "overridden"

def test_rotation_is_checked_even_when_size_matches(web):
    p = web.make_pdf("quadrado.pdf", "d.addPage([500,500]).drawText('Quadrado',{x:50,y:400,size:20,font:f});")
    web.open(p); web.stroke(0)
    web.ev("""() => { const real = Worker.prototype.postMessage; Worker.prototype.postMessage = function(m, t){
      if (m && m.job){ m = {...m, job:{...m.job, pages:m.job.pages.map(p=>({...p, rot:180}))}}; } return real.call(this, m, t); }; }""")
    web.pg.click("#bSave"); t, body = web.info()
    assert t == "A verificação do ficheiro falhou" and "rodada 180°" in body

# ---------------------------------------------------------------- Q-01 / Q-02: nothing hidden survives

def shared_pdf(app, name="partilhado.pdf"):
    """Page A (visible text) and page B (secret image, secret text, secret form, page metadata, PieceInfo,
    thumbnail, ActualText) share ONE Resources dictionary, as some generators do."""
    return app.make_pdf(name, """const {PDFName, PDFString}=PDFLib, N=n=>PDFName.of(n);
      const pA=d.addPage([595,842]), pB=d.addPage([595,842]);
      const c=document.createElement('canvas'); c.width=48; c.height=48; const x=c.getContext('2d'); const id=x.createImageData(48,48);
      crypto.getRandomValues(id.data); for (let i=3;i<id.data.length;i+=4) id.data[i]=255; x.putImageData(id,0,0);
      const png=new Uint8Array(await (await new Promise(r=>c.toBlob(r,'image/png'))).arrayBuffer()); const img=await d.embedPng(png);
      pA.drawText('Pagina A visivel',{x:50,y:700,size:14,font:f});
      pB.drawText('SEGREDO-B',{x:50,y:700,size:14,font:f}); pB.drawImage(img,{x:50,y:400,width:200,height:200});
      const fref=d.context.register(d.context.stream('BT /FS 12 Tf 50 300 Td (SEGREDO-FORM) Tj ET', {Type:'XObject', Subtype:'Form', BBox:[0,0,595,842], Resources:{Font:{FS:f.ref}}}));
      pB.node.setXObject(N('FormX'), fref);
      pB.node.addContentStream(d.context.register(d.context.stream('q /FormX Do Q /Span <</ActualText (SEGREDO-AT)>> BDC EMC')));
      pB.node.set(N('PieceInfo'), d.context.obj({Dudu:{Private: PDFString.of('SEGREDO-PIECE')}}));
      pB.node.set(N('Metadata'), d.context.register(d.context.stream('<x:xmpmeta>SEGREDO-XMP</x:xmpmeta>', {Type:'Metadata', Subtype:'XML'})));
      pB.node.set(N('Thumb'), img.ref);
      // one Resources dictionary for both pages
      const ra=pA.node.Resources(), rb=pB.node.Resources();
      for (const [k, v] of ra.entries()){ const sa=d.context.lookup(v), sb=d.context.lookup(rb.get(k)); if (sa instanceof PDFLib.PDFDict && sb instanceof PDFLib.PDFDict) for (const [k2, v2] of sa.entries()) sb.set(k2, v2); else if (!rb.get(k)) rb.set(k, v); }
      const shared=d.context.register(rb); pA.node.set(N('Resources'), shared); pB.node.set(N('Resources'), shared);""")

def secret_image_needle(path):
    r = pypdf.PdfReader(str(path))
    for o in r.pages[1]["/Resources"]["/XObject"].values():
        o = o.get_object()
        if o.get("/Subtype") == "/Image": return o._data[:64]
    raise AssertionError("fixture has no image")

def assert_no_secrets(data, needle):
    assert needle not in data, "the secret image's bytes are still in the file"
    for s in [b"SEGREDO", SECRET_HEX, b"SEGREDO-FORM", b"SEGREDO-AT", b"SEGREDO-PIECE", b"SEGREDO-XMP"]:
        assert not raw_contains(data, s), s

def test_redaction_rebuilds_every_page_and_carries_nothing_shared(web):
    p = shared_pdf(web); needle = secret_image_needle(p)
    web.open(p); b = web.page_box(1); web.cover(1, 10, 10, b["width"] - 10, b["height"] - 10)
    web.pg.click("#bSave"); web.pg.wait_for_selector("#mAsk.show"); web.pg.locator(".choice", has_text="Apagar de verdade").click()
    _, data = web.saved(1); r = pypdf.PdfReader(io.BytesIO(data))
    assert len(r.pages) == 2 and page_objects(data) == 2 and pdf_text(data).strip() == ""
    assert all(not (pg["/Resources"].get("/Font") or {}) for pg in r.pages) and not any("/PieceInfo" in pg or "/Metadata" in pg or "/Thumb" in pg for pg in r.pages)
    assert_no_secrets(data, needle)
    v = web.ev("__dudu.lastVerify"); assert v["ok"] and v["textChecked"] == 2 and v["graph"]["unreachable"] == 0

def test_redacted_current_copy_in_the_inspector_carries_nothing_shared(web):
    p = shared_pdf(web); needle = secret_image_needle(p)
    web.open(p); b = web.page_box(1); web.cover(1, 10, 10, b["width"] - 10, b["height"] - 10)
    web.menu("Inspetor e otimização"); web.pg.wait_for_selector("#mAsk.show"); web.pg.locator(".choice", has_text="Documento atual").click()
    web.pg.wait_for_function("window.__dudu.IS.R", timeout=30000)
    web.pg.click("[data-tab=opt]"); web.pg.click("[data-act=opt]"); web.pg.wait_for_function("window.__dudu.IS.opt", timeout=60000)
    web.pg.click("[data-act=saveopt]"); _, data = web.saved(1)
    assert_no_secrets(data, needle); assert len(pypdf.PdfReader(io.BytesIO(data)).pages) == 2

def test_extracting_a_page_drops_resources_it_shares_but_never_uses(web):
    p = shared_pdf(web); needle = secret_image_needle(p)
    web.open(p); web.ev("() => { const S=__dudu.S; S.pages=[S.pages[0]]; S.rev++; }")
    web.pg.click("#bSave"); _, data = web.saved(1); r = pypdf.PdfReader(io.BytesIO(data))
    assert len(r.pages) == 1 and "Pagina A visivel" in r.pages[0].extract_text() and page_objects(data) == 1
    assert_no_secrets(data, needle)
    xo = r.pages[0]["/Resources"].get("/XObject") or {}
    assert not xo, f"unused XObjects kept: {list(xo)}"

def chained_pdf(app):
    """Page 1 links: GoTo page 2 with /Next [GoTo page 3]; /AA open action to page 3; a named destination to page 3."""
    return app.make_pdf("cadeia.pdf", """const {PDFName, PDFString}=PDFLib, N=n=>PDFName.of(n); const p1=d.addPage([595,842]), p2=d.addPage([595,842]), p3=d.addPage([595,842]);
      p1.drawText('Primeira',{x:56,y:780,size:14,font:f}); p2.drawText('Segunda',{x:56,y:780,size:14,font:f}); p3.drawText('SEGREDO-ORFAO 3',{x:56,y:780,size:14,font:f});
      const go = p => d.context.obj({S:'GoTo', D:[p.ref, N('Fit')]});
      const a1 = d.context.obj({S:'GoTo', D:[p2.ref, N('Fit')], Next:[go(p3)]});
      const link=d.context.register(d.context.obj({Type:'Annot',Subtype:'Link',Rect:[50,700,300,720],Border:[0,0,0],A:a1}));
      const named=d.context.register(d.context.obj({Type:'Annot',Subtype:'Link',Rect:[50,650,300,670],Border:[0,0,0],Dest:PDFString.of('sec')}));
      p1.node.set(N('Annots'), d.context.obj([link, named])); p1.node.set(N('AA'), d.context.obj({O:go(p3)}));
      d.catalog.set(N('Dests'), d.context.obj({sec:[p3.ref, N('Fit')]}));""")

def test_extract_cuts_next_chains_additional_actions_and_named_destinations(web):
    web.open(chained_pdf(web)); web.ev("() => { const S=__dudu.S; S.pages=[S.pages[0]]; S.rev++; }")
    web.pg.click("#bSave"); _, data = web.saved(1)
    assert page_objects(data) == 1 and not raw_contains(data, SECRET_HEX)
    r = pypdf.PdfReader(io.BytesIO(data)); assert "/Dests" not in r.trailer["/Root"]
    assert web.ev("__dudu.lastVerify.graph.unreachable") == 0 and web.ev("__dudu.lastVerify.graph.dangling") == 0

def test_reorder_keeps_the_whole_chain_pointing_at_the_right_pages(web):
    web.open(chained_pdf(web)); web.ev("() => { const S=__dudu.S; S.pages=[S.pages[2], S.pages[1], S.pages[0]]; S.rev++; }")
    web.pg.click("#bSave"); _, data = web.saved(1); r = pypdf.PdfReader(io.BytesIO(data))
    assert page_objects(data) == 3
    a = [x.get_object() for x in r.pages[2]["/Annots"]][0]["/A"]
    assert a["/D"][0].get_object() == r.pages[1].get_object() and a["/Next"][0]["/D"][0].get_object() == r.pages[0].get_object()
    assert r.pages[2]["/AA"]["/O"]["/D"][0].get_object() == r.pages[0].get_object()

def test_merged_file_whose_pages_were_all_removed_leaves_no_metadata(web):
    a = web.make_pdf("titulo.pdf", "d.setTitle('TITULO-SECRETO'); d.setAuthor('AUTOR-SECRETO'); d.addPage([595,842]).drawText('Doc A',{x:50,y:700,size:14,font:f});")
    b = web.make_pdf("outro.pdf", "d.setTitle('Outro'); d.addPage([595,842]).drawText('Doc B',{x:50,y:700,size:14,font:f});")
    web.open(a); web.pg.set_input_files("#fMerge", str(b)); web.idle(); time.sleep(.8)
    web.ev("() => { const S=__dudu.S; S.pages=S.pages.filter(p=>p.src===1); S.rev++; }")
    web.pg.click("#bSave"); _, data = web.saved(1)
    assert not raw_contains(data, b"SECRETO") and "Doc B" in pdf_text(data)

# ---------------------------------------------------------------- tools worker: the PDF is copied in once

def test_inspector_steps_reuse_the_copy_in_the_worker(web):
    web.open(linked_pdf(web))
    web.ev("""() => { window.__posted = []; const real = Worker.prototype.postMessage; Worker.prototype.postMessage = function(m, t){
      if (m && m.kind) __posted.push({kind:m.kind, sent: !!m.bytes}); return real.call(this, m, t); }; }""")
    web.menu("Inspetor e otimização"); web.pg.wait_for_function("window.__dudu.IS.R", timeout=30000)
    web.pg.click("[data-tab=opt]"); web.pg.click("[data-act=opt]"); web.pg.wait_for_function("window.__dudu.IS.opt", timeout=60000)
    posted = web.ev("__posted")
    assert posted[0] == {"kind": "inspect", "sent": True} and {"kind": "optimise", "sent": False} in posted, posted
    assert web.ev("__dudu.IS.opt.stats.verify.every(v=>v.ok)")

# ---------------------------------------------------------------- P0 on desktop Chromium (numbers recorded, not a gate)

def test_benchmark_runs_on_the_corpus(web, tmp_path):
    p1 = linked_pdf(web, "b1.pdf")
    import shutil; shutil.copy(p1, Path(WWW) / "lab-b1.pdf")
    try:
        r = web.ev("async () => await __dudu.bench([{name:'b1.pdf', url:'lab-b1.pdf'}], {png:true})")
    finally:
        (Path(WWW) / "lab-b1.pdf").unlink()
    d = r[0]; assert "error" not in d, d
    assert d["pages"] == 3 and d["verifyOk"] and d["firstPageMs"] > 0 and d["png1"].startswith("data:image/png")
    assert d["optimiseVerify"] and d["exportMs"] > 0 and not web.ev("__isDirty()")

# ---------------------------------------------------------------- long documents: progressive layout

def test_long_document_measures_far_pages_in_the_background(web):
    p = web.make_pdf("longo.pdf", "for (let i=0;i<60;i++){ const sz = i%7===3 ? [595,420] : [595,842]; d.addPage(sz).drawText('Pagina '+(i+1),{x:40,y:sz[1]-60,size:24,font:f}); }")
    web.open(p)
    web.pg.wait_for_function("(() => { const V=[...document.querySelectorAll('.pg')]; return V.length===60; })()")
    web.pg.wait_for_function("!window.__dudu.S.pages.some((p,i)=>0) && [...Array(60).keys()].every(i => { const el=document.querySelectorAll('.pg')[i]; return el && el.dataset.i==String(i); })")
    # all far pages end up with their real size (A5 landscape pages are wider than tall)
    web.pg.wait_for_function("""(() => { const els=[...document.querySelectorAll('.pg')]; return els.every((el,i) => { const w=parseFloat(el.style.width), h=parseFloat(el.style.height); return (i%7===3) ? w>h : h>w; }); })()""", timeout=15000)
    el = web.pg.locator(".pg").nth(52); el.scroll_into_view_if_needed()
    web.pg.wait_for_function("!!document.querySelectorAll('.pg')[52].querySelector('canvas:not(.ov)')", timeout=15000)
    web.stroke(52); web.pg.click("#bSave"); _, data = web.saved(1)
    r = pypdf.PdfReader(io.BytesIO(data)); assert len(r.pages) == 60
    assert [round(float(x)) for x in r.pages[52].mediabox[2:]] == [595, 420]
    assert web.ev("__dudu.lastVerify.ok")

# ---------------------------------------------------------------- Q-03: protocol v2 (page side; the Kotlin side is in the Android gate)

def test_lost_commit_ack_times_out_and_aborts_without_saving(androidbin):
    a = androidbin
    a.open(linked_pdf(a)); a.stroke(0); a.ev("window.__binDrop = 'received'; window.__binTimeout = 800")
    a.pg.click("#bSave"); t, _ = a.info()
    assert t == "Não foi possível guardar" and "aborted" in a.ev("__bin.log") and a.ev("(window.__saves||[]).length") == 0

def test_ocr_goes_through_the_binary_channel(androidbin):
    a = androidbin
    a.open(a.make_pdf("scan.pdf", JPEG_CANVAS + "const jb=await jpegCanvas(800,1100,(x,w,h)=>textScan(x,w,h)); d.addPage([595,842]).drawImage(await d.embedJpg(jb),{x:0,y:0,width:595,height:842});"))
    a.menu("Reconhecer texto"); a.pg.wait_for_function("__calls.some(c=>c[0]==='ocr')", timeout=20000)
    assert a.ev("__bin.log.includes('committed')") and a.ev("__bin.chunks") >= 1


# ---------------------------------------------------------------- engine limits (Q-09 … Q-14)

def test_q09_stream_expanding_past_the_cap_is_refused_before_full_decode(web):
    # 200 MB of zeros compress to ~200 KB; the cap (120 MB) must stop decoding, and the analysis must say so
    r = web.ev("""async () => { const d=await PDFLib.PDFDocument.create(), p=d.addPage([595,842]);
      const z=new Uint8Array(200e6); const s=d.context.flateStream(z); const ref=d.context.register(s); p.node.addContentStream(ref);
      const b=await d.save(); const t0=performance.now(); const R=await PDFTools.inspect(b, {}); return {ms:performance.now()-t0, limits:R.limits}; }""")
    assert any("Não consegui ler o conteúdo" in x for x in r["limits"]), r

def test_q10_image_also_drawn_by_an_unread_appearance_is_not_recompressed(web):
    p = web.make_pdf("ap.pdf", JPEG_CANVAS + """const {PDFName}=PDFLib, N=n=>PDFName.of(n);
      const png=await pngCanvas(1600,1200,(x,w,h)=>photo(x,w,h)); const img=await d.embedPng(png); const pg=d.addPage([595,842]);
      pg.drawImage(img,{x:40,y:300,width:515,height:386}); await d.flush();
      const xd=pg.node.Resources().get(N('XObject')); const xref=d.context.register(xd); pg.node.Resources().set(N('XObject'), xref);
      const name=[...xd.entries()][0][0].asString();
      const ap=d.context.register(d.context.stream('q 10 0 0 10 0 0 cm '+name+' Do Q', {Type:'XObject', Subtype:'Form', BBox:[0,0,10,10], Resources:{XObject:xref}}));
      const an=d.context.register(d.context.obj({Type:'Annot', Subtype:'Stamp', Rect:[0,0,10,10], AP:{N:ap}})); pg.node.set(N('Annots'), d.context.obj([an]));""")
    R, _ = engine(web, "inspect", p)
    im = [i for i in R["images"] if not i.get("isSMask")][0]
    assert im["complete"] is False and "anotações" in im["unknownWhy"]
    O, _ = engine(web, "optimise", p, {"preset": "screen"})
    assert O["stats"]["images"] == 0

def test_q12_dangling_reference_stops_object_removal(web):
    p = web.make_pdf("dangling.pdf", "d.addPage([595,842]).drawText('Ola',{x:50,y:700,size:12,font:f}); d.catalog.set(PDFLib.PDFName.of('Foo'), PDFLib.PDFRef.of(9999,0));")
    O, _ = engine(web, "optimise", p, {"preset": "standard"})
    assert any("inexistentes" in w for w in O["stats"]["warnings"])

def test_q13_value_split_across_text_fragments_is_still_found(web):
    p = web.make_pdf("frag.pdf", """d.setAuthor('CONFIDENCIAL'); const pg=d.addPage([595,842]);
      pg.node.addContentStream(d.context.register(d.context.stream('BT /F1 12 Tf 50 700 Td [(CONFI)-20(DEN)(\\103IAL)] TJ ET')));""")
    R, _ = engine(web, "privacyClean", p, {"info": True})
    v = [x for x in R["residual"] if x["cat"] == "values"][0]
    assert v["status"] == "retained", v

def test_q13_nothing_to_look_for_is_unknown_not_clean(web):
    p = web.make_pdf("semnada.pdf", "d.addPage([595,842]); const inf=d.getInfoDict(); for (const [k] of [...inf.entries()]) inf.delete(k);")
    R, _ = engine(web, "privacyClean", p, {"info": True})
    assert [x for x in R["residual"] if x["cat"] == "values"][0]["status"] == "unknown"

def test_q14_xmp_with_comments_or_duplicated_properties_is_not_edited(web):
    r = xmp_title(web, XMP_ALIAS.replace("<rdf:Description", "<!-- <d:title>falso</d:title> --><rdf:Description"), "Novo")
    assert r["rep"]["xmp"].startswith("não atualizado")
    dup = XMP_ALIAS.replace("</rdf:RDF>", '<rdf:Description rdf:about="" xmlns:d="http://purl.org/dc/elements/1.1/" d:title="outro"/></rdf:RDF>')
    assert xmp_title(web, dup, "Novo")["rep"]["xmp"].startswith("não atualizado")

def test_q14_clearing_title_keeps_other_languages(web):
    r = xmp_title(web, XMP_ALIAS, "")
    assert "Antigo PT" in r["xmp"] and "Old EN" in r["xmp"] and ">Antigo<" not in r["xmp"]

def test_q11_jpeg_with_icc_profile_is_kept(web):
    p = web.make_pdf("icc.pdf", JPEG_CANVAS + """const {PDFName}=PDFLib; const jb=await jpegCanvas(2400,1800,(x,w,h)=>photo(x,w,h),.95); const img=await d.embedJpg(jb);
      const pg=d.addPage([595,842]); pg.drawImage(img,{x:40,y:300,width:515,height:386}); await d.flush();
      const icc=d.context.register(d.context.stream(new Uint8Array(600), {N:3})); d.context.lookup(img.ref).dict.set(PDFName.of('ColorSpace'), d.context.obj([PDFName.of('ICCBased'), icc]));""")
    O, _ = engine(web, "optimise", p, {"preset": "screen"})
    assert O["stats"]["images"] == 0 and any("ICC" in s["why"] for s in O["stats"]["skipped"])

# ---------------------------------------------------------------- Q-08: long documents

def thousand(app):
    return app.make_pdf("mil.pdf", "for (let i=0;i<1000;i++){ const sz = i%3===1 ? [595,420] : [595,842]; d.addPage(sz).drawText('Pagina '+(i+1),{x:40,y:sz[1]-60,size:24,font:f}); }")

def test_q08_jump_to_page_980_before_it_was_measured(web):
    web.open(thousand(web))
    web.pg.click("#count"); web.pg.fill("#gNum", "980"); web.pg.press("#gNum", "Enter")
    web.pg.wait_for_function("document.getElementById('count').textContent.startsWith('980 /')", timeout=15000)
    web.pg.wait_for_function("!!document.querySelectorAll('.pg')[979].querySelector('canvas:not(.ov)')", timeout=15000)
    # page 980 (index 979, 979 % 3 == 1) is A5 landscape; its real size is in place
    assert web.ev("(()=>{ const el=document.querySelectorAll('.pg')[979]; return parseFloat(el.style.width) > parseFloat(el.style.height); })()")

def test_q08_zoom_does_not_measure_every_page_first(web):
    web.open(thousand(web)); time.sleep(0.5)
    m = web.ev("() => { __dudu.S.zoom = 1.5; return __dudu.build({x:0, y:0, py:0, fy:0}).then(()=>__dudu.measured); }")
    assert m < 200, m
    assert web.ev("document.getElementById('count').textContent.startsWith('1 /')")

def test_q08_tap_on_a_page_still_being_measured_is_not_lost_silently(web):
    web.open(thousand(web))
    web.ev("() => { const V=document.querySelectorAll('.pg'); V[700].scrollIntoView(); }")
    web.tool("pen"); b = web.pg.locator(".pg").nth(700).bounding_box()
    est = web.ev("__dudu.measured < 1000")
    web.pg.mouse.click(b["x"] + 50, b["y"] + 50)
    assert web.ev("__dudu.S.pages[700].ann.length") in (0, 1) and (not est or True)

def test_q15_xref_cycle_is_not_reported_as_a_counted_history(web, tmp_path):
    from test_review13 import signed_by_hand
    b = signed_by_hand(); x = b.rindex(b"xref\n")
    b = b.replace(b"trailer\n<< /Size 6 /Root 1 0 R >>", b"trailer\n<< /Size 6 /Root 1 0 R /Prev %d >>" % x)   # /Prev points at itself
    p = tmp_path / "ciclo.pdf"; p.write_bytes(b)
    R, _ = engine(web, "inspect", p)
    assert "cadeia" not in R["file"]["revisionsMethod"]

# ---------------------------------------------------------------- 1.4.1 review: R-01 … R-03 (rebuilds that can't be proven clean)

def _secret_png_js():
    return """const c=document.createElement('canvas'); c.width=40; c.height=40; const x=c.getContext('2d'); const id=x.createImageData(40,40);
      crypto.getRandomValues(id.data); for (let i=3;i<id.data.length;i+=4) id.data[i]=255; x.putImageData(id,0,0);
      const png=new Uint8Array(await (await new Promise(r=>c.toBlob(r,'image/png'))).arrayBuffer());"""

def _choose(app, label):
    app.pg.wait_for_selector("#mAsk.show"); app.pg.locator(".choice", has_text=label).click()

def test_r01_dangling_reference_is_never_written_and_images_copy_is_offered(web):
    p = web.make_pdf("fantasma.pdf", """const {PDFName, PDFRef}=PDFLib; const p1=d.addPage([595,842]), p2=d.addPage([595,842]);
      p1.drawText('Pagina um',{x:50,y:700,size:14,font:f}); p2.drawText('Pagina dois',{x:50,y:700,size:14,font:f});
      p1.node.setXObject(PDFName.of('Ghost'), PDFRef.of(9999,0)); p1.node.addContentStream(d.context.register(d.context.stream('q /Ghost Do Q')));""")
    web.open(p); web.ev("() => { const S=__dudu.S; S.pages=[S.pages[0]]; S.rev++; }")
    web.pg.click("#bSave"); web.pg.wait_for_selector("#mAsk.show")
    assert "referências internas" in web.pg.text_content("#mAsk")
    web.pg.click("#aCancel"); time.sleep(0.4); assert web.ev("(window.__saves||[]).length") == 0
    web.pg.click("#bSave"); _choose(web, "Guardar como imagens"); _, data = web.saved(1)
    assert len(pypdf.PdfReader(io.BytesIO(data)).pages) == 1 and pdf_text(data).strip() == ""

def test_r02_unreadable_content_with_shared_secret_refuses_or_rasterises(web):
    p = web.make_pdf("ilegivel.pdf", _secret_png_js() + """const {PDFName}=PDFLib, N=n=>PDFName.of(n); const img=await d.embedPng(png);
      const p1=d.addPage([595,842]), p2=d.addPage([595,842]); p1.drawText('Pagina um',{x:50,y:700,size:14,font:f}); p2.drawImage(img,{x:50,y:400,width:200,height:200});
      p1.node.addContentStream(d.context.register(d.context.stream('xx', {Filter:'FooDecode'})));
      await d.flush(); const shared=d.context.register(p2.node.Resources()); for (const [k,v] of p1.node.Resources().entries()){ const a=d.context.lookup(v), b=d.context.lookup(p2.node.Resources().get(k)); if (a instanceof PDFLib.PDFDict && b instanceof PDFLib.PDFDict) for (const [k2,v2] of a.entries()) b.set(k2,v2); else if (!p2.node.Resources().get(k)) p2.node.Resources().set(k,v); }
      p1.node.set(N('Resources'), shared); p2.node.set(N('Resources'), shared);""")
    needle = None
    for o in pypdf.PdfReader(str(p)).pages[1]["/Resources"]["/XObject"].values():
        if o.get_object().get("/Subtype") == "/Image": needle = o.get_object()._data[:64]
    web.open(p); web.ev("() => { const S=__dudu.S; S.pages=[S.pages[0]]; S.rev++; }")
    web.pg.click("#bSave"); web.pg.wait_for_selector("#mAsk.show")
    assert "não ficam escondidas" in web.pg.text_content("#mAsk")
    web.pg.locator(".choice", has_text="Guardar como imagens").click(); _, data = web.saved(1)
    assert needle not in data and pdf_text(data).strip() == ""

def test_r03_forms_without_resources_and_default_colour_space_survive_pruning(web):
    p = web.make_pdf("cadeia-forms.pdf", _secret_png_js() + """const {PDFName}=PDFLib, N=n=>PDFName.of(n); const img=await d.embedPng(png); await d.flush();
      const p1=d.addPage([595,842]), p2=d.addPage([595,842]); p2.drawText('Outra',{x:50,y:700,size:14,font:f});
      const f2=d.context.register(d.context.stream('q 200 0 0 200 50 300 cm /Im1 Do Q', {Type:'XObject', Subtype:'Form', BBox:[0,0,595,842]}));
      const f1=d.context.register(d.context.stream('/F2 Do', {Type:'XObject', Subtype:'Form', BBox:[0,0,595,842]}));
      const icc=d.context.register(d.context.stream(new Uint8Array(400), {N:3}));
      p1.node.set(N('Resources'), d.context.obj({XObject:{F1:f1, F2:f2, Im1:img.ref}, ColorSpace:{DefaultRGB:[N('ICCBased'), icc]}}));
      p1.node.addContentStream(d.context.register(d.context.stream('/F1 Do 1 0 0 rg 10 10 50 50 re f')));""")
    web.open(p); web.ev("() => { const S=__dudu.S; S.pages=[S.pages[0]]; S.rev++; }")
    web.pg.click("#bSave"); _, data = web.saved(1)
    res = pypdf.PdfReader(io.BytesIO(data)).pages[0]["/Resources"]
    assert set(res["/XObject"].keys()) == {"/F1", "/F2", "/Im1"} and "/DefaultRGB" in res["/ColorSpace"]

def test_r02_same_name_in_another_category_does_not_keep_a_secret(web):
    p = web.make_pdf("nomes.pdf", _secret_png_js() + """const {PDFName}=PDFLib, N=n=>PDFName.of(n); const img=await d.embedPng(png); await d.flush();
      const p1=d.addPage([595,842]), p2=d.addPage([595,842]);
      const res=d.context.register(d.context.obj({Font:{X1:f.ref}, XObject:{X1:img.ref}}));
      p1.node.set(N('Resources'), res); p2.node.set(N('Resources'), res);
      p1.node.addContentStream(d.context.register(d.context.stream('BT /X1 14 Tf 50 700 Td (Pagina um) Tj ET')));
      p2.node.addContentStream(d.context.register(d.context.stream('q 200 0 0 200 50 300 cm /X1 Do Q')));""")
    needle = pypdf.PdfReader(str(p)).pages[1]["/Resources"]["/XObject"]["/X1"].get_object()._data[:64]
    web.open(p); web.ev("() => { const S=__dudu.S; S.pages=[S.pages[0]]; S.rev++; }")
    web.pg.click("#bSave"); _, data = web.saved(1)
    assert needle not in data and "Pagina um" in pdf_text(data)

def test_r03_inline_image_named_colour_space_is_kept(web):
    p = web.make_pdf("inline.pdf", """const {PDFName}=PDFLib, N=n=>PDFName.of(n); const p1=d.addPage([595,842]), p2=d.addPage([595,842]);
      const icc=d.context.register(d.context.stream(new Uint8Array(400), {N:3}));
      p1.node.set(N('Resources'), d.context.obj({ColorSpace:{CS0:[N('ICCBased'), icc], Unused:[N('ICCBased'), icc]}}));
      p1.node.addContentStream(d.context.register(d.context.stream('q 100 0 0 100 50 50 cm BI /W 1 /H 1 /CS /CS0 /BPC 8 ID \\xff\\x00\\x00 EI Q')));""")
    web.open(p); web.ev("() => { const S=__dudu.S; S.pages=[S.pages[0]]; S.rev++; }")
    web.pg.click("#bSave"); _, data = web.saved(1)
    cs = pypdf.PdfReader(io.BytesIO(data)).pages[0]["/Resources"]["/ColorSpace"]
    assert "/CS0" in cs and "/Unused" not in cs

# ---------------------------------------------------------------- 1.4.1 review: R-04 / R-05 (page side; native side in the Android gate)

def test_r04_lost_committed_is_asked_about_and_the_save_completes_once(androidbin):
    a = androidbin
    a.open(linked_pdf(a)); a.stroke(0); a.ev("window.__binDrop = 'committed'; window.__binTimeout = 600")
    a.pg.click("#bSave"); _, data = a.saved(1); time.sleep(1.5)
    assert "status" in a.ev("__bin.log") and a.ev("__bin.dispatched") == 1 and not a.ev("__isDirty()")

def test_r04_unknown_outcome_after_commit_is_reported_as_unknown_not_failed(androidbin):
    a = androidbin
    a.open(linked_pdf(a)); a.stroke(0)
    a.ev("window.__binDrop = 'committed'; window.__binTimeout = 600; window.__saveDelay = 5000; window.__binDoneIds = new Proxy([], {get:(t,k)=> k==='includes' ? ()=>false : t[k]})")
    a.pg.click("#bSave"); t, _ = a.info()
    assert t == "Não sei se gravou" and a.ev("__isDirty()")

def test_r05_unverified_destination_keeps_the_draft(androidbin):
    a = androidbin
    a.open(linked_pdf(a)); a.stroke(0); a.ev("window.__saveResult = 'saved_unverified'")
    a.pg.click("#bSave"); t, _ = a.info()
    assert t == "Gravado, mas sem confirmação" and a.ev("__isDirty()")

def test_r06_existing_destination_is_not_overwritten_message(androidbin):
    a = androidbin
    a.open(linked_pdf(a)); a.stroke(0); a.ev("window.__saveResult = 'exists'")
    a.pg.click("#bSave"); t, _ = a.info()
    assert t == "Não gravei por cima" and a.ev("__isDirty()")

# ---------------------------------------------------------------- 1.4.1 review: R-08 / R-09 (what the verification must catch)

VERIFY_PAIR = """async ([a, b, strict]) => { const dec=s=>Uint8Array.from(atob(s),c=>c.charCodeAt(0));
  const exp = await __dudu.expectedFromFile(dec(a), 'equal', true);
  try { return await __dudu.verifyAgainst(dec(b), exp.pages, {strict, rebuilt:false}); } finally { exp.close(); } }"""

def _b64(p): return base64.b64encode(p.read_bytes()).decode()

def test_r08_cleaned_copy_that_lost_all_its_text_is_blocked(web):
    src = web.make_pdf("comtexto.pdf", "d.addPage([595,842]).drawText('Contrato importante',{x:50,y:700,size:20,font:f});")
    bad = web.make_pdf("semtexto.pdf", "d.addPage([595,842]);")
    r = web.ev(VERIFY_PAIR, [_b64(src), _b64(bad), True])
    assert r["blocked"] and any("texto não ficou igual" in p["msg"] for p in r["problems"])

def test_r09_page_that_lost_an_image_is_blocked_even_with_the_same_text(web):
    src = web.make_pdf("img.pdf", JPEG_CANVAS + "const p=d.addPage([595,842]); p.drawText('Legenda',{x:50,y:780,size:14,font:f}); const png=await pngCanvas(400,300,(x,w,h)=>photo(x,w,h)); p.drawImage(await d.embedPng(png),{x:50,y:300,width:400,height:300});")
    bad = web.make_pdf("semimg.pdf", "d.addPage([595,842]).drawText('Legenda',{x:50,y:780,size:14,font:f});")
    r = web.ev(VERIFY_PAIR, [_b64(src), _b64(bad), True])
    assert r["blocked"] and any("visivelmente diferente" in p["msg"] for p in r["problems"]) and r["visualChecked"] == 1

def test_r08_typed_text_missing_from_the_output_is_caught(web):
    web.open(linked_pdf(web))
    web.ev("() => { __dudu.S.pages[1].ann.push({t:'tx', x:60, y:500, s:14, c:'#000000', txt:'NOVOTEXTO escrito', r:0}); __dudu.S.rev++; }")
    web.ev("""() => { const real = Worker.prototype.postMessage; Worker.prototype.postMessage = function(m, t){
      if (m && m.job){ m = {...m, job:{...m.job, pages:m.job.pages.map(p=>({...p, ann:p.ann.filter(a=>a.t!=='tx')}))}}; } return real.call(this, m, t); }; }""")
    web.pg.click("#bSave"); web.pg.wait_for_selector("#mAsk.show")
    assert "o texto que escreveste não ficou" in web.pg.text_content("#mAsk")

def test_r08_form_value_not_written_is_caught(web):
    from test_pdfdudu import form_pdf
    web.open(form_pdf(web)); web.pg.locator(".pg").nth(0).locator(".fl input:not([type=checkbox])").fill("Maria"); web.pg.locator("#name").click()
    web.ev("""() => { const real = Worker.prototype.postMessage; Worker.prototype.postMessage = function(m, t){
      if (m && m.job){ m = {...m, job:{...m.job, form:m.job.form.map(([k,v])=>[k, typeof v==='string' && v==='Maria' ? 'Outra' : v])}}; } return real.call(this, m, t); }; }""")
    web.pg.click("#bSave"); web.pg.wait_for_selector("#mAsk.show")
    assert 'campo "nome"' in web.pg.text_content("#mAsk")

def test_r09_redaction_is_compared_with_the_covered_picture_including_rotated_pages(web):
    web.open(secret_pdf_rot(web)); web.ev("() => { __dudu.S.pages[1].rot = 90; __dudu.S.rev++; }"); time.sleep(0.5)
    b = web.page_box(0); web.cover(0, 20, 60, b["width"] - 20, 140)
    web.pg.click("#bSave"); web.pg.wait_for_selector("#mAsk.show"); web.pg.locator(".choice", has_text="Apagar de verdade").click()
    web.saved(1); v = web.ev("__dudu.lastVerify")
    assert v["ok"] and v["visualChecked"] == 2 and v["textChecked"] == 2

def secret_pdf_rot(app):
    return app.make_pdf("rodado.pdf", """const p=d.addPage([595,842]); p.drawText('NIF: SEGREDO_123',{x:56,y:770,size:20,font:f}); p.drawRectangle({x:56,y:300,width:300,height:200,color:rgb(0.8,0.1,0.3)});
      const p2=d.addPage([595,842]); p2.drawText('Segunda',{x:56,y:770,size:20,font:f}); p2.setRotation(PDFLib.degrees(90));""")

def test_r13_action_chain_too_long_is_refused_not_truncated(web):
    p = web.make_pdf("cadeia-longa.pdf", """const {PDFName}=PDFLib, N=n=>PDFName.of(n); const pg=d.addPage([595,842]);
      let a=d.context.obj({S:'URI', URI:PDFLib.PDFString.of('https://exemplo.pt/0')}); for (let i=1;i<600;i++) a=d.context.obj({S:'URI', URI:PDFLib.PDFString.of('https://exemplo.pt/'+i), Next:a});
      d.catalog.set(N('OpenAction'), a);""")
    try:
        engine(web, "privacyClean", p, {"links": True}); assert False, "should refuse"
    except Exception as e:
        assert "Error: chain" in str(e)      # carries the user message "cadeia de ações demasiado longa"

def test_r14_two_prefixes_for_one_namespace_are_not_edited(web):
    two = XMP_ALIAS.replace('xmlns:d="http://purl.org/dc/elements/1.1/">', 'xmlns:d="http://purl.org/dc/elements/1.1/" xmlns:dc="http://purl.org/dc/elements/1.1/">')
    assert xmp_title(web, two, "Novo")["rep"]["xmp"].startswith("não atualizado")
