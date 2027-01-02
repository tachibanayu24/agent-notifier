package com.tachibanayu24.agentnotifier.widget

import com.tachibanayu24.agentnotifier.data.UsageResponse
import com.tachibanayu24.agentnotifier.data.UsageWindow
import java.math.RoundingMode
import kotlinx.serialization.Serializable
import kotlin.math.round

/** 利用枠のウィジェットに保存する内容。同期した時点で文言まで決めておく */
@Serializable
data class UsageState(
    val accounts: List<UsageAccountRow> = emptyList(),
    val lastSyncMs: Long = 0L,
)

@Serializable
data class UsageAccountRow(
    /** 契約の名前（大文字） */
    val title: String,
    val plan: String?,
    val windows: List<UsageWindowRow>,
    /** 数字をそのまま信じてはいけないときの一言。集めたマシンが言ってきた事情か、数字の古さ */
    val caution: String? = null,
) {
    // 保存する内容を増やさずに、名前から決める。前のバージョンが保存した内容でも、同じように出せる
    /** 契約のエージェント（`claude`、`codex`、`agy`）。ロゴを決める。分からなければ null */
    val agent: String? get() = usageAgent(title.lowercase())

    /** ロゴに添える名前。ロゴだけで契約が分かるときは null */
    val label: String? get() = usageLabel(title.lowercase())
}

/** Glance の Column に入る子は 10 個まで。契約が持つ最大 12 枠を省略せずに並べる */
internal fun UsageAccountRow.windowColumns() = windows.chunked(10)

/** 契約の名前の始まりと、エージェントの対応。`claude-work` のように、名前の後ろに区別が付くことがある */
private val USAGE_AGENTS = listOf("claude" to "claude", "codex" to "codex", "antigravity" to "agy")

/** 契約の名前から、エージェントを決める。知らない名前は null */
fun usageAgent(name: String): String? =
    USAGE_AGENTS.firstOrNull { (prefix, _) -> name == prefix || name.startsWith("$prefix-") }?.second

/** ロゴに添える名前。エージェントの名前そのものなら出さず、区別が付いていればそれだけを出す。知らない契約は、名前をそのまま出す */
fun usageLabel(name: String): String? {
    val prefix = USAGE_AGENTS.firstOrNull { (prefix, _) -> name == prefix || name.startsWith("$prefix-") }?.first ?: return name.uppercase()
    return name.removePrefix(prefix).removePrefix("-").ifEmpty { null }
}

/** 横に並べる契約の数。これを超えたら、次の段に並べる */
const val USAGE_COLUMNS = 3

/** ゲージの升の数。端末の画面のメーターのように、升を並べて描く */
const val GAUGE_CELLS = 10

/** ゲージの升のうち、塗る数。少しでも使っていれば 1 升は塗る */
fun gaugeFilled(percent: Double, cells: Int = GAUGE_CELLS): Int =
    round(percent.coerceIn(0.0, 100.0) / 100 * cells).toInt().coerceIn(if (percent > 0) 1 else 0, cells)

/** 1 列に要る幅。`7d Fable 2d10h` と `95% →120%` が 1 行に収まる幅 */
private const val USAGE_COLUMN_DP = 84f

/** ウィジェットの幅に並べられる、契約の列の数。契約の数より多くはしない */
fun usageColumns(widthDp: Float, accounts: Int): Int =
    (widthDp / USAGE_COLUMN_DP).toInt().coerceIn(1, USAGE_COLUMNS).coerceAtMost(accounts.coerceAtLeast(1))

/** 数字がこれより古ければ、古さを出す。集めるマシンが止まっていても、最新の数字に見えないようにする */
const val USAGE_STALE_AFTER_MS = 30 * 60_000L

private fun stale(updatedAt: Long?, now: Long) = updatedAt != null && now - updatedAt >= USAGE_STALE_AFTER_MS

/** 契約の数字に添える一言。事情があればそれを、無ければ、古いときだけ古さを出す */
fun usageCaution(notice: String?, updatedAt: Long?, now: Long): String? {
    notice?.takeIf { it.isNotBlank() }?.let { return it }
    val age = now - (updatedAt ?: return null)
    return if (stale(updatedAt, now)) "${formatElapsed(age)} ago" else null
}

/** 使った割合の段階。ゲージの色を決める */
enum class UsageLevel { Normal, High, Critical }

@Serializable
data class UsageWindowRow(
    /** `7d`、`7d Fable` のような、枠の名前 */
    val label: String,
    val percent: Int,
    val level: UsageLevel,
    /** 枠のリセットまでの残り時間。分からなければ null */
    val remaining: String?,
    /** いまの調子で使い続けたときの、枠がリセットされる時点の見込み */
    val forecast: Int?,
    val filled: Int = gaugeFilled(percent.toDouble()),
) {
    val forecastText: String? get() = forecast?.let { if (it > 999) "999+%" else "$it%" }
    val forecastLevel: UsageLevel? get() = forecast?.let {
        when {
            it >= 100 -> UsageLevel.Critical
            it >= 80 -> UsageLevel.High
            else -> UsageLevel.Normal
        }
    }
}

private const val MINUTE_MS = 60_000L
private const val HOUR_MS = 60 * MINUTE_MS
private const val DAY_MS = 24 * HOUR_MS

/** `5h`、`7d`、`30m` を長さ（ミリ秒）に直す。読めなければ null */
fun spanMs(label: String): Long? {
    val amount = label.dropLast(1).toLongOrNull() ?: return null
    val unit = when (label.last()) {
        'm' -> MINUTE_MS
        'h' -> HOUR_MS
        'd' -> DAY_MS
        else -> return null
    }
    // 乗算で桁があふれた期間や長さ 0 の枠は、予測の分母に使えない
    return if (amount in 1..Long.MAX_VALUE / unit) amount * unit else null
}

/** 残り時間を `12m`、`4h59`、`5d10h` のように出す */
fun formatRemaining(ms: Long): String {
    if (ms <= 0) return "reset"
    val minutes = (ms / MINUTE_MS).coerceAtLeast(1L)
    val hours = minutes / 60
    val days = hours / 24
    return when {
        hours < 1 -> "${minutes}m"
        days < 1 -> "%dh%02d".format(hours, minutes % 60)
        else -> "%dd%02dh".format(days, hours % 24)
    }
}

private fun UsageWindow.reset(now: Long) = resetsAt != null && resetsAt <= now

private const val WARNING = 70
private const val CRITICAL = 90

fun gaugeLevel(index: Int): UsageLevel = when {
    (index + 1) * 100 > CRITICAL * GAUGE_CELLS -> UsageLevel.Critical
    (index + 1) * 100 > WARNING * GAUGE_CELLS -> UsageLevel.High
    else -> UsageLevel.Normal
}

fun usageLevel(used: Double): UsageLevel = when {
    used >= CRITICAL -> UsageLevel.Critical
    used >= WARNING -> UsageLevel.High
    else -> UsageLevel.Normal
}

/**
 * 取得時のペースで使い続けたときの見込み。ちょうど半分の端数は偶数に丸める。
 * 枠が始まってすぐ（長さの 5% 未満）は、少しの利用で数字が跳ねるので出さない
 */
fun forecast(window: UsageWindow, now: Long, updatedAt: Long? = null): Int? {
    val span = spanMs(window.label) ?: return null
    val resetsAt = window.resetsAt ?: return null
    if (window.reset(now) || stale(updatedAt, now)) return null
    val elapsed = span - (resetsAt - (updatedAt ?: now))
    if (elapsed <= 0 || elapsed < span / 20 || elapsed > span) return null
    // 99.5% などの丸めの境界がずれないように、十進数で計算して最後に一度だけ丸める
    return (window.used.toBigDecimal() * span.toBigDecimal())
        .divide(elapsed.toBigDecimal(), 0, RoundingMode.HALF_EVEN)
        .min(Int.MAX_VALUE.toBigDecimal())
        .toInt()
}

fun buildUsageRows(res: UsageResponse): List<UsageAccountRow> = res.accounts.map { account ->
    UsageAccountRow(
        title = account.name.uppercase(),
        plan = account.plan?.takeIf { it.isNotBlank() },
        caution = usageCaution(account.notice, account.updatedAt, res.now),
        windows = account.windows.map { w ->
            val label = listOfNotNull(w.label, w.scope?.takeIf { it.isNotBlank() }).joinToString(" ")
            // 次の枠の数字が届くまで、前の枠の使用率と見込みを出さない
            val remaining = w.resetsAt?.let { formatRemaining(it - res.now) }
            if (w.reset(res.now)) {
                return@map UsageWindowRow(label, 0, UsageLevel.Normal, remaining, null)
            }
            UsageWindowRow(
                label = label,
                percent = w.used.toInt(),
                filled = gaugeFilled(w.used),
                level = usageLevel(w.used),
                remaining = remaining,
                forecast = forecast(w, res.now, account.updatedAt),
            )
        },
    )
}
