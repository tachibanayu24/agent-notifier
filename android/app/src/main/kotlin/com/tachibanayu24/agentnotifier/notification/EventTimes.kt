package com.tachibanayu24.agentnotifier.notification

import android.content.Context

// 呼び出しは同じセッションの確認待ちと別々に残るので、どちらが先に届いても互いを古いものにしない
internal val FcmEvent.orderKey: String
    get() = if (this is FcmEvent.Notify && kind == NotifyKind.Help) "help:$key" else key

/** セッション、呼び出し、利用枠、マシンを合わせて覚えておくキーの数。これを超えたら古いものから忘れる */
const val EVENT_TIMES_LIMIT = 200

/**
 * セッションに最後に反映した出来事。`at` は起きた時刻、`ids` は、その時刻に反映した出来事の ID。
 * それより前の出来事は時刻で分かるので、ID は同じ時刻のものだけを覚える
 */
data class LastEvent(val at: Long, val ids: Set<String> = emptySet(), val seq: Long = 0) {
    /** もう反映したか、もっと新しい出来事を反映したので、反映しない出来事か。時刻の無い知らせは、いつも反映する */
    fun covers(at: Long?, id: String?, seq: Long = 0): Boolean =
        at != null && (at < this.at || (at == this.at && (seq < this.seq || id in ids)))

    fun toText(): String = (listOf("$at:$seq") + ids).joinToString("\n")

    companion object {
        /** 端末に残した値を読む。前のバージョンのアプリは、時刻だけを数値で残していた */
        fun parse(value: Any?): LastEvent? = when (value) {
            is Long -> LastEvent(value)
            is String -> value.split('\n').let { parts ->
                val seq = parts[0].substringAfter(':', "0").toLongOrNull() ?: return@let null
                parts[0].substringBefore(':').toLongOrNull()?.let { LastEvent(it, parts.drop(1).toSet(), seq) }
            }
            else -> null
        }
    }
}

/**
 * 受け取った知らせを反映したあとの、セッションごとの「最後に反映した出来事」。
 * 一覧から消えたセッションは、終わったあとに古い知らせが届いても出さないように、時刻を残す。
 */
fun rememberEventTime(times: Map<String, LastEvent>, event: FcmEvent, limit: Int = EVENT_TIMES_LIMIT): Map<String, LastEvent> {
    val at = event.at ?: return times
    val next = times.toMutableMap()
    fun put(id: String, eventId: String?, seq: Long) {
        if (id.isBlank()) return
        val last = next[id]
        val ids = setOfNotNull(eventId)
        next[id] = when {
            last == null || at > last.at -> LastEvent(at, ids, seq)
            at == last.at && seq >= last.seq -> last.copy(ids = last.ids + ids, seq = seq)
            else -> last
        }
    }
    event.ended.filter { it != event.sessionId }.forEach { put(it, null, 0) }
    put(event.orderKey, event.eventId, event.seq)
    return next.entries.sortedByDescending { it.value.at }.take(limit).associate { it.key to it.value }
}

/**
 * セッションごとの、最後に反映した出来事を端末に残す。FCM は届く順を保証せず、同じ知らせを 2 回届けることもあるので、
 * 古い知らせと再配信を見分けるのに使う
 */
object EventTimes {
    private const val PREFS = "event_times"

    private fun prefs(context: Context) = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE)

    fun of(context: Context, event: FcmEvent): LastEvent? = LastEvent.parse(prefs(context).all[event.orderKey])

    fun remember(context: Context, event: FcmEvent) {
        val prefs = prefs(context)
        val before = prefs.all.mapNotNull { (k, v) -> LastEvent.parse(v)?.let { k to it } }.toMap()
        val after = rememberEventTime(before, event)
        if (after == before) return
        prefs.edit().apply {
            (before.keys - after.keys).forEach(::remove)
            after.forEach { (k, v) -> putString(k, v.toText()) }
        }.apply()
    }
}
