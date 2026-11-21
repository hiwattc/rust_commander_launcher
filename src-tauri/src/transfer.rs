//! Copy / move jobs with progress, cancellation and a conflict policy.
use crate::error::AppError;
use crate::fsops::{logical_size, path_str, remove_permanently, unique_name};
use serde::{Deserialize, Serialize};
use std::fs;
use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Op {
    Copy,
    Move,
}

/// What to do when the target name already exists.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Conflict {
    /// Replace files; folders are merged.
    Overwrite,
    Skip,
    /// Keep both: "name (2).ext".
    Rename,
}

#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Progress {
    pub job_id: u64,
    pub total_bytes: u64,
    pub done_bytes: u64,
    pub total_files: u64,
    pub done_files: u64,
    pub current: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Done {
    pub job_id: u64,
    pub op: Op,
    pub dest: String,
    pub done_files: u64,
    pub skipped: u64,
    pub errors: Vec<AppError>,
    pub cancelled: bool,
    /// Top-level results (new paths), so the UI can select them.
    pub created: Vec<String>,
}

struct Cancelled;

struct Ctx<'a> {
    op: Op,
    policy: Conflict,
    cancel: &'a AtomicBool,
    p: Progress,
    errors: Vec<AppError>,
    skipped: u64,
    last: Instant,
    report: &'a mut dyn FnMut(&Progress),
}

const BUF: usize = 1 << 20;

impl Ctx<'_> {
    fn check(&self) -> Result<(), Cancelled> {
        if self.cancel.load(Ordering::Relaxed) {
            Err(Cancelled)
        } else {
            Ok(())
        }
    }

    fn tick(&mut self, force: bool) {
        if force || self.last.elapsed() > Duration::from_millis(80) {
            self.last = Instant::now();
            (self.report)(&self.p);
        }
    }

    fn err(&mut self, e: &io::Error, p: &Path) {
        self.errors.push(AppError::io(e, p));
    }

    /// Put `src` at `target`, applying the conflict policy if `target` exists.
    fn place(&mut self, src: &Path, target: &Path) -> Result<Option<PathBuf>, Cancelled> {
        self.check()?;
        let smd = match fs::symlink_metadata(src) {
            Ok(m) => m,
            Err(e) => {
                self.err(&e, src);
                return Ok(None);
            }
        };
        let mut target = target.to_path_buf();
        if let Ok(tmd) = fs::symlink_metadata(&target) {
            match self.policy {
                Conflict::Skip => {
                    let n = if smd.is_dir() { logical_size(src).0 } else { 1 };
                    self.skipped += n;
                    self.p.done_files += n;
                    return Ok(None);
                }
                Conflict::Rename => {
                    let parent = target.parent().unwrap_or(Path::new("")).to_path_buf();
                    let name = target
                        .file_name()
                        .map(|n| n.to_string_lossy().into_owned())
                        .unwrap_or_default();
                    target = parent.join(unique_name(&parent, &name));
                }
                Conflict::Overwrite => {
                    if smd.is_dir() && tmd.is_dir() {
                        self.merge(src, &target)?;
                        return Ok(Some(target));
                    }
                    if let Err(e) = remove_permanently(&target) {
                        self.errors.push(e);
                        return Ok(None);
                    }
                }
            }
        }
        if self.op == Op::Move {
            let (files, bytes) = if smd.is_dir() {
                logical_size(src)
            } else {
                (1, smd.len())
            };
            match fs::rename(src, &target) {
                Ok(()) => {
                    self.p.done_files += files;
                    self.p.done_bytes += bytes;
                    self.p.current = path_str(src);
                    self.tick(false);
                    return Ok(Some(target));
                }
                Err(e) if e.kind() == io::ErrorKind::CrossesDevices => {
                    let before = self.errors.len();
                    self.copy_tree(src, &target)?;
                    if self.errors.len() == before
                        && let Err(e) = remove_permanently(src)
                    {
                        self.errors.push(e);
                    }
                    return Ok(Some(target));
                }
                Err(e) => {
                    self.err(&e, src);
                    return Ok(None);
                }
            }
        }
        self.copy_tree(src, &target)?;
        Ok(Some(target))
    }

    /// Both are folders: place each child of `src` into `target`.
    fn merge(&mut self, src: &Path, target: &Path) -> Result<(), Cancelled> {
        let rd = match fs::read_dir(src) {
            Ok(r) => r,
            Err(e) => {
                self.err(&e, src);
                return Ok(());
            }
        };
        for de in rd.flatten() {
            self.place(&de.path(), &target.join(de.file_name()))?;
        }
        if self.op == Op::Move {
            // Fails (and is left alone) when something was skipped.
            let _ = fs::remove_dir(src);
        }
        Ok(())
    }

    /// Copy into a target that does not exist.
    fn copy_tree(&mut self, src: &Path, target: &Path) -> Result<(), Cancelled> {
        self.check()?;
        let md = match fs::symlink_metadata(src) {
            Ok(m) => m,
            Err(e) => {
                self.err(&e, src);
                return Ok(());
            }
        };
        #[cfg(unix)]
        if md.file_type().is_symlink() {
            match fs::read_link(src).and_then(|l| std::os::unix::fs::symlink(l, target)) {
                Ok(()) => self.p.done_files += 1,
                Err(e) => self.err(&e, target),
            }
            return Ok(());
        }
        if md.is_dir() {
            if let Err(e) = fs::create_dir(target) {
                self.err(&e, target);
                return Ok(());
            }
            let rd = match fs::read_dir(src) {
                Ok(r) => r,
                Err(e) => {
                    self.err(&e, src);
                    return Ok(());
                }
            };
            for de in rd.flatten() {
                self.copy_tree(&de.path(), &target.join(de.file_name()))?;
            }
            let _ = fs::set_permissions(target, md.permissions());
            return Ok(());
        }
        self.p.current = path_str(src);
        self.tick(false);
        match self.copy_file(src, target, &md) {
            Ok(true) => {}
            Ok(false) => {
                let _ = fs::remove_file(target);
                return Err(Cancelled);
            }
            Err(e) => {
                let _ = fs::remove_file(target);
                self.err(&e, src);
            }
        }
        self.p.done_files += 1;
        Ok(())
    }

    /// Ok(false) = cancelled half way.
    fn copy_file(&mut self, src: &Path, target: &Path, md: &fs::Metadata) -> io::Result<bool> {
        let mut r = fs::File::open(src)?;
        let mut w = fs::OpenOptions::new().write(true).create_new(true).open(target)?;
        let mut buf = vec![0u8; BUF];
        loop {
            if self.cancel.load(Ordering::Relaxed) {
                return Ok(false);
            }
            let n = r.read(&mut buf)?;
            if n == 0 {
                break;
            }
            w.write_all(&buf[..n])?;
            self.p.done_bytes += n as u64;
            self.tick(false);
        }
        if let Ok(t) = md.modified() {
            let _ = w.set_modified(t);
        }
        drop(w);
        let _ = fs::set_permissions(target, md.permissions());
        Ok(true)
    }
}

/// Names of `sources` that already exist in `dest` (excluding a source that *is* the target).
pub fn conflicts(sources: &[PathBuf], dest: &Path) -> Vec<String> {
    sources
        .iter()
        .filter_map(|s| {
            let name = s.file_name()?;
            let t = dest.join(name);
            (fs::symlink_metadata(&t).is_ok() && !same_path(s, &t))
                .then(|| name.to_string_lossy().into_owned())
        })
        .collect()
}

fn same_path(a: &Path, b: &Path) -> bool {
    match (fs::canonicalize(a), fs::canonicalize(b)) {
        (Ok(x), Ok(y)) => x == y,
        _ => a == b,
    }
}

pub fn run(
    job_id: u64,
    op: Op,
    sources: &[PathBuf],
    dest: &Path,
    policy: Conflict,
    cancel: &AtomicBool,
    report: &mut dyn FnMut(&Progress),
) -> Done {
    let mut ctx = Ctx {
        op,
        policy,
        cancel,
        p: Progress {
            job_id,
            ..Default::default()
        },
        errors: Vec::new(),
        skipped: 0,
        last: Instant::now(),
        report,
    };
    let mut created = Vec::new();
    let mut cancelled = false;

    if !dest.is_dir() {
        ctx.errors
            .push(AppError::new("대상 폴더가 없습니다.", path_str(dest)));
    } else {
        ctx.p.current = "계산 중…".into();
        ctx.tick(true);
        for s in sources {
            let (files, bytes) = logical_size(s);
            ctx.p.total_bytes += bytes;
            ctx.p.total_files += files;
        }
        let dest_c = fs::canonicalize(dest).unwrap_or(dest.to_path_buf());
        for src in sources {
            let Some(name) = src.file_name() else {
                ctx.errors.push(AppError::new(
                    "최상위 경로는 복사/이동할 수 없습니다.",
                    path_str(src),
                ));
                continue;
            };
            let src_c = fs::canonicalize(src).unwrap_or(src.clone());
            if src.is_dir() && dest_c.starts_with(&src_c) && dest_c != src_c.parent().unwrap_or(Path::new(""))
            {
                ctx.errors.push(AppError::new(
                    format!(
                        "'{}' 폴더를 자기 자신 안으로 복사/이동할 수 없습니다.",
                        name.to_string_lossy()
                    ),
                    format!("{} -> {}", src.display(), dest.display()),
                ));
                continue;
            }
            let target = dest.join(name);
            let res = if same_path(src, &target) {
                match op {
                    // Copy onto itself → duplicate with a new name.
                    Op::Copy => {
                        let t = dest.join(unique_name(dest, &name.to_string_lossy()));
                        ctx.copy_tree(src, &t).map(|()| Some(t))
                    }
                    Op::Move => Ok(None),
                }
            } else {
                ctx.place(src, &target)
            };
            match res {
                Ok(Some(t)) => created.push(path_str(&t)),
                Ok(None) => {}
                Err(Cancelled) => {
                    cancelled = true;
                    break;
                }
            }
        }
    }
    ctx.p.current.clear();
    ctx.tick(true);
    Done {
        job_id,
        op,
        dest: path_str(dest),
        done_files: ctx.p.done_files,
        skipped: ctx.skipped,
        errors: ctx.errors,
        cancelled,
        created,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn go(op: Op, srcs: &[PathBuf], dest: &Path, policy: Conflict) -> Done {
        let flag = AtomicBool::new(false);
        run(1, op, srcs, dest, policy, &flag, &mut |_| {})
    }

    fn setup() -> (tempfile::TempDir, PathBuf, PathBuf) {
        let t = tempfile::tempdir().unwrap();
        let a = t.path().join("a");
        let b = t.path().join("b");
        fs::create_dir_all(a.join("sub")).unwrap();
        fs::write(a.join("sub").join("x.txt"), "hello").unwrap();
        fs::write(a.join("f.txt"), "f").unwrap();
        fs::create_dir(&b).unwrap();
        (t, a, b)
    }

    #[test]
    fn copy_tree_and_conflicts() {
        let (_t, a, b) = setup();
        let d = go(Op::Copy, &[a.join("sub"), a.join("f.txt")], &b, Conflict::Skip);
        assert!(d.errors.is_empty(), "{:?}", d.errors);
        assert_eq!(fs::read_to_string(b.join("sub").join("x.txt")).unwrap(), "hello");
        assert_eq!(d.done_files, 2);
        assert_eq!(
            conflicts(&[a.join("sub"), a.join("f.txt")], &b),
            vec!["sub", "f.txt"]
        );

        fs::write(a.join("f.txt"), "new").unwrap();
        let d = go(Op::Copy, &[a.join("f.txt")], &b, Conflict::Skip);
        assert_eq!(d.skipped, 1);
        assert_eq!(fs::read_to_string(b.join("f.txt")).unwrap(), "f");

        go(Op::Copy, &[a.join("f.txt")], &b, Conflict::Overwrite);
        assert_eq!(fs::read_to_string(b.join("f.txt")).unwrap(), "new");

        let d = go(Op::Copy, &[a.join("f.txt")], &b, Conflict::Rename);
        assert!(b.join("f (2).txt").exists());
        assert!(d.created[0].ends_with("f (2).txt"));
    }

    #[test]
    fn duplicate_in_place() {
        let (_t, a, _b) = setup();
        go(Op::Copy, &[a.join("f.txt")], &a, Conflict::Skip);
        assert!(a.join("f (2).txt").exists());
    }

    #[test]
    fn no_copy_into_self() {
        let (_t, a, _b) = setup();
        let d = go(
            Op::Copy,
            std::slice::from_ref(&a),
            &a.join("sub"),
            Conflict::Rename,
        );
        assert_eq!(d.errors.len(), 1);
    }

    #[test]
    fn move_and_merge() {
        let (_t, a, b) = setup();
        fs::create_dir(b.join("sub")).unwrap();
        fs::write(b.join("sub").join("keep.txt"), "k").unwrap();
        let d = go(Op::Move, &[a.join("sub")], &b, Conflict::Overwrite);
        assert!(d.errors.is_empty(), "{:?}", d.errors);
        assert!(b.join("sub").join("keep.txt").exists());
        assert!(b.join("sub").join("x.txt").exists());
        assert!(!a.join("sub").exists());

        let d = go(Op::Move, &[a.join("f.txt")], &b, Conflict::Skip);
        assert_eq!(d.done_files, 1);
        assert!(!a.join("f.txt").exists());
    }

    /// Progress totals are the bytes really copied (file length), not disk usage — a sparse
    /// file must not push the bar past 100 %.
    #[test]
    fn progress_uses_logical_size() {
        let (_t, a, b) = setup();
        let f = fs::File::create(a.join("sparse.img")).unwrap();
        f.set_len(4 << 20).unwrap();
        drop(f);
        let flag = AtomicBool::new(false);
        let mut last = Progress::default();
        run(
            1,
            Op::Copy,
            &[a.join("sparse.img")],
            &b,
            Conflict::Skip,
            &flag,
            &mut |p| last = p.clone(),
        );
        assert_eq!(last.total_bytes, 4 << 20);
        assert_eq!(last.done_bytes, last.total_bytes);
    }

    #[test]
    fn cancel_stops() {
        let (_t, a, b) = setup();
        let flag = AtomicBool::new(true);
        let d = run(
            1,
            Op::Copy,
            &[a.join("sub")],
            &b,
            Conflict::Skip,
            &flag,
            &mut |_| {},
        );
        assert!(d.cancelled);
    }
}
