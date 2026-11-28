package com.joao.pdfdudu

import android.app.Activity
import android.app.AlertDialog
import android.content.ClipData
import android.content.Intent
import android.content.res.Configuration
import android.graphics.BitmapFactory
import android.graphics.Color
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.CancellationSignal
import android.os.Handler
import android.os.Looper
import android.os.ParcelFileDescriptor
import android.os.ext.SdkExtensions
import android.print.PageRange
import android.print.PrintAttributes
import android.print.PrintDocumentAdapter
import android.print.PrintDocumentInfo
import android.print.PrintManager
import android.provider.MediaStore
import android.provider.OpenableColumns
import android.util.Base64
import android.view.View
import android.view.ViewGroup
import android.view.WindowInsets
import android.view.WindowInsetsController
import android.widget.FrameLayout
import android.webkit.JavascriptInterface
import android.webkit.RenderProcessGoneDetail
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebView
import android.webkit.WebViewClient
import android.util.Log
import android.widget.Toast
import androidx.core.content.FileProvider
import androidx.webkit.JavaScriptReplyProxy
import androidx.webkit.WebMessageCompat
import androidx.webkit.WebSettingsCompat
import androidx.webkit.WebViewAssetLoader
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import com.google.android.gms.common.ConnectionResult
import com.google.android.gms.common.GoogleApiAvailability
import com.google.android.gms.common.moduleinstall.ModuleInstall
import com.google.android.gms.common.moduleinstall.ModuleInstallRequest
import com.google.mlkit.common.MlKitException
import com.google.mlkit.vision.common.InputImage
import com.google.mlkit.vision.documentscanner.GmsDocumentScannerOptions
import com.google.mlkit.vision.documentscanner.GmsDocumentScanning
import com.google.mlkit.vision.documentscanner.GmsDocumentScanningResult
import com.google.mlkit.vision.text.TextRecognition
import com.google.mlkit.vision.text.latin.TextRecognizerOptions
import org.json.JSONArray
import org.json.JSONObject
import java.io.ByteArrayInputStream
import java.io.File
import java.io.FileInputStream
import java.io.FileOutputStream
import java.io.InputStream
import java.security.MessageDigest
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.Executors

class MainActivity : Activity() {
    private lateinit var web: WebView
    @Volatile private var alive = true
    private val io = Executors.newSingleThreadExecutor()          // file copies, saves, shares
    private val ocrExec = Executors.newSingleThreadExecutor()     // one OCR at a time
    private val main = Handler(Looper.getMainLooper())
    private var fileCallback: ValueCallback<Array<Uri>>? = null
    // A save waiting for the user to pick the destination: the bytes are already in a private file
    private class PendingSave(val id: String, val file: File, val dir: File, val sha: String?) { @Volatile var writing = false }
    private var pendingSave: PendingSave? = null
    private var restoredSave = false
    private var pendingOpen: Uri? = null
    private var jsReady = false
    private var cameraUri: Uri? = null
    private var scanning = false
    private var scanLaunched = false
    private var scanGen = 0                       // each scan attempt has its own number; late callbacks of an older one are ignored (R-07)
    // One-time private URLs for files handed to the editor (opened PDFs, scans): token -> file
    private val served = ConcurrentHashMap<String, File>()

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        web = WebView(this)
        web.setBackgroundColor(if (systemDark()) DARK else Color.WHITE)   // no white flash before the page loads
        // Android 15+ draws apps edge to edge: a black frame sits behind the system bars and the editor
        // is padded by their size (and by the keyboard), so nothing is hidden under them
        val root = FrameLayout(this).apply { setBackgroundColor(BAR) }
        root.addView(web, FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT))
        root.setOnApplyWindowInsetsListener { v, insets ->
            val b = insets.getInsets(WindowInsets.Type.systemBars() or WindowInsets.Type.displayCutout() or WindowInsets.Type.ime())
            v.setPadding(b.left, b.top, b.right, b.bottom); WindowInsets.CONSUMED
        }
        setContentView(root)
        applyBars()
        cleanCache()

        val loader = WebViewAssetLoader.Builder()
            .addPathHandler("/assets/", WebViewAssetLoader.AssetsPathHandler(this))
            .build()

        web.settings.javaScriptEnabled = true
        web.settings.domStorageEnabled = true
        web.settings.allowFileAccess = false
        web.settings.allowContentAccess = true // needed by the file picker's content:// results
        // The page draws its own dark theme; the WebView must never darken the PDF itself
        if (WebViewFeature.isFeatureSupported(WebViewFeature.ALGORITHMIC_DARKENING))
            WebSettingsCompat.setAlgorithmicDarkeningAllowed(web.settings, false)

        web.webViewClient = object : WebViewClient() {
            // Only the app's own files and one-time local files load; everything else (network included) is refused.
            override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest): WebResourceResponse {
                val u = request.url
                if (trusted(u)) loader.shouldInterceptRequest(u)?.let { return it }
                if (isLocal(u)) {
                    val f = served.remove(u.lastPathSegment ?: "")
                    if (f != null && f.exists()) return WebResourceResponse("application/pdf", null, 200, "OK",
                        mapOf("Cache-Control" to "no-store"), FileInputStream(f))
                }
                // Debug (Lab) builds only: the experiments' corpus, copied into the cache by the test
                if (debuggable && isLab(u)) {
                    val n = u.lastPathSegment ?: ""
                    val f = File(File(cacheDir, "corpus"), n)
                    if (Regex("[A-Za-z0-9._-]+\\.pdf").matches(n) && f.isFile) return WebResourceResponse("application/pdf", null, 200, "OK",
                        mapOf("Cache-Control" to "no-store"), FileInputStream(f))
                }
                return WebResourceResponse("text/plain", "UTF-8", 403, "Forbidden", emptyMap(), ByteArrayInputStream(ByteArray(0)))
            }

            override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean =
                !(trusted(request.url) && request.url.path == START_PATH)

            override fun onRenderProcessGone(view: WebView, detail: RenderProcessGoneDetail): Boolean {
                // The dead WebView is removed and destroyed before anything else can touch it
                alive = false
                (view.parent as? ViewGroup)?.removeView(view)
                view.destroy()
                Toast.makeText(this@MainActivity, "O editor reiniciou. O trabalho não guardado pode ser recuperado.", Toast.LENGTH_LONG).show()
                recreate()
                return true
            }
        }

        web.webChromeClient = object : WebChromeClient() {
            override fun onShowFileChooser(view: WebView, callback: ValueCallback<Array<Uri>>, params: FileChooserParams): Boolean {
                fileCallback?.onReceiveValue(null)
                fileCallback = callback
                cameraUri = null
                val wantsImage = params.acceptTypes.any { it.startsWith("image") }
                val multiple = params.mode == FileChooserParams.MODE_OPEN_MULTIPLE
                try {
                    if (!wantsImage) {
                        startActivityForResult(Intent(Intent.ACTION_OPEN_DOCUMENT).apply {
                            addCategory(Intent.CATEGORY_OPENABLE); type = "application/pdf"
                            putExtra(Intent.EXTRA_ALLOW_MULTIPLE, multiple)
                        }, REQ_OPEN)
                    } else {
                        val camera = cameraIntent()
                        if (params.isCaptureEnabled && camera != null) startActivityForResult(camera, REQ_OPEN)
                        else {
                            val chooser = Intent.createChooser(Intent(Intent.ACTION_GET_CONTENT).apply {
                                addCategory(Intent.CATEGORY_OPENABLE); type = "image/*"
                                putExtra(Intent.EXTRA_ALLOW_MULTIPLE, multiple)
                            }, "Escolher imagem")
                            if (camera != null) chooser.putExtra(Intent.EXTRA_INITIAL_INTENTS, arrayOf(camera))
                            startActivityForResult(chooser, REQ_OPEN)
                        }
                    }
                } catch (e: Exception) {
                    callback.onReceiveValue(null)
                    fileCallback = null
                }
                return true
            }
        }

        web.addJavascriptInterface(Bridge(), "AndroidBridge")
        // Binary channel: the page sends PDFs and images as ArrayBuffer chunks (no base64 strings).
        // Only where this WebView supports it; otherwise the page falls back to the base64 bridge.
        binOk = WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER) &&
                WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_ARRAY_BUFFER)
        if (binOk) runCatching {
            WebViewCompat.addWebMessageListener(web, "AndroidBin", setOf("https://$HOST")) { _, msg, origin, isMain, reply ->
                if (isMain && origin.host == HOST) onBin(msg, reply)
            }
        }.onFailure { binOk = false }
        // A file handed over by another app is delivered once, not again after a recreate
        pendingOpen = savedInstanceState?.getString(KEY_PENDING_OPEN)?.let(Uri::parse)
            ?: if (savedInstanceState?.getBoolean(KEY_CONSUMED) == true) null else incomingUri(intent)
        // a save whose destination picker was open when Android recreated the app is finished by this instance
        savedInstanceState?.getStringArray(KEY_PENDING_SAVE)?.takeIf { it.size == 4 }?.let { (id, f, d, sha) ->
            val file = File(f); val dir = File(d)
            if (file.isFile && dir.path.startsWith(cacheDir.path)) { pendingSave = PendingSave(id, file, dir, sha.ifEmpty { null }); restoredSave = true } }
        // a save that was being written when the previous instance went away: say how it ended (or that it is unknown)
        if (savedInstanceState != null) File(File(cacheDir, "save"), "last-result").takeIf { it.isFile }?.let { f ->
            runCatching { val r = f.readText().substringAfter(' '); f.delete(); main.post { Toast.makeText(this, saveMessage(r), Toast.LENGTH_LONG).show() } } }
        web.loadUrl("https://$HOST$START_PATH")
    }

    override fun onSaveInstanceState(outState: Bundle) {
        super.onSaveInstanceState(outState)
        outState.putBoolean(KEY_CONSUMED, true)                       // the launching intent is never delivered twice…
        pendingOpen?.let { outState.putString(KEY_PENDING_OPEN, it.toString()) }   // …but one not yet delivered is kept
        pendingSave?.takeIf { !it.writing }?.let { outState.putStringArray(KEY_PENDING_SAVE, arrayOf(it.id, it.file.path, it.dir.path, it.sha ?: "")) }
    }

    override fun onDestroy() {
        alive = false
        main.removeCallbacks(binIdle); inc?.let { binCancel(it, null) }
        if (isFinishing && !isChangingConfigurations) pendingSave?.let { it.dir.deleteRecursively() }
        if (::web.isInitialized && web.parent != null) {
            web.removeJavascriptInterface("AndroidBridge")
            (web.parent as? ViewGroup)?.removeView(web)
            web.destroy()
        }
        io.shutdown(); ocrExec.shutdown()
        super.onDestroy()
    }

    override fun onConfigurationChanged(newConfig: Configuration) {
        super.onConfigurationChanged(newConfig)
        pushSystemTheme()
    }

    private fun systemDark() = (resources.configuration.uiMode and Configuration.UI_MODE_NIGHT_MASK) == Configuration.UI_MODE_NIGHT_YES
    private fun pushSystemTheme() = js("window.__systemThemeChanged && window.__systemThemeChanged(${systemDark()})")

    // Runs JavaScript only while this Activity and its WebView are alive
    private fun js(code: String) = main.post {
        if (alive && !isFinishing && !isDestroyed) web.evaluateJavascript(code, null)
    }

    // Bars are black in both themes (pink & black look), with light icons
    @Suppress("DEPRECATION")
    private fun applyBars() {   // light icons on the black bars
        window.insetsController?.setSystemBarsAppearance(0,
            WindowInsetsController.APPEARANCE_LIGHT_STATUS_BARS or WindowInsetsController.APPEARANCE_LIGHT_NAVIGATION_BARS)
    }

    // Temporary files older than a day are removed at start-up (never ones in use: those are minutes old)
    private fun cleanCache() = io.execute {
        val cutoff = System.currentTimeMillis() - 24L * 3600 * 1000
        for (d in listOf("share", "print", "camera", "open", "save", "ocr", "sink")) File(cacheDir, d).listFiles()?.forEach {
            if (it.lastModified() < cutoff) it.deleteRecursively()
        }
    }

    private fun jobDir(kind: String) = File(File(cacheDir, kind), UUID.randomUUID().toString()).apply { mkdirs() }

    // Photo goes to a private cache file that only this app (and the camera, for this one shot) can reach.
    private fun cameraIntent(): Intent? = runCatching {
        val file = File(jobDir("camera"), "foto.jpg")
        val uri = FileProvider.getUriForFile(this, "$packageName.files", file)
        cameraUri = uri
        Intent(MediaStore.ACTION_IMAGE_CAPTURE).apply {
            putExtra(MediaStore.EXTRA_OUTPUT, uri)
            clipData = ClipData.newRawUri("foto", uri)
            addFlags(Intent.FLAG_GRANT_WRITE_URI_PERMISSION or Intent.FLAG_GRANT_READ_URI_PERMISSION)
        }
    }.getOrNull()

    private val debuggable by lazy { (applicationInfo.flags and android.content.pm.ApplicationInfo.FLAG_DEBUGGABLE) != 0 }
    private fun isLab(u: Uri) = u.scheme == "https" && u.host == HOST && (u.port == -1 || u.port == 443) && u.path?.startsWith("/lab/") == true

    private fun trusted(u: Uri) = u.scheme == "https" && u.host == HOST &&
        (u.port == -1 || u.port == 443) && u.path?.startsWith("/assets/www/") == true
    private fun isLocal(u: Uri) = u.scheme == "https" && u.host == HOST &&
        (u.port == -1 || u.port == 443) && u.path?.startsWith("/local/") == true

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        val uri = incomingUri(intent) ?: return
        pendingOpen = uri; if (jsReady) deliver(uri)
    }

    @Suppress("DEPRECATION")
    @Deprecated("Deprecated in Java")
    override fun onBackPressed() {
        // If the page doesn't answer (stuck or gone), err on the side of asking
        var answered = false
        val ask = Runnable {
            if (answered || isFinishing) return@Runnable
            answered = true
            AlertDialog.Builder(this)
                .setTitle("Sair sem guardar?")
                .setMessage("As alterações não guardadas ficam como rascunho e podes recuperá-las ao voltar.")
                .setPositiveButton("Sair") { _, _ -> finish() }
                .setNegativeButton("Cancelar", null)
                .show()
        }
        if (!alive) { finish(); return }
        web.evaluateJavascript("!!(window.__isDirty && window.__isDirty())") { dirty ->
            if (answered) return@evaluateJavascript
            if (dirty == "true") ask.run() else { answered = true; finish() }
        }
        main.postDelayed(ask, 1500)
    }

    // Only content:// URIs from the expected actions are accepted.
    @Suppress("DEPRECATION")
    private fun incomingUri(i: Intent?): Uri? = runCatching {
        val u: Uri? = when (i?.action) {
            Intent.ACTION_VIEW -> i.data
            Intent.ACTION_SEND ->
                if (Build.VERSION.SDK_INT >= 33) i.getParcelableExtra(Intent.EXTRA_STREAM, Uri::class.java)
                else i.getParcelableExtra<Uri>(Intent.EXTRA_STREAM)
            else -> null
        }
        u?.takeIf { it.scheme == "content" }
    }.getOrNull()

    private fun displayName(uri: Uri): String {
        runCatching {
            contentResolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME), null, null, null)?.use { c ->
                if (c.moveToFirst()) c.getString(0)?.let { return it }
            }
        }
        return "documento.pdf"
    }

    // Streams at most `limit` bytes into a private file; never holds the whole PDF in memory twice
    private fun copyBounded(input: InputStream, out: File, limit: Long) {
        FileOutputStream(out).use { o ->
            val buf = ByteArray(64 * 1024); var total = 0L
            while (true) {
                val n = input.read(buf); if (n < 0) break
                total += n
                if (total > limit) throw IllegalArgumentException("too big")
                o.write(buf, 0, n)
            }
        }
    }

    private fun serve(file: File): String {
        val token = UUID.randomUUID().toString()
        served[token] = file
        return "https://$HOST/local/$token"
    }

    // Another app's PDF → private copy → one-time URL the editor fetches (no giant strings through the bridge)
    private fun deliver(uri: Uri) {
        io.execute {
            val msg = try {
                val f = File(jobDir("open"), "doc.pdf")
                contentResolver.openInputStream(uri)!!.use { copyBounded(it, f, MAX_BYTES) }
                if (f.length() == 0L) throw IllegalArgumentException("empty")
                js("window.__openFromUrl(${JSONObject.quote(serve(f))}, ${JSONObject.quote(displayName(uri))})")
                main.post { if (pendingOpen == uri) pendingOpen = null }
                null
            } catch (e: IllegalArgumentException) {
                if (e.message == "too big") "O ficheiro é demasiado grande (máximo 100 MB)" else "Não consegui abrir o ficheiro"
            } catch (e: Exception) {
                "Não consegui abrir o ficheiro"
            }
            if (msg != null) main.post { if (alive) Toast.makeText(this, msg, Toast.LENGTH_LONG).show() }
        }
    }

    private fun safeName(n: String) = n.replace(Regex("[\\\\/:*?\"<>|\\p{Cntrl}]"), "_").take(120).ifBlank { "documento.pdf" }
    private fun mimeFor(n: String) = when {
        n.endsWith(".md", true) -> "text/markdown"
        n.endsWith(".txt", true) -> "text/plain"
        else -> "application/pdf"
    }
    private fun decodeLimited(b64: String, maxBytes: Long): ByteArray? {
        if (b64.length.toLong() > (maxBytes + 2) / 3 * 4 + 8) return null
        return runCatching { Base64.decode(b64, Base64.DEFAULT) }.getOrNull()?.takeIf { it.isNotEmpty() }
    }

    // one native OCR at a time: a request that timed out in the page still owns the recogniser until it really ends
    private val ocrBusy = java.util.concurrent.atomic.AtomicBoolean(false)
    private fun ocrFinish(id: String, json: String?, err: String?) { ocrBusy.set(false); ocrDone(id, json, err) }
    private fun ocrRun(r: Runnable, onRefused: () -> Unit = {}) {
        if (!alive) { ocrBusy.set(false); onRefused(); return }
        try { ocrExec.execute(r) } catch (e: java.util.concurrent.RejectedExecutionException) { ocrBusy.set(false); onRefused() }
    }
    private fun ocrDone(id: String, json: String?, err: String?) =
        js("window.__ocrDone(${JSONObject.quote(id)}, ${if (json == null) "null" else JSONObject.quote(json)}, ${JSONObject.quote(err ?: "")})")
    private fun saveDone(id: String, result: String) =
        js("window.__saveDone && window.__saveDone(${JSONObject.quote(id)}, ${JSONObject.quote(result)})")
    private fun scanDone(status: String) { scanning = false; js("window.__scanDone && window.__scanDone(${JSONObject.quote(status)})") }

    // ---------- binary channel, protocol v2 ----------
    // begin → ready; then for each chunk: {chunk, seq, size} + ArrayBuffer → ack(seq) once written (the page keeps
    // at most 2 chunks in flight); end + SHA-256 → received (verified); commit → the file is used (save, share,
    // print, OCR). Abort is accepted in every state before commit, and nothing is used without commit.
    // All state changes happen on the UI thread; disk writes and hashing on the io thread, in order.
    private var binOk = false
    private enum class BinState { RECEIVING, VERIFYING, READY, DONE }
    private class Incoming(val id: String, val kind: String, val meta: JSONObject, val size: Long, val chunks: Int, val dir: File, val file: File,
                           val out: FileOutputStream, val md: MessageDigest, val reply: JavaScriptReplyProxy) {
        var state = BinState.RECEIVING; var got = 0L; var nextSeq = 0; var expect: Int = -1; var unacked = 0; var sha: String? = null
        val failed = java.util.concurrent.atomic.AtomicBoolean(false)
        var lastActivity = System.currentTimeMillis()
    }
    private var inc: Incoming? = null
    // ids already committed (and what happened), so a lost "committed" can be asked about and a repeated commit
    // never repeats the side effect (review R-04). Kept for the last 32 transfers of this Activity.
    private val binDone = object : LinkedHashMap<String, String>() { override fun removeEldestEntry(e: MutableMap.MutableEntry<String, String>?) = size > 32 }
    private val binIdle = Runnable { inc?.let { x -> if (System.currentTimeMillis() - x.lastActivity >= BIN_IDLE_MS && x.state != BinState.DONE) { binCancel(x, "timeout") } } ; scheduleBinIdle() }
    private fun scheduleBinIdle() { main.removeCallbacks(binIdle); if (inc != null) main.postDelayed(binIdle, BIN_IDLE_MS) }

    private fun binReply(reply: JavaScriptReplyProxy, id: String, r: String, extra: JSONObject? = null) {
        val o = (extra ?: JSONObject()).put("id", id).put("r", r).toString()
        main.post { if (alive) runCatching { reply.postMessage(o) } }
    }
    private fun binCancel(x: Incoming, why: String?) {
        if (x.state == BinState.DONE) return
        x.state = BinState.DONE; x.failed.set(true); if (inc === x) inc = null
        io.execute { runCatching { x.out.close() }; x.dir.deleteRecursively() }
        if (why != null) binReply(x.reply, x.id, why)
    }

    private fun onBin(msg: WebMessageCompat, reply: JavaScriptReplyProxy) {
        if (msg.type == WebMessageCompat.TYPE_ARRAY_BUFFER) {
            val x = inc ?: return
            val chunk = runCatching { msg.arrayBuffer }.getOrNull()
            if (x.state != BinState.RECEIVING || x.expect < 0 || chunk == null || chunk.size != x.expect || chunk.size > BIN_CHUNK_MAX || x.got + chunk.size > x.size) { binCancel(x, "protocol"); return }
            if (++x.unacked > 2) { binCancel(x, "protocol"); return }                       // the receiver enforces the window too
            val seq = x.nextSeq++; x.got += chunk.size; x.expect = -1; x.lastActivity = System.currentTimeMillis()
            io.execute {
                if (!x.failed.get()) runCatching { x.out.write(chunk); x.md.update(chunk) }.onFailure { x.failed.set(true) }
                main.post { if (x.state == BinState.RECEIVING) { x.unacked--; if (x.failed.get()) binCancel(x, "error") else binReply(reply, x.id, "ack", JSONObject().put("seq", seq)) } }
            }
            return
        }
        val j = runCatching { JSONObject(msg.data ?: "") }.getOrNull() ?: return
        val id = j.optString("id")
        when (j.optString("t")) {
            "begin" -> {
                inc?.let { old -> binCancel(old, "superseded") }
                val kind = j.optString("kind"); val size = j.optLong("size", -1); val chunks = j.optInt("chunks", -1)
                val limit = if (kind == "ocr") MAX_OCR_JPEG else MAX_BYTES
                if (j.optInt("v") != 2 || id.length !in 8..64 || kind !in setOf("save", "share", "print", "ocr", "sink") || (kind == "sink" && !debuggable) ||
                    size <= 0 || size > limit || chunks != ((size + BIN_CHUNK_MAX - 1) / BIN_CHUNK_MAX).toInt()) {
                    binReply(reply, id, if (size > limit) "too_big" else "protocol"); return
                }
                val meta = j.optJSONObject("meta") ?: JSONObject()
                val dir = jobDir(if (kind == "save") "save" else kind)
                val file = File(dir, if (kind == "share") safeName(meta.optString("filename")) else "data.bin")
                inc = runCatching { Incoming(id, kind, meta, size, chunks, dir, file, FileOutputStream(file), MessageDigest.getInstance("SHA-256"), reply) }
                    .getOrElse { dir.deleteRecursively(); binReply(reply, id, "error"); null }
                if (inc != null) { scheduleBinIdle(); binReply(reply, id, "ready") }
            }
            "chunk" -> { val x = inc?.takeIf { it.id == id } ?: return binReply(reply, id, "protocol")
                val sz = j.optInt("size", -1)
                if (x.state != BinState.RECEIVING || x.expect >= 0 || j.optInt("seq", -1) != x.nextSeq || sz <= 0 || sz > BIN_CHUNK_MAX) binCancel(x, "protocol")
                else { x.expect = sz; x.lastActivity = System.currentTimeMillis() } }
            "abort" -> inc?.takeIf { it.id == id }?.let { binCancel(it, null) }
            "end" -> {
                val x = inc?.takeIf { it.id == id } ?: return binReply(reply, id, "protocol")
                if (x.state != BinState.RECEIVING || x.nextSeq != x.chunks || x.got != x.size) { binCancel(x, "protocol"); return }
                x.state = BinState.VERIFYING; x.lastActivity = System.currentTimeMillis()
                val want = j.optString("sha256"); x.sha = want
                io.execute {
                    runCatching { x.out.close() }
                    val hex = x.md.digest().joinToString("") { "%02x".format(it) }
                    val ok = !x.failed.get() && x.file.length() == x.size && hex == want
                    main.post {
                        if (x.state != BinState.VERIFYING) return@post            // aborted meanwhile: already cleaned up
                        if (!alive || !ok) { binCancel(x, "corrupt"); return@post }
                        x.state = BinState.READY; x.lastActivity = System.currentTimeMillis()
                        binReply(reply, id, "received", JSONObject().put("bytes", x.size))
                    }
                }
            }
            "commit" -> {
                if (binDone[id] == "committed") return binReply(reply, id, "committed")      // repeated: answered again, never redone
                val x = inc?.takeIf { it.id == id } ?: return binReply(reply, id, "protocol")
                if (x.state != BinState.READY) { binCancel(x, "protocol"); return }
                x.state = BinState.DONE; inc = null; main.removeCallbacks(binIdle)
                binDone[id] = "committed"                                                 // recorded before the side effect
                binReply(reply, id, "committed")
                binDispatch(x)
            }
            "status" -> binReply(reply, id, binDone[id] ?: if (inc?.id == id) "pending" else "unknown")
        }
    }

    private fun binDispatch(x: Incoming) {
        val name = safeName(x.meta.optString("filename"))
        when (x.kind) {
            "save" -> startSave(x.id, name, x.file, x.dir, x.sha)
            "share" -> shareFile(name, x.file)
            "print" -> printFile(name, x.file, x.dir, x.meta.optInt("pages", 0))
            "ocr" -> ocrStart(x.id, { o -> BitmapFactory.decodeFile(x.file.path, o) }) { x.dir.deleteRecursively() }
            "sink" -> x.dir.deleteRecursively()
        }
    }

    private fun startSave(id: String, name: String, file: File, dir: File, sha: String? = null) {
        if (debuggable && testHoldSave) { pendingSave = PendingSave(id, file, dir, sha); return }          // Lab tests: as if the picker were open
        Log.i("PDFDudu", "save $id: start hold=$testHoldSave uri=$testSaveUri target=$testSaveTarget pending=${pendingSave != null}")
        if (debuggable && testSaveUri != null) { pendingSave = PendingSave(id, file, dir, sha); writeSave(testSaveUri!!); return }
        if (debuggable && testSaveTarget != null) { pendingSave = PendingSave(id, file, dir, sha); writeSave(Uri.fromFile(testSaveTarget)); return }
        if (pendingSave != null) { dir.deleteRecursively(); saveDone(id, "busy"); return }
        pendingSave = PendingSave(id, file, dir, sha)
        try {
            startActivityForResult(Intent(Intent.ACTION_CREATE_DOCUMENT).apply {
                addCategory(Intent.CATEGORY_OPENABLE); type = mimeFor(name)
                putExtra(Intent.EXTRA_TITLE, name)
            }, REQ_SAVE)
        } catch (e: Exception) { pendingSave = null; dir.deleteRecursively(); saveDone(id, "error") }
    }

    // Writing to the destination the user picked (review R-05/R-06):
    // • never over an existing file: if the destination already has content, nothing is written ("exists");
    // • the private copy is hashed first and must match the SHA-256 the page sent; the destination is then read back
    //   and compared ("saved"), or reported as not checkable ("saved_unverified") — the page keeps its draft then;
    // • a failed write is never deleted (it might not be ours to delete): reported as "partial";
    // • the outcome is also written to cache/save/last-result, so an instance recreated mid-write can tell the user.
    // S-01 (review 1.4.2): the destination must be PROVABLY empty before anything is opened for writing.
    // "Empty" needs both: the provider reports SIZE exactly 0, and a one-byte read finds nothing (metadata can be stale).
    // Unknown or negative SIZE, a failing query or an unreadable destination are not proof: nothing is written
    // ("unprovable"); bytes found → "exists". A file:// target (tests only) is checked directly.
    // Limit: this is check-then-write; another app writing to the same document at the same instant is not excluded.
    private fun destinationState(uri: Uri): String {
        if (uri.scheme == "file") return runCatching { File(uri.path!!).let { if (!it.exists() || it.length() == 0L) "empty" else "exists" } }.getOrDefault("unprovable")
        val size = runCatching { contentResolver.query(uri, arrayOf(OpenableColumns.SIZE), null, null, null)?.use { c -> val i = c.getColumnIndex(OpenableColumns.SIZE)   // by name: some providers ignore the projection
            if (i >= 0 && c.moveToFirst() && !c.isNull(i)) c.getLong(i) else null } }.getOrNull()
        if (size != null && size > 0L) return "exists"
        val probe = runCatching { contentResolver.openInputStream(uri)?.use { it.read() } }.getOrNull()   // null: not readable
        return when { probe != null && probe >= 0 -> "exists"; size == 0L && probe == -1 -> "empty"; else -> "unprovable" }
    }
    private fun writeSave(uri: Uri) {
        val ps = pendingSave ?: return
        ps.writing = true
        io.execute {
            if (debuggable && testSlowWriteMs > 0) Thread.sleep(testSlowWriteMs)            // Lab tests: a write that takes a while
            val local = runCatching { sha256(ps.file.inputStream()) }.getOrNull()
            val dest = if (local == null || (ps.sha != null && ps.sha != local)) "" else destinationState(uri)
            val result = when {
                local == null || (ps.sha != null && ps.sha != local) -> "error"
                dest != "empty" -> dest                                                  // "exists" or "unprovable": nothing opened for writing
                !runCatching { contentResolver.openOutputStream(uri, "w")!!.use { o -> ps.file.inputStream().use { it.copyTo(o, 64 * 1024) } } }.isSuccess -> "partial"
                else -> when (runCatching { contentResolver.openInputStream(uri)?.let { sha256(it) } }.getOrNull()) { local -> "saved"; null -> "saved_unverified"; else -> "mismatch" }
            }
            Log.i("PDFDudu", "save ${ps.id}: destination=$dest result=$result")
            runCatching { File(File(cacheDir, "save").apply { mkdirs() }, "last-result").writeText(ps.id + " " + result) }
            if (debuggable) testWrites.incrementAndGet()
            ps.dir.deleteRecursively()
            main.post {
                if (pendingSave === ps) pendingSave = null
                Log.i("PDFDudu", "save ${ps.id}: report alive=$alive jsReady=$jsReady restored=$restoredSave")
                if (alive && jsReady && !restoredSave) { saveDone(ps.id, result); File(File(cacheDir, "save"), "last-result").delete() }   // told: no note needed
                else Toast.makeText(applicationContext, saveMessage(result), Toast.LENGTH_LONG).show()
                restoredSave = false
            }
        }
    }
    private fun saveMessage(r: String) = when (r) {
        "saved" -> "Guardado"; "saved_unverified" -> "Gravado, mas o destino não deixou confirmar o conteúdo"
        "exists" -> "Não gravei: o ficheiro escolhido já existe"; "unprovable" -> "Não gravei: não consegui confirmar que o destino estava vazio"
        "partial" -> "A gravação falhou a meio: o ficheiro no destino pode estar incompleto"
        else -> "Não foi possível guardar" }
    private fun sha256(input: InputStream): String = input.use { i -> val md = MessageDigest.getInstance("SHA-256"); val buf = ByteArray(64 * 1024)
        while (true) { val n = i.read(buf); if (n < 0) break; md.update(buf, 0, n) }; md.digest().joinToString("") { "%02x".format(it) } }

    // Lab tests only: finish a held save as if the user had picked this destination
    fun testCompleteSave(target: File): Boolean { if (!debuggable || pendingSave == null) return false; writeSave(Uri.fromFile(target)); return true }
    fun testSendBinStatus(): Map<String, String> = if (debuggable) HashMap(binDone) else emptyMap()
    fun testHasPendingSave(): Boolean = debuggable && pendingSave != null
    fun testJsReady(): Boolean = debuggable && jsReady


    private fun shareFile(name: String, file: File) {
        val uri = runCatching { FileProvider.getUriForFile(this, "$packageName.files", file) }.getOrNull()
        if (uri == null) { Toast.makeText(this, "Não consegui preparar o ficheiro", Toast.LENGTH_LONG).show(); return }
        val send = Intent(Intent.ACTION_SEND).apply {
            type = mimeFor(name)
            putExtra(Intent.EXTRA_STREAM, uri)
            clipData = ClipData.newRawUri(name, uri)
            addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
        }
        runCatching { startActivity(Intent.createChooser(send, "Partilhar PDF")) }
            .onFailure { Toast.makeText(this, "Não há nenhuma app para partilhar", Toast.LENGTH_LONG).show() }
    }

    private fun printFile(name: String, file: File, dir: File, pageCount: Int) {
        try {
            (getSystemService(PRINT_SERVICE) as PrintManager).print(name.removeSuffix(".pdf"), PdfPrintAdapter(name, file, dir, pageCount), null)
        } catch (e: Exception) {
            dir.deleteRecursively()
            Toast.makeText(this, "Não consegui abrir a impressão", Toast.LENGTH_LONG).show()
        }
    }

    // What this phone and WebView offer; the page hides or explains what isn't available
    private fun caps(): String {
        val ext = runCatching { SdkExtensions.getExtensionVersion(Build.VERSION_CODES.S) }.getOrDefault(0)
        return JSONObject().put("sdk", Build.VERSION.SDK_INT).put("extS", ext)
            .put("pdfEdit", ext >= 18)          // Android's own PDF page-object editing (API 36.1 / S extension 18)
            .put("bin", binOk).put("debug", debuggable).toString()
    }

    // One OCR at a time. `decode(opts)` reads the JPEG (from a private file or from bytes); `cleanup` runs once at the end.
    private fun ocrStart(id: String, decode: (BitmapFactory.Options?) -> android.graphics.Bitmap?, cleanup: () -> Unit) {
        if (!ocrBusy.compareAndSet(false, true)) { cleanup(); ocrDone(id, null, "busy"); return }
        val cleaned = java.util.concurrent.atomic.AtomicBoolean(false)
        val clean = { if (cleaned.compareAndSet(false, true)) runCatching { cleanup() } }
        val finish = { json: String?, err: String? -> clean(); ocrFinish(id, json, err) }
        ocrRun(Runnable job@{
            // Check the size before allocating the bitmap
            val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
            runCatching { decode(bounds) }
            if (bounds.outWidth <= 0 || bounds.outHeight <= 0 || bounds.outWidth.toLong() * bounds.outHeight > MAX_OCR_PX) {
                finish(null, "image"); return@job
            }
            val bmp = runCatching { decode(null) }.getOrNull()
            if (bmp == null) { finish(null, "image"); return@job }
            val rec = try { TextRecognition.getClient(TextRecognizerOptions.DEFAULT_OPTIONS) }
                      catch (e: Exception) { bmp.recycle(); finish(null, "unavailable"); return@job }
            val run = Runnable {
                try {
                    rec.process(InputImage.fromBitmap(bmp, 0)).addOnCompleteListener { task ->
                        try {
                            when {
                                task.isCanceled -> finish(null, "cancelled")
                                task.isSuccessful -> {
                                    val lines = JSONArray()
                                    task.result.textBlocks.forEachIndexed { bi, block ->
                                        for (line in block.lines) {
                                            val r = line.boundingBox ?: continue
                                            val o = JSONObject().put("t", line.text).put("k", bi)
                                                .put("b", JSONArray().put(r.left).put(r.top).put(r.right).put(r.bottom))
                                            line.cornerPoints?.takeIf { it.size == 4 }?.let { pts ->
                                                o.put("c", JSONArray().apply { pts.forEach { p -> put(JSONArray().put(p.x).put(p.y)) } })
                                            }
                                            lines.put(o)
                                        }
                                    }
                                    finish(JSONObject().put("lines", lines).toString(), null)
                                }
                                else -> {
                                    val e = task.exception
                                    finish(null, if ((e as? MlKitException)?.errorCode == MlKitException.UNAVAILABLE) "model_downloading" else "ocr")
                                }
                            }
                        } finally { rec.close(); bmp.recycle() }
                    }
                } catch (e: Exception) { rec.close(); bmp.recycle(); finish(null, "ocr") }
            }
            // The recogniser model comes from Google Play services; ask for it if it isn't there yet
            runCatching {
                val mi = ModuleInstall.getClient(this@MainActivity)
                mi.areModulesAvailable(rec).addOnSuccessListener { r ->
                    if (!alive) { rec.close(); bmp.recycle(); clean(); ocrBusy.set(false) } else if (r.areModulesAvailable()) ocrRun(run) { rec.close(); bmp.recycle(); clean() }
                    else {
                        mi.installModules(ModuleInstallRequest.newBuilder().addApi(rec).build())
                        rec.close(); bmp.recycle(); finish(null, "model_downloading")
                    }
                }.addOnFailureListener { ocrRun(run) { rec.close(); bmp.recycle(); clean() } }
            }.onFailure { ocrRun(run) { rec.close(); bmp.recycle(); clean() } }
        }, clean)
    }

    inner class Bridge {
        @JavascriptInterface
        fun caps(): String = this@MainActivity.caps()

        // Lab builds only: the old base64 path end to end (string across the bridge + decode), for the P4 comparison
        @JavascriptInterface
        fun sinkB64(b64: String): Int = if (!debuggable) -1 else decodeLimited(b64, MAX_BYTES)?.size ?: -1

        @JavascriptInterface
        fun ready() {
            main.post {
                jsReady = true
                pushSystemTheme()
                pendingOpen?.let { deliver(it) }
            }
        }

        // "Sobre": installed version, e.g. "1.4.1 (build 1022)"
        @JavascriptInterface
        fun version(): String = runCatching {
            val p = packageManager.getPackageInfo(packageName, 0); "${p.versionName} (build ${p.longVersionCode})" }.getOrDefault("")

        // The app has no internet access: the releases page opens in the browser. The address is fixed here, never
        // taken from the page.
        @JavascriptInterface
        fun openReleases() {
            main.post { runCatching { startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(RELEASES_URL)).addCategory(Intent.CATEGORY_BROWSABLE)) }
                .onFailure { Toast.makeText(this@MainActivity, "Não encontrei um browser para abrir a página", Toast.LENGTH_LONG).show() } }
        }

        @JavascriptInterface
        fun theme(dark: Boolean) {
            main.post { if (alive) web.setBackgroundColor(if (dark) DARK else Color.WHITE) }
        }

        // Text recognition (ML Kit, Latin script, runs on the phone via Google Play services). Fallback path: base64.
        @JavascriptInterface
        fun ocr(id: String, base64: String) {
            val bytes = decodeLimited(base64, MAX_OCR_JPEG)
            main.post {
                if (bytes == null) ocrDone(id, null, "image")
                else ocrStart(id, { o -> BitmapFactory.decodeByteArray(bytes, 0, bytes.size, o) }) {}
            }
        }

        // Android print dialog (printers, or "Save as PDF"). Fallback path: base64.
        @JavascriptInterface
        fun print(filename: String, base64: String, pageCount: Int) {
            val name = safeName(filename)
            io.execute {
                val dir = jobDir("print")
                val file = decodeLimited(base64, MAX_BYTES)?.let { b -> runCatching { File(dir, "data.bin").apply { writeBytes(b) } }.getOrNull() }
                main.post {
                    if (!alive) { dir.deleteRecursively(); return@post }
                    if (file == null) { dir.deleteRecursively(); Toast.makeText(this@MainActivity, "Não consegui preparar a impressão", Toast.LENGTH_LONG).show(); return@post }
                    printFile(name, file, dir, pageCount)
                }
            }
        }

        // Google's document scanner (ML Kit, runs inside Google Play services, on the phone)
        @JavascriptInterface
        fun scanNative() {
            main.post {
                if (!alive) return@post
                if (scanning) return@post
                if (GoogleApiAvailability.getInstance().isGooglePlayServicesAvailable(this@MainActivity) != ConnectionResult.SUCCESS) { scanDone("unavailable"); return@post }
                scanning = true; scanLaunched = false; val gen = ++scanGen
                main.postDelayed({ if (gen == scanGen && scanning && !scanLaunched) scanDone("unavailable") }, 20_000)   // Google's scanner never answered
                try {
                    val options = GmsDocumentScannerOptions.Builder()
                        .setGalleryImportAllowed(true)
                        .setPageLimit(50)
                        .setResultFormats(GmsDocumentScannerOptions.RESULT_FORMAT_PDF)
                        .setScannerMode(GmsDocumentScannerOptions.SCANNER_MODE_FULL)
                        .build()
                    GmsDocumentScanning.getClient(options).getStartScanIntent(this@MainActivity)
                        .addOnSuccessListener { sender ->
                            if (!alive || isFinishing) { scanning = false; return@addOnSuccessListener }
                            if (gen != scanGen || !scanning) return@addOnSuccessListener   // an older attempt, or we gave up waiting already
                            scanLaunched = true
                            try { startIntentSenderForResult(sender, REQ_SCAN, null, 0, 0, 0) } catch (e: Exception) { scanDone("unavailable") }
                        }
                        .addOnFailureListener { if (gen == scanGen && scanning && !scanLaunched) scanDone("unavailable") }
                } catch (e: Exception) { scanDone("unavailable") }
            }
        }

        // Fallback path (base64): only where the binary channel isn't available
        @JavascriptInterface
        fun share(filename: String, base64: String) {
            val name = safeName(filename)
            io.execute {
                // One folder per share, so an app still reading an earlier share keeps its file
                val file = runCatching { File(jobDir("share"), name).apply { writeBytes(decodeLimited(base64, MAX_BYTES) ?: error("bad")) } }.getOrNull()
                main.post {
                    if (!alive) return@post
                    if (file == null) Toast.makeText(this@MainActivity, "Não consegui preparar o ficheiro", Toast.LENGTH_LONG).show() else shareFile(name, file)
                }
            }
        }

        // Fallback path (base64). Request id and bytes travel together; a second save while one is open is refused, not mixed up.
        @JavascriptInterface
        fun save(id: String, filename: String, base64: String) {
            val name = safeName(filename)
            io.execute {
                val dir = jobDir("save")
                val file = decodeLimited(base64, MAX_BYTES)?.let { b -> runCatching { File(dir, "data.bin").apply { writeBytes(b) } }.getOrNull() }
                main.post {
                    if (!alive) { dir.deleteRecursively(); return@post }
                    if (file == null) { dir.deleteRecursively(); saveDone(id, "error") } else startSave(id, name, file, dir)
                }
            }
        }
    }

    // Prints the whole document. If the print dialog asks for only some pages, it says so instead of
    // silently printing everything (use Páginas → Selecionar → Imprimir for a subset).
    private inner class PdfPrintAdapter(val name: String, val file: File, val dir: File, val pageCount: Int) : PrintDocumentAdapter() {
        override fun onLayout(oldAttributes: PrintAttributes?, newAttributes: PrintAttributes, cancellationSignal: CancellationSignal?, callback: LayoutResultCallback, extras: Bundle?) {
            if (cancellationSignal?.isCanceled == true) { callback.onLayoutCancelled(); return }
            callback.onLayoutFinished(PrintDocumentInfo.Builder(name).setContentType(PrintDocumentInfo.CONTENT_TYPE_DOCUMENT)
                .apply { if (pageCount > 0) setPageCount(pageCount) }.build(), true)
        }
        override fun onWrite(pages: Array<out PageRange>, destination: ParcelFileDescriptor, cancellationSignal: CancellationSignal?, callback: WriteResultCallback) {
            val all = pages.any { it == PageRange.ALL_PAGES } ||
                (pageCount > 0 && (0 until pageCount).all { i -> pages.any { it.start <= i && i <= it.end } })
            if (!all) {
                runCatching { destination.close() }
                callback.onWriteFailed("Para imprimir só algumas páginas, usa Páginas → Selecionar → Imprimir.")
                return
            }
            io.execute {
                var result: () -> Unit
                try {
                    ParcelFileDescriptor.AutoCloseOutputStream(destination).use { out ->
                        file.inputStream().use { input ->
                            val buf = ByteArray(64 * 1024)
                            while (true) {
                                if (cancellationSignal?.isCanceled == true) throw InterruptedException()
                                val n = input.read(buf); if (n < 0) break
                                out.write(buf, 0, n)
                            }
                        }
                    }
                    result = { callback.onWriteFinished(arrayOf(PageRange.ALL_PAGES)) }
                } catch (e: InterruptedException) {
                    result = { callback.onWriteCancelled() }
                } catch (e: Exception) {
                    result = { callback.onWriteFailed(e.message) }
                }
                main.post { result() }
            }
        }
        override fun onFinish() { io.execute { dir.deleteRecursively() } }
    }

    @Deprecated("Deprecated in Java")
    override fun onActivityResult(requestCode: Int, resultCode: Int, data: Intent?) {
        super.onActivityResult(requestCode, resultCode, data)
        when (requestCode) {
            REQ_SCAN -> {
                if (resultCode != RESULT_OK) { scanDone("cancelled"); return }
                val pdf = runCatching { GmsDocumentScanningResult.fromActivityResultIntent(data)?.pdf }.getOrNull()
                if (pdf == null) { scanDone("error"); return }
                scanning = false
                val pages = pdf.pageCount
                io.execute {
                    // The scan is copied to private storage first, so it survives until the editor imports it
                    val url = runCatching {
                        val f = File(jobDir("open"), "scan.pdf")
                        contentResolver.openInputStream(pdf.uri)!!.use { copyBounded(it, f, MAX_BYTES) }
                        serve(f)
                    }.getOrNull()
                    if (url == null) scanDone("error")
                    else js("window.__scanResultUrl(${JSONObject.quote(url)}, $pages)")
                }
            }
            REQ_OPEN -> {
                val uris = mutableListOf<Uri>()
                if (resultCode == RESULT_OK && data != null) {
                    val clip = data.clipData
                    if (clip != null) for (k in 0 until clip.itemCount) uris.add(clip.getItemAt(k).uri)
                    else data.data?.let { uris.add(it) }
                }
                val cam = cameraUri
                if (resultCode == RESULT_OK && uris.isEmpty() && cam != null) uris.add(cam)
                cameraUri = null
                val ok = uris.filter { it.scheme == "content" }
                fileCallback?.onReceiveValue(if (ok.isEmpty()) null else ok.toTypedArray())
                fileCallback = null
            }
            REQ_SAVE -> {
                val ps = pendingSave ?: return
                val uri = data?.data
                if (resultCode != RESULT_OK || uri == null) { pendingSave = null; ps.dir.deleteRecursively(); saveDone(ps.id, "cancelled"); return }
                writeSave(uri)
            }
        }
    }

    companion object {
        private const val HOST = "appassets.androidplatform.net"
        private const val START_PATH = "/assets/www/index.html"
        private const val KEY_CONSUMED = "intentConsumed"
        private const val KEY_PENDING_OPEN = "pendingOpen"
        private const val KEY_PENDING_SAVE = "pendingSave"
        private const val BIN_CHUNK_MAX = 4 * 1024 * 1024
        private const val BIN_IDLE_MS = 30_000L
        // Lab instrumentation only (debuggable builds): saves go to this file instead of the system picker
        const val RELEASES_URL = "https://github.com/jpmscivil-svg/pdfdudu-dev/releases/latest"
        @JvmStatic @Volatile var testSaveTarget: File? = null
        @JvmStatic @Volatile var testSaveUri: Uri? = null          // Android gate: a content:// destination (debug-only test provider)
        @JvmStatic @Volatile var testHoldSave = false
        @JvmStatic val testWrites = java.util.concurrent.atomic.AtomicInteger(0)
        @JvmStatic @Volatile var testSlowWriteMs = 0L
        private const val REQ_OPEN = 1
        private const val REQ_SAVE = 2
        private const val REQ_SCAN = 3
        private const val MAX_BYTES = 100L * 1024 * 1024
        private const val MAX_OCR_JPEG = 12L * 1024 * 1024
        private const val MAX_OCR_PX = 9_100_000L
        private val DARK = Color.rgb(0x15, 0x13, 0x17)
        private val BAR = Color.rgb(0x11, 0x11, 0x14)
    }
}
