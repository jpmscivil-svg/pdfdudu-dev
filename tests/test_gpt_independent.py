"""Independent QA — GPT review of PDF Dudu 1.4.1 (R-01, R-02, R-03, R-04, R-05, R-08).

Run: python -m pytest -q tests/test_gpt_independent.py
This suite uses the existing browser driver, but builds its own PDF fixtures with
pypdf, independently of Dudu's pdf-lib writer. Tests exercise actual export paths
and inject faults at explicit boundaries. A safe refusal is allowed for complex
PDFs; a false success, data loss, or silent privacy leak is not.
Do not weaken assertions to obtain a green build. If an interface changes,
adapt the driver while preserving the observed invariant.
"""
import base64
import io
import re
import time

from pypdf import PdfReader, PdfWriter
from pypdf.generic import (
    ArrayObject, DecodedStreamObject, DictionaryObject, IndirectObject,
    NameObject, NumberObject,
)

N = NameObject
SECRET = bytes(range(31, 79))


def pdf_bytes(writer):
    out = io.BytesIO()
    writer.write(out)
    return out.getvalue()


def dictionary(**items):
    return DictionaryObject({N("/" + key): val for key, val in items.items()})


def array(*values):
    return ArrayObject([NumberObject(v) for v in values])


def stream(writer, data, **entries):
    obj = DecodedStreamObject()
    obj.set_data(data)
    obj.update(dictionary(**entries))
    return writer._add_object(obj)


def text_page(writer, text="INDEPENDENT QA TEXT"):
    page = writer.add_blank_page(200, 200)
    font = writer._add_object(dictionary(Type=N("/Font"), Subtype=N("/Type1"),
                                          BaseFont=N("/Helvetica")))
    page[N("/Resources")] = dictionary(Font=dictionary(Same=font))
    page[N("/Contents")] = stream(writer, b"BT /Same 12 Tf 20 140 Td (" +
                                  text.encode("ascii") + b") Tj ET")
    return page


def fixture(tmp_path, name, writer):
    path = tmp_path / name
    path.write_bytes(pdf_bytes(writer))
    return path


def payload(data):
    return base64.b64encode(data).decode("ascii")


def outcome(app):
    """Observe handover or refusal without clicking an unsafe override."""
    app.pg.wait_for_function(
        "(__saves||[]).length>0 || document.querySelector('#mInfo.show') || "
        "document.querySelector('#mAsk.show')", timeout=30000
    )
    if app.ev("(__saves||[]).length"):
        return app.saved(1)[1]
    if app.pg.locator("#mAsk.show").count():
        assert not app.pg.locator(".choice", has_text=re.compile(r"Save anyway|Guardar mesmo assim", re.I)).count(), (
            "A structurally unsafe rebuild must not offer an override"
        )
        return None
    return None


def check_graph(app, data):
    return app.ev("""async b64 => {
      const bytes=Uint8Array.from(atob(b64), c=>c.charCodeAt(0));
      return await __dudu.verifyAgainst(bytes,
        [{rot:0,size:[200,200],userUnit:1,text:'equal',words:[]}],
        {strict:false,rebuilt:true});
    }""", payload(data))


def test_gpt_r01_rebuild_verifier_must_fail_closed_on_dangling_reference(web, tmp_path):
    good = PdfWriter()
    good.add_blank_page(200, 200)
    assert check_graph(web, pdf_bytes(good))["ok"], "healthy control must pass"
    bad = PdfWriter()
    page = bad.add_blank_page(200, 200)
    page[N("/GPTMissingReference")] = IndirectObject(999, 0, bad)
    result = check_graph(web, pdf_bytes(bad))
    assert result.get("blocked") or any(
        p.get("sev") == "block" for p in result.get("problems", [])
    ), f"Dangling object reference was not blocked: {result}"

    # Independently generated real export fixture: the retained page references a missing XObject.
    writer = PdfWriter()
    first = text_page(writer, "RETAINED TEXT")
    text_page(writer, "REMOVED TEXT")
    first["/Resources"][N("/XObject")] = dictionary(Ghost=IndirectObject(999, 0, writer))
    first[N("/Contents")] = stream(writer, b"BT /Same 12 Tf 20 140 Td (RETAINED TEXT) Tj ET q /Ghost Do Q")
    web.open(fixture(tmp_path, "gpt-dangling-export.pdf", writer))
    web.ev("() => { const s=__dudu.S; s.pages=[s.pages[0]]; s.rev++; }")
    web.pg.click("#bSave")
    assert outcome(web) is None, "A real export containing a broken reference must not reach the save destination"


def all_streams(data):
    reader = PdfReader(io.BytesIO(data), strict=True)
    refs = {(num, gen) for gen, table in reader.xref.items() if gen != 65535
            for num in table if num}
    refs |= {(num, 0) for num in reader.xref_objStm}
    for num, gen in refs:
        obj = reader.get_object(IndirectObject(num, gen, reader))
        if hasattr(obj, "get_data"):
            yield obj.get_data()


def test_gpt_r02_resource_name_collision_does_not_retain_removed_page_image(web, tmp_path):
    writer = PdfWriter()
    first = text_page(writer, "PUBLIC TEXT")
    second = writer.add_blank_page(200, 200)
    image = stream(writer, SECRET, Type=N("/XObject"), Subtype=N("/Image"),
                   Width=NumberObject(4), Height=NumberObject(4),
                   ColorSpace=N("/DeviceRGB"), BitsPerComponent=NumberObject(8))
    resources = first["/Resources"]
    # /Same is a font on the retained page, an unrelated image on the removed page.
    resources[N("/XObject")] = dictionary(Same=image)
    shared = writer._add_object(resources)
    first[N("/Resources")] = shared
    second[N("/Resources")] = shared
    second[N("/Contents")] = stream(writer, b"q 80 0 0 80 40 40 cm /Same Do Q")
    original = fixture(tmp_path, "namespace-collision.pdf", writer)
    assert SECRET in list(all_streams(original.read_bytes()))
    web.open(original)
    web.ev("() => { const s=__dudu.S; s.pages=[s.pages[0]]; s.rev++; }")
    web.pg.click("#bSave")
    data = outcome(web)
    assert data is not None, "Supported simple extraction must succeed, not merely refuse"
    if data is not None:
        reader = PdfReader(io.BytesIO(data), strict=True)
        assert len(reader.pages) == 1
        assert "PUBLIC TEXT" in reader.pages[0].extract_text()
        assert SECRET not in data and not any(SECRET in x for x in all_streams(data)), (
            "Pixels belonging only to the removed page survive in an exported stream"
        )
    assert original.read_bytes() == pdf_bytes(writer)


def test_gpt_r03_nested_inherited_form_resources_preserve_image_or_refuse(web, tmp_path):
    writer = PdfWriter()
    page = writer.add_blank_page(200, 200)
    writer.add_blank_page(200, 200)
    pixels = bytes([255, 0, 0] * 16)
    image = stream(writer, pixels, Type=N("/XObject"), Subtype=N("/Image"),
                   Width=NumberObject(4), Height=NumberObject(4),
                   ColorSpace=N("/DeviceRGB"), BitsPerComponent=NumberObject(8))
    form2 = stream(writer, b"q 80 0 0 80 40 40 cm /Im Do Q",
                   Type=N("/XObject"), Subtype=N("/Form"), BBox=array(0, 0, 200, 200))
    form1 = stream(writer, b"/F2 Do", Type=N("/XObject"),
                   Subtype=N("/Form"), BBox=array(0, 0, 200, 200))
    # Forms inherit page resources. Deliberately put the transitive dependencies first.
    page[N("/Resources")] = dictionary(XObject=dictionary(Im=image, F2=form2, F1=form1))
    page[N("/Contents")] = stream(writer, b"/F1 Do")
    original = fixture(tmp_path, "nested-forms.pdf", writer)
    render = """async b64 => {
      const doc=await __dudu.pdfjs.getDocument({data:Uint8Array.from(atob(b64),c=>c.charCodeAt(0))}).promise;
      try {
        const p=await doc.getPage(1), v=p.getViewport({scale:1});
        const c=document.createElement('canvas'); c.width=v.width; c.height=v.height;
        const ctx=c.getContext('2d');
        await p.render({canvasContext:ctx,viewport:v}).promise;
        return [...ctx.getImageData(80,120,1,1).data];
      } finally { await doc.destroy(); }
    }"""
    before = web.ev(render, payload(original.read_bytes()))
    assert before[0] > 230 and before[1] < 20 and before[2] < 20, (
        f"fixture is not visibly red in the independent renderer: {before}"
    )
    web.open(original)
    web.ev("() => { const s=__dudu.S; s.pages=[s.pages[0]]; s.rev++; }")
    web.pg.click("#bSave")
    data = outcome(web)
    assert data is not None, "Supported nested Form extraction must succeed, not merely refuse"
    if data is not None:
        after = web.ev(render, payload(data))
        assert max(abs(a-b) for a,b in zip(before, after)) <= 3, (
            f"Image disappeared or changed in the rebuilt page: {before} -> {after}"
        )


def test_gpt_r04_lost_post_commit_ack_cannot_be_reported_as_definite_failure(androidbin):
    a = androidbin
    a.ev("window.__binDrop='committed'; window.__binTimeout=600")
    result = a.ev("""async () => {
      try {
        await sendBin('share','gpt-ack-fault-01',new Uint8Array([1,2,3,4]),{filename:'qa.pdf'});
        return {status:'committed'};
      } catch(e) {
        return {status:String(e.code||''),message:String(e.message||e)};
      }
    }""")
    assert a.ev("__calls.filter(c=>c[0]==='share').length") == 1
    state = (result.get("status","") + " " + result.get("message","")).lower()
    assert result["status"] == "committed" or re.search(
        r"unknown|uncertain|indeterminate|desconhecid|incert", state
    ), f"Share already dispatched, but sender returned an ordinary failure: {result}"


def test_gpt_r05_unverified_destination_retains_recovery(androidbin, tmp_path):
    writer = PdfWriter()
    text_page(writer)
    a = androidbin
    a.open(fixture(tmp_path, "unverified.pdf", writer))
    a.stroke()
    a.ev("window.__saveResult='saved_unverified'")
    a.pg.click("#bSave")
    a.pg.wait_for_function("(__saves||[]).length===1")
    a.pg.wait_for_function(
        "!__dudu.op || document.querySelector('#mAsk.show') || document.querySelector('#mInfo.show')"
    )
    assert a.ev("__isDirty()"), "Unverified destination was treated as a confirmed save"
    assert a.ev("""async () => {
      const db=await new Promise((resolve,reject)=>{const r=indexedDB.open('pdfdudu',1);
        r.onsuccess=()=>resolve(r.result);r.onerror=()=>reject(r.error);});
      return await new Promise((resolve,reject)=>{const t=db.transaction('kv','readonly');
        const r=t.objectStore('kv').get('state');r.onsuccess=()=>resolve(!!r.result && JSON.stringify(r.result.pages)===JSON.stringify(__dudu.S.pages) && JSON.stringify(r.result.form)===JSON.stringify([...__dudu.S.form]) && r.result.name===__dudu.S.name);
        r.onerror=()=>reject(r.error);});
    }"""), "Recovery is absent or does not contain the current document pages and form state"


def test_gpt_r08_privacy_copy_cannot_lose_all_body_text(web, tmp_path):
    writer = PdfWriter()
    text_page(writer, "KEEP THIS LEGAL CONTRACT TEXT")
    writer.add_metadata({"/Author": "REMOVE THIS AUTHOR"})
    original = fixture(tmp_path, "privacy-body.pdf", writer)
    blank = PdfWriter()
    blank.add_blank_page(200, 200)
    web.open(original)
    web.menu("Inspetor e otimização")
    web.pg.wait_for_function("__dudu.IS.R", timeout=30000)
    web.pg.click("[data-tab=priv]")
    web.pg.click("[data-act=priv]")
    web.pg.wait_for_function("__dudu.IS.priv", timeout=30000)
    # Fault injection at the worker-result boundary: output valid but body content missing.
    web.ev("""b64 => {
      __dudu.IS.priv.bytes=Uint8Array.from(atob(b64),c=>c.charCodeAt(0));
      delete __dudu.IS.priv.check;
    }""", payload(pdf_bytes(blank)))
    web.pg.click("[data-act=savepriv]")
    data = outcome(web)
    assert data is None, "Privacy cleaner accepted a valid PDF whose entire body text disappeared"
    assert "KEEP THIS LEGAL CONTRACT TEXT" in PdfReader(str(original)).pages[0].extract_text()


# PDF Dudu 1.4.4: independent UI regressions, expected red on ef98422.
def test_gpt_g01_markdown_unverified_save_must_not_claim_success(androidbin, tmp_path):
    a = androidbin
    writer = PdfWriter()
    text_page(writer, "MD CONFIRMATION")
    a.open(fixture(tmp_path, "markdown-confirmation.pdf", writer))
    a.ev("window.__saveResult='saved_unverified'")
    a.menu("Export text")
    a.pg.wait_for_function("(__saves||[]).length===1", timeout=20000)
    a.idle()
    name, data = a.saved(1)
    assert name.endswith(".md") and b"MD CONFIRMATION" in data
    state = a.ev("""() => ({
      title: document.querySelector('#mInfo.show #iTitle')?.textContent || '',
      body: document.querySelector('#mInfo.show #iBody')?.textContent || '',
      toast: document.querySelector('#toast.show')?.textContent || ''
    })""")
    assert re.search(r"not confirmed|unverified|not sure|could not confirm|cannot confirm", 
                     state["title"] + " " + state["body"], re.I), state
    assert not re.search(r"^Text exported|^Exported|^Saved:", state["toast"], re.I), state


def test_gpt_g02_markdown_partial_write_must_disclose_possible_file(androidbin, tmp_path):
    a = androidbin
    writer = PdfWriter()
    text_page(writer, "PARTIAL WRITE CONTROL")
    a.open(fixture(tmp_path, "markdown-partial.pdf", writer))
    a.ev("window.__saveResult='partial'")
    a.menu("Export text")
    a.pg.wait_for_function("(__saves||[]).length===1", timeout=20000)
    a.idle()
    a.pg.wait_for_selector("#mInfo.show")
    state = a.pg.text_content("#iTitle") + " " + a.pg.text_content("#iBody")
    assert re.search(r"partial|halfway|incomplete", state, re.I), state


def test_gpt_g03_pages_actions_fit_at_412px(androidbin, tmp_path):
    a = androidbin
    writer = PdfWriter()
    for i in range(12):
        writer.add_blank_page(200, 200)
    a.open(fixture(tmp_path, "pages-toolbar.pdf", writer))
    a.pg.set_viewport_size({"width": 412, "height": 800})
    a.pg.click("#vPages")
    a.pg.get_by_role("button", name="Select", exact=True).click()
    a.pg.get_by_role("button", name="All", exact=True).click()
    result = a.ev("""() => {
      const g=document.getElementById('gbar'), r=g.getBoundingClientRect();
      return {width:g.clientWidth, scrollWidth:g.scrollWidth,
        buttons:[...g.querySelectorAll('button')].map(b=>{
          const q=b.getBoundingClientRect();
          return {label:b.textContent, left:q.left, right:q.right,
                  fullyVisible:q.left>=r.left-1 && q.right<=r.right+1};
        })};
    }""")
    assert {"Extract","Print","Rotate","Delete"} <= {b["label"] for b in result["buttons"]}
    # Brief section 3.5 explicitly requests no clipping at 412px.
    assert all(b["fullyVisible"] for b in result["buttons"]), result


def test_gpt_g04_recovered_merge_preserves_original_source_names(web, tmp_path):
    a = web
    first = PdfWriter()
    text_page(first, "FIRST SOURCE")
    second = PdfWriter()
    text_page(second, "SECOND SOURCE")
    a.open(fixture(tmp_path, "alpha-source.pdf", first))
    a.pg.set_input_files("#fMerge", str(fixture(tmp_path, "beta-source.pdf", second)))
    a.pg.wait_for_function("__dudu.S.srcs.length===2 && __dudu.S.pages.length===2")
    a.idle()
    before = a.ev("__dudu.S.srcs.map(x=>x.name)")
    assert before == ["alpha-source.pdf", "beta-source.pdf"], before
    a.stroke()
    deadline = time.monotonic() + 15
    while not a.ev("""async () => {
      const db=await new Promise((resolve,reject)=>{const r=indexedDB.open('pdfdudu',1);
        r.onsuccess=()=>resolve(r.result);r.onerror=()=>reject(r.error);});
      try {
        return await new Promise((resolve,reject)=>{const t=db.transaction('kv','readonly');
          const r=t.objectStore('kv').get('state');
          r.onsuccess=()=>resolve(r.result?.srcs?.length===2 && r.result.pages.some(p=>p.ann.length));
          r.onerror=()=>reject(r.error);});
      } finally {db.close();}
    }"""):
        assert time.monotonic() < deadline, "draft never written"
        time.sleep(0.2)
    a.pg.reload()
    a.pg.wait_for_selector("#mAsk.show")
    assert "Recover your work?" in a.pg.text_content("#aTitle")
    a.pg.locator("#mAsk.show .choice", has_text="Recover").click()
    a.pg.wait_for_function("__dudu.S.srcs.length===2 && __isDirty() && !document.querySelector('#mAsk.show')")
    after = a.ev("__dudu.S.srcs.map(x=>x.name)")
    assert after == before, f"Source identity changed after recovery: {before} -> {after}"
