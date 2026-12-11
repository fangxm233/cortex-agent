# Agenda

The agenda is one calendar of events and deadlines that you and your agents share. You manage it in
the Agenda window of the desktop app and Web UI, or on the Agenda screen of the Android app. Agents
read and change it with the `agenda_*` MCP tools. Ahead of each item, Cortex reminds you in the app,
as a system notification on desktop and Android, and as a direct message in Slack or Feishu. An item
an agent created can also wake that agent's session.

The server keeps the agenda in `$CORTEX_HOME/data/agenda.json`. Every client and every agent tool goes
through the server, so all of them see the same items.

## Items

An item is an **event**, a **deadline**, a **milestone** or a **memo**:

- An **event** has a start and, optionally, an end: a meeting, a talk, a flight.
- A **deadline** has a due time and can be checked off. A deadline that is still open after its due
  time is **overdue**. An all-day deadline becomes overdue only once its day has ended.
- A **milestone** is a single point in time, such as the day results come out: it has no end and
  nothing to check off, so it is never overdue. The agenda marks it with a green ◆ and counts down to it.
- A **memo** is an undated note or to-do: a title, a project and notes, with no time, reminders or
  repeat. It can be checked off, and it lives in the **Memos** tab rather than in the calendar.

Each item's time is a wall-clock time together with an IANA time zone, for example 14:00 in
`America/Denver`. The item keeps that clock time in its own zone, so a deadline set to 23:59 AoE
stays at 23:59 AoE wherever you read it. AoE (Anywhere on Earth, UTC−12) is the zone `Etc/GMT+12`,
and the time-zone picker lists it near the top. An **all-day** item has a date and no clock time.

An item can also carry a **location** (a place or a link), a **project**, and **notes** in plain
text, up to 8 KB. When a project is deleted, its items stay in the agenda without a project.

When an item is created without a time zone, which is what an agent does unless it names one, it
gets the agenda's **default time zone**. That starts as the server's system time zone and can be
changed in the agenda settings.

## Repeating items

An item can repeat daily, weekly (on chosen weekdays), monthly or yearly, every N days, weeks, months
or years. A repeat ends never, on a given date (inclusive), or after a number of times.

Repeats are generated in the item's own time zone: a weekly 10:00 meeting stays at 10:00 across a
daylight-saving change. A monthly repeat falls on the same day of the month and skips months that
lack that day, so an item on the 31st occurs only in months with 31 days. A yearly item on 29 February
occurs only in leap years.

Each occurrence is identified by its original date, written `<item id>@<YYYY-MM-DD>`, for example
`ag_k3j9x2pq@2026-12-14`. A repeating deadline is checked off one occurrence at a time: marking this
week's report done leaves next week's open.

Changing or deleting one occurrence of a repeating item asks how far the change reaches:

| Scope | Effect |
|---|---|
| **This occurrence** | Only this occurrence changes; deleting it leaves a gap in the series |
| **This and following** | The series ends the day before, and a new item, with its own id, continues from this occurrence with the change |
| **All occurrences** | The whole series changes |

A single occurrence can differ from its series only in its start, end, title, location, notes and
done state. A change to the kind, all-day, time zone, project, reminders or the repeat rule applies
to this and the following occurrences or to all of them.

## Reminders

Each item has up to eight reminders. A reminder is a lead time before the item's time: 0 means at
the time, and the longest is 60 days. Reminders count back from an event's start or a deadline's due
time. An all-day item's reminders count back from 09:00 on its date, in the item's time zone, so
"1 day before" an all-day deadline on 20 December arrives at 09:00 on 19 December.

New items get the default reminders for their kind, which start as **15 minutes before** for events,
**1 day and 2 hours before** for deadlines and **At time** for milestones. Each kind's defaults can be
changed in the agenda settings.

The server keeps one timer aimed at the next due reminder and checks again at least once a minute.
Reminders therefore survive server restarts and the machine sleeping:

- A reminder whose time arrives while the server is down or asleep still goes out when the server
  is back, as long as the item's own time is no more than 10 minutes in the past. Older reminders
  are dropped without a message.
- When several reminders of one occurrence are due together, one reminder goes out, worded by the
  time that is actually left. Adding an item 30 minutes ahead with the "1 day" and "2 hours"
  reminders sends a single reminder at once, saying it is 30 minutes away.
- Moving an item re-arms its reminders for the new time. Done deadlines and deleted occurrences do
  not remind.

### Where reminders go

A fired reminder goes to every channel that can reach you:

| Channel | What you get |
|---|---|
| Web UI and desktop app | A toast that stays until you dismiss it, with **View**, which opens the Agenda window on the item. While the page is not in front, a system notification takes its place: the desktop app's native notification, or the browser's when permission is granted. It follows **Settings → Notifications → System notifications · this device** |
| Android app | A notification on the high-priority **Cortex agenda reminders** channel. With **Settings → Notifications → Background notifications on this device** on, the app's background service posts it while the app is in the background. A newer reminder for the same occurrence replaces the older notification. Tapping it opens the Agenda screen on the item |
| Slack and Feishu | A direct message to the admin channel of each connected platform, while **Also remind me on Feishu / Slack** is on in the agenda settings (on by default) |
| Agent session | A turn in the session the item wakes, if it has one; see [Agent tools](#agent-tools) |

The direct message and the agent's turn read like this, in the server's language:

```
[Agenda reminder] "Paper submission" is due in 1 day (2026-12-04 23:59 AoE). Location: OpenReview. Project: paper-cvpr. Item ag_k3j9x2pq@2026-12-04.
```

The app's toasts and notifications show the item's title, the time left, the time in the device's
time zone and the location. When the item's zone differs from the device's, its own clock time
follows in parentheses.

A client that was disconnected catches up when it reconnects: the Web UI, the desktop app and the
Android background service each show the reminders they missed that fired within the last 10
minutes.

## In the app

### Desktop and Web UI

The calendar button at the top right, next to Usage and Settings, opens the **Agenda** window; so
does **View → Agenda**. The button's badge counts today's open items plus overdue deadlines.

The window opens on the current month. Its toolbar has the previous and next month, **Today**, a
**Month** / **List** / **Memos** switch, a project filter, **Show done**, the settings button and **New**.

- **Month** shows up to three items per day; a busier day shows two and a "+N" that opens the whole
  day. Deadlines carry a flag, which turns red when overdue and becomes a checkbox under the pointer
  or keyboard focus, so a deadline can be marked done from the grid; repeating items carry a repeat icon;
  done items are struck through. Clicking empty space in a day starts a new item on that date, and
  clicking an item opens it.
- **List** is one continuous scroll through past and future months, grouped by day (Today, Tomorrow,
  then dates; days without items are left out). It opens on today's group with earlier days above,
  loads more months as you near either end, marks each month with a small separator, and the title
  follows the month at the top; **Today** scrolls back to today and the arrows to the previous or next
  month. Switching views keeps the month. A past-due deadline stays on its own day, in red; while any
  are overdue, a bar above today counts them and scrolls to the earliest. A row shows the time, title
  and location, and the project while the filter shows all projects. Deadlines carry a checkbox to
  mark them done, which on a repeating deadline marks only that occurrence, and open ones show a
  countdown ("in 3h", "overdue 2d").
- **Memos** lists the memos by project (those without one first), newest on top, under a line where
  typing a title and pressing Enter adds a memo to the filtered project. Done memos collect in a
  collapsed **Done (N)** group that **Show done** opens. The month arrows and **Today** are hidden
  there, and **New** starts a memo.

An item that spans several days appears on every day it covers in both views; after its first day it
reads as all day, without a start time.

Times are shown in the device's time zone. When an item's own zone differs, a list row adds its
original time underneath, for example `12-04 23:59 AoE`.

Opening an item docks the editor on the right side of the window. It holds the type (event,
deadline, milestone or memo), **All day**, the title, the start (**Due** for a deadline) and an optional end, the time
zone, the repeat rule, the reminders (presets from **At time** to **1w before**, or a custom lead
time), the location, the project and the notes. A new item takes the project you are working in.
For an item an agent created, the editor links to that agent's session, and when the item wakes a
session, **Stop waking** turns that off. Deleting an item that does not repeat asks for confirmation;
for a repeating item, the scope question takes its place. A memo shows only the title, project and
notes; switching it to a timed type fills in a time: a deadline due tonight at 23:59 (tomorrow once
that has passed), an event at the next full hour for an hour, or a milestone today, all day. A
deadline's or memo's editor also has **Mark done**
(or **Mark not done**) next to **Delete**; it applies at once and, on a repeating deadline, only to
the opened occurrence.

The settings button opens the agenda settings: the default reminders for events, deadlines and milestones,
the default time zone agents use, **Also remind me on Feishu / Slack**, **Import ICS** and
**Export ICS**.

### Android

The **Agenda** card in the project panel lists the next three open items across all projects,
overdue deadlines first, each with its day and time, or how long it is overdue. Tapping the card
opens the Agenda screen;
tapping a row opens that item.

The Agenda screen (`/m/agenda`) opens on the same continuous list as the desktop, at today, with a
**List** / **Month** / **Memos** switch; the Memos tab has the same quick-add line.
The month view marks each day with dots; tapping a day lists its items below. **+** starts a new
item, on the selected day when one is picked. Items open in a bottom sheet with the same fields as on
desktop. The **⋯** menu holds **Show done**, the agenda settings, **Import ICS** and **Export ICS**.
Tapping a reminder notification opens this screen on the item.

## ICS import and export

The agenda reads and writes iCalendar (`.ics`) files, so items move between Cortex and Google
Calendar, Apple Calendar, Outlook or Thunderbird.

### Export

**Export ICS** downloads the items of the project chosen in the filter, or the whole agenda when the
filter shows all projects (from Android, the whole agenda). The download comes from
`GET /api/agenda/export.ics?projectId=<id>`, which accepts the same token as the rest of the Web UI.
Agents write a file on the server host with `agenda_export`.

Each item becomes an event with its time zone named by IANA id, its repeat rule, its deleted and
changed occurrences, and one alarm per reminder. A deadline or a milestone becomes an event with no duration. An
item in a fixed-offset zone such as AoE that does not repeat is written in UTC. The export also
records the kind, the done state, the original zone and the project in Cortex's own properties, and
the project as the event's category. Importing a Cortex export back therefore restores deadlines, milestones,
done states, zones and projects, and updates the same items instead of adding copies. Which session
an item wakes is not exported.

### Import

**Import ICS** opens the import panel, beside the calendar on desktop and as a sheet on Android. Pick
a **File** or paste a **Link**, set the options, and press **Preview**. **Import** becomes available
once a preview shows something to create or update; changing the source or an option asks for a new
preview, so what is imported is what was previewed.

An import reads a file or a URL fetched once by the server (`http`, `https` or `webcal`, within 10
seconds), up to 5 MB and 2,000 entries. Calendar events become events, and tasks (`VTODO`) become deadlines, done when
the task is completed.

- **Time zones**: IANA names, vendor-prefixed names such as `/mozilla.org/…/America/New_York`, and the
  common Windows zone names Outlook writes are recognized. An unknown zone, a UTC time or a time
  without a zone is read in the agenda's default time zone; an unknown zone also adds a warning.
- **Repeats**: daily, weekly (on plain weekdays), monthly and yearly rules with an interval, an end
  date or a count come through, along with removed and changed occurrences. For any other rule, such
  as "the second Tuesday of every month", only the first occurrence is imported, with a warning.
- **Reminders**: alarms before the start become reminders. An entry without alarms gets the default
  reminders for its kind, unless that option is off.

An import has these options:

| Option | Default | Effect |
|---|---|---|
| Project | As in the file | Files every imported item under one project, or under none. With **As in the file**, an item exported from Cortex keeps its project if that project exists |
| Items imported before | Update | An entry whose calendar UID matches an item already in the agenda (from an earlier import or a Cortex export) updates that item; **Skip** leaves it alone |
| Only future items | on | Skips items and series that have already ended |
| Use default reminders when the file has none | on | Gives entries without alarms the default reminders for their kind |

The preview is a dry run: it reports the counts of events, deadlines and repeating items, what would
be created, updated and skipped, the first 20 items with what would happen to each, and the
warnings, without importing anything.

Agents import with `agenda_import`, which takes a file path on the server host or a URL, and previews
with `dry_run`.

## Agent tools

Agents use six tools in the `cortex-ext` bundle; their parameters are listed in
[MCP](./mcp.md#cortex-ext).

| Tool | Purpose |
|---|---|
| `agenda_list` | Occurrences in a range (the next 14 days by default) plus open overdue deadlines and open memos, each dated entry with its time in the item's zone, in UTC, and how far from now |
| `agenda_add` | Add an event, deadline, milestone or memo |
| `agenda_update` | Change an item, one occurrence, or this and the following occurrences |
| `agenda_delete` | Delete an item, one occurrence, or this and the following occurrences |
| `agenda_import` | Import an `.ics` file or URL |
| `agenda_export` | Write an `.ics` file on the server host |

Times are given as wall-clock text in the item's zone: `"2026-12-20 14:00"`, `"2026-12-20T14:00"`, or
`"2026-12-20"` for an all-day item. A time with `Z` or an offset is converted into the item's zone.
Reminders are written as lead times such as `"1w"`, `"1d"`, `"2h"`, `"15m"`, `"1h30m"` or `"0m"`, and
weekdays as numbers (0 is Sunday) or names. An item an agent adds goes into its session's project
unless the session is in `general` or the call names another project.

```
agenda_add({
  kind: "deadline",
  title: "Paper submission",
  start: "2026-12-04 23:59",
  timezone: "Etc/GMT+12",
  reminders: ["1w", "1d", "2h"],
  wake_me: true
})
→ { "id": "ag_k3j9x2pq", "kind": "deadline", "title": "Paper submission",
    "start": "2026-12-04T23:59", "timezone": "Etc/GMT+12", "all_day": false,
    "reminders_min": [10080, 1440, 120], "status": "open", "project": "paper-cvpr",
    "wakes_session": "…",
    "next": { "occurrence": "ag_k3j9x2pq@2026-12-04", "local": "2026-12-04 23:59 AoE",
              "utc": "2026-12-05T11:59:00Z", "when": "in 6d 2h" } }
```

With `wake_me`, each reminder of the item also wakes the calling session with the reminder text, so
an agent can, for example, check a submission's status a day before it is due. The wake is an
automatic turn: like monitor and waitpoint wakes, it waits during a
[quota pause](./configuration.md#quota-pauses-and-retained-reports). If the session no longer exists,
the wake is skipped. `agenda_update` with `wake_me: false`, or **Stop waking** in the editor, turns it
off.

Claude subagents can call `agenda_list` and `agenda_export` but cannot change the agenda.

## Limits

- Reminders reach a device only while something on it is connected to the server. The Web UI and
  the desktop app deliver them while they are open. The Android app delivers them through its
  background service; with background notifications off, or after Android stops the service, only
  while the app itself is running. When no client is connected, the Slack or Feishu direct message
  is the only reminder you get, and only while it is enabled and a chat platform is configured.
- Reminders come from the server. When the server is down at an item's time and comes back more
  than 10 minutes later, that item's remaining reminders are not sent.
- The app shows times in the device's time zone; it has no setting to show another zone.
- An ICS URL is fetched once at import. Later changes to that calendar do not reach the agenda until
  you import it again.
