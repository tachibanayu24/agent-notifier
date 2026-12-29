package com.tachibanayu24.agentnotifier.widget

import androidx.glance.appwidget.GlanceAppWidget

/** 利用枠のウィジェットの入口 */
class UsageWidgetReceiver : SyncingWidgetReceiver() {
    override val glanceAppWidget: GlanceAppWidget = UsageWidget()
}
