package com.tachibanayu24.agentnotifier.widget

import com.tachibanayu24.agentnotifier.data.Session
import com.tachibanayu24.agentnotifier.data.SessionState
import com.tachibanayu24.agentnotifier.data.SessionsJson
import com.tachibanayu24.agentnotifier.data.SessionsResponse
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

private const val SEC = 1_000L
private const val MIN = 60 * SEC
private const val HOUR = 60 * MIN
private const val DAY = 24 * HOUR

class FormatElapsedTest {
    @Test
    fun underAMinuteIsNow() {
        assertEquals("now", formatElapsed(0))
        assertEquals("now", formatElapsed(59 * SEC))
    }

    @Test
    fun negativeIsNow() {
        assertEquals("now", formatElapsed(-5 * MIN))
    }

    @Test
    fun minutes() {
        assertEquals("now", formatElapsed(MIN))
        assertEquals("3m", formatElapsed(3 * MIN + 59 * SEC))
        assertEquals("59m", formatElapsed(59 * MIN + 59 * SEC))
    }

    @Test
    fun hours() {
        assertEquals("1h", formatElapsed(HOUR))
        assertEquals("2h", formatElapsed(2 * HOUR + 59 * MIN))
        assertEquals("23h", formatElapsed(DAY - 1))
    }

    @Test
    fun days() {
        assertEquals("24h", formatElapsed(DAY))
        assertEquals("12d", formatElapsed(12 * DAY + 5 * HOUR))
    }
}

class WidgetRowsTest {
    @Test
    fun rowsWithTheSameIdAreDistinctEvenWhenMachineLabelsAreHidden() {
        val pair = listOf(session(), session(agent = "codex"))
        val rows = buildWidgetRows(SessionsResponse(0, pair))
        val multi = buildWidgetRows(SessionsResponse(0, pair + session(machine = "mini")))
        assertEquals(2, rows.map { it.sessionKey }.distinct().size)
        assertEquals(3, multi.map { it.sessionKey }.distinct().size)
        assertEquals(rows.first().sessionKey, multi.first().sessionKey)
    }

    @Test
    fun unknownMachineHasItsOwnKeyAndNoEmptyLabel() {
        val rows = buildWidgetRows(
            SessionsJson.parse(
                """{"now":10,"sessions":[
                  {"session_id":"s","machine":"m","cwd":"/x","state":"waiting","since":1},
                  {"session_id":"s","cwd":"/x","state":"working","since":2}
                ]}""",
            ),
        )
        assertEquals(listOf("m", null), rows.map { it.machine })
        assertEquals(2, rows.map { it.sessionKey }.distinct().size)
    }

    private fun session(
        id: String = "s1",
        machine: String = "MacBook",
        workspace: String? = "Factory kitting",
        name: String? = "通知の実装",
        cwd: String = "/Users/x/factory",
        state: SessionState = SessionState.Working,
        since: Long = 0,
        url: String? = "https://claude.ai/code/session_$id",
        agent: String? = "claude",
        machineColor: String? = null,
    ) = Session(sessionId = id, machine = machine, machineColor = machineColor, agent = agent, workspace = workspace, name = name, cwd = cwd, state = state, since = since, url = url)

    @Test
    fun buildsRow() {
        val rows = buildWidgetRows(SessionsResponse(now = 3 * MIN, sessions = listOf(session())))
        assertEquals(
            listOf(
                WidgetRow(
                    sessionId = "s1",
                    sessionKey = "session:claude:s1:MacBook",
                    state = SessionState.Working,
                    agent = "claude",
                    title = "Factory kitting",
                    name = "通知の実装",
                    machine = null,
                    elapsed = "3m",
                    url = "https://claude.ai/code/session_s1",
                ),
            ),
            rows,
        )
    }

    @Test
    fun rowCarriesTheAgentAndTreatsBlankAsUnknown() {
        val rows = buildWidgetRows(
            SessionsResponse(now = 0, sessions = listOf(session("a", agent = "codex"), session("b", agent = null), session("c", agent = " "))),
        )
        assertEquals(listOf("codex", null, null), rows.map { it.agent })
    }

    @Test
    fun onlyHttpsUrlIsKept() {
        val rows = buildWidgetRows(
            SessionsResponse(now = 0, sessions = listOf(session("a", url = "intent://x"), session("b", url = ""), session("c", url = null))),
        )
        assertEquals(listOf(null, null, null), rows.map { it.url })
    }

    @Test
    fun titleFallsBackToLastDirOfCwd() {
        val row = buildWidgetRows(
            SessionsResponse(now = 0, sessions = listOf(session(workspace = null, cwd = "/Users/x/factory/"))),
        ).single()
        assertEquals("factory", row.title)
    }

    @Test
    fun blankWorkspaceAlsoFallsBack() {
        val row = buildWidgetRows(
            SessionsResponse(now = 0, sessions = listOf(session(workspace = "  ", cwd = "/a/b"))),
        ).single()
        assertEquals("b", row.title)
    }

    @Test
    fun rootCwdStaysAsIs() {
        val row = buildWidgetRows(SessionsResponse(now = 0, sessions = listOf(session(workspace = null, cwd = "/")))).single()
        assertEquals("/", row.title)
    }

    @Test
    fun blankNameIsHidden() {
        val row = buildWidgetRows(SessionsResponse(now = 0, sessions = listOf(session(name = "")))).single()
        assertNull(row.name)
    }

    @Test
    fun machineShownOnlyWhenTwoOrMore() {
        val single = buildWidgetRows(
            SessionsResponse(now = 0, sessions = listOf(session(id = "a"), session(id = "b"))),
        )
        assertEquals(listOf(null, null), single.map { it.machine })

        val multi = buildWidgetRows(
            SessionsResponse(
                now = 0,
                sessions = listOf(session(id = "a", machine = "MacBook"), session(id = "b", machine = "mini")),
            ),
        )
        assertEquals(listOf("MacBook", "mini"), multi.map { it.machine })
    }

    @Test
    fun keepsOrderAndElapsedFromServerNow() {
        val rows = buildWidgetRows(
            SessionsResponse(
                now = 2 * DAY,
                sessions = listOf(
                    session(id = "a", since = 2 * DAY - 2 * HOUR),
                    session(id = "b", since = 0),
                ),
            ),
        )
        assertEquals(listOf("a" to "2h", "b" to "2d"), rows.map { it.sessionId to it.elapsed })
    }

    @Test
    fun emptyUrlBecomesNull() {
        val row = buildWidgetRows(SessionsResponse(now = 0, sessions = listOf(session(url = "")))).single()
        assertNull(row.url)
    }

    @Test
    fun machineColorIsCarriedOnlyWhenTheMachineIsShown() {
        val one = buildWidgetRows(SessionsResponse(now = 0, sessions = listOf(session(machineColor = "#f5a9c8"))))
        assertEquals(listOf<Long?>(null), one.map { it.machineColor })
        val two = buildWidgetRows(
            SessionsResponse(
                now = 0,
                sessions = listOf(
                    session(id = "a", machine = "MacBook", machineColor = "#f5a9c8"),
                    session(id = "b", machine = "mini", machineColor = "#7DCFFF"),
                    session(id = "c", machine = "old", machineColor = null),
                ),
            ),
        )
        assertEquals(listOf(0xFFF5A9C8L, 0xFF7DCFFFL, null), two.map { it.machineColor })
    }

    @Test
    fun longMachineNameIsCutInTheLabel() {
        assertEquals("M4MBA", machineLabel("M4MBA"))
        assertEquals("12345678", machineLabel("12345678"))
        assertEquals("yutos-m…", machineLabel("yutos-macbook-air"))
    }

    @Test
    fun labelInkFollowsTheBrightnessOfTheColor() {
        assertEquals(listOf(true, true, true), listOf(0xFFF5A9C8L, 0xFF7DCFFFL, 0xFFFFFFFFL).map(::isLight))
        assertEquals(listOf(false, false, false), listOf(0xFF1A1B26L, 0xFF000000L, 0xFF3B4261L).map(::isLight))
    }

    @Test
    fun onlyRrggbbIsReadAsAColor() {
        assertEquals(0xFF000000L, parseRgb("#000000"))
        for (bad in listOf(null, "", "pink", "#fff", "#f5a9c8ff", "f5a9c8", "#f5a9cg")) assertNull(bad, parseRgb(bad))
    }

    @Test
    fun emptySessions() {
        assertEquals(emptyList<WidgetRow>(), buildWidgetRows(SessionsResponse(now = 0, sessions = emptyList())))
    }
}

class StateSummaryTest {
    private fun row(state: SessionState) =
        WidgetRow(sessionId = "s", state = state, title = "t", name = null, machine = null, elapsed = "1m", url = null)

    @Test
    fun countsRowsPerState() {
        val rows = listOf(row(SessionState.Working), row(SessionState.Idle), row(SessionState.Working), row(SessionState.Waiting))
        assertEquals(StateSummary(working = 2, waiting = 1, idle = 1), summarize(rows))
    }

    @Test
    fun emptyIsAllZero() {
        assertEquals(StateSummary(0, 0, 0), summarize(emptyList()))
    }

    @Test
    fun labelsAreShortAndFixedWidth() {
        assertEquals(listOf("RUN ", "WAIT", "IDLE"), SessionState.entries.map { stateLabel(it) })
    }

    @Test
    fun syncTimeIsHoursAndMinutes() {
        assertEquals("09:05", formatClock(hour = 9, minute = 5))
        assertEquals("--:--", formatSyncTime(0L))
    }
}

