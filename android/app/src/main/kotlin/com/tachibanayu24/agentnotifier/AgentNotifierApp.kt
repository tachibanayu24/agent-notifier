package com.tachibanayu24.agentnotifier

import android.app.Application
import com.tachibanayu24.agentnotifier.notification.Notifier

class AgentNotifierApp : Application() {
    override fun onCreate() {
        super.onCreate()
        Notifier.createChannels(this)
    }
}
