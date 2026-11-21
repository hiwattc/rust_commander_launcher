// Fonts: bundled (SIL OFL, no network needed) + common system fonts + custom family.
import "@fontsource/noto-sans-kr/400.css";
import "@fontsource/noto-sans-kr/500.css";
import "@fontsource/noto-sans-kr/700.css";
import "@fontsource/jetbrains-mono/400.css";
import "@fontsource/jetbrains-mono/600.css";

export interface FontOption {
  id: string;
  label: string;
  family: string;
  /** Bundled with the app: always available. */
  bundled?: boolean;
}

const KR_FALLBACK = "'Noto Sans KR', 'Malgun Gothic', 'Apple SD Gothic Neo', sans-serif";

export const FONTS: FontOption[] = [
  { id: "noto", label: "Noto Sans KR (내장)", family: `'Noto Sans KR', sans-serif`, bundled: true },
  { id: "jetbrains", label: "JetBrains Mono (내장)", family: `'JetBrains Mono', ${KR_FALLBACK}`, bundled: true },
  { id: "system", label: "시스템 기본", family: `system-ui, -apple-system, 'Segoe UI', ${KR_FALLBACK}`, bundled: true },
  { id: "malgun", label: "맑은 고딕", family: `'Malgun Gothic', ${KR_FALLBACK}` },
  { id: "apple-sd", label: "Apple SD Gothic Neo", family: `'Apple SD Gothic Neo', ${KR_FALLBACK}` },
  { id: "pretendard", label: "Pretendard", family: `'Pretendard', ${KR_FALLBACK}` },
  { id: "nanum", label: "나눔고딕", family: `'NanumGothic', ${KR_FALLBACK}` },
  { id: "segoe", label: "Segoe UI", family: `'Segoe UI', ${KR_FALLBACK}` },
  { id: "d2coding", label: "D2Coding", family: `'D2Coding', ${KR_FALLBACK}` },
  { id: "consolas", label: "Consolas", family: `Consolas, ${KR_FALLBACK}` },
  { id: "menlo", label: "Menlo", family: `Menlo, ${KR_FALLBACK}` },
  { id: "sf-mono", label: "SF Mono", family: `'SF Mono', ${KR_FALLBACK}` },
];

export function fontFamily(id: string): string {
  if (id.startsWith("custom:")) {
    const name = id.slice(7).replace(/['"\;{}]/g, "").trim();
    return name ? `'${name}', ${KR_FALLBACK}` : FONTS[0].family;
  }
  return (FONTS.find((f) => f.id === id) ?? FONTS[0]).family;
}

/** Is a system font installed? Compares text width against two generic fallbacks. */
export function isInstalled(name: string): boolean {
  const c = document.createElement("canvas").getContext("2d");
  if (!c) return true;
  const sample = "mmmmmmmmmmlli한글가나다WWW";
  return ["monospace", "serif"].some((fb) => {
    c.font = `40px ${fb}`;
    const base = c.measureText(sample).width;
    c.font = `40px '${name}', ${fb}`;
    return c.measureText(sample).width !== base;
  });
}

/** First family name of a font option ("Malgun Gothic"). */
export const primaryName = (f: FontOption) => f.family.split(",")[0].replace(/'/g, "").trim();
