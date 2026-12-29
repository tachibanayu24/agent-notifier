package com.tachibanayu24.agentnotifier.notification

import android.content.Context

/** 覚えておくセッションの数。これを超えたら、古いものから忘れる */
const val EVENT_TIMES_LIMIT = 200

/**
 * 受け取った知らせを反映したあとの、セッションごとの「最後に反映した出来事の時刻」。
 * 一覧から消えたセッションは、終わったあとに古い知らせが届いても出さないように、時刻を残す。
 */
fun rememberEventTime(times: Map<String, Long>, event: FcmEvent, limit: Int = EVENT_TIMES_LIMIT): Map<String, Long> {
    val (sessionId, at, ended) = when (event) {
        is FcmEvent.Notify -> Triple(event.sessionId, event.at, event.ended)
        is FcmEvent.Sync -> Triple(event.sessionId, event.at, event.ended)
    }
    if (at == null) return times
    val next = times.toMutableMap()
    for (id in ended + sessionId) if (id.isNotBlank()) next[id] = maxOf(next[id] ?: 0L, at)
    return next.entries.sortedByDescending { it.value }.take(limit).associate { it.key to it.value }
}

/** セッションごとの、最後に反映した出来事の時刻を端末に残す。FCM は届く順を保証しないので、古い知らせを見分けるのに使う */
object EventTimes {
    private const val PREFS = "event_times"

    private fun prefs(context: Context) = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE)

    fun of(context: Context, sessionId: String): Long? =
        prefs(context).getLong(sessionId, 0L).takeIf { it > 0L }

    fun remember(context: Context, event: FcmEvent) {
        val prefs = prefs(context)
        val before = prefs.all.mapNotNull { (k, v) -> (v as? Long)?.let { k to it } }.toMap()
        val after = rememberEventTime(before, event)
        if (after == before) return
        prefs.edit().apply {
            (before.keys - after.keys).forEach(::remove)
            after.forEach { (k, v) -> putLong(k, v) }
        }.apply()
    }
}
