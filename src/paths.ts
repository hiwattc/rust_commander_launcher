// Path string helpers for both Windows ("C:\a\b", "\\server\share\a") and Unix ("/a/b") paths.
// The separator is set once at start-up from the backend (platform()).

let SEP = "/";
let WIN = false;

export function setPlatform(sep: string, windows: boolean) {
  SEP = sep;
  WIN = windows;
}
export const sep = () => SEP;
export const isWindows = () => WIN;

const trimEnd = (p: string) => {
  // Keep the trailing separator on roots ("/", "C:\", "\\server\share\").
  if (isRoot(p)) return p;
  return p.replace(/[\\/]+$/, "");
};

/** "C:\", "/", "\\server\share\" (or without the final "\"). */
export function isRoot(p: string): boolean {
  if (!WIN) return /^\/+$/.test(p);
  if (/^[A-Za-z]:[\\/]?$/.test(p)) return true;
  return /^\\\\[^\\]+\\[^\\]+\\?$/.test(p);
}

export function join(dir: string, name: string): string {
  if (dir.endsWith("/") || dir.endsWith("\\")) return dir + name;
  return dir + SEP + name;
}

export function baseName(p: string): string {
  const t = trimEnd(p);
  if (isRoot(t)) return t;
  const i = Math.max(t.lastIndexOf("/"), WIN ? t.lastIndexOf("\\") : -1);
  return i >= 0 ? t.slice(i + 1) : t;
}

export function parentOf(p: string): string | null {
  const t = trimEnd(p);
  if (isRoot(t)) return null;
  const i = Math.max(t.lastIndexOf("/"), WIN ? t.lastIndexOf("\\") : -1);
  if (i < 0) return null;
  const head = t.slice(0, i);
  if (!WIN) return head === "" ? "/" : head;
  if (/^[A-Za-z]:$/.test(head)) return head + "\\";
  if (/^\\\\[^\\]+\\[^\\]+$/.test(head)) return head + "\\";
  if (head === "\\" || head === "") return null;
  return head;
}

export interface Crumb {
  label: string;
  path: string;
}

/** Breadcrumb segments from the root down to `p`. */
export function crumbs(p: string): Crumb[] {
  const out: Crumb[] = [];
  let cur: string | null = trimEnd(p);
  while (cur) {
    out.unshift({ label: isRoot(cur) ? rootLabel(cur) : baseName(cur), path: cur });
    cur = parentOf(cur);
  }
  return out;
}

function rootLabel(r: string) {
  if (!WIN) return "/";
  return r.replace(/\\$/, "");
}

const norm = (p: string) => {
  const t = trimEnd(p).replace(/\//g, WIN ? "\\" : "/");
  return WIN ? t.toLowerCase() : t;
};

export function samePath(a: string, b: string): boolean {
  return norm(a) === norm(b);
}

/** Is `child` equal to or inside `parent`? */
export function isInside(child: string, parent: string): boolean {
  const c = norm(child);
  const p = norm(parent);
  if (c === p) return true;
  const withSep = p.endsWith(WIN ? "\\" : "/") ? p : p + (WIN ? "\\" : "/");
  return c.startsWith(withSep);
}

/** `p` relative to `root` for display ("" when equal). */
export function relative(p: string, root: string): string {
  if (!isInside(p, root)) return p;
  const r = trimEnd(root);
  let rest = trimEnd(p).slice(r.length);
  rest = rest.replace(/^[\\/]+/, "");
  return rest;
}

/** Split "name.ext" for rename selection: index where the extension starts (or name length). */
export function stemLength(name: string, isDir: boolean): number {
  if (isDir) return name.length;
  const i = name.lastIndexOf(".");
  return i > 0 ? i : name.length;
}
