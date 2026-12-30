package com.tachibanayu24.agentnotifier.widget

import android.content.Context
import androidx.compose.runtime.Composable
import androidx.compose.ui.unit.dp
import androidx.datastore.preferences.core.Preferences
import androidx.datastore.preferences.core.stringPreferencesKey
import androidx.glance.GlanceId
import androidx.glance.GlanceModifier
import androidx.glance.Image
import androidx.glance.LocalSize
import androidx.glance.ImageProvider
import androidx.glance.ColorFilter
import androidx.glance.appwidget.GlanceAppWidget
import androidx.glance.appwidget.SizeMode
import androidx.glance.appwidget.lazy.LazyColumn
import androidx.glance.appwidget.lazy.items
import androidx.glance.appwidget.provideContent
import androidx.glance.currentState
import androidx.glance.background
import androidx.glance.layout.Alignment
import androidx.glance.layout.Box
import androidx.glance.layout.Column
import androidx.glance.layout.Row
import androidx.glance.layout.Spacer
import androidx.glance.layout.fillMaxSize
import androidx.glance.layout.fillMaxWidth
import androidx.glance.layout.height
import androidx.glance.layout.padding
import androidx.glance.layout.size
import androidx.glance.layout.width
import androidx.glance.text.Text
import androidx.glance.unit.ColorProvider
import com.tachibanayu24.agentnotifier.data.SessionsJson
import com.tachibanayu24.agentnotifier.data.agentMark

/**
 * 契約ごとの利用枠を出すウィジェット。[WidgetSyncWorker] が保存した [UsageState] を描くだけで、
 * 自分では通信しない
 */
class UsageWidget : GlanceAppWidget() {

    // 幅に合わせて列の数を変えるので、実際の大きさを受け取る
    override val sizeMode = SizeMode.Exact

    override suspend fun provideGlance(context: Context, id: GlanceId) {
        provideContent {
            val state = currentState<Preferences>()[USAGE_JSON_KEY]
                ?.let { runCatching { SessionsJson.codec.decodeFromString(UsageState.serializer(), it) }.getOrNull() }
                ?: UsageState()
            UsageUi(state, LocalSize.current.width.value)
        }
    }
}

internal val USAGE_JSON_KEY = stringPreferencesKey("usage_state_json")

@Composable
private fun UsageUi(state: UsageState, widthDp: Float) {
    val columns = usageColumns(widthDp, state.accounts.size)
    WidgetFrame {
        HeaderBar(state.lastSyncMs) {
            Text(text = "USAGE", maxLines = 1, style = mono(Muted, 10, bold = true))
        }
        if (state.accounts.isEmpty()) {
            EmptyBody("\$ no usage")
        } else {
            // 契約を横に並べる。幅があれば、スクロールせずに、すべての契約の数字が見える
            LazyColumn(modifier = GlanceModifier.fillMaxSize()) {
                items(state.accounts.chunked(columns)) { accounts ->
                    Row(modifier = GlanceModifier.fillMaxWidth().padding(horizontal = 6.dp, vertical = 6.dp)) {
                        accounts.forEach { AccountCell(it, GlanceModifier.defaultWeight()) }
                        // 端数の段でも、列の幅をそろえる
                        repeat(columns - accounts.size) { Spacer(GlanceModifier.defaultWeight()) }
                    }
                }
            }
        }
    }
}

/** 契約 1 つ分の列。ロゴとプランの下に、枠を並べる */
@Composable
private fun AccountCell(account: UsageAccountRow, modifier: GlanceModifier) {
    Column(modifier = modifier.padding(horizontal = 6.dp)) {
        Row(verticalAlignment = Alignment.CenterVertically) {
            agentMark(account.agent)?.let {
                Image(
                    provider = ImageProvider(it.icon),
                    contentDescription = it.label,
                    colorFilter = it.iconTint?.let { tint -> ColorFilter.tint(ColorProvider(tint)) },
                    modifier = GlanceModifier.size(14.dp),
                )
                Spacer(GlanceModifier.width(5.dp))
            }
            Text(text = listOfNotNull(account.label, account.plan).joinToString(" "), maxLines = 1, style = mono(Purple, 10))
        }
        account.caution?.let { Text(text = "⚠ $it", maxLines = 1, style = mono(WaitingColor, 9)) }
        // Glance の入れ物は子を 10 個までしか持てないので、枠は別の Column にまとめる
        Column { account.windows.take(8).forEach { WindowBlock(it) } }
    }
}

/** 枠 1 つ分。名前、割合と見込み、ゲージ、残り時間の順 */
@Composable
private fun WindowBlock(window: UsageWindowRow) {
    val color = when (window.level) {
        UsageLevel.Normal -> Blue
        UsageLevel.High -> WaitingColor
        UsageLevel.Critical -> Red
    }
    Column(modifier = GlanceModifier.fillMaxWidth().padding(top = 5.dp)) {
        Text(text = window.label, maxLines = 1, style = mono(Muted, 9))
        Row(verticalAlignment = Alignment.CenterVertically) {
            Text(text = "${window.percent}%", maxLines = 1, style = mono(color, 14, bold = true))
            window.forecast?.let {
                Spacer(GlanceModifier.width(4.dp))
                Text(text = "→$it%", maxLines = 1, style = mono(Red, 9))
            }
        }
        // 端末の画面のメーターのように、升を並べる。Glance の入れ物は子を 10 個までしか持てないので、升のあいだの余白は升の中に取る
        val filled = gaugeFilled(window.percent)
        Row(modifier = GlanceModifier.fillMaxWidth().padding(top = 2.dp)) {
            repeat(GAUGE_CELLS) { i ->
                Box(modifier = GlanceModifier.defaultWeight().height(6.dp).padding(end = 2.dp)) {
                    Box(modifier = GlanceModifier.fillMaxSize().background(ColorProvider(if (i < filled) color else Rule)), content = {})
                }
            }
        }
        // 列が狭いので、残り時間は名前の横ではなく、ゲージの下に分ける（横に並べると切れる）
        window.remaining?.let { Text(text = "↻ $it", maxLines = 1, style = mono(IdleColor, 9)) }
    }
}
