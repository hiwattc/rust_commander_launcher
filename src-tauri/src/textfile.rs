//! Text files for the built-in vi editor: read with encoding detection, write back in the same
//! encoding / BOM / line endings, refuse to overwrite a file changed by someone else, atomic save.
use crate::error::{AppError, AppResult, IoCtx};
use serde::{Deserialize, Serialize};
use std::fs;
use std::io::Write;
use std::path::Path;
use std::time::UNIX_EPOCH;

/// Larger files are better served by a real editor.
const MAX: u64 = 20 * 1024 * 1024;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Meta {
    /// "UTF-8", "EUC-KR", "UTF-16LE", "UTF-16BE"
    pub encoding: String,
    pub bom: bool,
    /// "\n" or "\r\n"
    pub eol: String,
    /// Modified time (ns since epoch) when read / last saved: detects outside changes.
    pub mtime: u128,
    pub readonly: bool,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Opened {
    pub text: String,
    pub meta: Meta,
}

fn mtime(p: &Path) -> u128 {
    fs::metadata(p)
        .and_then(|m| m.modified())
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_nanos())
        .unwrap_or(0)
}

/// Dominant line ending (CRLF if most lines use it).
fn eol_of(text: &str) -> &'static str {
    let crlf = text.matches("\r\n").count();
    let lf = text.matches('\n').count() - crlf;
    if crlf > lf { "\r\n" } else { "\n" }
}

pub fn read(path: &Path) -> AppResult<Opened> {
    let md = fs::metadata(path).ctx(path)?;
    if md.is_dir() {
        return Err(AppError::new(
            "폴더는 편집할 수 없습니다.",
            path.display().to_string(),
        ));
    }
    if md.len() > MAX {
        return Err(AppError::new(
            format!(
                "파일이 너무 큽니다 ({} MB). 20 MB까지 편집할 수 있습니다.",
                md.len() >> 20
            ),
            path.display().to_string(),
        ));
    }
    let bytes = fs::read(path).ctx(path)?;
    let bom_enc = encoding_rs::Encoding::for_bom(&bytes);
    let Some((text, enc)) = crate::preview::decode(&bytes) else {
        return Err(AppError::new(
            "바이너리 파일이라 편집할 수 없습니다.",
            path.display().to_string(),
        ));
    };
    let encoding = match (bom_enc, enc) {
        (Some((e, _)), _) => e.name().to_string(),
        (None, e) => e.to_string(),
    };
    Ok(Opened {
        meta: Meta {
            encoding,
            bom: bom_enc.is_some(),
            eol: eol_of(&text).to_string(),
            mtime: mtime(path),
            readonly: md.permissions().readonly(),
        },
        // The editor works with \n; line endings are restored on save.
        text: text.replace("\r\n", "\n"),
    })
}

fn encode(text: &str, meta: &Meta) -> AppResult<Vec<u8>> {
    let body = if meta.eol == "\r\n" {
        text.replace('\n', "\r\n")
    } else {
        text.to_string()
    };
    let mut out = Vec::with_capacity(body.len() + 3);
    match meta.encoding.as_str() {
        "UTF-16LE" | "UTF-16BE" => {
            let le = meta.encoding == "UTF-16LE";
            if meta.bom {
                out.extend_from_slice(if le { &[0xFF, 0xFE] } else { &[0xFE, 0xFF] });
            }
            for u in body.encode_utf16() {
                out.extend_from_slice(&if le { u.to_le_bytes() } else { u.to_be_bytes() });
            }
        }
        "EUC-KR" => {
            let (b, _, lossy) = encoding_rs::EUC_KR.encode(&body);
            if lossy {
                return Err(AppError::user(
                    "EUC-KR로 저장할 수 없는 글자(이모지 등)가 있습니다. 해당 글자를 지우거나 UTF-8로 저장하세요.",
                ));
            }
            out.extend_from_slice(&b);
        }
        _ => {
            if meta.bom {
                out.extend_from_slice(&[0xEF, 0xBB, 0xBF]);
            }
            out.extend_from_slice(body.as_bytes());
        }
    }
    Ok(out)
}

/// Save. `force` skips the "changed on disk" check (user chose to overwrite).
/// Returns the new meta (fresh mtime).
pub fn write(path: &Path, text: &str, meta: &Meta, force: bool) -> AppResult<Meta> {
    let exists = path.exists();
    if exists && !force && meta.mtime != 0 && mtime(path) != meta.mtime {
        return Err(AppError::new(
            "CONFLICT: 편집하는 동안 다른 프로그램이 이 파일을 바꿨습니다.",
            path.display().to_string(),
        ));
    }
    let bytes = encode(text, meta)?;
    let dir = path
        .parent()
        .ok_or_else(|| AppError::user("저장할 위치가 없습니다."))?;
    let name = path
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_default();
    // Write a sibling temp file, then rename over the original: a crash never leaves half a file.
    let tmp = dir.join(format!(".{name}.ft-save-{}", std::process::id()));
    let res = (|| {
        let mut f = fs::File::create(&tmp).ctx(&tmp)?;
        f.write_all(&bytes).ctx(&tmp)?;
        f.sync_all().ctx(&tmp)?;
        drop(f);
        if exists && let Ok(md) = fs::metadata(path) {
            let _ = fs::set_permissions(&tmp, md.permissions());
        }
        fs::rename(&tmp, path).ctx(path)
    })();
    if res.is_err() {
        let _ = fs::remove_file(&tmp);
    }
    res?;
    Ok(Meta {
        mtime: mtime(path),
        ..meta.clone()
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn roundtrip_keeps_encoding_bom_and_eol() {
        let t = tempfile::tempdir().unwrap();
        // EUC-KR + CRLF
        let p = t.path().join("a.txt");
        let (euc, _, _) = encoding_rs::EUC_KR.encode("가나\r\n다라\r\n");
        fs::write(&p, &euc).unwrap();
        let o = read(&p).unwrap();
        assert_eq!(o.text, "가나\n다라\n");
        assert_eq!(
            (o.meta.encoding.as_str(), o.meta.eol.as_str(), o.meta.bom),
            ("EUC-KR", "\r\n", false)
        );
        let m = write(&p, "가나\n바뀜\n", &o.meta, false).unwrap();
        assert_eq!(
            fs::read(&p).unwrap(),
            encoding_rs::EUC_KR.encode("가나\r\n바뀜\r\n").0.to_vec()
        );
        assert_ne!(m.mtime, 0);

        // UTF-8 BOM
        let q = t.path().join("b.txt");
        fs::write(&q, b"\xEF\xBB\xBFhello\n").unwrap();
        let o = read(&q).unwrap();
        assert!(o.meta.bom);
        write(&q, "hi\n", &o.meta, false).unwrap();
        assert_eq!(fs::read(&q).unwrap(), b"\xEF\xBB\xBFhi\n");

        // UTF-16LE BOM
        let r = t.path().join("c.txt");
        let mut b = vec![0xFF, 0xFE];
        for u in "한글".encode_utf16() {
            b.extend_from_slice(&u.to_le_bytes());
        }
        fs::write(&r, &b).unwrap();
        let o = read(&r).unwrap();
        assert_eq!((o.text.as_str(), o.meta.encoding.as_str()), ("한글", "UTF-16LE"));
        write(&r, "한글", &o.meta, false).unwrap();
        assert_eq!(fs::read(&r).unwrap(), b);
    }

    #[test]
    fn detects_outside_changes_and_bad_input() {
        let t = tempfile::tempdir().unwrap();
        let p = t.path().join("a.txt");
        fs::write(&p, "one\n").unwrap();
        let o = read(&p).unwrap();
        std::thread::sleep(std::time::Duration::from_millis(20));
        fs::write(&p, "changed elsewhere\n").unwrap();
        let e = write(&p, "mine\n", &o.meta, false).unwrap_err();
        assert!(e.user_message.starts_with("CONFLICT"));
        write(&p, "mine\n", &o.meta, true).unwrap();
        assert_eq!(fs::read_to_string(&p).unwrap(), "mine\n");
        // EUC-KR can't hold emoji
        let (euc, _, _) = encoding_rs::EUC_KR.encode("가");
        let k = t.path().join("k.txt");
        fs::write(&k, &euc).unwrap();
        let o = read(&k).unwrap();
        assert!(write(&k, "😀", &o.meta, false).is_err());
        // binary refused, no temp files left behind
        fs::write(t.path().join("x.bin"), [0u8, 1, 2, 0, 5]).unwrap();
        assert!(read(&t.path().join("x.bin")).is_err());
        assert!(
            fs::read_dir(t.path())
                .unwrap()
                .flatten()
                .all(|e| !e.file_name().to_string_lossy().contains("ft-save"))
        );
    }
}
