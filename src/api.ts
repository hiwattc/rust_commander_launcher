// Typed wrappers around the Rust commands (src-tauri/src/lib.rs).
import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";

export interface Entry {
  name: string;
  path: string;
  isDir: boolean;
  isSymlink: boolean;
  isHidden: boolean;
  size: number;
  modified: number | null;
  ext: string;
  readonly: boolean;
  /** UI only: the ".." row. */
  isParent?: boolean;
}

export interface SizeInfo {
  bytes: number;
  files: number;
  dirs: number;
}

export interface DirNode {
  name: string;
  path: string;
  hasChildren: boolean;
  isHidden: boolean;
}

export interface Place {
  label: string;
  path: string;
  kind: string;
}

export interface AppError {
  userMessage: string;
  detail: string;
}

export interface Progress {
  jobId: number;
  totalBytes: number;
  doneBytes: number;
  totalFiles: number;
  doneFiles: number;
  current: string;
}

export type Op = "copy" | "move";
export type Conflict = "overwrite" | "skip" | "rename";

export interface TransferDone {
  jobId: number;
  op: Op;
  dest: string;
  doneFiles: number;
  skipped: number;
  errors: AppError[];
  cancelled: boolean;
  created: string[];
}

export type Preview =
  | { kind: "text"; text: string; encoding: string; truncated: boolean; size: number }
  | { kind: "image"; mime: string; data: string; size: number }
  | { kind: "binary"; hex: string; truncated: boolean; size: number }
  | { kind: "tooLarge"; size: number };

export interface SysTool {
  id: string;
  group: string;
  label: string;
  detail: string;
  shortcut: string;
}
export interface SysShortcut {
  keys: string;
  label: string;
}

export interface IndexStatus {
  /** none | loading | building | ready */
  state: string;
  count: number;
  scanned: number;
  fromCache: boolean;
  buildMs: number;
  watching: boolean;
}

export interface SearchOptions {
  query: string;
  showHidden: boolean;
  dirsOnly: boolean;
  filesOnly?: boolean;
  maxResults?: number;
}

export function errMsg(e: unknown): string {
  if (e && typeof e === "object" && "userMessage" in e) return (e as AppError).userMessage;
  return String(e);
}

export const api = {
  platform: () => invoke<{ os: string; sep: string; home: string }>("platform"),
  listDir: (path: string, showHidden: boolean) => invoke<Entry[]>("list_dir", { path, showHidden }),
  listSubdirs: (path: string, showHidden: boolean) => invoke<DirNode[]>("list_subdirs", { path, showHidden }),
  places: () => invoke<[Place[], Place[]]>("get_places"),
  resolvePath: (input: string, base: string) => invoke<{ dir: string; select: string | null }>("resolve_path", { input, base }),
  createDir: (parent: string, name: string) => invoke<Entry>("create_dir", { parent, name }),
  createFile: (parent: string, name: string) => invoke<Entry>("create_file", { parent, name }),
  rename: (path: string, newName: string) => invoke<Entry>("rename_path", { path, newName }),
  delete: (paths: string[], toTrash: boolean) => invoke<void>("delete_paths", { paths, toTrash }),
  dirSize: (path: string) => invoke<{ bytes: number; files: number; dirs: number }>("dir_size", { path }),
  diskSpace: (path: string) => invoke<{ free: number; total: number }>("disk_space", { path }),
  conflicts: (sources: string[], dest: string) => invoke<string[]>("check_conflicts", { sources, dest }),
  startTransfer: (op: Op, sources: string[], dest: string, policy: Conflict) =>
    invoke<number>("start_transfer", { op, sources, dest, policy }),
  cancelJob: (id: number) => invoke<void>("cancel_job", { id }),
  startSearch: (root: string, options: SearchOptions) => invoke<number>("start_search", { root, options }),
  openPath: (path: string) => invoke<void>("open_path", { path }),
  reveal: (path: string) => invoke<void>("reveal_path", { path }),
  preview: (path: string) => invoke<Preview>("preview_file", { path }),
  /** Folder total + each direct sub-folder's total (one parallel pass); null when superseded. */
  quickSize: (path: string) =>
    invoke<{ total: SizeInfo; children: [string, SizeInfo][] } | null>("quick_size", { path }),
  openUrl: (url: string) => invoke<void>("open_url", { url }),
  systemTools: () => invoke<[SysTool[], SysShortcut[]]>("system_tools"),
  launchTool: (id: string) => invoke<void>("launch_tool", { id }),
  indexStart: () => invoke<IndexStatus>("index_start"),
  indexRebuild: () => invoke<void>("index_rebuild"),
  indexSearch: (query: string, scope: string | null, showHidden: boolean, limit = 2000) =>
    invoke<{ ready: boolean; total: number; entries: Entry[]; elapsedMs: number }>("index_search", { query, scope, showHidden, limit }),
  clipboardRead: () => invoke<string>("clipboard_read"),
  clipboardWrite: (text: string) => invoke<void>("clipboard_write", { text }),
  openTerminal: (path: string, program: string | null) => invoke<void>("open_terminal", { path, program }),
  loadSettings: () => invoke<unknown | null>("load_settings"),
  saveSettings: (value: unknown) => invoke<void>("save_settings", { value }),
};

export const events = {
  indexStatus: (f: (s: IndexStatus) => void) => listen<IndexStatus>("index-status", (e) => f(e.payload)),
  indexUpdated: (f: () => void) => listen<number>("index-updated", () => f()),
  progress: (f: (p: Progress) => void): Promise<UnlistenFn> => listen<Progress>("transfer-progress", (e) => f(e.payload)),
  transferDone: (f: (d: TransferDone) => void) => listen<TransferDone>("transfer-done", (e) => f(e.payload)),
  searchBatch: (f: (b: { id: number; entries: Entry[] }) => void) => listen<{ id: number; entries: Entry[] }>("search-batch", (e) => f(e.payload)),
  searchDone: (f: (d: { id: number; count: number; truncated: boolean; cancelled: boolean }) => void) =>
    listen<{ id: number; count: number; truncated: boolean; cancelled: boolean }>("search-done", (e) => f(e.payload)),
};
