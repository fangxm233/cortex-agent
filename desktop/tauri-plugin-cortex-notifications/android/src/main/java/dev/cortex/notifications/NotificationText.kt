package dev.cortex.notifications

import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale
import java.util.TimeZone

internal class NotificationText(locale: String) {
    private val chinese = locale.startsWith("zh", ignoreCase = true)
    private fun label(en: String, zh: String): String = if (chinese) zh else en
    val background get() = label("Cortex background notifications", "Cortex 后台通知")
    val attention get() = label("Cortex needs your attention", "Cortex 待处理提醒")
    val replies get() = label("Cortex replies", "Cortex 回复")
    val privateContent get() = label("Open Cortex to view", "打开 Cortex 查看")
    val completion get() = label("Turn complete — tap to view", "本轮已完成，点击查看")
    val reminders get() = label("Cortex agenda reminders", "Cortex 日程提醒")

    fun session(name: String?): String =
        name?.takeIf { it.isNotBlank() } ?: label("Cortex session", "Cortex 会话")

    fun summary(count: Int?): String = when (count) {
        null -> label("Connecting — status unavailable", "连接中，状态暂不可用")
        0 -> label("Background notifications connected", "后台通知已连接")
        else -> label("Running $count ${sessionNoun(count)}", "正在运行 $count 个会话")
    }

    private fun sessionNoun(count: Int): String = if (count == 1) "session" else "sessions"

    fun alert(kind: String): String = when (kind) {
        "askUser" -> label("A session is waiting for your answer", "一个会话正在等待你的回答")
        "plan" -> label("A session is waiting for plan approval", "一个会话正在等待计划审批")
        else -> label("An approval is waiting for review", "一项审批正在等待处理")
    }

    /**
     * "Starts in 15 min · 14:00 · Room 3". Time is shown in the device zone; when the item's own
     * zone differs (an AoE deadline) its wall clock follows in parentheses.
     */
    fun reminder(reminder: Reminder, now: Long, zone: TimeZone, hour24: Boolean): String {
        val parts = mutableListOf(if (reminder.allDay) allDay(reminder, now, zone) else timed(reminder, now, zone, hour24))
        reminder.location?.let { parts.add(it) }
        return parts.joinToString(" · ")
    }

    private val locale: Locale = if (chinese) Locale.CHINESE else Locale.US

    private fun format(pattern: String, at: Long, zone: TimeZone): String =
        SimpleDateFormat(pattern, locale).apply { timeZone = zone }.format(Date(at))

    private fun dayKey(at: Long, zone: TimeZone) = format("yyyy-MM-dd", at, zone)

    private fun dayLabel(key: String, now: Long, zone: TimeZone): String? = when (key) {
        dayKey(now, zone) -> label("Today", "今天")
        dayKey(now + DAY, zone) -> label("Tomorrow", "明天")
        else -> null
    }

    private fun dateText(key: String): String {
        val utc = TimeZone.getTimeZone("UTC")
        val at = SimpleDateFormat("yyyy-MM-dd", Locale.US).apply { timeZone = utc }.parse(key)?.time ?: return key
        return format(label("MMM d", "M月d日"), at, utc)
    }

    private fun allDay(reminder: Reminder, now: Long, zone: TimeZone): String {
        val named = dayLabel(reminder.start, now, zone)
        val day = named ?: dateText(reminder.start)
        return when {
            reminder.deadline -> label("Due ${named?.lowercase(Locale.US) ?: day}", "${day}截止")
            reminder.event -> label("$day, all day", "$day · 全天")
            else -> named ?: "${neutralIn(duration(daysUntil(reminder.start, now, zone) * 24 * 60))} · $day"
        }
    }

    private fun daysUntil(key: String, now: Long, zone: TimeZone): Long {
        val utc = SimpleDateFormat("yyyy-MM-dd", Locale.US).apply { timeZone = TimeZone.getTimeZone("UTC") }
        val target = utc.parse(key)?.time ?: return 0
        val today = utc.parse(dayKey(now, zone))?.time ?: return 0
        return Math.round((target - today) / DAY.toDouble())
    }

    // Milestones, and any kind this build does not know, read neither "starts" nor "due".
    private fun neutralIn(span: String) = label("In $span", "还有 $span")

    private fun timed(reminder: Reminder, now: Long, zone: TimeZone, hour24: Boolean): String {
        val clock = if (hour24) "HH:mm" else label("h:mm a", "a h:mm")
        val day = dayKey(reminder.anchorAt, zone)
        val time = format(clock, reminder.anchorAt, zone)
        val local = when (day) {
            dayKey(now, zone) -> time
            else -> "${dayLabel(day, now, zone) ?: dateText(day)} $time"
        }
        val own = TimeZone.getTimeZone(reminder.timezone)
        val origin = if (own.getOffset(reminder.anchorAt) == zone.getOffset(reminder.anchorAt)) ""
            else " (${dateText(dayKey(reminder.anchorAt, own))} ${format(clock, reminder.anchorAt, own)} ${zoneName(reminder.timezone)})"
        return "${remaining(reminder, now)} · $local$origin"
    }

    private fun zoneName(id: String): String =
        if (id == "Etc/GMT+12") "AoE" else id.substringAfterLast('/').replace('_', ' ')

    private fun remaining(reminder: Reminder, now: Long): String {
        val left = reminder.anchorAt - now
        val span = duration(Math.round(Math.abs(left) / 60_000.0))
        if (!reminder.deadline && !reminder.event) return if (left >= 60_000) neutralIn(span) else label("Now", "现在")
        return when {
            Math.abs(left) < 60_000 -> if (reminder.deadline) label("Due now", "现在截止") else label("Starting now", "现在开始")
            left > 0 -> if (reminder.deadline) label("Due in $span", "${span}后截止") else label("Starts in $span", "${span}后开始")
            else -> if (reminder.deadline) label("Overdue by $span", "已超过截止 $span") else label("Started $span ago", "已开始 $span")
        }
    }

    private fun duration(minutes: Long): String {
        if (minutes < 60) return label("$minutes min", "$minutes 分钟")
        if (minutes < 6 * 60 && minutes % 60 != 0L) {
            val hours = minutes / 60
            val rest = minutes % 60
            return label("$hours h $rest min", "$hours 小时 $rest 分钟")
        }
        val hours = Math.round(minutes / 60.0)
        if (hours < 24) return label("$hours h", "$hours 小时")
        val days = Math.round(minutes / (24 * 60.0))
        return label(if (days == 1L) "1 day" else "$days days", "$days 天")
    }

    private companion object { const val DAY = 24 * 60 * 60_000L }
}
