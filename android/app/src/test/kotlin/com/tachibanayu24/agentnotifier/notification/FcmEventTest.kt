package com.tachibanayu24.agentnotifier.notification

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNull
import org.junit.Test

class FcmEventTest {
    @Test
    fun sameIdOnDifferentMachinesAndAgentsHasSeparateNotificationsAndClocks() {
        val data = mapOf("type" to "notify", "kind" to "wait", "session_id" to "s", "agent" to "claude", "at" to "10")
        val first = data + ("machine" to "mini:1")
        val events = listOf(first, first + ("machine" to "mini"), first + ("agent" to "codex"), first - "agent", data)
            .map { FcmEvent.parse(it)!! }
        val keys = events.map { (planNotifications(it).single() as NotificationAction.Show).key }
        assertEquals(5, keys.distinct().size)
        assertEquals(notificationKey("s", NotifyKind.Wait), keys.last())
        val times = events.fold(emptyMap<String, LastEvent>()) { previous, event -> rememberEventTime(previous, event) }
        assertEquals(5, times.size)
        val sync = FcmEvent.parse(first + mapOf("type" to "sync", "state" to "ended"))!!
        assertEquals(events.first().orderKey, sync.orderKey)
        assertEquals(listOf(NotificationAction.Cancel(keys.first(), 10L)), planNotifications(sync))
        val done = FcmEvent.parse(first + ("kind" to "done"))!!
        assertEquals(NotificationAction.Cancel(keys.first(), 10L), planNotifications(done).first())
        val help = FcmEvent.parse(first + ("kind" to "help"))!!
        assertNotEquals(sync.orderKey, help.orderKey)
        assertEquals(keys.first().tag, (planNotifications(help).single() as NotificationAction.Show).key.tag)
    }

    @Test
    fun helpAndSessionEventsHaveSeparateClocks() {
        val help = FcmEvent.Notify(NotifyKind.Help, "t", "B", null, "s1", at = 30, eventId = "b")
        val times = rememberEventTime(mapOf("s1" to LastEvent(10)), help)
        assertEquals(10L, times["s1"]?.at)
        assertEquals(30L, times["help:s1"]?.at)
        assertEquals(emptyList<NotificationAction>(), planNotifications(help.copy(at = 20, eventId = "a"), times["help:s1"]))
        assertEquals(1, planNotifications(FcmEvent.Sync("s1", "working", at = 20), times["s1"]).size)
    }

    @Test
    fun ignoresOlderWaitAndResumeWithinTheSameMillisecond() {
        val common = mapOf("session_id" to "s1", "at" to "100")
        fun wait(seq: String) = FcmEvent.parse(common + mapOf("type" to "notify", "kind" to "wait", "event_id" to "w$seq", "seq" to seq))!!
        val resume = FcmEvent.parse(common + mapOf("type" to "sync", "state" to "working", "event_id" to "r", "seq" to "10"))!!
        val answered = rememberEventTime(emptyMap(), resume)
        val last = LastEvent.parse(answered.getValue("s1").toText())
        assertEquals(emptyList<NotificationAction>(), planNotifications(wait("9"), last))
        assertEquals(1, planNotifications(wait("11"), last).size)
        val waiting = rememberEventTime(answered, wait("11"))
        assertEquals(emptyList<NotificationAction>(), planNotifications(resume, waiting["s1"]))
        assertEquals(waiting, rememberEventTime(waiting, resume))
    }

    @Test
    fun parsesNotify() {
        val event = FcmEvent.parse(
            mapOf(
                "type" to "notify",
                "kind" to "wait",
                "title" to "Factory",
                "body" to "承認を待っています",
                "url" to "https://claude.ai/code/session_1",
                "session_id" to "s1",
            ),
        )
        assertEquals(
            FcmEvent.Notify(
                kind = NotifyKind.Wait,
                title = "Factory",
                body = "承認を待っています",
                url = "https://claude.ai/code/session_1",
                sessionId = "s1",
            ),
            event,
        )
    }

    @Test
    fun notifyCarriesTheAgentOfTheSession() {
        val data = mapOf("type" to "notify", "kind" to "done", "title" to "t", "body" to "b", "url" to "", "session_id" to "s1")
        assertEquals("codex", (FcmEvent.parse(data + ("agent" to "codex")) as FcmEvent.Notify).agent)
        assertNull((FcmEvent.parse(data) as FcmEvent.Notify).agent)
        assertNull((FcmEvent.parse(data + ("agent" to "")) as FcmEvent.Notify).agent)
    }

    @Test
    fun emptyUrlBecomesNull() {
        val event = FcmEvent.parse(
            mapOf("type" to "notify", "kind" to "done", "title" to "t", "body" to "b", "url" to "", "session_id" to "s1"),
        ) as FcmEvent.Notify
        assertNull(event.url)
    }

    @Test
    fun notifyWithUnknownKindIsIgnored() {
        assertNull(FcmEvent.parse(mapOf("type" to "notify", "kind" to "other", "session_id" to "s1")))
    }

    @Test
    fun parsesSync() {
        assertEquals(
            FcmEvent.Sync(sessionId = "s1", state = "working"),
            FcmEvent.parse(mapOf("type" to "sync", "session_id" to "s1", "state" to "working")),
        )
    }

    @Test
    fun unknownTypeIsIgnored() {
        assertNull(FcmEvent.parse(mapOf("type" to "unknown")))
        assertNull(FcmEvent.parse(emptyMap()))
    }

    @Test
    fun sameSessionAndKindShareKey() {
        assertEquals(notificationKey("s1", NotifyKind.Done), notificationKey("s1", NotifyKind.Done))
    }

    @Test
    fun keyDiffersByKindAndSession() {
        assertNotEquals(notificationKey("s1", NotifyKind.Done), notificationKey("s1", NotifyKind.Wait))
        assertNotEquals(notificationKey("s1", NotifyKind.Done), notificationKey("s2", NotifyKind.Done))
    }

    @Test
    fun doneClearsWaitThenShows() {
        val done = FcmEvent.Notify(NotifyKind.Done, "t", "b", null, "s1")
        assertEquals(
            listOf(
                NotificationAction.Cancel(notificationKey("s1", NotifyKind.Wait)),
                NotificationAction.Show(done, notificationKey("s1", NotifyKind.Done)),
            ),
            planNotifications(done),
        )
    }

    @Test
    fun waitOnlyShows() {
        val wait = FcmEvent.Notify(NotifyKind.Wait, "t", "b", null, "s1")
        assertEquals(
            listOf(NotificationAction.Show(wait, notificationKey("s1", NotifyKind.Wait))),
            planNotifications(wait),
        )
    }

    @Test
    fun syncOutOfWaitingClearsWait() {
        for (state in listOf("working", "idle", "ended")) {
            assertEquals(
                state,
                listOf(NotificationAction.Cancel(notificationKey("s1", NotifyKind.Wait))),
                planNotifications(FcmEvent.Sync("s1", state)),
            )
        }
    }

    @Test
    fun syncWhileWaitingKeepsWait() {
        assertEquals(emptyList<NotificationAction>(), planNotifications(FcmEvent.Sync("s1", "waiting")))
    }

    @Test
    fun helpOnlyShows() {
        val help = FcmEvent.Notify(NotifyKind.Help, "t", "b", null, "s1")
        assertEquals(
            listOf(NotificationAction.Show(help, notificationKey("s1", NotifyKind.Help))),
            planNotifications(help),
        )
    }

    @Test
    fun parsesHelp() {
        val event = FcmEvent.parse(mapOf("type" to "notify", "kind" to "help", "title" to "t", "body" to "b", "session_id" to "s1"))
        assertEquals(NotifyKind.Help, (event as FcmEvent.Notify).kind)
    }

    @Test
    fun doneAndSyncKeepHelp() {
        val help = notificationKey("s1", NotifyKind.Help)
        val actions = planNotifications(FcmEvent.Notify(NotifyKind.Done, "t", "b", null, "s1")) +
            planNotifications(FcmEvent.Sync("s1", "idle"))
        assertEquals(emptyList<NotificationAction>(), actions.filter { it is NotificationAction.Cancel && it.key == help })
    }

    @Test
    fun eachKindHasItsOwnChannelAndVibration() {
        val kinds = NotifyKind.entries
        assertEquals(kinds.size, kinds.map { it.channelId }.toSet().size)
        assertEquals(kinds.size, kinds.map { it.vibration }.toSet().size)
        // 完了は、これまでのチャンネルのまま。本人が端末で変えた設定を引き継ぐ
        assertEquals("notify", NotifyKind.Done.channelId)
        // 目立たせるものほど、長く震える
        val total = { k: NotifyKind -> k.vibration.sum() }
        assert(total(NotifyKind.Done) < total(NotifyKind.Wait) && total(NotifyKind.Wait) < total(NotifyKind.Help))
    }

    @Test
    fun eachKindAndAgentHasItsOwnGroup() {
        val pairs = NotifyKind.entries.flatMap { kind -> listOf(null, "claude", "codex").map { kind to it } }
        assertEquals(pairs.size, pairs.map { (kind, agent) -> groupOf(kind, agent) }.toSet().size)
        assertEquals(pairs.size, pairs.map { (kind, agent) -> summaryKey(kind, agent) }.toSet().size)
        assert(pairs.all { (kind, agent) -> isSummary(summaryKey(kind, agent).tag) })
        // セッションの通知を、見出しと取り違えない
        assert(!isSummary("0f3c9e3a-session"))
        assert(!isSummary("summary"))
        assertEquals(groupOf(NotifyKind.Wait, null), groupOf(NotifyKind.Wait, ""))
    }

    @Test
    fun summaryOfGroupWithoutChildrenIsRemoved() {
        val waitCodex = summaryKey(NotifyKind.Wait, "codex")
        val active = listOf(
            // Codex の確認待ちは、見出しだけが残っている
            groupOf(NotifyKind.Wait, "codex") to waitCodex,
            // Claude Code の確認待ちは、中身がある
            groupOf(NotifyKind.Wait, "claude") to summaryKey(NotifyKind.Wait, "claude"),
            groupOf(NotifyKind.Wait, "claude") to notificationKey("s1", NotifyKind.Wait),
            null to NotificationKey("other", 9),
        )
        assertEquals(listOf(waitCodex), emptySummaries(active))
        // いま通知を出したばかりの束は、中身がまだ一覧に入っていなくても、見出しを消さない
        assertEquals(emptyList<NotificationKey>(), emptySummaries(active, shown = setOf(groupOf(NotifyKind.Wait, "codex"))))
        assertEquals(emptyList<NotificationKey>(), emptySummaries(emptyList()))
    }

    @Test
    fun onlyHttpsUrlIsOpened() {
        val data = mapOf("type" to "notify", "kind" to "done", "title" to "t", "body" to "b", "session_id" to "s1")
        for (url in listOf("http://example.test/", "intent://x#Intent;end", "file:///sdcard/x", "https://a b")) {
            assertNull(url, (FcmEvent.parse(data + ("url" to url)) as FcmEvent.Notify).url)
        }
        assertEquals("https://claude.ai/code/session_1", (FcmEvent.parse(data + ("url" to "https://claude.ai/code/session_1")) as FcmEvent.Notify).url)
    }

    @Test
    fun parsesTimeAndEndedSessions() {
        val sync = FcmEvent.parse(mapOf("type" to "sync", "session_id" to "s1", "state" to "idle", "at" to "1700", "ended" to "a,b")) as FcmEvent.Sync
        assertEquals(1700L, sync.at)
        assertEquals(listOf("a", "b"), sync.ended)
        val bare = FcmEvent.parse(mapOf("type" to "sync", "session_id" to "s1", "state" to "idle")) as FcmEvent.Sync
        assertNull(bare.at)
        assertEquals(emptyList<String>(), bare.ended)
    }

    @Test
    fun cancelCarriesTheTimeSoThatALateMessageDoesNotClearANewerWait() {
        // 承認のあとの再開（通常の優先度で遅れる）が、次の確認待ちより後に届いても、その確認待ちを消さないように時刻を渡す
        assertEquals(
            listOf(NotificationAction.Cancel(notificationKey("s1", NotifyKind.Wait), notAfter = 1700L)),
            planNotifications(FcmEvent.Sync("s1", "working", at = 1700L)),
        )
        val done = FcmEvent.Notify(NotifyKind.Done, "t", "b", null, "s1", at = 1800L)
        assertEquals(NotificationAction.Cancel(notificationKey("s1", NotifyKind.Wait), notAfter = 1800L), planNotifications(done).first())
    }

    @Test
    fun endedSessionsLoseTheirWaitNotification() {
        assertEquals(
            listOf(
                NotificationAction.Cancel(notificationKey("dead", NotifyKind.Wait), notAfter = 5L),
                NotificationAction.Cancel(notificationKey("s1", NotifyKind.Wait), notAfter = 5L),
            ),
            planNotifications(FcmEvent.Sync("s1", "idle", at = 5L, ended = listOf("dead", "s1"))),
        )
        // 確認待ちの通知に付いてきたときも、落ちたセッションの通知を消してから出す
        val wait = FcmEvent.Notify(NotifyKind.Wait, "t", "b", null, "s1", at = 5L, ended = listOf("dead"))
        assertEquals(
            listOf(
                NotificationAction.Cancel(notificationKey("dead", NotifyKind.Wait), notAfter = 5L),
                NotificationAction.Show(wait, notificationKey("s1", NotifyKind.Wait)),
            ),
            planNotifications(wait),
        )
    }

    @Test
    fun staleMessageNeitherShowsNorClearsItsSession() {
        // 再開の知らせ（at=20）のあとに、その前の確認待ち（at=10）が届いても、答えたあとの通知を出し直さない
        val wait = FcmEvent.Notify(NotifyKind.Wait, "t", "b", null, "s1", at = 10L, ended = listOf("dead"))
        assertEquals(
            listOf(NotificationAction.Cancel(notificationKey("dead", NotifyKind.Wait), notAfter = 10L)),
            planNotifications(wait, LastEvent(20L)),
        )
        assertEquals(emptyList<NotificationAction>(), planNotifications(FcmEvent.Sync("s1", "idle", at = 10L), LastEvent(20L)))
        // 同じ時刻の別の出来事と、時刻の無い知らせ（呼び出しなど）は反映する
        assertEquals(1, planNotifications(wait.copy(at = 20L, ended = emptyList()), LastEvent(20L)).size)
        assertEquals(1, planNotifications(wait.copy(at = null, ended = emptyList()), LastEvent(20L)).size)
    }

    @Test
    fun lateMachineDownIsNotShownAfterUp() {
        val data = mapOf("type" to "notify", "body" to "b", "url" to "", "session_id" to "machine:mini")
        val down = FcmEvent.parse(data + mapOf("kind" to "wait", "title" to "[DOWN] mini", "at" to "10")) as FcmEvent.Notify
        val up = FcmEvent.parse(data + mapOf("kind" to "done", "title" to "[UP] mini", "at" to "20")) as FcmEvent.Notify
        // 復帰（at=20）のあとに、その前の途絶え（at=10）が届いても出さない
        val times = rememberEventTime(emptyMap(), up)
        assertEquals(emptyList<NotificationAction>(), planNotifications(down, times["machine:mini"]))
        // もう一度途絶えたあとに、送り直された前の復帰が届いても、新しい途絶えを消さない
        val again = down.copy(at = 30L)
        assertEquals(1, planNotifications(again, times["machine:mini"]).size)
        assertEquals(emptyList<NotificationAction>(), planNotifications(up, rememberEventTime(times, again)["machine:mini"]))
    }

    @Test
    fun unchangedSyncOnlyClearsEndedSessions() {
        assertEquals(
            listOf(NotificationAction.Cancel(notificationKey("dead", NotifyKind.Wait), notAfter = 5L)),
            planNotifications(FcmEvent.Sync("s1", "unchanged", at = 5L, ended = listOf("dead"))),
        )
    }

    @Test
    fun remembersTheLatestTimePerSession() {
        var times = rememberEventTime(emptyMap(), FcmEvent.Sync("s1", "working", at = 20L, ended = listOf("dead")))
        assertEquals(mapOf("s1" to LastEvent(20L), "dead" to LastEvent(20L)), times)
        times = rememberEventTime(times, FcmEvent.Sync("s1", "idle", at = 10L))
        assertEquals(20L, times["s1"]?.at)
        assertEquals(times, rememberEventTime(times, FcmEvent.Sync("s2", "idle")))
        // 上限を超えたら、古いものから忘れる
        times = rememberEventTime(times, FcmEvent.Sync("s3", "idle", at = 30L), limit = 2)
        assertEquals(setOf("s3"), times.keys - setOf("s1", "dead"))
        assertEquals(2, times.size)
    }

    @Test
    fun redeliveredEventIsIgnored() {
        val data = mapOf("type" to "notify", "kind" to "wait", "title" to "t", "body" to "b", "url" to "", "session_id" to "s1", "at" to "20")
        val wait = FcmEvent.parse(data + ("event_id" to "a")) as FcmEvent.Notify
        assertEquals("a", wait.eventId)
        assertNull((FcmEvent.parse(data) as FcmEvent.Notify).eventId)
        var last = rememberEventTime(emptyMap(), wait)
        // FCM が受け付けたあとに応答だけが失われると、同じ出来事がもう一度届く。本人が消した通知を出し直さない
        assertEquals(emptyList<NotificationAction>(), planNotifications(wait, last["s1"]))
        // 同じミリ秒の別の出来事は反映する。そのあとに前の出来事が届いても、反映しない
        val sync = FcmEvent.parse(mapOf("type" to "sync", "session_id" to "s1", "state" to "working", "at" to "20", "event_id" to "b"))!!
        assertEquals(1, planNotifications(sync, last["s1"]).size)
        last = rememberEventTime(last, sync)
        assertEquals(LastEvent(20L, setOf("a", "b")), last["s1"])
        assertEquals(emptyList<NotificationAction>(), planNotifications(wait, last["s1"]))
        // 時刻が進んだら、前の時刻の ID は要らない
        assertEquals(LastEvent(30L, setOf("c")), rememberEventTime(last, wait.copy(at = 30L, eventId = "c"))["s1"])
    }

    @Test
    fun lastEventSurvivesStorage() {
        for (last in listOf(LastEvent(20L), LastEvent(20L, setOf("a", "b,c")))) assertEquals(last, LastEvent.parse(last.toText()))
        // 前のバージョンのアプリは、時刻だけを数値で残していた
        assertEquals(LastEvent(20L), LastEvent.parse(20L))
        assertNull(LastEvent.parse("broken"))
        assertNull(LastEvent.parse(null))
    }
}
