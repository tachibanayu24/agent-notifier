package com.tachibanayu24.agentnotifier.notification

import com.google.firebase.messaging.FirebaseMessagingService
import com.google.firebase.messaging.RemoteMessage
import com.tachibanayu24.agentnotifier.widget.WidgetSyncWorker

class AgentNotifierMessagingService : FirebaseMessagingService() {

    override fun onNewToken(token: String) {
        super.onNewToken(token)
        RegistrationWorker.enqueue(applicationContext)
    }

    /** 端末が長くつながらず、FCM が保留していた知らせを捨てた。何が変わったか分からないので、一覧を取り直す */
    override fun onDeletedMessages() {
        super.onDeletedMessages()
        WidgetSyncWorker.enqueueOnce(applicationContext)
    }

    override fun onMessageReceived(message: RemoteMessage) {
        super.onMessageReceived(message)
        val event = FcmEvent.parse(message.data) ?: return
        val sessionId = when (event) {
            is FcmEvent.Notify -> event.sessionId
            is FcmEvent.Sync -> event.sessionId
        }
        Notifier.apply(applicationContext, planNotifications(event, EventTimes.of(applicationContext, sessionId)))
        EventTimes.remember(applicationContext, event)
        WidgetSyncWorker.enqueueOnce(applicationContext)
    }
}
