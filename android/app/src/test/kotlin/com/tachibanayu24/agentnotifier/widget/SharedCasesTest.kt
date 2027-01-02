package com.tachibanayu24.agentnotifier.widget

import com.tachibanayu24.agentnotifier.data.SessionState
import com.tachibanayu24.agentnotifier.data.UsageAccount
import com.tachibanayu24.agentnotifier.data.UsageResponse
import com.tachibanayu24.agentnotifier.data.UsageWindow
import java.io.File
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.boolean
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.double
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.long
import org.junit.Assert.assertEquals
import org.junit.Test

class SharedCasesTest {
    private val now = 1_800_000_000_000L
    private fun cases(name: String) =
        Json.parseToJsonElement(File("../../hooks/test/$name-cases.json").readText())
    private val usage = cases("usage").jsonObject

    private fun row(window: UsageWindow, age: Long = 0): UsageAccountRow {
        val account = UsageAccount("x", windows = listOf(window), updatedAt = now - age)
        return buildUsageRows(UsageResponse(now, listOf(account))).single()
    }

    @Test
    fun machines() {
        for (case in cases("machine").jsonArray) with(case.jsonObject) {
            assertEquals(getValue("android").jsonPrimitive.content, machineLabel(getValue("name").jsonPrimitive.content))
        }
    }

    @Test
    fun states() {
        for (case in cases("session-state").jsonObject.getValue("names").jsonArray) with(case.jsonObject) {
            val state = SessionState.fromWire(getValue("state").jsonPrimitive.content)
            assertEquals(getValue("android").jsonPrimitive.content, stateLabel(state).trim())
        }
    }

    @Test
    fun elapsed() {
        for (case in cases("duration").jsonArray) with(case.jsonObject) {
            assertEquals(getValue("ago").jsonPrimitive.content, formatElapsed(getValue("seconds").jsonPrimitive.long * 1000))
        }
    }

    @Test
    fun remaining() {
        for (case in cases("duration").jsonArray) with(case.jsonObject) {
            val reset = now + getValue("seconds").jsonPrimitive.long * 1000
            assertEquals(getValue("remaining").jsonPrimitive.content, formatRemaining(reset - now))
            assertEquals(getValue("remaining").jsonPrimitive.content, row(UsageWindow("5h", used = 95.0, resetsAt = reset)).windows.single().remaining)
        }
    }

    @Test
    fun levels() {
        val cells = usage.getValue("cells").jsonArray
        assertEquals(cells.map { it.jsonPrimitive.content }, (0 until GAUGE_CELLS).map { gaugeLevel(it).name })
        for (case in usage.getValue("levels").jsonArray) with(case.jsonObject) {
            val w = row(UsageWindow("5h", used = getValue("used").jsonPrimitive.double)).windows.single()
            assertEquals(getValue("level").jsonPrimitive.content, w.level.name)
        }
    }

    @Test
    fun forecasts() {
        for (case in usage.getValue("forecasts").jsonArray) with(case.jsonObject) {
            val age = getValue("age").jsonPrimitive.long * 1000
            val reset = now - age + (18000 - getValue("elapsed").jsonPrimitive.long) * 1000
            val account = row(UsageWindow("5h", used = getValue("used").jsonPrimitive.double, resetsAt = reset), age)
            assertEquals(getValue("stale").jsonPrimitive.boolean, account.caution != null)
            val w = account.windows.single()
            assertEquals(case.toString(), getValue("text").jsonPrimitive.contentOrNull, w.forecastText)
            assertEquals(getValue("level").jsonPrimitive.contentOrNull, w.forecastLevel?.name)
            assertEquals(formatRemaining(reset - now), w.remaining)
        }
    }
}
