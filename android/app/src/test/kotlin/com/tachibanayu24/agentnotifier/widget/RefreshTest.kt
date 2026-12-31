package com.tachibanayu24.agentnotifier.widget

import androidx.glance.GlanceId
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class RefreshTest {
    @Test
    fun slowSyncCannotOverwriteTheFollowingSync() = runBlocking {
        val slow = CompletableDeferred<Unit>()
        val saved = mutableListOf<String>()
        val first = launch(start = CoroutineStart.UNDISPATCHED) {
            syncInOrder {
                slow.await()
                saved.add("old")
            }
        }
        val second = launch(start = CoroutineStart.UNDISPATCHED) {
            syncInOrder { saved.add("new") }
        }
        slow.complete(Unit)
        first.join()
        second.join()
        assertEquals(listOf("old", "new"), saved)
    }

    @Test
    fun indicatorLastsUntilBothTapsFinish() = runBlocking {
        val id = object : GlanceId {}
        val other = object : GlanceId {}
        val first = CompletableDeferred<Unit>()
        val second = CompletableDeferred<Unit>()
        val a = launch(start = CoroutineStart.UNDISPATCHED) { refreshing(id, {}) { first.await() } }
        val b = launch(start = CoroutineStart.UNDISPATCHED) { refreshing(id, {}) { second.await() } }
        first.complete(Unit)
        a.join()
        assertTrue(isRefreshing(id))
        assertFalse(isRefreshing(other))
        second.complete(Unit)
        b.join()
        assertFalse(isRefreshing(id))
    }

    @Test
    fun failedRedrawDoesNotLeaveTheIndicatorOn() = runBlocking {
        val id = object : GlanceId {}
        val result = runCatching { refreshing(id, { error("redraw") }) {} }
        assertTrue(result.isFailure)
        assertFalse(isRefreshing(id))
    }
}
