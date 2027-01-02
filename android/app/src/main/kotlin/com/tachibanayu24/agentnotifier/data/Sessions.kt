package com.tachibanayu24.agentnotifier.data

import java.net.URI
import java.net.URISyntaxException
import kotlinx.serialization.KSerializer
import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import kotlinx.serialization.descriptors.PrimitiveKind
import kotlinx.serialization.descriptors.PrimitiveSerialDescriptor
import kotlinx.serialization.encoding.Decoder
import kotlinx.serialization.encoding.Encoder
import kotlinx.serialization.json.Json

/** `GET /v1/sessions` の応答。並び順は backend が決める。 */
@Serializable
data class SessionsResponse(
    /** backend の現在時刻（ミリ秒）。経過時間はこれと `since` の差で出す */
    val now: Long,
    val sessions: List<Session>,
)

@Serializable
data class Session(
    @SerialName("session_id") val sessionId: String,
    val machine: String = "",
    /** そのマシンを表す色（`#rrggbb`）。フックの設定に無ければ null */
    @SerialName("machine_color") val machineColor: String? = null,
    /** セッションを動かしているエージェント（`claude`、`codex` など）。古いフックが送ったものは null */
    val agent: String? = null,
    val workspace: String? = null,
    val name: String? = null,
    val cwd: String,
    val state: SessionState,
    /** その状態になった時刻（ミリ秒） */
    val since: Long,
    val url: String? = null,
    /** 本人が対応するまで残る通知（`[WAIT]`、`[FAIL]`）を、最後の出来事で出したか。前のバージョンのバックエンドでは null */
    val notice: Boolean? = null,
) {
    val key: String get() = sessionKey(machine, agent, sessionId)

    /** 端末に `[WAIT]` か `[FAIL]` を残しておくか。分からなければ、消してよいのは実行中のときだけ */
    val hasNotice: Boolean get() = notice ?: (state != SessionState.Working)
}

const val SESSION_PREFIX = "session:"

// マシン名には区切り文字も使える。区切り文字を含まないエージェント名と ID を先に並べる
fun sessionKey(machine: String, agent: String?, sessionId: String): String =
    "$SESSION_PREFIX${agent.orEmpty()}:$sessionId:$machine"

@Serializable(with = SessionStateSerializer::class)
enum class SessionState(val wire: String) {
    Working("working"),
    Waiting("waiting"),
    Idle("idle"),
    ;

    companion object {
        /** 知らない値は idle として扱う（backend が先に状態を増やしても落ちない） */
        fun fromWire(value: String): SessionState = entries.firstOrNull { it.wire == value } ?: Idle
    }
}

internal object SessionStateSerializer : KSerializer<SessionState> {
    override val descriptor = PrimitiveSerialDescriptor("SessionState", PrimitiveKind.STRING)
    override fun serialize(encoder: Encoder, value: SessionState) = encoder.encodeString(value.wire)
    override fun deserialize(decoder: Decoder): SessionState = SessionState.fromWire(decoder.decodeString())
}

/** 開いてよい URL。https だけを通す。通知や一覧から、ほかのアプリの画面や端末の中のファイルを開かせない */
fun httpsUrl(url: String?): String? {
    if (url == null || url.length > 500 || !url.startsWith("https://") || url.any { it !in '!'..'~' }) return null
    return try {
        val uri = URI(url)
        url.takeIf { !uri.host.isNullOrEmpty() && uri.port <= 65535 }
    } catch (_: URISyntaxException) {
        null
    }
}

object SessionsJson {
    val codec = Json { ignoreUnknownKeys = true }

    fun parse(text: String): SessionsResponse = codec.decodeFromString(SessionsResponse.serializer(), text)
}
