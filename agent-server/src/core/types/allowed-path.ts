/** One path a clean session (or a subagent) may use outside its workspace, as the user authorized
 *  it. A path on a connected device is written `<device>:<path>` and reached with the remote tools. */
export interface AllowedPath {
  /** Connected device holding the path; absent means the server host. */
  device?: string;
  /** Absolute path on that machine. */
  path: string;
  /** Write access; false means read only. */
  write: boolean;
}
