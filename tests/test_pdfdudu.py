"""PDF Dudu — editor regression tests (see helpers.py for the driver)."""
import base64, io, json, re, time
import pypdf, pytest
from helpers import App, WEB_STUB, ANDROID_STUB, pdf_text, raw_contains
SECRET_HEX = b"534547524544"   # "SEGRED" as pdf-lib writes it

# ---------------------------------------------------------------- basics

def test_boot_theme_and_sample(web):
    assert web.ev("getComputedStyle(document.documentElement).getPropertyValue('--acc').trim()") == "#ff3d8b"
    assert web.ev("document.body.classList.contains('sample')")
    assert web.ev("__dudu.S.pages.length") == 2


def test_dark_theme_follows_system_and_keeps_paper_white(browser, server, files):
    a = App(browser, server, ANDROID_STUB, files, dark=False)
    a.ev("window.__systemThemeChanged(true)")
    assert a.ev("document.documentElement.dataset.theme") == "dark"
    assert a.ev("getComputedStyle(document.querySelector('.pg')).backgroundColor") == "rgb(255, 255, 255)"
    a.close()


def test_annotations_saved_in_place(web):
    web.stroke()
    web.tool("text"); b = web.page_box(); web.pg.mouse.click(b["x"] + 40, b["y"] + 480)
    web.pg.fill("#tVal", "Olá João — ação ç"); web.pg.click("#tForm button[type=submit]")
    web.pg.click("#bSave"); name, data = web.saved(1)
    assert name == "example-edited.pdf"
    r = pypdf.PdfReader(io.BytesIO(data)); assert len(r.pages) == 2
    assert "Olá João — ação ç" in pdf_text(data)
    assert r.get_fields()["nome"] is not None          # the form survived (edited in place)
    assert web.ev("__isDirty()") is False or web.ev("__dudu.S.sample")


def test_unsupported_characters_are_refused_not_dropped(web):
    web.tool("text"); b = web.page_box(); web.pg.mouse.click(b["x"] + 40, b["y"] + 480)
    web.pg.fill("#tVal", "ok 😀"); web.pg.click("#tForm button[type=submit]")
    assert "😀" in web.pg.text_content("#tWarn")
    assert web.ev("__dudu.S.pages[0].ann.length") == 0


# ---------------------------------------------------------------- redaction (N-01, R-02)

def secret_pdf(app):
    return app.make_pdf("segredo.pdf", """const p=d.addPage([595,842]); p.drawText('Contrato fictício',{x:56,y:770,size:20,font:f});
      p.drawText('NIF: SEGREDO_123456',{x:56,y:700,size:14,font:f}); p.drawText('Linha visível',{x:56,y:600,size:14,font:f});
      const p2=d.addPage([595,842]); p2.drawText('Segunda página do contrato fictício',{x:56,y:770,size:20,font:f});""")


def test_redaction_removes_covered_text_from_the_file(web):
    web.open(secret_pdf(web))
    b = web.page_box(); h = b["height"]
    # cover the whole page area around y=700pt
    web.cover(0, 20, h * (1 - 712 / 842), b["width"] - 20, h * (1 - 690 / 842))
    web.pg.click("#bSave"); web.pg.wait_for_selector("#mAsk.show"); web.pg.locator(".choice", has_text="Remove for good").click()
    _, data = web.saved(1)
    r = pypdf.PdfReader(io.BytesIO(data))
    assert len(r.pages) == 2
    assert not raw_contains(data, b"SEGREDO") and not raw_contains(data, SECRET_HEX)   # no text objects at all
    assert all(not (p["/Resources"].get("/Font") or {}) for p in r.pages)          # no fonts used (every page is an image again: Q-01)
    assert pdf_text(data).strip() == ""


def test_markdown_export_is_blocked_while_text_is_covered(web):
    web.open(secret_pdf(web))
    b = web.page_box(); h = b["height"]; web.cover(0, 20, h * (1 - 712 / 842), b["width"] - 20, h * (1 - 690 / 842))
    web.menu("Exportar texto"); title, _ = web.info()
    assert title == "Export blocked"
    assert web.ev("(window.__saves||[]).length") == 0


def test_markdown_export_without_covers(web):
    web.open(secret_pdf(web)); web.menu("Exportar texto"); name, data = web.saved(1)
    md = data.decode()
    assert name == "segredo.md" and "## Page 1" in md and "SEGREDO_123456" in md and "## Page 2" in md


# ---------------------------------------------------------------- forms (R-04, R-05, N-06)

def form_pdf(app):
    return app.make_pdf("form.pdf", """const form=d.getForm(); const p1=d.addPage([595,842]), p2=d.addPage([595,842]), p3=d.addPage([595,842]);
      const t=form.createTextField('nome'); t.addToPage(p1,{x:56,y:700,width:240,height:24}); t.addToPage(p3,{x:56,y:700,width:240,height:24});
      const c=form.createCheckBox('aceito'); c.addToPage(p1,{x:56,y:650,width:16,height:16});
      p2.drawText('Página do meio',{x:56,y:700,size:14,font:f});""")


def test_form_values_written_and_undoable(web):
    web.open(form_pdf(web))
    inp = web.pg.locator(".pg").nth(0).locator(".fl input:not([type=checkbox])")
    inp.fill("Maria"); web.pg.locator("#name").click()
    web.pg.locator(".fl input[type=checkbox]").first.check()
    web.pg.click("#bSave"); _, data = web.saved(1)
    f = pypdf.PdfReader(io.BytesIO(data)).get_fields()
    assert f["nome"]["/V"] == "Maria" and f["aceito"]["/V"] == "/Yes"
    web.pg.click("#bUndo"); web.pg.click("#bUndo"); time.sleep(0.4)
    assert web.ev("__dudu.S.form.size") == 0


def test_repeated_field_reaches_unseen_page_before_rasterising(web):
    web.open(form_pdf(web))
    web.pg.locator(".pg").nth(0).locator(".fl input:not([type=checkbox])").fill("Maria"); web.pg.locator("#name").click()
    b = web.page_box(); web.cover(0, 300, 300, 380, 340)
    web.pg.click("#bSave"); web.pg.wait_for_selector("#mAsk.show"); web.pg.locator(".choice", has_text="Remove for good").click()
    web.saved(1)
    vals = web.ev("""(async()=>{ const doc=__dudu.S.srcs[0].doc, out=[];
      for (const n of [1,3]){ const a=(await (await doc.getPage(n)).getAnnotations()).find(x=>x.fieldName==='nome'); out.push(doc.annotationStorage.getRawValue(a.id)?.value); }
      return out; })()""")
    assert vals == ["Maria", "Maria"]


def test_form_write_failure_blocks_save(android):
    android.open(form_pdf(android))
    android.ev("__dudu.S.form.set('0|naoexiste','x')")
    android.pg.click("#bSave"); title, body = android.info()
    assert title == "Could not save the form" and "naoexiste" in body
    assert android.ev("__saves.length") == 0


# ---------------------------------------------------------------- saving, sharing, locking (R-03, N-03)

def test_share_does_not_count_as_saved(android):
    android.open(form_pdf(android)); android.stroke()
    android.pg.click("#bShare"); android.pg.wait_for_function("__calls.some(c=>c[0]==='share')"); android.idle()
    assert android.ev("__isDirty()") is True


def test_one_save_at_a_time_and_result_goes_to_the_right_request(android):
    android.open(form_pdf(android)); android.stroke()
    android.ev("window.__saveDelay=1200")
    android.pg.click("#bSave"); android.pg.click("#bSave", force=True); android.pg.click("#bSave", force=True)
    android.idle()
    assert android.ev("__calls.filter(c=>c[0]==='save').length") == 1
    assert android.ev("__isDirty()") is False


def test_cancelled_save_keeps_document_dirty(android):
    android.open(form_pdf(android)); android.stroke(); android.ev("window.__saveResult='cancelled'")
    android.pg.click("#bSave"); android.idle()
    assert android.ev("__isDirty()") is True


def test_print_passes_page_count(android):
    android.open(form_pdf(android)); android.menu("Imprimir"); android.idle()
    assert android.ev("__calls.find(c=>c[0]==='print')[2]") == 3


# ---------------------------------------------------------------- OCR (N-04, N-08, N-09)

def scan_pdf(app):
    jpg = base64.b64encode((app.files / "photo.jpg").read_bytes()).decode()
    return app.make_pdf("scan.pdf", f"""const img=await d.embedJpg(Uint8Array.from(atob('{jpg}'),c=>c.charCodeAt(0)));
      d.addPage([595,446]).drawImage(img,{{x:0,y:0,width:595,height:446}});""")


def test_ocr_layer_search_save_and_undo(android):
    android.open(scan_pdf(android)); android.stroke()
    android.menu("Reconhecer texto"); android.pg.wait_for_selector("#mAsk.show")
    android.pg.locator(".choice", has_text="Done").click(); android.idle()
    assert android.ev("__dudu.S.ocr.size") == 1
    android.pg.click("#bFind"); android.pg.fill("#sq", "renda mensal"); time.sleep(0.8)
    assert android.pg.text_content("#sres") == "1/1"
    android.pg.click("#sClose")
    android.pg.click("#bSave"); _, data = android.saved(1)
    assert "Renda mensal 950 euros" in pdf_text(data)
    android.pg.click("#bUndo"); time.sleep(0.3)          # removes the OCR, not the stroke
    assert android.ev("__dudu.S.ocr.size") == 0 and android.ev("__dudu.S.pages[0].ann.length") == 1


def test_ocr_timeout_releases_the_app(android):
    android.open(scan_pdf(android)); android.ev("window.__ocrMode='never'")
    android.menu("Reconhecer texto"); title, _ = android.info()
    assert title == "Recognition stopped"
    android.idle(); assert android.ev("__dudu.S.ocr.size") == 0


def test_empty_ocr_is_not_stored_as_done(android):
    android.open(scan_pdf(android)); android.ev("window.__ocrMode='empty'")
    android.menu("Reconhecer texto"); title, _ = android.info()
    assert title == "No text found" and android.ev("__dudu.S.ocr.size") == 0
    assert android.ev("__dudu.S.hist.length") == 0


def test_ocr_on_page_with_text_is_not_added_to_pdf(android):
    android.open(secret_pdf(android)); android.menu("Reconhecer texto")
    android.pg.wait_for_selector("#mAsk.show"); android.pg.locator(".choice", has_text="Recognise anyway").click()
    android.pg.wait_for_function("document.getElementById('aTitle').textContent.startsWith('Text recognised')")
    # the text is not added to this PDF, so saving a searchable PDF is not offered
    assert not android.pg.locator("#mAsk.show .choice", has_text="Save as searchable PDF").count()
    android.pg.locator(".choice", has_text="Done").click(); android.idle()
    assert android.ev("[...__dudu.S.ocr.values()].every(o=>o.native)")
    android.stroke(); android.pg.click("#bSave"); _, data = android.saved(1)
    assert "arrendamento" not in pdf_text(data)


# ---------------------------------------------------------------- pages grid (N-10)

def numbered_pdf(app, n=5):
    return app.make_pdf("numeros.pdf", f"for (let i=1;i<={n};i++) d.addPage([595,842]).drawText('PAGINA_'+i,{{x:56,y:770,size:30,font:f}});")


def test_touch_hold_and_drag_reorders_pages(browser, server, files):
    a = App(browser, server, WEB_STUB, files, touch=True)
    a.open(numbered_pdf(a)); a.pg.click("#vPages"); time.sleep(0.8)
    cdp = a.ctx.new_cdp_session(a.pg)
    t0 = a.pg.locator(".th").nth(0).bounding_box(); t2 = a.pg.locator(".th").nth(2).bounding_box()
    x, y = t0["x"] + 70, t0["y"] + 90
    cdp.send("Input.dispatchTouchEvent", {"type": "touchStart", "touchPoints": [{"x": x, "y": y}]}); time.sleep(0.7)
    assert a.ev("document.body.classList.contains('gedit')")
    tx, ty = t2["x"] + 70, t2["y"] + 90
    for k in range(1, 13):
        cdp.send("Input.dispatchTouchEvent", {"type": "touchMove", "touchPoints": [{"x": x + (tx - x) * k / 12, "y": y + (ty - y) * k / 12}]}); time.sleep(0.03)
    cdp.send("Input.dispatchTouchEvent", {"type": "touchEnd", "touchPoints": []}); time.sleep(0.8)
    order = a.ev("__dudu.S.pages.map(p=>p.idx+1).join('')")
    assert order != "12345" and sorted(order) == list("12345"), order
    a.pg.click("#bUndo"); time.sleep(0.6)
    assert a.ev("__dudu.S.pages.map(p=>p.idx+1).join('')") == "12345"
    a.close()


def test_quick_swipe_scrolls_instead_of_dragging(browser, server, files):
    a = App(browser, server, WEB_STUB, files, touch=True)
    a.open(numbered_pdf(a, 12)); a.pg.click("#vPages"); time.sleep(0.8)
    cdp = a.ctx.new_cdp_session(a.pg); t = a.pg.locator(".th").nth(2).bounding_box()
    x, y = t["x"] + 70, t["y"] + 120
    cdp.send("Input.dispatchTouchEvent", {"type": "touchStart", "touchPoints": [{"x": x, "y": y}]})
    for k in range(1, 8): cdp.send("Input.dispatchTouchEvent", {"type": "touchMove", "touchPoints": [{"x": x, "y": y - 25 * k}]}); time.sleep(0.02)
    cdp.send("Input.dispatchTouchEvent", {"type": "touchEnd", "touchPoints": []}); time.sleep(0.6)
    assert not a.ev("document.body.classList.contains('gedit')")
    assert a.ev("__dudu.S.pages.map(p=>p.idx+1).join(',')") == ",".join(str(i) for i in range(1, 13))
    a.close()


def test_select_extract_uses_page_identity(web):
    web.open(numbered_pdf(web)); web.pg.click("#vPages"); time.sleep(0.6)
    web.pg.locator("#gbar button", has_text="Select").click()
    for i in (1, 3): web.pg.locator(".th").nth(i).click(position={"x": 60, "y": 80})
    web.pg.locator("#gbar button", has_text="Extract").click(); name, data = web.saved(1)
    assert name == "numeros-pages-2_4.pdf"
    assert [p.extract_text().strip() for p in pypdf.PdfReader(io.BytesIO(data)).pages] == ["PAGINA_2", "PAGINA_4"]


def test_delete_and_move_buttons_in_edit_mode(web):
    web.open(numbered_pdf(web)); web.pg.click("#vPages"); time.sleep(0.6)
    web.ev("document.querySelector('.th').dispatchEvent(new PointerEvent('pointerdown',{bubbles:true,isPrimary:true,pointerId:7}))"); time.sleep(0.6)
    web.ev("document.querySelector('.th').dispatchEvent(new PointerEvent('pointerup',{bubbles:true,isPrimary:true,pointerId:7}))")
    assert web.ev("document.body.classList.contains('gedit')")
    web.pg.locator(".th").nth(0).locator("[data-a=r]").click(force=True); time.sleep(0.4)
    web.pg.locator(".th").nth(4).locator(".x").click(force=True); time.sleep(0.4)
    assert web.ev("__dudu.S.pages.map(p=>p.idx+1).join('')") == "2134"


# ---------------------------------------------------------------- opening, merging, search (R-10, N-13)

def test_merge_is_all_or_nothing(web, files):
    web.open(numbered_pdf(web, 2))
    web.pg.set_input_files("#fMerge", [str(form_pdf(web)), str(files / "corrupt.pdf")])
    title, body = web.info()
    assert "None of the files" in body and web.ev("__dudu.S.pages.length") == 2


def test_search_updates_after_merge(web):
    web.open(numbered_pdf(web, 2)); web.pg.click("#bFind"); web.pg.fill("#sq", "pagina_"); time.sleep(0.8)
    assert web.pg.text_content("#sres").endswith("/2")
    web.pg.set_input_files("#fMerge", str(numbered_pdf(web, 3))); web.idle(); time.sleep(1.2)
    assert web.pg.text_content("#sres").endswith("/5")


def test_file_from_other_app_via_one_time_url(android, server):
    url = server.replace("index.html", "sample.pdf")
    android.ev(f"setTimeout(()=>window.__openFromUrl({json.dumps(url)}, 'whatsapp.pdf'))")
    android.pg.wait_for_function("document.getElementById('name').textContent==='whatsapp.pdf'"); android.idle()


# ---------------------------------------------------------------- drafts (R-09, N-05)

def test_draft_is_recovered_after_restart(browser, server, files):
    a = App(browser, server, ANDROID_STUB, files); a.open(form_pdf(a)); a.stroke(); time.sleep(2.6)
    a.pg.reload(); a.pg.wait_for_selector("#mAsk.show", timeout=15000)
    assert a.pg.text_content("#aTitle") == "Recover your work?"
    assert a.ev("document.getElementById('aCancel').hidden")
    a.pg.locator(".choice", has_text="Recover").click()
    a.pg.wait_for_function("document.getElementById('name').textContent==='form.pdf'")
    assert a.ev("__dudu.S.pages[0].ann.length") == 1 and a.ev("__isDirty()") is True
    # discarding removes it for good
    a.pg.reload(); a.pg.wait_for_selector("#mAsk.show", timeout=15000); a.pg.locator(".choice", has_text="Discard").click(); time.sleep(0.5)
    a.pg.reload(); a.pg.wait_for_function("document.querySelectorAll('.pg').length===2"); time.sleep(1)
    assert not a.ev("document.getElementById('mAsk').classList.contains('show')")
    a.close()


# ---------------------------------------------------------------- scanning (R-06, N-12, N-14)

def test_native_scan_result_and_cancel(android, server):
    android.open(form_pdf(android))
    android.menu("Digitalizar"); android.pg.wait_for_function("__calls.some(c=>c[0]==='scan')")
    assert android.ev("__dudu.op && __dudu.op.kind") == "scan"
    android.ev("setTimeout(()=>window.__scanDone('cancelled'))"); android.idle()
    android.menu("Digitalizar"); android.pg.wait_for_function("__calls.filter(c=>c[0]==='scan').length===2")
    android.ev(f"setTimeout(()=>window.__scanResultUrl({json.dumps(server.replace('index.html','sample.pdf'))}, 2))")
    android.pg.wait_for_selector("#mAsk.show"); assert android.ev("document.getElementById('aCancel').hidden")
    android.pg.locator(".choice", has_text="Add to the end").click(); android.idle()
    assert android.ev("__dudu.S.pages.length") == 5


def test_builtin_scanner_rejects_crossed_corners_and_keeps_photo(web, files):
    web.menu("Digitalizar")   # no Android: the built-in scanner opens the file chooser
    web.pg.set_input_files("#fScan", str(files / "photo.jpg")); web.pg.wait_for_selector("#scan.show"); time.sleep(0.4)
    r = web.ev("""(()=>{ const c=document.getElementById('scCv').getBoundingClientRect(), {s,ox,oy}=__dudu.SC.fit, q=__dudu.SC.q;
      return [c.x+ox+q[0][0]*s, c.y+oy+q[0][1]*s, c.x+ox+q[2][0]*s, c.y+oy+q[2][1]*s]; })()""")
    web.pg.mouse.move(r[0], r[1]); web.pg.mouse.down(); web.pg.mouse.move(r[2] + 5, r[3] + 5, steps=4); web.pg.mouse.up()
    web.pg.click("#scDone"); title, _ = web.info()
    assert title == "Invalid corners" and web.ev("!!__dudu.SC.src")
    web.pg.click("#scFull"); web.pg.click("#scDone")
    web.pg.wait_for_function("document.getElementById('name').textContent.startsWith('scan')", timeout=15000)
    web.idle(); assert web.ev("__dudu.S.pages.length") == 1


# ---------------------------------------------------------------- close

def test_close_returns_to_welcome_and_resets_modes(web):
    web.open(numbered_pdf(web)); web.pg.click("#vPages"); time.sleep(0.4)
    web.pg.click("#bClose"); web.idle(); time.sleep(0.4)
    assert web.pg.text_content("#name") == "example.pdf"
    assert not web.ev("document.body.classList.contains('pages') || document.body.classList.contains('gedit')")
