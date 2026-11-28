package com.joao.pdfdudu.regression

import android.webkit.WebView
import androidx.test.core.app.ActivityScenario
import androidx.test.platform.app.InstrumentationRegistry
import com.joao.pdfdudu.MainActivity
import org.json.JSONTokener
import java.io.File
import java.security.MessageDigest
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit

// Drives the real app (real WebView, real Kotlin bridge) from instrumentation tests.
class AppHarness : AutoCloseable {
    val ctx = InstrumentationRegistry.getInstrumentation().targetContext
    private val testCtx = InstrumentationRegistry.getInstrumentation().context
    val scenario: ActivityScenario<MainActivity> = ActivityScenario.launch(MainActivity::class.java)

    init {
        check(waitFor("!!(window.__dudu && !window.__dudu.op && document.querySelectorAll('.pg').length && window.AndroidBin)", 90)) { "editor did not start (or no binary channel)" }
        // and Android has heard the page's ready() (until then results are shown as a toast, not sent to the page)
        var ready = false; val until = System.currentTimeMillis() + 30_000
        // An earlier test may have left an unsaved draft: the app then asks "Recuperar trabalho?" and only reports ready
        // once answered. Each test starts clean, so the harness discards it.
        while (!ready && System.currentTimeMillis() < until) {
            scenario.onActivity { ready = it.testJsReady() }
            if (!ready) { eval("(()=>{ const m=document.querySelector('#mAsk.show'); if (m && /Recover your work/.test(m.innerText)) [...m.querySelectorAll('button')].find(b=>/^Discard/.test(b.innerText.trim()))?.click(); return 1; })()"); Thread.sleep(150) }
        }
        check(ready) { "Android never received the page's ready()" }
    }

    fun eval(js: String, secs: Long = 60): String {
        var out = "null"; val l = CountDownLatch(1)
        scenario.onActivity { a ->
            val f = MainActivity::class.java.getDeclaredField("web").apply { isAccessible = true }
            (f.get(a) as WebView).evaluateJavascript(js) { v -> out = v ?: "null"; l.countDown() }
        }
        check(l.await(secs, TimeUnit.SECONDS)) { "evaluateJavascript timed out" }
        return out
    }
    fun str(js: String): String = (JSONTokener(eval(js)).nextValue() as? String) ?: ""
    fun waitFor(js: String, secs: Long): Boolean {
        val end = System.currentTimeMillis() + secs * 1000
        while (System.currentTimeMillis() < end) { if (runCatching { eval(js) }.getOrNull() == "true") return true; Thread.sleep(250) }
        return false
    }
    // a corpus file, copied where the debug build serves it (/lab/<name>)
    fun corpus(name: String): File {
        val dir = File(ctx.cacheDir, "corpus").apply { mkdirs() }
        return File(dir, name).also { f -> if (!f.exists()) testCtx.assets.open("corpus/$name").use { i -> f.outputStream().use { i.copyTo(it) } } }
    }
    fun open(name: String) {
        corpus(name)
        eval("window.__openDone=false; __dudu.openUrl('https://appassets.androidplatform.net/lab/$name', '$name').then(()=>window.__openDone=true)")
        check(waitFor("window.__openDone===true && document.getElementById('name').textContent==='$name' && !__dudu.op", 60)) { "could not open $name" }
    }
    override fun close() { MainActivity.testSaveTarget = null; MainActivity.testHoldSave = false; MainActivity.testSlowWriteMs = 0; scenario.close() }

    companion object {
        fun sha256(f: File): String = f.inputStream().use { i -> val md = MessageDigest.getInstance("SHA-256"); val b = ByteArray(65536)
            while (true) { val n = i.read(b); if (n < 0) break; md.update(b, 0, n) }; md.digest().joinToString("") { "%02x".format(it) } }
    }
}
