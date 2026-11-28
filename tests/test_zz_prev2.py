import time

def run_prev(web, label):
    pg = web.pg
    pg.click("[data-tab=opt]"); time.sleep(.3)
    n = pg.locator("[data-act=prev]").count()
    print(label, "scans in report:", web.ev("__dudu.IS.R.summary.scans"), "pages:", web.ev("JSON.stringify(__dudu.IS.R.pages.map(p=>[p.kind,p.scanImages]))"), "prev button:", n)
    if not n: return
    pg.locator("[data-op=bw]").check(force=True)
    pg.locator("[data-act=prev]").click(); time.sleep(4)
    print(label, "IS.prev:", web.ev("JSON.stringify(__dudu.IS.prev && {none:__dudu.IS.prev.none, skip:__dudu.IS.prev.skip, page:__dudu.IS.prev.page, urls:!!__dudu.IS.prev.urls})"),
          "info:", web.ev("document.querySelector('#mInfo.show') ? document.getElementById('iTitle').textContent+': '+document.getElementById('iBody').textContent : ''"),
          "ba:", pg.locator(".ba img").count())

def test_builtin_scan_then_preview(web, files):
    web.pg.on("console", lambda m: print("CONSOLE", m.type, m.text[:200]) if m.type in ("error","warning") else None)
    web.menu("Digitalizar"); web.pg.set_input_files("#fScan", str(files / "photo.jpg")); web.pg.wait_for_selector("#scan.show"); time.sleep(.4)
    web.pg.click("#scFull"); web.pg.click("#scDone")
    web.pg.wait_for_function("document.getElementById('name').textContent.startsWith('scan')", timeout=15000); web.idle()
    web.menu("Inspetor e otimização"); time.sleep(.5)
    if web.ev("!!document.querySelector('#mAsk.show')"):
        print("ASK:", web.ev("[...document.querySelectorAll('#mAsk.show .choice b')].map(b=>b.textContent)"))
        web.pg.locator(".choice", has_text="Current document").click()
    web.pg.wait_for_function("window.__dudu.IS.R", timeout=30000)
    run_prev(web, "BUILTIN-SCAN current")
