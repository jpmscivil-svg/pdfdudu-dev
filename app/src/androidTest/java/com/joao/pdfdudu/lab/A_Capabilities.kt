package com.joao.pdfdudu.lab

import android.os.Build
import android.os.ext.SdkExtensions
import androidx.test.ext.junit.runners.AndroidJUnit4
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Test
import org.junit.runner.RunWith
import java.lang.reflect.Modifier

// What this Android build offers: API level, S extension level and the exact public PDF API surface,
// read by reflection so the experiments don't depend on a compile SDK that knows API 36.1.
@RunWith(AndroidJUnit4::class)
class A_Capabilities {
    @Test fun capabilities() {
        val j = JSONObject()
        j.put("device", "${Build.MANUFACTURER} ${Build.MODEL}")
        j.put("release", Build.VERSION.RELEASE)
        j.put("sdkInt", Build.VERSION.SDK_INT)
        j.put("sdkIntFull", runCatching { Build.VERSION::class.java.getField("SDK_INT_FULL").getInt(null) }.getOrNull() ?: JSONObject.NULL)
        j.put("extS", SdkExtensions.getExtensionVersion(Build.VERSION_CODES.S))
        j.put("webview", runCatching { android.webkit.WebView.getCurrentWebViewPackage()?.versionName }.getOrNull() ?: JSONObject.NULL)
        val classes = listOf(
            "android.graphics.pdf.PdfRenderer", "android.graphics.pdf.PdfRenderer\$Page",
            "android.graphics.pdf.RenderParams", "android.graphics.pdf.LoadParams",
            "android.graphics.pdf.component.PdfPageObject", "android.graphics.pdf.component.PdfPageObjectType",
            "android.graphics.pdf.component.PdfPageTextObject", "android.graphics.pdf.component.PdfPageTextObjectFont",
            "android.graphics.pdf.component.PdfPageImageObject", "android.graphics.pdf.component.PdfPagePathObject",
            "android.graphics.pdf.component.PdfAnnotation", "android.graphics.pdf.component.FreeTextAnnotation",
            "android.graphics.pdf.component.StampAnnotation", "android.graphics.pdf.component.HighlightAnnotation",
            "android.graphics.pdf.content.PdfPageTextContent", "android.graphics.pdf.content.PdfPageImageContent",
            "android.graphics.pdf.models.FormWidgetInfo", "android.graphics.pdf.models.FormEditRecord")
        val api = JSONObject()
        for (n in classes) {
            val c = runCatching { Class.forName(n) }.getOrNull()
            if (c == null) { api.put(n, JSONObject.NULL); continue }
            val m = JSONArray()
            c.declaredConstructors.filter { Modifier.isPublic(it.modifiers) }.forEach { k ->
                m.put("new(" + k.parameterTypes.joinToString { it.name } + ")")
            }
            c.declaredMethods.filter { Modifier.isPublic(it.modifiers) }.sortedBy { it.name }.forEach { k ->
                m.put((if (Modifier.isStatic(k.modifiers)) "static " else "") + k.returnType.name + " " + k.name + "(" + k.parameterTypes.joinToString { it.name } + ")")
            }
            c.declaredFields.filter { Modifier.isPublic(it.modifiers) && Modifier.isStatic(it.modifiers) }.forEach { f ->
                m.put("const " + f.name + " = " + runCatching { f.get(null) }.getOrNull())
            }
            api.put(n, m)
        }
        j.put("api", api)
        Lab.save("A_capabilities", j)
    }
}
