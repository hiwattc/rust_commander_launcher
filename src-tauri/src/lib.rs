mod bookmarks;
mod compare;
mod decompile;
mod error;
mod fsops;
mod index;
mod places;
mod preview;
mod pty;
mod search;
mod settings;
mod sizescan;
mod systools;
mod terminal;
mod textfile;
mod transfer;

use error::{AppError, AppResult};
use fsops::{DirNode, Entry, Resolved, SizeInfo, Space};
use places::Place;
use serde::Serialize;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use tauri::{AppHandle, Emitter, Manager, State};
use tauri_plugin_opener::OpenerExt;

#[derive(Default)]
struct Jobs {
    next: AtomicU64,
    flags: Mutex<HashMap<u64, Arc<AtomicBool>>>,
}

impl Jobs {
    fn start(&self) -> (u64, Arc<AtomicBool>) {
        let id = self.next.fetch_add(1, Ordering::Relaxed) + 1;
        let flag = Arc::new(AtomicBool::new(false));
        self.flags.lock().unwrap().insert(id, flag.clone());
        (id, flag)
    }
    fn finish(&self, id: u64) {
        self.flags.lock().unwrap().remove(&id);
    }
    fn cancel(&self, id: u64) {
        if let Some(f) = self.flags.lock().unwrap().get(&id) {
            f.store(true, Ordering::Relaxed);
        }
    }
}

/// Runs blocking file-system work off the async runtime.
async fn blocking<T: Send + 'static>(f: impl FnOnce() -> AppResult<T> + Send + 'static) -> AppResult<T> {
    tauri::async_runtime::spawn_blocking(f)
        .await
        .map_err(|e| AppError::new("내부 오류가 발생했습니다.", e.to_string()))?
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Platform {
    os: &'static str,
    sep: &'static str,
    home: String,
}

#[tauri::command]
fn platform() -> Platform {
    Platform {
        os: std::env::consts::OS,
        sep: std::path::MAIN_SEPARATOR_STR,
        home: fsops::path_str(&fsops::home()),
    }
}

#[tauri::command]
async fn list_dir(path: String, show_hidden: bool) -> AppResult<Vec<Entry>> {
    blocking(move || fsops::list_dir(Path::new(&path), show_hidden)).await
}

#[tauri::command]
async fn list_subdirs(path: String, show_hidden: bool) -> AppResult<Vec<DirNode>> {
    blocking(move || fsops::list_subdirs(Path::new(&path), show_hidden)).await
}

#[tauri::command]
async fn get_places() -> (Vec<Place>, Vec<Place>) {
    tauri::async_runtime::spawn_blocking(|| (places::places(), places::roots()))
        .await
        .unwrap_or_default()
}

#[tauri::command]
async fn resolve_path(input: String, base: String) -> AppResult<Resolved> {
    blocking(move || fsops::resolve(&input, Path::new(&base))).await
}

#[tauri::command]
fn create_dir(parent: String, name: String) -> AppResult<Entry> {
    fsops::create_dir(Path::new(&parent), &name)
}

#[tauri::command]
fn create_file(parent: String, name: String) -> AppResult<Entry> {
    fsops::create_file(Path::new(&parent), &name)
}

#[tauri::command]
fn rename_path(path: String, new_name: String) -> AppResult<Entry> {
    fsops::rename(Path::new(&path), &new_name)
}

#[tauri::command]
async fn delete_paths(paths: Vec<String>, to_trash: bool) -> AppResult<()> {
    blocking(move || {
        let ps: Vec<PathBuf> = paths.into_iter().map(PathBuf::from).collect();
        fsops::delete(&ps, to_trash)
    })
    .await
}

#[tauri::command]
async fn dir_size(path: String) -> AppResult<SizeInfo> {
    blocking(move || Ok(fsops::tree_size(Path::new(&path)))).await
}

#[tauri::command]
async fn disk_space(path: String) -> AppResult<Space> {
    blocking(move || fsops::disk_space(Path::new(&path))).await
}

#[tauri::command]
async fn check_conflicts(sources: Vec<String>, dest: String) -> Vec<String> {
    tauri::async_runtime::spawn_blocking(move || {
        let s: Vec<PathBuf> = sources.into_iter().map(PathBuf::from).collect();
        transfer::conflicts(&s, Path::new(&dest))
    })
    .await
    .unwrap_or_default()
}

#[tauri::command]
fn start_transfer(
    app: AppHandle,
    jobs: State<'_, Arc<Jobs>>,
    op: transfer::Op,
    sources: Vec<String>,
    dest: String,
    policy: transfer::Conflict,
) -> u64 {
    let (id, flag) = jobs.start();
    let jobs = jobs.inner().clone();
    std::thread::spawn(move || {
        let srcs: Vec<PathBuf> = sources.into_iter().map(PathBuf::from).collect();
        let a = app.clone();
        let done = transfer::run(id, op, &srcs, Path::new(&dest), policy, &flag, &mut |p| {
            let _ = a.emit("transfer-progress", p);
        });
        jobs.finish(id);
        let _ = app.emit("transfer-done", &done);
    });
    id
}

#[tauri::command]
fn cancel_job(jobs: State<'_, Arc<Jobs>>, id: u64) {
    jobs.cancel(id);
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct SearchBatch {
    id: u64,
    entries: Vec<Entry>,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct SearchDone {
    id: u64,
    count: usize,
    truncated: bool,
    cancelled: bool,
}

#[tauri::command]
fn start_search(app: AppHandle, jobs: State<'_, Arc<Jobs>>, root: String, options: search::Options) -> u64 {
    let (id, flag) = jobs.start();
    let jobs = jobs.inner().clone();
    std::thread::spawn(move || {
        let a = app.clone();
        let s = search::run(Path::new(&root), &options, &flag, &mut |entries| {
            let _ = a.emit("search-batch", SearchBatch { id, entries });
        });
        jobs.finish(id);
        let _ = app.emit(
            "search-done",
            SearchDone {
                id,
                count: s.count,
                truncated: s.truncated,
                cancelled: s.cancelled,
            },
        );
    });
    id
}

#[tauri::command]
fn open_path(app: AppHandle, path: String) -> AppResult<()> {
    app.opener().open_path(&path, None::<&str>).map_err(|e| {
        AppError::new(
            "파일을 열 수 있는 프로그램이 없거나 열지 못했습니다.",
            e.to_string(),
        )
    })
}

/// Links clicked in a Markdown preview: web and mail links only, opened in the default browser.
#[tauri::command]
fn open_url(app: AppHandle, url: String) -> AppResult<()> {
    let lower = url.trim().to_ascii_lowercase();
    if !(lower.starts_with("https://") || lower.starts_with("http://") || lower.starts_with("mailto:")) {
        return Err(AppError::new("웹 링크(http/https/mailto)만 열 수 있습니다.", url));
    }
    app.opener()
        .open_url(url.trim(), None::<&str>)
        .map_err(|e| AppError::new("링크를 열지 못했습니다.", e.to_string()))
}

#[tauri::command]
fn reveal_path(app: AppHandle, path: String) -> AppResult<()> {
    app.opener()
        .reveal_item_in_dir(&path)
        .map_err(|e| AppError::new("파일 관리자에서 열지 못했습니다.", e.to_string()))
}

#[tauri::command]
async fn open_terminal(path: String, program: Option<String>) -> AppResult<()> {
    blocking(move || terminal::open(Path::new(&path), program.as_deref())).await
}

#[tauri::command]
async fn preview_file(path: String) -> AppResult<preview::Preview> {
    blocking(move || preview::preview(Path::new(&path))).await
}

/// Latest quick-view size request; older walks stop as soon as a newer one starts.
static SIZE_TOKEN: AtomicU64 = AtomicU64::new(0);

#[tauri::command]
async fn quick_size(path: String) -> AppResult<Option<sizescan::WithChildren>> {
    let token = SIZE_TOKEN.fetch_add(1, Ordering::Relaxed) + 1;
    blocking(move || {
        Ok(sizescan::totals_with_children(Path::new(&path), &|| {
            SIZE_TOKEN.load(Ordering::Relaxed) != token
        }))
    })
    .await
}

#[tauri::command]
fn system_tools() -> (Vec<systools::Tool>, Vec<systools::Shortcut>) {
    (systools::tools(), systools::shortcuts())
}

#[tauri::command]
async fn launch_tool(id: String) -> AppResult<()> {
    blocking(move || systools::launch(&id)).await
}

#[tauri::command]
fn pty_open(
    app: AppHandle,
    ptys: State<'_, pty::Ptys>,
    cwd: String,
    shell: Option<String>,
    cols: u16,
    rows: u16,
    on_data: tauri::ipc::Channel<tauri::ipc::InvokeResponseBody>,
) -> AppResult<pty::Opened> {
    ptys.open(app, Path::new(&cwd), shell.as_deref(), cols, rows, on_data)
}

#[tauri::command]
fn pty_write(ptys: State<'_, pty::Ptys>, id: u64, data: String) -> AppResult<()> {
    ptys.write(id, data.as_bytes())
}

/// Raw bytes (xterm.js `onBinary`, e.g. legacy mouse reports).
#[tauri::command]
fn pty_write_binary(ptys: State<'_, pty::Ptys>, id: u64, data: Vec<u8>) -> AppResult<()> {
    ptys.write(id, &data)
}

#[tauri::command]
fn pty_resize(ptys: State<'_, pty::Ptys>, id: u64, cols: u16, rows: u16) -> AppResult<()> {
    ptys.resize(id, cols, rows)
}

#[tauri::command]
fn pty_close(ptys: State<'_, pty::Ptys>, id: u64) {
    ptys.close(id);
}

/// Finished size scans, by job id (a few kept so the UI can browse them).
#[derive(Default)]
struct Scans(Mutex<HashMap<u64, sizescan::Scan>>);

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct ScanProgress {
    id: u64,
    #[serde(flatten)]
    p: sizescan::Progress,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct ScanDone {
    id: u64,
    cancelled: bool,
    root: Option<sizescan::NodeView>,
    errors: u64,
    elapsed_ms: u64,
}

/// TreeSize-style analysis of `path` in the background (parallel). Progress: "sizescan-progress",
/// result: "sizescan-done"; browse with size_scan_children / size_scan_top; cancel with cancel_job.
#[tauri::command]
fn size_scan_start(app: AppHandle, jobs: State<'_, Arc<Jobs>>, path: String) -> u64 {
    let (id, flag) = jobs.start();
    let jobs = jobs.inner().clone();
    std::thread::spawn(move || {
        let started = std::time::Instant::now();
        let ctx = Arc::new(sizescan::Ctx::default());
        let finished = Arc::new(AtomicBool::new(false));
        let reporter = {
            let (ctx, finished, app) = (ctx.clone(), finished.clone(), app.clone());
            std::thread::spawn(move || {
                while !finished.load(Ordering::Relaxed) {
                    let _ = app.emit(
                        "sizescan-progress",
                        ScanProgress {
                            id,
                            p: ctx.progress(),
                        },
                    );
                    std::thread::sleep(std::time::Duration::from_millis(150));
                }
            })
        };
        let result = sizescan::run(Path::new(&path), &ctx, &flag);
        finished.store(true, Ordering::Relaxed);
        let _ = reporter.join();
        jobs.finish(id);
        let done = ScanDone {
            id,
            cancelled: result.is_none(),
            root: result.as_ref().map(|s| s.root()),
            errors: result.as_ref().map(|s| s.errors).unwrap_or(0),
            elapsed_ms: started.elapsed().as_millis() as u64,
        };
        if let Some(scan) = result {
            let scans = app.state::<Scans>();
            let mut map = scans.0.lock().unwrap();
            // Keep memory bounded: only the most recent few scans.
            while map.len() >= 3 {
                let oldest = *map.keys().min().unwrap();
                map.remove(&oldest);
            }
            map.insert(id, scan);
        }
        let _ = app.emit("sizescan-done", done);
    });
    id
}

#[tauri::command]
fn size_scan_children(scans: State<'_, Scans>, id: u64, idx: u32) -> Vec<sizescan::NodeView> {
    scans
        .0
        .lock()
        .unwrap()
        .get(&id)
        .map(|s| s.children(idx))
        .unwrap_or_default()
}

#[tauri::command]
fn size_scan_top(scans: State<'_, Scans>, id: u64) -> Vec<sizescan::FileItem> {
    scans
        .0
        .lock()
        .unwrap()
        .get(&id)
        .map(|s| s.top_files())
        .unwrap_or_default()
}

#[tauri::command]
fn size_scan_drop(scans: State<'_, Scans>, id: u64) {
    scans.0.lock().unwrap().remove(&id);
}

// ------------------------------------------------------------------ folder / file comparison (WinMerge-style)

#[derive(Default)]
struct Compares(Mutex<HashMap<u64, compare::Compare>>);

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct CompareProgress {
    id: u64,
    #[serde(flatten)]
    p: compare::Progress,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct CompareDone {
    id: u64,
    cancelled: bool,
    root: Option<compare::NodeView>,
    error: Option<AppError>,
    files: u64,
    elapsed_ms: u64,
}

/// "dir", "file" or "none" (drop targets of the compare view accept either).
#[tauri::command]
fn path_kind(path: String) -> &'static str {
    match std::fs::metadata(&path) {
        Ok(m) if m.is_dir() => "dir",
        Ok(_) => "file",
        Err(_) => "none",
    }
}

/// Compare two folders (sub-folders included) in the background. Progress: "compare-progress",
/// result: "compare-done"; browse with dir_compare_children; cancel with cancel_job.
#[tauri::command]
fn dir_compare_start(
    app: AppHandle,
    jobs: State<'_, Arc<Jobs>>,
    left: String,
    right: String,
    options: compare::Options,
) -> u64 {
    let (id, flag) = jobs.start();
    let jobs = jobs.inner().clone();
    std::thread::spawn(move || {
        let started = std::time::Instant::now();
        let ctx = Arc::new(compare::Ctx::default());
        let finished = Arc::new(AtomicBool::new(false));
        let reporter = {
            let (ctx, finished, app) = (ctx.clone(), finished.clone(), app.clone());
            std::thread::spawn(move || {
                while !finished.load(Ordering::Relaxed) {
                    let _ = app.emit(
                        "compare-progress",
                        CompareProgress {
                            id,
                            p: ctx.progress(),
                        },
                    );
                    std::thread::sleep(std::time::Duration::from_millis(150));
                }
            })
        };
        let result = compare::run(Path::new(&left), Path::new(&right), &options, &ctx, &flag);
        finished.store(true, Ordering::Relaxed);
        let _ = reporter.join();
        jobs.finish(id);
        let (root, error, cancelled) = match result {
            Ok(Some(c)) => {
                let root = c.root();
                let store = app.state::<Compares>();
                let mut map = store.0.lock().unwrap();
                while map.len() >= 3 {
                    let oldest = *map.keys().min().unwrap();
                    map.remove(&oldest);
                }
                map.insert(id, c);
                (Some(root), None, false)
            }
            Ok(None) => (None, None, true),
            Err(e) => (None, Some(e), false),
        };
        let _ = app.emit(
            "compare-done",
            CompareDone {
                id,
                cancelled,
                root,
                error,
                files: ctx.files.load(Ordering::Relaxed),
                elapsed_ms: started.elapsed().as_millis() as u64,
            },
        );
    });
    id
}

#[tauri::command]
fn dir_compare_children(store: State<'_, Compares>, id: u64, idx: u32) -> Vec<compare::NodeView> {
    store
        .0
        .lock()
        .unwrap()
        .get(&id)
        .map(|c| c.children(idx))
        .unwrap_or_default()
}

#[tauri::command]
fn dir_compare_drop(store: State<'_, Compares>, id: u64) {
    store.0.lock().unwrap().remove(&id);
}

/// Side-by-side diff of two files (text: lines + changed characters; binary: first difference).
#[tauri::command]
async fn file_diff(
    left: String,
    right: String,
    options: compare::DiffOptions,
) -> AppResult<compare::FileDiff> {
    blocking(move || compare::file_diff(Path::new(&left), Path::new(&right), &options)).await
}

// ------------------------------------------------------------------ Java decompiler (Vineflower)

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct DecompileProgress {
    id: u64,
    loaded: u64,
    done: u64,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct DecompileDone {
    id: u64,
    output: Option<decompile::Output>,
    error: Option<AppError>,
    cancelled: bool,
    classes: u64,
    elapsed_ms: u64,
}

/// Bundled decompiler (resources/vineflower.jar).
fn vineflower_path(app: &AppHandle) -> AppResult<PathBuf> {
    if let Ok(p) = app
        .path()
        .resolve("resources/vineflower.jar", tauri::path::BaseDirectory::Resource)
        && p.is_file()
    {
        return Ok(p);
    }
    #[cfg(debug_assertions)]
    {
        let p = Path::new(env!("CARGO_MANIFEST_DIR")).join("resources/vineflower.jar");
        if p.is_file() {
            return Ok(p);
        }
    }
    Err(AppError::new(
        "내장 디컴파일러 파일이 없습니다. 앱을 다시 설치하세요.",
        "resources/vineflower.jar",
    ))
}

fn decompile_cache(app: &AppHandle) -> AppResult<PathBuf> {
    app.path()
        .app_cache_dir()
        .map(|d| d.join("decompiled"))
        .map_err(|e| AppError::new("캐시 폴더를 찾을 수 없습니다.", e.to_string()))
}

/// Java used for decompiling ("" = search automatically).
#[tauri::command]
async fn java_info(java_path: String) -> AppResult<decompile::JavaInfo> {
    blocking(move || decompile::find_java(&java_path)).await
}

/// Decompile a jar / war / ear / zip / class in the background into the cache.
/// Progress: "decompile-progress", result: "decompile-done"; cancel with cancel_job.
#[tauri::command]
fn decompile_start(
    app: AppHandle,
    jobs: State<'_, Arc<Jobs>>,
    path: String,
    options: decompile::Options,
    java_path: String,
    force: bool,
) -> u64 {
    let (id, flag) = jobs.start();
    let jobs = jobs.inner().clone();
    std::thread::spawn(move || {
        let started = std::time::Instant::now();
        let ctx = Arc::new(decompile::Ctx::default());
        let finished = Arc::new(AtomicBool::new(false));
        let reporter = {
            let (ctx, finished, app) = (ctx.clone(), finished.clone(), app.clone());
            std::thread::spawn(move || {
                while !finished.load(Ordering::Relaxed) {
                    let _ = app.emit(
                        "decompile-progress",
                        DecompileProgress {
                            id,
                            loaded: ctx.loaded.load(Ordering::Relaxed),
                            done: ctx.done.load(Ordering::Relaxed),
                        },
                    );
                    std::thread::sleep(std::time::Duration::from_millis(150));
                }
            })
        };
        let result = (|| {
            let java = decompile::find_java(&java_path)?;
            let vf = vineflower_path(&app)?;
            let cache = decompile_cache(&app)?;
            decompile::run(
                Path::new(&java.path),
                &vf,
                &cache,
                Path::new(&path),
                &options,
                force,
                &ctx,
                &flag,
            )
        })();
        finished.store(true, Ordering::Relaxed);
        let _ = reporter.join();
        jobs.finish(id);
        let (output, error, cancelled) = match result {
            Ok(Some(o)) => (Some(o), None, false),
            Ok(None) => (None, None, true),
            Err(e) => (None, Some(e), false),
        };
        let _ = app.emit(
            "decompile-done",
            DecompileDone {
                id,
                output,
                error,
                cancelled,
                classes: ctx.done.load(Ordering::Relaxed),
                elapsed_ms: started.elapsed().as_millis() as u64,
            },
        );
    });
    id
}

/// Every file below a decompiled folder, relative ('/'), sorted.
#[tauri::command]
async fn decompile_files(dir: String) -> AppResult<Vec<String>> {
    blocking(move || Ok(decompile::files(Path::new(&dir)))).await
}

/// Delete all decompiled sources; returns the bytes freed.
#[tauri::command]
async fn decompile_clear(app: AppHandle) -> AppResult<u64> {
    let dir = decompile_cache(&app)?;
    blocking(move || {
        let size: u64 = walkdir::WalkDir::new(&dir)
            .into_iter()
            .flatten()
            .filter_map(|e| e.metadata().ok())
            .filter(|m| m.is_file())
            .map(|m| m.len())
            .sum();
        if dir.exists() {
            std::fs::remove_dir_all(&dir).map_err(|e| AppError::io(&e, &dir))?;
        }
        Ok(size)
    })
    .await
}

// ------------------------------------------------------------------ Everything-style index

/// In-memory file name index + watcher. Started by the UI (`index_start`) when enabled.
#[derive(Default)]
struct IndexSvc {
    ix: std::sync::RwLock<Option<index::Index>>,
    status: Mutex<index::Status>,
    started: AtomicBool,
    building: AtomicBool,
    /// Folders changed while a rebuild runs: re-applied to the new index.
    pending: Mutex<std::collections::HashSet<PathBuf>>,
    watcher: Mutex<Option<notify::RecommendedWatcher>>,
    cache: Mutex<Option<PathBuf>>,
    /// Live updates applied since the cache was last written.
    changed: AtomicBool,
}

impl IndexSvc {
    fn set_status(&self, app: &AppHandle, f: impl FnOnce(&mut index::Status)) {
        let st = {
            let mut s = self.status.lock().unwrap();
            f(&mut s);
            s.clone()
        };
        let _ = app.emit("index-status", st);
    }

    fn save(&self) {
        self.changed.store(false, Ordering::Relaxed);
        let Some(file) = self.cache.lock().unwrap().clone() else {
            return;
        };
        if let Some(ix) = self.ix.read().unwrap().as_ref()
            && let Err(e) = ix.save(&file)
        {
            tracing_log(&format!("index save failed: {e}"));
        }
    }

    fn rebuild(app: &AppHandle) {
        let svc = app.state::<IndexSvc>();
        if svc.building.swap(true, Ordering::SeqCst) {
            return;
        }
        svc.pending.lock().unwrap().clear();
        let app = app.clone();
        std::thread::spawn(move || {
            let svc = app.state::<IndexSvc>();
            let started = std::time::Instant::now();
            svc.set_status(&app, |s| {
                s.state = if s.count > 0 {
                    "ready".into()
                } else {
                    "building".into()
                };
                s.scanned = 0;
            });
            let cancel = AtomicBool::new(false);
            let count = Arc::new(AtomicU64::new(0));
            let done = Arc::new(AtomicBool::new(false));
            let reporter = {
                let (app, count, done) = (app.clone(), count.clone(), done.clone());
                std::thread::spawn(move || {
                    while !done.load(Ordering::Relaxed) {
                        std::thread::sleep(std::time::Duration::from_millis(300));
                        let n = count.load(Ordering::Relaxed);
                        app.state::<IndexSvc>().set_status(&app, |s| s.scanned = n);
                    }
                })
            };
            let roots = index::default_roots();
            let built = index::Index::build(
                &roots,
                &index::BuildCtx {
                    cancel: &cancel,
                    count: &count,
                },
            );
            done.store(true, Ordering::Relaxed);
            let _ = reporter.join();
            if let Some(mut ix) = built {
                let pending: Vec<PathBuf> = svc.pending.lock().unwrap().drain().collect();
                for d in pending {
                    resync_up(&mut ix, &d);
                }
                let live = ix.live() as u64;
                *svc.ix.write().unwrap() = Some(ix);
                svc.building.store(false, Ordering::SeqCst);
                svc.set_status(&app, |s| {
                    s.state = "ready".into();
                    s.count = live;
                    s.from_cache = false;
                    s.scanned = 0;
                    s.build_ms = started.elapsed().as_millis() as u64;
                });
                let _ = app.emit("index-updated", live);
                svc.save();
            } else {
                svc.building.store(false, Ordering::SeqCst);
            }
        });
    }

    fn watch(app: &AppHandle) {
        use notify::Watcher;
        let (tx, rx) = std::sync::mpsc::channel::<notify::Result<notify::Event>>();
        let mut w = match notify::recommended_watcher(tx) {
            Ok(w) => w,
            Err(e) => return tracing_log(&format!("watcher: {e}")),
        };
        let mut ok = false;
        for r in index::default_roots() {
            ok |= w.watch(&r, notify::RecursiveMode::Recursive).is_ok();
        }
        let svc = app.state::<IndexSvc>();
        *svc.watcher.lock().unwrap() = Some(w);
        svc.set_status(app, |s| s.watching = ok);
        let app = app.clone();
        std::thread::spawn(move || {
            let skip: Vec<PathBuf> = index::default_roots()
                .iter()
                .filter_map(|r| fsops::alias_dir(r))
                .collect();
            let cache_dir = app
                .state::<IndexSvc>()
                .cache
                .lock()
                .unwrap()
                .clone()
                .and_then(|c| c.parent().map(Path::to_path_buf));
            let mut dirty = std::collections::HashSet::<PathBuf>::new();
            let mut rescan = false;
            let mut last_rescan: Option<std::time::Instant> = None;
            loop {
                match rx.recv_timeout(std::time::Duration::from_millis(400)) {
                    Ok(Ok(ev)) => {
                        rescan |= ev.need_rescan();
                        for p in ev.paths {
                            if skip.iter().any(|s| p.starts_with(s))
                                || cache_dir.as_ref().is_some_and(|c| p.starts_with(c))
                            {
                                continue;
                            }
                            if let Some(parent) = p.parent() {
                                dirty.insert(parent.to_path_buf());
                            }
                            if p.is_dir() {
                                dirty.insert(p);
                            }
                        }
                    }
                    Ok(Err(_)) => {}
                    Err(std::sync::mpsc::RecvTimeoutError::Timeout) => {
                        let svc = app.state::<IndexSvc>();
                        if rescan {
                            // The OS dropped events (buffer overflow on busy disks): rebuild,
                            // but at most every 10 minutes so heavy churn can't keep us rescanning.
                            rescan = false;
                            if last_rescan.is_none_or(|t: std::time::Instant| {
                                t.elapsed() > std::time::Duration::from_secs(600)
                            }) {
                                last_rescan = Some(std::time::Instant::now());
                                dirty.clear();
                                IndexSvc::rebuild(&app);
                                continue;
                            }
                        }
                        if dirty.is_empty() {
                            continue;
                        }
                        if svc.building.load(Ordering::SeqCst) {
                            svc.pending.lock().unwrap().extend(dirty.iter().cloned());
                        }
                        let (live, ratio) = {
                            let mut g = svc.ix.write().unwrap();
                            let Some(ix) = g.as_mut() else {
                                dirty.clear();
                                continue;
                            };
                            for d in dirty.drain() {
                                resync_up(ix, &d);
                            }
                            (ix.live() as u64, ix.dead_ratio())
                        };
                        svc.changed.store(true, Ordering::Relaxed);
                        svc.set_status(&app, |s| s.count = live);
                        let _ = app.emit("index-updated", live);
                        if ratio > 0.3 {
                            IndexSvc::rebuild(&app);
                        }
                    }
                    Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => break,
                }
            }
        });
    }
}

/// Resync `dir`; when it isn't indexed yet (new nested folders), resync the nearest indexed ancestor.
fn resync_up(ix: &mut index::Index, dir: &Path) {
    let mut cur = Some(dir);
    while let Some(d) = cur {
        if ix.resync(d, fsops::alias_dir(d.ancestors().last().unwrap_or(d)).as_deref()) {
            return;
        }
        cur = d.parent();
    }
}

fn tracing_log(msg: &str) {
    eprintln!("[filetree] {msg}");
}

/// Start the index once: load the cache (instant search), watch for changes, then rebuild in the
/// background so changes made while the app was closed are picked up.
#[tauri::command]
fn index_start(app: AppHandle, svc: State<'_, IndexSvc>) -> index::Status {
    if !svc.started.swap(true, Ordering::SeqCst) {
        let cache = app.path().app_cache_dir().ok().map(|d| {
            let _ = std::fs::create_dir_all(&d);
            d.join("file-index.bin")
        });
        *svc.cache.lock().unwrap() = cache.clone();
        let app2 = app.clone();
        std::thread::spawn(move || {
            let svc = app2.state::<IndexSvc>();
            svc.set_status(&app2, |s| s.state = "loading".into());
            let started = std::time::Instant::now();
            if let Some(ix) = cache.as_deref().and_then(index::Index::load) {
                let live = ix.live() as u64;
                *svc.ix.write().unwrap() = Some(ix);
                svc.set_status(&app2, |s| {
                    s.state = "ready".into();
                    s.count = live;
                    s.from_cache = true;
                    s.build_ms = started.elapsed().as_millis() as u64;
                });
                let _ = app2.emit("index-updated", live);
            }
            IndexSvc::watch(&app2);
            IndexSvc::rebuild(&app2);
        });
    }
    svc.status.lock().unwrap().clone()
}

#[tauri::command]
fn index_rebuild(app: AppHandle) {
    IndexSvc::rebuild(&app);
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct IndexResult {
    ready: bool,
    total: usize,
    entries: Vec<fsops::Entry>,
    elapsed_ms: f64,
}

#[tauri::command]
async fn index_search(
    app: AppHandle,
    query: String,
    scope: Option<String>,
    show_hidden: bool,
    limit: Option<usize>,
) -> IndexResult {
    tauri::async_runtime::spawn_blocking(move || {
        let svc = app.state::<IndexSvc>();
        let started = std::time::Instant::now();
        let g = svc.ix.read().unwrap();
        let Some(ix) = g.as_ref() else {
            return IndexResult {
                ready: false,
                total: 0,
                entries: Vec::new(),
                elapsed_ms: 0.0,
            };
        };
        let q = index::Query::parse(&query);
        if q.is_empty() {
            return IndexResult {
                ready: true,
                total: 0,
                entries: Vec::new(),
                elapsed_ms: 0.0,
            };
        }
        let scope_idx = scope.as_deref().and_then(|s| ix.find_dir(Path::new(s)));
        if scope.is_some() && scope_idx.is_none() {
            return IndexResult {
                ready: true,
                total: 0,
                entries: Vec::new(),
                elapsed_ms: 0.0,
            };
        }
        let (total, hits) = ix.search(&q, scope_idx, show_hidden, limit.unwrap_or(2000).min(20000));
        let entries = hits.into_iter().map(|i| ix.entry(i)).collect();
        IndexResult {
            ready: true,
            total,
            entries,
            elapsed_ms: started.elapsed().as_secs_f64() * 1000.0,
        }
    })
    .await
    .unwrap_or(IndexResult {
        ready: false,
        total: 0,
        entries: Vec::new(),
        elapsed_ms: 0.0,
    })
}

fn config_dir(app: &AppHandle) -> AppResult<PathBuf> {
    app.path()
        .app_config_dir()
        .map_err(|e| AppError::new("설정 폴더를 찾지 못했습니다.", e.to_string()))
}

/// System clipboard text (terminal copy/paste, "경로 복사"). Through Rust so the webview never
/// shows a clipboard permission prompt (WebView2).
#[tauri::command]
fn clipboard_read() -> AppResult<String> {
    arboard::Clipboard::new()
        .and_then(|mut c| c.get_text())
        .map_err(|e| AppError::new("클립보드를 읽지 못했습니다.", e.to_string()))
}

#[tauri::command]
fn clipboard_write(text: String) -> AppResult<()> {
    arboard::Clipboard::new()
        .and_then(|mut c| c.set_text(text))
        .map_err(|e| AppError::new("클립보드에 복사하지 못했습니다.", e.to_string()))
}

/// Chrome-family bookmarks (all profiles) with cached favicons, for the bookmark launcher.
#[tauri::command]
async fn bookmarks_load(app: AppHandle) -> bookmarks::Data {
    tauri::async_runtime::spawn_blocking(move || app.state::<bookmarks::Cache>().get())
        .await
        .unwrap_or_default()
}

#[tauri::command]
fn bookmark_open_in(browser: String, url: String) -> AppResult<()> {
    bookmarks::open_in(&browser, &url)
}

/// Built-in vi editor: open a text file (encoding / BOM / line endings detected).
#[tauri::command]
async fn text_read(path: String) -> AppResult<textfile::Opened> {
    blocking(move || textfile::read(Path::new(&path))).await
}

/// Save in the original encoding; refuses when the file changed on disk unless `force`.
#[tauri::command]
async fn text_write(
    path: String,
    text: String,
    meta: textfile::Meta,
    force: bool,
) -> AppResult<textfile::Meta> {
    blocking(move || textfile::write(Path::new(&path), &text, &meta, force)).await
}

#[tauri::command]
fn load_settings(app: AppHandle) -> Option<serde_json::Value> {
    settings::load(&config_dir(&app).ok()?)
}

#[tauri::command]
fn save_settings(app: AppHandle, value: serde_json::Value) -> AppResult<()> {
    settings::save(&config_dir(&app)?, &value)
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    // Windows: never show "There is no disk in the drive" / critical-error boxes when a folder on
    // removable media is listed; fail the call instead (shown as a normal error in the UI).
    #[cfg(windows)]
    unsafe {
        use windows_sys::Win32::System::Diagnostics::Debug::{
            SEM_FAILCRITICALERRORS, SEM_NOOPENFILEERRORBOX, SetErrorMode,
        };
        SetErrorMode(SEM_FAILCRITICALERRORS | SEM_NOOPENFILEERRORBOX);
    }
    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        // Native file drag out of the window (into Finder / Explorer / other apps).
        .plugin(tauri_plugin_drag::init())
        .manage(Arc::new(Jobs::default()))
        .manage(pty::Ptys::default())
        .manage(Scans::default())
        .manage(Compares::default())
        .manage(IndexSvc::default())
        .manage(bookmarks::Cache::default())
        .invoke_handler(tauri::generate_handler![
            platform,
            list_dir,
            list_subdirs,
            get_places,
            resolve_path,
            create_dir,
            create_file,
            rename_path,
            delete_paths,
            dir_size,
            disk_space,
            check_conflicts,
            start_transfer,
            cancel_job,
            start_search,
            open_path,
            reveal_path,
            open_terminal,
            open_url,
            system_tools,
            launch_tool,
            pty_open,
            pty_write,
            pty_write_binary,
            pty_resize,
            pty_close,
            size_scan_start,
            size_scan_children,
            size_scan_top,
            size_scan_drop,
            path_kind,
            dir_compare_start,
            dir_compare_children,
            dir_compare_drop,
            file_diff,
            java_info,
            decompile_start,
            decompile_files,
            decompile_clear,
            index_start,
            index_rebuild,
            index_search,
            preview_file,
            quick_size,
            bookmarks_load,
            bookmark_open_in,
            text_read,
            text_write,
            clipboard_read,
            clipboard_write,
            load_settings,
            save_settings,
        ])
        .build(tauri::generate_context!())
        .expect("error while building filetree")
        .run(|app, event| {
            // Keep the on-disk index current so the next start can search immediately.
            if let tauri::RunEvent::Exit = event {
                let svc = app.state::<IndexSvc>();
                if svc.changed.load(Ordering::Relaxed) && !svc.building.load(Ordering::Relaxed) {
                    svc.save();
                }
            }
        });
}
