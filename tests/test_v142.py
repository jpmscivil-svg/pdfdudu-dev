"""Review 1.4.2: S-01 (destination not provably empty → nothing written, draft kept) and
S-02 (after commit, share/print outcomes that can't be confirmed are reported as unknown, once, never retried)."""
import io, pytest
from pypdf import PdfWriter
from pypdf.generic import NameObject as N, DictionaryObject, DecodedStreamObject


def doc(tmp_path, name="s.pdf"):
    w = PdfWriter(); page = w.add_blank_page(200, 200)
    font = w._add_object(DictionaryObject({N("/Type"): N("/Font"), N("/Subtype"): N("/Type1"), N("/BaseFont"): N("/Helvetica")}))
    page[N("/Resources")] = DictionaryObject({N("/Font"): DictionaryObject({N("/F"): font})})
    st = DecodedStreamObject(); st.set_data(b"BT /F 12 Tf 20 140 Td (TEXTO) Tj ET"); page[N("/Contents")] = w._add_object(st)
    b = io.BytesIO(); w.write(b); p = tmp_path / name; p.write_bytes(b.getvalue()); return p


def dialog(a):
    a.pg.wait_for_function("document.querySelector('#mInfo.show,#mAsk.show')", timeout=30000)
    return a.ev("document.querySelector('#mInfo.show,#mAsk.show').innerText")


def draft_matches(a):
    return a.ev("""async () => { const db=await new Promise((res,rej)=>{const r=indexedDB.open('pdfdudu',1); r.onsuccess=()=>res(r.result); r.onerror=()=>rej(r.error);});
      return await new Promise((res,rej)=>{const r=db.transaction('kv','readonly').objectStore('kv').get('state');
        r.onsuccess=()=>res(!!r.result && JSON.stringify(r.result.pages)===JSON.stringify(__dudu.S.pages)); r.onerror=()=>rej(r.error);}); }""")


def test_s01_unprovable_destination_keeps_document_unsaved_and_draft(androidbin, tmp_path):
    a = androidbin; a.open(doc(tmp_path)); a.stroke()
    a.ev("window.__saveResult='unprovable'"); a.pg.click("#bSave")
    text = dialog(a)
    assert "Não gravei" in text and "vazio" in text
    assert a.ev("__isDirty()") and draft_matches(a)


@pytest.mark.parametrize("how", ["share", "print"])
@pytest.mark.parametrize("status", ["unknown", "pending"])
def test_s02_lost_confirmation_after_dispatch_is_unknown_and_not_retried(androidbin, tmp_path, how, status):
    a = androidbin; a.open(doc(tmp_path)); a.stroke()
    a.ev(f"window.__binDrop='committed'; window.__binTimeout=400; window.__binStatus='{status}'")
    a.pg.click("#bShare") if how == "share" else a.menu("Imprimir")
    text = dialog(a)
    assert "Não sei se" in text and "Não repeti" in text, text
    a.pg.wait_for_timeout(2000)
    assert a.ev(f"__calls.filter(c=>c[0]==='{how}').length") == 1


def test_s02_failure_before_commit_says_not_used(androidbin, tmp_path):
    a = androidbin; a.open(doc(tmp_path)); a.stroke()
    a.ev("window.__binCorrupt=true"); a.pg.click("#bShare")
    text = dialog(a)
    assert "Não consegui partilhar" in text and "não foi usado" in text
    assert a.ev("__calls.filter(c=>c[0]==='share').length") == 0
