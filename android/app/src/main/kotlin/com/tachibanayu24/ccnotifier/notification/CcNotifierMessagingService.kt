package com.tachibanayu24.ccnotifier.notification

import com.google.firebase.messaging.FirebaseMessagingService
import com.google.firebase.messaging.RemoteMessage
import com.tachibanayu24.ccnotifier.widget.WidgetSyncWorker

class CcNotifierMessagingService : FirebaseMessagingService() {

    override fun onNewToken(token: String) {
        super.onNewToken(token)
        RegistrationWorker.enqueue(applicationContext)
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
