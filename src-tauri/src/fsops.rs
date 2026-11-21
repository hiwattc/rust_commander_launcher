//! Basic file system operations: listing, create, rename, delete, path resolution.
use crate::error::{AppError, AppResult, IoCtx};
use serde::Serialize;
use std::fs;
use std::path::{Path, PathBuf};
use std::time::UNIX_EPOCH;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Entry {
    pub name: String,
    pub path: String,
    pub is_dir: bool,
    pub is_symlink: bool,
    pub is_hidden: bool,
    pub size: u64,
    /// Modified time, ms since the epoch.
    pub modified: Option<i64>,
    /// Lower-case extension without the dot ("" for folders and dotfiles).
    pub ext: String,
    pub readonly: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DirNode {
    pub name: String,
    pub path: String,
    pub has_children: bool,
    pub is_hidden: bool,
}

pub fn path_str(p: &Path) -> String {
    p.to_string_lossy().into_owned()
}

fn file_name(p: &Path) -> String {
    p.file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_else(|| path_str(p))
}

#[cfg(windows)]
fn hidden_attr(md: &fs::Metadata) -> bool {
    use std::os::windows::fs::MetadataExt;
    const HIDDEN: u32 = 0x2;
    const SYSTEM: u32 = 0x4;
    md.file_attributes() & (HIDDEN | SYSTEM) != 0
}
#[cfg(not(windows))]
fn hidden_attr(_md: &fs::Metadata) -> bool {
    false
}

pub fn is_hidden(name: &str, md: &fs::Metadata) -> bool {
    name.starts_with('.') || hidden_attr(md)
}

pub fn ext_of(name: &str, is_dir: bool) -> String {
    if is_dir {
        return String::new();
    }
    match name.rfind('.') {
        Some(i) if i > 0 && i + 1 < name.len() => name[i + 1..].to_lowercase(),
        _ => String::new(),
    }
}

pub fn entry_for(path: &Path) -> AppResult<Entry> {
    let lmd = fs::symlink_metadata(path).ctx(path)?;
    let is_symlink = lmd.file_type().is_symlink();
    // Follow links for type/size; a broken link is shown as a file.
    let md = if is_symlink {
        fs::metadata(path).unwrap_or(lmd.clone())
    } else {
        lmd.clone()
    };
    let name = file_name(path);
    let is_dir = md.is_dir();
    Ok(Entry {
        ext: ext_of(&name, is_dir),
        is_hidden: is_hidden(&name, &lmd),
        name,
        path: path_str(path),
        is_dir,
        is_symlink,
        size: if is_dir { 0 } else { md.len() },
        modified: md
            .modified()
            .ok()
            .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
            .map(|d| d.as_millis() as i64),
        readonly: md.permissions().readonly(),
    })
}

pub fn list_dir(dir: &Path, show_hidden: bool) -> AppResult<Vec<Entry>> {
    let rd = fs::read_dir(dir).ctx(dir)?;
    let mut out = Vec::new();
    for de in rd.flatten() {
        // Entries that vanish or can't be stat'ed are skipped rather than failing the listing.
        if let Ok(e) = entry_for(&de.path())
            && (show_hidden || !e.is_hidden)
        {
            out.push(e);
        }
    }
    Ok(out)
}

/// Does `dir` contain at least one sub-folder? Checks a bounded number of entries so huge folders stay fast.
fn has_subdir(dir: &Path, show_hidden: bool) -> bool {
    let Ok(rd) = fs::read_dir(dir) else { return false };
    for de in rd.flatten().take(2000) {
        let Ok(ft) = de.file_type() else { continue };
        let is_dir = ft.is_dir() || (ft.is_symlink() && de.path().is_dir());
        if !is_dir {
            continue;
        }
        if show_hidden {
            return true;
        }
        let name = de.file_name().to_string_lossy().into_owned();
        if let Ok(md) = de.metadata()
            && !is_hidden(&name, &md)
        {
            return true;
        }
    }
    false
}

pub fn list_subdirs(dir: &Path, show_hidden: bool) -> AppResult<Vec<DirNode>> {
    let rd = fs::read_dir(dir).ctx(dir)?;
    let mut out = Vec::new();
    for de in rd.flatten() {
        let p = de.path();
        let Ok(ft) = de.file_type() else { continue };
        if !(ft.is_dir() || (ft.is_symlink() && p.is_dir())) {
            continue;
        }
        let name = de.file_name().to_string_lossy().into_owned();
        let hidden = de
            .metadata()
            .map(|md| is_hidden(&name, &md))
            .unwrap_or(name.starts_with('.'));
        if hidden && !show_hidden {
            continue;
        }
        out.push(DirNode {
            has_children: true,
            name,
            path: path_str(&p),
            is_hidden: hidden,
        });
    }
    // Peeking into every child is costly for huge folders (node_modules…): assume "has children" there.
    if out.len() <= 400 {
        for n in &mut out {
            n.has_children = has_subdir(Path::new(&n.path), show_hidden);
        }
    }
    out.sort_by_key(|a| a.name.to_lowercase());
    Ok(out)
}

/// Validate a single file/folder name typed by the user. Uses the union of Windows and Unix rules so
/// names stay portable between the two targets.
pub fn validate_name(name: &str) -> AppResult<()> {
    let n = name.trim();
    if n.is_empty() {
        return Err(AppError::user("이름을 입력하세요."));
    }
    if n == "." || n == ".." {
        return Err(AppError::user("'.' 이나 '..' 은 이름으로 쓸 수 없습니다."));
    }
    if let Some(c) = n
        .chars()
        .find(|c| matches!(c, '/' | '\\' | '<' | '>' | ':' | '"' | '|' | '?' | '*') || c.is_control())
    {
        return Err(AppError::user(format!(
            "이름에 쓸 수 없는 문자가 있습니다: {c:?}"
        )));
    }
    if n.ends_with('.') || name.ends_with(' ') {
        return Err(AppError::user("이름은 마침표나 공백으로 끝날 수 없습니다."));
    }
    let stem = n.split('.').next().unwrap_or("").to_ascii_uppercase();
    const RESERVED: [&str; 22] = [
        "CON", "PRN", "AUX", "NUL", "COM1", "COM2", "COM3", "COM4", "COM5", "COM6", "COM7", "COM8", "COM9",
        "LPT1", "LPT2", "LPT3", "LPT4", "LPT5", "LPT6", "LPT7", "LPT8", "LPT9",
    ];
    if RESERVED.contains(&stem.as_str()) {
        return Err(AppError::user(format!(
            "'{stem}' 은 Windows 예약 이름이라 쓸 수 없습니다."
        )));
    }
    if n.len() > 255 {
        return Err(AppError::user("이름이 너무 깁니다."));
    }
    Ok(())
}

fn exists_no_follow(p: &Path) -> bool {
    fs::symlink_metadata(p).is_ok()
}

pub fn create_dir(parent: &Path, name: &str) -> AppResult<Entry> {
    validate_name(name)?;
    let p = parent.join(name.trim());
    if exists_no_follow(&p) {
        return Err(AppError::new(
            format!("'{}' 이(가) 이미 있습니다.", name.trim()),
            path_str(&p),
        ));
    }
    fs::create_dir(&p).ctx(&p)?;
    entry_for(&p)
}

pub fn create_file(parent: &Path, name: &str) -> AppResult<Entry> {
    validate_name(name)?;
    let p = parent.join(name.trim());
    fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&p)
        .ctx(&p)?;
    entry_for(&p)
}

pub fn rename(path: &Path, new_name: &str) -> AppResult<Entry> {
    validate_name(new_name)?;
    let new_name = new_name.trim();
    let parent = path
        .parent()
        .ok_or_else(|| AppError::user("최상위 경로는 이름을 바꿀 수 없습니다."))?;
    let target = parent.join(new_name);
    let old_name = file_name(path);
    if old_name == new_name {
        return entry_for(path);
    }
    let case_only = old_name.to_lowercase() == new_name.to_lowercase();
    if case_only {
        // Case-insensitive file systems (default on Windows and macOS) see the target as existing:
        // go through a temporary name.
        let tmp = parent.join(format!(".{new_name}.ft-rename-{}", std::process::id()));
        fs::rename(path, &tmp).ctx(path)?;
        if let Err(e) = fs::rename(&tmp, &target) {
            let _ = fs::rename(&tmp, path);
            return Err(AppError::io(&e, &target));
        }
    } else {
        if exists_no_follow(&target) {
            return Err(AppError::new(
                format!("'{new_name}' 이(가) 이미 있습니다."),
                path_str(&target),
            ));
        }
        fs::rename(path, &target).ctx(path)?;
    }
    entry_for(&target)
}

pub fn remove_permanently(p: &Path) -> AppResult<()> {
    let md = fs::symlink_metadata(p).ctx(p)?;
    if md.is_dir() {
        fs::remove_dir_all(p).ctx(p)
    } else {
        fs::remove_file(p).ctx(p)
    }
}

pub fn delete(paths: &[PathBuf], to_trash: bool) -> AppResult<()> {
    if to_trash {
        trash::delete_all(paths).map_err(|e| {
            AppError::new(
                "휴지통으로 보내지 못했습니다. (영구 삭제는 Shift+Delete)",
                e.to_string(),
            )
        })
    } else {
        for p in paths {
            remove_permanently(p)?;
        }
        Ok(())
    }
}

pub fn home() -> PathBuf {
    dirs::home_dir().unwrap_or_else(|| PathBuf::from(if cfg!(windows) { "C:\\" } else { "/" }))
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Resolved {
    /// Folder to show.
    pub dir: String,
    /// File to select when the input pointed at a file.
    pub select: Option<String>,
}

/// Resolve a path typed in the address bar: `~` expansion, relative to `base`, files → parent + select.
pub fn resolve(input: &str, base: &Path) -> AppResult<Resolved> {
    let s = input.trim().trim_matches('"');
    if s.is_empty() {
        return Err(AppError::user("경로를 입력하세요."));
    }
    let mut p = if s == "~" {
        home()
    } else if let Some(rest) = s.strip_prefix("~/").or_else(|| s.strip_prefix("~\\")) {
        home().join(rest)
    } else {
        let p = PathBuf::from(s);
        if p.is_absolute() { p } else { base.join(p) }
    };
    // Windows: "C:" → "C:\"
    if cfg!(windows) && s.len() == 2 && s.ends_with(':') {
        p = PathBuf::from(format!("{s}\\"));
    }
    let canon = dunce_canonical(&p)
        .map_err(|e| AppError::new(format!("경로를 찾을 수 없습니다: {s}"), e.to_string()))?;
    if canon.is_dir() {
        Ok(Resolved {
            dir: path_str(&canon),
            select: None,
        })
    } else {
        let parent = canon
            .parent()
            .map(Path::to_path_buf)
            .unwrap_or_else(|| canon.clone());
        Ok(Resolved {
            dir: path_str(&parent),
            select: Some(path_str(&canon)),
        })
    }
}

/// `fs::canonicalize` without the Windows `\\?\` verbatim prefix for ordinary drive paths.
pub fn dunce_canonical(p: &Path) -> std::io::Result<PathBuf> {
    let c = fs::canonicalize(p)?;
    #[cfg(windows)]
    {
        let s = c.to_string_lossy();
        if let Some(rest) = s.strip_prefix(r"\\?\") {
            if rest.as_bytes().get(1) == Some(&b':') {
                return Ok(PathBuf::from(rest.to_string()));
            }
            if let Some(unc) = rest.strip_prefix("UNC\\") {
                return Ok(PathBuf::from(format!(r"\\{unc}")));
            }
        }
    }
    Ok(c)
}

/// Space a file really takes on disk (TreeSize / `du` style). Differs from `len()` for sparse files
/// (VM disk images such as OrbStack's data.img.raw declare 8 TB but use a few GB) and for
/// compressed files on Windows.
/// Folder a size walk starting at `root` must not enter because its contents are already reachable
/// another way. macOS: "/" firmlinks /Users, /Applications, /Library, /opt, /private … into the
/// data volume, which is *also* mounted at /System/Volumes/Data — counting both doubles everything.
/// (The device-id check doesn't catch it: both paths report the same device.)
pub fn alias_dir(root: &Path) -> Option<PathBuf> {
    let vols = Path::new("/System/Volumes");
    (cfg!(target_os = "macos") && !root.starts_with(vols)).then(|| vols.to_path_buf())
}

/// Hard-link identity: `Some((device, inode))` when the file has more than one link, so a size
/// walk can count it once (like `du`). Cargo/rustc output, Time Machine and package managers
/// hard-link a lot. None on Windows (std has no stable link count there) and for single links.
#[cfg(unix)]
pub fn hard_link_id(md: &fs::Metadata) -> Option<(u64, u64)> {
    use std::os::unix::fs::MetadataExt;
    (md.nlink() > 1).then(|| (md.dev(), md.ino()))
}
#[cfg(not(unix))]
pub fn hard_link_id(_md: &fs::Metadata) -> Option<(u64, u64)> {
    None
}

#[cfg(unix)]
pub fn disk_usage(_path: &Path, md: &fs::Metadata) -> u64 {
    use std::os::unix::fs::MetadataExt;
    md.blocks() * 512
}

#[cfg(windows)]
pub fn disk_usage(path: &Path, md: &fs::Metadata) -> u64 {
    use std::os::windows::ffi::OsStrExt;
    use std::os::windows::fs::MetadataExt;
    const SPARSE: u32 = 0x200;
    const COMPRESSED: u32 = 0x800;
    // Only these can differ from the logical size; skip the extra call for ordinary files.
    if md.file_attributes() & (SPARSE | COMPRESSED) == 0 {
        return md.len();
    }
    let wide: Vec<u16> = path.as_os_str().encode_wide().chain(std::iter::once(0)).collect();
    let mut high: u32 = 0;
    // SAFETY: `wide` is a NUL-terminated UTF-16 path and `high` a valid out pointer.
    let low =
        unsafe { windows_sys::Win32::Storage::FileSystem::GetCompressedFileSizeW(wide.as_ptr(), &mut high) };
    if low == u32::MAX && unsafe { windows_sys::Win32::Foundation::GetLastError() } != 0 {
        return md.len();
    }
    ((high as u64) << 32) | low as u64
}

#[cfg(not(any(unix, windows)))]
pub fn disk_usage(_path: &Path, md: &fs::Metadata) -> u64 {
    md.len()
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SizeInfo {
    pub bytes: u64,
    pub files: u64,
    pub dirs: u64,
}

/// Disk usage of a file or folder tree — the same rules and the same parallel scan as the
/// TreeSize-style analysis (allocated size, hard links once, same file system, no macOS
/// /System/Volumes double count). Used by Space, quick view and the properties dialog.
pub fn tree_size(p: &Path) -> SizeInfo {
    tree_size_until(p, &|| false).unwrap_or(SizeInfo {
        bytes: 0,
        files: 0,
        dirs: 0,
    })
}

/// Like `tree_size`, but gives up (None) as soon as `stop()` returns true.
pub fn tree_size_until(p: &Path, stop: &(dyn Fn() -> bool + Sync)) -> Option<SizeInfo> {
    crate::sizescan::totals(p, stop)
}

/// Bytes a copy will actually read (logical file lengths) and the file count, for transfer
/// progress. Not disk usage: a sparse 8 TB image really is 8 TB to copy.
pub fn logical_size(p: &Path) -> (u64, u64) {
    let (mut files, mut bytes) = (0, 0);
    for e in walkdir::WalkDir::new(p).follow_links(false).into_iter().flatten() {
        if !e.file_type().is_dir() {
            files += 1;
            bytes += e.metadata().map(|m| m.len()).unwrap_or(0);
        }
    }
    (files, bytes)
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Space {
    pub free: u64,
    pub total: u64,
}

pub fn disk_space(p: &Path) -> AppResult<Space> {
    let free = fs4::available_space(p).ctx(p)?;
    let total = fs4::total_space(p).ctx(p)?;
    Ok(Space { free, total })
}

/// "name (2).ext", "name (3).ext", … — first one not present in `dir`.
pub fn unique_name(dir: &Path, name: &str) -> String {
    if !exists_no_follow(&dir.join(name)) {
        return name.to_string();
    }
    let (stem, ext) = match name.rfind('.') {
        Some(i) if i > 0 => (&name[..i], &name[i..]),
        _ => (name, ""),
    };
    // Strip an existing " (n)" so copies of copies don't become "a (2) (2)".
    let base = match stem.rfind(" (") {
        Some(i) if stem.ends_with(')') && stem[i + 2..stem.len() - 1].chars().all(|c| c.is_ascii_digit()) => {
            &stem[..i]
        }
        _ => stem,
    };
    (2..)
        .map(|n| format!("{base} ({n}){ext}"))
        .find(|c| !exists_no_follow(&dir.join(c)))
        .expect("unbounded range")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn names_are_validated() {
        assert!(validate_name("hello.txt").is_ok());
        assert!(validate_name("한글 폴더").is_ok());
        assert!(validate_name("").is_err());
        assert!(validate_name("..").is_err());
        assert!(validate_name("a/b").is_err());
        assert!(validate_name("a:b").is_err());
        assert!(validate_name("con.txt").is_err());
        assert!(validate_name("ends.").is_err());
    }

    #[test]
    fn ext_rules() {
        assert_eq!(ext_of("a.TXT", false), "txt");
        assert_eq!(ext_of(".bashrc", false), "");
        assert_eq!(ext_of("archive.tar.gz", false), "gz");
        assert_eq!(ext_of("dir.d", true), "");
        assert_eq!(ext_of("noext", false), "");
    }

    #[test]
    fn create_rename_delete() {
        let t = tempfile::tempdir().unwrap();
        let d = create_dir(t.path(), "sub").unwrap();
        assert!(d.is_dir);
        assert!(create_dir(t.path(), "sub").is_err());
        let f = create_file(Path::new(&d.path), "a.txt").unwrap();
        assert_eq!(f.ext, "txt");
        assert!(create_file(Path::new(&d.path), "a.txt").is_err());
        let r = rename(Path::new(&f.path), "b.md").unwrap();
        assert_eq!(r.name, "b.md");
        // case-only rename
        let r2 = rename(Path::new(&r.path), "B.md").unwrap();
        assert_eq!(r2.name, "B.md");
        let names: Vec<_> = list_dir(Path::new(&d.path), true)
            .unwrap()
            .into_iter()
            .map(|e| e.name)
            .collect();
        assert_eq!(names, vec!["B.md"]);
        delete(&[PathBuf::from(&d.path)], false).unwrap();
        assert!(!Path::new(&d.path).exists());
    }

    #[test]
    fn hidden_filtering_and_subdirs() {
        let t = tempfile::tempdir().unwrap();
        fs::create_dir(t.path().join(".hid")).unwrap();
        fs::create_dir(t.path().join("vis")).unwrap();
        fs::create_dir(t.path().join("vis").join("inner")).unwrap();
        fs::write(t.path().join("f.txt"), "x").unwrap();
        assert_eq!(list_dir(t.path(), false).unwrap().len(), 2);
        assert_eq!(list_dir(t.path(), true).unwrap().len(), 3);
        let subs = list_subdirs(t.path(), false).unwrap();
        assert_eq!(subs.len(), 1);
        assert!(subs[0].has_children);
    }

    #[test]
    fn unique_names() {
        let t = tempfile::tempdir().unwrap();
        assert_eq!(unique_name(t.path(), "a.txt"), "a.txt");
        fs::write(t.path().join("a.txt"), "").unwrap();
        assert_eq!(unique_name(t.path(), "a.txt"), "a (2).txt");
        fs::write(t.path().join("a (2).txt"), "").unwrap();
        assert_eq!(unique_name(t.path(), "a.txt"), "a (3).txt");
        assert_eq!(unique_name(t.path(), "a (2).txt"), "a (3).txt");
        fs::create_dir(t.path().join("dir")).unwrap();
        assert_eq!(unique_name(t.path(), "dir"), "dir (2)");
    }

    #[test]
    fn resolve_paths() {
        let t = tempfile::tempdir().unwrap();
        fs::write(t.path().join("x.txt"), "").unwrap();
        let r = resolve("x.txt", t.path()).unwrap();
        assert!(r.select.unwrap().ends_with("x.txt"));
        let r = resolve(".", t.path()).unwrap();
        assert!(r.select.is_none());
        assert!(resolve("nope-404", t.path()).is_err());
        assert!(resolve("~", t.path()).is_ok());
    }

    #[test]
    fn sizes() {
        let t = tempfile::tempdir().unwrap();
        fs::create_dir(t.path().join("d")).unwrap();
        fs::write(t.path().join("d").join("a"), "12345").unwrap();
        fs::write(t.path().join("b"), "123").unwrap();
        let s = tree_size(t.path());
        let used = |p: &Path| disk_usage(p, &fs::metadata(p).unwrap());
        let expect = used(&t.path().join("d").join("a")) + used(&t.path().join("b"));
        assert_eq!((s.bytes, s.files, s.dirs), (expect, 2, 1));
    }
}
