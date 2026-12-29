package com.tachibanayu24.agentnotifier.data

import com.tachibanayu24.agentnotifier.R
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class AgentTest {
    @Test
    fun knownAgentsHaveTheirOwnLogo() {
        assertEquals("Claude Code", agentMark("claude")?.label)
        assertEquals(R.drawable.ic_clawd, agentMark("claude")?.icon)
        assertEquals("Codex", agentMark("codex")?.label)
        assertEquals(R.drawable.ic_codex, agentMark("codex")?.icon)
    }

    @Test
    fun unknownAgentIsShownByItsId() {
        val mark = agentMark("some-new-agent")
        assertEquals("some-new-agent", mark?.label)
        assertEquals(R.drawable.ic_agent, mark?.icon)
    }

    @Test
    fun sessionWithoutAgentHasNoMark() {
        assertNull(agentMark(null))
        assertNull(agentMark(""))
    }
}
