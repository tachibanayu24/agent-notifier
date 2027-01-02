package com.tachibanayu24.agentnotifier.ui

import android.content.Intent
import android.net.Uri
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.IntrinsicSize
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.RowScope
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawingPadding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Settings
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.Text
import androidx.compose.material3.pulltorefresh.PullToRefreshBox
import androidx.compose.runtime.Composable
import androidx.compose.runtime.key
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.PathEffect
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.tachibanayu24.agentnotifier.R
import com.tachibanayu24.agentnotifier.data.SessionState
import com.tachibanayu24.agentnotifier.data.agentMark
import com.tachibanayu24.agentnotifier.widget.Blue
import com.tachibanayu24.agentnotifier.widget.Frame
import com.tachibanayu24.agentnotifier.widget.GAUGE_CELLS
import com.tachibanayu24.agentnotifier.widget.IdleColor
import com.tachibanayu24.agentnotifier.widget.Ink
import com.tachibanayu24.agentnotifier.widget.Muted
import com.tachibanayu24.agentnotifier.widget.Orange
import com.tachibanayu24.agentnotifier.widget.Panel
import com.tachibanayu24.agentnotifier.widget.Purple
import com.tachibanayu24.agentnotifier.widget.Red
import com.tachibanayu24.agentnotifier.widget.Rule
import com.tachibanayu24.agentnotifier.widget.USAGE_COLUMNS
import com.tachibanayu24.agentnotifier.widget.UsageAccountRow
import com.tachibanayu24.agentnotifier.widget.UsageLevel
import com.tachibanayu24.agentnotifier.widget.UsageWindowRow
import com.tachibanayu24.agentnotifier.widget.WaitingColor
import com.tachibanayu24.agentnotifier.widget.WaitingTint
import com.tachibanayu24.agentnotifier.widget.WidgetRow
import com.tachibanayu24.agentnotifier.widget.WorkingColor
import com.tachibanayu24.agentnotifier.widget.formatSyncTime
import com.tachibanayu24.agentnotifier.widget.gaugeFilled
import com.tachibanayu24.agentnotifier.widget.machineColorOf
import com.tachibanayu24.agentnotifier.widget.machineInkOf
import com.tachibanayu24.agentnotifier.widget.machineLabel
import com.tachibanayu24.agentnotifier.widget.stateLabel
import com.tachibanayu24.agentnotifier.widget.summarize

// ウィジェットと同じ内容を、同じ配色と文言で出す。端末の画面のように、罫線の枠と、角のないラベルで組む。行の組み立て（WidgetRow、UsageAccountRow）は共有する

private fun mono(color: Color, size: Int, bold: Boolean = false) = TextStyle(
    color = color,
    fontFamily = FontFamily.Monospace,
    fontSize = size.sp,
    fontWeight = if (bold) FontWeight.Bold else FontWeight.Normal,
)

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun DashboardScreen(
    dashboard: Dashboard,
    onRefresh: () -> Unit,
    onOpenSettings: () -> Unit,
) {
    PullToRefreshBox(
        isRefreshing = dashboard.refreshing,
        onRefresh = onRefresh,
        modifier = Modifier.fillMaxSize().safeDrawingPadding(),
    ) {
        Column(
            modifier = Modifier
                .fillMaxSize()
                .verticalScroll(rememberScrollState())
                .padding(horizontal = 16.dp, vertical = 8.dp),
            verticalArrangement = Arrangement.spacedBy(14.dp),
        ) {
            TopBar(dashboard.lastSyncMs, onRefresh, onOpenSettings)
            dashboard.error?.let { Text(text = "取得に失敗しました（$it）", style = mono(Red, 12)) }
            // 利用枠を上に置く。セッションが多くても、スクロールせずに見える
            UsagePanel(dashboard.usage)
            SessionsPanel(dashboard.sessions)
            Spacer(Modifier.height(8.dp))
        }
    }
}

@Composable
private fun TopBar(lastSyncMs: Long, onRefresh: () -> Unit, onOpenSettings: () -> Unit) {
    Row(verticalAlignment = Alignment.CenterVertically, modifier = Modifier.fillMaxWidth()) {
        Icon(painterResource(R.drawable.ic_agent), contentDescription = null, tint = Orange, modifier = Modifier.size(22.dp))
        Spacer(Modifier.width(10.dp))
        Text(text = "Agent Notifier", style = mono(Ink, 16, bold = true), modifier = Modifier.weight(1f))
        // 時刻をタップすると、すぐに取り直す
        Text(
            text = "sync ${formatSyncTime(lastSyncMs)}",
            style = mono(Muted, 12),
            modifier = Modifier.clickable(onClickLabel = "更新", onClick = onRefresh).padding(horizontal = 6.dp, vertical = 10.dp),
        )
        IconButton(onClick = onOpenSettings) {
            Icon(Icons.Filled.Settings, contentDescription = "設定", tint = Muted)
        }
    }
}

private val PanelHeaderHeight = 18.dp

/**
 * 端末の画面の枠のような、罫線の枠。見出しは、上の罫線の途中に置く。
 * 画面の地がグラデーションなので、見出しの後ろを塗って罫線を隠すことはせず、罫線を見出しの左右に分けて描く
 */
@Composable
private fun PanelBox(title: String, right: (@Composable RowScope.() -> Unit)? = null, body: @Composable () -> Unit) {
    Column(
        modifier = Modifier
            .fillMaxWidth()
            .drawBehind {
                // 左、右、下の罫線。上の罫線は、見出しの行の中で描く
                val top = PanelHeaderHeight.toPx() / 2
                val stroke = 1.dp.toPx()
                drawLine(Frame, Offset(stroke / 2, top), Offset(stroke / 2, size.height), stroke)
                drawLine(Frame, Offset(size.width - stroke / 2, top), Offset(size.width - stroke / 2, size.height), stroke)
                drawLine(Frame, Offset(0f, size.height - stroke / 2), Offset(size.width, size.height - stroke / 2), stroke)
            },
    ) {
        Row(verticalAlignment = Alignment.CenterVertically, modifier = Modifier.fillMaxWidth().height(PanelHeaderHeight)) {
            Edge(Modifier.width(10.dp))
            Text(text = title, style = mono(Muted, 11, bold = true), modifier = Modifier.padding(horizontal = 6.dp))
            Edge(Modifier.weight(1f))
            if (right != null) {
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                    modifier = Modifier.padding(horizontal = 6.dp),
                    content = right,
                )
                Edge(Modifier.width(10.dp))
            }
        }
        Column(modifier = Modifier.fillMaxWidth().padding(start = 1.dp, end = 1.dp, top = 4.dp, bottom = 8.dp)) { body() }
    }
}

/** 上の罫線の一部 */
@Composable
private fun Edge(modifier: Modifier) {
    Box(modifier.height(1.dp).background(Frame))
}

@Composable
private fun Empty(message: String) {
    Box(contentAlignment = Alignment.Center, modifier = Modifier.fillMaxWidth().padding(vertical = 28.dp)) {
        Text(text = message, style = mono(Muted, 13))
    }
}

private fun colorOf(state: SessionState) = when (state) {
    SessionState.Working -> WorkingColor
    SessionState.Waiting -> WaitingColor
    SessionState.Idle -> IdleColor
}

@Composable
private fun SessionsPanel(rows: List<WidgetRow>) {
    val summary = summarize(rows)
    PanelBox(
        title = "SESSIONS",
        right = {
            Count(summary.waiting, "WAIT", WaitingColor)
            Count(summary.working, "RUN", WorkingColor)
            Count(summary.idle, "IDLE", IdleColor)
        },
    ) {
        if (rows.isEmpty()) Empty("\$ no sessions") else rows.forEach { row -> key(row.sessionKey) { SessionRow(row) } }
    }
}

@Composable
private fun Count(count: Int, label: String, color: Color) {
    if (count == 0) return
    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(4.dp)) {
        Text(text = "%02d".format(count), style = mono(color, 11, bold = true))
        Text(text = label, style = mono(Muted, 11))
    }
}

/** 1 行。先頭のラベルの色が状態を表す。確認待ちの行だけ、地の色も変える。タップでセッションを開く */
@Composable
private fun SessionRow(row: WidgetRow) {
    val context = LocalContext.current
    val color = colorOf(row.state)
    val waiting = row.state == SessionState.Waiting
    val open = row.url?.let { url ->
        Modifier.clickable {
            runCatching { context.startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(url))) }
        }
    } ?: Modifier
    Row(
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(6.dp),
        modifier = Modifier
            .fillMaxWidth()
            .background(if (waiting) WaitingTint else Color.Transparent)
            .then(open)
            .padding(horizontal = 10.dp, vertical = 7.dp),
    ) {
        Label(stateLabel(row.state), color, Panel)
        row.machine?.let { Label(machineLabel(it), machineColorOf(row), machineInkOf(row)) }
        agentMark(row.agent)?.let {
            Icon(painterResource(it.icon), contentDescription = it.label, tint = it.iconTint ?: Color.Unspecified, modifier = Modifier.size(16.dp))
        }
        Column(modifier = Modifier.weight(1f)) {
            Text(
                text = row.title,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                style = mono(if (row.state == SessionState.Idle) Muted else Ink, 14, bold = true),
            )
            row.name?.let { Text(text = it, maxLines = 1, overflow = TextOverflow.Ellipsis, style = mono(Muted, 11)) }
        }
        Text(text = row.elapsed, style = mono(if (waiting) color else Muted, 13))
    }
}

/** 端末の反転表示のような、角のないラベル。状態と、マシンの名前に使う */
@Composable
private fun Label(text: String, color: Color, ink: Color) {
    Text(text = text, maxLines = 1, style = mono(ink, 11, bold = true), modifier = Modifier.background(color).padding(horizontal = 4.dp))
}

@Composable
private fun UsagePanel(accounts: List<UsageAccountRow>) {
    PanelBox(title = "USAGE") {
        if (accounts.isEmpty()) {
            Empty("\$ no usage")
        } else {
            // 契約を横に並べる。列のあいだは、破線で区切る
            accounts.chunked(USAGE_COLUMNS).forEach { row ->
                Row(modifier = Modifier.fillMaxWidth().height(IntrinsicSize.Min).padding(horizontal = 4.dp, vertical = 4.dp)) {
                    row.forEachIndexed { i, account ->
                        if (i > 0) DashedRule()
                        AccountCell(account, Modifier.weight(1f))
                    }
                    // 端数の段でも、列の幅をそろえる
                    repeat(USAGE_COLUMNS - row.size) { Spacer(Modifier.weight(1f)) }
                }
            }
        }
    }
}

/** 列のあいだの、縦の破線 */
@Composable
private fun DashedRule() {
    Box(
        Modifier.width(1.dp).fillMaxHeight().drawBehind {
            drawLine(Rule, Offset(0f, 0f), Offset(0f, size.height), 1.dp.toPx(), pathEffect = PathEffect.dashPathEffect(floatArrayOf(4.dp.toPx(), 3.dp.toPx())))
        },
    )
}

/** 契約 1 つ分の列。ロゴとプランの下に、枠を並べる */
@Composable
private fun AccountCell(account: UsageAccountRow, modifier: Modifier) {
    Column(modifier = modifier.padding(horizontal = 8.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
            agentMark(account.agent)?.let {
                Icon(painterResource(it.icon), contentDescription = it.label, tint = it.iconTint ?: Color.Unspecified, modifier = Modifier.size(16.dp))
            }
            Text(
                text = listOfNotNull(account.label, account.plan).joinToString(" "),
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                style = mono(Purple, 11),
            )
        }
        account.caution?.let { Text(text = "⚠ $it", maxLines = 1, overflow = TextOverflow.Ellipsis, style = mono(WaitingColor, 10)) }
        account.windows.forEach { WindowBlock(it) }
    }
}

/** 枠 1 つ分。名前と残り時間、割合と見込み、ゲージの順 */
@Composable
private fun WindowBlock(window: UsageWindowRow) {
    val color = when (window.level) {
        UsageLevel.Normal -> Blue
        UsageLevel.High -> WaitingColor
        UsageLevel.Critical -> Red
    }
    Column {
        Row(horizontalArrangement = Arrangement.spacedBy(5.dp)) {
            Text(text = window.label, maxLines = 1, style = mono(Muted, 10))
            window.remaining?.let { Text(text = it, maxLines = 1, style = mono(IdleColor, 10)) }
        }
        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(5.dp)) {
            Text(text = "${window.percent}%", style = mono(color, 16, bold = true))
            window.forecast?.let { Text(text = "→$it%", maxLines = 1, style = mono(Red, 10)) }
        }
        // 端末の画面のメーターのように、升を並べる
        val filled = gaugeFilled(window.percent)
        Row(horizontalArrangement = Arrangement.spacedBy(2.dp), modifier = Modifier.fillMaxWidth().padding(top = 2.dp)) {
            repeat(GAUGE_CELLS) { i -> Box(Modifier.weight(1f).height(7.dp).background(if (i < filled) color else Rule)) }
        }
    }
}
