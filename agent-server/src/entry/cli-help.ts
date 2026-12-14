import { formatHelp } from '@core/cli-utils.js';
import { t } from '@core/i18n.js';

export function getInitHelp(): string {
  return [
    'Initialize Cortex data directory',
    '',
    'Usage: cortex init [--home <path>] [--force] [--answers <file>] [--json]',
    '',
    'Creates the CORTEX_HOME directory structure and asks for the language, interaction',
    'platform (Slack / Feishu), machine name, usage leaderboard sharing and system service.',
    'Writes .env, copies default configs and generates mcp-config*.json, machines.json',
    'and agent-state.json. It then detects provider logins, offers to log in, and picks',
    'the default model and favorites from the models those logins can run.',
    '',
    'Options:',
    '  --home <path>                Set CORTEX_HOME (default: $CORTEX_HOME or ~/.cortex/)',
    '  --force                      Overwrite existing configs (.env, budget.json, agent-state.json, etc.)',
    '  --answers <file>             Read answers from a JSON file instead of prompting; omitted fields use defaults',
    '  --json                       Print NDJSON progress events on stdout and send human output to stderr',
    '  --help, -h                   Show this help',
    '',
    'With --answers or --json, init does not prompt or start provider login; it reports',
    'credential status and can finish before any provider is set up.',
    '',
    'Examples:',
    '  cortex init',
    '  cortex init --home /data/cortex',
    '  cortex init --answers answers.json --json',
  ].join('\n');
}

export function getTuiHelp(): string {
  return [
    'Start the Cortex TUI (terminal UI) client',
    '',
    'Usage: cortex tui [options]',
    '',
    'Connects to a running Cortex daemon via WebSocket and opens',
    'a terminal-based chat interface.',
    '',
    'Options:',
    '  --resume              Open the resume-session picker on connect',
    '  --project <id>        Start a fresh session in the named project',
    '  --port <n>            Server port (default: CORTEX_UI_PORT from the environment or .env, else 26789)',
    '  --help, -h            Show this help',
  ].join('\n');
}

export function getUiHelp(): string {
  return formatHelp({
    name: 'cortex ui',
    description: 'Manage the Web UI endpoint used by the Cortex apps and browsers',
    usage: 'cortex ui <enable|pair> [--port <port>] [--home <path>] [--json]',
    commands: [
      { name: 'enable', description: 'Turn on the loopback Web UI endpoint and print how to reach it' },
      { name: 'pair', description: 'Print a one-time pairing code (10 minutes) for a new app or browser' },
    ],
    options: [
      { flag: '--port <port>', description: 'enable: TCP port this install serves on (must be free)', default: 'the configured CORTEX_UI_PORT, else the first free port from 26789' },
      { flag: '--home <path>', description: 'CORTEX_HOME to use', default: '$CORTEX_HOME or ~/.cortex' },
      { flag: '--json', description: 'Print the result as JSON (enable: endpoint, token, change state; pair: code, expiry)' },
      { flag: '--help, -h', description: 'Show this help' },
    ],
    examples: [
      { description: 'Enable the endpoint, keeping the configured port', command: 'cortex ui enable' },
      { description: 'Serve on another port', command: 'cortex ui enable --port 4000' },
      { description: 'Machine-readable output for the desktop setup flow', command: 'cortex ui enable --json' },
      { description: 'Get a code to connect a phone or another computer', command: 'cortex ui pair' },
    ],
  });
}

export function getPathHelp(): string {
  return formatHelp({
    name: 'cortex path',
    description: 'Make this install\'s commands (cortex, cortex-signal, …) available in new terminals',
    usage: 'cortex path <install|remove|status> [--home <path>] [--dry-run] [--json]',
    commands: [
      {
        name: 'install',
        description: 'Write launchers that use this install\'s Node into <home>/runtime/bin and put that '
          + 'directory on PATH (shell profiles on Linux/macOS, the user Path on Windows)',
      },
      { name: 'remove', description: 'Delete the launchers and undo the PATH change' },
      { name: 'status', description: 'Show whether the launchers exist, are current, and are on PATH' },
    ],
    options: [
      { flag: '--home <path>', description: 'CORTEX_HOME the launchers belong to', default: '$CORTEX_HOME or ~/.cortex' },
      { flag: '--dry-run', description: 'Report what install or remove would change and change nothing' },
      { flag: '--json', description: 'Print the result as JSON' },
      { flag: '--help, -h', description: 'Show this help' },
    ],
    examples: [
      { description: 'Add cortex to new terminals', command: 'cortex path install' },
      { description: 'Preview the change', command: 'cortex path install --dry-run --json' },
      { description: 'Check the current state', command: 'cortex path status' },
      { description: 'Undo it', command: 'cortex path remove' },
    ],
  });
}

export function getClientHelp(): string {
  return formatHelp({
    name: 'cortex client',
    description: 'Manage the cortex-client installs on remote machines',
    usage: 'cortex client remove --device <name> [--keep-remote] [--dry-run] [--home <path>]',
    commands: [
      {
        name: 'remove',
        description: 'Unregister a machine from machines.json, stop and uninstall its client over SSH, '
          + 'and drop its runtime state',
      },
    ],
    options: [
      { flag: '--device <name>', description: 'Machine name as registered in machines.json (required)' },
      { flag: '--keep-remote', description: 'Only unregister locally; leave the remote process and files alone' },
      { flag: '--dry-run', description: 'Print what would be removed as JSON and change nothing' },
      { flag: '--home <path>', description: 'CORTEX_HOME of the server', default: '$CORTEX_HOME or ~/.cortex' },
      { flag: '--help, -h', description: 'Show this help' },
    ],
    examples: [
      { description: 'Preview the removal', command: 'cortex client remove --device trainer --dry-run' },
      { description: 'Remove a machine and uninstall its client', command: 'cortex client remove --device trainer' },
      { description: 'Unregister a machine that no longer exists', command: 'cortex client remove --device trainer --keep-remote' },
    ],
  });
}

export function getMemoryHelp(): string {
  return formatHelp({
    name: 'cortex memory',
    description: 'Project memory under $CORTEX_HOME/context/projects (experiments/, knowledge/, patterns/).\n'
      + 'regen rewrites only the generated index.md files; the EXP/K/PAT files are never modified. Output is JSON.',
    usage: 'cortex memory <command> [--project <name>]... [options]',
    commands: [
      { name: 'regen', description: 'Rebuild experiments/knowledge/patterns index.md from frontmatter and the access log' },
      { name: 'consolidate', description: 'Report contradictions, stale entries, anti-pattern signals and consolidation candidates' },
    ],
    options: [
      { flag: '--project <name>', description: 'Limit to one project; repeat for several', default: 'every project with memory directories' },
      { flag: '--text', description: 'consolidate: print a human-readable summary instead of JSON' },
      { flag: '--help, -h', description: 'Show this help' },
    ],
    examples: [
      { description: 'Rebuild every index', command: 'cortex memory regen' },
      { description: 'Rebuild one project\'s indexes', command: 'cortex memory regen --project wm-align' },
      { description: 'Lifecycle report for all projects', command: 'cortex memory consolidate --text' },
      { description: 'Lifecycle report as JSON for one project', command: 'cortex memory consolidate --project wm-align' },
    ],
  });
}

export function getScheduleHelp(): string {
  return formatHelp({
    name: 'cortex schedule',
    description: 'Manage scheduled tasks. Each fire opens a new session in the schedule\'s project and sends it the message.\n'
      + 'Changes land in schedules.json; a running daemon picks them up within a second. Output is JSON.',
    usage: 'cortex schedule <command> [<id>] [options]',
    commands: [
      { name: 'list', description: 'List schedules (--project to filter)' },
      { name: 'get <id>', description: 'Show one schedule' },
      { name: 'add --type <type>', description: 'Create a schedule' },
      { name: 'edit <id>', description: 'Change message, project, model, thinking, pre-check or timing (the type is fixed)' },
      { name: 'pause <id>', description: 'Pause a recurring schedule' },
      { name: 'resume <id>', description: 'Resume a paused schedule' },
      { name: 'remove <id>', description: 'Delete a schedule (--dry-run to preview)' },
    ],
    options: [
      { flag: '--type <type>', description: 'add: interval | daily | weekly | once' },
      { flag: '--interval <duration>', description: 'interval: repeat period, e.g. 30m, 2h, 1d' },
      { flag: '--time <HH:MM>', description: 'daily/weekly: time of day, 24-hour, server local time' },
      { flag: '--day <day>', description: 'weekly: sun..sat or 0-6' },
      { flag: '--delay <duration>', description: 'once: fire this long from now, e.g. 90m, 2h' },
      { flag: '--message <text|->', description: 'Prompt for the fired session; "-" reads stdin' },
      { flag: '--project <id>', description: 'Project the fired session belongs to', default: 'general' },
      { flag: '--model [provider/]model', description: 'Model to run', default: 'the default model' },
      { flag: '--thinking <level>', description: 'Thinking level for the selected model' },
      { flag: '--pre-check <cmd>', description: 'Shell gate run before each fire; non-zero exit skips it' },
      { flag: '--idempotency-key <key>', description: 'add: return the schedule already created with this key' },
      { flag: '--dry-run', description: 'remove: show what would be removed' },
      { flag: '--help, -h', description: 'Show this help' },
    ],
    examples: [
      { description: 'Every 30 minutes in a project', command: 'cortex schedule add --type interval --interval 30m --project nimbus --message "Check GPU usage on lab2 and report a one-line summary"' },
      { description: 'Every day at 09:00', command: 'cortex schedule add --type daily --time 09:00 --message "Summarize yesterday\'s sessions"' },
      { description: 'Every Monday at 21:00', command: 'cortex schedule add --type weekly --day mon --time 21:00 --message "Weekly review"' },
      { description: 'Once, two hours from now, prompt from stdin', command: 'echo "Check training run r42 on lab2" | cortex schedule add --type once --delay 2h --message -' },
      { description: 'List one project\'s schedules', command: 'cortex schedule list --project nimbus' },
      { description: 'Move a daily schedule to 10:30', command: 'cortex schedule edit a1b2c3d4 --time 10:30' },
      { description: 'Preview a removal', command: 'cortex schedule remove a1b2c3d4 --dry-run' },
    ],
  });
}

export function getSessionHelp(): string {
  return formatHelp({
    name: 'cortex session',
    description: 'Find earlier Cortex sessions and read them as a digest: each turn\'s user message, the agent\'s replies,\n'
      + 'its tool calls and the files it sent. Reads the session store directly; nothing is changed. Times are UTC.',
    usage: 'cortex session <command> [<query>|<id>] [options]',
    commands: [
      { name: 'search [query]', description: 'Sessions whose title or turns (user messages and agent replies) contain the query, or whose\n'
        + 'id starts with it, most recent first; each lists the most recent turns that matched' },
      { name: 'show <id>', description: 'Print one session\'s digest; an id prefix works when it is unique' },
    ],
    options: [
      { flag: '--project <id>', description: 'search: only this project\'s sessions' },
      { flag: '--limit <n>', description: 'search: at most this many sessions', default: '10' },
      { flag: '--since <time>', description: 'search: only sessions active since, and turns from: 7d, 12h, 2026-12-01 or an ISO time' },
      { flag: '--until <time>', description: 'search: the same, up to this time; a bare date includes the whole day' },
      { flag: '--origin <kind>', description: 'search: only direct, worker, scheduled or thread sessions' },
      { flag: '--turns <range>', description: 'show: only these turns, numbered from 1: 3-7, 3, 3- or -7' },
      { flag: '--tools', description: 'show: list each tool call instead of counting them' },
      { flag: '--output', description: 'show: list each tool call with its output, clipped to its head and tail; needs --turns' },
      { flag: '--json', description: 'Print JSON (with a ready-made [title](cortex://session/<id>) link)' },
      { flag: '--help, -h', description: 'Show this help' },
    ],
    examples: [
      { description: 'Find sessions that discussed a topic, with the turns that mention it', command: 'cortex session search "quota"' },
      { description: 'What was said about it in the last week, in your own sessions', command: 'cortex session search "reward" --since 7d --origin direct' },
      { description: 'Most recent sessions of a project, as JSON', command: 'cortex session search --project nimbus --limit 5 --json' },
      { description: 'Read a session by id prefix', command: 'cortex session show 0f3c9a12' },
      { description: 'Turns 10 to the end, each tool call listed', command: 'cortex session show 0f3c9a12 --turns 10- --tools' },
      { description: 'What the tools returned in turn 12', command: 'cortex session show 0f3c9a12 --turns 12 --output' },
    ],
  });
}

function getCliCommands() {
  return [
    { name: 'init', description: 'Initialize CORTEX_HOME directory with configs and API keys' },
    { name: 'start', description: 'Start the Cortex server (node dist/entry/app.js)' },
    { name: 'daemon', description: 'Start daemon mode with file watching and auto-restart' },
    { name: 'daemon stop', description: 'Stop the running daemon (SIGTERM) and the local client it launched' },
    { name: 'daemon status', description: 'Check daemon + child status (PID, uptime)' },
    { name: 'daemon restart', description: 'Graceful restart — signal daemon to drain and respawn app.js' },
    { name: 'daemon restart --hard', description: 'Hard restart — send SIGTERM directly to app.js (daemon auto-recovers)' },
    { name: 'daemon restart --force', description: 'Force restart — send SIGKILL immediately to app.js' },
    { name: 'daemon restart-self', description: 'Stop and restart the daemon process itself' },
    { name: 'restart', description: 'Legacy alias for daemon restart (touches $STORE_DIR/.restart)' },
    { name: 'install latest', description: 'Install the latest version of Cortex from npm' },
    { name: 'config', description: 'Show resolved paths and initialization status' },
    { name: 'doctor', description: 'Health-check the install (runtime, login, platform); --fix to repair' },
    { name: 'auth status', description: t('cmd.auth.cli.statusDescription') },
    { name: 'feishu', description: 'Manage Feishu user-identity login (login / status / logout)' },
    { name: 'ui enable', description: 'Enable the local Web UI endpoint the desktop app connects to' },
    { name: 'client remove', description: 'Unregister a remote machine and uninstall its cortex-client' },
    { name: 'path install', description: 'Make cortex available in new terminals (remove / status to undo or check)' },
    { name: 'schedule', description: 'List, add, edit, pause, resume and remove scheduled tasks' },
    { name: 'memory', description: 'Rebuild project memory indexes; report knowledge lifecycle findings' },
    { name: 'session', description: 'Search earlier sessions and print their digests' },
    { name: 'tui', description: 'Start the Terminal UI (TUI) client for local interaction' },
  ];
}

function getCliExamples() {
  return [
    { description: 'Interactive init', command: 'cortex init' },
    { description: 'Init to custom directory', command: 'cortex init --home /tmp/my-cortex' },
    { description: 'Show resolved paths', command: 'cortex config' },
    { description: 'Health-check the install', command: 'cortex doctor' },
    { description: t('cmd.auth.cli.exampleSummary'), command: 'cortex auth status' },
    { description: t('cmd.auth.cli.exampleJson'), command: 'cortex auth status --json' },
    { description: 'Diagnose and auto-repair', command: 'cortex doctor --fix' },
    { description: 'Enable the local Web UI endpoint', command: 'cortex ui enable' },
    { description: 'Remove a remote machine and its client', command: 'cortex client remove --device trainer' },
    { description: 'Add cortex to new terminals', command: 'cortex path install' },
    { description: 'List scheduled tasks', command: 'cortex schedule list' },
    { description: 'Rebuild every project memory index', command: 'cortex memory regen' },
    { description: 'Find an earlier session', command: 'cortex session search "quota"' },
    { description: 'Start the server', command: 'cortex start' },
    { description: 'Stop the daemon', command: 'cortex daemon stop' },
    { description: 'Check daemon status', command: 'cortex daemon status' },
    { description: 'Graceful restart', command: 'cortex daemon restart' },
    { description: 'Hard restart app.js', command: 'cortex daemon restart --hard' },
    { description: 'Restart daemon itself', command: 'cortex daemon restart-self' },
  ];
}

export function getCliHelp(): string {
  return formatHelp({
    name: 'cortex',
    description: 'Cortex CLI — server management and initialization',
    usage: 'cortex <command> [options]',
    commands: getCliCommands(),
    options: [{ flag: '--help, -h', description: 'Show this help' }],
    examples: getCliExamples(),
  });
}

export function getAuthHelp(): string {
  return formatHelp({
    name: 'cortex auth',
    description: t('cmd.auth.cli.description'),
    usage: 'cortex auth <status|login|provider> [options]',
    commands: [
      { name: 'status', description: t('cmd.auth.cli.statusDescription') },
      { name: 'login', description: t('init.auth.loginDescription') },
      { name: 'provider', description: t('provider.cli.description') },
    ],
    options: [
      { flag: '--json', description: t('cmd.auth.cli.jsonDescription') },
      { flag: '--help, -h', description: t('cmd.auth.cli.helpDescription') },
    ],
    examples: [
      { description: t('cmd.auth.cli.exampleSummary'), command: 'cortex auth status' },
      { description: t('cmd.auth.cli.exampleJson'), command: 'cortex auth status --json' },
      { description: t('provider.cli.exampleList'), command: 'cortex auth provider list' },
    ],
    labels: {
      usage: t('cmd.auth.cli.helpUsage'),
      commands: t('cmd.auth.cli.helpCommands'),
      options: t('cmd.auth.cli.helpOptions'),
      examples: t('cmd.auth.cli.helpExamples'),
    },
  });
}
