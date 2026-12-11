package dev.cortex.notifications

import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test
import java.util.TimeZone

class RemindersTest {
    private val minute = 60_000L
    private val denver = TimeZone.getTimeZone("America/Denver")
    private val meeting = Reminder("ag_1@2026-12-03:1796331600000:15", "ag_1", "2026-12-03", "event",
        "Group meeting", "2026-12-03T14:00", "America/Denver", 1796331600000, 1796331600000 - 15 * minute, "Room 3")

    @Test fun liveFramePayloadParsesAndMalformedRowsAreSkipped() {
        val frame = JSONObject("""{"type":"agenda.reminder","ts":"2026-12-03T20:45:00.000Z","payload":{
          "type":"agenda.reminder","ts":"2026-12-03T20:45:00.000Z","id":"ag_1@2026-12-03:1796331600000:15",
          "itemId":"ag_1","occurrence":"2026-12-03","kind":"event","title":"Group meeting","timezone":"America/Denver",
          "start":"2026-12-03T14:00","anchorAt":1796331600000,"firedAt":1796330700000,"minutesBefore":15,
          "location":"Room 3"}}""")
        assertEquals(meeting, Protocol.reminder(frame.getJSONObject("payload")))
        val rows = Protocol.reminders("""[{"id":"x"},${frame.getJSONObject("payload")}]""")
        assertEquals(listOf(meeting.id), rows.map { it.id })
    }

    @Test fun catchUpSkipsShownAndStaleRemindersAndKeepsTheWatermarkMonotonic() {
        val now = meeting.firedAt + 5 * minute
        val stale = meeting.copy(id = "stale", firedAt = now - 11 * minute)
        val shown = meeting.copy(id = "shown")
        val later = meeting.copy(id = "later", firedAt = meeting.firedAt + minute)
        val missed = Reminders.missed(listOf(later, stale, shown, meeting, meeting), setOf("shown"), now)
        assertEquals(listOf(meeting.id, "later"), missed.map { it.id })
        assertEquals(later.firedAt, Reminders.watermark(0, listOf(meeting, later)))
        assertEquals(now, Reminders.watermark(now, listOf(meeting)))
        assertEquals(now, Reminders.watermark(now, emptyList()))
    }

    @Test fun shownRemindersAndWatermarkSurviveRestartAndClear() {
        val ledger = ActionLedger()
        assertTrue(ledger.rememberReminder("one"))
        assertFalse(ledger.rememberReminder("one"))
        ledger.reminderSince = 42
        val restored = ActionLedger(ledger.json())
        assertFalse(restored.rememberReminder("one"))
        assertEquals(42, restored.reminderSince)
        repeat(Reminders.MEMORY) { restored.rememberReminder("r$it") }
        assertEquals(Reminders.MEMORY, restored.reminders.size)
        assertFalse("one" in restored.reminders)
        restored.clear()
        assertEquals(0, restored.reminderSince)
        assertTrue(restored.reminders.isEmpty())
    }

    @Test fun agendaTapTargetRoundTrips() {
        val action = Action("scope", "agenda", projectId = "p", itemId = "ag_1", occurrence = "2026-12-03")
        val ledger = ActionLedger()
        ledger.issued[action.actionId] = Issued(action, "tag", false)
        val captured = ActionLedger(ledger.json()).capture(action.actionId, "scope")
        assertEquals(action, captured)
        assertEquals("ag_1", captured!!.json().getString("itemId"))
        assertEquals("2026-12-03", captured.json().getString("occurrence"))
    }

    @Test fun bodyShowsRemainingTimeLocalTimeAndLocation() {
        val text = NotificationText("en")
        assertEquals("Starts in 15 min · 14:00 · Room 3", text.reminder(meeting, meeting.firedAt, denver, true))
        assertEquals("Starts in 15 min · 2:00 PM · Room 3", text.reminder(meeting, meeting.firedAt, denver, false))
        assertEquals("Started 5 min ago · 14:00 · Room 3",
            text.reminder(meeting, meeting.anchorAt + 5 * minute, denver, true))
        assertEquals("现在开始 · 14:00 · Room 3", NotificationText("zh-CN").reminder(meeting, meeting.anchorAt, denver, true))
    }

    @Test fun aoeDeadlineShowsDeviceTimeAndItsOwnWallClock() {
        val ddl = Reminder("d", "ag_2", "2026-12-04", "deadline", "Paper", "2026-12-04T23:59", "Etc/GMT+12",
            1796471940000, 1796471940000 - 1440 * minute)
        assertEquals("Due in 1 day · Tomorrow 04:59 (Dec 4 23:59 AoE)",
            NotificationText("en").reminder(ddl, ddl.firedAt, denver, true))
        assertEquals("6 小时后截止 · 明天 04:59 (12月4日 23:59 AoE)",
            NotificationText("zh").reminder(ddl, ddl.anchorAt - 360 * minute, denver, true))
        assertEquals("Due in 1 h 30 min · 04:59 (Dec 4 23:59 AoE)",
            NotificationText("en").reminder(ddl, ddl.anchorAt - 90 * minute, denver, true))
    }

    @Test fun milestonesAndUnknownKindsUseNeutralWording() {
        val results = meeting.copy(kind = "milestone", title = "RSS results")
        val en = NotificationText("en")
        val zh = NotificationText("zh")
        assertEquals("In 15 min · 14:00 · Room 3", en.reminder(results, results.firedAt, denver, true))
        assertEquals("还有 15 分钟 · 14:00 · Room 3", zh.reminder(results, results.firedAt, denver, true))
        assertEquals("Now · 14:00 · Room 3", en.reminder(results, results.anchorAt, denver, true))
        assertEquals("现在 · 14:00 · Room 3", zh.reminder(results, results.anchorAt + 5 * minute, denver, true))
        assertEquals("还有 3 天 · 12月3日 14:00 · Room 3",
            zh.reminder(results, results.anchorAt - 3 * 1440 * minute, denver, true))
        assertEquals("In 3 days · Dec 3 14:00 · Room 3",
            en.reminder(results.copy(kind = "checkpoint"), results.anchorAt - 3 * 1440 * minute, denver, true))
        val shanghai = TimeZone.getTimeZone("Asia/Shanghai")
        val day = Reminder("m", "ag_4", "2026-12-20", "milestone", "Results", "2026-12-20", "Asia/Shanghai",
            1797728400000, 1797728400000)
        assertEquals("今天", zh.reminder(day, day.anchorAt, shanghai, true))
        assertEquals("Tomorrow", en.reminder(day, day.anchorAt - 1440 * minute, shanghai, true))
        assertEquals("还有 3 天 · 12月20日", zh.reminder(day, day.anchorAt - 3 * 1440 * minute, shanghai, true))
        assertEquals("In 3 days · Dec 20 · 线上", en.reminder(day.copy(location = "线上"), day.anchorAt - 3 * 1440 * minute, shanghai, true))
    }

    @Test fun allDayItemsNameTheDayInsteadOfAClockTime() {
        val shanghai = TimeZone.getTimeZone("Asia/Shanghai")
        val ddl = Reminder("a", "ag_3", "2026-12-20", "deadline", "Report", "2026-12-20", "Asia/Shanghai",
            1797728400000, 1797728400000 - 1440 * minute, "线上")
        val zh = NotificationText("zh")
        assertEquals("明天截止 · 线上", zh.reminder(ddl, ddl.firedAt, shanghai, true))
        assertEquals("12月20日截止 · 线上", zh.reminder(ddl, ddl.anchorAt - 10 * 1440 * minute, shanghai, true))
        assertEquals("Due today", NotificationText("en").reminder(ddl.copy(location = null), ddl.anchorAt, shanghai, true))
        assertEquals("Dec 20, all day", NotificationText("en")
            .reminder(ddl.copy(kind = "event", location = null), ddl.anchorAt - 3 * 1440 * minute, shanghai, true))
    }
}
