package com.joao.pdfdudu.regression

import android.graphics.pdf.PdfRenderer
import android.os.ParcelFileDescriptor
import androidx.test.ext.junit.runners.AndroidJUnit4
import com.joao.pdfdudu.MainActivity
import com.joao.pdfdudu.TestDestProvider
import org.json.JSONArray
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import java.io.File

// Release gate (Q-17): the real Kotlin bridge, the real WebView and the real save path. Any failure blocks the APK.
@RunWith(AndroidJUnit4::class)
class BridgeRegressionTest {
    private lateinit var target: File

    @Before fun clean() {
        target = File(androidx.test.platform.app.InstrumentationRegistry.getInstrumentation().targetContext.cacheDir, "gate-out.pdf")
        target.delete(); MainActivity.testSaveTarget = null; MainActivity.testSaveUri = null; MainActivity.testHoldSave = false; MainActivity.testSlowWriteMs = 0
    }

    // Raw protocol messages from the page, with replies for ids starting "t-" captured instead of handled by the app
    private val RAW = """
      window.__raw=[]; if (!window.__rawWrapped){ window.__rawWrapped=true; const orig=AndroidBin.onmessage;
        AndroidBin.onmessage=e=>{ try { const m=JSON.parse(e.data); if (String(m.id).startsWith('t-')){ __raw.push(m); return; } } catch {} orig && orig(e); };
        const sd=window.__saveDone; window.__saveDone=(id,r)=>{ if (String(id).startsWith('t-')) __raw.push({id, r:'done:'+r}); else sd(id,r); }; }
      window.__rawSend = async (steps) => { const bytes=new Uint8Array(1000).map((_,i)=>i*7&255), sha=[...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))].map(b=>b.toString(16).padStart(2,'0')).join('');
        const id='t-'+Math.random().toString(16).slice(2,14); const P=o=>AndroidBin.postMessage(JSON.stringify({...o, id}));
        for (const s of steps){
          if (s==='begin') P({t:'begin', v:2, kind:'save', size:1000, chunks:1, meta:{filename:'gate.pdf'}});
          else if (s==='chunk'){ P({t:'chunk', seq:0, size:1000}); AndroidBin.postMessage(bytes.slice().buffer);
            for (let k=0; k<40 && !__raw.some(m=>m.id===id && m.r!=='ready'); k++) await new Promise(r=>setTimeout(r, 100)); }   // like the app: wait for the ack
          else if (s==='chunk1'){ P({t:'chunk', seq:1, size:1000}); AndroidBin.postMessage(bytes.slice().buffer); }
          else if (s==='bigchunk') P({t:'chunk', seq:0, size:5*1024*1024});
          else if (s==='end') P({t:'end', sha256:sha});
          else if (s==='endbad') P({t:'end', sha256:'00'.repeat(32)});
          else if (s==='abort') P({t:'abort'});
          else if (s==='commit') P({t:'commit'});
          else if (s==='status') P({t:'status'});
          else if (s==='wait') await new Promise(r=>setTimeout(r, 1500));
          await new Promise(r=>setTimeout(r, 300)); }
        window.__rawSha=sha; return id; };
    """.trimIndent()

    private fun raw(h: AppHarness, vararg steps: String): List<String> {
        h.eval(RAW)
        h.eval("window.__rawDone=false; __rawSend(${JSONArray(steps.toList())}).then(()=>window.__rawDone=true)")
        assertTrue(h.waitFor("window.__rawDone===true", 30)); Thread.sleep(800)
        val a = JSONArray(h.str("JSON.stringify(__raw.map(m=>m.r))")); return (0 until a.length()).map { a.getString(it) }
    }

    @Test fun rawHappyPathCommitsAndWritesExactBytes() = AppHarness().use { h ->
        MainActivity.testSaveTarget = target
        val before = MainActivity.testWrites.get()
        // commit twice and ask for the status: one write only, the repeat answered as committed (R-04)
        val r = raw(h, "begin", "chunk", "end", "commit", "commit", "status", "wait")
        assertEquals(listOf("ready", "ack", "received", "committed"), r.take(4))
        assertEquals(listOf("committed", "committed", "done:saved"), r.drop(4).sorted())   // the save may finish before the repeats are answered
        assertTrue(target.isFile); assertEquals(h.str("window.__rawSha"), AppHarness.sha256(target))
        assertEquals(1, MainActivity.testWrites.get() - before)
    }

    @Test fun unknownTransferStatusIsUnknown() = AppHarness().use { h ->
        assertEquals(listOf("unknown"), raw(h, "status"))
    }

    @Test fun existingDestinationIsNeverOverwrittenOrDeleted() = AppHarness().use { h ->
        target.writeText("ORIGINAL QUE NAO PODE ESTRAGAR"); MainActivity.testSaveTarget = target
        val r = raw(h, "begin", "chunk", "end", "commit", "wait")
        assertEquals(listOf("ready", "ack", "received", "committed", "done:exists"), r)
        assertEquals("ORIGINAL QUE NAO PODE ESTRAGAR", target.readText())
    }

    // S-01 (review 1.4.2): a real content:// provider. Unless the destination is provably empty, nothing is opened
    // for writing and its bytes stay exactly as they were.
    private val SENTINEL = "ORIGINAL NUM PROVIDER QUE NAO PODE SER ESTRAGADO".toByteArray()
    private fun viaProvider(h: AppHarness, mode: String, content: ByteArray?): String {
        TestDestProvider.reset(mode, content)
        MainActivity.testSaveUri = android.net.Uri.parse("content://${androidx.test.platform.app.InstrumentationRegistry.getInstrumentation().targetContext.packageName}.testdest/$mode")
        raw(h, "begin", "chunk", "end", "commit")
        assertTrue("$mode: no save result within 20 s", h.waitFor("__raw.some(m=>String(m.r).startsWith('done:'))", 20))
        val a = JSONArray(h.str("JSON.stringify(__raw.map(m=>m.r))")); val r = (0 until a.length()).map { a.getString(it) }
        assertEquals(listOf("ready", "ack", "received", "committed"), r.take(4)); return r.first { it.startsWith("done:") }
    }
    private fun refusedUntouched(h: AppHarness, mode: String, vararg allowed: String) {
        val r = viaProvider(h, mode, SENTINEL)
        assertTrue("$mode: $r", r in allowed.map { "done:$it" })
        assertEquals("$mode: opened for writing", 0, TestDestProvider.writeOpens.get())
        assertTrue("$mode: bytes changed", SENTINEL.contentEquals(TestDestProvider.file(mode).readBytes()))
    }
    @Test fun providerSizeNullWithContentIsNotWritten() = AppHarness().use { refusedUntouched(it, "nullsize", "exists", "unprovable") }
    @Test fun providerSizeQueryThrowingIsNotWritten() = AppHarness().use { refusedUntouched(it, "throws", "exists", "unprovable") }
    @Test fun providerNegativeSizeIsNotWritten() = AppHarness().use { refusedUntouched(it, "negative", "exists", "unprovable") }
    @Test fun providerNonEmptyIsNotWritten() = AppHarness().use { refusedUntouched(it, "nonempty", "exists") }
    @Test fun providerReportingZeroButHoldingBytesIsNotWritten() = AppHarness().use { refusedUntouched(it, "zerolie", "exists") }
    @Test fun providerThatCannotProveEmptinessIsNotWritten() = AppHarness().use { h ->
        for (mode in listOf("nullempty", "unreadable")) {
            assertEquals(mode, "done:unprovable", viaProvider(h, mode, null))
            assertEquals("$mode: opened for writing", 0, TestDestProvider.writeOpens.get()) }
    }
    @Test fun providerProvablyEmptyIsWrittenOnceAndReadBack() = AppHarness().use { h ->
        assertEquals("done:saved", viaProvider(h, "empty", null))
        assertEquals(1, TestDestProvider.writeOpens.get())
        assertEquals(h.str("window.__rawSha"), AppHarness.sha256(TestDestProvider.file("empty")))
    }

    @Test fun appRecreatedWhileWritingFinishesTheWriteOnce() = AppHarness().use { h ->
        MainActivity.testSaveTarget = target; MainActivity.testSlowWriteMs = 3000
        h.open("c09-standard-fonts.pdf")
        val before = MainActivity.testWrites.get()
        h.eval("__dudu.S.pages[0].ann.push({t:'pen', c:'#000000', w:2, pts:[[60,60],[200,90]]}); __dudu.S.rev++; document.getElementById('bSave').click(); 1")
        assertTrue(h.waitFor("__dudu.REVS.length>0", 60)); val sha = h.str("__dudu.REVS.at(-1).sha256")
        Thread.sleep(800); h.scenario.recreate()                                          // the write is still sleeping
        Thread.sleep(5000)
        assertEquals(1, MainActivity.testWrites.get() - before)
        assertEquals(sha, AppHarness.sha256(target))
        var pending = true; h.scenario.onActivity { pending = it.testHasPendingSave() }
        assertFalse("a finished write must not come back as pending", pending)
    }

    @Test fun wrongDigestIsRefusedAndNothingIsWritten() = AppHarness().use { h ->
        MainActivity.testSaveTarget = target
        val r = raw(h, "begin", "chunk", "endbad", "commit")
        assertEquals(listOf("ready", "ack", "corrupt", "protocol"), r); Thread.sleep(1000); assertFalse(target.exists())
    }

    @Test fun abortAfterVerificationIsNeverUsed() = AppHarness().use { h ->
        MainActivity.testSaveTarget = target
        val r = raw(h, "begin", "chunk", "end", "abort", "commit")
        assertEquals(listOf("ready", "ack", "received", "protocol"), r); Thread.sleep(1000); assertFalse(target.exists())
    }

    @Test fun outOfOrderOversizeAndEarlyCommitAreProtocolErrors() = AppHarness().use { h ->
        MainActivity.testSaveTarget = target
        assertEquals(listOf("ready", "protocol"), raw(h, "begin", "chunk1"))
        assertEquals(listOf("ready", "protocol"), raw(h, "begin", "bigchunk"))
        assertEquals(listOf("ready", "ack", "protocol"), raw(h, "begin", "chunk", "commit"))
        Thread.sleep(800); assertFalse(target.exists())
    }

    @Test fun saveFromTheEditorIsVerifiedAndArrivesIntact() = AppHarness().use { h ->
        MainActivity.testSaveTarget = target
        h.open("c01-report.pdf")
        h.eval("__dudu.S.pages[0].ann.push({t:'pen', c:'#c2185b', w:2, pts:[[60,60],[200,90]]}); __dudu.S.rev++; document.getElementById('bSave').click(); 1")
        assertTrue("save did not finish", h.waitFor("!__isDirty() && __dudu.REVS.length>0", 90))
        assertEquals(h.str("__dudu.REVS.at(-1).sha256"), AppHarness.sha256(target))
        assertEquals("ok", h.str("__dudu.REVS.at(-1).verified"))
        PdfRenderer(ParcelFileDescriptor.open(target, ParcelFileDescriptor.MODE_READ_ONLY)).use { assertEquals(5, it.pageCount) }
    }

    @Test fun redactedSaveOnTheDeviceHasNoTextAnywhere() = AppHarness().use { h ->
        MainActivity.testSaveTarget = target
        h.open("c01-report.pdf")
        h.eval("__dudu.S.pages[0].ann.push({t:'wo', x:40, y:600, w:400, h:120}); __dudu.S.rev++; document.getElementById('bSave').click(); 1")
        assertTrue(h.waitFor("document.getElementById('mAsk').classList.contains('show')", 20))
        h.eval("[...document.querySelectorAll('#mAsk .choice')].find(b=>b.textContent.includes('Apagar de verdade')).click(); 1")
        assertTrue("save did not finish", h.waitFor("!__isDirty() && __dudu.REVS.length>0", 180))
        assertEquals("ok", h.str("__dudu.REVS.at(-1).verified"))
        PdfRenderer(ParcelFileDescriptor.open(target, ParcelFileDescriptor.MODE_READ_ONLY)).use { r ->
            assertEquals(5, r.pageCount)
            for (i in 0 until r.pageCount) r.openPage(i).use { p -> assertTrue("page ${i + 1} still has text", p.textContents.all { it.text.isBlank() }) }
        }
    }

    @Test fun saveWithThePickerOpenSurvivesTheAppBeingRecreated() = AppHarness().use { h ->
        MainActivity.testHoldSave = true
        h.open("c09-standard-fonts.pdf")
        h.eval("__dudu.S.pages[0].ann.push({t:'pen', c:'#000000', w:2, pts:[[60,60],[200,90]]}); __dudu.S.rev++; document.getElementById('bSave').click(); 1")
        var pending = false
        val end = System.currentTimeMillis() + 60_000
        while (!pending && System.currentTimeMillis() < end) { h.scenario.onActivity { pending = it.testHasPendingSave() }; Thread.sleep(250) }
        assertTrue("save never reached the picker stage", pending)
        val sha = h.str("__dudu.REVS.at(-1).sha256")
        h.scenario.recreate()
        var restored = false; h.scenario.onActivity { restored = it.testHasPendingSave() }
        assertTrue("the pending save was lost when the app was recreated", restored)
        MainActivity.testHoldSave = false
        var done = false; h.scenario.onActivity { done = it.testCompleteSave(target) }
        assertTrue(done); Thread.sleep(2000)
        assertEquals(sha, AppHarness.sha256(target))
    }
}
