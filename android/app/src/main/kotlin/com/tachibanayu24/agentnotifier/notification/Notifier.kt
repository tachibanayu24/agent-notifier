package com.tachibanayu24.agentnotifier.notification

import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.content.res.Configuration
import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.Color
import android.net.Uri
import android.os.Bundle
import androidx.compose.ui.graphics.toArgb
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.core.content.ContextCompat
import com.tachibanayu24.agentnotifier.MainActivity
import com.tachibanayu24.agentnotifier.R
import com.tachibanayu24.agentnotifier.data.AgentMark
import com.tachibanayu24.agentnotifier.data.agentMark

object Notifier {
    /** 音なし、種類ごとのバイブレーション。すでにあるチャンネルは、名前と説明だけが更新される */
    fun createChannels(context: Context) {
        val channels = NotifyKind.entries.map { kind ->
            val importance = if (kind.urgent) NotificationManager.IMPORTANCE_HIGH else NotificationManager.IMPORTANCE_DEFAULT
            NotificationChannel(kind.channelId, kind.channelName, importance).apply {
                description = kind.channelDescription
                setSound(null, null)
                enableVibration(true)
                vibrationPattern = kind.vibration.toLongArray()
            }
        }
        context.getSystemService(NotificationManager::class.java).createNotificationChannels(channels)
    }

    /** 知らせの受信と、一覧の取り直しから、並んで呼ばれる */
    @Synchronized
    fun apply(context: Context, actions: List<NotificationAction>) {
        val nm = NotificationManagerCompat.from(context)
        val canceled = mutableSetOf<NotificationKey>()
        val shown = mutableSetOf<String>()
        for (action in actions) {
            when (action) {
                is NotificationAction.Cancel -> {
                    if (isNewerThan(shownTimes(nm), action.key, action.notAfter)) continue
                    nm.cancel(action.key.tag, action.key.id)
                    canceled += action.key
                }
                is NotificationAction.Show -> {
                    show(context, nm, action.event, action.key)
                    shown += groupOf(action.event.kind, action.event.agent)
                }
            }
        }
        // 消した直後は、まだ出ている一覧に残っていることがあるので、消したものは除いて数える
        val active = nm.activeNotifications
            .filter { NotificationKey(it.tag.orEmpty(), it.id) !in canceled }
            .map { it.notification.group to NotificationKey(it.tag.orEmpty(), it.id) }
        // 出した直後の通知は、まだ一覧に入っていないことがある。いま出した束の見出しは消さない
        // （見出しを消すと、端末は、これから出る中身も一緒に消す）
        for (key in emptySummaries(active, shown)) nm.cancel(key.tag, key.id)
    }

    /** 出ている通知ごとの、もとになった出来事の時刻 */
    fun shownTimes(context: Context): Map<NotificationKey, Long?> = shownTimes(NotificationManagerCompat.from(context))

    /** 出ている通知ごとの、もとになった出来事の時刻。時刻の無い通知は null */
    private fun shownTimes(nm: NotificationManagerCompat): Map<NotificationKey, Long?> =
        nm.activeNotifications.associate { shown ->
            val at = shown.notification.extras.getLong(EXTRA_AT, 0L).takeIf { it > 0L }
            NotificationKey(shown.tag.orEmpty(), shown.id) to at
        }

    private const val EXTRA_AT = "com.tachibanayu24.agentnotifier.at"

    private fun show(
        context: Context,
        nm: NotificationManagerCompat,
        event: FcmEvent.Notify,
        key: NotificationKey,
    ) {
        val kind = event.kind
        // どのエージェントの通知かを、アイコンと、アプリ名の横の文字で見分けられるようにする
        val agent = agentMark(event.agent)
        val icon = agent?.icon ?: R.drawable.ic_agent
        val group = groupOf(kind, event.agent)
        val summaryKey = summaryKey(kind, event.agent)
        val notification = NotificationCompat.Builder(context, kind.channelId)
            .setSmallIcon(icon)
            .apply { agent?.let { setColor(it.tint.toArgb()).setLargeIcon(logo(context, it)) } }
            .setSubText(agent?.label)
            .addExtras(Bundle().apply { event.at?.let { putLong(EXTRA_AT, it) } })
            .setContentTitle(event.title)
            .setContentText(event.body)
            .setStyle(NotificationCompat.BigTextStyle().bigText(event.body))
            .setAutoCancel(true)
            .setContentIntent(tapIntent(context, event.url, requestCode = key.hashCode()))
            .setGroup(group)
            .setGroupAlertBehavior(NotificationCompat.GROUP_ALERT_CHILDREN)
            .build()
        // 束の見出し。知らせるのは中身の通知だけにして、見出しでは震えない
        val summary = NotificationCompat.Builder(context, kind.channelId)
            .setSmallIcon(icon)
            .apply { agent?.let { setColor(it.tint.toArgb()).setLargeIcon(logo(context, it)) } }
            .setSubText(agent?.label)
            .setContentTitle(agent?.let { "${kind.channelName} · ${it.label}" } ?: kind.channelName)
            .setAutoCancel(true)
            .setContentIntent(tapIntent(context, null, requestCode = summaryKey.hashCode()))
            .setGroup(group)
            .setGroupSummary(true)
            .setGroupAlertBehavior(NotificationCompat.GROUP_ALERT_CHILDREN)
            .build()
        try {
            nm.notify(key.tag, key.id, notification)
            nm.notify(summaryKey.tag, summaryKey.id, summary)
        } catch (_: SecurityException) {
            // Android 13 以上で POST_NOTIFICATIONS が許可されていない
        }
    }

    /**
     * エージェントのロゴの画像。小さいアイコンの代わりにアプリのアイコンを出す端末（One UI など）でも、
     * どのエージェントの通知かを見分けられるように、通知の大きいアイコンに出す。
     * 背景は透過にする。決まった色の無いロゴは、端末のテーマに合わせて白か黒で描く
     */
    private fun logo(context: Context, agent: AgentMark): Bitmap? {
        val drawable = ContextCompat.getDrawable(context, agent.icon)?.mutate() ?: return null
        val night = context.resources.configuration.uiMode and Configuration.UI_MODE_NIGHT_MASK == Configuration.UI_MODE_NIGHT_YES
        val size = (48 * context.resources.displayMetrics.density).toInt()
        val bitmap = Bitmap.createBitmap(size, size, Bitmap.Config.ARGB_8888)
        if (!agent.multicolor) drawable.setTint(agent.brand?.toArgb() ?: if (night) Color.WHITE else Color.BLACK)
        drawable.setBounds(0, 0, size, size)
        drawable.draw(Canvas(bitmap))
        return bitmap
    }

    private fun tapIntent(context: Context, url: String?, requestCode: Int): PendingIntent {
        val intent = if (url != null) {
            Intent(Intent.ACTION_VIEW, Uri.parse(url))
        } else {
            Intent(context, MainActivity::class.java)
        }.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        return PendingIntent.getActivity(
            context,
            requestCode,
            intent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
    }
}
