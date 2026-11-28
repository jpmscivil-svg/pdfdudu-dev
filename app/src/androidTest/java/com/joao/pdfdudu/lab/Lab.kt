package com.joao.pdfdudu.lab

import android.content.Context
import androidx.test.platform.app.InstrumentationRegistry
import org.json.JSONObject
import java.io.File

// Shared helpers for the Lab experiments. Results go to files/lab/<name>.json in the app's private
// storage; the CI job copies them out with `adb exec-out run-as`.
object Lab {
    val ctx: Context get() = InstrumentationRegistry.getInstrumentation().targetContext
    val testCtx: Context get() = InstrumentationRegistry.getInstrumentation().context
    val out: File get() = File(ctx.filesDir, "lab").apply { mkdirs() }

    fun save(name: String, j: JSONObject) {
        File(out, "$name.json").writeText(j.toString(2))
        android.util.Log.i("DuduLab", "$name: written")
    }

    // Corpus PDFs are packed in the test APK's assets/corpus (generated in CI, not committed)
    fun corpus(): List<File> {
        val dir = File(ctx.cacheDir, "corpus").apply { mkdirs() }
        return (testCtx.assets.list("corpus") ?: emptyArray()).sorted().filter { it.endsWith(".pdf") }.map { n ->
            File(dir, n).also { f -> if (!f.exists()) testCtx.assets.open("corpus/$n").use { i -> f.outputStream().use { i.copyTo(it) } } }
        }
    }

    inline fun <T> timed(block: () -> T): Pair<T, Double> {
        val t = System.nanoTime(); val r = block(); return r to (System.nanoTime() - t) / 1e6
    }
}
