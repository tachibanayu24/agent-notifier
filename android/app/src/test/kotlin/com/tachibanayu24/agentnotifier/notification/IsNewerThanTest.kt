package com.tachibanayu24.agentnotifier.notification

import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class IsNewerThanTest {
    private val wait = notificationKey("s1", NotifyKind.Wait)

    @Test
    fun notificationOfALaterEventIsKept() {
        // 確認待ち（at=30）が出たあとに、その前の再開（at=20）が遅れて届いた
        assertTrue(isNewerThan(mapOf(wait to 30L), wait, at = 20L))
    }

    @Test
    fun notificationOfTheSameOrAnEarlierEventIsCleared() {
        assertFalse(isNewerThan(mapOf(wait to 20L), wait, at = 20L))
        assertFalse(isNewerThan(mapOf(wait to 10L), wait, at = 20L))
    }

    @Test
    fun unknownTimesDoNotKeepTheNotification() {
        assertFalse(isNewerThan(mapOf(wait to null), wait, at = 20L))
        assertFalse(isNewerThan(mapOf(wait to 30L), wait, at = null))
    }

    @Test
    fun otherNotificationsDoNotMatter() {
        assertFalse(isNewerThan(emptyMap(), wait, at = 20L))
        val others = mapOf<NotificationKey, Long?>(
            notificationKey("s2", NotifyKind.Wait) to 30L,
            notificationKey("s1", NotifyKind.Help) to 30L,
        )
        assertFalse(isNewerThan(others, wait, at = 20L))
    }
}
