package com.joao.pdfdudu.lab

import android.graphics.Bitmap
import android.graphics.Color
import android.graphics.Matrix
import android.graphics.pdf.PdfRenderer
import android.os.ParcelFileDescriptor
import androidx.test.ext.junit.runners.AndroidJUnit4
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Test
import org.junit.runner.RunWith
import java.io.File
import kotlin.math.abs
import kotlin.math.log10

// P1: does Android's own PDF editing (API 36.1 / S extension 18, PDFium underneath) change real PDFs
// correctly? Each operation runs on a fresh copy, is written out, reopened and compared with the original.
// The written files are also checked outside the phone (pypdf) by the CI job.
@RunWith(AndroidJUnit4::class)
class B_NativeEdit {
    private val outDir = File(Lab.out, "p1").apply { mkdirs() }

    private fun open(f: File) = PdfRenderer(ParcelFileDescriptor.open(f, ParcelFileDescriptor.MODE_READ_ONLY))

    private fun render(r: PdfRenderer, i: Int, w: Int = 600): Bitmap = r.openPage(i).use { p ->
        val h = (w.toDouble() * p.height / p.width).toInt().coerceAtLeast(1)
        Bitmap.createBitmap(w, h, Bitmap.Config.ARGB_8888).also { b ->
            b.eraseColor(Color.WHITE); p.render(b, null, null, PdfRenderer.Page.RENDER_MODE_FOR_DISPLAY)
        }
    }

    // fraction of pixels that differ visibly, and PSNR
    private fun diff(a: Bitmap, b: Bitmap): JSONObject {
        if (a.width != b.width || a.height != b.height) return JSONObject().put("sizeMismatch", true)
        val n = a.width * a.height; val pa = IntArray(n); val pb = IntArray(n)
        a.getPixels(pa, 0, a.width, 0, 0, a.width, a.height); b.getPixels(pb, 0, b.width, 0, 0, b.width, b.height)
        var changed = 0; var se = 0.0
        for (k in 0 until n) {
            val x = pa[k]; val y = pb[k]; var m = 0
            for (s in intArrayOf(16, 8, 0)) { val d = ((x shr s) and 255) - ((y shr s) and 255); se += d * d; m = maxOf(m, abs(d)) }
            if (m > 24) changed++
        }
        val mse = se / (3.0 * n)
        return JSONObject().put("changedFrac", changed.toDouble() / n).put("psnr", if (mse < 1e-9) 99.0 else 10 * log10(255.0 * 255 / mse))
    }

    private fun text(r: PdfRenderer, i: Int): String = r.openPage(i).use { p ->
        runCatching { Refl.call(p, "getTextContents") as List<*> }.getOrNull()
            ?.joinToString(" ") { t -> runCatching { Refl.call(t!!, "getText") as String }.getOrDefault("") } ?: ""
    }

    private fun objects(r: PdfRenderer, i: Int): List<Pair<Int, Any>> = r.openPage(i).use { p -> Refl.pairs(Refl.call(p, "getPageObjects")) }

    private fun kind(o: Any) = o.javaClass.simpleName

    private fun countOf(b: ByteArray, s: String): Int { val t = String(b, Charsets.ISO_8859_1); var n = 0; var k = t.indexOf(s); while (k >= 0) { n++; k = t.indexOf(s, k + 1) }; return n }

    private fun helvetica(): Any {
        val fc = "android.graphics.pdf.component.PdfPageTextObjectFont"
        val fam = Class.forName(fc).fields.firstOrNull { it.name.contains("HELVETICA") }?.getInt(null) ?: 0
        return Refl.newInstance(fc, fam, false, false)
    }

    private fun place(o: Any, x: Float, y: Float) {
        val m = Matrix().apply { setTranslate(x, y) }
        when {
            Refl.has(o, "setMatrix") -> Refl.call(o, "setMatrix", m)
            Refl.has(o, "transform") -> Refl.call(o, "transform", 1f, 0f, 0f, 1f, x, y)
        }
    }

    // One operation on page 1 of a fresh copy; returns a description of what happened
    private fun op(src: File, name: String, what: String, edit: (PdfRenderer.Page, List<Pair<Int, Any>>) -> String?): JSONObject {
        val j = JSONObject().put("op", what)
        val out = File(outDir, "${src.nameWithoutExtension}--$what.pdf")
        try {
            val r = open(src)
            val (note, ms) = Lab.timed {
                r.openPage(0).use { p -> edit(p, Refl.pairs(Refl.call(p, "getPageObjects"))) }
            }
            if (note == "skip") { r.close(); return j.put("skipped", "nothing of that kind on page 1") }
            j.put("note", note).put("editMs", ms)
            val (_, wms) = Lab.timed {
                ParcelFileDescriptor.open(out, ParcelFileDescriptor.MODE_CREATE or ParcelFileDescriptor.MODE_TRUNCATE or ParcelFileDescriptor.MODE_READ_WRITE).use { pfd ->
                    Refl.call(r, "write", pfd, false)
                }
            }
            r.close()
            val bytes = out.readBytes(); val orig = src.readBytes()
            j.put("writeMs", wms).put("inBytes", orig.size).put("outBytes", bytes.size)
                .put("startxrefIn", countOf(orig, "startxref")).put("startxrefOut", countOf(bytes, "startxref"))
                .put("incremental", bytes.size >= orig.size && bytes.copyOfRange(0, orig.size).contentEquals(orig))
            // reopen and compare with the original
            val a = open(src); val b = open(out)
            j.put("pagesIn", a.pageCount).put("pagesOut", b.pageCount)
            val pages = JSONArray()
            for (i in 0 until minOf(3, a.pageCount, b.pageCount)) {
                val d = diff(render(a, i), render(b, i))
                pages.put(d.put("page", i + 1).put("textIn", text(a, i).take(200)).put("textOut", text(b, i).take(200)))
            }
            j.put("pages", pages)
            j.put("objectsAfter", runCatching { objects(b, 0).size }.getOrDefault(-1))
            a.close(); b.close()
            j.put("ok", true)
        } catch (e: Throwable) {
            j.put("ok", false).put("error", e.javaClass.simpleName + ": " + (e.message ?: ""))
        }
        return j
    }

    @Test fun nativeEditing() {
        val res = JSONObject()
        val ext = android.os.ext.SdkExtensions.getExtensionVersion(android.os.Build.VERSION_CODES.S)
        res.put("extS", ext)
        if (ext < 18) { Lab.save("B_native_edit", res.put("skipped", "S extension $ext < 18: page-object editing not available")); return }
        val docs = JSONArray()
        for (f in Lab.corpus()) {
            val d = JSONObject().put("file", f.name)
            try {
                open(f).use { r ->
                    d.put("pages", r.pageCount)
                    val objs = objects(r, 0)
                    d.put("page1Objects", JSONObject().apply { objs.groupBy { kind(it.second) }.forEach { (k, v) -> put(k, v.size) } })
                }
            } catch (e: Throwable) { d.put("openError", e.toString()); docs.put(d); continue }
            val ops = JSONArray()
            ops.put(op(f, f.name, "write-unchanged") { _, _ -> "no edit" })
            ops.put(op(f, f.name, "edit-text") { p, objs ->
                val (id, o) = objs.firstOrNull { kind(it.second).contains("Text") } ?: return@op "skip"
                val before = runCatching { Refl.call(o, "getText") as String }.getOrDefault("?")
                Refl.call(o, "setText", "EDITADO")
                val ok = Refl.call(p, "updatePageObject", id, o)
                "text '$before' → 'EDITADO', update returned $ok"
            })
            ops.put(op(f, f.name, "remove-text") { p, objs ->
                val (id, _) = objs.firstOrNull { kind(it.second).contains("Text") } ?: return@op "skip"
                Refl.call(p, "removePageObject", id); "removed text object $id"
            })
            ops.put(op(f, f.name, "remove-image") { p, objs ->
                val (id, _) = objs.firstOrNull { kind(it.second).contains("Image") } ?: return@op "skip"
                Refl.call(p, "removePageObject", id); "removed image object $id"
            })
            ops.put(op(f, f.name, "add-text") { p, _ ->
                val t = Refl.newInstance("android.graphics.pdf.component.PdfPageTextObject", "Dudu Lab ação", helvetica(), 14f)
                place(t, 72f, 72f)
                "added, id ${Refl.call(p, "addPageObject", t)}"
            })
            d.put("ops", ops); docs.put(d)
            Lab.save("B_native_edit", res.put("docs", docs))    // partial results survive a crash later on
        }
        Lab.save("B_native_edit", res.put("docs", docs))
    }
}
