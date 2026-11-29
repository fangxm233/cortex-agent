/**
 * The control-socket protocol between agent-server and cortex-client: one JSON frame per WebSocket
 * message. Both packages import these types; neither may import the other at runtime (the client
 * is published and bundled on its own), which is why this is a declaration file — the server can
 * pull it in with `import type` without it becoming part of the server's compiled sources.
 *
 * Runtime values that must agree across the wire (the auth header name) live in each package and
 * are pinned to the literal types here.
 */

/** Upgrade header carrying the client token on the control socket and its callback sockets. */
export type AuthHeader = 'x-cortex-token';

/**
 * Features a client announces in `hello`. A server checks them before relying on a newer
 * protocol feature, because devices self-update on their own schedule and an old client must get a
 * clear error rather than a timeout.
 */
export type ClientCapability = 'file-stream' | 'rg' | 'fs-list';

/** Commands a client executes and answers with a `result` frame. */
export type ClientAction = 'bash' | 'read' | 'file.stat' | 'write' | 'edit' | 'glob' | 'grep' | 'list';

/** `list` params: one directory's entries, for the path picker. Needs capability `fs-list`. */
export interface ListParams {
  /** Absolute path on the device; `~` and `~/…` start at the device user's home directory. */
  path: string;
  /** Include dot-entries. */
  showHidden?: boolean;
}

export interface ListEntry {
  name: string;
  /** A symlink reports its target's kind; a dangling link is a file. */
  kind: 'dir' | 'file';
}

/** `list` result data: names and kinds only, never contents. */
export interface ListResult {
  /** The listed directory, absolute in the device's own path syntax. */
  path: string;
  /** Its parent directory; null at a filesystem root. */
  parent: string | null;
  /** Directories first, then files, each sorted by name. */
  entries: ListEntry[];
  /** The directory held more entries than the cap; the rest were dropped. */
  truncated: boolean;
}

// --- Client → server ---

export interface HelloFrame {
  type: 'hello';
  device: string;
  platform: string;
  capabilities: ClientCapability[];
  /** null when the client could not probe; the server keeps its configured value. */
  gpuCount: number | null;
  /** sha256 over the running bundle; the server pushes an update when it differs. */
  bundleHash: string;
  /**
   * This client's process ID. The server records it for a client it launched on its own machine,
   * so `cortex daemon stop` also finds a successor the client spawned when it updated itself.
   * Absent on older clients.
   */
  pid?: number;
  /**
   * Commands this client is still running, or finished without delivering the result; the
   * results follow this frame. The server keeps these commands pending across the reconnect and
   * fails the rest. Absent on older clients, which cannot carry a command across a reconnect.
   */
  inflight?: string[];
}

export interface HeartbeatFrame {
  type: 'heartbeat';
  device: string;
  timestamp: number;
}

export interface ResultFrame {
  type: 'result';
  commandId: string;
  success: boolean;
  data?: unknown;
  error?: string;
}

export interface UpdateResultFrame {
  type: 'update-result';
  updateId?: string;
  device: string;
  hash: string;
  ok: boolean;
  error?: string;
}

export type ClientFrame = HelloFrame | HeartbeatFrame | ResultFrame | UpdateResultFrame;

// --- Server → client ---

export interface CommandFrame {
  type: 'command';
  commandId: string;
  action: ClientAction;
  params: Record<string, unknown>;
}

/** Dial back a raw TCP stream to a loopback port on the device (port forward). */
export interface OpenStreamFrame {
  type: 'open-stream';
  streamId: string;
  host: string;
  port: number;
}

/** Dial back and push the bytes of a file on the device. */
export interface OpenFileStreamFrame {
  type: 'open-file-stream';
  streamId: string;
  path: string;
}

/** A new client bundle to install; files are base64 in BUNDLE_FILES order. */
export interface UpdateFrame {
  type: 'update';
  updateId?: string;
  version?: string;
  hash: string;
  files: Array<{ name: string; data: string }>;
}

export type ServerFrame = CommandFrame | OpenStreamFrame | OpenFileStreamFrame | UpdateFrame;
