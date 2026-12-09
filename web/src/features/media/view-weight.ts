// Where the engine keeps a view's frame in the app's own process — Android System WebView and
// WebKit do; desktop Chrome isolates sandboxed frames — the view's scripts run on the app's main
// thread, and a view carrying a charting library or a large inline dataset freezes the app for
// seconds while it renders. Such a view can wait for a tap before it runs inline. Size and
// external scripts are the signal: small mock-ups render in well under a frame budget, the heavy
// ones are the multi-hundred-KB data dumps and the CDN chart libraries.

/** Views larger than this (in characters) wait for a tap. */
export const VIEW_AUTORUN_LIMIT = 256 * 1024;

const EXTERNAL_SCRIPT = /<script\b[^>]*\ssrc\s*=/i;

/** Whether `html` is heavy enough to wait for a tap before it runs inline. */
export function viewWaitsForTap(html: string): boolean {
  return html.length > VIEW_AUTORUN_LIMIT || EXTERNAL_SCRIPT.test(html);
}
