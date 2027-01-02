package com.tachibanayu24.agentnotifier.widget

import android.content.Context
import android.content.Intent
import androidx.compose.runtime.Composable
import androidx.compose.runtime.mutableStateMapOf
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.lerp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.glance.ColorFilter
import androidx.glance.GlanceId
import androidx.glance.GlanceModifier
import androidx.glance.Image
import androidx.glance.ImageProvider
import androidx.glance.LocalContext
import androidx.glance.LocalGlanceId
import androidx.glance.action.ActionParameters
import androidx.glance.action.clickable
import androidx.glance.appwidget.action.ActionCallback
import androidx.glance.appwidget.action.actionRunCallback
import androidx.glance.appwidget.action.actionStartActivity
import androidx.glance.appwidget.updateAll
import androidx.glance.background
import androidx.glance.layout.Alignment
import androidx.glance.layout.Box
import androidx.glance.layout.Column
import androidx.glance.layout.ColumnScope
import androidx.glance.layout.Row
import androidx.glance.layout.RowScope
import androidx.glance.layout.Spacer
import androidx.glance.layout.fillMaxSize
import androidx.glance.layout.fillMaxWidth
import androidx.glance.layout.height
import androidx.glance.layout.padding
import androidx.glance.layout.size
import androidx.glance.layout.width
import androidx.glance.text.FontFamily
import androidx.glance.text.FontWeight
import androidx.glance.text.Text
import androidx.glance.text.TextStyle
import androidx.glance.unit.ColorProvider
import com.tachibanayu24.agentnotifier.MainActivity
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull
import com.tachibanayu24.agentnotifier.R
import com.tachibanayu24.agentnotifier.data.SessionState

// ウィジェットに共通の見た目。端末の画面のようにする。
// 配色は Tokyo Night（Glance からは Material のテーマを参照できないので固定）
internal val Frame = Color(0xFF3B4261)
internal val Panel = Color(0xFF1A1B26)
internal val Rule = Color(0xFF292E42)
/** 確認待ちの行の地。半透明の地に重ねるので、こちらも半透明 */
internal val WaitingTint = Color(0x33E0AF68)
internal val Orange = Color(0xFFFF9E64)
internal val Ink = Color(0xFFC0CAF5)
internal val Muted = Color(0xFF737AA2)
internal val Purple = Color(0xFFBB9AF7)
internal val Blue = Color(0xFF7AA2F7)
internal val Red = Color(0xFFF7768E)
internal val WorkingColor = Color(0xFF9ECE6A)
internal val WaitingColor = Color(0xFFE0AF68)
internal val IdleColor = Color(0xFF565F89)

/** マシンを表す色。マシンが色を送っていなければ、目立たない色にする */
private fun machineHue(row: WidgetRow): Color = row.machineColor?.let { Color(it) } ?: Muted

/** 待機中の行か。マシンのラベルを、状態のラベルと同じように、無効のような見た目に抑える */
private fun dimmed(row: WidgetRow) = row.state == SessionState.Idle

/** 待機中のラベルで、マシンの色に地の色を混ぜる割合。IDLE のラベルと同じくらいの暗さの塗りにして、色みだけを残す */
private const val DIM = 0.6f

/** マシンのラベルの地の色。待機中は、地の色を混ぜて暗くする */
internal fun machineColorOf(row: WidgetRow): Color = machineHue(row).let { if (dimmed(row)) lerp(it, Panel, DIM) else it }

/** マシンのラベルの文字の色。待機中は、IDLE のラベルと同じ暗い色。それ以外は、地が明るければ暗い色、暗ければ明るい色 */
internal fun machineInkOf(row: WidgetRow): Color = if (dimmed(row) || row.machineColor?.let(::isLight) != false) Panel else Ink

internal fun mono(color: Color, size: Int, bold: Boolean = false) = TextStyle(
    color = ColorProvider(color),
    fontFamily = FontFamily.Monospace,
    fontSize = size.sp,
    fontWeight = if (bold) FontWeight.Bold else FontWeight.Normal,
)

internal fun openAppIntent(context: Context) = Intent(context, MainActivity::class.java)
    .addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP)

/** 枠線つきの、半透明の地。壁紙が透けて見える（ウィジェットは、後ろをぼかすことができない） */
@Composable
internal fun WidgetFrame(content: @Composable ColumnScope.() -> Unit) {
    Column(modifier = GlanceModifier.fillMaxSize().background(ImageProvider(R.drawable.widget_background)), content = content)
}

// タップの処理はプロセスと一緒に終わるので、同期中の表示は永続化しない。連打したときは最後の処理まで表示する
private val active = mutableStateMapOf<GlanceId, Int>()

internal fun isRefreshing(id: GlanceId) = id in active

internal suspend fun refreshing(id: GlanceId, redraw: suspend () -> Unit, sync: suspend () -> Unit) {
    synchronized(active) { active[id] = (active[id] ?: 0) + 1 }
    try {
        redraw()
        sync()
    } finally {
        synchronized(active) {
            val left = active.getValue(id) - 1
            if (left == 0) active.remove(id) else active[id] = left
        }
        withContext(NonCancellable) { redraw() }
    }
}

/** タップで始めた同期を待つ長さ。ウィジェットのタップの処理は、長くは続けられない */
private const val REFRESH_TIMEOUT_MS = 8_000L

/**
 * 見出しの右端をタップしたときに、すぐに同期する。タップが届いたと分かるように、先に同期中の表示にする。
 * 同期はここで行い、終わったら（失敗や時間切れでも）必ず表示を消す。時間切れのときは、続きを WorkManager に任せる
 */
class RefreshAction : ActionCallback {
    override suspend fun onAction(context: Context, glanceId: GlanceId, parameters: ActionParameters) {
        refreshing(glanceId, {
            AgentNotifierWidget().updateAll(context)
            UsageWidget().updateAll(context)
        }) {
            val done = withTimeoutOrNull(REFRESH_TIMEOUT_MS) { WidgetSyncWorker.syncWidgets(context) }
            if (done != true) WidgetSyncWorker.enqueueOnce(context)
        }
    }
}

@Composable
internal fun Rule() {
    Box(modifier = GlanceModifier.fillMaxWidth().height(1.dp).background(ColorProvider(Rule)), content = {})
}

/**
 * 見出しの行。端末の画面の枠のように、中身と時刻のあいだを罫線でつなぐ。
 * 左をタップするとアプリを開き、右（罫線と時刻）をタップすると、すぐに同期する。
 * Glance の入れ物は子を 10 個までしか持てないので、中身は少ない数にまとめて渡す
 */
@Composable
internal fun HeaderBar(lastSyncMs: Long, content: @Composable RowScope.() -> Unit) {
    val context = LocalContext.current
    val syncing = isRefreshing(LocalGlanceId.current)
    Row(verticalAlignment = Alignment.CenterVertically, modifier = GlanceModifier.fillMaxWidth().height(30.dp)) {
        Row(
            verticalAlignment = Alignment.CenterVertically,
            modifier = GlanceModifier.padding(start = 10.dp).clickable(actionStartActivity(openAppIntent(context))),
        ) {
            Image(
                provider = ImageProvider(R.drawable.ic_agent),
                contentDescription = "Agent Notifier",
                colorFilter = ColorFilter.tint(ColorProvider(Orange)),
                modifier = GlanceModifier.size(14.dp),
            )
            Spacer(GlanceModifier.width(6.dp))
            content()
        }
        // 罫線から右端までを、同期のタップの範囲にする（時刻の文字だけでは、指で狙うには小さい）
        Row(
            verticalAlignment = Alignment.CenterVertically,
            modifier = GlanceModifier.defaultWeight().height(30.dp).clickable(actionRunCallback<RefreshAction>()),
        ) {
            Spacer(GlanceModifier.width(4.dp))
            Box(modifier = GlanceModifier.defaultWeight().height(1.dp).background(ColorProvider(Frame)), content = {})
            Spacer(GlanceModifier.width(6.dp))
            Text(
                text = if (syncing) "sync…" else formatSyncTime(lastSyncMs),
                maxLines = 1,
                style = mono(if (syncing) Orange else Muted, 10),
            )
            Spacer(GlanceModifier.width(10.dp))
        }
    }
}

@Composable
internal fun EmptyBody(message: String) {
    Box(contentAlignment = Alignment.Center, modifier = GlanceModifier.fillMaxSize()) {
        Text(text = message, style = mono(Muted, 11))
    }
}

internal fun UsageLevel.color(normal: Color = Blue): Color = when (this) {
    UsageLevel.Normal -> normal
    UsageLevel.High -> WaitingColor
    UsageLevel.Critical -> Red
}

internal fun UsageWindowRow.cellColor(index: Int) = if (index < filled) gaugeLevel(index).color() else Rule
