package com.tachibanayu24.agentnotifier.widget

import com.tachibanayu24.agentnotifier.data.SessionState
import com.tachibanayu24.agentnotifier.data.SessionsResponse
import com.tachibanayu24.agentnotifier.data.httpsUrl
import kotlinx.serialization.Serializable

/** ウィジェットに保存する内容。同期した時点で文言まで決めておく */
@Serializable
data class WidgetState(
    val rows: List<WidgetRow> = emptyList(),
    val lastSyncMs: Long = 0L,
)

@Serializable
data class WidgetRow(
    val sessionId: String,
    val state: SessionState,
    /** ワークスペース名。無ければ cwd の最後のディレクトリ名 */
    val title: String,
    /** セッション名。無ければ出さない */
    val name: String?,
    /** マシンが 2 種類以上あるときだけ入る。題の前に、ラベルとして出す */
    val machine: String?,
    val elapsed: String,
    val url: String?,
    /** エージェントの名前。印は `agentMark` で決める */
    val agent: String? = null,
    /** マシンのラベルの色（ARGB）。マシンが色を送っていなければ null */
    val machineColor: Long? = null,
    /** マシン名を表示しないときも識別に使う。更新前の保存内容には ID しかない */
    val sessionKey: String = sessionId,
)

/** ラベルに出すマシンの名前の長さの上限。長い名前が、題の幅を使い切らないようにする */
const val MACHINE_LABEL_MAX = 8

/** ラベルに出すマシンの名前。長ければ、末尾を省く */
fun machineLabel(name: String): String =
    if (name.codePointCount(0, name.length) <= MACHINE_LABEL_MAX) name
    else name.substring(0, name.offsetByCodePoints(0, MACHINE_LABEL_MAX - 1)) + "…"

/** 地の色（ARGB）が明るいか。ラベルの文字を、暗い色と明るい色のどちらにするかを決める（相対輝度で見る） */
fun isLight(argb: Long): Boolean {
    fun channel(shift: Int): Double {
        val c = ((argb shr shift) and 0xFF) / 255.0
        return if (c <= 0.04045) c / 12.92 else Math.pow((c + 0.055) / 1.055, 2.4)
    }
    return 0.2126 * channel(16) + 0.7152 * channel(8) + 0.0722 * channel(0) > 0.18
}

/** `#rrggbb` を、不透明な ARGB の値に直す。形が違えば null */
fun parseRgb(hex: String?): Long? {
    if (hex == null || !Regex("#[0-9a-fA-F]{6}").matches(hex)) return null
    return 0xFF000000L or hex.drop(1).toLong(16)
}

/** 経過時間を `now`、`3m`、`2h`、`1d` のように粗く出す */
fun formatElapsed(elapsedMs: Long): String {
    val minutes = elapsedMs / 60_000
    val hours = minutes / 60
    val days = hours / 24
    return when {
        elapsedMs < 90_000 -> "now"
        hours < 1 -> "${minutes}m"
        days < 2 -> "${hours}h"
        else -> "${days}d"
    }
}

/** 経過時間は backend の `now` を基準にし、端末の時計のずれを持ち込まない */
fun buildWidgetRows(res: SessionsResponse): List<WidgetRow> {
    val showMachine = res.sessions.map { it.machine }.distinct().size >= 2
    return res.sessions.map { s ->
        WidgetRow(
            sessionId = s.sessionId,
            sessionKey = s.key,
            state = s.state,
            agent = s.agent?.takeIf { it.isNotBlank() },
            title = s.workspace?.takeIf { it.isNotBlank() } ?: lastDirName(s.cwd),
            name = s.name?.takeIf { it.isNotBlank() },
            machine = s.machine.takeIf { showMachine && it.isNotEmpty() },
            machineColor = parseRgb(s.machineColor).takeIf { showMachine },
            elapsed = formatElapsed(res.now - s.since),
            url = httpsUrl(s.url),
        )
    }
}

private fun lastDirName(cwd: String): String =
    cwd.trimEnd('/').substringAfterLast('/').ifEmpty { cwd }

/** 状態ごとの件数。見出しに出す */
data class StateSummary(val working: Int, val waiting: Int, val idle: Int)

fun summarize(rows: List<WidgetRow>) = StateSummary(
    working = rows.count { it.state == SessionState.Working },
    waiting = rows.count { it.state == SessionState.Waiting },
    idle = rows.count { it.state == SessionState.Idle },
)

/** 行の先頭に出す札。等幅で縦がそろうように 4 文字にする */
fun stateLabel(state: SessionState): String = when (state) {
    SessionState.Working -> "RUN "
    SessionState.Waiting -> "WAIT"
    SessionState.Idle -> "IDLE"
}

fun formatClock(hour: Int, minute: Int): String = "%02d:%02d".format(hour, minute)

/** 最後に同期した時刻。まだ同期していなければ `--:--` */
fun formatSyncTime(lastSyncMs: Long): String {
    if (lastSyncMs <= 0L) return "--:--"
    val at = java.time.Instant.ofEpochMilli(lastSyncMs).atZone(java.time.ZoneId.systemDefault())
    return formatClock(at.hour, at.minute)
}

