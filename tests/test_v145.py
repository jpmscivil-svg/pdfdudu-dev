"""1.4.5: fixes for GPT's 1.4.4 findings G-01..G-04 (Claude's own checks; GPT's tests are in test_gpt_independent.py)."""
import time
from pypdf import PdfWriter
from test_gpt_independent import text_page, fixture


def draft_ready(a, srcs, timeout=15):
    js = """async (n) => { const db=await new Promise((res,rej)=>{const r=indexedDB.open('pdfdudu',1); r.onsuccess=()=>res(r.result); r.onerror=()=>rej(r.error);});
      try { return await new Promise((res,rej)=>{ const r=db.transaction('kv','readonly').objectStore('kv').get('state');
        r.onsuccess=()=>res(!!r.result && r.result.srcs.length===n && r.result.pages.some(p=>p.ann.length)); r.onerror=()=>rej(r.error); }); } finally { db.close(); } }"""
    end = time.time() + timeout
    while time.time() < end:              # evaluate() awaits the promise; wait_for_function would not
        if a.ev(js, srcs): return
        time.sleep(0.2)
    raise AssertionError("draft never written")


def test_g01_unverified_md_export_says_not_confirmed(androidbin, tmp_path):
    a = androidbin; w = PdfWriter(); text_page(w, "MD CHECK")
    a.open(fixture(tmp_path, "m.pdf", w)); a.ev("window.__saveResult='saved_unverified'")
    a.menu("Export text"); a.pg.wait_for_selector("#mInfo.show", timeout=20000)
    assert a.pg.text_content("#iTitle") == "Exported, but not confirmed"
    assert "Text exported" not in (a.ev("document.querySelector('#toast.show')?.textContent") or "")


def test_g02_partial_md_export_warns_file_may_be_incomplete(androidbin, tmp_path):
    a = androidbin; w = PdfWriter(); text_page(w, "MD CHECK")
    a.open(fixture(tmp_path, "m.pdf", w)); a.ev("window.__saveResult='partial'")
    a.menu("Export text"); t, body = a.info()
    assert t == "Saving failed halfway" and "may be incomplete" in body and "m.md" in body


def test_md_export_mismatch_and_exists_use_the_same_wording_as_saving(androidbin, tmp_path):
    a = androidbin; w = PdfWriter(); text_page(w, "MD CHECK")
    a.open(fixture(tmp_path, "m.pdf", w))
    for code, title in (("mismatch", "The saved file is different"), ("exists", "Not saved over an existing file"), ("unprovable", "Not saved")):
        a.ev(f"window.__saveResult='{code}'"); a.menu("Export text"); t, _ = a.info()
        assert t == title, (code, t); a.idle()          # info() already closed the dialog


def test_g03_pages_bar_wraps_instead_of_clipping(androidbin, tmp_path):
    a = androidbin; w = PdfWriter()
    for _ in range(12): w.add_blank_page(200, 200)
    a.open(fixture(tmp_path, "p.pdf", w)); a.pg.set_viewport_size({"width": 360, "height": 800})
    a.pg.click("#vPages"); a.pg.locator("#gbar button", has_text="Select").click(); a.pg.locator("#gbar button", has_text="All").click()
    assert a.ev("""(()=>{ const g=document.getElementById('gbar').getBoundingClientRect();
      return [...document.querySelectorAll('#gbar button')].every(b=>{ const q=b.getBoundingClientRect(); return q.left>=g.left-1 && q.right<=g.right+1; }); })()""")


def test_g04_recovery_keeps_each_merged_files_name(web, tmp_path):
    a = web; f = PdfWriter(); text_page(f, "FIRST"); s = PdfWriter(); text_page(s, "SECOND")
    a.open(fixture(tmp_path, "alpha.pdf", f)); a.pg.set_input_files("#fMerge", str(fixture(tmp_path, "beta.pdf", s)))
    a.pg.wait_for_function("__dudu.S.srcs.length===2"); a.idle(); a.stroke(); draft_ready(a, 2)
    a.pg.reload(); a.pg.wait_for_selector("#mAsk.show", timeout=15000)
    a.pg.locator("#mAsk.show .choice", has_text="Recover").click()
    a.pg.wait_for_function("__dudu.S.srcs.length===2 && !document.querySelector('#mAsk.show')")
    assert a.ev("__dudu.S.srcs.map(x=>x.name)") == ["alpha.pdf", "beta.pdf"]


# ---- G-06 follow-up (Claude): drawn edits are checked by picture; correct saves must still pass
from pypdf.generic import NameObject as _N, NumberObject as _Num


def _verify(a, data):
    import base64
    return a.ev("async b => await __dudu.verifyOut(Uint8Array.from(atob(b), c=>c.charCodeAt(0)), __dudu.S.pages, false, false)",
                base64.b64encode(data).decode())


def _drag(a, tool, i=0, y=0.4):
    a.tool(tool); b = a.page_box(i)
    a.pg.mouse.move(b["x"] + 40, b["y"] + b["height"] * y); a.pg.mouse.down()
    a.pg.mouse.move(b["x"] + b["width"] - 40, b["y"] + b["height"] * y + 20, steps=6); a.pg.mouse.up()


def _two_pages(tmp_path, rotate=0):
    w = PdfWriter()
    for t in ("PAGE ONE", "PAGE TWO"):
        p = text_page(w, t)
        if rotate: p[_N("/Rotate")] = _Num(rotate)
    return fixture(tmp_path, f"two-{rotate}.pdf", w)


def test_highlight_missing_is_caught_and_correct_save_passes(web, tmp_path):
    a = web; path = _two_pages(tmp_path); a.open(path); _drag(a, "hl")
    a.pg.click("#bSave"); _, good = a.saved(1); a.idle()
    assert _verify(a, good)["ok"]
    r = _verify(a, path.read_bytes()); assert not r["ok"] and "page 1" in r["problems"][0]["msg"], r


def test_image_missing_is_caught_and_correct_save_passes(web, files, tmp_path):
    a = web; path = _two_pages(tmp_path); a.open(path); a.tool("img"); b = a.page_box(0)
    for attempt in range(3):  # the tap can land before the page is ready on a slow runner; retry the real tap
        try:
            with a.pg.expect_file_chooser(timeout=8000) as fc: a.pg.mouse.click(b["x"] + b["width"] * 0.3, b["y"] + b["height"] * 0.3)
            break
        except Exception:
            if attempt == 2: raise
            b = a.page_box(0)
    fc.value.set_files(str(files / "photo.jpg")); a.pg.wait_for_function("__dudu.S.pages[0].ann.some(x=>x.t==='img')", timeout=15000)
    a.pg.click("#bSave"); _, good = a.saved(1); a.idle()
    assert _verify(a, good)["ok"]
    assert not _verify(a, path.read_bytes())["ok"]


def test_edit_on_page_two_of_rotated_pages(web, tmp_path):
    a = web; path = _two_pages(tmp_path, rotate=90); a.open(path); a.stroke(1)
    a.pg.click("#bSave"); _, good = a.saved(1); a.idle()
    assert _verify(a, good)["ok"], "a correct save of a rotated page must pass"
    r = _verify(a, path.read_bytes()); assert not r["ok"] and "page 2" in r["problems"][0]["msg"], r
