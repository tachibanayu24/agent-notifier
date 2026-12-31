package com.tachibanayu24.agentnotifier.widget

import android.content.Context
import androidx.glance.appwidget.GlanceAppWidgetManager
import androidx.glance.appwidget.state.updateAppWidgetState
import androidx.glance.appwidget.updateAll
import androidx.work.Constraints
import androidx.work.CoroutineWorker
import androidx.work.ExistingPeriodicWorkPolicy
import androidx.work.ExistingWorkPolicy
import androidx.work.NetworkType
import androidx.work.OneTimeWorkRequestBuilder
import androidx.work.PeriodicWorkRequestBuilder
import androidx.work.WorkManager
import androidx.work.WorkerParameters
import com.tachibanayu24.agentnotifier.data.BackendClientHolder
import com.tachibanayu24.agentnotifier.data.SessionsJson
import com.tachibanayu24.agentnotifier.notification.Notifier
import com.tachibanayu24.agentnotifier.notification.NotifyKind
import com.tachibanayu24.agentnotifier.notification.fetchSessions
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import java.util.concurrent.TimeUnit

// 定期同期、FCM、タップは別々に動く。古い応答が最後に保存されないように、取得から描画までを順に行う
private val widgetSync = Mutex()

internal suspend fun syncInOrder(sync: suspend () -> Boolean): Boolean = widgetSync.withLock { sync() }

/**
 * backend からセッションの一覧と利用枠を取り、置かれているウィジェットの状態に書く。用済みになった確認待ちの通知も消す。
 * FCM の受信とウィジェットの追加で 1 回、置かれている間は 15 分ごとに走る
 */
class WidgetSyncWorker(context: Context, params: WorkerParameters) : CoroutineWorker(context, params) {

    override suspend fun doWork(): Result = if (syncWidgets(applicationContext)) Result.success() else Result.retry()

    companion object {
        /**
         * ウィジェットの内容を取り直す。取れなかったものがあれば false。
         * Worker のほかに、ウィジェットのタップからも呼ぶ（WorkManager を通すと、通信できないときに始まらず、同期中の表示を消せない）
         */
        suspend fun syncWidgets(ctx: Context): Boolean = syncInOrder { sync(ctx) }

        private suspend fun sync(ctx: Context): Boolean {
            val manager = GlanceAppWidgetManager(ctx)
            val sessionIds = manager.getGlanceIds(AgentNotifierWidget::class.java)
            val usageIds = manager.getGlanceIds(UsageWidget::class.java)
            if (sessionIds.isEmpty() && usageIds.isEmpty()) cancelPeriodic(ctx)
            // 一覧は、ウィジェットに描くためのほかに、用済みになった確認待ちの通知を消すためにも取る
            val needsSessions = sessionIds.isNotEmpty() || Notifier.shownTimes(ctx).keys.any { it.id == NotifyKind.Wait.notificationId }
            if (!needsSessions && usageIds.isEmpty()) return true
            // 未設定なら描くものが無い。再試行もしない
            val client = BackendClientHolder.ensure(ctx) ?: return true
            val now = System.currentTimeMillis()

            // 置かれていないウィジェットの分は取りに行かない。片方が取れなくても、取れたほうは描く
            var failed = false
            if (needsSessions) fetchSessions(ctx, client).onFailure { failed = true }.onSuccess { sessions ->
                if (sessionIds.isEmpty()) return@onSuccess
                val json = SessionsJson.codec.encodeToString(
                    WidgetState.serializer(),
                    WidgetState(rows = buildWidgetRows(sessions), lastSyncMs = now),
                )
                sessionIds.forEach { id -> updateAppWidgetState(ctx, id) { it[STATE_JSON_KEY] = json } }
                AgentNotifierWidget().updateAll(ctx)
            }
            if (usageIds.isNotEmpty()) client.getUsage().onFailure { failed = true }.onSuccess { usage ->
                val json = SessionsJson.codec.encodeToString(
                    UsageState.serializer(),
                    UsageState(accounts = buildUsageRows(usage), lastSyncMs = now),
                )
                usageIds.forEach { id -> updateAppWidgetState(ctx, id) { it[USAGE_JSON_KEY] = json } }
                UsageWidget().updateAll(ctx)
            }
            return !failed
        }

        private const val ONCE_NAME = "agent_notifier_widget_sync_once"
        private const val PERIODIC_NAME = "agent_notifier_widget_sync_periodic"
        private const val PERIODIC_MINUTES = 15L

        private fun networkConstraints() = Constraints.Builder()
            .setRequiredNetworkType(NetworkType.CONNECTED)
            .build()

        /** すぐに 1 回同期する。待っている 1 回分があれば置き換える */
        fun enqueueOnce(context: Context) {
            val req = OneTimeWorkRequestBuilder<WidgetSyncWorker>()
                .setConstraints(networkConstraints())
                .build()
            WorkManager.getInstance(context).enqueueUniqueWork(ONCE_NAME, ExistingWorkPolicy.REPLACE, req)
        }

        fun enqueuePeriodic(context: Context) {
            val req = PeriodicWorkRequestBuilder<WidgetSyncWorker>(PERIODIC_MINUTES, TimeUnit.MINUTES)
                .setConstraints(networkConstraints())
                .build()
            WorkManager.getInstance(context)
                .enqueueUniquePeriodicWork(PERIODIC_NAME, ExistingPeriodicWorkPolicy.KEEP, req)
        }

        fun cancelPeriodic(context: Context) {
            WorkManager.getInstance(context).cancelUniqueWork(PERIODIC_NAME)
        }
    }
}
