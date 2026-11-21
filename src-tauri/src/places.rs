//! Well-known locations, drives (Windows) and volumes (macOS).
use crate::fsops::path_str;
use serde::Serialize;
use std::path::{Path, PathBuf};

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Place {
    pub label: String,
    pub path: String,
    /// home | desktop | documents | downloads | pictures | music | videos | drive | volume | root
    pub kind: String,
}

fn place(label: &str, p: Option<PathBuf>, kind: &str) -> Option<Place> {
    let p = p?;
    p.is_dir().then(|| Place {
        label: label.into(),
        path: path_str(&p),
        kind: kind.into(),
    })
}

pub fn places() -> Vec<Place> {
    [
        place("홈", dirs::home_dir(), "home"),
        place("바탕화면", dirs::desktop_dir(), "desktop"),
        place("문서", dirs::document_dir(), "documents"),
        place("다운로드", dirs::download_dir(), "downloads"),
        place("사진", dirs::picture_dir(), "pictures"),
        place("음악", dirs::audio_dir(), "music"),
        place("동영상", dirs::video_dir(), "videos"),
    ]
    .into_iter()
    .flatten()
    .collect()
}

/// Drive letters present (bit 0 = A:). Asks the OS instead of touching each drive, so an empty
/// card reader / optical drive never gets probed.
#[cfg(windows)]
fn logical_drives() -> u32 {
    // SAFETY: no arguments, returns a bitmask.
    unsafe { windows_sys::Win32::Storage::FileSystem::GetLogicalDrives() }
}
#[cfg(not(windows))]
fn logical_drives() -> u32 {
    0
}

/// Top-level roots for the folder tree and the drive list.
pub fn roots() -> Vec<Place> {
    let mut out = Vec::new();
    if cfg!(windows) {
        let mask = logical_drives();
        for (i, c) in (b'A'..=b'Z').enumerate() {
            let p = format!("{}:\\", c as char);
            if mask & (1 << i) != 0 {
                out.push(Place {
                    label: format!("{}:", c as char),
                    path: p,
                    kind: "drive".into(),
                });
            }
        }
    } else {
        out.push(Place {
            label: "/".into(),
            path: "/".into(),
            kind: "root".into(),
        });
        if let Ok(rd) = std::fs::read_dir("/Volumes") {
            for de in rd.flatten() {
                let p = de.path();
                // "Macintosh HD" is a link back to "/".
                if std::fs::canonicalize(&p)
                    .map(|c| c == Path::new("/"))
                    .unwrap_or(false)
                {
                    continue;
                }
                if p.is_dir() {
                    out.push(Place {
                        label: de.file_name().to_string_lossy().into_owned(),
                        path: path_str(&p),
                        kind: "volume".into(),
                    });
                }
            }
        }
    }
    out
}
