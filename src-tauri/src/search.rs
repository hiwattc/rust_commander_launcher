//! Recursive file-name search, streamed in batches.
use crate::fsops::{Entry, entry_for, is_hidden};
use serde::Deserialize;
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Options {
    pub query: String,
    #[serde(default)]
    pub show_hidden: bool,
    #[serde(default)]
    pub dirs_only: bool,
    /// Branch view: every file below the root (folders themselves are not listed).
    #[serde(default)]
    pub files_only: bool,
    #[serde(default = "default_max")]
    pub max_results: usize,
}

fn default_max() -> usize {
    5000
}

/// Space-separated terms, all must match (case-insensitive). A term with `*`/`?` is a wildcard
/// pattern matched against the whole name; otherwise a substring.
/// Text used for comparing names: Unicode NFC + lower case. macOS keeps many names in NFD
/// (Hangul split into jamo: "보" = ㅂ+ㅗ) while typed queries are NFC; without this they never match.
pub fn fold(s: &str) -> String {
    use unicode_normalization::UnicodeNormalization;
    if s.is_ascii() {
        return s.to_ascii_lowercase();
    }
    s.nfc().collect::<String>().to_lowercase()
}

pub struct Matcher {
    terms: Vec<Term>,
}

enum Term {
    Sub(String),
    Glob(Vec<char>),
}

impl Matcher {
    pub fn new(query: &str) -> Self {
        let terms = query
            .split_whitespace()
            .map(|t| {
                let t = fold(t);
                if t.contains('*') || t.contains('?') {
                    Term::Glob(t.chars().collect())
                } else {
                    Term::Sub(t)
                }
            })
            .collect();
        Self { terms }
    }

    pub fn is_empty(&self) -> bool {
        self.terms.is_empty()
    }

    pub fn matches(&self, name: &str) -> bool {
        let n = fold(name);
        let chars: Vec<char> = n.chars().collect();
        self.terms.iter().all(|t| match t {
            Term::Sub(s) => n.contains(s.as_str()),
            Term::Glob(p) => glob(p, &chars),
        })
    }
}

/// Iterative wildcard match (`*` any run, `?` one char).
fn glob(p: &[char], s: &[char]) -> bool {
    let (mut pi, mut si) = (0, 0);
    let (mut star, mut mark) = (None, 0);
    while si < s.len() {
        if pi < p.len() && (p[pi] == '?' || p[pi] == s[si]) {
            pi += 1;
            si += 1;
        } else if pi < p.len() && p[pi] == '*' {
            star = Some(pi);
            mark = si;
            pi += 1;
        } else if let Some(st) = star {
            pi = st + 1;
            mark += 1;
            si = mark;
        } else {
            return false;
        }
    }
    while pi < p.len() && p[pi] == '*' {
        pi += 1;
    }
    pi == p.len()
}

pub struct Summary {
    pub count: usize,
    pub truncated: bool,
    pub cancelled: bool,
}

pub fn run(root: &Path, opts: &Options, cancel: &AtomicBool, emit: &mut dyn FnMut(Vec<Entry>)) -> Summary {
    let m = Matcher::new(&opts.query);
    let mut batch = Vec::new();
    let mut count = 0;
    let mut last = Instant::now();
    let mut truncated = false;
    let walker = walkdir::WalkDir::new(root)
        .follow_links(false)
        .min_depth(1)
        .into_iter()
        .filter_entry(|e| {
            if opts.show_hidden {
                return true;
            }
            let name = e.file_name().to_string_lossy();
            match e.metadata() {
                Ok(md) => !is_hidden(&name, &md),
                Err(_) => !name.starts_with('.'),
            }
        });
    for e in walker.flatten() {
        if cancel.load(Ordering::Relaxed) {
            if !batch.is_empty() {
                emit(std::mem::take(&mut batch));
            }
            return Summary {
                count,
                truncated,
                cancelled: true,
            };
        }
        if opts.dirs_only && !e.file_type().is_dir() {
            continue;
        }
        if opts.files_only && e.file_type().is_dir() {
            continue;
        }
        if m.is_empty() || m.matches(&e.file_name().to_string_lossy()) {
            if let Ok(en) = entry_for(e.path()) {
                batch.push(en);
                count += 1;
            }
            if count >= opts.max_results {
                truncated = true;
                break;
            }
        }
        if !batch.is_empty() && (batch.len() >= 1000 || last.elapsed() > Duration::from_millis(120)) {
            emit(std::mem::take(&mut batch));
            last = Instant::now();
        }
    }
    if !batch.is_empty() {
        emit(batch);
    }
    Summary {
        count,
        truncated,
        cancelled: false,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    #[test]
    fn matcher() {
        assert!(Matcher::new("rep").matches("Report.pdf"));
        assert!(Matcher::new("rep pdf").matches("Report.pdf"));
        assert!(!Matcher::new("rep doc").matches("Report.pdf"));
        assert!(Matcher::new("*.pdf").matches("a.PDF"));
        assert!(!Matcher::new("*.pdf").matches("a.pdf.bak"));
        assert!(Matcher::new("r?port*").matches("report.pdf"));
        assert!(Matcher::new("보고서").matches("2024 보고서.hwp"));
        // NFD (macOS-style) names match NFC queries
        use unicode_normalization::UnicodeNormalization;
        let nfd: String = "2024 보고서.hwp".nfd().collect();
        assert!(Matcher::new("보고서").matches(&nfd));
    }

    #[test]
    fn walk_search() {
        let t = tempfile::tempdir().unwrap();
        fs::create_dir_all(t.path().join("a/b")).unwrap();
        fs::create_dir_all(t.path().join(".git")).unwrap();
        fs::write(t.path().join("a/b/note.txt"), "").unwrap();
        fs::write(t.path().join(".git/note.txt"), "").unwrap();
        fs::write(t.path().join("a/other.md"), "").unwrap();
        let flag = AtomicBool::new(false);
        let mut got = Vec::new();
        let opts = Options {
            query: "note".into(),
            show_hidden: false,
            dirs_only: false,
            files_only: false,
            max_results: 100,
        };
        let s = run(t.path(), &opts, &flag, &mut |b| got.extend(b));
        assert_eq!(s.count, 1);
        assert_eq!(got[0].name, "note.txt");
        let opts = Options {
            query: "".into(),
            show_hidden: false,
            dirs_only: true,
            files_only: false,
            max_results: 100,
        };
        let s = run(t.path(), &opts, &flag, &mut |_| {});
        assert_eq!(s.count, 2);
        // branch view: all files below the root, no folders, hidden skipped
        let opts = Options {
            query: "".into(),
            show_hidden: false,
            dirs_only: false,
            files_only: true,
            max_results: 100,
        };
        let mut names = Vec::new();
        run(t.path(), &opts, &flag, &mut |b| {
            names.extend(b.into_iter().map(|e| e.name))
        });
        names.sort();
        assert_eq!(names, vec!["note.txt", "other.md"]);
    }
}
