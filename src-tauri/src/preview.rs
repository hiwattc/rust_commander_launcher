//! Quick view (Ctrl+Q): text with encoding detection, images, or a hex dump for binaries.
use crate::error::{AppResult, IoCtx};
use serde::Serialize;
use std::fs;
use std::io::Read;
use std::path::Path;

/// Text shown at most (bytes read from the start of the file).
const TEXT_LIMIT: u64 = 512 * 1024;
/// Images above this are not sent over IPC.
const IMAGE_LIMIT: u64 = 40 * 1024 * 1024;
const HEX_LIMIT: usize = 4096;

#[derive(Debug, Serialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum Preview {
    Text {
        text: String,
        encoding: String,
        truncated: bool,
        size: u64,
    },
    Image {
        mime: String,
        data: String,
        size: u64,
    },
    Binary {
        hex: String,
        truncated: bool,
        size: u64,
    },
    TooLarge {
        size: u64,
    },
}

fn image_mime(ext: &str) -> Option<&'static str> {
    Some(match ext {
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "bmp" => "image/bmp",
        "webp" => "image/webp",
        "svg" => "image/svg+xml",
        "ico" => "image/x-icon",
        "avif" => "image/avif",
        _ => return None,
    })
}

pub fn preview(path: &Path) -> AppResult<Preview> {
    let size = fs::metadata(path).ctx(path)?.len();
    let ext = path
        .extension()
        .map(|e| e.to_string_lossy().to_lowercase())
        .unwrap_or_default();
    if let Some(mime) = image_mime(&ext) {
        if size > IMAGE_LIMIT {
            return Ok(Preview::TooLarge { size });
        }
        let bytes = fs::read(path).ctx(path)?;
        return Ok(Preview::Image {
            mime: mime.into(),
            data: base64(&bytes),
            size,
        });
    }
    let mut buf = Vec::with_capacity(size.min(TEXT_LIMIT) as usize);
    fs::File::open(path)
        .ctx(path)?
        .take(TEXT_LIMIT)
        .read_to_end(&mut buf)
        .ctx(path)?;
    let truncated = size > buf.len() as u64;
    match decode(&buf) {
        Some((text, encoding)) => Ok(Preview::Text {
            text,
            encoding: encoding.into(),
            truncated,
            size,
        }),
        None => Ok(Preview::Binary {
            hex: hex_dump(&buf[..buf.len().min(HEX_LIMIT)]),
            truncated: size > HEX_LIMIT as u64,
            size,
        }),
    }
}

/// Decode text: BOMs, then UTF-8, then CP949 (EUC-KR, common for Korean Windows files).
/// None = looks binary.
pub fn decode(buf: &[u8]) -> Option<(String, &'static str)> {
    if let Some((enc, bom)) = encoding_rs::Encoding::for_bom(buf) {
        let (text, _) = enc.decode_without_bom_handling(&buf[bom..]);
        return Some((text.into_owned(), enc.name()));
    }
    let head = &buf[..buf.len().min(8192)];
    if head.contains(&0) {
        return None;
    }
    match std::str::from_utf8(buf) {
        Ok(s) => return Some((s.to_string(), "UTF-8")),
        // Cut in the middle of a character at the read limit: still UTF-8.
        Err(e) if e.error_len().is_none() => {
            return Some((
                String::from_utf8_lossy(&buf[..e.valid_up_to()]).into_owned(),
                "UTF-8",
            ));
        }
        Err(_) => {}
    }
    let (text, _, had_errors) = encoding_rs::EUC_KR.decode(buf);
    // Too many control characters → binary rather than legacy text.
    let ctrl = head
        .iter()
        .filter(|&&b| b < 0x09 || (b > 0x0D && b < 0x20))
        .count();
    if had_errors && ctrl > head.len() / 20 {
        return None;
    }
    Some((text.into_owned(), "EUC-KR"))
}

pub fn hex_dump(b: &[u8]) -> String {
    let mut out = String::with_capacity(b.len() * 4);
    for (i, chunk) in b.chunks(16).enumerate() {
        out.push_str(&format!("{:08X}  ", i * 16));
        for j in 0..16 {
            match chunk.get(j) {
                Some(x) => out.push_str(&format!("{x:02X} ")),
                None => out.push_str("   "),
            }
            if j == 7 {
                out.push(' ');
            }
        }
        out.push_str(" |");
        out.extend(
            chunk
                .iter()
                .map(|&c| if (0x20..0x7F).contains(&c) { c as char } else { '.' }),
        );
        out.push_str("|\n");
    }
    out
}

pub fn base64(b: &[u8]) -> String {
    const T: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(b.len().div_ceil(3) * 4);
    for c in b.chunks(3) {
        let n = (c[0] as u32) << 16 | (*c.get(1).unwrap_or(&0) as u32) << 8 | *c.get(2).unwrap_or(&0) as u32;
        out.push(T[(n >> 18) as usize & 63] as char);
        out.push(T[(n >> 12) as usize & 63] as char);
        out.push(if c.len() > 1 {
            T[(n >> 6) as usize & 63] as char
        } else {
            '='
        });
        out.push(if c.len() > 2 {
            T[n as usize & 63] as char
        } else {
            '='
        });
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn base64_matches_rfc4648() {
        assert_eq!(base64(b""), "");
        assert_eq!(base64(b"f"), "Zg==");
        assert_eq!(base64(b"fo"), "Zm8=");
        assert_eq!(base64(b"foo"), "Zm9v");
        assert_eq!(base64(b"foobar"), "Zm9vYmFy");
    }

    #[test]
    fn decodes_text_encodings() {
        assert_eq!(
            decode("한글 utf8".as_bytes()).unwrap(),
            ("한글 utf8".into(), "UTF-8")
        );
        let (euc, _, _) = encoding_rs::EUC_KR.encode("한글 문서");
        assert_eq!(decode(&euc).unwrap(), ("한글 문서".into(), "EUC-KR"));
        let mut bom = vec![0xEF, 0xBB, 0xBF];
        bom.extend_from_slice(b"abc");
        assert_eq!(decode(&bom).unwrap().0, "abc");
        // truncated in the middle of a 3-byte character
        let s = "가나".as_bytes();
        assert_eq!(decode(&s[..4]).unwrap().0, "가");
        assert!(decode(&[0x7F, 0x45, 0x4C, 0x46, 0, 0, 1, 2]).is_none());
    }

    #[test]
    fn previews_files() {
        let t = tempfile::tempdir().unwrap();
        let txt = t.path().join("a.txt");
        fs::write(&txt, "hello").unwrap();
        assert!(matches!(
            preview(&txt).unwrap(),
            Preview::Text { truncated: false, .. }
        ));
        let bin = t.path().join("a.bin");
        fs::write(&bin, [0u8, 1, 2, 3, 255]).unwrap();
        match preview(&bin).unwrap() {
            Preview::Binary { hex, .. } => assert!(hex.starts_with("00000000  00 01 02 03 FF")),
            p => panic!("{p:?}"),
        }
        let png = t.path().join("a.png");
        fs::write(&png, [0x89, b'P', b'N', b'G']).unwrap();
        assert!(matches!(preview(&png).unwrap(), Preview::Image { .. }));
    }
}
