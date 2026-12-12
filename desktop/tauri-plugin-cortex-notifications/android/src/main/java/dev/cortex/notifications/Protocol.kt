package dev.cortex.notifications

import okhttp3.HttpUrl.Companion.toHttpUrl
import org.json.JSONArray
import org.json.JSONObject
import java.security.MessageDigest
import java.util.UUID

internal fun digest(value: String): String = MessageDigest.getInstance("SHA-256")
    .digest(value.toByteArray(Charsets.UTF_8)).joinToString("") { "%02x".format(it) }

internal data class Connection(
    val serverUrl: String, val token: String, val enabled: Boolean, val locale: String,
) {
    val scope: String get() = if (serverUrl.isEmpty()) "" else digest("$serverUrl\n$token")
    val ready: Boolean get() = enabled && serverUrl.isNotEmpty() && token.isNotEmpty()
    override fun toString(): String = "Connection(scope=$scope, enabled=$enabled)"
    fun disconnected(): Connection = copy(serverUrl = "", token = "")

    companion object {
        fun create(url: String, token: String, enabled: Boolean, locale: String): Connection {
            val parsed = url.toHttpUrl()
            require(parsed.isHttps && parsed.username.isEmpty() && parsed.password.isEmpty())
            require(parsed.query == null && parsed.fragment == null)
            require(token.isNotBlank() && token.all { it.code in 32..126 })
            return Connection(parsed.toString().trimEnd('/'), token, enabled, locale)
        }
    }
}

internal data class Action(
    val scope: String, val kind: String, val sessionId: String? = null,
    val projectId: String? = null, val approvalId: String? = null,
    val actionId: String = UUID.randomUUID().toString(),
    val itemId: String? = null, val occurrence: String? = null,
) {
    fun json(): JSONObject = JSONObject().put("actionId", actionId).put("scope", scope)
        .put("kind", kind).put("sessionId", sessionId).put("projectId", projectId)
        .put("approvalId", approvalId).put("itemId", itemId).put("occurrence", occurrence)

    companion object {
        fun parse(json: JSONObject): Action = Action(
            json.getString("scope"), json.getString("kind"), json.optional("sessionId"),
            json.optional("projectId"), json.optional("approvalId"), json.getString("actionId"),
            json.optional("itemId"), json.optional("occurrence"),
        )
    }
}

internal fun JSONObject.optional(key: String): String? =
    if (isNull(key)) null else getString(key).takeIf { it.isNotBlank() }

internal data class Session(
    val id: String, val projectId: String?, val running: Boolean, val awaiting: Boolean,
    val background: Boolean = false, val name: String? = null, val worker: Boolean = false,
)
internal data class Alert(
    val key: String, val owner: String, val kind: String,
    val sessionId: String? = null, val projectId: String? = null, val approvalId: String? = null,
)

/** An `AgendaReminderFired` payload; `start` is the wall clock in `timezone`, a bare date when all-day. */
internal data class Reminder(
    val id: String, val itemId: String, val occurrence: String, val kind: String, val title: String,
    val start: String, val timezone: String, val anchorAt: Long, val firedAt: Long,
    val location: String? = null, val projectId: String? = null,
) {
    val allDay: Boolean get() = !start.contains('T')
    // "deadline" is the name older servers send for a dated task.
    val task: Boolean get() = kind == "task" || kind == "deadline"
}

internal object Protocol {
    fun queryData(body: String): Any = JSONObject(body).getJSONObject("result").get("data")

    fun sessions(body: String): List<Session> = objects(JSONArray(body))
        .filter { it.optString("origin", "direct") == "direct" }
        .map {
            Session(requiredId(it, "sessionId"), it.optional("projectId"),
                boolean(it, "running"), boolean(it, "awaitingInput"),
                it.optBoolean("backgroundRunning", false), it.optional("label") ?: requiredId(it, "sessionId").take(8),
                it.optional("teamLeadId") != null)
        }.groupBy { it.id }.values.map { rows ->
            // Count IDs, not rows. An inactive duplicate must not hide another
            // row's live turn/background hold or pending interaction.
            rows.first().copy(running = rows.any { it.running }, awaiting = rows.any { it.awaiting },
                background = rows.any { it.background })
        }

    // Only identity and outcome are read. Prompts, labels and final agent output
    // stay on the server: a background notification never carries transcript text.
    fun executions(body: String): List<ExecutionRow> = objects(JSONArray(body)).map {
        // optString disagrees on JSON null between Android and the JVM test artifact.
        ExecutionRow(requiredId(it, "id"), it.optional("finishedAt") ?: "")
    }

    fun executionDetail(body: JSONObject): ExecutionDetail = ExecutionDetail(
        body.getString("status"), body.optional("sessionId"), body.optional("projectId"))

    fun interactions(session: Session, body: JSONObject): List<Alert> =
        listOf("askUser", "plan").mapNotNull { kind -> interaction(session, body, kind) }

    private fun interaction(session: Session, body: JSONObject, kind: String): Alert? {
        require(body.has(kind))
        if (body.isNull(kind)) return null
        val requestId = requiredId(body.getJSONObject(kind), "requestId")
        val key = digest(JSONArray(listOf(session.id, requestId, kind)).toString())
        return Alert(key, "session:${session.id}", kind, session.id, session.projectId)
    }

    fun approvals(body: String): List<Alert> = objects(JSONArray(body)).map {
        val id = requiredId(it, "id")
        require(it.getString("status") == "pending")
        Alert(digest("approval:$id"), "approvals", "approval", approvalId = id)
    }.distinctBy { it.key }

    fun reminder(json: JSONObject): Reminder = Reminder(
        requiredId(json, "id"), requiredId(json, "itemId"), requiredId(json, "occurrence"),
        json.getString("kind"), json.getString("title"), requiredId(json, "start"),
        json.getString("timezone"), json.getLong("anchorAt"), json.getLong("firedAt"),
        json.optional("location"), json.optional("projectId"),
    )

    // One malformed row must not hide the others.
    fun reminders(body: String): List<Reminder> =
        objects(JSONArray(body)).mapNotNull { runCatching { reminder(it) }.getOrNull() }

    private fun boolean(json: JSONObject, key: String): Boolean {
        val value = json.get(key)
        require(value is Boolean)
        return value
    }

    private fun requiredId(json: JSONObject, key: String): String =
        json.getString(key).also { require(it.isNotBlank()) }

    fun objects(array: JSONArray): List<JSONObject> =
        (0 until array.length()).map { array.getJSONObject(it) }
}
