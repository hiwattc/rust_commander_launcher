//! Settings JSON in the app config folder. The UI owns the schema; this only stores it.
use crate::error::{AppError, AppResult, IoCtx};
use std::fs;
use std::path::{Path, PathBuf};

pub fn file(config_dir: &Path) -> PathBuf {
    config_dir.join("settings.json")
}

pub fn load(config_dir: &Path) -> Option<serde_json::Value> {
    let s = fs::read_to_string(file(config_dir)).ok()?;
    serde_json::from_str(&s).ok()
}

/// Atomic write: temp file then rename, so a crash never leaves half a file.
pub fn save(config_dir: &Path, value: &serde_json::Value) -> AppResult<()> {
    fs::create_dir_all(config_dir).ctx(config_dir)?;
    let target = file(config_dir);
    let tmp = config_dir.join("settings.json.tmp");
    let text = serde_json::to_string_pretty(value)
        .map_err(|e| AppError::new("설정을 저장하지 못했습니다.", e.to_string()))?;
    fs::write(&tmp, text).ctx(&tmp)?;
    fs::rename(&tmp, &target).ctx(&target)
}

#[cfg(test)]
mod tests {
    #[test]
    fn roundtrip() {
        let t = tempfile::tempdir().unwrap();
        let dir = t.path().join("cfg");
        assert!(super::load(&dir).is_none());
        let v = serde_json::json!({"theme": "nord", "fontSize": 14});
        super::save(&dir, &v).unwrap();
        assert_eq!(super::load(&dir).unwrap(), v);
    }
}
