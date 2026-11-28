package com.joao.pdfdudu.lab

import java.lang.reflect.Method

// Small reflection helpers: the API 36.1 PDF editing classes are called by name, so this build doesn't
// need a compile SDK that knows them, and a missing or different method is recorded instead of crashing.
object Refl {
    fun methods(o: Any, name: String): List<Method> = o.javaClass.methods.filter { it.name == name }

    fun call(o: Any, name: String, vararg args: Any?): Any? {
        val cands = methods(o, name).filter { it.parameterTypes.size == args.size }
        var last: Throwable? = null
        for (m in cands) {
            try { return m.invoke(o, *args) }
            catch (e: IllegalArgumentException) { last = e }
            catch (e: java.lang.reflect.InvocationTargetException) { throw e.targetException }
        }
        throw NoSuchMethodException("${o.javaClass.name}.$name/${args.size}" + (last?.let { " ($it)" } ?: ""))
    }

    fun has(o: Any, name: String) = methods(o, name).isNotEmpty()

    fun newInstance(cls: String, vararg args: Any?): Any {
        val c = Class.forName(cls)
        var last: Throwable? = null
        for (k in c.constructors.filter { it.parameterTypes.size == args.size }) {
            try { return k.newInstance(*args) }
            catch (e: IllegalArgumentException) { last = e }
            catch (e: java.lang.reflect.InvocationTargetException) { throw e.targetException }
        }
        throw NoSuchMethodException("new $cls/${args.size}" + (last?.let { " ($it)" } ?: ""))
    }

    fun const(cls: String, field: String): Any? = runCatching { Class.forName(cls).getField(field).get(null) }.getOrNull()

    // getPageObjects() and friends return List<Pair<Integer, Object>> (id, object) in the 36.1 API
    fun pairs(list: Any?): List<Pair<Int, Any>> = (list as? List<*>)?.mapNotNull { e ->
        when (e) {
            is android.util.Pair<*, *> -> (e.first as? Int)?.let { id -> e.second?.let { id to it } }
            is Pair<*, *> -> (e.first as? Int)?.let { id -> e.second?.let { id to it } }
            else -> null
        }
    } ?: emptyList()
}
