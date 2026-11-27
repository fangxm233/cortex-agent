/** The continuation prompt injected into a resumed session/thread after a provider interruption
 *  (rate limit or outage). Self-contained — the prior turn's content is already in the resumed
 *  session/thread history. Shared by the direct-session resume (resume-dispatcher) and the
 *  interrupted-thread-step rerun (prompt-builder). */
export function buildResumeReminder(): string {
  return [
    '<system-reminder>',
    'The previous turn was interrupted by a provider error or usage limit. Cortex is resuming this session through the normal quota and account-routing checks.',
    'This message is only a resume signal; it should not change your original task.',
    '</system-reminder>',
  ].join('\n');
}
