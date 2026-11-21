//! Everything-style file name index: every file/folder name on the indexed roots kept in memory
//! (compact arena + one string buffer), searched in parallel in milliseconds, kept fresh by a file
//! system watcher (re-listing only the folders that changed) and cached on disk for fast start-up.
use crate::fsops::{Entry, is_hidden};
use crate::search::Matcher;
use rayon::prelude::*;
use serde::{Deserialize, Serialize};
use std::fs;
use std::io::{Read, Write};
use std::path::{MAIN_SEPARATOR, Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::time::UNIX_EPOCH;

const NONE: u32 = u32::MAX;
const F_DIR: u8 = 1;
/// Hidden itself or below a hidden folder.
const F_HIDDEN: u8 = 2;
const F_DEAD: u8 = 4;
/// Lower-case name equals the name: `lower` points into `names`.
const F_LOWER_SAME: u8 = 8;

#[derive(Clone, Copy, Debug)]
struct E {
    name: u32,
    lower: u32,
    nlen: u16,
    llen: u16,
    flags: u8,
    parent: u32,
    first_child: u32,
    next: u32,
    size: u64,
    /// Seconds since the epoch.
    mtime: u32,
}

#[derive(Default)]
pub struct Index {
    e: Vec<E>,
    names: String,
    lower: String,
    roots: Vec<u32>,
    dead: usize,
}

// ------------------------------------------------------------------ building (parallel scan)

struct TFile {
    name: String,
    size: u64,
    mtime: u32,
    hidden: bool,
}

struct TDir {
    name: String,
    mtime: u32,
    hidden: bool,
    files: Vec<TFile>,
    dirs: Vec<TDir>,
}

fn secs(md: &fs::Metadata) -> u32 {
    md.modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_secs().min(u32::MAX as u64) as u32)
        .unwrap_or(0)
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

pub struct BuildCtx<'a> {
    pub cancel: &'a AtomicBool,
    pub count: &'a AtomicU64,
}

fn scan(
    path: &Path,
    name: String,
    md: Option<&fs::Metadata>,
    dev: Option<u64>,
    skip: Option<&Path>,
    cx: &BuildCtx,
) -> TDir {
    let mut d = TDir {
        hidden: md.map(|m| is_hidden(&name, m)).unwrap_or(false),
        mtime: md.map(secs).unwrap_or(0),
        name,
        files: Vec::new(),
        dirs: Vec::new(),
    };
    if cx.cancel.load(Ordering::Relaxed) {
        return d;
    }
    let Ok(rd) = fs::read_dir(path) else { return d };
    let mut sub = Vec::new();
    for de in rd.flatten() {
        let Ok(ft) = de.file_type() else { continue };
        let fname = de.file_name().to_string_lossy().into_owned();
        let Ok(md) = de.metadata() else { continue };
        cx.count.fetch_add(1, Ordering::Relaxed);
        if ft.is_dir() {
            let p = de.path();
            if skip == Some(p.as_path()) {
                continue;
            }
            if dev.is_some() && device(&md) != dev {
                continue; // other mounted file system
            }
            sub.push((p, fname, md));
        } else {
            d.files.push(TFile {
                hidden: is_hidden(&fname, &md),
                size: md.len(),
                mtime: secs(&md),
                name: fname,
            });
        }
    }
    d.dirs = sub
        .into_par_iter()
        .map(|(p, n, md)| scan(&p, n, Some(&md), dev, skip, cx))
        .collect();
    d
}

/// Index roots: macOS/Linux "/", Windows the local fixed drives (like Everything: no network
/// shares, USB sticks or optical drives — those are slow, come and go, or are huge).
pub fn default_roots() -> Vec<PathBuf> {
    crate::places::roots()
        .into_iter()
        .filter(|p| p.kind == "drive" || p.kind == "root")
        .map(|p| PathBuf::from(p.path))
        .filter(|p| is_fixed_drive(p))
        .collect()
}

#[cfg(windows)]
fn is_fixed_drive(root: &Path) -> bool {
    use std::os::windows::ffi::OsStrExt;
    const DRIVE_FIXED: u32 = 3;
    let wide: Vec<u16> = root.as_os_str().encode_wide().chain(std::iter::once(0)).collect();
    // SAFETY: NUL-terminated UTF-16 root path ("C:\").
    unsafe { windows_sys::Win32::Storage::FileSystem::GetDriveTypeW(wide.as_ptr()) == DRIVE_FIXED }
}
#[cfg(not(windows))]
fn is_fixed_drive(_root: &Path) -> bool {
    true
}

impl Index {
    pub fn build(roots: &[PathBuf], cx: &BuildCtx) -> Option<Index> {
        let mut ix = Index::default();
        for r in roots {
            let md = fs::metadata(r).ok();
            let dev = md.as_ref().and_then(device);
            let skip = crate::fsops::alias_dir(r);
            let t = scan(
                r,
                r.to_string_lossy().into_owned(),
                md.as_ref(),
                dev,
                skip.as_deref(),
                cx,
            );
            if cx.cancel.load(Ordering::Relaxed) {
                return None;
            }
            let root = ix.add_tree(t, NONE, false);
            ix.roots.push(root);
        }
        Some(ix)
    }

    fn add_tree(&mut self, t: TDir, parent: u32, parent_hidden: bool) -> u32 {
        let hidden = parent_hidden || (parent != NONE && t.hidden);
        let me = self.push(&t.name, parent, true, hidden, 0, t.mtime);
        for f in t.files {
            self.push(&f.name, me, false, hidden || f.hidden, f.size, f.mtime);
        }
        for d in t.dirs {
            self.add_tree(d, me, hidden);
        }
        me
    }

    fn push(&mut self, name: &str, parent: u32, dir: bool, hidden: bool, size: u64, mtime: u32) -> u32 {
        let idx = self.e.len() as u32;
        let name_at = self.names.len() as u32;
        let nlen = name.len().min(u16::MAX as usize);
        self.names.push_str(&name[..floor_char(name, nlen)]);
        let lower = crate::search::fold(name);
        let mut flags = if dir { F_DIR } else { 0 } | if hidden { F_HIDDEN } else { 0 };
        let (lower_at, llen) = if lower == name {
            flags |= F_LOWER_SAME;
            (name_at, nlen)
        } else {
            let at = self.lower.len() as u32;
            let l = lower.len().min(u16::MAX as usize);
            self.lower.push_str(&lower[..floor_char(&lower, l)]);
            (at, l)
        };
        let next = if parent != NONE {
            self.e[parent as usize].first_child
        } else {
            NONE
        };
        self.e.push(E {
            name: name_at,
            lower: lower_at,
            nlen: nlen as u16,
            llen: llen as u16,
            flags,
            parent,
            first_child: NONE,
            next,
            size,
            mtime,
        });
        if parent != NONE {
            self.e[parent as usize].first_child = idx;
        }
        idx
    }

    fn name(&self, i: u32) -> &str {
        let e = &self.e[i as usize];
        &self.names[e.name as usize..e.name as usize + e.nlen as usize]
    }

    fn lname(&self, i: u32) -> &str {
        let e = &self.e[i as usize];
        let buf = if e.flags & F_LOWER_SAME != 0 {
            &self.names
        } else {
            &self.lower
        };
        &buf[e.lower as usize..e.lower as usize + e.llen as usize]
    }

    pub fn path(&self, i: u32) -> String {
        let mut chain = Vec::new();
        let mut c = i;
        while c != NONE {
            chain.push(c);
            c = self.e[c as usize].parent;
        }
        let mut s = String::new();
        for &c in chain.iter().rev() {
            if !s.is_empty() && !s.ends_with(['/', '\\']) {
                s.push(MAIN_SEPARATOR);
            }
            s.push_str(self.name(c));
        }
        s
    }

    fn children(&self, i: u32) -> impl Iterator<Item = u32> + '_ {
        let mut c = self.e[i as usize].first_child;
        std::iter::from_fn(move || {
            while c != NONE {
                let cur = c;
                c = self.e[cur as usize].next;
                if self.e[cur as usize].flags & F_DEAD == 0 {
                    return Some(cur);
                }
            }
            None
        })
    }

    pub fn live(&self) -> usize {
        self.e.len() - self.dead
    }

    pub fn dead_ratio(&self) -> f64 {
        if self.e.is_empty() {
            0.0
        } else {
            self.dead as f64 / self.e.len() as f64
        }
    }

    /// Index of the folder at `path`, if indexed.
    pub fn find_dir(&self, path: &Path) -> Option<u32> {
        let root = self
            .roots
            .iter()
            .copied()
            .filter(|&r| Path::new(self.name(r)) == path || path.starts_with(self.name(r)))
            .max_by_key(|&r| self.name(r).len())?;
        let rest = path.strip_prefix(self.name(root)).ok()?;
        let mut cur = root;
        for comp in rest.components() {
            let want = comp.as_os_str().to_string_lossy();
            cur = self
                .children(cur)
                .find(|&c| self.e[c as usize].flags & F_DIR != 0 && self.name(c) == want)?;
        }
        Some(cur)
    }

    fn mark_dead(&mut self, i: u32) {
        let mut stack = vec![i];
        while let Some(c) = stack.pop() {
            let e = &mut self.e[c as usize];
            if e.flags & F_DEAD != 0 {
                continue;
            }
            e.flags |= F_DEAD;
            self.dead += 1;
            let mut k = self.e[c as usize].first_child;
            while k != NONE {
                stack.push(k);
                k = self.e[k as usize].next;
            }
        }
    }

    /// Re-list one indexed folder and bring its children in line (added / removed / changed).
    /// New sub-folders are scanned completely. Returns false when the folder is not indexed.
    pub fn resync(&mut self, dir: &Path, skip: Option<&Path>) -> bool {
        let Some(di) = self.find_dir(dir) else {
            return false;
        };
        let hidden = self.e[di as usize].flags & F_HIDDEN != 0;
        let Ok(rd) = fs::read_dir(dir) else {
            // Gone or unreadable: drop its contents.
            let kids: Vec<u32> = self.children(di).collect();
            kids.into_iter().for_each(|k| self.mark_dead(k));
            return true;
        };
        let mut existing: std::collections::HashMap<String, u32> =
            self.children(di).map(|c| (self.name(c).to_string(), c)).collect();
        for de in rd.flatten() {
            let name = de.file_name().to_string_lossy().into_owned();
            let (Ok(ft), Ok(md)) = (de.file_type(), de.metadata()) else {
                continue;
            };
            let is_dir = ft.is_dir();
            if is_dir && skip == Some(de.path().as_path()) {
                continue;
            }
            if let Some(old) = existing.remove(&name) {
                let e = &mut self.e[old as usize];
                if (e.flags & F_DIR != 0) == is_dir {
                    if !is_dir {
                        e.size = md.len();
                    }
                    e.mtime = secs(&md);
                    continue;
                }
                self.mark_dead(old);
            }
            if is_dir {
                let cancel = AtomicBool::new(false);
                let count = AtomicU64::new(0);
                let cx = BuildCtx {
                    cancel: &cancel,
                    count: &count,
                };
                let t = scan(&de.path(), name, Some(&md), None, skip, &cx);
                self.add_tree(t, di, hidden);
            } else {
                self.push(
                    &name,
                    di,
                    false,
                    hidden || is_hidden(&name, &md),
                    md.len(),
                    secs(&md),
                );
            }
        }
        for (_, gone) in existing {
            self.mark_dead(gone);
        }
        true
    }

    // ------------------------------------------------------------------ search

    pub fn search(
        &self,
        q: &Query,
        scope: Option<u32>,
        show_hidden: bool,
        limit: usize,
    ) -> (usize, Vec<u32>) {
        let first = q.names.first().and_then(|t| t.literal());
        let mut hits: Vec<(u8, u32)> = (0..self.e.len() as u32)
            .into_par_iter()
            .filter_map(|i| {
                let e = &self.e[i as usize];
                if e.flags & F_DEAD != 0 || e.parent == NONE {
                    return None;
                }
                if !show_hidden && e.flags & F_HIDDEN != 0 {
                    return None;
                }
                if let Some(dir) = q.dirs
                    && (e.flags & F_DIR != 0) != dir
                {
                    return None;
                }
                if q.size_min.is_some_and(|m| e.size < m || e.flags & F_DIR != 0)
                    || q.size_max.is_some_and(|m| e.size > m || e.flags & F_DIR != 0)
                {
                    return None;
                }
                let ln = self.lname(i);
                if !q.exts.is_empty() {
                    let ext = ln.rsplit_once('.').map(|(_, x)| x).unwrap_or("");
                    if e.flags & F_DIR != 0 || !q.exts.iter().any(|x| x == ext) {
                        return None;
                    }
                }
                if !q.names.iter().all(|t| t.matches(ln)) || q.not.iter().any(|t| t.matches(ln)) {
                    return None;
                }
                if !q.paths.is_empty() {
                    let p = crate::search::fold(&self.path(i)).replace('\\', "/");
                    if !q.paths.iter().all(|t| t.matches(&p)) {
                        return None;
                    }
                }
                if let Some(s) = scope {
                    let mut c = e.parent;
                    while c != NONE && c != s {
                        c = self.e[c as usize].parent;
                    }
                    if c != s {
                        return None;
                    }
                }
                // Rank: exact name, then prefix, then anywhere; folders slightly first.
                let score = match first {
                    Some(f) if ln == f => 0,
                    Some(f) if ln.starts_with(f) => 1,
                    _ => 2,
                };
                Some((score * 2 + u8::from(e.flags & F_DIR == 0), i))
            })
            .collect();
        let total = hits.len();
        if hits.len() > limit {
            hits.select_nth_unstable_by_key(limit, |h| h.0);
            hits.truncate(limit);
        }
        hits.par_sort_unstable_by(|a, b| a.0.cmp(&b.0).then_with(|| self.lname(a.1).cmp(self.lname(b.1))));
        (total, hits.into_iter().map(|h| h.1).collect())
    }

    pub fn entry(&self, i: u32) -> Entry {
        let e = &self.e[i as usize];
        let name = self.name(i).to_string();
        let is_dir = e.flags & F_DIR != 0;
        Entry {
            ext: crate::fsops::ext_of(&name, is_dir),
            path: self.path(i),
            name,
            is_dir,
            is_symlink: false,
            is_hidden: e.flags & F_HIDDEN != 0,
            size: e.size,
            modified: (e.mtime > 0).then_some(e.mtime as i64 * 1000),
            readonly: false,
        }
    }

    // ------------------------------------------------------------------ cache file

    const MAGIC: &'static [u8; 8] = b"FTIDX003"; // 003: NFC-folded names

    pub fn save(&self, file: &Path) -> std::io::Result<()> {
        // Compact first so the cache has no dead entries.
        let tmp = file.with_extension("tmp");
        let mut w = std::io::BufWriter::with_capacity(1 << 20, fs::File::create(&tmp)?);
        w.write_all(Self::MAGIC)?;
        for v in [
            self.e.len(),
            self.names.len(),
            self.lower.len(),
            self.roots.len(),
            self.dead,
        ] {
            w.write_all(&(v as u64).to_le_bytes())?;
        }
        w.write_all(self.names.as_bytes())?;
        w.write_all(self.lower.as_bytes())?;
        for r in &self.roots {
            w.write_all(&r.to_le_bytes())?;
        }
        let mut buf = Vec::with_capacity(40 * 4096);
        for chunk in self.e.chunks(4096) {
            buf.clear();
            for e in chunk {
                buf.extend_from_slice(&e.name.to_le_bytes());
                buf.extend_from_slice(&e.lower.to_le_bytes());
                buf.extend_from_slice(&e.nlen.to_le_bytes());
                buf.extend_from_slice(&e.llen.to_le_bytes());
                buf.push(e.flags);
                buf.extend_from_slice(&e.parent.to_le_bytes());
                buf.extend_from_slice(&e.first_child.to_le_bytes());
                buf.extend_from_slice(&e.next.to_le_bytes());
                buf.extend_from_slice(&e.size.to_le_bytes());
                buf.extend_from_slice(&e.mtime.to_le_bytes());
            }
            w.write_all(&buf)?;
        }
        w.flush()?;
        drop(w);
        fs::rename(tmp, file)
    }

    pub fn load(file: &Path) -> Option<Index> {
        struct Rd {
            data: Vec<u8>,
            at: usize,
        }
        impl Rd {
            fn take(&mut self, n: usize) -> Option<&[u8]> {
                let s = self.data.get(self.at..self.at.checked_add(n)?)?;
                self.at += n;
                Some(s)
            }
            fn num(&mut self) -> Option<usize> {
                Some(u64::from_le_bytes(self.take(8)?.try_into().ok()?) as usize)
            }
        }
        let mut data = Vec::new();
        fs::File::open(file).ok()?.read_to_end(&mut data).ok()?;
        let mut rd = Rd { data, at: 0 };
        if rd.take(8)? != Self::MAGIC {
            return None;
        }
        let (n, nl, ll, rl, dead) = (rd.num()?, rd.num()?, rd.num()?, rd.num()?, rd.num()?);
        let names = String::from_utf8(rd.take(nl)?.to_vec()).ok()?;
        let lower = String::from_utf8(rd.take(ll)?.to_vec()).ok()?;
        let roots: Vec<u32> = rd
            .take(rl.checked_mul(4)?)?
            .chunks(4)
            .map(|c| u32::from_le_bytes(c.try_into().unwrap()))
            .collect();
        const REC: usize = 4 + 4 + 2 + 2 + 1 + 4 + 4 + 4 + 8 + 4;
        let raw = rd.take(n.checked_mul(REC)?)?;
        let u32a = |b: &[u8], o: usize| u32::from_le_bytes(b[o..o + 4].try_into().unwrap());
        let u16a = |b: &[u8], o: usize| u16::from_le_bytes(b[o..o + 2].try_into().unwrap());
        let e: Vec<E> = raw
            .chunks(REC)
            .map(|b| E {
                name: u32a(b, 0),
                lower: u32a(b, 4),
                nlen: u16a(b, 8),
                llen: u16a(b, 10),
                flags: b[12],
                parent: u32a(b, 13),
                first_child: u32a(b, 17),
                next: u32a(b, 21),
                size: u64::from_le_bytes(b[25..33].try_into().unwrap()),
                mtime: u32a(b, 33),
            })
            .collect();
        // Sanity: every string slice must be in range (a truncated/corrupt cache is just rebuilt).
        let ok = e.iter().all(|x| {
            let buf = if x.flags & F_LOWER_SAME != 0 {
                &names
            } else {
                &lower
            };
            (x.name as usize + x.nlen as usize) <= names.len()
                && names.is_char_boundary(x.name as usize)
                && names.is_char_boundary(x.name as usize + x.nlen as usize)
                && (x.lower as usize + x.llen as usize) <= buf.len()
                && buf.is_char_boundary(x.lower as usize)
                && buf.is_char_boundary(x.lower as usize + x.llen as usize)
                && (x.parent == NONE || (x.parent as usize) < n)
                && (x.first_child == NONE || (x.first_child as usize) < n)
                && (x.next == NONE || (x.next as usize) < n)
        }) && roots.iter().all(|&r| (r as usize) < n);
        ok.then_some(Index {
            e,
            names,
            lower,
            roots,
            dead,
        })
    }
}

/// Largest index <= n that is a char boundary (names longer than 64 KB are cut).
fn floor_char(s: &str, n: usize) -> usize {
    let mut n = n.min(s.len());
    while !s.is_char_boundary(n) {
        n -= 1;
    }
    n
}

// ------------------------------------------------------------------ query syntax

/// `보고서 *.pdf ext:pdf;docx file: folder: !temp size:>10mb src/main` — terms are ANDed.
#[derive(Default)]
pub struct Query {
    names: Vec<Term>,
    not: Vec<Term>,
    /// Terms containing / or \ match the whole path.
    paths: Vec<Term>,
    exts: Vec<String>,
    /// Some(true) folders only, Some(false) files only.
    dirs: Option<bool>,
    size_min: Option<u64>,
    size_max: Option<u64>,
}

/// One search term, pre-classified so the hot loop never allocates.
enum Term {
    /// Plain text: substring.
    Sub(String),
    /// `*.pdf`
    Suffix(String),
    /// `report*`
    Prefix(String),
    /// `*draft*`
    Contains(String),
    /// Anything else with `*` / `?` (whole-name wildcard match).
    Glob(Matcher),
}

impl Term {
    fn new(s: &str) -> Self {
        let l = crate::search::fold(s);
        let inner = l.trim_matches('*');
        if !l.contains(['*', '?']) {
            Term::Sub(l)
        } else if !inner.contains(['*', '?']) && !inner.is_empty() {
            match (l.starts_with('*'), l.ends_with('*')) {
                (true, true) => Term::Contains(inner.to_string()),
                (true, false) => Term::Suffix(inner.to_string()),
                (false, true) => Term::Prefix(inner.to_string()),
                (false, false) => Term::Sub(inner.to_string()),
            }
        } else {
            Term::Glob(Matcher::new(s))
        }
    }

    fn matches(&self, lower: &str) -> bool {
        match self {
            Term::Sub(x) | Term::Contains(x) => {
                memchr::memmem::find(lower.as_bytes(), x.as_bytes()).is_some()
            }
            Term::Suffix(x) => lower.ends_with(x.as_str()),
            Term::Prefix(x) => lower.starts_with(x.as_str()),
            Term::Glob(m) => m.matches(lower),
        }
    }

    /// Text for ranking (exact / prefix hits first).
    fn literal(&self) -> Option<&str> {
        match self {
            Term::Sub(x) | Term::Prefix(x) => Some(x),
            _ => None,
        }
    }
}

fn parse_size(s: &str) -> Option<u64> {
    let s = s.trim().to_lowercase();
    let (num, mul) = [
        ("tb", 1u64 << 40),
        ("gb", 1 << 30),
        ("mb", 1 << 20),
        ("kb", 1 << 10),
        ("b", 1),
    ]
    .iter()
    .find_map(|(u, m)| s.strip_suffix(u).map(|n| (n.to_string(), *m)))
    .unwrap_or((s.clone(), 1));
    num.trim().parse::<f64>().ok().map(|v| (v * mul as f64) as u64)
}

impl Query {
    pub fn parse(q: &str) -> Query {
        let mut out = Query::default();
        for tok in tokenize(q) {
            let lower = tok.to_lowercase();
            if let Some(x) = lower.strip_prefix("ext:") {
                out.exts.extend(
                    x.split([';', ','])
                        .filter(|s| !s.is_empty())
                        .map(|s| s.trim_start_matches('.').to_string()),
                );
            } else if lower == "file:" || lower == "files:" {
                out.dirs = Some(false);
            } else if lower == "folder:" || lower == "dir:" || lower == "folders:" {
                out.dirs = Some(true);
            } else if let Some(x) = lower.strip_prefix("size:") {
                if let Some(v) = x.strip_prefix('>').and_then(parse_size) {
                    out.size_min = Some(v);
                } else if let Some(v) = x.strip_prefix('<').and_then(parse_size) {
                    out.size_max = Some(v);
                }
            } else if let Some(x) = tok.strip_prefix('!').filter(|x| !x.is_empty()) {
                out.not.push(Term::new(x));
            } else if tok.contains(['/', '\\']) {
                out.paths.push(Term::new(&tok.replace('\\', "/")));
            } else {
                out.names.push(Term::new(&tok));
            }
        }
        out
    }

    pub fn is_empty(&self) -> bool {
        self.names.is_empty()
            && self.paths.is_empty()
            && self.exts.is_empty()
            && self.size_min.is_none()
            && self.size_max.is_none()
    }
}

/// Split on whitespace, keeping "quoted phrases" together.
fn tokenize(q: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut cur = String::new();
    let mut quoted = false;
    for c in q.chars() {
        match c {
            '"' => quoted = !quoted,
            c if c.is_whitespace() && !quoted => {
                if !cur.is_empty() {
                    out.push(std::mem::take(&mut cur));
                }
            }
            c => cur.push(c),
        }
    }
    if !cur.is_empty() {
        out.push(cur);
    }
    out
}

// ------------------------------------------------------------------ status for the UI

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct Status {
    /// none | loading | building | ready
    pub state: String,
    pub count: u64,
    /// Entries seen so far while building.
    pub scanned: u64,
    pub from_cache: bool,
    pub build_ms: u64,
    pub watching: bool,
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tree() -> (tempfile::TempDir, Index) {
        let t = tempfile::tempdir().unwrap();
        let r = t.path();
        fs::create_dir_all(r.join("docs/2024")).unwrap();
        fs::create_dir_all(r.join("src")).unwrap();
        fs::create_dir_all(r.join(".git")).unwrap();
        fs::write(r.join("docs/2024/보고서 최종.pdf"), vec![0u8; 3000]).unwrap();
        fs::write(r.join("docs/Report.PDF"), b"x").unwrap();
        fs::write(r.join("src/main.rs"), b"fn main(){}").unwrap();
        fs::write(r.join(".git/config"), b"").unwrap();
        let cancel = AtomicBool::new(false);
        let count = AtomicU64::new(0);
        let ix = Index::build(
            &[r.to_path_buf()],
            &BuildCtx {
                cancel: &cancel,
                count: &count,
            },
        )
        .unwrap();
        (t, ix)
    }

    fn names(ix: &Index, q: &str, hidden: bool) -> Vec<String> {
        let (_, hits) = ix.search(&Query::parse(q), None, hidden, 100);
        hits.into_iter().map(|i| ix.name(i).to_string()).collect()
    }

    #[test]
    fn search_syntax() {
        let (_t, ix) = tree();
        assert_eq!(names(&ix, "보고서", false), ["보고서 최종.pdf"]);
        assert_eq!(names(&ix, "report", false), ["Report.PDF"]);
        let mut pdfs = names(&ix, "ext:pdf", false);
        pdfs.sort();
        assert_eq!(pdfs, ["Report.PDF", "보고서 최종.pdf"]);
        assert_eq!(names(&ix, "*.rs", false), ["main.rs"]);
        assert_eq!(names(&ix, "folder: 2024", false), ["2024"]);
        assert_eq!(names(&ix, "pdf !report", false), ["보고서 최종.pdf"]);
        assert_eq!(names(&ix, "size:>1kb", false), ["보고서 최종.pdf"]);
        assert_eq!(names(&ix, "docs/2024 pdf", false), ["보고서 최종.pdf"]);
        assert!(names(&ix, "config", false).is_empty());
        assert_eq!(names(&ix, "config", true), ["config"]);
        // exact name ranks first
        assert_eq!(names(&ix, "src", false)[0], "src");
    }

    /// macOS stores many Korean names in NFD (jamo); typed queries are NFC.
    #[test]
    fn hangul_nfd_names_match_nfc_queries() {
        use unicode_normalization::UnicodeNormalization;
        let t = tempfile::tempdir().unwrap();
        let nfd: String = "실시간자막_2024.txt".nfd().collect();
        fs::write(t.path().join(&nfd), b"").unwrap();
        let (cancel, count) = (AtomicBool::new(false), AtomicU64::new(0));
        let ix = Index::build(
            &[t.path().to_path_buf()],
            &BuildCtx {
                cancel: &cancel,
                count: &count,
            },
        )
        .unwrap();
        for q in ["실시간", "자막", "실*.txt", "실시간자막_2024.txt"] {
            assert_eq!(ix.search(&Query::parse(q), None, false, 10).0, 1, "{q}");
        }
        // NFD query typed/pasted from elsewhere still matches
        let q: String = "자막".nfd().collect();
        assert_eq!(ix.search(&Query::parse(&q), None, false, 10).0, 1);
    }

    #[test]
    fn paths_scope_and_entries() {
        let (t, ix) = tree();
        let (_, hits) = ix.search(&Query::parse("main"), None, false, 10);
        let e = ix.entry(hits[0]);
        assert_eq!(Path::new(&e.path), t.path().join("src/main.rs"));
        assert_eq!(e.ext, "rs");
        let docs = ix.find_dir(&t.path().join("docs")).unwrap();
        let (n, _) = ix.search(&Query::parse("pdf"), Some(docs), false, 10);
        assert_eq!(n, 2);
        let src = ix.find_dir(&t.path().join("src")).unwrap();
        assert_eq!(ix.search(&Query::parse("pdf"), Some(src), false, 10).0, 0);
    }

    #[test]
    fn resync_tracks_changes() {
        let (t, mut ix) = tree();
        let r = t.path();
        fs::write(r.join("src/new_file.txt"), b"").unwrap();
        fs::remove_file(r.join("src/main.rs")).unwrap();
        fs::create_dir_all(r.join("src/sub/deep")).unwrap();
        fs::write(r.join("src/sub/deep/x.md"), b"").unwrap();
        assert!(ix.resync(&r.join("src"), None));
        assert_eq!(names(&ix, "new_file", false), ["new_file.txt"]);
        assert!(names(&ix, "main.rs", false).is_empty());
        assert_eq!(names(&ix, "x.md", false), ["x.md"]);
        fs::remove_dir_all(r.join("docs")).unwrap();
        ix.resync(r, None);
        assert!(names(&ix, "pdf", false).is_empty());
        assert!(ix.dead > 0);
    }

    #[test]
    fn cache_roundtrip() {
        let (t, ix) = tree();
        let f = t.path().join("index.bin");
        ix.save(&f).unwrap();
        let back = Index::load(&f).unwrap();
        assert_eq!(back.live(), ix.live());
        assert_eq!(names(&back, "보고서", false), ["보고서 최종.pdf"]);
        fs::write(&f, b"garbage").unwrap();
        assert!(Index::load(&f).is_none());
    }
}

/// `INDEX_BENCH=1 cargo test --release --lib index_bench -- --ignored --nocapture`
#[cfg(test)]
#[test]
#[ignore]
fn index_bench() {
    if std::env::var_os("INDEX_BENCH").is_none() {
        return;
    }
    let (cancel, count) = (AtomicBool::new(false), AtomicU64::new(0));
    let t = std::time::Instant::now();
    let ix = Index::build(
        &default_roots(),
        &BuildCtx {
            cancel: &cancel,
            count: &count,
        },
    )
    .unwrap();
    let mem = ix.e.len() * std::mem::size_of::<E>() + ix.names.len() + ix.lower.len();
    println!(
        "build: {:?}  entries {}  ~{} MB in memory",
        t.elapsed(),
        ix.live(),
        mem >> 20
    );
    for q in [
        "main.rs",
        "보고서",
        "*.pdf",
        "ext:png;jpg size:>5mb",
        "cargo.toml",
        "a",
        "rust_launcher/src .ts",
        "folder: node_modules",
    ] {
        let t = std::time::Instant::now();
        let (n, hits) = ix.search(&Query::parse(q), None, false, 2000);
        let _paths: Vec<String> = hits.iter().map(|&i| ix.path(i)).collect();
        println!("search {:<28} {:>8} hits  {:?}", q, n, t.elapsed());
    }
    let f = std::env::temp_dir().join("filetree-index-bench.bin");
    let t = std::time::Instant::now();
    ix.save(&f).unwrap();
    let size = fs::metadata(&f).unwrap().len();
    println!("save: {:?}  {} MB", t.elapsed(), size >> 20);
    let t = std::time::Instant::now();
    let back = Index::load(&f).unwrap();
    println!("load: {:?}  entries {}", t.elapsed(), back.live());
    let _ = fs::remove_file(f);
}
