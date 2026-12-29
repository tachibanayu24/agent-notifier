package com.tachibanayu24.agentnotifier.notification

import com.tachibanayu24.agentnotifier.data.httpsUrl

/** FCM の data メッセージを解釈した結果。Android に依存しない */
sealed interface FcmEvent {
    data class Notify(
        val kind: NotifyKind,
        val title: String,
        val body: String,
        /** 空文字は null にする。null ならタップで自分のアプリを開く */
        val url: String?,
        val sessionId: String,
        /** 通知のもとになったセッションのエージェント。セッションの通知でなければ null */
        val agent: String? = null,
        /** もとになった出来事が起きた時刻（ミリ秒）。セッションとマシンの停止、復帰の通知に付く。順序の無い通知では null */
        val at: Long? = null,
        /** この出来事で一覧から消えた、ほかのセッション */
        val ended: List<String> = emptyList(),
    ) : FcmEvent

    data class Sync(
        val sessionId: String,
        /** working / waiting / idle / ended。unchanged は、状態を伝えず、消えたセッション（ended）だけを伝える */
        val state: String,
        val at: Long? = null,
        val ended: List<String> = emptyList(),
    ) : FcmEvent

    companion object {
        fun parse(data: Map<String, String>): FcmEvent? {
            val sessionId = data["session_id"].orEmpty()
            val at = data["at"]?.toLongOrNull()
            val ended = data["ended"].orEmpty().split(',').filter { it.isNotBlank() }
            return when (data["type"]) {
                "notify" -> {
                    val kind = NotifyKind.entries.firstOrNull { it.wire == data["kind"] } ?: return null
                    Notify(
                        kind = kind,
                        title = data["title"].orEmpty().ifBlank { "agent-notifier" },
                        body = data["body"].orEmpty(),
                        url = httpsUrl(data["url"]),
                        sessionId = sessionId,
                        agent = data["agent"]?.takeIf { it.isNotBlank() },
                        at = at,
                        ended = ended,
                    )
                }
                "sync" -> Sync(sessionId = sessionId, state = data["state"].orEmpty(), at = at, ended = ended)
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

/** 束の見出しの通知に付ける tag。セッションの ID と重ならない値にする */
const val SUMMARY_TAG = "summary"

/**
 * 種類とエージェントごとの束。端末は、同じアプリの通知を 1 つに束ねるので、自分で束を作って分ける。
 * エージェントの無い通知（マシンの停止、利用枠）は、種類だけの束にする
 */
fun groupOf(kind: NotifyKind, agent: String?): String =
    if (agent.isNullOrBlank()) "kind:${kind.wire}" else "kind:${kind.wire}:$agent"

/** 束の見出しの識別子。tag が `SUMMARY_TAG` で始まる */
fun summaryKey(kind: NotifyKind, agent: String?): NotificationKey =
    NotificationKey(tag = if (agent.isNullOrBlank()) SUMMARY_TAG else "$SUMMARY_TAG:$agent", id = kind.notificationId)

fun isSummary(tag: String?): Boolean = tag == SUMMARY_TAG || tag?.startsWith("$SUMMARY_TAG:") == true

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

fun notificationKey(sessionId: String, kind: NotifyKind): NotificationKey =
    NotificationKey(tag = sessionId, id = kind.notificationId)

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
 * `lastAt` は、同じセッションで最後に反映した出来事の時刻。FCM は届く順を保証しないので、
 * それより前に起きた出来事の知らせでは、そのセッションの通知を出しも消しもしない（答えたあとの確認待ちを出し直さない）
 */
fun planNotifications(event: FcmEvent, lastAt: Long? = null): List<NotificationAction> {
    val (sessionId, at, ended) = when (event) {
        is FcmEvent.Notify -> Triple(event.sessionId, event.at, event.ended)
        is FcmEvent.Sync -> Triple(event.sessionId, event.at, event.ended)
    }
    val stale = at != null && lastAt != null && at < lastAt
    return buildList {
        // 確認待ちのまま落ちたセッションの通知を残さない
        addAll(ended.filter { it != sessionId }.map { cancelWait(it, at) })
        if (stale) return@buildList
        when (event) {
            is FcmEvent.Notify -> {
                // 完了したら、同じセッションの待機は用済み。呼び出しは、本人が見るまで残す
                if (event.kind == NotifyKind.Done) add(cancelWait(sessionId, at))
                add(NotificationAction.Show(event, notificationKey(sessionId, event.kind)))
            }
            // unchanged は、反映されなかった出来事に付いてきた、消えたセッションの知らせ
            is FcmEvent.Sync -> if (event.state != "waiting" && event.state != "unchanged") add(cancelWait(sessionId, at))
        }
    }
}

private fun cancelWait(sessionId: String, at: Long?) =
    NotificationAction.Cancel(notificationKey(sessionId, NotifyKind.Wait), notAfter = at)
