"""1.4.3: after recognising text, say what happened and offer the next step."""
import time
from test_pdfdudu import scan_pdf, pdf_text


def recognise(a):
    a.menu("Recognise text")
    a.pg.wait_for_function("document.querySelector('#mAsk.show') && document.getElementById('aTitle').textContent.startsWith('Text recognised')")
    return [t.strip() for t in a.ev("[...document.querySelectorAll('#mAsk.show .choice b')].map(b=>b.textContent)")]


def test_offers_next_steps_after_recognition(android):
    android.open(scan_pdf(android))
    assert recognise(android) == ["Save as searchable PDF", "Export text (.md)", "Search the text", "Done"]
    assert android.pg.text_content("#aTitle") == "Text recognised on 1 page"
    assert android.ev("document.getElementById('aCancel').hidden")


def test_save_as_searchable_pdf_saves_with_the_text_layer(android):
    android.open(scan_pdf(android)); recognise(android)
    android.pg.locator(".choice", has_text="Save as searchable PDF").click()
    _, data = android.saved(1)
    assert "Renda mensal 950 euros" in pdf_text(data)


def test_export_text_choice_exports_markdown(android):
    android.open(scan_pdf(android)); recognise(android)
    android.pg.locator(".choice", has_text="Export text (.md)").click()
    name, data = android.saved(1)
    assert name.endswith(".md") and "Renda mensal" in data.decode()


def test_search_choice_opens_search(android):
    android.open(scan_pdf(android)); recognise(android)
    android.pg.locator(".choice", has_text="Search the text").click()
    android.pg.wait_for_selector("#sbar.show")


def test_no_dialog_when_recognition_stops(android):
    android.open(scan_pdf(android)); android.ev("window.__ocrMode='never'")
    android.menu("Recognise text"); title, _ = android.info()
    assert title == "Recognition stopped"
    time.sleep(0.5); assert not android.ev("!!document.querySelector('#mAsk.show')")
