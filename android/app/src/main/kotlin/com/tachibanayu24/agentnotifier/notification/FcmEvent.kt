package com.tachibanayu24.agentnotifier.notification

import com.tachibanayu24.agentnotifier.data.SESSION_PREFIX
import com.tachibanayu24.agentnotifier.data.Session
import com.tachibanayu24.agentnotifier.data.httpsUrl
import com.tachibanayu24.agentnotifier.data.sessionKey

/** FCM の data メッセージを解釈した結果。Android に依存しない */
sealed interface FcmEvent {
    val sessionId: String
    val machine: String?
    val agent: String?

    // マシンの項目が無い旧形式は、更新前の通知や履歴と同じ ID で扱う
    val key: String
        get() = machine?.takeIf { SESSION_ID.matches(sessionId) }?.let { sessionKey(it, agent, sessionId) } ?: sessionId

    /** もとになった出来事が起きた時刻（ミリ秒）。順序の無い知らせでは null */
    val at: Long?

    /** 一緒に知らされた、一覧から消えたセッション。前のバージョンのバックエンドだけが付ける */
    val ended: List<String>

    /** もとになった出来事の ID。同じ出来事の再配信を見分ける。ID の無い知らせでは null */
    val eventId: String?

    /** 同じミリ秒に起きた出来事の順序。古いフックでは 0 */
    val seq: Long

    data class Notify(
        val kind: NotifyKind,
        val title: String,
        val body: String,
        /** 空文字は null にする。null ならタップで自分のアプリを開く */
        val url: String?,
        override val sessionId: String,
        /** 通知のもとになったセッションのエージェント。セッションの通知でなければ null */
        override val agent: String? = null,
        override val at: Long? = null,
        override val ended: List<String> = emptyList(),
        override val eventId: String? = null,
        override val seq: Long = 0,
        override val machine: String? = null,
    ) : FcmEvent

    data class Sync(
        override val sessionId: String,
        /** working / waiting / idle / ended。unchanged は、状態を伝えず、一覧を取り直させるだけ */
        val state: String,
        override val at: Long? = null,
        override val ended: List<String> = emptyList(),
        override val eventId: String? = null,
        override val seq: Long = 0,
        override val machine: String? = null,
        override val agent: String? = null,
    ) : FcmEvent

    companion object {
        fun parse(data: Map<String, String>): FcmEvent? {
            val sessionId = data["session_id"].orEmpty()
            val agent = data["agent"]?.takeIf { it.isNotBlank() }
            val at = data["at"]?.toLongOrNull()
            val seq = data["seq"]?.toLongOrNull() ?: 0L
            val ended = data["ended"].orEmpty().split(',').filter { it.isNotBlank() }
            val eventId = data["event_id"]?.takeIf { it.isNotBlank() }
            return when (data["type"]) {
                "notify" -> {
                    val kind = NotifyKind.entries.firstOrNull { it.wire == data["kind"] } ?: return null
                    Notify(
                        kind = kind,
                        title = data["title"].orEmpty().ifBlank { "Agent Notifier" },
                        body = data["body"].orEmpty(),
                        url = httpsUrl(data["url"]),
                        sessionId = sessionId,
                        agent = agent,
                        machine = data["machine"],
                        at = at,
                        ended = ended,
                        eventId = eventId,
                        seq = seq,
                    )
                }
                "sync" -> Sync(
                    sessionId = sessionId, machine = data["machine"], agent = agent, state = data["state"].orEmpty(),
                    at = at, ended = ended, eventId = eventId, seq = seq,
                )
                else -> null
            }
        }
    }
}

/**
 * 通知の種類。種類ごとに通知チャンネルを分け、目立たせ方（重要度、バイブレーション）を変える。
 * チャンネルの設定は作成後にアプリから変えられないので、変えるなら `channelId` ごと変える
 */
enum class NotifyKind(
    val wire: String,
    val notificationId: Int,
    val channelId: String,
    val channelName: String,
    val channelDescription: String,
    /** 画面の上に出して知らせるか */
    val urgent: Boolean,
    /** 待ち、振動、待ち、振動…のミリ秒 */
    val vibration: List<Long>,
) {
    /** 済んだもの。数が多いので、短い 1 回だけ */
    Done("done", 1, "notify", "完了", "手番の終わり、マシンの復帰", urgent = false, vibration = listOf(0, 60)),

    /** 対応が要るもの。2 回 */
    Wait("wait", 2, "wait", "確認待ち", "許可や質問で止まっている、マシンが止まった、利用枠が残り少ない", urgent = true, vibration = listOf(0, 180, 120, 180)),

    /** LLM が本人を呼んだもの。長く 3 回 */
    Help("help", 3, "help", "呼び出し", "LLM が本人を呼んでいる", urgent = true, vibration = listOf(0, 500, 200, 500, 200, 500)),
}

/** 束の見出しの通知に付ける tag の先頭。セッションの ID に使われない `:` を入れて、重ならないようにする */
const val SUMMARY_TAG = "summary:"

/**
 * 種類とエージェントごとの束。端末は、同じアプリの通知を 1 つに束ねるので、自分で束を作って分ける。
 * エージェントの無い通知（マシンの停止、利用枠）は、種類だけの束にする
 */
fun groupOf(kind: NotifyKind, agent: String?): String =
    if (agent.isNullOrBlank()) "kind:${kind.wire}" else "kind:${kind.wire}:$agent"

/** 束の見出しの識別子。tag が `SUMMARY_TAG` で始まる */
fun summaryKey(kind: NotifyKind, agent: String?): NotificationKey =
    NotificationKey(tag = SUMMARY_TAG + agent.orEmpty(), id = kind.notificationId)

fun isSummary(tag: String?): Boolean = tag?.startsWith(SUMMARY_TAG) == true

/**
 * 中身が無くなった束の見出し。見出しだけが残らないように消す。
 * `active` は、いま出ている通知の（束、識別子）。`shown` は、いま通知を出したばかりの束で、消さない
 */
fun emptySummaries(active: List<Pair<String?, NotificationKey>>, shown: Set<String> = emptySet()): List<NotificationKey> =
    active.groupBy({ it.first }, { it.second })
        .filter { (group, keys) -> group != null && group !in shown && keys.all { isSummary(it.tag) } }
        .flatMap { it.value }

/** 通知の識別子。tag にセッション、id に種類を入れ、同じセッションの同じ種類を上書きする */
data class NotificationKey(val tag: String, val id: Int)

fun notificationKey(tag: String, kind: NotifyKind): NotificationKey =
    NotificationKey(tag = tag, id = kind.notificationId)

/**
 * 出ている通知が、`at` より後の出来事で出たものか。出ていない、時刻が分からないときは false。
 * `shownAt` は、出ている通知ごとの、もとになった出来事の時刻（分からなければ null）
 */
fun isNewerThan(shownAt: Map<NotificationKey, Long?>, key: NotificationKey, at: Long?): Boolean {
    val shown = shownAt[key] ?: return false
    return at != null && shown > at
}

sealed interface NotificationAction {
    data class Show(val event: FcmEvent.Notify, val key: NotificationKey) : NotificationAction

    /**
     * 通知を消す。`notAfter` があるときは、それより後の出来事で出た通知は残す。
     * FCM は届く順を保証しないので、遅れて届いた古い知らせで、新しい確認待ちを消さないため
     */
    data class Cancel(val key: NotificationKey, val notAfter: Long? = null) : NotificationAction
}

/**
 * 受け取ったイベントに対して、通知をどう出し消しするかを決める。
 * `last` は、同じセッションに最後に反映した出来事。FCM は届く順を保証せず、同じ知らせを 2 回届けることもあるので、
 * それより前に起きた出来事と、もう反映した出来事の知らせでは、そのセッションの通知を出しも消しもしない
 * （答えたあとの確認待ちや、本人が消した通知を出し直さない）
 */
fun planNotifications(event: FcmEvent, last: LastEvent? = null): List<NotificationAction> {
    val at = event.at
    return buildList {
        // 確認待ちのまま落ちたセッションの通知を残さない
        addAll(event.ended.filter { it != event.sessionId }.map { cancelWait(it, at) })
        if (last?.covers(at, event.eventId, event.seq) == true) return@buildList
        when (event) {
            is FcmEvent.Notify -> {
                // 完了したら、同じセッションの待機は用済み。呼び出しは、本人が見るまで残す
                if (event.kind == NotifyKind.Done) add(cancelWait(event.key, at))
                add(NotificationAction.Show(event, notificationKey(event.key, event.kind)))
            }
            // unchanged は、一覧を取り直させるだけで、このセッションの状態は伝えない
            is FcmEvent.Sync -> if (event.state != "waiting" && event.state != "unchanged") add(cancelWait(event.key, at))
        }
    }
}

private fun cancelWait(tag: String, at: Long?) =
    NotificationAction.Cancel(notificationKey(tag, NotifyKind.Wait), notAfter = at)

/** セッションの ID に使われる文字だけか。`machine:`、`usage:` で始まる、セッションでない通知と見分ける */
private val SESSION_ID = Regex("[A-Za-z0-9_-]+")

/**
 * 取り直した一覧で、もう本人を待っていないと分かった `[WAIT]` と `[FAIL]` を消す。消す知らせが届かなかったときのため。
 * `shown` は、一覧を取り始める前に出ていた通知と、そのもとになった出来事の時刻。通知が出たときには、その出来事は一覧に
 * 反映されているので、あとから取った一覧のほうが新しい。取っているあいだに出た通知は、時刻が後なので消えない
 */
fun settledWaits(shown: Map<NotificationKey, Long?>, sessions: List<Session>): List<NotificationAction> {
    // 旧形式の通知からは送信元を特定できない。同じ ID の全セッションの待ちが解けてから消す
    val waiting = sessions.filter { it.hasNotice }.flatMap { listOf(it.key, it.sessionId) }.toSet()
    return shown.filter { (key, at) ->
        // 時刻の無いものは、セッションの通知ではない（テスト通知など）
        at != null && key.id == NotifyKind.Wait.notificationId && key.tag !in waiting &&
            (key.tag.startsWith(SESSION_PREFIX) || SESSION_ID.matches(key.tag))
    }.map { (key, at) -> NotificationAction.Cancel(key, notAfter = at) }
}
