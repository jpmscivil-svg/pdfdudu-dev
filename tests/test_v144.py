"""1.4.4: the cleaning preview can't fail silently."""
from test_tools import scan_pdf, open_inspector, mk


def test_preview_button_disabled_until_an_option_is_ticked(web):
    open_inspector(web, scan_pdf(web, "p.pdf", ppi=300)); web.pg.click("[data-tab=opt]")
    b = web.pg.locator("[data-act=prev]")
    assert b.is_disabled()
    assert "Tick one or more options" in web.pg.text_content("#inBody")
    web.pg.locator("[data-op=bw]").check(); assert b.is_enabled()
    web.pg.locator("[data-op=bw]").uncheck(); assert b.is_disabled()


def test_preview_shows_before_and_after_when_ticked(web):
    open_inspector(web, scan_pdf(web, "p.pdf", ppi=300)); web.pg.click("[data-tab=opt]")
    web.pg.locator("[data-op=bw]").check(); web.pg.click("[data-act=prev]")
    web.pg.wait_for_function("document.querySelectorAll('.ba img').length===2", timeout=30000)
    assert web.pg.locator(".ba img").first.is_visible()


def test_no_preview_button_without_scanned_pages(web):
    path = mk(web, "digital.pdf", "const p=d.addPage([300,300]); p.drawText('Just text',{x:20,y:200,size:14});")
    open_inspector(web, path); web.pg.click("[data-tab=opt]")
    assert web.pg.locator("[data-act=prev]").count() == 0
