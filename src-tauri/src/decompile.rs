//! Java decompiler: runs the bundled Vineflower (resources/vineflower.jar, Apache-2.0) on a jar /
//! war / ear / zip / class with an installed Java 17+ and keeps the sources in the app cache, so
//! opening the same file again (or comparing it) is instant.
//!
//! Output is kept clean by default (no decompiler comments, no bytecode / exception dumps). The
//! "pure" variant used for comparisons also drops build-noise files (manifest, pom.properties, …)
//! so only real source / resource differences show up.
use crate::error::{AppError, AppResult};
use serde::{Deserialize, Serialize};
use std::collections::hash_map::DefaultHasher;
use std::fs;
use std::hash::{Hash, Hasher};
use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, UNIX_EPOCH};

pub const VINEFLOWER: &str = "1.12.0";
/// Vineflower 1.12 is compiled for Java 17.
const MIN_JAVA: u32 = 17;

#[derive(Debug, Clone, Deserialize, Default, Hash)]
#[serde(rename_all = "camelCase", default)]
pub struct Options {
    /// Notes the decompiler adds about odd bytecode ("// $VF: …").
    pub comments: bool,
    /// Bytecode / exception text inside methods that failed to decompile.
    pub error_dump: bool,
    /// For comparisons: no comments at all, build-noise files removed.
    pub pure: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct JavaInfo {
    pub path: String,
    pub version: u32,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Output {
    /// Folder with the sources (same layout as the archive).
    pub dir: String,
    /// Single .class input: the .java file.
    pub main: Option<String>,
    pub cached: bool,
}

#[derive(Default)]
pub struct Ctx {
    /// Classes read from the input.
    pub loaded: AtomicU64,
    /// Classes written.
    pub done: AtomicU64,
}

pub fn is_input(path: &Path) -> bool {
    matches!(
        path.extension()
            .and_then(|e| e.to_str())
            .map(|e| e.to_ascii_lowercase())
            .as_deref(),
        Some("jar" | "war" | "ear" | "class" | "zip")
    )
}

fn command(program: &Path) -> Command {
    #[allow(unused_mut)]
    let mut c = Command::new(program);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        c.creation_flags(CREATE_NO_WINDOW);
    }
    c
}

/// Major version from `java -version` output: `version "1.8.0_392"` → 8, `"17.0.2"` → 17.
pub fn parse_version(out: &str) -> Option<u32> {
    let start = out.find("version \"")? + 9;
    let v = &out[start..];
    let v = &v[..v.find('"')?];
    let mut parts = v.split(['.', '-', '+', '_']);
    let first: u32 = parts.next()?.parse().ok()?;
    if first == 1 {
        parts.next()?.parse().ok()
    } else {
        Some(first)
    }
}

fn version_of(java: &Path) -> Option<u32> {
    let out = command(java).arg("-version").stdin(Stdio::null()).output().ok()?;
    parse_version(&String::from_utf8_lossy(&out.stderr))
        .or_else(|| parse_version(&String::from_utf8_lossy(&out.stdout)))
}

fn exe() -> &'static str {
    if cfg!(windows) { "java.exe" } else { "java" }
}

/// `…/bin/java` given a java executable or a JDK / JRE home folder.
fn normalize(p: &Path) -> PathBuf {
    if p.is_dir() {
        let bin = p.join("bin").join(exe());
        if bin.is_file() {
            return bin;
        }
        let mac = p.join("Contents/Home/bin").join(exe());
        if mac.is_file() {
            return mac;
        }
    }
    p.to_path_buf()
}

/// JDK homes under `dir` (one level), e.g. C:\Program Files\Java\jdk-21.
fn homes_in(dir: &Path, out: &mut Vec<PathBuf>) {
    let Ok(rd) = fs::read_dir(dir) else { return };
    let mut v: Vec<PathBuf> = rd.flatten().map(|e| e.path()).collect();
    // Newest first (jdk-21 before jdk-17).
    v.sort();
    v.reverse();
    for p in v {
        let j = normalize(&p);
        if j.is_file() {
            out.push(j);
        }
    }
}

fn candidates(custom: &str) -> Vec<PathBuf> {
    let mut c = Vec::new();
    let custom = custom.trim();
    if !custom.is_empty() {
        c.push(normalize(Path::new(custom)));
        return c;
    }
    if let Some(h) = std::env::var_os("JAVA_HOME") {
        c.push(normalize(Path::new(&h)));
    }
    #[cfg(target_os = "macos")]
    if let Ok(o) = command(Path::new("/usr/libexec/java_home"))
        .args(["-v", "17+"])
        .stderr(Stdio::null())
        .output()
        && o.status.success()
    {
        let home = String::from_utf8_lossy(&o.stdout).trim().to_string();
        if !home.is_empty() {
            c.push(normalize(Path::new(&home)));
        }
    }
    if let Some(path) = std::env::var_os("PATH") {
        for d in std::env::split_paths(&path) {
            // macOS /usr/bin/java is a stub that pops up "install Java" when no JDK exists.
            if cfg!(target_os = "macos") && d == Path::new("/usr/bin") {
                continue;
            }
            let j = d.join(exe());
            if j.is_file() {
                c.push(j);
            }
        }
    }
    let home = dirs::home_dir().unwrap_or_default();
    let mut roots: Vec<PathBuf> = vec![home.join(".jdks"), home.join(".sdkman/candidates/java")];
    if cfg!(target_os = "macos") {
        for p in ["/opt/homebrew/opt", "/usr/local/opt"] {
            if let Ok(rd) = fs::read_dir(p) {
                for e in rd.flatten() {
                    if e.file_name().to_string_lossy().starts_with("openjdk") {
                        c.push(normalize(&e.path().join("libexec/openjdk.jdk")));
                        c.push(e.path().join("bin/java"));
                    }
                }
            }
        }
        roots.push("/Library/Java/JavaVirtualMachines".into());
        roots.push(home.join("Library/Java/JavaVirtualMachines"));
    }
    if cfg!(windows) {
        for base in [
            std::env::var_os("ProgramFiles"),
            std::env::var_os("ProgramW6432"),
            std::env::var_os("LOCALAPPDATA").map(|l| Path::new(&l).join("Programs").into_os_string()),
        ]
        .into_iter()
        .flatten()
        {
            for vendor in [
                "Java",
                "Eclipse Adoptium",
                "Microsoft",
                "Zulu",
                "Amazon Corretto",
                "BellSoft",
                "Semeru",
                "OpenJDK",
            ] {
                roots.push(Path::new(&base).join(vendor));
            }
        }
    }
    for r in roots {
        homes_in(&r, &mut c);
    }
    let mut seen = std::collections::HashSet::new();
    c.retain(|p| p.is_file() && seen.insert(p.clone()));
    c
}

static FOUND: Mutex<Option<(String, JavaInfo)>> = Mutex::new(None);

/// First Java 17+ (the configured one when set). Cached per setting.
pub fn find_java(custom: &str) -> AppResult<JavaInfo> {
    if let Some((k, j)) = FOUND.lock().unwrap().as_ref()
        && k == custom
        && Path::new(&j.path).is_file()
    {
        return Ok(j.clone());
    }
    let mut old = Vec::new();
    for p in candidates(custom) {
        match version_of(&p) {
            Some(v) if v >= MIN_JAVA => {
                let info = JavaInfo {
                    path: p.to_string_lossy().into_owned(),
                    version: v,
                };
                *FOUND.lock().unwrap() = Some((custom.to_string(), info.clone()));
                return Ok(info);
            }
            Some(v) => old.push(format!("{} (Java {v})", p.display())),
            None => {}
        }
    }
    let found = if old.is_empty() {
        String::new()
    } else {
        format!(" 찾은 Java는 버전이 낮습니다: {}.", old.join(", "))
    };
    Err(AppError::new(
        format!(
            "디컴파일하려면 Java {MIN_JAVA} 이상이 필요합니다.{found} Java(예: Eclipse Temurin 21)를 설치하거나 설정 › Java 경로에 지정하세요."
        ),
        if custom.trim().is_empty() {
            "자동 검색".to_string()
        } else {
            custom.to_string()
        },
    ))
}

fn args(o: &Options) -> Vec<String> {
    let b = |name: &str, on: bool| format!("--{name}={on}");
    let mut a = vec![
        "--folder".to_string(),
        "--log-level=info".to_string(),
        "--indent-string=    ".to_string(),
        "--banner=".to_string(),
        b("decompiler-comments", o.comments && !o.pure),
        b("dump-bytecode-on-error", o.error_dump && !o.pure),
        b("dump-exception-on-error", o.error_dump && !o.pure),
        b("sourcefile-comments", false),
        b("bytecode-source-mapping", false),
        b("dump-code-lines", false),
    ];
    if o.pure {
        // Same text for the same code: no wall-clock dependent notes.
        a.push("--error-message=".into());
    }
    a
}

/// Files that change with every build (timestamps, signatures) and hide real differences.
fn build_noise(rel: &str) -> bool {
    let r = rel.replace('\\', "/");
    let name = r.rsplit('/').next().unwrap_or("");
    let up = name.to_ascii_uppercase();
    r.starts_with("META-INF/")
        && (up == "MANIFEST.MF"
            || up == "INDEX.LIST"
            || name == "pom.properties"
            || name == "build-info.properties"
            || up.ends_with(".SF")
            || up.ends_with(".RSA")
            || up.ends_with(".DSA")
            || up.ends_with(".EC"))
}

fn remove_noise(dir: &Path) {
    for e in walkdir::WalkDir::new(dir).into_iter().flatten() {
        if e.file_type().is_file()
            && let Ok(rel) = e.path().strip_prefix(dir)
            && build_noise(&rel.to_string_lossy())
        {
            let _ = fs::remove_file(e.path());
        }
    }
}

/// Cache folder for this input + options (changes when the file changes).
pub fn out_dir(cache: &Path, input: &Path, o: &Options) -> AppResult<PathBuf> {
    let md = fs::metadata(input).map_err(|e| AppError::io(&e, input))?;
    let mut h = DefaultHasher::new();
    fs::canonicalize(input)
        .unwrap_or_else(|_| input.to_path_buf())
        .hash(&mut h);
    md.len().hash(&mut h);
    md.modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_nanos())
        .hash(&mut h);
    VINEFLOWER.hash(&mut h);
    o.hash(&mut h);
    let stem = input
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_default();
    Ok(cache.join(format!("{stem}-{:016x}", h.finish())))
}

const DONE: &str = ".filetree-done";

fn main_java(input: &Path, out: &Path) -> Option<String> {
    let is_class = input.extension().is_some_and(|e| e.eq_ignore_ascii_case("class"));
    if !is_class {
        return None;
    }
    let stem = input.file_stem()?.to_string_lossy().into_owned();
    ["java", "kt"]
        .iter()
        .map(|x| out.join(format!("{stem}.{x}")))
        .find(|p| p.is_file())
        .map(|p| p.to_string_lossy().into_owned())
}

/// Decompile `input` into the cache. None when cancelled.
#[allow(clippy::too_many_arguments)]
pub fn run(
    java: &Path,
    vineflower: &Path,
    cache: &Path,
    input: &Path,
    o: &Options,
    force: bool,
    ctx: &Arc<Ctx>,
    cancel: &AtomicBool,
) -> AppResult<Option<Output>> {
    if !is_input(input) {
        return Err(AppError::new(
            "jar · war · ear · zip · class 파일만 디컴파일할 수 있습니다.",
            input.display().to_string(),
        ));
    }
    let out = out_dir(cache, input, o)?;
    if !force && out.join(DONE).is_file() {
        return Ok(Some(Output {
            main: main_java(input, &out),
            dir: out.to_string_lossy().into_owned(),
            cached: true,
        }));
    }
    let _ = fs::remove_dir_all(&out);
    fs::create_dir_all(&out).map_err(|e| AppError::io(&e, &out))?;
    let mut cmd = command(java);
    cmd.arg("-jar").arg(vineflower).args(args(o)).arg(input);
    // A class file: its inner / anonymous classes sit next to it as Name$*.class.
    if input.extension().is_some_and(|e| e.eq_ignore_ascii_case("class"))
        && let (Some(dir), Some(stem)) = (input.parent(), input.file_stem())
    {
        let prefix = format!("{}$", stem.to_string_lossy());
        if let Ok(rd) = fs::read_dir(dir) {
            for e in rd.flatten() {
                let n = e.file_name().to_string_lossy().into_owned();
                if n.starts_with(&prefix) && n.ends_with(".class") {
                    cmd.arg(e.path());
                }
            }
        }
    }
    cmd.arg(&out)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let mut child = cmd
        .spawn()
        .map_err(|e| AppError::new("Java를 실행할 수 없습니다.", format!("{}: {e}", java.display())))?;
    let stdout = child.stdout.take().unwrap();
    let stderr = child.stderr.take().unwrap();
    let errors = Arc::new(Mutex::new(Vec::<String>::new()));
    let reader = {
        let (errors, ctx) = (errors.clone(), ctx.clone());
        std::thread::spawn(move || {
            let mut last = Vec::new();
            for line in BufReader::new(stdout).lines().map_while(Result::ok) {
                if line.contains("Loading Class:") {
                    ctx.loaded.fetch_add(1, Ordering::Relaxed);
                } else if line.contains("Decompiling class") {
                    ctx.done.fetch_add(1, Ordering::Relaxed);
                } else if line.starts_with("ERROR") || line.starts_with("WARN") {
                    last.push(line);
                    if last.len() > 20 {
                        last.remove(0);
                    }
                }
            }
            errors.lock().unwrap().extend(last);
        })
    };
    let err_reader = {
        let errors = errors.clone();
        std::thread::spawn(move || {
            for line in BufReader::new(stderr).lines().map_while(Result::ok) {
                let mut e = errors.lock().unwrap();
                e.push(line);
                if e.len() > 40 {
                    e.remove(0);
                }
            }
        })
    };
    let status = loop {
        if cancel.load(Ordering::Relaxed) {
            let _ = child.kill();
            let _ = child.wait();
            let _ = reader.join();
            let _ = err_reader.join();
            let _ = fs::remove_dir_all(&out);
            return Ok(None);
        }
        match child.try_wait() {
            Ok(Some(s)) => break s,
            Ok(None) => std::thread::sleep(Duration::from_millis(80)),
            Err(e) => return Err(AppError::new("디컴파일러가 비정상 종료했습니다.", e.to_string())),
        }
    };
    let _ = reader.join();
    let _ = err_reader.join();
    if !status.success() {
        let _ = fs::remove_dir_all(&out);
        let detail = errors.lock().unwrap().join("\n");
        return Err(AppError::new(
            "디컴파일에 실패했습니다.",
            if detail.is_empty() {
                status.to_string()
            } else {
                detail
            },
        ));
    }
    if o.pure {
        remove_noise(&out);
    }
    let _ = fs::write(out.join(DONE), VINEFLOWER);
    Ok(Some(Output {
        main: main_java(input, &out),
        dir: out.to_string_lossy().into_owned(),
        cached: false,
    }))
}

/// Every file below `dir`, relative with '/', sorted (the done marker left out).
pub fn files(dir: &Path) -> Vec<String> {
    let mut v: Vec<String> = walkdir::WalkDir::new(dir)
        .into_iter()
        .flatten()
        .filter(|e| e.file_type().is_file())
        .filter_map(|e| {
            e.path()
                .strip_prefix(dir)
                .ok()
                .map(|r| r.to_string_lossy().replace('\\', "/"))
        })
        .filter(|r| r != DONE)
        .collect();
    v.sort_by_cached_key(|r| r.to_lowercase());
    v
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn java_versions() {
        assert_eq!(parse_version("openjdk version \"25.0.2\" 2026-01-20"), Some(25));
        assert_eq!(parse_version("java version \"1.8.0_392\""), Some(8));
        assert_eq!(parse_version("openjdk version \"17\" 2021-09-14"), Some(17));
        assert_eq!(parse_version("openjdk version \"21-ea\""), Some(21));
        assert_eq!(parse_version("nothing"), None);
    }

    #[test]
    fn noise_files() {
        assert!(build_noise("META-INF/MANIFEST.MF"));
        assert!(build_noise("META-INF/maven/com.x/app/pom.properties"));
        assert!(build_noise("META-INF/CERT.SF"));
        assert!(!build_noise("META-INF/services/java.sql.Driver"));
        assert!(!build_noise("BOOT-INF/classes/application.yml"));
        assert!(!build_noise("com/x/MANIFEST.MF"));
    }

    #[test]
    fn options_and_cache_key() {
        let a = args(&Options::default());
        assert!(a.contains(&"--decompiler-comments=false".to_string()));
        assert!(a.contains(&"--dump-bytecode-on-error=false".to_string()));
        let c = args(&Options {
            comments: true,
            pure: true,
            ..Default::default()
        });
        assert!(
            c.contains(&"--decompiler-comments=false".to_string()),
            "pure always drops comments"
        );
        let t = tempfile::tempdir().unwrap();
        let jar = t.path().join("a.jar");
        fs::write(&jar, b"x").unwrap();
        let k1 = out_dir(t.path(), &jar, &Options::default()).unwrap();
        let k2 = out_dir(
            t.path(),
            &jar,
            &Options {
                pure: true,
                ..Default::default()
            },
        )
        .unwrap();
        assert_ne!(k1, k2);
        assert!(k1.file_name().unwrap().to_string_lossy().starts_with("a.jar-"));
        assert!(is_input(&jar) && !is_input(Path::new("a.txt")));
    }

    /// Compiles a small class with the JDK found on this machine, jars it and decompiles it with
    /// the bundled Vineflower. Skipped when no JDK 17+ (with javac / jar) is installed.
    #[test]
    fn decompiles_a_jar_end_to_end() {
        let Ok(java) = find_java("") else {
            eprintln!("skipped: no Java 17+");
            return;
        };
        let bin = Path::new(&java.path).parent().unwrap().to_path_buf();
        let tool = |n: &str| {
            bin.join(if cfg!(windows) {
                format!("{n}.exe")
            } else {
                n.to_string()
            })
        };
        if !tool("javac").is_file() || !tool("jar").is_file() {
            eprintln!("skipped: no javac / jar");
            return;
        }
        let t = tempfile::tempdir().unwrap();
        let src = t.path().join("src/demo");
        fs::create_dir_all(&src).unwrap();
        fs::write(
            src.join("Hello.java"),
            "package demo;\npublic class Hello {\n  static class Inner { int x = 1; }\n  public static String greet(String n) { return \"안녕 \" + n + new Inner().x; }\n}\n",
        )
        .unwrap();
        let classes = t.path().join("classes");
        let ok = command(&tool("javac"))
            .arg("-d")
            .arg(&classes)
            .arg(src.join("Hello.java"))
            .status()
            .unwrap()
            .success();
        assert!(ok);
        fs::create_dir_all(classes.join("META-INF")).unwrap();
        fs::write(
            classes.join("META-INF/MANIFEST.MF"),
            "Manifest-Version: 1.0\nBuild-Time: now\n",
        )
        .unwrap();
        let jar = t.path().join("demo.jar");
        let ok = command(&tool("jar"))
            .arg("cfm")
            .arg(&jar)
            .arg(classes.join("META-INF/MANIFEST.MF"))
            .arg("-C")
            .arg(&classes)
            .arg("demo")
            .status()
            .unwrap()
            .success();
        assert!(ok);
        let vf = Path::new(env!("CARGO_MANIFEST_DIR")).join("resources/vineflower.jar");
        let cache = t.path().join("cache");
        let ctx = Arc::new(Ctx::default());
        let pure = Options {
            pure: true,
            ..Default::default()
        };
        let out = run(
            Path::new(&java.path),
            &vf,
            &cache,
            &jar,
            &pure,
            false,
            &ctx,
            &AtomicBool::new(false),
        )
        .unwrap()
        .unwrap();
        assert!(!out.cached);
        let dir = Path::new(&out.dir);
        let code = fs::read_to_string(dir.join("demo/Hello.java")).unwrap();
        assert!(code.contains("public class Hello"), "{code}");
        assert!(code.contains("static class Inner"), "inner class merged: {code}");
        assert!(code.contains("\"안녕 \""), "non-ASCII literal kept: {code}");
        assert!(
            !code.contains("$VF") && !code.contains("/*"),
            "no comments: {code}"
        );
        assert!(!dir.join("demo/Hello$Inner.java").exists());
        assert!(
            !dir.join("META-INF/MANIFEST.MF").exists(),
            "pure mode drops the manifest"
        );
        assert!(files(dir).contains(&"demo/Hello.java".to_string()));
        assert!(ctx.done.load(Ordering::Relaxed) >= 1);
        // Second time: from the cache.
        let again = run(
            Path::new(&java.path),
            &vf,
            &cache,
            &jar,
            &pure,
            false,
            &ctx,
            &AtomicBool::new(false),
        )
        .unwrap()
        .unwrap();
        assert!(again.cached && again.dir == out.dir);
        // A single class file (with its inner class next to it).
        let class = classes.join("demo/Hello.class");
        let one = run(
            Path::new(&java.path),
            &vf,
            &cache,
            &class,
            &Options::default(),
            false,
            &ctx,
            &AtomicBool::new(false),
        )
        .unwrap()
        .unwrap();
        let main = one.main.expect("main .java for a class input");
        assert!(fs::read_to_string(main).unwrap().contains("static class Inner"));
    }
}
