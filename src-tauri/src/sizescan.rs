//! TreeSize-style folder size analysis: parallel scan (rayon), kept in memory as an arena so the
//! UI can expand any folder instantly. Symlinks are not followed; on Unix the scan stays on the
//! starting file system (no double counting through mounts / firmlinks).
use rayon::prelude::*;
use serde::Serialize;
use std::cmp::Reverse;
use std::collections::BinaryHeap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};

const TOP_FILES: usize = 100;

#[derive(Debug)]
struct Node {
    name: String,
    path: PathBuf,
    size: u64,
    files: u64,
    dirs: u64,
    /// Files directly in this folder.
    own_size: u64,
    own_files: u64,
    children: Vec<u32>,
    /// Could not be read (permission denied, …).
    error: bool,
}

#[derive(Debug)]
pub struct Scan {
    nodes: Vec<Node>,
    top: Vec<FileItem>,
    pub errors: u64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NodeView {
    pub idx: u32,
    pub name: String,
    pub path: String,
    pub size: u64,
    pub files: u64,
    pub dirs: u64,
    pub own_size: u64,
    pub own_files: u64,
    pub has_children: bool,
    pub error: bool,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq, PartialOrd, Ord)]
#[serde(rename_all = "camelCase")]
pub struct FileItem {
    /// On-disk size (what the analysis adds up).
    pub size: u64,
    pub path: String,
    /// Declared size when it differs a lot from `size` (sparse VM images etc.), else 0.
    pub logical: u64,
}

#[derive(Debug, Default, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Progress {
    pub files: u64,
    pub dirs: u64,
    pub bytes: u64,
    pub current: String,
}

/// Shared counters while scanning (read by the progress reporter thread).
#[derive(Default)]
pub struct Ctx {
    pub files: AtomicU64,
    pub dirs: AtomicU64,
    pub bytes: AtomicU64,
    pub errors: AtomicU64,
    pub current: Mutex<String>,
    top: Mutex<BinaryHeap<Reverse<FileItem>>>,
    /// Smallest size in a full top list: cheap pre-check before locking.
    top_min: AtomicU64,
    /// Hard-linked files already counted (only files with more than one link go in here).
    links: Mutex<std::collections::HashSet<(u64, u64)>>,
}

impl Ctx {
    pub fn progress(&self) -> Progress {
        Progress {
            files: self.files.load(Ordering::Relaxed),
            dirs: self.dirs.load(Ordering::Relaxed),
            bytes: self.bytes.load(Ordering::Relaxed),
            current: self.current.lock().map(|c| c.clone()).unwrap_or_default(),
        }
    }

    fn offer(&self, size: u64, logical: u64, path: &Path) {
        if size <= self.top_min.load(Ordering::Relaxed) {
            return;
        }
        let mut heap = self.top.lock().unwrap();
        let logical = if logical > size.saturating_mul(2) && logical - size > 1 << 20 {
            logical
        } else {
            0
        };
        heap.push(Reverse(FileItem {
            size,
            path: path.to_string_lossy().into_owned(),
            logical,
        }));
        if heap.len() > TOP_FILES {
            heap.pop();
        }
        if heap.len() == TOP_FILES
            && let Some(Reverse(min)) = heap.peek()
        {
            self.top_min.store(min.size, Ordering::Relaxed);
        }
    }
}

struct Tmp {
    name: String,
    path: PathBuf,
    size: u64,
    files: u64,
    dirs: u64,
    own_size: u64,
    own_files: u64,
    children: Vec<Tmp>,
    error: bool,
}

#[cfg(unix)]
fn device(md: &fs::Metadata) -> Option<u64> {
    use std::os::unix::fs::MetadataExt;
    Some(md.dev())
}
#[cfg(not(unix))]
fn device(_md: &fs::Metadata) -> Option<u64> {
    None
}

fn scan_dir(path: PathBuf, dev: Option<u64>, skip: Option<&Path>, ctx: &Ctx, cancel: &AtomicBool) -> Tmp {
    let name = path
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_else(|| path.to_string_lossy().into_owned());
    let mut t = Tmp {
        name,
        path,
        size: 0,
        files: 0,
        dirs: 0,
        own_size: 0,
        own_files: 0,
        children: Vec::new(),
        error: false,
    };
    if cancel.load(Ordering::Relaxed) {
        return t;
    }
    ctx.dirs.fetch_add(1, Ordering::Relaxed);
    if let Ok(mut c) = ctx.current.try_lock() {
        *c = t.path.to_string_lossy().into_owned();
    }
    let rd = match fs::read_dir(&t.path) {
        Ok(rd) => rd,
        Err(_) => {
            t.error = true;
            ctx.errors.fetch_add(1, Ordering::Relaxed);
            return t;
        }
    };
    let mut subdirs = Vec::new();
    for de in rd.flatten() {
        let Ok(ft) = de.file_type() else { continue };
        if ft.is_symlink() {
            continue;
        }
        if ft.is_dir() {
            if dev.is_some() {
                // Skip other mounted file systems (and macOS firmlinks into the data volume).
                match de.metadata().ok().and_then(|m| device(&m)) {
                    Some(d) if Some(d) != dev => continue,
                    _ => {}
                }
            }
            let p = de.path();
            if skip == Some(p.as_path()) {
                continue; // macOS /System/Volumes: already counted through the firmlinks
            }
            subdirs.push(p);
        } else if let Ok(md) = de.metadata() {
            let path = de.path();
            // Real disk usage, not the declared length: a sparse 8 TB VM image may use only 69 GB.
            // Count a hard-linked file only the first time it's seen (like du / TreeSize).
            if let Some(id) = crate::fsops::hard_link_id(&md)
                && !ctx.links.lock().unwrap().insert(id)
            {
                t.own_files += 1;
                ctx.files.fetch_add(1, Ordering::Relaxed);
                continue;
            }
            let used = crate::fsops::disk_usage(&path, &md);
            t.own_size += used;
            t.own_files += 1;
            ctx.files.fetch_add(1, Ordering::Relaxed);
            ctx.bytes.fetch_add(used, Ordering::Relaxed);
            ctx.offer(used, md.len(), &path);
        }
    }
    t.children = subdirs
        .into_par_iter()
        .map(|p| scan_dir(p, dev, skip, ctx, cancel))
        .collect();
    t.size = t.own_size + t.children.iter().map(|c| c.size).sum::<u64>();
    t.files = t.own_files + t.children.iter().map(|c| c.files).sum::<u64>();
    t.dirs = t.children.len() as u64 + t.children.iter().map(|c| c.dirs).sum::<u64>();
    t
}

fn flatten(t: Tmp, nodes: &mut Vec<Node>) -> u32 {
    let idx = nodes.len() as u32;
    nodes.push(Node {
        name: t.name,
        path: t.path,
        size: t.size,
        files: t.files,
        dirs: t.dirs,
        own_size: t.own_size,
        own_files: t.own_files,
        children: Vec::new(),
        error: t.error,
    });
    let mut kids = t.children;
    kids.sort_by_key(|k| Reverse(k.size));
    let children = kids.into_iter().map(|k| flatten(k, nodes)).collect();
    nodes[idx as usize].children = children;
    idx
}

/// Scan `root` (blocking; uses the rayon pool). Returns None when cancelled.
pub fn run(root: &Path, ctx: &Ctx, cancel: &AtomicBool) -> Option<Scan> {
    let dev = fs::metadata(root).ok().and_then(|m| device(&m));
    let skip = crate::fsops::alias_dir(root);
    let tmp = scan_dir(root.to_path_buf(), dev, skip.as_deref(), ctx, cancel);
    if cancel.load(Ordering::Relaxed) {
        return None;
    }
    let mut nodes = Vec::new();
    flatten(tmp, &mut nodes);
    let mut top: Vec<FileItem> = ctx.top.lock().unwrap().drain().map(|Reverse(f)| f).collect();
    top.sort_by(|a, b| b.cmp(a));
    Some(Scan {
        nodes,
        top,
        errors: ctx.errors.load(Ordering::Relaxed),
    })
}

/// Totals only (no tree kept): parallel walk with the analysis' counting rules.
/// Returns None as soon as `stop()` says so (checked once per folder).
pub fn totals(root: &Path, stop: &(dyn Fn() -> bool + Sync)) -> Option<crate::fsops::SizeInfo> {
    let lmd = fs::symlink_metadata(root).ok()?;
    if !lmd.is_dir() {
        let bytes = if lmd.file_type().is_symlink() {
            0
        } else {
            crate::fsops::disk_usage(root, &lmd)
        };
        return Some(crate::fsops::SizeInfo {
            bytes,
            files: 1,
            dirs: 0,
        });
    }
    let dev = device(&lmd);
    let skip = crate::fsops::alias_dir(root);
    let links = Mutex::new(std::collections::HashSet::new());
    let stopped = AtomicBool::new(false);
    let (bytes, files, dirs) = sum_dir(root, dev, skip.as_deref(), &links, stop, &stopped);
    (!stopped.load(Ordering::Relaxed)).then_some(crate::fsops::SizeInfo { bytes, files, dirs })
}

/// Folder totals plus the total of each direct sub-folder, in one parallel pass (quick view).
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WithChildren {
    pub total: crate::fsops::SizeInfo,
    /// (folder name, totals) for every direct sub-folder that was scanned.
    pub children: Vec<(String, crate::fsops::SizeInfo)>,
}

pub fn totals_with_children(root: &Path, stop: &(dyn Fn() -> bool + Sync)) -> Option<WithChildren> {
    let lmd = fs::symlink_metadata(root).ok()?;
    if !lmd.is_dir() {
        return totals(root, stop).map(|total| WithChildren {
            total,
            children: Vec::new(),
        });
    }
    let dev = device(&lmd);
    let skip = crate::fsops::alias_dir(root);
    let links = Mutex::new(std::collections::HashSet::new());
    let stopped = AtomicBool::new(false);
    let rd = fs::read_dir(root).ok()?;
    let (mut bytes, mut files) = (0u64, 0u64);
    let mut subdirs = Vec::new();
    for de in rd.flatten() {
        let Ok(ft) = de.file_type() else { continue };
        if ft.is_dir() {
            let p = de.path();
            if skip.as_deref() == Some(p.as_path())
                || (dev.is_some() && de.metadata().ok().and_then(|m| device(&m)) != dev)
            {
                continue;
            }
            subdirs.push((de.file_name().to_string_lossy().into_owned(), p));
        } else {
            files += 1;
            if ft.is_symlink() {
                continue;
            }
            let Ok(md) = de.metadata() else { continue };
            if let Some(id) = crate::fsops::hard_link_id(&md)
                && !links.lock().unwrap().insert(id)
            {
                continue;
            }
            bytes += crate::fsops::disk_usage(&de.path(), &md);
        }
    }
    let children: Vec<(String, crate::fsops::SizeInfo)> = subdirs
        .into_par_iter()
        .map(|(name, p)| {
            let (b, f, d) = sum_dir(&p, dev, skip.as_deref(), &links, stop, &stopped);
            (
                name,
                crate::fsops::SizeInfo {
                    bytes: b,
                    files: f,
                    dirs: d,
                },
            )
        })
        .collect();
    if stopped.load(Ordering::Relaxed) {
        return None;
    }
    let total = crate::fsops::SizeInfo {
        bytes: bytes + children.iter().map(|c| c.1.bytes).sum::<u64>(),
        files: files + children.iter().map(|c| c.1.files).sum::<u64>(),
        dirs: children.len() as u64 + children.iter().map(|c| c.1.dirs).sum::<u64>(),
    };
    Some(WithChildren { total, children })
}

fn sum_dir(
    path: &Path,
    dev: Option<u64>,
    skip: Option<&Path>,
    links: &Mutex<std::collections::HashSet<(u64, u64)>>,
    stop: &(dyn Fn() -> bool + Sync),
    stopped: &AtomicBool,
) -> (u64, u64, u64) {
    if stopped.load(Ordering::Relaxed) || stop() {
        stopped.store(true, Ordering::Relaxed);
        return (0, 0, 0);
    }
    let Ok(rd) = fs::read_dir(path) else {
        return (0, 0, 0);
    };
    let (mut bytes, mut files) = (0u64, 0u64);
    let mut subdirs = Vec::new();
    for de in rd.flatten() {
        let Ok(ft) = de.file_type() else { continue };
        if ft.is_dir() {
            let p = de.path();
            if skip == Some(p.as_path()) {
                continue;
            }
            if dev.is_some() && de.metadata().ok().and_then(|m| device(&m)) != dev {
                continue;
            }
            subdirs.push(p);
        } else {
            files += 1;
            if ft.is_symlink() {
                continue;
            }
            let Ok(md) = de.metadata() else { continue };
            if let Some(id) = crate::fsops::hard_link_id(&md)
                && !links.lock().unwrap().insert(id)
            {
                continue;
            }
            bytes += crate::fsops::disk_usage(&de.path(), &md);
        }
    }
    let n = subdirs.len() as u64;
    let (b, f, d) = subdirs
        .into_par_iter()
        .map(|p| sum_dir(&p, dev, skip, links, stop, stopped))
        .reduce(|| (0, 0, 0), |a, b| (a.0 + b.0, a.1 + b.1, a.2 + b.2));
    (bytes + b, files + f, n + d)
}

impl Scan {
    fn view(&self, idx: u32) -> Option<NodeView> {
        let n = self.nodes.get(idx as usize)?;
        Some(NodeView {
            idx,
            name: n.name.clone(),
            path: n.path.to_string_lossy().into_owned(),
            size: n.size,
            files: n.files,
            dirs: n.dirs,
            own_size: n.own_size,
            own_files: n.own_files,
            has_children: !n.children.is_empty(),
            error: n.error,
        })
    }

    pub fn root(&self) -> NodeView {
        self.view(0).expect("scan has a root")
    }

    /// Sub-folders of `idx`, largest first.
    pub fn children(&self, idx: u32) -> Vec<NodeView> {
        self.nodes
            .get(idx as usize)
            .map(|n| n.children.iter().filter_map(|&c| self.view(c)).collect())
            .unwrap_or_default()
    }

    pub fn top_files(&self) -> Vec<FileItem> {
        self.top.clone()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sizes_add_up_and_sort() {
        let t = tempfile::tempdir().unwrap();
        let r = t.path();
        fs::create_dir_all(r.join("big/inner")).unwrap();
        fs::create_dir_all(r.join("small")).unwrap();
        fs::write(r.join("big/inner/a.bin"), vec![1u8; 500_000]).unwrap();
        fs::write(r.join("big/b.bin"), vec![1u8; 100_000]).unwrap();
        fs::write(r.join("small/c.txt"), b"abc").unwrap();
        fs::write(r.join("root.txt"), b"12").unwrap();
        let used = |p: &str| {
            let p = r.join(p);
            crate::fsops::disk_usage(&p, &fs::metadata(&p).unwrap())
        };
        let ctx = Ctx::default();
        let s = run(r, &ctx, &AtomicBool::new(false)).unwrap();
        let root = s.root();
        let all = used("big/inner/a.bin") + used("big/b.bin") + used("small/c.txt") + used("root.txt");
        assert_eq!(root.size, all);
        assert_eq!(root.files, 4);
        assert_eq!(root.dirs, 3);
        assert_eq!((root.own_size, root.own_files), (used("root.txt"), 1));
        let kids = s.children(0);
        assert_eq!(
            kids.iter().map(|k| k.name.as_str()).collect::<Vec<_>>(),
            ["big", "small"]
        );
        assert_eq!(kids[0].size, used("big/inner/a.bin") + used("big/b.bin"));
        assert!(kids[0].has_children);
        let top = s.top_files();
        assert!(top[0].path.ends_with("a.bin"));
        assert_eq!(top[0].logical, 0);
        assert_eq!(top.len(), 4);
    }

    /// Hard links share one copy on disk: counted once, like `du`.
    #[cfg(unix)]
    #[test]
    fn hard_links_count_once() {
        let t = tempfile::tempdir().unwrap();
        let a = t.path().join("a.bin");
        fs::write(&a, vec![1u8; 200_000]).unwrap();
        fs::create_dir(t.path().join("sub")).unwrap();
        fs::hard_link(&a, t.path().join("sub/b.bin")).unwrap();
        fs::hard_link(&a, t.path().join("c.bin")).unwrap();
        let one = crate::fsops::disk_usage(&a, &fs::metadata(&a).unwrap());
        let s = run(t.path(), &Ctx::default(), &AtomicBool::new(false)).unwrap();
        assert_eq!(s.root().size, one);
        assert_eq!(s.root().files, 3);
        assert_eq!(crate::fsops::tree_size(t.path()).bytes, one);
    }

    /// A sparse file declaring 1 GB but holding a few bytes counts as its real disk usage.
    #[cfg(unix)]
    #[test]
    fn sparse_files_count_real_usage() {
        let t = tempfile::tempdir().unwrap();
        let f = t.path().join("disk.img");
        let mut file = fs::File::create(&f).unwrap();
        std::io::Write::write_all(&mut file, b"header").unwrap();
        file.set_len(1 << 30).unwrap();
        drop(file);
        let s = run(t.path(), &Ctx::default(), &AtomicBool::new(false)).unwrap();
        assert!(s.root().size < 1 << 20, "counted {} bytes", s.root().size);
        let top = s.top_files();
        assert_eq!(top[0].logical, 1 << 30);
        assert!(crate::fsops::tree_size(t.path()).bytes < 1 << 20);
    }

    #[test]
    fn totals_match_analysis_and_stop() {
        let t = tempfile::tempdir().unwrap();
        fs::create_dir_all(t.path().join("a/b")).unwrap();
        fs::write(t.path().join("a/b/x.bin"), vec![1u8; 300_000]).unwrap();
        fs::write(t.path().join("a/y.txt"), b"hi").unwrap();
        let s = run(t.path(), &Ctx::default(), &AtomicBool::new(false))
            .unwrap()
            .root();
        let q = totals(t.path(), &|| false).unwrap();
        assert_eq!((q.bytes, q.files, q.dirs), (s.size, s.files, s.dirs));
        assert!(totals(t.path(), &|| true).is_none());
        let f = totals(&t.path().join("a/y.txt"), &|| false).unwrap();
        assert_eq!(f.files, 1);
        let w = totals_with_children(t.path(), &|| false).unwrap();
        assert_eq!(
            (w.total.bytes, w.total.files, w.total.dirs),
            (q.bytes, q.files, q.dirs)
        );
        assert_eq!(w.children.len(), 1);
        assert_eq!(w.children[0].0, "a");
        assert_eq!(w.children[0].1.bytes, q.bytes);
        assert!(totals_with_children(t.path(), &|| true).is_none());
    }

    #[test]
    fn cancel_returns_none() {
        let t = tempfile::tempdir().unwrap();
        assert!(run(t.path(), &Ctx::default(), &AtomicBool::new(true)).is_none());
    }
}

/// Manual benchmark: `SCAN_BENCH=/some/dir cargo test --release --lib bench_vs_serial -- --ignored --nocapture`
#[cfg(test)]
#[test]
#[ignore]
fn bench_vs_serial() {
    let Some(dir) = std::env::var_os("SCAN_BENCH") else {
        return;
    };
    let dir = PathBuf::from(dir);
    let t = std::time::Instant::now();
    let s = run(&dir, &Ctx::default(), &AtomicBool::new(false)).unwrap();
    let par = t.elapsed();
    let t = std::time::Instant::now();
    let serial = crate::fsops::tree_size(&dir);
    let ser = t.elapsed();
    let r = s.root();
    if std::env::var_os("SCAN_TREE").is_some() {
        let mut stack = vec![(0u32, 0usize)];
        while let Some((idx, depth)) = stack.pop() {
            let kids: Vec<_> = s
                .children(idx)
                .into_iter()
                .take(8)
                .filter(|c| c.size > 5_000_000_000)
                .collect();
            for c in kids.into_iter().rev() {
                println!(
                    "{:indent$}{:>7.1} GB  {}",
                    "",
                    c.size as f64 / 1e9,
                    c.path,
                    indent = depth * 2
                );
                if depth < 4 {
                    stack.push((c.idx, depth + 1));
                }
            }
        }
        return;
    }
    println!(
        "parallel: {par:?}  {} files {} bytes | serial: {ser:?}  {} files {} bytes",
        r.files, r.size, serial.files, serial.bytes
    );
}
