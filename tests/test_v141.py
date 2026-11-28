"""1.4.1: scrollable bottom bar with the document tools, folder menu for files only, ⋯ menu with look and about."""
import pytest


def choices(a):
    a.pg.wait_for_function("document.querySelector('#mAsk.show')")
    return a.ev("[...document.querySelectorAll('#mAsk.show .choice b')].map(b=>b.textContent)")


def test_folder_menu_has_only_file_actions(web):
    web.pg.click("#bMenu")
    assert choices(web) == ["Open PDF", "Merge another PDF"]          # sample document: nothing to close


def test_more_menu_has_look_and_about(web):
    web.pg.click("#bMore")
    c = choices(web)
    assert c[0].startswith("Appearance") and c[1] == "About PDF Dudu"


def test_about_shows_version_and_opens_releases_page_on_android(android):
    a = android
    a.ev("window.AndroidBridge.version=()=> '1.4.1 (build 1022)'; window.__opened=0; window.AndroidBridge.openReleases=()=>{ window.__opened++; }; 1")
    a.pg.click("#bMore"); a.pg.locator("#mAsk.show .choice", has_text="About PDF Dudu").click()
    a.pg.wait_for_function("document.getElementById('aTitle').textContent==='PDF Dudu'")
    assert "1.4.1 (build 1022)" in a.ev("document.getElementById('aBody').textContent")
    a.pg.locator("#mAsk.show .choice", has_text="Check for a new version").click()
    assert a.ev("window.__opened") == 1


def test_bottom_bar_keeps_seven_editing_tools_on_screen_and_scrolls_to_document_tools(web):
    pg = web.pg
    nav = pg.locator("#tools").bounding_box()
    edit = pg.locator("#tools button[data-t]")
    assert edit.count() == 7
    for i in range(7):
        b = edit.nth(i).bounding_box()
        assert b["x"] >= nav["x"] - 1 and b["x"] + b["width"] <= nav["x"] + nav["width"] + 1, "editing tool off screen"
    assert web.ev("(()=>{const n=document.getElementById('tools'); return n.scrollWidth>n.clientWidth})()"), "nothing to scroll to"
    assert web.ev("document.getElementById('tools').classList.contains('fade')"), "no hint that the bar scrolls"
    insp = pg.locator('#tools button[data-a="inspect"]')
    insp.scroll_into_view_if_needed()
    b = insp.bounding_box()
    assert b["x"] + b["width"] <= nav["x"] + nav["width"] + 1
    # the edge fade follows the scroll position (scroll events are async: wait until it has caught up)
    pg.wait_for_function("(()=>{const n=document.getElementById('tools'); return n.classList.contains('fade') === (n.scrollLeft+n.clientWidth < n.scrollWidth-4)})()", timeout=5000)


def test_android_only_tools_hidden_in_browser_shown_on_android(web, android):
    assert web.ev("document.querySelector('#tools [data-a=print]').hidden")
    assert not android.ev("document.querySelector('#tools [data-a=print]').hidden")
    assert not android.ev("document.querySelector('#tools [data-a=ocr]').hidden")


def test_editing_tool_selection_still_works(web):
    web.tool("pen")
    assert web.ev("document.querySelector('#tools [data-t=pen]').classList.contains('on')")
    assert not web.ev("document.querySelector('#tools [data-a=inspect]').classList.contains('on')")
