package com.tachibanayu24.agentnotifier.ui

import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class DashboardRefreshTest {
    @Test
    fun manualRefreshReplacesPollingAndIgnoresItsLateResult() = runBlocking {
        val refresh = DashboardRefresh()
        val poll = CompletableDeferred<String>()
        val manual = CompletableDeferred<String>()
        val shown = mutableListOf<String>()
        val first = launch(start = CoroutineStart.UNDISPATCHED) {
            refresh.run(false, { poll.await() }) { shown.add(it) }
        }
        val second = launch(start = CoroutineStart.UNDISPATCHED) {
            refresh.run(true, { manual.await() }) { shown.add(it) }
        }
        refresh.run(false, { "poll" }) { shown.add(it) }
        poll.complete("old")
        first.join()
        assertTrue(shown.isEmpty())
        manual.complete("new")
        second.join()
        assertEquals(listOf("new"), shown)
    }
}
