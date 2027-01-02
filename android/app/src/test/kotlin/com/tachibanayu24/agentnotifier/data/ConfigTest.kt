package com.tachibanayu24.agentnotifier.data

import androidx.datastore.preferences.core.emptyPreferences
import androidx.datastore.preferences.core.mutablePreferencesOf
import androidx.datastore.preferences.core.stringPreferencesKey
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Test

class ConfigTest {
    private val backend = stringPreferencesKey("backend_url")
    private val secret = stringPreferencesKey("shared_secret")
    private val deviceId = stringPreferencesKey("device_id")

    @Test
    fun buildDefaultsPreserveSavedSettingsWithAnInvalidUrl() {
        val prefs = mutablePreferencesOf(
            backend to "https://saved.test/api?old=1",
            secret to "saved-secret",
            deviceId to "saved-device",
        )
        val saved = prefs.toPreferences()

        ConfigStore.applyBuildDefaults(prefs, "https://build.test", "build-secret")

        assertEquals(saved, prefs)
        assertNull(ConfigStore.read(prefs))
    }

    @Test
    fun buildDefaultsPreservePartialSettings() {
        for (key in listOf(backend, secret, deviceId)) {
            val prefs = mutablePreferencesOf(key to "saved")
            val saved = prefs.toPreferences()

            ConfigStore.applyBuildDefaults(prefs, "https://build.test", "build-secret")

            assertEquals(saved, prefs)
        }
    }

    @Test
    fun buildDefaultsInitializeAnEmptyStore() {
        val prefs = mutablePreferencesOf()

        ConfigStore.applyBuildDefaults(prefs, "https://build.test/", "build-secret")

        val id = prefs[deviceId].orEmpty()
        assertFalse(id.isBlank())
        assertEquals(Config("https://build.test", "build-secret", id), ConfigStore.read(prefs))
    }

    @Test
    fun httpBuildDefaultsLeaveTheStoreEmpty() {
        val prefs = mutablePreferencesOf()

        ConfigStore.applyBuildDefaults(prefs, "http://localhost:8787", "build-secret")

        assertEquals(emptyPreferences(), prefs)
    }

    @Test
    fun acceptsHttpsWithAnOptionalPath() {
        assertEquals("https://example.test", backendUrl("https://example.test"))
        assertEquals("https://example.test/api", backendUrl(" https://example.test/api/// "))
    }

    @Test
    fun rejectsHttpEvenOnLoopback() {
        for (host in listOf("localhost", "127.0.0.1", "[::1]")) {
            val url = "http://$host:8787/api/"
            assertNull(url, backendUrl(url))
        }
    }

    @Test
    fun rejectsInvalidBackendUrls() {
        for (url in listOf(
            "", "https://", "https:///x", "https://:443", "https://a b", "https://a:99999",
            "https://u@a", "https://u:p@a", "https://a/?x", "https://a/#", "https://a\\b",
            "http://example.test", "http://localhost.example.com", "http://127.1", "http://localhost/api?q",
            "http://example.test/http://localhost/api",
        )) {
            assertNull(url, backendUrl(url))
        }
    }
}
