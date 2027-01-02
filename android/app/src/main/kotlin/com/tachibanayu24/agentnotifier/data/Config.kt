package com.tachibanayu24.agentnotifier.data

import android.content.Context
import androidx.datastore.preferences.core.MutablePreferences
import androidx.datastore.preferences.core.Preferences
import androidx.datastore.preferences.core.edit
import androidx.datastore.preferences.core.emptyPreferences
import androidx.datastore.preferences.core.stringPreferencesKey
import androidx.datastore.preferences.preferencesDataStore
import com.tachibanayu24.agentnotifier.BuildConfig
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.catch
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.map
import java.io.IOException
import java.net.URI
import java.net.URISyntaxException
import java.util.UUID

data class Config(
    val backendUrl: String,
    val sharedSecret: String,
    val deviceId: String,
)

/** API のパスを末尾に付ける送信先。ループバックも HTTPS に限定する */
fun backendUrl(value: String): String? {
    val url = value.trim().trimEnd('/')
    if (!url.startsWith("https://")) return null
    return try {
        val uri = URI(url)
        url.takeIf {
            !uri.host.isNullOrEmpty() && uri.port <= 65535 &&
                uri.rawUserInfo == null && uri.rawQuery == null && uri.rawFragment == null
        }
    } catch (_: URISyntaxException) {
        null
    }
}

private val Context.dataStore by preferencesDataStore("agent_notifier_config")

object ConfigStore {
    private val K_BACKEND = stringPreferencesKey("backend_url")
    private val K_SECRET = stringPreferencesKey("shared_secret")
    private val K_DEVICE_ID = stringPreferencesKey("device_id")

    fun flow(context: Context): Flow<Config?> = context.dataStore.data
        // ディスクの破損で IOException が出ても、未設定として扱って落とさない
        .catch { e -> if (e is IOException) emit(emptyPreferences()) else throw e }
        .map { prefs -> read(prefs) }

    internal fun read(prefs: Preferences): Config? {
        val url = backendUrl(prefs[K_BACKEND].orEmpty()) ?: return null
        val secret = prefs[K_SECRET].orEmpty()
        val deviceId = prefs[K_DEVICE_ID].orEmpty()
        if (secret.isBlank() || deviceId.isBlank()) return null
        return Config(url, secret, deviceId)
    }

    suspend fun current(context: Context): Config? = flow(context).first()

    suspend fun save(context: Context, url: String, secret: String) {
        val backend = backendUrl(url) ?: return
        context.dataStore.edit { prefs -> write(prefs, backend, secret) }
    }

    private fun write(prefs: MutablePreferences, backend: String, secret: String) {
        prefs[K_BACKEND] = backend
        prefs[K_SECRET] = secret.trim()
        if (prefs[K_DEVICE_ID].isNullOrBlank()) {
            prefs[K_DEVICE_ID] = UUID.randomUUID().toString()
        }
    }

    /**
     * 未設定なら、ビルド時に local.properties から焼き込んだ値をコピーする。
     * 値を持たないビルドでは何もしない（画面から入力する）
     */
    suspend fun bootstrapFromBuildConfig(context: Context) {
        val url = BuildConfig.BACKEND_URL
        val secret = BuildConfig.SHARED_SECRET
        if (url.isBlank() || secret.isBlank()) return
        context.dataStore.edit { prefs -> applyBuildDefaults(prefs, url, secret) }
    }

    internal fun applyBuildDefaults(prefs: MutablePreferences, url: String, secret: String) {
        // 旧バージョンで保存した URL が無効でも、別の送信先に切り替えない
        if (K_BACKEND in prefs || K_SECRET in prefs || K_DEVICE_ID in prefs) return
        val backend = backendUrl(url) ?: return
        write(prefs, backend, secret)
    }
}
