package com.tachibanayu24.agentnotifier.data

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class ConfigTest {
    @Test
    fun acceptsHttpsWithAnOptionalPathAndLocalHttp() {
        assertEquals("https://example.test/api", backendUrl(" https://example.test/api/// "))
        for (host in listOf("localhost", "127.0.0.1", "[::1]")) {
            val url = "http://$host:8787/api"
            assertEquals(url, backendUrl("$url/"))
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
