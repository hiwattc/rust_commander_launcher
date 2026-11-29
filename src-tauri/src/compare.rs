//! WinMerge-style comparison.
//! - Folders: both trees are walked together (sub-folders included, in parallel), items are paired
//!   by name and every pair gets a status; folders take the status of what is inside them. The
//!   result stays in memory as an arena so the UI can expand any folder instantly.
//! - Files: text files get a side-by-side line diff with the changed characters marked inside
//!   changed lines; binary files are compared byte by byte.
//!
//! Symlinks are never followed (a link is compared by its target).
use crate::error::{AppError, AppResult, IoCtx};
use rayon::prelude::*;
use serde::{Deserialize, Serialize};
use similar::{Algorithm, DiffOp, capture_diff_deadline};
use std::collections::HashMap;
use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::time::{Duration, Instant, UNIX_EPOCH};
use unicode_normalization::UnicodeNormalization;

// ------------------------------------------------------------------ folder comparison

#[derive(Debug, Clone, Copy, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum Status {
    Same,
    Diff,
    LeftOnly,
    RightOnly,
    Error,
}

#[derive(Debug, Clone, Copy, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "camelCase")]
pub enum Method {
    /// Same size → compare the bytes.
    #[default]
    Content,
    /// Size and modified time only (fast, for large trees).
    Quick,
}

#[derive(Debug, Clone, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct Options {
    pub method: Method,
    pub show_hidden: bool,
    /// Names to skip; `*` and `?` wildcards, case-insensitive (".git", "*.tmp").
    pub exclude: Vec<String>,
}

#[derive(Debug, Clone, Copy, Serialize, Default, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Side {
    pub size: u64,
    /// ms since epoch
    pub modified: Option<i64>,
    pub is_dir: bool,
}

/// Files (not folders) below a node, by status.
#[derive(Debug, Clone, Copy, Serialize, Default, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Counts {
    pub same: u64,
    pub diff: u64,
    pub left_only: u64,
    pub right_only: u64,
    pub error: u64,
}

impl Counts {
    fn of(s: Status) -> Self {
        let mut c = Self::default();
        match s {
            Status::Same => c.same = 1,
            Status::Diff => c.diff = 1,
            Status::LeftOnly => c.left_only = 1,
            Status::RightOnly => c.right_only = 1,
            Status::Error => c.error = 1,
        }
        c
    }
    fn add(&mut self, o: &Counts) {
        self.same += o.same;
        self.diff += o.diff;
        self.left_only += o.left_only;
        self.right_only += o.right_only;
        self.error += o.error;
    }
}

struct Tree {
    name: String,
    left: Option<Side>,
    right: Option<Side>,
    status: Status,
    note: Option<&'static str>,
    counts: Counts,
    children: Vec<Tree>,
}

struct Node {
    name: String,
    /// Path below the compared roots, components joined with '/'.
    rel: String,
    left: Option<Side>,
    right: Option<Side>,
    status: Status,
    note: Option<&'static str>,
    counts: Counts,
    children: Vec<u32>,
}

pub struct Compare {
    left: PathBuf,
    right: PathBuf,
    nodes: Vec<Node>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NodeView {
    pub idx: u32,
    pub name: String,
    pub rel: String,
    pub left: Option<Side>,
    pub right: Option<Side>,
    pub status: Status,
    pub note: Option<String>,
    pub counts: Counts,
    pub has_children: bool,
    pub left_path: Option<String>,
    pub right_path: Option<String>,
}

#[derive(Default)]
pub struct Ctx {
    pub files: AtomicU64,
    pub bytes: AtomicU64,
    pub current: Mutex<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Progress {
    pub files: u64,
    pub bytes: u64,
    pub current: String,
}

impl Ctx {
    pub fn progress(&self) -> Progress {
        Progress {
            files: self.files.load(Ordering::Relaxed),
            bytes: self.bytes.load(Ordering::Relaxed),
            current: self.current.lock().map(|c| c.clone()).unwrap_or_default(),
        }
    }
}

struct Item {
    name: String,
    path: PathBuf,
    side: Side,
    link: bool,
}

fn side_of(md: &fs::Metadata) -> Side {
    Side {
        size: if md.is_dir() { 0 } else { md.len() },
        modified: md
            .modified()
            .ok()
            .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
            .map(|d| d.as_millis() as i64),
        is_dir: md.is_dir(),
    }
}

/// `*` / `?` wildcard match, case-insensitive.
pub fn wild(pat: &str, name: &str) -> bool {
    let p: Vec<char> = pat.to_lowercase().chars().collect();
    let n: Vec<char> = name.to_lowercase().chars().collect();
    let (mut i, mut j, mut star, mut mark) = (0, 0, None, 0);
    while j < n.len() {
        if i < p.len() && (p[i] == '?' || p[i] == n[j]) {
            i += 1;
            j += 1;
        } else if i < p.len() && p[i] == '*' {
            star = Some(i);
            i += 1;
            mark = j;
        } else if let Some(s) = star {
            i = s + 1;
            mark += 1;
            j = mark;
        } else {
            return false;
        }
    }
    p[i..].iter().all(|&c| c == '*')
}

fn list(dir: &Path, opt: &Options) -> Result<Vec<Item>, ()> {
    let rd = fs::read_dir(dir).map_err(|_| ())?;
    let mut out = Vec::new();
    for e in rd.flatten() {
        let name = e.file_name().to_string_lossy().into_owned();
        let Ok(md) = fs::symlink_metadata(e.path()) else {
            continue;
        };
        if !opt.show_hidden && crate::fsops::is_hidden(&name, &md) {
            continue;
        }
        if opt.exclude.iter().any(|p| wild(p, &name)) {
            continue;
        }
        let link = md.file_type().is_symlink();
        out.push(Item {
            name,
            path: e.path(),
            side: side_of(&md),
            link,
        });
    }
    Ok(out)
}

/// Fallback pairing key: same name up to case and Unicode normal form (macOS NFD vs Windows NFC).
fn loose(name: &str) -> String {
    name.nfc().collect::<String>().to_lowercase()
}

/// Pair the two listings by name: exact first, then loosely. Folders first, then by name.
fn pair(a: Vec<Item>, b: Vec<Item>) -> Vec<(Option<Item>, Option<Item>)> {
    let mut right: Vec<Option<Item>> = b.into_iter().map(Some).collect();
    let exact: HashMap<String, usize> = right
        .iter()
        .enumerate()
        .map(|(i, x)| (x.as_ref().unwrap().name.clone(), i))
        .collect();
    let mut out: Vec<(Option<Item>, Option<Item>)> = Vec::new();
    let mut unmatched = Vec::new();
    for l in a {
        match exact.get(&l.name) {
            Some(&i) => out.push((Some(l), right[i].take())),
            None => unmatched.push(l),
        }
    }
    let mut loose_map: HashMap<String, usize> = HashMap::new();
    for (i, x) in right.iter().enumerate() {
        if let Some(x) = x {
            loose_map.entry(loose(&x.name)).or_insert(i);
        }
    }
    for l in unmatched {
        let r = loose_map.get(&loose(&l.name)).and_then(|&i| right[i].take());
        out.push((Some(l), r));
    }
    out.extend(right.into_iter().flatten().map(|r| (None, Some(r))));
    out.sort_by_cached_key(|(l, r)| {
        let x = l.as_ref().or(r.as_ref()).unwrap();
        let dir = l.as_ref().is_some_and(|i| i.side.is_dir) || r.as_ref().is_some_and(|i| i.side.is_dir);
        (!dir, x.name.to_lowercase())
    });
    out
}

const CHUNK: usize = 256 * 1024;

fn same_bytes(a: &Path, b: &Path, ctx: &Ctx, cancel: &AtomicBool) -> std::io::Result<bool> {
    let mut fa = fs::File::open(a)?;
    let mut fb = fs::File::open(b)?;
    let mut ba = vec![0u8; CHUNK];
    let mut bb = vec![0u8; CHUNK];
    loop {
        if cancel.load(Ordering::Relaxed) {
            return Ok(false);
        }
        let na = read_full(&mut fa, &mut ba)?;
        let nb = read_full(&mut fb, &mut bb)?;
        ctx.bytes.fetch_add(na as u64, Ordering::Relaxed);
        if na != nb || ba[..na] != bb[..nb] {
            return Ok(false);
        }
        if na == 0 {
            return Ok(true);
        }
    }
}

fn read_full(f: &mut fs::File, buf: &mut [u8]) -> std::io::Result<usize> {
    let mut n = 0;
    while n < buf.len() {
        match f.read(&mut buf[n..])? {
            0 => break,
            k => n += k,
        }
    }
    Ok(n)
}

fn file_status(
    l: &Item,
    r: &Item,
    opt: &Options,
    ctx: &Ctx,
    cancel: &AtomicBool,
) -> (Status, Option<&'static str>) {
    ctx.files.fetch_add(1, Ordering::Relaxed);
    if l.link || r.link {
        let (a, b) = (fs::read_link(&l.path).ok(), fs::read_link(&r.path).ok());
        return if l.link && r.link && a == b {
            (Status::Same, None)
        } else {
            (Status::Diff, Some("링크 대상 다름"))
        };
    }
    if l.side.size != r.side.size {
        return (Status::Diff, Some("크기 다름"));
    }
    match opt.method {
        Method::Quick => match (l.side.modified, r.side.modified) {
            // FAT / zip / network shares keep times at 2 s resolution.
            (Some(a), Some(b)) if (a - b).abs() <= 2000 => (Status::Same, None),
            _ => (Status::Diff, Some("날짜 다름")),
        },
        Method::Content => {
            if l.side.size == 0 {
                return (Status::Same, None);
            }
            if let Ok(mut c) = ctx.current.try_lock() {
                *c = l.path.to_string_lossy().into_owned();
            }
            match same_bytes(&l.path, &r.path, ctx, cancel) {
                Ok(true) => (Status::Same, None),
                Ok(false) => (Status::Diff, Some("내용 다름")),
                Err(_) => (Status::Error, Some("읽을 수 없음")),
            }
        }
    }
}

/// Everything below a folder that exists on one side only.
fn one_side(it: &Item, left: bool, opt: &Options, cancel: &AtomicBool) -> Tree {
    let status = if left { Status::LeftOnly } else { Status::RightOnly };
    let mut t = Tree {
        name: it.name.clone(),
        left: left.then_some(it.side),
        right: (!left).then_some(it.side),
        status,
        note: None,
        counts: Counts::default(),
        children: Vec::new(),
    };
    if !it.side.is_dir || it.link {
        t.counts = Counts::of(status);
        return t;
    }
    if cancel.load(Ordering::Relaxed) {
        return t;
    }
    match list(&it.path, opt) {
        Ok(items) => {
            let mut items = items;
            items.sort_by_cached_key(|i| (!i.side.is_dir, i.name.to_lowercase()));
            t.children = items.par_iter().map(|c| one_side(c, left, opt, cancel)).collect();
        }
        Err(_) => t.note = Some("읽을 수 없음"),
    }
    for c in &t.children {
        t.counts.add(&c.counts);
    }
    t
}

fn walk(l: Option<Item>, r: Option<Item>, opt: &Options, ctx: &Ctx, cancel: &AtomicBool) -> Tree {
    let (l, r) = match (l, r) {
        (Some(l), None) => return one_side(&l, true, opt, cancel),
        (None, Some(r)) => return one_side(&r, false, opt, cancel),
        (Some(l), Some(r)) => (l, r),
        (None, None) => unreachable!(),
    };
    let ldir = l.side.is_dir && !l.link;
    let rdir = r.side.is_dir && !r.link;
    let mut t = Tree {
        name: l.name.clone(),
        left: Some(l.side),
        right: Some(r.side),
        status: Status::Same,
        note: None,
        counts: Counts::default(),
        children: Vec::new(),
    };
    if ldir != rdir {
        t.status = Status::Diff;
        t.note = Some("파일 ↔ 폴더");
        t.counts = Counts::of(Status::Diff);
        return t;
    }
    if !ldir {
        let (s, note) = file_status(&l, &r, opt, ctx, cancel);
        t.status = s;
        t.note = note;
        t.counts = Counts::of(s);
        return t;
    }
    if cancel.load(Ordering::Relaxed) {
        return t;
    }
    if let Ok(mut c) = ctx.current.try_lock() {
        *c = l.path.to_string_lossy().into_owned();
    }
    let (la, ra) = (list(&l.path, opt), list(&r.path, opt));
    let failed = la.is_err() || ra.is_err();
    let pairs = pair(la.unwrap_or_default(), ra.unwrap_or_default());
    t.children = pairs
        .into_par_iter()
        .map(|(a, b)| walk(a, b, opt, ctx, cancel))
        .collect();
    for c in &t.children {
        t.counts.add(&c.counts);
    }
    t.status = if failed {
        t.note = Some("읽을 수 없음");
        Status::Error
    } else if t.children.iter().all(|c| c.status == Status::Same) {
        Status::Same
    } else {
        Status::Diff
    };
    t
}

/// Compare two folders. None when cancelled.
pub fn run(
    left: &Path,
    right: &Path,
    opt: &Options,
    ctx: &Ctx,
    cancel: &AtomicBool,
) -> AppResult<Option<Compare>> {
    let item = |p: &Path| -> AppResult<Item> {
        let md = fs::metadata(p).ctx(p)?;
        if !md.is_dir() {
            return Err(AppError::new(
                "폴더끼리만 비교할 수 있습니다.",
                p.display().to_string(),
            ));
        }
        Ok(Item {
            name: p
                .file_name()
                .map(|n| n.to_string_lossy().into_owned())
                .unwrap_or_else(|| p.display().to_string()),
            path: p.to_path_buf(),
            side: side_of(&md),
            link: false,
        })
    };
    let (l, r) = (item(left)?, item(right)?);
    let tree = walk(Some(l), Some(r), opt, ctx, cancel);
    if cancel.load(Ordering::Relaxed) {
        return Ok(None);
    }
    let mut nodes = Vec::new();
    flatten(tree, String::new(), &mut nodes);
    Ok(Some(Compare {
        left: left.to_path_buf(),
        right: right.to_path_buf(),
        nodes,
    }))
}

fn flatten(t: Tree, rel: String, nodes: &mut Vec<Node>) -> u32 {
    let idx = nodes.len() as u32;
    nodes.push(Node {
        name: t.name,
        rel: rel.clone(),
        left: t.left,
        right: t.right,
        status: t.status,
        note: t.note,
        counts: t.counts,
        children: Vec::new(),
    });
    let kids: Vec<u32> = t
        .children
        .into_iter()
        .map(|c| {
            let r = if rel.is_empty() {
                c.name.clone()
            } else {
                format!("{rel}/{}", c.name)
            };
            flatten(c, r, nodes)
        })
        .collect();
    nodes[idx as usize].children = kids;
    idx
}

impl Compare {
    fn full(base: &Path, rel: &str) -> String {
        let mut p = base.to_path_buf();
        for c in rel.split('/').filter(|c| !c.is_empty()) {
            p.push(c);
        }
        p.to_string_lossy().into_owned()
    }

    fn view(&self, idx: u32) -> NodeView {
        let n = &self.nodes[idx as usize];
        NodeView {
            idx,
            name: n.name.clone(),
            rel: n.rel.clone(),
            left: n.left,
            right: n.right,
            status: n.status,
            note: n.note.map(str::to_string),
            counts: n.counts,
            has_children: !n.children.is_empty(),
            left_path: n.left.map(|_| Self::full(&self.left, &n.rel)),
            right_path: n.right.map(|_| Self::full(&self.right, &n.rel)),
        }
    }

    pub fn root(&self) -> NodeView {
        self.view(0)
    }

    pub fn children(&self, idx: u32) -> Vec<NodeView> {
        self.nodes
            .get(idx as usize)
            .map(|n| n.children.iter().map(|&c| self.view(c)).collect())
            .unwrap_or_default()
    }
}

// ------------------------------------------------------------------ file comparison

/// Files larger than this are compared as bytes only.
const TEXT_MAX: u64 = 20 * 1024 * 1024;

#[derive(Debug, Clone, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct DiffOptions {
    pub ignore_space: bool,
    pub ignore_case: bool,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct TextInfo {
    pub encoding: String,
    pub eol: String,
    pub lines: u32,
    pub size: u64,
}

/// One side-by-side line. `k`: "e" equal, "c" changed, "d" left only, "i" right only.
/// `l` / `r`: 1-based line numbers. `lm` / `rm`: changed character ranges (UTF-16 offsets).
#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct Row {
    pub k: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub l: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub r: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub a: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub b: Option<String>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub lm: Vec<[u32; 2]>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub rm: Vec<[u32; 2]>,
}

#[derive(Debug, Serialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum FileDiff {
    #[serde(rename_all = "camelCase")]
    Text {
        rows: Vec<Row>,
        left: TextInfo,
        right: TextInfo,
        /// Number of change blocks.
        blocks: u32,
        /// Byte-for-byte the same.
        identical: bool,
    },
    #[serde(rename_all = "camelCase")]
    Binary {
        identical: bool,
        /// First differing byte offset.
        first_diff: Option<u64>,
        left_size: u64,
        right_size: u64,
    },
}

fn eol_name(t: &str) -> &'static str {
    let crlf = t.matches("\r\n").count();
    let lf = t.matches('\n').count() - crlf;
    match (crlf, lf) {
        (0, 0) => "",
        (_, 0) => "CRLF",
        (0, _) => "LF",
        _ => "혼합",
    }
}

fn lines_of(t: &str) -> Vec<&str> {
    let t = t.strip_suffix('\n').unwrap_or(t);
    if t.is_empty() {
        return Vec::new();
    }
    t.split('\n').map(|l| l.strip_suffix('\r').unwrap_or(l)).collect()
}

fn key(line: &str, o: &DiffOptions) -> String {
    let s: String = if o.ignore_space {
        line.chars().filter(|c| !c.is_whitespace()).collect()
    } else {
        line.to_string()
    };
    if o.ignore_case { s.to_lowercase() } else { s }
}

/// Changed character ranges of two lines, as UTF-16 offsets (what JavaScript strings index by).
fn inline(a: &str, b: &str) -> (Vec<[u32; 2]>, Vec<[u32; 2]>) {
    let ac: Vec<char> = a.chars().collect();
    let bc: Vec<char> = b.chars().collect();
    if ac.len() + bc.len() > 4000 {
        return (Vec::new(), Vec::new());
    }
    let deadline = Instant::now() + Duration::from_millis(30);
    let ops = capture_diff_deadline(
        Algorithm::Myers,
        &ac,
        0..ac.len(),
        &bc,
        0..bc.len(),
        Some(deadline),
    );
    let u16 = |cs: &[char]| {
        let mut v = Vec::with_capacity(cs.len() + 1);
        let mut n = 0u32;
        v.push(0);
        for c in cs {
            n += c.len_utf16() as u32;
            v.push(n);
        }
        v
    };
    let (ua, ub) = (u16(&ac), u16(&bc));
    let (mut lm, mut rm) = (Vec::new(), Vec::new());
    let push = |v: &mut Vec<[u32; 2]>, s: u32, e: u32| {
        if s == e {
            return;
        }
        match v.last_mut() {
            Some(last) if last[1] == s => last[1] = e,
            _ => v.push([s, e]),
        }
    };
    for op in ops {
        match op {
            DiffOp::Equal { .. } => {}
            DiffOp::Delete {
                old_index, old_len, ..
            } => push(&mut lm, ua[old_index], ua[old_index + old_len]),
            DiffOp::Insert {
                new_index, new_len, ..
            } => push(&mut rm, ub[new_index], ub[new_index + new_len]),
            DiffOp::Replace {
                old_index,
                old_len,
                new_index,
                new_len,
            } => {
                push(&mut lm, ua[old_index], ua[old_index + old_len]);
                push(&mut rm, ub[new_index], ub[new_index + new_len]);
            }
        }
    }
    (lm, rm)
}

/// Side-by-side rows for two texts.
pub fn diff_rows(a: &str, b: &str, o: &DiffOptions) -> (Vec<Row>, u32) {
    let (la, lb) = (lines_of(a), lines_of(b));
    let (ka, kb): (Vec<String>, Vec<String>) = (
        la.iter().map(|l| key(l, o)).collect(),
        lb.iter().map(|l| key(l, o)).collect(),
    );
    let deadline = Instant::now() + Duration::from_secs(3);
    let ops = capture_diff_deadline(
        Algorithm::Myers,
        &ka,
        0..ka.len(),
        &kb,
        0..kb.len(),
        Some(deadline),
    );
    let mut rows = Vec::with_capacity(la.len().max(lb.len()));
    let mut blocks = 0u32;
    // Pending change block: left range, right range.
    let mut pend: Option<(usize, usize, usize, usize)> = None;
    let flush = |pend: &mut Option<(usize, usize, usize, usize)>, rows: &mut Vec<Row>, blocks: &mut u32| {
        let Some((a0, a1, b0, b1)) = pend.take() else {
            return;
        };
        *blocks += 1;
        let n = (a1 - a0).max(b1 - b0);
        for i in 0..n {
            let (x, y) = (a0 + i, b0 + i);
            let (ax, by) = ((x < a1).then(|| la[x]), (y < b1).then(|| lb[y]));
            let (lm, rm) = match (ax, by) {
                (Some(p), Some(q)) => inline(p, q),
                _ => (Vec::new(), Vec::new()),
            };
            rows.push(Row {
                k: match (ax, by) {
                    (Some(_), Some(_)) => "c",
                    (Some(_), None) => "d",
                    _ => "i",
                },
                l: ax.map(|_| x as u32 + 1),
                r: by.map(|_| y as u32 + 1),
                a: ax.map(str::to_string),
                b: by.map(str::to_string),
                lm,
                rm,
            });
        }
    };
    let extend =
        |pend: &mut Option<(usize, usize, usize, usize)>, a0: usize, a1: usize, b0: usize, b1: usize| {
            match pend {
                Some(p) => {
                    p.1 = a1.max(p.1);
                    p.3 = b1.max(p.3);
                }
                None => *pend = Some((a0, a1, b0, b1)),
            }
        };
    for op in ops {
        match op {
            DiffOp::Equal {
                old_index,
                new_index,
                len,
            } => {
                flush(&mut pend, &mut rows, &mut blocks);
                for i in 0..len {
                    let (x, y) = (old_index + i, new_index + i);
                    rows.push(Row {
                        k: "e",
                        l: Some(x as u32 + 1),
                        r: Some(y as u32 + 1),
                        a: Some(la[x].to_string()),
                        // Equal after ignoring space/case but not the same text: send both.
                        b: (la[x] != lb[y]).then(|| lb[y].to_string()),
                        lm: Vec::new(),
                        rm: Vec::new(),
                    });
                }
            }
            DiffOp::Delete {
                old_index,
                old_len,
                new_index,
            } => extend(&mut pend, old_index, old_index + old_len, new_index, new_index),
            DiffOp::Insert {
                old_index,
                new_index,
                new_len,
            } => extend(&mut pend, old_index, old_index, new_index, new_index + new_len),
            DiffOp::Replace {
                old_index,
                old_len,
                new_index,
                new_len,
            } => extend(
                &mut pend,
                old_index,
                old_index + old_len,
                new_index,
                new_index + new_len,
            ),
        }
    }
    flush(&mut pend, &mut rows, &mut blocks);
    (rows, blocks)
}

fn first_diff(a: &Path, b: &Path) -> AppResult<Option<u64>> {
    let mut fa = fs::File::open(a).ctx(a)?;
    let mut fb = fs::File::open(b).ctx(b)?;
    let (mut ba, mut bb) = (vec![0u8; CHUNK], vec![0u8; CHUNK]);
    let mut off = 0u64;
    loop {
        let na = read_full(&mut fa, &mut ba).ctx(a)?;
        let nb = read_full(&mut fb, &mut bb).ctx(b)?;
        let n = na.min(nb);
        if let Some(i) = (0..n).find(|&i| ba[i] != bb[i]) {
            return Ok(Some(off + i as u64));
        }
        if na != nb {
            return Ok(Some(off + n as u64));
        }
        if na == 0 {
            return Ok(None);
        }
        off += na as u64;
    }
}

pub fn file_diff(left: &Path, right: &Path, o: &DiffOptions) -> AppResult<FileDiff> {
    let (ma, mb) = (fs::metadata(left).ctx(left)?, fs::metadata(right).ctx(right)?);
    if ma.is_dir() || mb.is_dir() {
        return Err(AppError::new(
            "파일끼리만 내용을 비교할 수 있습니다.",
            format!("{} / {}", left.display(), right.display()),
        ));
    }
    let binary = |identical: bool, first: Option<u64>| FileDiff::Binary {
        identical,
        first_diff: first,
        left_size: ma.len(),
        right_size: mb.len(),
    };
    if ma.len() > TEXT_MAX || mb.len() > TEXT_MAX {
        let f = first_diff(left, right)?;
        return Ok(binary(f.is_none(), f));
    }
    let (ba, bb) = (fs::read(left).ctx(left)?, fs::read(right).ctx(right)?);
    let identical = ba == bb;
    let (Some((ta, ea)), Some((tb, eb))) = (crate::preview::decode(&ba), crate::preview::decode(&bb)) else {
        let f = if identical { None } else { first_diff(left, right)? };
        return Ok(binary(identical, f));
    };
    let (rows, blocks) = diff_rows(&ta, &tb, o);
    let info = |t: &str, enc: &str, size: u64| TextInfo {
        encoding: enc.to_string(),
        eol: eol_name(t).to_string(),
        lines: lines_of(t).len() as u32,
        size,
    };
    Ok(FileDiff::Text {
        left: info(&ta, ea, ma.len()),
        right: info(&tb, eb, mb.len()),
        rows,
        blocks,
        identical,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn write(p: &Path, s: &str) {
        fs::create_dir_all(p.parent().unwrap()).unwrap();
        fs::write(p, s).unwrap();
    }

    fn find<'a>(c: &'a Compare, rel: &str) -> &'a Node {
        c.nodes.iter().find(|n| n.rel == rel).unwrap()
    }

    #[test]
    fn folders_with_subfolders() {
        let t = tempfile::tempdir().unwrap();
        let (a, b) = (t.path().join("a"), t.path().join("b"));
        write(&a.join("same.txt"), "x");
        write(&b.join("same.txt"), "x");
        write(&a.join("sub/diff.txt"), "abc");
        write(&b.join("sub/diff.txt"), "abd");
        write(&a.join("sub/size.txt"), "1");
        write(&b.join("sub/size.txt"), "12");
        write(&a.join("onlyleft/x.txt"), "1");
        write(&b.join("onlyright.txt"), "1");
        write(&a.join(".git/config"), "1");
        write(&a.join("kind"), "file");
        fs::create_dir_all(b.join("kind")).unwrap();
        fs::create_dir_all(a.join("emptysame")).unwrap();
        fs::create_dir_all(b.join("emptysame")).unwrap();
        let opt = Options {
            exclude: vec![".git".into()],
            show_hidden: true,
            ..Default::default()
        };
        let c = run(&a, &b, &opt, &Ctx::default(), &AtomicBool::new(false))
            .unwrap()
            .unwrap();
        assert_eq!(c.nodes[0].status, Status::Diff);
        assert_eq!(find(&c, "same.txt").status, Status::Same);
        assert_eq!(find(&c, "emptysame").status, Status::Same);
        assert_eq!(find(&c, "sub").status, Status::Diff);
        assert_eq!(find(&c, "sub/diff.txt").note, Some("내용 다름"));
        assert_eq!(find(&c, "sub/size.txt").note, Some("크기 다름"));
        assert_eq!(find(&c, "onlyleft").status, Status::LeftOnly);
        assert_eq!(find(&c, "onlyleft/x.txt").status, Status::LeftOnly);
        assert_eq!(find(&c, "onlyright.txt").status, Status::RightOnly);
        assert_eq!(find(&c, "kind").note, Some("파일 ↔ 폴더"));
        assert!(!c.nodes.iter().any(|n| n.rel.starts_with(".git")));
        let r = c.root();
        assert_eq!(
            (
                r.counts.same,
                r.counts.diff,
                r.counts.left_only,
                r.counts.right_only
            ),
            (1, 3, 1, 1)
        );
        // Folders come first, then names.
        let names: Vec<String> = c.children(0).into_iter().map(|n| n.name).collect();
        assert_eq!(
            names,
            [
                "emptysame",
                "kind",
                "onlyleft",
                "sub",
                "onlyright.txt",
                "same.txt"
            ]
        );
        assert!(c.children(0)[3].left_path.as_deref().unwrap().ends_with("sub"));
    }

    #[test]
    fn pairs_names_loosely() {
        let t = tempfile::tempdir().unwrap();
        let (a, b) = (t.path().join("a"), t.path().join("b"));
        write(&a.join("Read.TXT"), "x");
        write(&b.join("read.txt"), "x");
        let c = run(
            &a,
            &b,
            &Options::default(),
            &Ctx::default(),
            &AtomicBool::new(false),
        )
        .unwrap()
        .unwrap();
        assert_eq!(c.nodes.len(), 2);
        assert_eq!(c.nodes[1].status, Status::Same);
    }

    #[test]
    fn wildcards() {
        assert!(wild("*.tmp", "A.TMP"));
        assert!(wild("node_modules", "node_modules"));
        assert!(wild("?.txt", "a.txt"));
        assert!(!wild("*.tmp", "a.txt"));
        assert!(wild("*", "anything"));
    }

    #[test]
    fn line_and_char_diff() {
        let (rows, blocks) = diff_rows("a\nb\nc\nd\n", "a\nB2\nc\nnew\nd\n", &DiffOptions::default());
        let kinds: Vec<&str> = rows.iter().map(|r| r.k).collect();
        assert_eq!(kinds, ["e", "c", "e", "i", "e"]);
        assert_eq!(blocks, 2);
        assert_eq!(rows[1].lm, vec![[0, 1]]);
        assert_eq!(rows[1].rm, vec![[0, 2]]);
        assert_eq!((rows[3].l, rows[3].r), (None, Some(4)));
        // UTF-16 offsets: "한글x" → change at the 3rd unit.
        let (_, _) = diff_rows("한글x", "한글y", &DiffOptions::default());
        let (rows, _) = diff_rows("😀a", "😀b", &DiffOptions::default());
        assert_eq!(rows[0].lm, vec![[2, 3]]);
        let (rows, blocks) = diff_rows(
            "a  b\r\nX\n",
            "a b\nx\n",
            &DiffOptions {
                ignore_space: true,
                ignore_case: true,
            },
        );
        assert_eq!(blocks, 0);
        assert_eq!(rows[0].b.as_deref(), Some("a b"));
    }

    #[test]
    fn files_text_and_binary() {
        let t = tempfile::tempdir().unwrap();
        let (a, b, c, d) = (
            t.path().join("a.txt"),
            t.path().join("b.txt"),
            t.path().join("c.bin"),
            t.path().join("d.bin"),
        );
        write(&a, "x\ny\n");
        write(&b, "x\r\nz\r\n");
        fs::write(&c, [0u8, 1, 2, 3]).unwrap();
        fs::write(&d, [0u8, 1, 9, 3]).unwrap();
        match file_diff(&a, &b, &DiffOptions::default()).unwrap() {
            FileDiff::Text {
                blocks,
                left,
                right,
                identical,
                ..
            } => {
                assert_eq!((blocks, identical), (1, false));
                assert_eq!((left.eol.as_str(), right.eol.as_str()), ("LF", "CRLF"));
            }
            _ => panic!("text expected"),
        }
        match file_diff(&c, &d, &DiffOptions::default()).unwrap() {
            FileDiff::Binary {
                first_diff,
                identical,
                ..
            } => assert_eq!((first_diff, identical), (Some(2), false)),
            _ => panic!("binary expected"),
        }
    }
}
