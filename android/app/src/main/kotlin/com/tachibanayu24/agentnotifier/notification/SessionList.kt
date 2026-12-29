package com.tachibanayu24.agentnotifier.notification

import android.content.Context
import com.tachibanayu24.agentnotifier.data.BackendClient
import com.tachibanayu24.agentnotifier.data.SessionsResponse

/** セッションの一覧を取り、もう本人を待っていないセッションの通知を消す */
suspend fun fetchSessions(context: Context, client: BackendClient): Result<SessionsResponse> {
    val shown = Notifier.shownTimes(context)
    return client.listSessions().onSuccess { response ->
        val settled = settledWaits(shown, response.sessions)
        if (settled.isNotEmpty()) Notifier.apply(context, settled)
    }
}
