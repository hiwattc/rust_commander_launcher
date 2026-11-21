// Colour themes. Each theme is a few seed colours; every UI token is derived from them so
// themes stay consistent. Contrast of the main text pairs is checked in themes.test.ts.

type RGB = [number, number, number];
export function hexToRgb(hex: string): RGB {
  const v = hex.replace("#", "");
  const f = v.length === 3 ? v.replace(/./g, (c) => c + c) : v.slice(0, 6);
  return [0, 2, 4].map((i) => parseInt(f.slice(i, i + 2), 16)) as RGB;
}
const toHex = (c: RGB) =>
  "#" + c.map((x) => Math.round(Math.min(255, Math.max(0, x))).toString(16).padStart(2, "0")).join("").toUpperCase();
export const mix = (a: string, b: string, t: number) => {
  const x = hexToRgb(a);
  const y = hexToRgb(b);
  return toHex([0, 1, 2].map((i) => x[i] + (y[i] - x[i]) * t) as RGB);
};
const alpha = (hex: string, a: number) => `rgba(${hexToRgb(hex).join(", ")}, ${a})`;
export function luminance(hex: string) {
  const [r, g, b] = hexToRgb(hex).map((v) => {
    const s = v / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}
export function contrast(a: string, b: string) {
  const [x, y] = [luminance(a), luminance(b)].sort((p, q) => q - p);
  return (x + 0.05) / (y + 0.05);
}

export interface Seed {
  dark: boolean;
  /** File list background. */
  bg: string;
  /** Sidebar, toolbar, status bar. */
  panel: string;
  text: string;
  muted: string;
  accent: string;
  /** Search match text. */
  match: string;
  /** Marked (Insert/Space) items. */
  marked?: string;
  folder?: string;
}

export interface Theme {
  id: string;
  label: string;
  seed: Seed;
}

const D = (s: Omit<Seed, "dark">): Seed => ({ ...s, dark: true });
const L = (s: Omit<Seed, "dark">): Seed => ({ ...s, dark: false });

export const THEMES: Theme[] = [
  { id: "default-dark", label: "기본 다크", seed: D({ bg: "#0F1419", panel: "#151B22", text: "#E6EDF3", muted: "#9AA7B4", accent: "#5B9DFF", match: "#FFB86B" }) },
  { id: "default-light", label: "기본 라이트", seed: L({ bg: "#FFFFFF", panel: "#F3F5F8", text: "#1F2328", muted: "#57606A", accent: "#0969DA", match: "#8A4300", marked: "#C62828", folder: "#B7860B" }) },
  { id: "classic-blue", label: "클래식 블루", seed: D({ bg: "#00106E", panel: "#00084A", text: "#7FF4FF", muted: "#B8C4E0", accent: "#00B4C8", match: "#FFFF66", marked: "#FFFF55", folder: "#FFFFFF" }) },
  { id: "nord", label: "Nord", seed: D({ bg: "#2E3440", panel: "#272C36", text: "#ECEFF4", muted: "#AEB8C8", accent: "#88C0D0", match: "#EBCB8B" }) },
  { id: "dracula", label: "Dracula", seed: D({ bg: "#282A36", panel: "#21222C", text: "#F8F8F2", muted: "#B0B6D0", accent: "#BD93F9", match: "#FFB86C", marked: "#FF79C6" }) },
  { id: "solarized-dark", label: "Solarized Dark", seed: D({ bg: "#002B36", panel: "#00212B", text: "#EEE8D5", muted: "#93A1A1", accent: "#268BD2", match: "#E0B03A", marked: "#FF6E67" }) },
  { id: "solarized-light", label: "Solarized Light", seed: L({ bg: "#FDF6E3", panel: "#EEE8D5", text: "#073642", muted: "#4F646B", accent: "#268BD2", match: "#9A3A0D", marked: "#C0262A", folder: "#A57A00" }) },
  { id: "gruvbox-dark", label: "Gruvbox Dark", seed: D({ bg: "#282828", panel: "#1D2021", text: "#EBDBB2", muted: "#BDAE93", accent: "#83A598", match: "#FABD2F", marked: "#FB4934" }) },
  { id: "one-dark", label: "One Dark", seed: D({ bg: "#282C34", panel: "#21252B", text: "#DCDFE4", muted: "#ABB2BF", accent: "#61AFEF", match: "#E5C07B", marked: "#E06C75" }) },
  { id: "tokyo-night", label: "Tokyo Night", seed: D({ bg: "#1A1B26", panel: "#16161E", text: "#C0CAF5", muted: "#9AA5CE", accent: "#7AA2F7", match: "#FF9E64", marked: "#F7768E" }) },
  { id: "catppuccin-mocha", label: "Catppuccin Mocha", seed: D({ bg: "#1E1E2E", panel: "#181825", text: "#CDD6F4", muted: "#A6ADC8", accent: "#89B4FA", match: "#FAB387", marked: "#F38BA8" }) },
  { id: "catppuccin-latte", label: "Catppuccin Latte", seed: L({ bg: "#EFF1F5", panel: "#E6E9EF", text: "#4C4F69", muted: "#5C5F77", accent: "#1E66F5", match: "#B4410B", marked: "#C4123A", folder: "#B07A0A" }) },
  { id: "high-contrast", label: "고대비", seed: D({ bg: "#000000", panel: "#0A0A0A", text: "#FFFFFF", muted: "#D0D0D0", accent: "#4DA3FF", match: "#FFD166", marked: "#FF7070" }) },
];

/** Pull `c` toward the text colour until it is readable on the list background and the cursor row. */
export function readable(c: string, bg: string, cursor: string, text: string): string {
  let x = c;
  for (let t = 0.1; t <= 1.001 && (contrast(x, bg) < 4.5 || contrast(x, cursor) < 3.5); t += 0.1) x = mix(c, text, t);
  return x;
}

// File kinds (list names + icons) and syntax colours, one palette for dark and one for light themes.
const KIND_DARK = { image: "#C792EA", video: "#F78CC0", audio: "#F78CC0", archive: "#F5B54A", code: "#5FD4E8", doc: "#7AB4FF", sheet: "#5ED69A", pdf: "#FF7F7F", exec: "#A6E05A" };
const KIND_LIGHT = { image: "#8A3FC4", video: "#B5307A", audio: "#B5307A", archive: "#9A5B00", code: "#00748A", doc: "#1F5FC2", sheet: "#16794A", pdf: "#C0262A", exec: "#4E7A00" };
const SYN_DARK = { keyword: "#C678DD", string: "#98C379", number: "#D19A66", title: "#61AFEF", type: "#E5C07B", attr: "#E06C75", meta: "#56B6C2", deletion: "#FF7B72", addition: "#7EE2A8" };
const SYN_LIGHT = { keyword: "#A626A4", string: "#3E8B3B", number: "#986801", title: "#2F62D8", type: "#A06A00", attr: "#C8372C", meta: "#0B7A9A", deletion: "#C62828", addition: "#1A7F37" };

export function tokens(s: Seed): Record<string, string> {
  const marked = s.marked ?? (s.dark ? "#FF7B72" : "#C62828");
  const cursor = mix(s.bg, s.accent, s.dark ? 0.32 : 0.22);
  const extra: Record<string, string> = {};
  for (const [k, v] of Object.entries(s.dark ? KIND_DARK : KIND_LIGHT)) extra["--kind-" + k] = readable(v, s.bg, cursor, s.text);
  for (const [k, v] of Object.entries(s.dark ? SYN_DARK : SYN_LIGHT)) extra["--syn-" + k] = readable(v, s.bg, s.bg, s.text);
  extra["--syn-comment"] = s.muted;
  return {
    ...extra,
    "--bg": s.bg,
    "--panel": s.panel,
    "--input": s.dark ? mix(s.bg, "#000000", 0.18) : "#FFFFFF",
    "--control": mix(s.panel, s.text, 0.08),
    "--control-hover": mix(s.panel, s.text, 0.14),
    "--list-alt": mix(s.bg, s.text, 0.022),
    "--hover": mix(s.bg, s.text, 0.06),
    "--selected": mix(s.bg, s.accent, s.dark ? 0.16 : 0.12),
    "--cursor": mix(s.bg, s.accent, s.dark ? 0.32 : 0.22),
    "--cursor-line": s.accent,
    "--marked": marked,
    "--marked-bg": alpha(marked, s.dark ? 0.12 : 0.08),
    "--border": mix(s.panel, s.text, s.dark ? 0.12 : 0.13),
    "--border-strong": mix(s.panel, s.text, s.dark ? 0.24 : 0.28),
    "--text": s.text,
    "--text-muted": s.muted,
    "--text-subtle": mix(s.muted, s.bg, 0.22),
    "--accent": s.accent,
    "--accent-text": s.dark ? mix(s.accent, "#FFFFFF", 0.4) : mix(s.accent, "#000000", 0.15),
    "--accent-bg": alpha(s.accent, 0.18),
    "--on-accent": luminance(s.accent) > 0.35 ? "#000000" : "#FFFFFF",
    "--match": s.match,
    "--match-bg": alpha(s.match, 0.22),
    "--danger": s.dark ? "#FF7B72" : "#C62828",
    "--ok": s.dark ? "#7EE2A8" : "#1A7F37",
    "--folder": s.folder ?? (s.dark ? "#E8C468" : "#B7860B"),
    "--overlay": s.dark ? "rgba(0, 0, 0, 0.55)" : "rgba(30, 35, 40, 0.28)",
    "--shadow": s.dark ? "0 12px 40px rgba(0, 0, 0, 0.55)" : "0 12px 40px rgba(30, 35, 40, 0.2)",
    "--scroll": mix(s.bg, s.text, 0.2),
    "color-scheme": s.dark ? "dark" : "light",
  };
}

export function themeById(id: string): Theme {
  return THEMES.find((t) => t.id === id) ?? THEMES[0];
}

export function applyTheme(id: string) {
  const t = themeById(id);
  const root = document.documentElement;
  for (const [k, v] of Object.entries(tokens(t.seed))) root.style.setProperty(k, v);
  root.dataset.theme = t.id;
}
