package dev.cortex.notifications

import org.json.JSONArray
import org.json.JSONObject
import java.io.IOException
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicLong

internal class Reconciler(
    private val state: NotificationState,
    private val presenter: NotificationPresenter,
    private val lease: Long,
    connection: Connection,
    private val permissionLost: () -> Unit,
) {
    private val transport = CortexTransport(connection)
    private val snapshots = Executors.newSingleThreadScheduledExecutor()
    private val stream = Executors.newSingleThreadScheduledExecutor()
    private val closed = AtomicBoolean(false)
    private val queued = AtomicBoolean(false)
    private val revision = AtomicLong(0)
    @Volatile private var connected = false
    private var retrySeconds = 2L

    fun start() {
        refreshSoon()
        snapshots.scheduleWithFixedDelay({ refreshSoon() }, 60, 60, TimeUnit.SECONDS)
        stream.execute(::listen)
    }

    fun resume() {
        // Web focus/visibility and configure can all follow the same Activity
        // resume. Keep the healthy stream: cancelling it here turned each hint
        // into a disconnect and escalated the reconnect backoff to 60 seconds.
        refreshSoon()
    }

    private fun refreshSoon() {
        if (closed.get() || !queued.compareAndSet(false, true)) return
        runCatching {
            snapshots.schedule({ queued.set(false); refresh() }, 750, TimeUnit.MILLISECONDS)
        }
    }

    private fun listen() {
        if (closed.get()) return
        val started = System.nanoTime()
        try { transport.subscribe(::frame) } catch (_: Exception) { /* Reconcile on reconnect. */ }
        connectionChanged(false)
        if (closed.get()) return
        val stable = System.nanoTime() - started > TimeUnit.SECONDS.toNanos(30)
        retrySeconds = if (stable) 2 else (retrySeconds * 2).coerceAtMost(60)
        runCatching { stream.schedule(::listen, retrySeconds, TimeUnit.SECONDS) }
    }

    private fun frame(frame: SseFrame) {
        when (frame.event) {
            "connected" -> connectionChanged(true)
            "message" -> changed(frame.data)
            "serialized-error", "return" -> throw IOException("Subscription ended")
        }
    }

    private fun changed(data: String) {
        val json = JSONObject(data)
        val event = json.getString("type")
        if (event == CortexTransport.REMINDER_EVENT) { reminder(json.optJSONObject("payload")); return }
        if (event !in CortexTransport.EVENTS && event != "ui-subscribe.dropped") return
        apply { revision.incrementAndGet(); refreshSoon() }
    }

    // A live reminder is shown as is; only the snapshot path applies the catch-up window, so a
    // device clock that disagrees with the server cannot drop a fresh reminder.
    private fun reminder(payload: JSONObject?) {
        val reminder = payload?.let { runCatching { Protocol.reminder(it) }.getOrNull() } ?: return
        apply { presenter.reminder(reminder, System.currentTimeMillis()) }
    }

    private fun connectionChanged(value: Boolean) {
        apply {
            connected = value
            revision.incrementAndGet()
            if (value) refreshSoon() else presenter.updateSummary(null)
        }
    }

    private fun refresh() {
        if (closed.get()) return
        val version = revision.get()
        // Executions are listed before sessions so every row's session is already present
        // in that snapshot; an unknown session is genuinely not a direct conversation.
        val executions = executions()
        refreshSessions(version)?.let { refreshCompletions(version, executions, it) }
        refreshApprovals()
        refreshReminders()
    }

    // The stream misses whatever fired while it was down; the server keeps the last 100. The
    // first run only sets the watermark, so enabling notifications never replays old reminders.
    // A server without the agenda fails this query, which is ignored like a missed snapshot.
    private fun refreshReminders() {
        var since = 0L
        apply {
            if (state.ledger.reminderSince == 0L) {
                state.ledger.reminderSince = System.currentTimeMillis()
                state.save()
                return@apply
            }
            since = state.ledger.reminderSince
        }
        if (since == 0L) return
        val rows = runCatching {
            Protocol.reminders(transport.query("agenda.recentReminders", JSONObject().put("since", since)).toString())
        }.getOrNull() ?: return
        apply {
            val now = System.currentTimeMillis()
            // Shown ids are remembered first, so a post that throws leaves the watermark behind
            // and the next pass resumes with the rest.
            Reminders.missed(rows, state.ledger.reminders, now).forEach { presenter.reminder(it, now) }
            state.ledger.reminderSince = Reminders.watermark(state.ledger.reminderSince, rows)
            state.save()
        }
    }

    private fun refreshSessions(version: Long): List<Session>? {
        return try {
            val sessions = Protocol.sessions(transport.query("sessions.list", JSONObject().put("origin", "direct")).toString())
            val awaiting = sessions.filter { it.awaiting }
            applySnapshot(version) {
                presenter.updateSummary(if (connected) sessions.count { it.running } else null)
                presenter.removeInactiveSessions(awaiting.map { it.id }.toSet())
            }
            refreshInteractions(version, awaiting)
            sessions
        } catch (_: Exception) {
            applySnapshot(version) {
                transport.interruptSubscription()
                presenter.updateSummary(null)
            }
            null
        }
    }

    private fun refreshInteractions(version: Long, awaiting: List<Session>) {
        for (session in awaiting) {
            if (closed.get() || version != revision.get()) return
            val alerts = pending(session) ?: continue
            applySnapshot(version) { presenter.reconcile("session:${session.id}", alerts) }
        }
    }

    // One extra list request per refresh while the page owns completions; details are read
    // only for rows this device has never decided, so steady state adds nothing.
    private fun executions(): List<ExecutionRow>? {
        if (!state.completionNotifications) return null
        return runCatching {
            val input = JSONObject().put("status", JSONArray(listOf("completed"))).put("limit", WINDOW)
            Protocol.executions(transport.query("executions.list", input).toString())
        }.getOrNull()
    }

    private fun refreshCompletions(version: Long, rows: List<ExecutionRow>?, sessions: List<Session>) {
        if (rows == null || version != revision.get()) return
        val checkpoint = checkpoint() ?: return
        val scan = Completions.scan(rows, checkpoint.second, sessions.associateBy { it.id }, checkpoint.first, ::detail)
        applySnapshot(version) { presenter.completions(scan, state.visibleSessionId) }
    }

    // A failed query keeps its checkpoint, so nothing is decided without an answer.
    private fun checkpoint(): Pair<Boolean, Set<String>>? {
        var value: Pair<Boolean, Set<String>>? = null
        apply { value = state.ledger.completionBaseline to state.ledger.completions.toSet() }
        return value
    }

    private fun detail(id: String): ExecutionDetail? {
        if (closed.get()) return null
        return runCatching {
            Protocol.executionDetail(transport.query("executions.get", JSONObject().put("executionId", id)) as JSONObject)
        }.getOrNull()
    }

    private fun applySnapshot(version: Long, block: () -> Unit) {
        apply {
            if (version != revision.get()) { refreshSoon(); return@apply }
            block()
        }
    }

    private fun pending(session: Session): List<Alert>? {
        // This existing endpoint uses web:<sessionId>, unlike sessions.list which
        // checks the session's actual channel. Non-web direct sessions can report
        // awaitingInput without retrievable details. Do not invent request IDs.
        // One request at a time bounds concurrency; no transcripts are fetched.
        return runCatching {
            val body = transport.query("sessions.pendingInteraction", JSONObject().put("sessionId", session.id))
            Protocol.interactions(session, body as JSONObject)
        }.getOrNull()
    }

    private fun refreshApprovals() {
        runCatching {
            val alerts = Protocol.approvals(transport.query("approvals.list", JSONObject().put("status", "pending")).toString())
            apply { presenter.reconcile("approvals", alerts) }
        }
    }

    private fun apply(block: () -> Unit) {
        synchronized(state) {
            if (closed.get() || !state.accepts(lease)) return
            if (!presenter.canRun()) { permissionLost(); return }
            runCatching(block)
        }
    }

    fun close() {
        closed.set(true)
        transport.close()
        snapshots.shutdownNow()
        stream.shutdownNow()
    }

    companion object {
        // Bounds one snapshot: far more finished runs than a device can fall behind by.
        const val WINDOW = 50
    }
}
