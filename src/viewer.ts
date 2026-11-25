// Source highlighting (highlight.js, common languages only) and sanitised Markdown rendering.
import hljs from "highlight.js/lib/core";
import bash from "highlight.js/lib/languages/bash";
import c from "highlight.js/lib/languages/c";
import cpp from "highlight.js/lib/languages/cpp";
import csharp from "highlight.js/lib/languages/csharp";
import css from "highlight.js/lib/languages/css";
import diff from "highlight.js/lib/languages/diff";
import dockerfile from "highlight.js/lib/languages/dockerfile";
import go from "highlight.js/lib/languages/go";
import ini from "highlight.js/lib/languages/ini";
import java from "highlight.js/lib/languages/java";
import javascript from "highlight.js/lib/languages/javascript";
import json from "highlight.js/lib/languages/json";
import kotlin from "highlight.js/lib/languages/kotlin";
import lua from "highlight.js/lib/languages/lua";
import makefile from "highlight.js/lib/languages/makefile";
import markdown from "highlight.js/lib/languages/markdown";
import php from "highlight.js/lib/languages/php";
import plaintext from "highlight.js/lib/languages/plaintext";
import powershell from "highlight.js/lib/languages/powershell";
import properties from "highlight.js/lib/languages/properties";
import python from "highlight.js/lib/languages/python";
import ruby from "highlight.js/lib/languages/ruby";
import rust from "highlight.js/lib/languages/rust";
import scss from "highlight.js/lib/languages/scss";
import sql from "highlight.js/lib/languages/sql";
import swift from "highlight.js/lib/languages/swift";
import typescript from "highlight.js/lib/languages/typescript";
import xml from "highlight.js/lib/languages/xml";
import yaml from "highlight.js/lib/languages/yaml";
import dos from "highlight.js/lib/languages/dos";
import DOMPurify from "dompurify";
import { Marked } from "marked";

const LANGS = { bash, c, cpp, csharp, css, diff, dockerfile, go, ini, java, javascript, json, kotlin, lua, makefile, markdown, php, plaintext, powershell, properties, python, ruby, rust, scss, sql, swift, typescript, xml, yaml, dos };
for (const [name, def] of Object.entries(LANGS)) hljs.registerLanguage(name, def);

const BY_EXT: Record<string, string> = {
  rs: "rust", ts: "typescript", tsx: "typescript", mts: "typescript", cts: "typescript",
  js: "javascript", jsx: "javascript", mjs: "javascript", cjs: "javascript", vue: "xml",
  py: "python", pyw: "python", java: "java", kt: "kotlin", kts: "kotlin", go: "go",
  c: "c", h: "c", cpp: "cpp", cc: "cpp", cxx: "cpp", hpp: "cpp", hh: "cpp", cs: "csharp",
  rb: "ruby", php: "php", swift: "swift", lua: "lua", sql: "sql",
  sh: "bash", bash: "bash", zsh: "bash", ps1: "powershell", psm1: "powershell", bat: "dos", cmd: "dos",
  html: "xml", htm: "xml", xml: "xml", svg: "xml", xaml: "xml", plist: "xml", csproj: "xml", pom: "xml",
  css: "css", scss: "scss", less: "scss", json: "json", jsonc: "json", json5: "json",
  yaml: "yaml", yml: "yaml", toml: "ini", ini: "ini", cfg: "ini", conf: "ini", env: "properties", properties: "properties",
  md: "markdown", markdown: "markdown", diff: "diff", patch: "diff", gradle: "kotlin",
};
const BY_NAME: Record<string, string> = { dockerfile: "dockerfile", makefile: "makefile", gnumakefile: "makefile", ".bashrc": "bash", ".zshrc": "bash", ".profile": "bash", ".gitignore": "ini", ".editorconfig": "ini" };

export function languageFor(name: string, ext: string): string | null {
  return BY_NAME[name.toLowerCase()] ?? BY_EXT[ext] ?? null;
}

export const isMarkdown = (ext: string) => ext === "md" || ext === "markdown" || ext === "mdx";

/** Highlighting very large files freezes the UI; above this they are shown plain. */
const HL_LIMIT = 300 * 1024;

const escapeHtml = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

/** Highlighted HTML for `text` (escaped plain text when the language is unknown or the file is big). */
export function highlight(text: string, lang: string | null): { html: string; lang: string | null } {
  if (!lang || text.length > HL_LIMIT || !hljs.getLanguage(lang)) return { html: escapeHtml(text), lang: null };
  try {
    return { html: hljs.highlight(text, { language: lang, ignoreIllegals: true }).value, lang };
  } catch {
    return { html: escapeHtml(text), lang: null };
  }
}

const md = new Marked({ gfm: true, breaks: false });
md.use({
  renderer: {
    code({ text, lang }) {
      const l = (lang ?? "").trim().split(/\s+/)[0].toLowerCase();
      const name = l && hljs.getLanguage(l) ? l : BY_EXT[l] ?? null;
      const { html } = highlight(text, name);
      return `<pre class="md-code"><code class="hljs">${html}</code></pre>`;
    },
  },
});

const REMOTE = /^\s*(https?:|\/\/|ftp:|wss?:)/i;

/**
 * No network from a preview: remote image/media addresses are moved to `data-remote` while the
 * HTML is still inert (DOMPurify's own document), so the webview never starts a request or DNS
 * lookup for them. Local (relative) images are loaded later through the backend.
 */
function stripRemote(node: Element) {
  for (const attr of ["src", "poster", "data", "background"]) {
    const v = node.getAttribute(attr);
    if (v && REMOTE.test(v)) {
      node.removeAttribute(attr);
      if (attr === "src") node.setAttribute("data-remote", v.trim());
    }
  }
  node.removeAttribute("srcset");
}

/** Markdown → sanitised HTML (no scripts, event handlers, iframes, forms, remote loads). */
export function renderMarkdown(src: string): string {
  const raw = md.parse(src, { async: false }) as string;
  DOMPurify.addHook("afterSanitizeAttributes", stripRemote);
  try {
    return DOMPurify.sanitize(raw, {
      USE_PROFILES: { html: true },
      FORBID_TAGS: ["style", "iframe", "form", "input", "button", "object", "embed", "link", "meta"],
      FORBID_ATTR: ["style"],
    });
  } finally {
    DOMPurify.removeHook("afterSanitizeAttributes");
  }
}
