// Display formatting and small DOM helpers.

export function fmtSize(n: number): string {
  if (n < 1024) return `${n} B`;
  const units = ["KB", "MB", "GB", "TB", "PB"];
  let v = n / 1024;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v < 10 ? v.toFixed(1) : Math.round(v)} ${units[i]}`;
}

/** 1,234,567 */
export const fmtInt = (n: number) => n.toLocaleString("ko-KR");

const pad = (n: number) => String(n).padStart(2, "0");
export function fmtDate(ms: number | null): string {
  if (ms == null) return "";
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function h<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  attrs: Record<string, string | boolean | number | undefined> = {},
  ...children: (Node | string | null | undefined | false)[]
): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === undefined || v === false) continue;
    if (k === "class") el.className = String(v);
    else if (k === "html") el.innerHTML = String(v);
    else el.setAttribute(k, v === true ? "" : String(v));
  }
  for (const c of children) if (c) el.append(c);
  return el;
}

/** Terms of a filter query (lower-case, space separated). */
/** Comparable form: NFC + lower case. macOS keeps many names in NFD (Hangul split into jamo),
 * while typed text is NFC — without this "보고서" never matches such a file. */
export const fold = (s: string) => s.normalize("NFC").toLowerCase();

export const terms = (q: string) => fold(q).split(/\s+/).filter(Boolean);

const CHO = "ㄱㄲㄴㄷㄸㄹㅁㅂㅃㅅㅆㅇㅈㅉㅊㅋㅌㅍㅎ";
/** Initial consonants of Hangul syllables, other characters kept: "깃허브 Docs" → "ㄱㅎㅂ docs".
 * Same length as the NFC input, so positions line up for highlighting. */
export function chosung(s: string): string {
  let out = "";
  for (const ch of s.normalize("NFC").toLowerCase()) {
    const c = ch.charCodeAt(0);
    out += c >= 0xac00 && c <= 0xd7a3 ? CHO[Math.floor((c - 0xac00) / 588)] : ch;
  }
  return out;
}

/** Query term made only of consonants (ㄱ-ㅎ): match against `chosung()` of the text. */
export const isChosung = (t: string) => t.length > 0 && [...t].every((ch) => CHO.includes(ch));

export function matchesAll(name: string, ts: string[]): boolean {
  const n = fold(name);
  return ts.every((t) => n.includes(t));
}

/** Append `name` to `el` with every term occurrence wrapped in <mark>. */
export function highlight(el: HTMLElement, name: string, ts: string[]) {
  // Show the NFC form (looks identical) so match offsets line up with the folded text.
  name = name.normalize("NFC");
  if (!ts.length) {
    el.textContent = name;
    return;
  }
  const lower = name.toLowerCase();
  const hit = new Array<boolean>(name.length).fill(false);
  for (const t of ts) {
    let i = lower.indexOf(t);
    while (i >= 0) {
      for (let k = i; k < i + t.length; k++) hit[k] = true;
      i = lower.indexOf(t, i + t.length);
    }
  }
  let i = 0;
  while (i < name.length) {
    const on = hit[i];
    let j = i;
    while (j < name.length && hit[j] === on) j++;
    const s = name.slice(i, j);
    el.append(on ? h("mark", {}, s) : s);
    i = j;
  }
}

export const isMac = () => navigator.userAgent.includes("Mac");
export const isWin = () => navigator.userAgent.includes("Windows");
