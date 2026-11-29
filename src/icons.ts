// Inline SVG icons (stroke = currentColor), bundled so no network is needed.
const svg = (body: string, fill = false) =>
  `<svg class="ic" viewBox="0 0 24 24" aria-hidden="true" ${
    fill ? 'fill="currentColor" stroke="none"' : 'fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"'
  }>${body}</svg>`;

export const ICONS = {
  back: svg('<path d="M15 18l-6-6 6-6"/>'),
  forward: svg('<path d="M9 18l6-6-6-6"/>'),
  up: svg('<path d="M12 19V5M5 12l7-7 7 7"/>'),
  refresh: svg('<path d="M20 11a8 8 0 1 0-2.3 5.7"/><path d="M20 4v7h-7"/>'),
  newFolder: svg('<path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/><path d="M12 10v6M9 13h6"/>'),
  newFile: svg('<path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z"/><path d="M14 3v5h5M12 11v6M9 14h6"/>'),
  copy: svg('<rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15V5a2 2 0 0 1 2-2h8"/>'),
  move: svg('<path d="M5 12h14M13 6l6 6-6 6"/>'),
  rename: svg('<path d="M4 20h4L19 9l-4-4L4 16z"/><path d="M13 7l4 4"/>'),
  trash: svg('<path d="M4 7h16M10 11v6M14 11v6M6 7l1 13h10l1-13M9 7V4h6v3"/>'),
  one: svg('<rect x="4" y="4" width="16" height="16" rx="2"/>'),
  two: svg('<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M12 4v16"/>'),
  sidebar: svg('<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M9 4v16"/>'),
  theme: svg('<path d="M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8z"/>'),
  settings: svg('<circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z"/>'),
  star: svg('<path d="M12 3l2.8 5.7 6.2.9-4.5 4.4 1 6.2L12 17.3 6.5 20.2l1-6.2L3 9.6l6.2-.9z"/>'),
  starFill: svg('<path d="M12 3l2.8 5.7 6.2.9-4.5 4.4 1 6.2L12 17.3 6.5 20.2l1-6.2L3 9.6l6.2-.9z"/>', true),
  home: svg('<path d="M3 11l9-7 9 7v9a1 1 0 0 1-1 1h-5v-6H9v6H4a1 1 0 0 1-1-1z"/>'),
  desktop: svg('<rect x="3" y="4" width="18" height="12" rx="2"/><path d="M8 20h8M12 16v4"/>'),
  documents: svg('<path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z"/><path d="M14 3v5h5M9 13h6M9 17h6"/>'),
  downloads: svg('<path d="M12 4v11M7 10l5 5 5-5M5 20h14"/>'),
  pictures: svg('<rect x="3" y="4" width="18" height="16" rx="2"/><circle cx="9" cy="10" r="2"/><path d="M21 17l-5-5-9 8"/>'),
  music: svg('<path d="M9 18V5l11-2v13"/><circle cx="6" cy="18" r="3"/><circle cx="17" cy="16" r="3"/>'),
  videos: svg('<rect x="3" y="5" width="14" height="14" rx="2"/><path d="M17 10l4-3v10l-4-3"/>'),
  drive: svg('<rect x="3" y="13" width="18" height="7" rx="2"/><path d="M5 13l2-8h10l2 8M7 16.5h.01"/>'),
  search: svg('<circle cx="11" cy="11" r="7"/><path d="M20 20l-4-4"/>'),
  filter: svg('<path d="M3 5h18l-7 8v6l-4 1v-7z"/>'),
  chevron: svg('<path d="M9 6l6 6-6 6"/>'),
  close: svg('<path d="M6 6l12 12M18 6L6 18"/>'),
  plus: svg('<path d="M12 5v14M5 12h14"/>'),
  eye: svg('<path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12z"/><circle cx="12" cy="12" r="3"/>'),
  swap: svg('<path d="M7 4L3 8l4 4M3 8h14M17 20l4-4-4-4M21 16H7"/>'),
  open: svg('<path d="M14 4h6v6M20 4l-9 9M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5"/>'),
  info: svg('<circle cx="12" cy="12" r="9"/><path d="M12 11v6M12 7.5h.01"/>'),
  keyboard: svg('<rect x="2" y="6" width="20" height="12" rx="2"/><path d="M6 10h.01M10 10h.01M14 10h.01M18 10h.01M7 14h10"/>'),
  font: svg('<path d="M4 20l6-16h1l6 16M7 14h7"/><path d="M17 20v-6.5a2.5 2.5 0 0 1 5 0V20M17 16.5h5"/>'),
  folder: svg('<path d="M3 6.5A1.5 1.5 0 0 1 4.5 5h4.6l2 2h8.4A1.5 1.5 0 0 1 21 8.5v10a1.5 1.5 0 0 1-1.5 1.5h-15A1.5 1.5 0 0 1 3 18.5z"/>', true),
  folderUp: svg('<path d="M3 6.5A1.5 1.5 0 0 1 4.5 5h4.6l2 2h8.4A1.5 1.5 0 0 1 21 8.5v10a1.5 1.5 0 0 1-1.5 1.5h-15A1.5 1.5 0 0 1 3 18.5z" opacity=".35"/><path d="M12 17v-6M9 13.5l3-3 3 3" stroke="currentColor" stroke-width="2" fill="none" stroke-linecap="round"/>', true),
  terminal: svg('<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M7 9l3 3-3 3M12 15h5"/>'),
  branch: svg('<path d="M4 5h6M4 5v14M4 12h4M4 19h4M12 12h8M12 19h8M14 5h6"/>'),
  quickview: svg('<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M12 4v16M15 9h3M15 12h3M15 15h2"/>'),
  tools: svg('<path d="M14.7 6.3a4 4 0 0 0-5.4 5.4L3 18l3 3 6.3-6.3a4 4 0 0 0 5.4-5.4l-2.5 2.5-2.5-.5-.5-2.5z"/>'),
  minus: svg('<path d="M5 12h14"/>'),
  maximize: svg('<path d="M15 3h6v6M9 21H3v-6M21 3l-7 7M3 21l7-7"/>'),
  // Window buttons for the frameless Windows title area (thin, Windows-style).
  winMin: svg('<path d="M6 12h12"/>'),
  winMax: svg('<rect x="6" y="6" width="12" height="12" rx="1"/>'),
  winRestore: svg('<rect x="5" y="8" width="11" height="11" rx="1"/><path d="M8 8V6a1 1 0 0 1 1-1h9a1 1 0 0 1 1 1v9a1 1 0 0 1-1 1h-2"/>'),
  winClose: svg('<path d="M6.5 6.5l11 11M17.5 6.5l-11 11"/>'),
  restore: svg('<path d="M4 14h6v6M20 10h-6V4M14 10l7-7M3 21l7-7"/>'),
  pie: svg('<path d="M21 12A9 9 0 1 1 12 3v9z"/><path d="M15 3.5A9 9 0 0 1 20.5 9H15z"/>'),
  lineNo: svg('<path d="M10 6h10M10 12h10M10 18h10M4 5l1.5-1V9M3.5 15h3l-3 4h3"/>'),
  compare: svg('<rect x="3" y="4" width="7.5" height="16" rx="1.5"/><rect x="13.5" y="4" width="7.5" height="16" rx="1.5"/><path d="M5.5 9h2.5M5.5 13h2.5M16 9h2.5M16 13h1"/>'),
  java: svg('<path d="M5 10h11v4.5a5 5 0 0 1-5 5h-1a5 5 0 0 1-5-5z"/><path d="M16 11.5h1.3a2.3 2.3 0 0 1 0 4.6H15.6M8.5 3.5c-.8 1 .8 1.8 0 3M12 3.5c-.8 1 .8 1.8 0 3"/>'),
  javaFile: svg('<path d="M14 3H6.5A1.5 1.5 0 0 0 5 4.5v15A1.5 1.5 0 0 0 6.5 21h11a1.5 1.5 0 0 0 1.5-1.5V8z"/><path d="M14 3v5h5M9 13.5h3.5v2.5a2 2 0 0 1-2 2h-.5a1 1 0 0 1-1-1zM12.5 14.3h.6a.9.9 0 0 1 0 1.8h-.6"/>'),
  pkg: svg('<path d="M12 3l8 4.5v9L12 21l-8-4.5v-9z"/><path d="M4 7.5l8 4.5 8-4.5M12 12v9"/>'),
  down: svg('<path d="M12 5v14M5 12l7 7 7-7"/>'),
  link: svg('<path d="M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1 1M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1-1"/>'),
};

export type FileKind = "image" | "video" | "audio" | "archive" | "code" | "doc" | "sheet" | "pdf" | "exec" | "text" | "file";

const KINDS: Record<FileKind, string[]> = {
  image: ["png", "jpg", "jpeg", "gif", "bmp", "webp", "svg", "ico", "tif", "tiff", "heic", "psd", "raw"],
  video: ["mp4", "mkv", "avi", "mov", "wmv", "webm", "flv", "m4v"],
  audio: ["mp3", "wav", "flac", "aac", "ogg", "m4a", "wma"],
  archive: ["zip", "7z", "rar", "tar", "gz", "bz2", "xz", "tgz", "zst", "iso", "dmg", "jar", "war"],
  code: ["rs", "ts", "js", "tsx", "jsx", "py", "java", "kt", "go", "c", "h", "cpp", "hpp", "cs", "rb", "php", "swift", "sh", "ps1", "bat", "cmd", "sql", "html", "css", "scss", "vue", "json", "yaml", "yml", "toml", "xml", "gradle", "lua", "dart"],
  doc: ["doc", "docx", "hwp", "hwpx", "rtf", "odt", "ppt", "pptx", "key", "pages"],
  sheet: ["xls", "xlsx", "csv", "ods", "numbers", "tsv"],
  pdf: ["pdf"],
  exec: ["exe", "msi", "app", "dll", "so", "dylib", "bin", "apk", "pkg", "deb", "rpm"],
  text: ["txt", "md", "log", "ini", "cfg", "conf", "env", "properties"],
  file: [],
};
const BY_EXT = new Map<string, FileKind>();
for (const [k, exts] of Object.entries(KINDS)) for (const e of exts) BY_EXT.set(e, k as FileKind);

export const kindOf = (ext: string): FileKind => BY_EXT.get(ext) ?? "file";

const FILE = (mark: string) =>
  svg(`<path d="M14 2.5H6.5A1.5 1.5 0 0 0 5 4v16a1.5 1.5 0 0 0 1.5 1.5h11A1.5 1.5 0 0 0 19 20V7.5z" opacity=".22" stroke="none" fill="currentColor"/><path d="M14 2.5H6.5A1.5 1.5 0 0 0 5 4v16a1.5 1.5 0 0 0 1.5 1.5h11A1.5 1.5 0 0 0 19 20V7.5zM14 2.5v5h5"/>${mark}`);

const FILE_ICONS: Record<FileKind, string> = {
  image: FILE('<circle cx="10" cy="12" r="1.5"/><path d="M17 18l-3.5-4-5.5 4"/>'),
  video: FILE('<path d="M10 11v6l5-3z"/>'),
  audio: FILE('<path d="M11 17.5V11l4-1v6"/><circle cx="10" cy="17.5" r="1.2"/>'),
  archive: FILE('<path d="M11 7v2M12 9v2M11 11v2M10.5 15h3v3h-3z"/>'),
  code: FILE('<path d="M10 12l-2 2.5 2 2.5M14 12l2 2.5-2 2.5"/>'),
  doc: FILE('<path d="M8.5 12h7M8.5 15h7M8.5 18h4"/>'),
  sheet: FILE('<path d="M8 11h8v7H8zM8 14.5h8M12 11v7"/>'),
  pdf: FILE('<path d="M8.5 17.5c2-3 3.5-6 3.5-7s-1-.8-1 0c0 1.5 3 5 5 5.5"/>'),
  exec: FILE('<path d="M9 13l2 1.5L9 16M12.5 17h3"/>'),
  text: FILE('<path d="M8.5 12h7M8.5 15h7M8.5 18h5"/>'),
  file: FILE(""),
};

export function fileIcon(ext: string): string {
  return FILE_ICONS[kindOf(ext)];
}

export function placeIcon(kind: string): string {
  return (ICONS as Record<string, string>)[kind] ?? (kind === "volume" || kind === "root" ? ICONS.drive : ICONS.folder);
}
