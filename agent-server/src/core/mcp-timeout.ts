// The outer deadline for MCP and loopback requests. It stays above the longest tool call:
// remote_bash's 30-minute cap, plus up to a minute waiting for its device to reconnect.
export const MCP_INFRASTRUCTURE_TIMEOUT_MS = 32 * 60 * 1000;
