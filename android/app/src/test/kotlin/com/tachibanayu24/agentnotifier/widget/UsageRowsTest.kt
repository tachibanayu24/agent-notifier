package com.tachibanayu24.agentnotifier.widget

import com.tachibanayu24.agentnotifier.data.UsageAccount
import com.tachibanayu24.agentnotifier.data.UsageJson
import com.tachibanayu24.agentnotifier.data.UsageResponse
import com.tachibanayu24.agentnotifier.data.UsageWindow
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class UsageAgentTest {
    @Test
    fun knownAccountsGetTheirAgentAndNoLabel() {
        assertEquals(listOf("claude", "codex", "agy"), listOf("claude", "codex", "antigravity").map(::usageAgent))
        assertEquals(listOf(null, null, null), listOf("claude", "codex", "antigravity").map(::usageLabel))
    }

    @Test
    fun aSuffixedAccountShowsOnlyTheSuffix() {
        assertEquals("claude", usageAgent("claude-work"))
        assertEquals("work", usageLabel("claude-work"))
    }

    @Test
    fun aSavedRowIsReadFromItsTitle() {
        val row = UsageAccountRow(title = "CLAUDE-WORK", plan = "Max", windows = emptyList())
        assertEquals("claude" to "work", row.agent to row.label)
    }

    @Test
    fun gaugeFillsInProportionAndShowsAtLeastOneCellWhenUsed() {
        assertEquals(listOf(0, 1, 5, 8, 10, 10), listOf(0, 1, 50, 78, 100, 140).map { gaugeFilled(it.toDouble()) })
    }

    @Test
    fun columnsFollowTheWidthAndTheNumberOfAccounts() {
        assertEquals(listOf(1, 2, 3, 3), listOf(100f, 180f, 260f, 400f).map { usageColumns(it, 3) })
        assertEquals(1, usageColumns(400f, 1))
        assertEquals(1, usageColumns(400f, 0))
    }

    @Test
    fun anUnknownAccountShowsItsName() {
        assertEquals(null, usageAgent("claudette"))
        assertEquals("CLAUDETTE", usageLabel("claudette"))
    }
}

class UsageRowsTest {
    private val now = 1_800_000_000_000L
    private val hour = 3_600_000L
    private val day = 24 * hour

    private fun rows(vararg windows: UsageWindow, plan: String? = "Max") =
        buildUsageRows(UsageResponse(now, listOf(UsageAccount("claude", plan, windows.toList()))))

    @Test
    fun invalidDurationsHaveNoForecast() {
        assertNull(forecast(UsageWindow("0m", used = 95.0, resetsAt = now), now))
        for (label in listOf("0m", "-1h", "${Long.MAX_VALUE}d")) assertNull(spanMs(label))
        assertNull(forecast(UsageWindow("5h", used = 95.0, resetsAt = now + 5 * hour), now))
    }

    @Test
    fun allWindowsFitInGlanceColumns() {
        val windows = (1..12).map { UsageWindow("${it}h", used = if (it == 9) 100.0 else 50.0) }
        val account = rows(*windows.toTypedArray()).single()
        val columns = account.windowColumns()
        assertEquals(account.windows, columns.flatten())
        assertEquals(true, columns.all { it.size <= 10 })
    }

    @Test
    fun buildsAccountAndWindow() {
        val got = rows(UsageWindow("7d", "Fable", 41.4, now + 5 * day + 10 * hour)).single()
        assertEquals("CLAUDE", got.title)
        assertEquals("Max", got.plan)
        val w = got.windows.single()
        assertEquals("7d Fable", w.label)
        assertEquals(41, w.percent)
        assertEquals("5d10h", w.remaining)
        assertEquals(UsageLevel.Normal, w.level)
    }

    @Test
    fun wholeAccountWindowHasNoScopeInLabel() {
        assertEquals("5h", rows(UsageWindow("5h", null, 3.0)).single().windows.single().label)
    }

    @Test
    fun levelRisesNearTheLimit() {
        assertEquals(UsageLevel.Normal, usageLevel(69.9))
        assertEquals(UsageLevel.High, usageLevel(70.0))
        assertEquals(UsageLevel.Critical, usageLevel(90.0))
    }

    @Test
    fun remainingIsCoarse() {
        assertEquals("12m", formatRemaining(12 * 60_000L))
        assertEquals("4h59", formatRemaining(4 * hour + 59 * 60_000L))
        assertEquals("5d02h", formatRemaining(5 * day + 2 * hour))
        assertEquals("reset", formatRemaining(-5))
    }

    @Test
    fun resetWindowNoLongerShowsThePreviousUsage() {
        for (reset in listOf(now - 1, now)) {
            val w = rows(UsageWindow("5h", null, 95.0, reset)).single().windows.single()
            assertEquals(UsageWindowRow("5h", 0, UsageLevel.Normal, "reset", null), w)
        }
        val active = rows(UsageWindow("5h", null, 95.0, now + 1)).single().windows.single()
        assertEquals(UsageLevel.Critical, active.level)
        assertEquals(95, active.percent)
    }

    @Test
    fun unknownResetHasNoRemainingNorForecast() {
        val w = rows(UsageWindow("7d", null, 50.0, null)).single().windows.single()
        assertNull(w.remaining)
        assertNull(w.forecast)
    }

    @Test
    fun forecastShowsEvenBelowTheLimit() {
        // 7 日の枠で 2 日たって 40% なら、このままだと 140%
        assertEquals(140, forecast(UsageWindow("7d", null, 40.0, now + 5 * day), now))
        // 2 日たって 20% なら 70% で収まる
        assertEquals(70, forecast(UsageWindow("7d", null, 20.0, now + 5 * day), now))
    }

    @Test
    fun forecastIsHiddenRightAfterTheWindowStarts() {
        assertNull(forecast(UsageWindow("7d", null, 10.0, now + 7 * day - hour), now))
    }

    @Test
    fun spanIsReadFromTheLabel() {
        assertEquals(5 * hour, spanMs("5h"))
        assertEquals(7 * day, spanMs("7d"))
        assertNull(spanMs("weekly"))
    }

    @Test
    fun parsesBackendResponse() {
        val res = UsageJson.parse(
            """{"now":1,"updated_at":null,"accounts":[{"name":"codex","plan":null,"windows":[{"label":"5h","scope":null,"used":0,"resets_at":null}],"extras":[{"label":"credits","value":"62,274"}]}]}""",
        )
        assertEquals("codex", res.accounts.single().name)
        assertEquals("62,274", res.accounts.single().extras.single().value)
    }

    @Test
    fun cautionShowsTheNoticeOrHowOldTheNumbersAre() {
        val minute = 60_000L
        assertNull(usageCaution(null, null, now))
        assertNull(usageCaution(null, now - 29 * minute, now))
        assertEquals("30m ago", usageCaution(null, now - 30 * minute, now))
        assertEquals("30h ago", usageCaution(null, now - 30 * hour, now))
        assertEquals("last-known numbers", usageCaution("last-known numbers", now, now))
        val parsed = UsageJson.parse(
            """{"now": $now, "accounts": [{"name": "codex", "windows": [], "notice": "paused", "updated_at": ${now - hour}}]}""",
        )
        assertEquals("paused", buildUsageRows(parsed).single().caution)
    }
}
