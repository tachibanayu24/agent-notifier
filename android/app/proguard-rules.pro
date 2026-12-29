# ============================================================================
# kotlinx.serialization
# ============================================================================
# 生成された $$serializer と Companion を残す。R8 に消されると decode で例外になる
-keepattributes *Annotation*, InnerClasses
-dontnote kotlinx.serialization.AnnotationsKt

-keep,includedescriptorclasses class com.tachibanayu24.agentnotifier.**$$serializer { *; }
-keepclassmembers class com.tachibanayu24.agentnotifier.** {
    *** Companion;
}
-keepclasseswithmembers class com.tachibanayu24.agentnotifier.** {
    kotlinx.serialization.KSerializer serializer(...);
}
-keep,allowobfuscation,allowshrinking @kotlinx.serialization.Serializable class com.tachibanayu24.agentnotifier.**

# ============================================================================
# Ktor + OkHttp
# ============================================================================
-dontwarn org.slf4j.**
-dontwarn org.conscrypt.**
-dontwarn org.openjsse.**
-dontwarn javax.annotation.**
-dontwarn kotlinx.atomicfu.**

# Ktor はエンジンの選択にリフレクションを使う
-keepclasseswithmembers class io.ktor.client.engine.okhttp.** { *; }

# ============================================================================
# マニフェストから参照するクラス
# ============================================================================
-keep class com.tachibanayu24.agentnotifier.AgentNotifierApp { *; }
-keep class com.tachibanayu24.agentnotifier.MainActivity { *; }
-keep class com.tachibanayu24.agentnotifier.notification.AgentNotifierMessagingService { *; }
-keep class com.tachibanayu24.agentnotifier.widget.AgentNotifierWidgetReceiver { *; }
-keep class com.tachibanayu24.agentnotifier.widget.WidgetSyncWorker { *; }

# ============================================================================
# Compose
# ============================================================================
-keep class androidx.compose.runtime.** { *; }
-keepclassmembers class * {
    @androidx.compose.runtime.Composable <methods>;
}
