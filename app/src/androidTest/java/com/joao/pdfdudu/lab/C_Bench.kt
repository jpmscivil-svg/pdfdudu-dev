package com.joao.pdfdudu.lab

import android.app.ActivityManager
import android.content.Context
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.Color
import android.graphics.pdf.PdfRenderer
import android.os.ParcelFileDescriptor
import android.util.Base64
import android.webkit.WebView
import androidx.test.core.app.ActivityScenario
import androidx.test.ext.junit.runners.AndroidJUnit4
import com.joao.pdfdudu.MainActivity
import org.json.JSONArray
import org.json.JSONObject
import org.json.JSONTokener
import org.junit.Test
import org.junit.runner.RunWith
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import kotlin.math.log10

// P0 (baseline), P2 (renderer) and P4 (transfer) in one pass: the real app runs its own benchmark on the
// corpus inside its WebView; then Android's PdfRenderer renders the same pages so both engines can be compared.
@RunWith(AndroidJUnit4::class)
class C_Bench {
    private fun eval(s: ActivityScenario<MainActivity>, js: String): String {
        var out = "null"; val l = CountDownLatch(1)
        s.onActivity { a ->
            val f = MainActivity::class.java.getDeclaredField("web").apply { isAccessible = true }
            (f.get(a) as WebView).evaluateJavascript(js) { v -> out = v ?: "null"; l.countDown() }
        }
        l.await(60, TimeUnit.SECONDS); return out
    }
    private fun jsString(v: String): String = runCatching { JSONTokener(v).nextValue() as? String }.getOrNull() ?: ""

    private fun waitFor(s: ActivityScenario<MainActivity>, js: String, secs: Long): Boolean {
        val end = System.currentTimeMillis() + secs * 1000
        while (System.currentTimeMillis() < end) { if (eval(s, js) == "true") return true; Thread.sleep(500) }
        return false
    }

    private fun pssMb(): Double {
        val am = Lab.ctx.getSystemService(Context.ACTIVITY_SERVICE) as ActivityManager
        return am.getProcessMemoryInfo(intArrayOf(android.os.Process.myPid()))[0].totalPss / 1024.0
    }

    private fun psnr(a: Bitmap, b: Bitmap): Double {
        val w = minOf(a.width, b.width); val h = minOf(a.height, b.height)
        val pa = IntArray(w * h); val pb = IntArray(w * h)
        a.getPixels(pa, 0, w, 0, 0, w, h); b.getPixels(pb, 0, w, 0, 0, w, h)
        var se = 0.0
        for (k in pa.indices) for (s in intArrayOf(16, 8, 0)) { val d = ((pa[k] shr s) and 255) - ((pb[k] shr s) and 255); se += d * d }
        val mse = se / (3.0 * pa.size); return if (mse < 1e-9) 99.0 else 10 * log10(255.0 * 255 / mse)
    }

    @Test fun benchmark() {
        val files = Lab.corpus()
        val res = JSONObject().put("pssStartMb", pssMb())
        ActivityScenario.launch(MainActivity::class.java).use { s ->
            if (!waitFor(s, "!!(window.__dudu && !window.__dudu.op && document.querySelectorAll('.pg').length)", 90)) {
                Lab.save("C_bench", res.put("error", "the editor did not start")); return
            }
            res.put("caps", jsString(eval(s, "JSON.stringify(window.__dudu.CAPS)")))
            val list = JSONArray(files.map { JSONObject().put("name", it.name).put("url", "https://appassets.androidplatform.net/lab/${it.name}") })
            eval(s, "window.__benchOut=null; __dudu.bench($list, {png:true, pngWidth:600, reps:5}).then(r=>{window.__benchOut=JSON.stringify(r)}).catch(e=>{window.__benchOut=JSON.stringify([{error:String(e)}])}); 1")
            if (!waitFor(s, "!!window.__benchOut", 1500)) { Lab.save("C_bench", res.put("error", "benchmark timed out")); return }
            val n = eval(s, "window.__benchOut.length").toInt()
            val sb = StringBuilder(); var k = 0
            while (k < n) { sb.append(jsString(eval(s, "window.__benchOut.slice($k, ${k + 400000})"))); k += 400000 }
            val bench = JSONArray(sb.toString())
            res.put("pssEndMb", pssMb())
            // P2: Android's renderer on the same pages, at the same width as the app's benchmark (1080 px) and 600 px for the comparison
            for (i in 0 until bench.length()) {
                val b = bench.getJSONObject(i); val f = files.firstOrNull { it.name == b.optString("name") } ?: continue
                try {
                    val (r, openMs) = Lab.timed { PdfRenderer(ParcelFileDescriptor.open(f, ParcelFileDescriptor.MODE_READ_ONLY)) }
                    val times = JSONArray()
                    r.use {
                        for (p in 0 until minOf(5, r.pageCount)) r.openPage(p).use { pg ->
                            val h = (1080.0 * pg.height / pg.width).toInt()
                            val bmp = Bitmap.createBitmap(1080, h, Bitmap.Config.ARGB_8888); bmp.eraseColor(Color.WHITE)
                            val (_, ms) = Lab.timed { pg.render(bmp, null, null, PdfRenderer.Page.RENDER_MODE_FOR_DISPLAY) }
                            times.put(ms); bmp.recycle()
                        }
                        val png = b.optString("png1")
                        if (png.startsWith("data:image/png;base64,")) {
                            val raw = Base64.decode(png.substringAfter(","), Base64.DEFAULT)
                            val web = BitmapFactory.decodeByteArray(raw, 0, raw.size)
                            r.openPage(0).use { pg ->
                                val nat = Bitmap.createBitmap(web.width, web.height, Bitmap.Config.ARGB_8888); nat.eraseColor(Color.WHITE)
                                pg.render(nat, null, null, PdfRenderer.Page.RENDER_MODE_FOR_DISPLAY)
                                b.put("nativeVsPdfjsPsnr", psnr(web, nat))
                                // pictures of both, for a visual check of the difference
                                val dir = java.io.File(Lab.out, "p2").apply { mkdirs() }
                                java.io.File(dir, "${f.nameWithoutExtension}-pdfjs.png").outputStream().use { web.compress(Bitmap.CompressFormat.PNG, 100, it) }
                                java.io.File(dir, "${f.nameWithoutExtension}-android.png").outputStream().use { nat.compress(Bitmap.CompressFormat.PNG, 100, it) }
                            }
                        }
                    }
                    b.put("nativeOpenMs", openMs).put("nativeRenderMs", times)
                } catch (e: Throwable) { b.put("nativeError", e.toString()) }
                b.remove("png1")
            }
            res.put("docs", bench)
            // P4 at 5 and 50 MB: binary channel vs base64, end to end into Android, with app memory before and after
            res.put("pssBeforeTransferMb", pssMb())
            eval(s, "window.__tt=null; __dudu.transferTest([5,50]).then(r=>window.__tt=JSON.stringify(r)).catch(e=>window.__tt=JSON.stringify({error:String(e)})); 1")
            if (waitFor(s, "!!window.__tt", 600)) res.put("transfer", JSONArray(jsString(eval(s, "window.__tt")).let { if (it.startsWith("[")) it else "[$it]" }))
            res.put("pssAfterTransferMb", pssMb())
        }
        Lab.save("C_bench", res)
    }
}
