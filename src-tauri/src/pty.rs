//! Built-in terminal (Ctrl+T): a shell in a PTY, streamed to xterm.js over a Tauri Channel.
//! Same approach as rcmux-app (portable-pty; ConPTY on Windows).
use crate::error::{AppError, AppResult};
use portable_pty::{ChildKiller, CommandBuilder, MasterPty, PtySize, native_pty_system};
use serde::Serialize;
use std::collections::HashMap;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::sync::atomic::{AtomicU64, Ordering};
use tauri::ipc::{Channel, InvokeResponseBody};
use tauri::{AppHandle, Emitter};

struct Session {
    master: Box<dyn MasterPty + Send>,
    writer: Box<dyn Write + Send>,
    killer: Box<dyn ChildKiller + Send + Sync>,
}

#[derive(Default)]
pub struct Ptys {
    next: AtomicU64,
    sessions: Mutex<HashMap<u64, Session>>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Opened {
    pub id: u64,
    /// Shell that was started (shown in the panel header).
    pub shell: String,
}

fn size(cols: u16, rows: u16) -> PtySize {
    PtySize {
        rows: rows.max(2),
        cols: cols.max(10),
        pixel_width: 0,
        pixel_height: 0,
    }
}

fn find_in_path(name: &str) -> Option<PathBuf> {
    let p = Path::new(name);
    if p.is_absolute() {
        return p.is_file().then(|| p.to_path_buf());
    }
    let exts: &[&str] = if cfg!(windows) {
        &["", ".exe", ".cmd", ".bat"]
    } else {
        &[""]
    };
    std::env::split_paths(&std::env::var_os("PATH")?).find_map(|dir| {
        exts.iter()
            .map(|e| dir.join(format!("{name}{e}")))
            .find(|c| c.is_file())
    })
}

/// (program, args) candidates in order of preference. `custom` comes from settings.
fn shells(custom: Option<&str>) -> Vec<(PathBuf, Vec<&'static str>)> {
    let mut out = Vec::new();
    if let Some(c) = custom.map(str::trim).filter(|c| !c.is_empty())
        && let Some(p) = find_in_path(c)
    {
        out.push((p, vec![]));
    }
    if cfg!(windows) {
        for (n, a) in [
            ("pwsh", vec!["-NoLogo"]),
            ("powershell", vec!["-NoLogo"]),
            ("cmd", vec![]),
        ] {
            if let Some(p) = find_in_path(n) {
                out.push((p, a));
            }
        }
    } else {
        if let Some(sh) = std::env::var_os("SHELL")
            .map(PathBuf::from)
            .filter(|p| p.is_file())
        {
            out.push((sh, vec!["-l"]));
        }
        for n in ["/bin/zsh", "/bin/bash", "/bin/sh"] {
            let p = PathBuf::from(n);
            if p.is_file() && !out.iter().any(|(q, _)| q == &p) {
                out.push((p, vec!["-l"]));
            }
        }
    }
    out
}

fn command(program: &Path, args: &[&str], cwd: &Path) -> CommandBuilder {
    let mut cmd = CommandBuilder::new(program);
    cmd.args(args);
    cmd.cwd(cwd);
    cmd.env("TERM", "xterm-256color");
    cmd.env("COLORTERM", "truecolor");
    cmd.env("TERM_PROGRAM", "filetree");
    if !cfg!(windows) {
        // Apps started from Finder/Launchpad get no locale and a minimal PATH.
        if std::env::var_os("LANG").is_none() && std::env::var_os("LC_ALL").is_none() {
            cmd.env("LANG", "ko_KR.UTF-8");
        }
        let path = std::env::var("PATH").unwrap_or_default();
        let mut parts: Vec<&str> = path.split(':').filter(|s| !s.is_empty()).collect();
        for extra in [
            "/opt/homebrew/bin",
            "/usr/local/bin",
            "/usr/bin",
            "/bin",
            "/usr/sbin",
            "/sbin",
        ] {
            if !parts.contains(&extra) {
                parts.push(extra);
            }
        }
        cmd.env("PATH", parts.join(":"));
    }
    cmd
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct Exited {
    id: u64,
}

impl Ptys {
    pub fn open(
        &self,
        app: AppHandle,
        cwd: &Path,
        shell: Option<&str>,
        cols: u16,
        rows: u16,
        on_data: Channel<InvokeResponseBody>,
    ) -> AppResult<Opened> {
        if !cwd.is_dir() {
            return Err(AppError::new(
                "터미널을 열 폴더가 없습니다.",
                cwd.display().to_string(),
            ));
        }
        let pair = native_pty_system()
            .openpty(size(cols, rows))
            .map_err(|e| AppError::new("터미널(PTY)을 만들지 못했습니다.", e.to_string()))?;
        let candidates = shells(shell);
        let mut last_err = String::from("no shell found");
        let mut started = None;
        for (prog, args) in &candidates {
            match pair.slave.spawn_command(command(prog, args, cwd)) {
                Ok(child) => {
                    started = Some((child, prog.clone()));
                    break;
                }
                Err(e) => last_err = format!("{}: {e}", prog.display()),
            }
        }
        let Some((mut child, prog)) = started else {
            return Err(AppError::new("실행할 수 있는 셸을 찾지 못했습니다.", last_err));
        };
        drop(pair.slave);
        let fail = |e: String| AppError::new("터미널 연결에 실패했습니다.", e);
        let mut reader = pair.master.try_clone_reader().map_err(|e| fail(e.to_string()))?;
        let writer = pair.master.take_writer().map_err(|e| fail(e.to_string()))?;
        let killer = child.clone_killer();
        let id = self.next.fetch_add(1, Ordering::Relaxed) + 1;
        self.sessions.lock().unwrap().insert(
            id,
            Session {
                master: pair.master,
                writer,
                killer,
            },
        );

        std::thread::spawn(move || {
            let mut buf = vec![0u8; 64 * 1024];
            loop {
                match reader.read(&mut buf) {
                    Ok(0) | Err(_) => break,
                    Ok(n) => {
                        if on_data.send(InvokeResponseBody::Raw(buf[..n].to_vec())).is_err() {
                            break;
                        }
                    }
                }
            }
            let _ = child.wait();
            let _ = app.emit("pty-exit", Exited { id });
        });
        let shell = prog
            .file_name()
            .map(|n| n.to_string_lossy().into_owned())
            .unwrap_or_default();
        Ok(Opened { id, shell })
    }

    pub fn write(&self, id: u64, data: &[u8]) -> AppResult<()> {
        let mut map = self.sessions.lock().unwrap();
        let s = map
            .get_mut(&id)
            .ok_or_else(|| AppError::new("터미널이 종료되었습니다.", id.to_string()))?;
        s.writer
            .write_all(data)
            .and_then(|_| s.writer.flush())
            .map_err(|e| AppError::new("터미널에 입력하지 못했습니다.", e.to_string()))
    }

    pub fn resize(&self, id: u64, cols: u16, rows: u16) -> AppResult<()> {
        if let Some(s) = self.sessions.lock().unwrap().get(&id) {
            s.master
                .resize(size(cols, rows))
                .map_err(|e| AppError::new("터미널 크기를 바꾸지 못했습니다.", e.to_string()))?;
        }
        Ok(())
    }

    pub fn close(&self, id: u64) {
        if let Some(mut s) = self.sessions.lock().unwrap().remove(&id) {
            let _ = s.killer.kill();
        }
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn has_a_shell() {
        assert!(!super::shells(None).is_empty());
        // unknown custom shell is skipped, defaults remain
        assert!(!super::shells(Some("no-such-shell-xyz")).is_empty());
    }

    /// Start the default shell in a folder through a real PTY and check it runs there.
    #[cfg(unix)]
    #[test]
    fn shell_starts_in_cwd() {
        use std::io::Read;
        let t = tempfile::tempdir().unwrap();
        let dir = std::fs::canonicalize(t.path()).unwrap();
        let pair = super::native_pty_system().openpty(super::size(80, 24)).unwrap();
        let (prog, _) = super::shells(None)
            .into_iter()
            .find(|(p, _)| p.ends_with("sh"))
            .unwrap();
        let mut cmd = super::command(&prog, &[], &dir);
        cmd.args(["-c", "pwd; echo done-marker"]);
        let mut child = pair.slave.spawn_command(cmd).unwrap();
        drop(pair.slave);
        let mut r = pair.master.try_clone_reader().unwrap();
        let mut out = String::new();
        let mut buf = [0u8; 4096];
        while !out.contains("done-marker") {
            let n = r.read(&mut buf).unwrap_or(0);
            if n == 0 {
                break;
            }
            out.push_str(&String::from_utf8_lossy(&buf[..n]));
        }
        child.wait().unwrap();
        assert!(out.contains(&dir.display().to_string()), "{out}");
    }
}
