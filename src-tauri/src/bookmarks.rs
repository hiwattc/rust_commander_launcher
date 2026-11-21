//! Chrome (and Chromium-family: Edge, Whale, Brave) bookmarks, read-only, for the launcher.
//! Reads each profile's `Bookmarks` JSON and the favicons Chrome already cached (`Favicons`
//! SQLite) — no extension, no network. Parsed results are cached until a file changes.
use crate::error::{AppError, AppResult};
use serde::Serialize;
use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::SystemTime;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Bookmark {
    pub title: String,
    pub url: String,
    /// "북마크바 › 개발 › Rust"
    pub folder: String,
    /// Index into `Data::profiles`.
    pub profile: u32,
    /// Index into `Data::icons`.
    pub icon: Option<u32>,
    /// Added, ms since the epoch.
    pub added: i64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Profile {
    /// "Chrome", "Edge", …
    pub browser: String,
    /// Profile display name ("내 Chrome").
    pub name: String,
    pub dir: String,
    pub count: usize,
}

#[derive(Debug, Clone, Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct Data {
    pub profiles: Vec<Profile>,
    pub bookmarks: Vec<Bookmark>,
    /// data: URLs (PNG), shared by bookmarks of the same site.
    pub icons: Vec<String>,
}

struct Browser {
    name: &'static str,
    /// User-data dir relative to the platform base.
    rel: &'static str,
}

fn browsers() -> Vec<(Browser, PathBuf)> {
    let list: &[Browser] = if cfg!(target_os = "macos") {
        &[
            Browser {
                name: "Chrome",
                rel: "Google/Chrome",
            },
            Browser {
                name: "Edge",
                rel: "Microsoft Edge",
            },
            Browser {
                name: "Whale",
                rel: "Naver/Whale",
            },
            Browser {
                name: "Brave",
                rel: "BraveSoftware/Brave-Browser",
            },
        ]
    } else if cfg!(windows) {
        &[
            Browser {
                name: "Chrome",
                rel: "Google\\Chrome\\User Data",
            },
            Browser {
                name: "Edge",
                rel: "Microsoft\\Edge\\User Data",
            },
            Browser {
                name: "Whale",
                rel: "Naver\\Naver Whale\\User Data",
            },
            Browser {
                name: "Brave",
                rel: "BraveSoftware\\Brave-Browser\\User Data",
            },
        ]
    } else {
        &[
            Browser {
                name: "Chrome",
                rel: "google-chrome",
            },
            Browser {
                name: "Chromium",
                rel: "chromium",
            },
            Browser {
                name: "Brave",
                rel: "BraveSoftware/Brave-Browser",
            },
        ]
    };
    // macOS: ~/Library/Application Support, Windows: %LOCALAPPDATA%, Linux: ~/.config
    let base = if cfg!(windows) {
        dirs::data_local_dir()
    } else {
        dirs::config_dir()
    };
    let Some(base) = base else { return Vec::new() };
    list.iter()
        .map(|b| {
            (
                Browser {
                    name: b.name,
                    rel: b.rel,
                },
                base.join(b.rel),
            )
        })
        .filter(|(_, p)| p.is_dir())
        .collect()
}

/// Profile folders ("Default", "Profile 1", …) that have a Bookmarks file, with display names.
fn profiles(user_data: &Path) -> Vec<(String, String)> {
    let names: HashMap<String, String> = fs::read_to_string(user_data.join("Local State"))
        .ok()
        .and_then(|s| serde_json::from_str::<serde_json::Value>(&s).ok())
        .and_then(|v| {
            v.pointer("/profile/info_cache")?.as_object().map(|m| {
                m.iter()
                    .map(|(k, v)| {
                        (
                            k.clone(),
                            v.get("name").and_then(|n| n.as_str()).unwrap_or(k).to_string(),
                        )
                    })
                    .collect()
            })
        })
        .unwrap_or_default();
    let mut out: Vec<(String, String)> = fs::read_dir(user_data)
        .into_iter()
        .flatten()
        .flatten()
        .filter(|d| d.path().join("Bookmarks").is_file())
        .map(|d| {
            let dir = d.file_name().to_string_lossy().into_owned();
            let name = names.get(&dir).cloned().unwrap_or_else(|| dir.clone());
            (dir, name)
        })
        .collect();
    out.sort_by_key(|(d, _)| (d != "Default", d.clone()));
    out
}

/// Chrome time: microseconds since 1601-01-01 → ms since 1970.
fn chrome_time(v: &serde_json::Value) -> i64 {
    let us: i64 = v.as_str().and_then(|s| s.parse().ok()).unwrap_or(0);
    if us == 0 {
        0
    } else {
        us / 1000 - 11_644_473_600_000
    }
}

fn walk(node: &serde_json::Value, path: &mut Vec<String>, profile: u32, out: &mut Vec<Bookmark>) {
    match node.get("type").and_then(|t| t.as_str()) {
        Some("url") => {
            let url = node.get("url").and_then(|u| u.as_str()).unwrap_or("").to_string();
            if url.is_empty() {
                return;
            }
            let title = node
                .get("name")
                .and_then(|n| n.as_str())
                .unwrap_or("")
                .to_string();
            out.push(Bookmark {
                title: if title.is_empty() { url.clone() } else { title },
                url,
                folder: path.join(" › "),
                profile,
                icon: None,
                added: node.get("date_added").map(chrome_time).unwrap_or(0),
            });
        }
        Some("folder") => {
            let name = node
                .get("name")
                .and_then(|n| n.as_str())
                .unwrap_or("")
                .to_string();
            path.push(name);
            for c in node
                .get("children")
                .and_then(|c| c.as_array())
                .into_iter()
                .flatten()
            {
                walk(c, path, profile, out);
            }
            path.pop();
        }
        _ => {}
    }
}

pub fn parse(json: &str, profile: u32) -> AppResult<Vec<Bookmark>> {
    let v: serde_json::Value = serde_json::from_str(json)
        .map_err(|e| AppError::new("북마크 파일을 읽지 못했습니다.", e.to_string()))?;
    let mut out = Vec::new();
    for key in ["bookmark_bar", "other", "synced"] {
        if let Some(root) = v.pointer(&format!("/roots/{key}")) {
            walk(root, &mut Vec::new(), profile, &mut out);
        }
    }
    Ok(out)
}

fn host_of(url: &str) -> Option<&str> {
    let rest = url.split_once("://")?.1;
    let end = rest.find(['/', '?', '#']).unwrap_or(rest.len());
    Some(&rest[..end])
}

/// Favicons for `urls` from Chrome's cache: exact page match, else any page on the same host.
/// Returns url → PNG bytes (closest to 32 px).
fn favicons(db: &Path, urls: &HashSet<&str>) -> HashMap<String, Vec<u8>> {
    use rusqlite::{Connection, OpenFlags};
    // immutable=1: read without locking (Chrome keeps the DB open); a stale view is fine here.
    let uri = format!(
        "file:{}?immutable=1",
        db.to_string_lossy().replace('?', "%3f").replace('#', "%23")
    );
    let conn = Connection::open_with_flags(
        &uri,
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_URI,
    )
    .or_else(|_| {
        // Locked on Windows: read a copy.
        let tmp = std::env::temp_dir().join(format!("filetree-favicons-{}.db", std::process::id()));
        fs::copy(db, &tmp).map_err(|e| rusqlite::Error::InvalidPath(e.to_string().into()))?;
        Connection::open_with_flags(&tmp, OpenFlags::SQLITE_OPEN_READ_ONLY)
    });
    let Ok(conn) = conn else { return HashMap::new() };
    let hosts: HashSet<&str> = urls.iter().filter_map(|u| host_of(u)).collect();
    let Ok(mut stmt) = conn.prepare(
        "SELECT m.page_url, b.image_data, b.width FROM icon_mapping m JOIN favicon_bitmaps b ON b.icon_id = m.icon_id WHERE b.image_data IS NOT NULL",
    ) else {
        return HashMap::new();
    };
    let score = |w: i64| (w - 32).abs();
    let mut by_url: HashMap<String, (i64, Vec<u8>)> = HashMap::new();
    let mut by_host: HashMap<String, (i64, Vec<u8>)> = HashMap::new();
    let rows = stmt.query_map([], |r| {
        Ok((
            r.get::<_, String>(0)?,
            r.get::<_, Vec<u8>>(1)?,
            r.get::<_, i64>(2)?,
        ))
    });
    for (page, data, w) in rows.into_iter().flatten().flatten() {
        if data.is_empty() {
            continue;
        }
        if urls.contains(page.as_str()) && by_url.get(&page).is_none_or(|(s, _)| score(w) < *s) {
            by_url.insert(page.clone(), (score(w), data.clone()));
        }
        if let Some(h) = host_of(&page).filter(|h| hosts.contains(h))
            && by_host.get(h).is_none_or(|(s, _)| score(w) < *s)
        {
            by_host.insert(h.to_string(), (score(w), data));
        }
    }
    let mut out = HashMap::new();
    for u in urls {
        if let Some((_, d)) = by_url.get(*u).or_else(|| host_of(u).and_then(|h| by_host.get(h))) {
            out.insert(u.to_string(), d.clone());
        }
    }
    out
}

fn load_all() -> Data {
    let mut data = Data::default();
    let mut icon_ids: HashMap<Vec<u8>, u32> = HashMap::new();
    for (browser, user_data) in browsers() {
        for (dir, name) in profiles(&user_data) {
            let pdir = user_data.join(&dir);
            let Ok(json) = fs::read_to_string(pdir.join("Bookmarks")) else {
                continue;
            };
            let pi = data.profiles.len() as u32;
            let Ok(mut bms) = parse(&json, pi) else { continue };
            let urls: HashSet<&str> = bms.iter().map(|b| b.url.as_str()).collect();
            let icons = favicons(&pdir.join("Favicons"), &urls);
            for b in &mut bms {
                if let Some(png) = icons.get(&b.url) {
                    let next = icon_ids.len() as u32;
                    let id = *icon_ids.entry(png.clone()).or_insert_with(|| {
                        data.icons
                            .push(format!("data:image/png;base64,{}", crate::preview::base64(png)));
                        next
                    });
                    b.icon = Some(id);
                }
            }
            data.profiles.push(Profile {
                browser: browser.name.to_string(),
                name,
                dir: pdir.to_string_lossy().into_owned(),
                count: bms.len(),
            });
            data.bookmarks.extend(bms);
        }
    }
    data
}

/// Modification times of every Bookmarks file: the cache key.
fn signature() -> Signature {
    browsers()
        .into_iter()
        .flat_map(|(_, ud)| {
            profiles(&ud).into_iter().map(move |(d, _)| {
                let f = ud.join(d).join("Bookmarks");
                let t = fs::metadata(&f).and_then(|m| m.modified()).ok();
                (f, t)
            })
        })
        .collect()
}

type Signature = Vec<(PathBuf, Option<SystemTime>)>;

#[derive(Default)]
pub struct Cache(Mutex<Option<(Signature, Data)>>);

impl Cache {
    /// Bookmarks of every Chromium-family profile; re-read only when a Bookmarks file changed.
    pub fn get(&self) -> Data {
        let sig = signature();
        let mut g = self.0.lock().unwrap();
        if let Some((s, d)) = g.as_ref()
            && *s == sig
        {
            return d.clone();
        }
        let d = load_all();
        *g = Some((sig, d.clone()));
        d
    }
}

/// Open `url` in the browser the bookmark came from (⇧Enter). http(s) only.
pub fn open_in(browser: &str, url: &str) -> AppResult<()> {
    let lower = url.to_ascii_lowercase();
    if !(lower.starts_with("http://") || lower.starts_with("https://")) {
        return Err(AppError::new(
            "웹 주소(http/https)만 열 수 있습니다.",
            url.to_string(),
        ));
    }
    let fail = |e: String| AppError::new(format!("{browser}에서 열지 못했습니다."), e);
    #[cfg(target_os = "macos")]
    {
        let bundle = match browser {
            "Edge" => "com.microsoft.edgemac",
            "Whale" => "com.naver.Whale",
            "Brave" => "com.brave.Browser",
            _ => "com.google.Chrome",
        };
        let st = std::process::Command::new("open")
            .args(["-b", bundle, url])
            .status()
            .map_err(|e| fail(e.to_string()))?;
        if st.success() {
            Ok(())
        } else {
            Err(fail(st.to_string()))
        }
    }
    #[cfg(windows)]
    {
        let rel = match browser {
            "Edge" => "Microsoft\\Edge\\Application\\msedge.exe",
            "Whale" => "Naver\\Naver Whale\\Application\\whale.exe",
            "Brave" => "BraveSoftware\\Brave-Browser\\Application\\brave.exe",
            _ => "Google\\Chrome\\Application\\chrome.exe",
        };
        let exe = ["ProgramFiles", "ProgramFiles(x86)", "LOCALAPPDATA"]
            .iter()
            .filter_map(std::env::var_os)
            .map(|b| PathBuf::from(b).join(rel))
            .find(|p| p.is_file())
            .ok_or_else(|| fail("실행 파일을 찾지 못했습니다.".into()))?;
        // URL passed as one argument (no shell), so & ? # can't be misread.
        std::process::Command::new(exe)
            .arg(url)
            .spawn()
            .map(|_| ())
            .map_err(|e| fail(e.to_string()))
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        let bin = if browser == "Brave" {
            "brave-browser"
        } else {
            "google-chrome"
        };
        std::process::Command::new(bin)
            .arg(url)
            .spawn()
            .map(|_| ())
            .map_err(|e| fail(e.to_string()))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const SAMPLE: &str = r#"{"roots":{
        "bookmark_bar":{"type":"folder","name":"북마크바","children":[
            {"type":"url","name":"GitHub","url":"https://github.com/","date_added":"13300000000000000"},
            {"type":"folder","name":"개발","children":[
                {"type":"url","name":"","url":"https://v2.tauri.app/docs"}]}]},
        "other":{"type":"folder","name":"기타 북마크","children":[]},
        "synced":{"type":"folder","name":"모바일 북마크","children":[
            {"type":"url","name":"뉴스","url":"https://news.example.com"}]}}}"#;

    #[test]
    fn parses_folders_titles_and_dates() {
        let b = parse(SAMPLE, 0).unwrap();
        assert_eq!(b.len(), 3);
        assert_eq!(b[0].title, "GitHub");
        assert_eq!(b[0].folder, "북마크바");
        assert!(b[0].added > 1_600_000_000_000);
        assert_eq!(b[1].title, "https://v2.tauri.app/docs"); // empty name → URL
        assert_eq!(b[1].folder, "북마크바 › 개발");
        assert_eq!(b[2].folder, "모바일 북마크");
        assert!(parse("not json", 0).is_err());
    }

    #[test]
    fn hosts() {
        assert_eq!(host_of("https://github.com/a?b"), Some("github.com"));
        assert_eq!(host_of("http://x.y:8080#z"), Some("x.y:8080"));
        assert_eq!(host_of("javascript:void(0)"), None);
        assert!(open_in("Chrome", "javascript:alert(1)").is_err());
    }

    /// Reads the real Chrome profile when present (prints counts; never fails without Chrome).
    #[test]
    #[ignore]
    fn real_profile() {
        let t = std::time::Instant::now();
        let d = load_all();
        let with_icon = d.bookmarks.iter().filter(|b| b.icon.is_some()).count();
        println!(
            "{:?}: profiles {:?}",
            t.elapsed(),
            d.profiles
                .iter()
                .map(|p| (&p.browser, &p.name, p.count))
                .collect::<Vec<_>>()
        );
        println!(
            "bookmarks {} with icon {} distinct icons {}",
            d.bookmarks.len(),
            with_icon,
            d.icons.len()
        );
    }
}
