package com.tachibanayu24.agentnotifier.notification

import com.tachibanayu24.agentnotifier.data.Session
import com.tachibanayu24.agentnotifier.data.SessionState
import org.junit.Assert.assertEquals
import org.junit.Test

class SettledWaitsTest {
    @Test
    fun onlyTheMatchingWaitAndAmbiguousLegacyWaitStay() {
        fun key(machine: String, agent: String): NotificationKey {
            val event = FcmEvent.parse(mapOf("type" to "notify", "kind" to "wait", "session_id" to "s", "machine" to machine, "agent" to agent))!!
            return (planNotifications(event).single() as NotificationAction.Show).key
        }
        val shown = listOf(key("m", "claude"), key("m", "codex"), key("n", "claude"), wait("s")).associateWith { 10L }
        val active = session("s", SessionState.Waiting).copy(agent = "claude")
        assertEquals(
            listOf(NotificationAction.Cancel(key("m", "codex"), 10L), NotificationAction.Cancel(key("n", "claude"), 10L)),
            settledWaits(shown, listOf(active, active.copy(machine = "n", notice = false))),
        )
        assertEquals(4, settledWaits(shown, emptyList()).size)
    }

    private fun wait(tag: String) = notificationKey(tag, NotifyKind.Wait)
    private fun session(id: String, state: SessionState, notice: Boolean? = null) =
        Session(sessionId = id, machine = "m", cwd = "/x", state = state, since = 1L, notice = notice)

    @Test
    fun waitsOfSessionsThatNoLongerWaitAreCleared() {
        val shown = mapOf<NotificationKey, Long?>(wait("waiting") to 10L, wait("failed") to 10L, wait("answered") to 11L, wait("gone") to 12L)
        val sessions = listOf(
            session("waiting", SessionState.Waiting, notice = true),
            // [FAIL] は、待機に戻っても、本人が見るまで残す
            session("failed", SessionState.Idle, notice = true),
            session("answered", SessionState.Idle, notice = false),
        )
        assertEquals(
            // 一覧を取っているあいだに出た、新しい確認待ちは消さない
            listOf(NotificationAction.Cancel(wait("answered"), notAfter = 11L), NotificationAction.Cancel(wait("gone"), notAfter = 12L)),
            settledWaits(shown, sessions),
        )
    }

    @Test
    fun otherNotificationsAreKept() {
        val shown = mapOf<NotificationKey, Long?>(
            wait("machine:mini") to 10L,
            wait("usage:claude:5h") to null,
            // 設定の画面のテスト通知
            wait("test") to null,
            summaryKey(NotifyKind.Wait, "claude") to null,
            notificationKey("s1", NotifyKind.Done) to 10L,
            notificationKey("s1", NotifyKind.Help) to null,
        )
        assertEquals(emptyList<NotificationAction>(), settledWaits(shown, emptyList()))
    }

    @Test
    fun olderBackendTellsOnlyThatWorkingSessionsDoNotWait() {
        val shown = mapOf<NotificationKey, Long?>(wait("working") to 10L, wait("idle") to 10L, wait("waiting") to 10L)
        val sessions = listOf(session("working", SessionState.Working), session("idle", SessionState.Idle), session("waiting", SessionState.Waiting))
        assertEquals(listOf(NotificationAction.Cancel(wait("working"), notAfter = 10L)), settledWaits(shown, sessions))
    }
}
