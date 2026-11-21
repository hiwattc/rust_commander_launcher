use serde::Serialize;
use std::io;
use std::path::Path;

/// Error sent to the UI: a Korean message for the user and a technical detail for logs.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AppError {
    pub user_message: String,
    pub detail: String,
}

pub type AppResult<T> = Result<T, AppError>;

impl AppError {
    pub fn new(user_message: impl Into<String>, detail: impl Into<String>) -> Self {
        Self {
            user_message: user_message.into(),
            detail: detail.into(),
        }
    }

    pub fn user(msg: impl Into<String>) -> Self {
        let m = msg.into();
        Self {
            detail: m.clone(),
            user_message: m,
        }
    }

    /// io error on a specific path, translated to a readable Korean message.
    pub fn io(err: &io::Error, path: &Path) -> Self {
        let p = path.display();
        let what = match err.kind() {
            io::ErrorKind::NotFound => "찾을 수 없습니다",
            io::ErrorKind::PermissionDenied => "접근 권한이 없습니다",
            io::ErrorKind::AlreadyExists => "같은 이름이 이미 있습니다",
            io::ErrorKind::DirectoryNotEmpty => "폴더가 비어 있지 않습니다",
            io::ErrorKind::NotADirectory => "폴더가 아닙니다",
            io::ErrorKind::IsADirectory => "폴더입니다",
            io::ErrorKind::StorageFull => "디스크 공간이 부족합니다",
            io::ErrorKind::ReadOnlyFilesystem => "읽기 전용 위치입니다",
            io::ErrorKind::InvalidFilename => "올바르지 않은 이름입니다",
            io::ErrorKind::ResourceBusy => "다른 프로그램이 사용 중입니다",
            _ => "작업에 실패했습니다",
        };
        Self {
            user_message: format!("{p}: {what}"),
            detail: format!("{p}: {err}"),
        }
    }
}

impl std::fmt::Display for AppError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{} ({})", self.user_message, self.detail)
    }
}

/// `result.ctx(path)?` — attach the path to an io error.
pub trait IoCtx<T> {
    fn ctx(self, path: &Path) -> AppResult<T>;
}

impl<T> IoCtx<T> for io::Result<T> {
    fn ctx(self, path: &Path) -> AppResult<T> {
        self.map_err(|e| AppError::io(&e, path))
    }
}
