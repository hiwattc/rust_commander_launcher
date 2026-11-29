// App settings: in-memory state + debounced save to settings.json (Rust side).
import { api } from "./api";

export type SortKey = "name" | "ext" | "size" | "modified";
export type Density = "compact" | "normal" | "relaxed";

export interface TabState {
  path: string;
  sortKey: SortKey;
  sortDir: 1 | -1;
}
export interface PaneState {
  tabs: TabState[];
  active: number;
}
export interface Favorite {
  name: string;
  path: string;
}

export interface Settings {
  theme: string;
  /** Font id from FONTS, or "custom:<family>". */
  font: string;
  fontSize: number;
  density: Density;
  layout: 1 | 2;
  showHidden: boolean;
  dirsFirst: boolean;
  useTrash: boolean;
  confirmDelete: boolean;
  sidebarVisible: boolean;
  sidebarWidth: number;
  /** Left pane share in 2-column mode (0.2..0.8). */
  splitRatio: number;
  favorites: Favorite[];
  panes: [PaneState, PaneState];
  activePane: 0 | 1;
  collapsed: Record<string, boolean>;
  searchMode: "tree" | "files";
  searchDirsOnly: boolean;
  /** Terminal program ("" = OS default). macOS: app name for `open -a`. */
  terminal: string;
  /** Colour file names by kind (image, code, archive, …) like TC "colour by file type". */
  colorByType: boolean;
  /** Built-in terminal shell ("" = auto: $SHELL / pwsh → powershell → cmd). */
  shell: string;
  /** Everything-style file name index for instant search. */
  useIndex: boolean;
  /** Instant search scope: whole index or below the current folder. */
  searchScope: "all" | "here";
  /** Bookmark launcher: url → [times opened, last opened ms] (frequently used first). */
  bookmarkUsage: Record<string, [number, number]>;
  /** File search launcher: recently opened items (shown when the query is empty). */
  recentFiles: { path: string; name: string; isDir: boolean }[];
  editorVim: boolean;
  editorWrap: boolean;
  /** vi editor line numbers (:set nu / :set rnu). Both on = vim's hybrid: current line absolute, others relative. */
  editorNumber: boolean;
  editorRelative: boolean;
  /** Folder comparison: "content" compares bytes of same-size files, "quick" size + modified time. */
  cmpMethod: "content" | "quick";
  /** Names skipped by the folder comparison (comma separated, * ? wildcards). */
  cmpExclude: string;
  cmpFilter: "all" | "changes" | "same" | "diff" | "leftOnly" | "rightOnly";
  cmpIgnoreSpace: boolean;
  cmpIgnoreCase: boolean;
  /** Java 17+ for the decompiler: java executable or JDK folder ("" = search automatically). */
  javaPath: string;
  /** Decompiler notes ("// $VF: …") in the source. Off: clean source like JD-GUI. */
  decompComments: boolean;
  /** Bytecode / exception text in methods that could not be decompiled. */
  decompErrorDump: boolean;
  /** Line numbers in front of decompiled source. */
  decompLineNumbers: boolean;
}

export const FONT_MIN = 9;
export const FONT_MAX = 28;

export function defaults(home: string): Settings {
  const tab = (): TabState => ({ path: home, sortKey: "name", sortDir: 1 });
  return {
    theme: "default-dark",
    font: "noto",
    fontSize: 13,
    density: "normal",
    layout: 2,
    showHidden: false,
    dirsFirst: true,
    useTrash: true,
    confirmDelete: true,
    sidebarVisible: true,
    sidebarWidth: 280,
    splitRatio: 0.5,
    favorites: [{ name: "홈", path: home }],
    panes: [
      { tabs: [tab()], active: 0 },
      { tabs: [tab()], active: 0 },
    ],
    activePane: 0,
    collapsed: {},
    searchMode: "tree",
    searchDirsOnly: false,
    terminal: "",
    colorByType: true,
    shell: "",
    useIndex: true,
    searchScope: "all",
    bookmarkUsage: {},
    recentFiles: [],
    editorVim: true,
    editorWrap: false,
    editorNumber: true,
    editorRelative: false,
    cmpMethod: "content",
    cmpExclude: ".git, .svn, .DS_Store, Thumbs.db, desktop.ini",
    cmpFilter: "all",
    cmpIgnoreSpace: false,
    cmpIgnoreCase: false,
    javaPath: "",
    decompComments: false,
    decompErrorDump: false,
    decompLineNumbers: false,
  };
}

export let settings: Settings;

/** Merge stored JSON over defaults, dropping fields of the wrong type. */
export function merge(base: Settings, raw: unknown): Settings {
  if (!raw || typeof raw !== "object") return base;
  const r = raw as Record<string, unknown>;
  const out: Settings = { ...base };
  for (const k of Object.keys(base) as (keyof Settings)[]) {
    const v = r[k];
    if (v === undefined || v === null) continue;
    if (Array.isArray(base[k]) !== Array.isArray(v)) continue;
    if (typeof v !== typeof base[k]) continue;
    (out as unknown as Record<string, unknown>)[k] = v;
  }
  out.fontSize = Math.min(FONT_MAX, Math.max(FONT_MIN, Math.round(out.fontSize) || 13));
  out.layout = out.layout === 1 ? 1 : 2;
  out.activePane = out.activePane === 1 ? 1 : 0;
  if (out.cmpMethod !== "quick") out.cmpMethod = "content";
  if (!["all", "changes", "same", "diff", "leftOnly", "rightOnly"].includes(out.cmpFilter)) out.cmpFilter = "all";
  out.splitRatio = Math.min(0.8, Math.max(0.2, out.splitRatio));
  const okPane = (p: unknown): p is PaneState =>
    !!p && typeof p === "object" && Array.isArray((p as PaneState).tabs) && (p as PaneState).tabs.length > 0 &&
    (p as PaneState).tabs.every((t) => t && typeof t.path === "string");
  if (!(out.panes.length === 2 && out.panes.every(okPane))) out.panes = base.panes;
  out.favorites = out.favorites.filter((f) => f && typeof f.path === "string" && typeof f.name === "string");
  return out;
}

export async function loadSettings(home: string) {
  let raw: unknown = null;
  try {
    raw = await api.loadSettings();
  } catch {
    /* first run */
  }
  settings = merge(defaults(home), raw);
}

let timer: number | undefined;
/** Hooks run right before saving (panes write their tab state). */
const beforeSave: (() => void)[] = [];
export const onBeforeSave = (f: () => void) => beforeSave.push(f);

export function saveSoon() {
  clearTimeout(timer);
  timer = window.setTimeout(saveNow, 400);
}

export function saveNow() {
  clearTimeout(timer);
  beforeSave.forEach((f) => f());
  api.saveSettings(settings).catch((e) => console.error("save settings", e));
}
