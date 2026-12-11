package dev.cortex.notifications

internal object Reminders {
    const val MEMORY = 200
    // Matches the server: a reminder missed by more than this is stale, not news.
    const val CATCH_UP_MS = 10 * 60_000L

    /** Reminders fired while the stream was down that are still worth showing, oldest first. */
    fun missed(rows: List<Reminder>, shown: Set<String>, now: Long): List<Reminder> =
        rows.filter { it.id !in shown && now - it.firedAt <= CATCH_UP_MS }
            .distinctBy { it.id }.sortedBy { it.firedAt }

    /** The next `since`: the newest firedAt the server has reported, never moving back. */
    fun watermark(since: Long, rows: List<Reminder>): Long =
        maxOf(since, rows.maxOfOrNull { it.firedAt } ?: since)
}
