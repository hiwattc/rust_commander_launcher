//! Open a terminal window in a folder.
//!
//! `program` (from settings) overrides the default:
//! - macOS: an app name for `open -a` ("iTerm", "Warp", "termtree" …), default "Terminal".
//! - Windows / Linux: an executable started with the folder as its working directory.
use crate::error::{AppError, AppResult};
use std::path::Path;
use std::process::{Command, Stdio};

#[cfg_attr(target_os = "macos", allow(dead_code))]
fn spawn(cmd: &mut Command) -> std::io::Result<()> {
    cmd.stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .map(|_| ())
}

fn fail(e: std::io::Error, what: &str) -> AppError {
    AppError::new(format!("터미널을 열지 못했습니다: {what}"), e.to_string())
}

pub fn open(dir: &Path, program: Option<&str>) -> AppResult<()> {
    if !dir.is_dir() {
        return Err(AppError::new("폴더가 아닙니다.", dir.display().to_string()));
    }
    let program = program.map(str::trim).filter(|p| !p.is_empty());
    open_os(dir, program)
}

#[cfg(target_os = "macos")]
fn open_os(dir: &Path, program: Option<&str>) -> AppResult<()> {
    let app = program.unwrap_or("Terminal");
    let status = Command::new("open")
        .args(["-a", app])
        .arg(dir)
        .status()
        .map_err(|e| fail(e, app))?;
    if status.success() {
        Ok(())
    } else {
        Err(AppError::new(
            format!("터미널 앱 '{app}'을(를) 찾지 못했습니다. 설정에서 터미널 프로그램을 확인하세요."),
            format!("open -a {app} exited with {status}"),
        ))
    }
}

#[cfg(windows)]
fn open_os(dir: &Path, program: Option<&str>) -> AppResult<()> {
    use std::os::windows::process::CommandExt;
    const CREATE_NEW_CONSOLE: u32 = 0x0000_0010;
    if let Some(p) = program {
        return spawn(
            Command::new(p)
                .current_dir(dir)
                .creation_flags(CREATE_NEW_CONSOLE),
        )
        .map_err(|e| fail(e, p));
    }
    // Windows Terminal when installed, otherwise a plain cmd console.
    if spawn(Command::new("wt.exe").arg("-d").arg(dir)).is_ok() {
        return Ok(());
    }
    spawn(
        Command::new("cmd.exe")
            .current_dir(dir)
            .creation_flags(CREATE_NEW_CONSOLE),
    )
    .map_err(|e| fail(e, "cmd.exe"))
}

#[cfg(all(unix, not(target_os = "macos")))]
fn open_os(dir: &Path, program: Option<&str>) -> AppResult<()> {
    if let Some(p) = program {
        return spawn(Command::new(p).current_dir(dir)).map_err(|e| fail(e, p));
    }
    let candidates: [(&str, &[&str]); 5] = [
        ("x-terminal-emulator", &[]),
        ("gnome-terminal", &[]),
        ("konsole", &[]),
        ("xfce4-terminal", &[]),
        ("xterm", &[]),
    ];
    for (bin, args) in candidates {
        if spawn(Command::new(bin).args(args).current_dir(dir)).is_ok() {
            return Ok(());
        }
    }
    Err(AppError::user(
        "사용할 수 있는 터미널을 찾지 못했습니다. 설정에서 터미널 프로그램을 지정하세요.",
    ))
}

#[cfg(test)]
mod tests {
    #[test]
    fn rejects_non_folder() {
        let t = tempfile::tempdir().unwrap();
        let f = t.path().join("a.txt");
        std::fs::write(&f, "").unwrap();
        assert!(super::open(&f, None).is_err());
    }
}
