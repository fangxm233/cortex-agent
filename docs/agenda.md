# Agenda

The agenda is one calendar of events and tasks that you and your agents share. You manage it in
the Agenda window of the desktop app and Web UI, or on the Agenda screen of the Android app. Agents
read and change it with the `agenda_*` MCP tools. Ahead of each item, Cortex reminds you in the app,
as a system notification on desktop and Android, and as a direct message in Slack or Feishu. An item
an agent created can also wake that agent's session.

The server keeps the agenda in `$CORTEX_HOME/data/agenda.json`. Every client and every agent tool goes
through the server, so all of them see the same items. A file that still holds deadlines, milestones
or memos is read as tasks, events and undated tasks, and the first such read keeps a copy of the
original as `agenda.json.v1.bak`.

## Items

An item is an **event** or a **task**:

- An **event** happens at a time: a meeting, a talk, a flight, a conference, the day results come
  out. It has a start and, optionally, an end; without an end it is a point in time.
- A **task** is something to do, and can be checked off. Its start is its **due** time: a paper
  deadline, a report due Friday. A task that is still open after its due time is **overdue**; an
  all-day task becomes overdue only once its day has ended. A task can also have no date at all, an
  **undated task**: a title, a project and notes, with no time, reminders or repeat.

Each item's time is a wall-clock time together with an IANA time zone, for example 14:00 in
`America/Denver`. The item keeps that clock time in its own zone, so a task due at 23:59 AoE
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
`ag_k3j9x2pq@2026-12-14`. A repeating task is checked off one occurrence at a time: marking this
week's report done leaves next week's open.

Changing or deleting one occurrence of a repeating item asks how far the change reaches:

| Scope | Effect |
|---|---|
| **This occurrence** | Only this occurrence changes; deleting it leaves a gap in the series |
| **This and following** | The series ends the day before, and a new item, with its own id, continues from this occurrence with the change |
| **All occurrences** | The whole series changes |

A single occurrence can differ from its series only in its start, end, title, location, notes and
done state. A change to the kind, all-day, time zone, project, reminders or the repeat rule applies
to this and the following occurrences or to all of them. Taking a repeating task's date away makes the
whole series one undated task, so it applies to all occurrences.

## Reminders

Each item has up to eight reminders. A reminder is a lead time before the item's time: 0 means at
the time, and the longest is 60 days. Reminders count back from an event's start or a task's due
time. An all-day item's reminders count back from 09:00 on its date, in the item's time zone, so
"1 day before" an all-day task due on 20 December arrives at 09:00 on 19 December. An undated task
has no reminders.

New items get the default reminders for their kind, which start as **15 minutes before** for events
and **1 day and 2 hours before** for tasks. Each kind's defaults can be changed in the agenda settings.

The server keeps one timer aimed at the next due reminder and checks again at least once a minute.
Reminders therefore survive server restarts and the machine sleeping:

- A reminder whose time arrives while the server is down or asleep still goes out when the server
  is back, as long as the item's own time is no more than 10 minutes in the past. Older reminders
  are dropped without a message.
- When several reminders of one occurrence are due together, one reminder goes out, worded by the
  time that is actually left. Adding an item 30 minutes ahead with the "1 day" and "2 hours"
  reminders sends a single reminder at once, saying it is 30 minutes away.
- Moving an item re-arms its reminders for the new time. Done tasks and deleted occurrences do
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
[Agenda reminder] Paper submission: Due in 1 day · Dec 5 04:59 (Dec 4 23:59 AoE). Location: OpenReview. Project: paper-cvpr. Item ag_k3j9x2pq@2026-12-04.
```

The wording follows the kind: an event reads "In 15 minutes · 10:00" and, at its time, "Now · 10:00";
a task reads "Due in 2 hours · 23:59" and, at its time, "Due now". An all-day item reads "Today",
"Tomorrow" or "In 3 days · Dec 20" (for a task, "Due today", "Due tomorrow", "Due in 3 days · Dec 20").
The time is the server's; when the item's zone differs, its own clock time follows in parentheses.

The app's toasts and notifications show the item's title, the time left in the same words, the time
in the device's time zone and the location, with the item's own clock time in parentheses when its
zone differs from the device's.

A client that was disconnected catches up when it reconnects: the Web UI, the desktop app and the
Android background service each show the reminders they missed that fired within the last 10
minutes.

## In the app

### Desktop and Web UI

The calendar button at the top right, next to Usage and Settings, opens the **Agenda** window; so
does **View → Agenda**. The button's badge counts today's events that have not ended yet, the open
tasks due today, and overdue tasks; an event drops out of the count once it ends.

The window opens on the current month. Its header is one row: the previous and next month,
**Today** and the month's name on the left; a **Month** / **List** / **Tasks** switch, the project
filter, the **⋯** menu, **New** and close on the right. The **⋯** menu holds **Show done**,
**Import ICS…**, **Export ICS** and **Settings…**.

Each project has its own colour, the same in every view and in light and dark themes; items without
a project take the accent colour. An event is marked with a dot in its project's colour (a short bar in
the list), and a task with a ring in that colour, which turns red when the task is overdue. Clicking
a ring checks the task off; on a repeating task, only that occurrence. Done tasks are struck through.

- **Month** shows each day's items as one-line entries: the mark, the time and the title. All-day and
  multi-day events are tinted bars in their project's colour, joined across the days they cover. A
  day with more than fits ends in "N more", which opens the whole day. Clicking empty space in a day
  starts a new item on that date, and clicking an item opens it.
- **List** is one continuous scroll through past and future months, grouped by day, with a thin line
  naming each month. It opens on today, with earlier days above, and loads more months as you near
  either end; the title follows the month at the top. **Today** scrolls back to today and the arrows
  to the previous or next month. Each day's heading says how far away it is ("in 3 days"). A row
  reads `time | mark | title · location | project`, with the project left out while the filter shows
  one project. While tasks are overdue, a red line above today counts them and opens the Tasks tab;
  an overdue task also stays on its own day, in red.
- **Tasks** lists every task, dated or not, in groups: **Overdue**, **Today**, **Next 7 days**,
  **Later**, **No date**, and **Done**, which starts collapsed unless **Show done** is on. A row reads
  `ring | title · notes | due · how far | project`; the due is in the task's own zone, so a
  conference deadline reads "Dec 14 23:59 AoE · in 3 days". A repeating task shows its next open
  occurrence. A line at the top adds a task: type a title and press Enter, with **Date** to give it a
  due date (due at 23:59 that day) or none to leave it undated. The task goes to the filtered project.
  **New** in this tab starts an undated task.

An item that spans several days appears on every day it covers in both calendar views; after its
first day it reads as all day, without a start time.

Times are shown in the device's time zone. When an item's own zone differs, a list row adds its
original time in small text after the time, for example `04:59 AoE Dec 14 23:59`.

Opening an item docks the editor on the right side of the window. At the top is an **Event** /
**Task** switch, then the title, then one row per property, each marked by an icon:

- **Time**: an event's date, start and end, with an **All day** switch; the arrow before the end opens
  the end date and **No end**. A task's row reads **Due** with its date and time, and a **No date**
  switch. A date opens a small calendar; a time opens a list in 15-minute steps that also takes a
  typed time such as `930`, `9pm` or `下午3点`.
- **Time zone**: "Local time" when the item is in the device's zone; otherwise the item's zone and the
  same moment in local time. Clicking it opens the zone picker.
- **Repeat**: a menu of presets named for the item's date (Every day, Every week on Monday, Weekdays,
  Every month on day 14, Every year on Dec 14) and **Custom…**, which opens the interval, the weekdays
  and how the repeat ends.
- **Reminders**: each one a chip that **✕** removes; **＋** adds a preset or a custom lead time.
- **Location**, **Project** and **Notes**.

An undated task shows only the title, location, project and notes. Switching between event and task
keeps the time: an event becomes a task due at its start, and a task becomes an event at its due
time; an undated task switched to an event, or given a date, starts with a time filled in. A new item
takes the project you are working in. For an item an agent created, the editor links to that
agent's session, and when the item wakes a session, **Stop waking** turns that off.

The editor's footer has **Delete** on the left, **Mark done** (or **Mark not done**) for a saved
task, and **Cancel** and **Save**. **Mark done** applies at once and, on a repeating task, only to
the opened occurrence. Deleting an item that does not repeat asks for confirmation; for a repeating
item, the scope question takes its place.

**Settings…** opens the agenda settings beside the calendar: the default reminders for events and
tasks, the default time zone agents use, and **Also remind me on Feishu / Slack**.

### Android

The **Agenda** card in the project panel lists the next three open items across all projects,
overdue tasks first, each with its day and time. Tapping the card opens the Agenda screen; tapping
a row opens that item.

The Agenda screen (`/m/agenda`) has a one-row header with back, a **List** / **Month** / **Tasks**
switch, **⋯** and **+**, and under it the month's name with **Today** and the month arrows. It opens on
the same continuous list as the desktop, at today. Rows are 44 px tall, with the location or project
on a second line. The month view marks each day with up to three marks in their projects' colours;
tapping a day lists its items below. The Tasks tab has the same groups and quick-add line as the
desktop. **+** starts a new item, on the selected day when one is picked. Items open in a bottom
sheet with the same rows as on desktop; dates and times there open the phone's own pickers. The
**⋯** menu holds **Show done**, **Import ICS…**, **Export ICS** and **Settings…**. Tapping a reminder
notification opens this screen on the item.

## ICS import and export

The agenda reads and writes iCalendar (`.ics`) files, so items move between Cortex and Google
Calendar, Apple Calendar, Outlook or Thunderbird.

### Export

**Export ICS** downloads the items of the project chosen in the filter, or the whole agenda when the
filter shows all projects (from Android, the whole agenda). The download comes from
`GET /api/agenda/export.ics?projectId=<id>`, which accepts the same token as the rest of the Web UI.
Agents write a file on the server host with `agenda_export`.

An event becomes a calendar event with its time zone named by IANA id, its repeat rule, its deleted
and changed occurrences, and one alarm per reminder. A dated task becomes a calendar event with no
duration (a one-day event when it is all day), so calendars that ignore tasks still show its due date;
an undated task becomes a calendar task (`VTODO`) without a due date, completed when it is done. An
item in a fixed-offset zone such as AoE that does not repeat is written in UTC. The export also
records the kind, the done state, the original zone and the project in Cortex's own properties, and
the project as the event's category. Importing a Cortex export back therefore restores tasks, done
states, zones and projects, and updates the same items instead of adding copies. Which session an
item wakes is not exported.

### Import

**Import ICS** opens the import panel, beside the calendar on desktop and as a sheet on Android. Pick
a **File** or paste a **Link**, set the options, and press **Preview**. **Import** becomes available
once a preview shows something to create or update; changing the source or an option asks for a new
preview, so what is imported is what was previewed.

An import reads a file or a URL fetched once by the server (`http`, `https` or `webcal`, within 10
seconds), up to 5 MB and 2,000 entries. Calendar events become events, and calendar tasks (`VTODO`)
become tasks, dated by their due date or undated without one, and done when completed. An entry
that a Cortex export marks as a deadline, milestone or memo comes in as a task, an event or an
undated task.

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

The preview is a dry run: it reports the counts of events, tasks and repeating items, what would
be created, updated and skipped, the first 20 items with what would happen to each, and the
warnings, without importing anything.

Agents import with `agenda_import`, which takes a file path on the server host or a URL, and previews
with `dry_run`.

## Agent tools

Agents use six tools in the `cortex-ext` bundle; their parameters are listed in
[MCP](./mcp.md#cortex-ext).

| Tool | Purpose |
|---|---|
| `agenda_list` | Occurrences in a range (the next 14 days by default) plus open overdue tasks and, in a section of their own, open undated tasks; each dated entry has its time in the item's zone, in UTC, and how far from now |
| `agenda_add` | Add an event, or a task with or without a due date |
| `agenda_update` | Change an item, one occurrence, or this and the following occurrences |
| `agenda_delete` | Delete an item, one occurrence, or this and the following occurrences |
| `agenda_import` | Import an `.ics` file or URL |
| `agenda_export` | Write an `.ics` file on the server host |

Times are given as wall-clock text in the item's zone: `"2026-12-20 14:00"`, `"2026-12-20T14:00"`, or
`"2026-12-20"` for an all-day item. A time with `Z` or an offset is converted into the item's zone.
Reminders are written as lead times such as `"1w"`, `"1d"`, `"2h"`, `"15m"`, `"1h30m"` or `"0m"`, and
weekdays as numbers (0 is Sunday) or names. A task added without `start` is undated, and
`agenda_update` with `start: null` (or `""`) takes a task's date away. An item an agent adds goes
into its session's project unless the session is in `general` or the call names another project.

```
agenda_add({
  kind: "task",
  title: "Paper submission",
  start: "2026-12-04 23:59",
  timezone: "Etc/GMT+12",
  reminders: ["1w", "1d", "2h"],
  wake_me: true
})
→ { "id": "ag_k3j9x2pq", "kind": "task", "title": "Paper submission",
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
