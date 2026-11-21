//! "시스템 도구" menu: well-known OS admin tools (control panel, network, disk management…).
//!
//! The UI only sends a tool **id**; what gets executed is fixed here (whitelist), so a page in
//! the webview can never run an arbitrary command through this.
use crate::error::{AppError, AppResult};
use serde::Serialize;

#[derive(Debug, Clone, Copy)]
#[allow(dead_code)] // each OS uses only some variants
enum Launch {
    /// Windows: `cmd /C start "" <args…>` (ShellExecute: resolves .msc/.cpl/ms-settings:, shows UAC when needed).
    Start(&'static [&'static str]),
    /// macOS: `open -b <bundle id>`.
    Bundle(&'static str),
    /// macOS: `open <url>` (x-apple.systempreferences:…).
    Url(&'static str),
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Tool {
    pub id: &'static str,
    pub group: &'static str,
    pub label: &'static str,
    /// Command / location shown as a hint (e.g. "diskmgmt.msc").
    pub detail: &'static str,
    /// OS shortcut to open it without this app ("" = none).
    pub shortcut: &'static str,
    #[serde(skip)]
    launch: Launch,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Shortcut {
    pub keys: &'static str,
    pub label: &'static str,
}

macro_rules! tool {
    ($id:expr, $group:expr, $label:expr, $detail:expr, $shortcut:expr, $launch:expr) => {
        Tool {
            id: $id,
            group: $group,
            label: $label,
            detail: $detail,
            shortcut: $shortcut,
            launch: $launch,
        }
    };
}

#[cfg(windows)]
pub fn tools() -> Vec<Tool> {
    use Launch::Start as S;
    vec![
        tool!(
            "settings",
            "기본",
            "Windows 설정",
            "ms-settings:",
            "Win+I",
            S(&["ms-settings:"])
        ),
        tool!(
            "control",
            "기본",
            "제어판",
            "control",
            "Win+R → control",
            S(&["control"])
        ),
        tool!(
            "explorer",
            "기본",
            "파일 탐색기",
            "explorer",
            "Win+E",
            S(&["explorer"])
        ),
        tool!(
            "appwiz",
            "기본",
            "프로그램 추가/제거",
            "appwiz.cpl",
            "Win+X → F",
            S(&["appwiz.cpl"])
        ),
        tool!(
            "sysdm",
            "기본",
            "시스템 속성 (고급)",
            "SystemPropertiesAdvanced",
            "Win+Pause",
            S(&["SystemPropertiesAdvanced.exe"])
        ),
        tool!(
            "envvars",
            "기본",
            "환경 변수",
            "sysdm.cpl,EditEnvironmentVariables",
            "",
            S(&["rundll32.exe", "sysdm.cpl,EditEnvironmentVariables"])
        ),
        tool!(
            "power",
            "기본",
            "전원 옵션",
            "powercfg.cpl",
            "Win+X → O",
            S(&["powercfg.cpl"])
        ),
        tool!(
            "ncpa",
            "네트워크",
            "네트워크 연결 (어댑터)",
            "ncpa.cpl",
            "Win+R → ncpa.cpl",
            S(&["ncpa.cpl"])
        ),
        tool!(
            "netsettings",
            "네트워크",
            "네트워크 및 인터넷 설정",
            "ms-settings:network",
            "Win+X → W",
            S(&["ms-settings:network"])
        ),
        tool!(
            "firewall",
            "네트워크",
            "고급 보안 Windows 방화벽",
            "wf.msc",
            "",
            S(&["wf.msc"])
        ),
        tool!(
            "mstsc",
            "네트워크",
            "원격 데스크톱 연결",
            "mstsc",
            "Win+R → mstsc",
            S(&["mstsc.exe"])
        ),
        tool!(
            "taskmgr",
            "시스템 관리",
            "작업 관리자",
            "taskmgr",
            "Ctrl+Shift+Esc",
            S(&["taskmgr.exe"])
        ),
        tool!(
            "compmgmt",
            "시스템 관리",
            "컴퓨터 관리",
            "compmgmt.msc",
            "Win+X → G",
            S(&["compmgmt.msc"])
        ),
        tool!(
            "devmgmt",
            "시스템 관리",
            "장치 관리자",
            "devmgmt.msc",
            "Win+X → M",
            S(&["devmgmt.msc"])
        ),
        tool!(
            "services",
            "시스템 관리",
            "서비스",
            "services.msc",
            "Win+R → services.msc",
            S(&["services.msc"])
        ),
        tool!(
            "eventvwr",
            "시스템 관리",
            "이벤트 뷰어",
            "eventvwr.msc",
            "Win+X → V",
            S(&["eventvwr.msc"])
        ),
        tool!(
            "taskschd",
            "시스템 관리",
            "작업 스케줄러",
            "taskschd.msc",
            "",
            S(&["taskschd.msc"])
        ),
        tool!(
            "resmon",
            "시스템 관리",
            "리소스 모니터",
            "resmon",
            "",
            S(&["resmon.exe"])
        ),
        tool!(
            "msinfo",
            "시스템 관리",
            "시스템 정보",
            "msinfo32",
            "Win+R → msinfo32",
            S(&["msinfo32.exe"])
        ),
        tool!(
            "netplwiz",
            "시스템 관리",
            "사용자 계정",
            "netplwiz",
            "",
            S(&["netplwiz.exe"])
        ),
        tool!(
            "lusrmgr",
            "시스템 관리",
            "로컬 사용자 및 그룹",
            "lusrmgr.msc (Pro 이상)",
            "",
            S(&["lusrmgr.msc"])
        ),
        tool!(
            "gpedit",
            "시스템 관리",
            "로컬 그룹 정책 편집기",
            "gpedit.msc (Pro 이상)",
            "",
            S(&["gpedit.msc"])
        ),
        tool!(
            "regedit",
            "시스템 관리",
            "레지스트리 편집기",
            "regedit",
            "Win+R → regedit",
            S(&["regedit.exe"])
        ),
        tool!(
            "diskmgmt",
            "디스크",
            "디스크 관리",
            "diskmgmt.msc",
            "Win+X → K",
            S(&["diskmgmt.msc"])
        ),
        tool!(
            "cleanmgr",
            "디스크",
            "디스크 정리",
            "cleanmgr",
            "",
            S(&["cleanmgr.exe"])
        ),
        tool!(
            "dfrgui",
            "디스크",
            "드라이브 최적화",
            "dfrgui",
            "",
            S(&["dfrgui.exe"])
        ),
        tool!(
            "storage",
            "디스크",
            "저장소 설정",
            "ms-settings:storagesense",
            "",
            S(&["ms-settings:storagesense"])
        ),
        tool!(
            "cmd",
            "콘솔",
            "명령 프롬프트",
            "cmd",
            "Win+R → cmd",
            S(&["cmd.exe"])
        ),
        tool!(
            "powershell",
            "콘솔",
            "PowerShell",
            "powershell",
            "Win+X → I",
            S(&["powershell.exe"])
        ),
        tool!("wt", "콘솔", "Windows 터미널", "wt", "", S(&["wt.exe"])),
    ]
}

#[cfg(target_os = "macos")]
pub fn tools() -> Vec<Tool> {
    use Launch::{Bundle as B, Url as U};
    vec![
        tool!(
            "settings",
            "기본",
            "시스템 설정",
            "System Settings",
            "",
            B("com.apple.systempreferences")
        ),
        tool!(
            "finder",
            "기본",
            "Finder",
            "Finder",
            "⌥⌘Space",
            B("com.apple.finder")
        ),
        tool!(
            "about",
            "기본",
            "이 Mac에 관하여",
            "일반 › 정보",
            "",
            U("x-apple.systempreferences:com.apple.SystemProfiler.AboutExtension")
        ),
        tool!(
            "software-update",
            "기본",
            "소프트웨어 업데이트",
            "일반 › 소프트웨어 업데이트",
            "",
            U("x-apple.systempreferences:com.apple.Software-Update-Settings.extension")
        ),
        tool!(
            "login-items",
            "기본",
            "로그인 항목 및 확장 프로그램",
            "일반 › 로그인 항목",
            "",
            U("x-apple.systempreferences:com.apple.LoginItems-Settings.extension")
        ),
        tool!(
            "privacy",
            "기본",
            "개인정보 보호 및 보안",
            "개인정보 보호 및 보안",
            "",
            U("x-apple.systempreferences:com.apple.settings.PrivacySecurity.extension")
        ),
        tool!(
            "keyboard",
            "기본",
            "키보드 (단축키 설정)",
            "키보드",
            "",
            U("x-apple.systempreferences:com.apple.Keyboard-Settings.extension")
        ),
        tool!(
            "displays",
            "기본",
            "디스플레이",
            "디스플레이",
            "",
            U("x-apple.systempreferences:com.apple.Displays-Settings.extension")
        ),
        tool!(
            "network",
            "네트워크",
            "네트워크",
            "네트워크 (방화벽 포함)",
            "",
            U("x-apple.systempreferences:com.apple.Network-Settings.extension")
        ),
        tool!(
            "wifi",
            "네트워크",
            "Wi-Fi",
            "Wi-Fi",
            "",
            U("x-apple.systempreferences:com.apple.wifi-settings-extension")
        ),
        tool!(
            "vpn",
            "네트워크",
            "VPN",
            "VPN",
            "",
            U("x-apple.systempreferences:com.apple.NetworkExtensionSettingsUI.NESettingsUIExtension")
        ),
        tool!(
            "sharing",
            "네트워크",
            "공유 (원격 로그인·파일 공유)",
            "일반 › 공유",
            "",
            U("x-apple.systempreferences:com.apple.Sharing-Settings.extension")
        ),
        tool!(
            "bluetooth",
            "네트워크",
            "Bluetooth",
            "Bluetooth",
            "",
            U("x-apple.systempreferences:com.apple.BluetoothSettings")
        ),
        tool!(
            "screen-sharing",
            "네트워크",
            "화면 공유",
            "Screen Sharing",
            "",
            B("com.apple.ScreenSharing")
        ),
        tool!(
            "activity",
            "시스템 관리",
            "활성 상태 보기",
            "Activity Monitor (작업 관리자)",
            "⌘Space → 활성",
            B("com.apple.ActivityMonitor")
        ),
        tool!(
            "console",
            "시스템 관리",
            "콘솔 (로그)",
            "Console",
            "",
            B("com.apple.Console")
        ),
        tool!(
            "sysinfo",
            "시스템 관리",
            "시스템 정보",
            "System Information",
            "⌥ + 애플 메뉴",
            B("com.apple.SystemProfiler")
        ),
        tool!(
            "users",
            "시스템 관리",
            "사용자 및 그룹",
            "사용자 및 그룹",
            "",
            U("x-apple.systempreferences:com.apple.Users-Groups-Settings.extension")
        ),
        tool!(
            "keychain",
            "시스템 관리",
            "키체인 접근",
            "Keychain Access",
            "",
            B("com.apple.keychainaccess")
        ),
        tool!(
            "passwords",
            "시스템 관리",
            "암호",
            "Passwords",
            "",
            B("com.apple.Passwords")
        ),
        tool!(
            "diskutil",
            "디스크",
            "디스크 유틸리티",
            "Disk Utility",
            "",
            B("com.apple.DiskUtility")
        ),
        tool!(
            "storage",
            "디스크",
            "저장 공간",
            "일반 › 저장 공간",
            "",
            U("x-apple.systempreferences:com.apple.settings.Storage")
        ),
        tool!(
            "startup-disk",
            "디스크",
            "시동 디스크",
            "일반 › 시동 디스크",
            "",
            U("x-apple.systempreferences:com.apple.Startup-Disk-Settings.extension")
        ),
        tool!(
            "timemachine",
            "디스크",
            "Time Machine",
            "Time Machine",
            "",
            B("com.apple.backup.launcher")
        ),
        tool!(
            "terminal",
            "콘솔",
            "터미널",
            "Terminal",
            "",
            B("com.apple.Terminal")
        ),
        tool!(
            "script-editor",
            "콘솔",
            "스크립트 편집기",
            "Script Editor",
            "",
            B("com.apple.ScriptEditor2")
        ),
        tool!(
            "screenshot",
            "콘솔",
            "스크린샷",
            "Screenshot",
            "⇧⌘5",
            B("com.apple.screenshot.launcher")
        ),
    ]
}

#[cfg(all(unix, not(target_os = "macos")))]
pub fn tools() -> Vec<Tool> {
    Vec::new()
}

/// OS-wide shortcuts (shown for reference; they're handled by the OS, not this app).
pub fn shortcuts() -> Vec<Shortcut> {
    let s = |keys, label| Shortcut { keys, label };
    if cfg!(windows) {
        vec![
            s("Win+E", "파일 탐색기"),
            s("Win+R", "실행 대화상자"),
            s("Win+X", "빠른 링크 메뉴 (관리 도구)"),
            s("Win+I", "설정"),
            s("Ctrl+Shift+Esc", "작업 관리자"),
            s("Ctrl+Alt+Del", "보안 화면"),
            s("Win+L", "화면 잠금"),
            s("Win+D", "바탕 화면 보기"),
            s("Win+Tab", "작업 보기 / 가상 데스크톱"),
            s("Alt+Tab", "앱 전환"),
            s("Win+Shift+S", "화면 캡처"),
            s("Win+V", "클립보드 기록"),
            s("Win+.", "이모지 / 특수 문자"),
            s("Win+Pause", "시스템 정보"),
            s("Win+Ctrl+D / F4", "가상 데스크톱 추가 / 닫기"),
        ]
    } else if cfg!(target_os = "macos") {
        vec![
            s("⌘Space", "Spotlight 검색"),
            s("⌥⌘Space", "Finder 검색 창"),
            s("⌘Tab", "앱 전환"),
            s("⌥⌘Esc", "응용 프로그램 강제 종료"),
            s("⌃⌘Q", "화면 잠금"),
            s("⇧⌘3 / ⇧⌘4 / ⇧⌘5", "화면 캡처 (전체 / 영역 / 도구)"),
            s("⌃↑ / ⌃↓", "Mission Control / 앱 윈도우"),
            s("⌘H / ⌥⌘H", "앱 가리기 / 다른 앱 가리기"),
            s("⌘Q", "앱 종료"),
            s("⇧⌘. (Finder)", "숨김 파일 보기"),
            s("⇧⌘G (Finder)", "폴더로 이동"),
            s("⌃⌘Space", "이모지 / 특수 문자"),
            s("⌃Space", "입력 소스 전환"),
        ]
    } else {
        Vec::new()
    }
}

pub fn launch(id: &str) -> AppResult<()> {
    let tool = tools()
        .into_iter()
        .find(|t| t.id == id)
        .ok_or_else(|| AppError::new("알 수 없는 시스템 도구입니다.", id.to_string()))?;
    run(&tool).map_err(|e| AppError::new(format!("'{}'을(를) 실행하지 못했습니다.", tool.label), e))
}

#[cfg(windows)]
fn run(t: &Tool) -> Result<(), String> {
    use std::os::windows::process::CommandExt;
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    let Launch::Start(args) = t.launch else {
        return Err("unsupported launch".into());
    };
    std::process::Command::new("cmd.exe")
        .args(["/C", "start", ""])
        .args(args)
        .creation_flags(CREATE_NO_WINDOW)
        .spawn()
        .map(|_| ())
        .map_err(|e| e.to_string())
}

#[cfg(target_os = "macos")]
fn run(t: &Tool) -> Result<(), String> {
    let mut cmd = std::process::Command::new("open");
    match t.launch {
        Launch::Bundle(b) => cmd.args(["-b", b]),
        Launch::Url(u) => cmd.arg(u),
        Launch::Start(_) => return Err("unsupported launch".into()),
    };
    let out = cmd.output().map_err(|e| e.to_string())?;
    if out.status.success() {
        Ok(())
    } else {
        Err(String::from_utf8_lossy(&out.stderr).trim().to_string())
    }
}

#[cfg(all(unix, not(target_os = "macos")))]
fn run(_t: &Tool) -> Result<(), String> {
    Err("이 OS에서는 지원하지 않습니다.".into())
}

#[cfg(test)]
mod tests {
    #[test]
    fn ids_are_unique_and_unknown_is_rejected() {
        let ts = super::tools();
        let mut ids: Vec<_> = ts.iter().map(|t| t.id).collect();
        ids.sort();
        ids.dedup();
        assert_eq!(ids.len(), ts.len());
        assert!(super::launch("rm -rf /").is_err());
    }
}
