package com.joao.pdfdudu

import android.content.ContentProvider
import android.content.ContentValues
import android.database.Cursor
import android.database.MatrixCursor
import android.net.Uri
import android.os.ParcelFileDescriptor
import android.provider.OpenableColumns
import java.io.File
import java.io.FileNotFoundException
import java.util.concurrent.atomic.AtomicInteger

// Debug builds only. content://<app>.testdest/<mode> is one document; <mode> sets how the provider lies:
//   nullsize  – has bytes, SIZE null          throws   – has bytes, query() throws
//   negative  – has bytes, SIZE -1            nonempty – has bytes, SIZE correct
//   zerolie   – has bytes, SIZE 0 (stale)     nullempty – empty, SIZE null
//   unreadable – empty, SIZE 0, cannot be opened for reading    empty – empty, SIZE 0 (the only provable case)
// The cursor ignores the projection and puts DISPLAY_NAME first, as some real providers do.
// Every open for writing is counted, so the gate can prove nothing was opened for writing when it must not be.
class TestDestProvider : ContentProvider() {
    companion object {
        val writeOpens = AtomicInteger()
        @Volatile private var root: File? = null
        fun file(mode: String) = File(root!!, mode)
        fun reset(mode: String, content: ByteArray?) { writeOpens.set(0); root!!.mkdirs(); file(mode).writeBytes(content ?: ByteArray(0)) }
    }
    override fun onCreate(): Boolean { root = File(context!!.cacheDir, "testdest"); return true }
    private fun mode(uri: Uri) = uri.lastPathSegment ?: ""
    override fun query(uri: Uri, projection: Array<out String>?, selection: String?, args: Array<out String>?, sort: String?): Cursor {
        val m = mode(uri)
        if (m == "throws") throw IllegalStateException("size query fails")
        val size: Long? = when (m) { "nullsize", "nullempty" -> null; "negative" -> -1L; "zerolie", "unreadable", "empty" -> 0L; else -> file(m).length() }
        return MatrixCursor(arrayOf(OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE)).apply { addRow(arrayOf<Any?>(m + ".pdf", size)) }
    }
    override fun openFile(uri: Uri, mode: String): ParcelFileDescriptor {
        val m = mode(uri)
        if (mode.contains('w') || mode.contains('a') || mode.contains('t')) writeOpens.incrementAndGet()
        else if (m == "unreadable") throw FileNotFoundException("not readable")
        return ParcelFileDescriptor.open(file(m), ParcelFileDescriptor.parseMode(mode))
    }
    override fun getType(uri: Uri) = "application/pdf"
    override fun insert(uri: Uri, values: ContentValues?): Uri? = null
    override fun delete(uri: Uri, selection: String?, args: Array<out String>?) = 0
    override fun update(uri: Uri, values: ContentValues?, selection: String?, args: Array<out String>?) = 0
}
