package com.tachibanayu24.agentnotifier.data

import androidx.annotation.DrawableRes
import androidx.compose.ui.graphics.Color
import com.tachibanayu24.agentnotifier.R

/**
 * アプリがロゴを持っているエージェント。`id` は、フックの agents/ にある `id` と同じ。
 * エージェントを足すときは、ここに 1 行と、ロゴの drawable を足す。
 */
/**
 * `brand` は、ロゴに決まった色があるときの色。無ければ、ロゴを文字の色で描く。
 * `multicolor` は、ロゴが複数の色を持つ画像のとき。色を付けずに、そのまま描く
 */
enum class Agent(
    val id: String,
    val label: String,
    @DrawableRes val icon: Int,
    val tint: Color,
    val brand: Color? = null,
    val multicolor: Boolean = false,
) {
    Claude("claude", "Claude Code", R.drawable.ic_clawd, Color(0xFFD77757), brand = Color(0xFFD77757)),
    Codex("codex", "Codex", R.drawable.ic_codex, Color(0xFFC0CAF5)),
    Antigravity("agy", "Antigravity", R.drawable.ic_antigravity, Color(0xFF3186FF), multicolor = true),
}

/** 一覧と通知に出す、エージェントの印 */
data class AgentMark(
    val label: String,
    @DrawableRes val icon: Int,
    val tint: Color,
    val brand: Color? = null,
    val multicolor: Boolean = false,
) {
    /** 一覧やウィジェットで、ロゴに付ける色。複数の色を持つロゴには付けない */
    val iconTint: Color? get() = if (multicolor) null else tint
}

/**
 * エージェントの名前（`id`）から、出す印を決める。
 * アプリがまだ知らないエージェントは、名前をそのまま出し、端末のプロンプトの印にする。
 * エージェントが分からないセッション（古いフックが送ったもの）は null。
 */
fun agentMark(id: String?): AgentMark? {
    if (id.isNullOrBlank()) return null
    val known = Agent.entries.firstOrNull { it.id == id }
    return known?.let { AgentMark(it.label, it.icon, it.tint, it.brand, it.multicolor) } ?: AgentMark(id, R.drawable.ic_agent, Color(0xFF737AA2))
}
