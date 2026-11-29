#!/usr/bin/env node
// PostToolUse hook on every Claude process Cortex starts (see hooks-builder.ts, withQuotaStopHook).
// While this process's account is past its five-hour stop threshold, it ends an automatic turn once
// the tool that just ran has finished: `continue: false` stops the loop without undoing the tool.
// The server writes the state file (domain/costs/quota-stop.ts) only while some account is stopped:
//   { "routes": { "<account>": { "utilization", "threshold", "resetsAt" (epoch s), … } },
//     "exempt": ["<session id of a turn a person opened>", …] }

import { readFileSync } from 'node:fs';

/** Too close to the reset, a stop would outlive its reason. */
const RESET_MARGIN_S = 60;

function readJson(source) {
  try { return JSON.parse(readFileSync(source, 'utf8')); } catch { return null; }
}

function percent(value) {
  return `${Math.round(value * 100)}%`;
}

function stopReason(route, entry) {
  return `Cortex quota stop: the ${route} five-hour window at ${percent(entry.utilization)} `
    + `(stop threshold ${percent(entry.threshold)}). This automatic turn resumes after the window resets.`;
}

function spared(state, input) {
  const exempt = new Set(Array.isArray(state.exempt) ? state.exempt : []);
  return exempt.has(process.env.CORTEX_SESSION_ID) || exempt.has(input?.session_id);
}

const state = readJson(process.argv[2]);
const route = process.env.CORTEX_QUOTA_ROUTE;
const entry = route ? state?.routes?.[route] : undefined;
if (entry && Date.now() / 1000 < entry.resetsAt - RESET_MARGIN_S && !spared(state, readJson(0))) {
  process.stdout.write(JSON.stringify({ continue: false, stopReason: stopReason(route, entry) }));
}
