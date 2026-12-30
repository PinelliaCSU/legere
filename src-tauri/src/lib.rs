// 应用装配顺序（有意为之）：
//   1. 解析数据目录（多级回退）  2. 初始化日志（多级回退 + panic 落盘）
//   3. 建窗口  4. 打开数据库（失败只降级）  5. 广播 ready
// 先建窗口再开库：任何后端初始化失败都不能让用户看到「双击后什么都没有」。

pub mod commands;
pub mod contracts;
pub mod db;
pub mod error;
pub mod index;
mod isolation;
pub mod jobs;
pub mod library;
pub mod logging;
pub mod protocol;
pub mod search;
pub mod state;

use std::path::PathBuf;

use tauri::{Emitter, Manager};

use state::AppState;

const PDF_SCHEME: &str = "pdf";

// 窗口由代码创建而非 tauri.conf.json：只有程序化创建才能指定 WebView2 数据目录，
// 而受限环境/便携模式下必须能把该目录指到可写位置（见 docs/18 §10）。
const WINDOW_LABEL: &str = "main";
const WINDOW_TITLE: &str = "Legere";
const WINDOW_WIDTH: f64 = 1280.0;
const WINDOW_HEIGHT: f64 = 860.0;
const WINDOW_MIN_WIDTH: f64 = 960.0;
const WINDOW_MIN_HEIGHT: f64 = 640.0;

/// 数据目录候选：显式覆盖 -> appDataDir -> LOCALAPPDATA\Legere -> 临时目录。
fn data_dir_candidates(app: &tauri::AppHandle) -> Vec<PathBuf> {
    let mut out: Vec<PathBuf> = Vec::new();
    if let Some(dir) = std::env::var_os("LEGERE_DATA_DIR") {
        out.push(PathBuf::from(dir));
    }
    if let Ok(dir) = app.path().app_data_dir() {
        out.push(dir);
    }
    if let Some(local) = std::env::var_os("LOCALAPPDATA") {
        out.push(PathBuf::from(local).join("Legere"));
    }
    out.push(std::env::temp_dir().join("legere"));
    out
}

/// 依次尝试若干个 WebView2 用户数据目录来创建主窗口。
///
/// 全部失败时返回 (目录, 错误) 列表，供 startup-error.txt 记录。
fn build_main_window(
    app: &tauri::AppHandle,
    data_dir: &std::path::Path,
    test: Option<&isolation::TestPaths>,
) -> Result<tauri::WebviewWindow, Vec<(String, String)>> {
    // 1) 显式覆盖（测试 / 便携模式）2) WebView2 默认目录 3) 数据目录下的唯一目录（必然不冲突）
    let mut candidates: Vec<(String, Option<PathBuf>)> = Vec::new();
    if let Some(dir) = std::env::var_os("LEGERE_WEBVIEW_DATA_DIR") {
        candidates.push((dir.to_string_lossy().to_string(), Some(PathBuf::from(dir))));
    }
    candidates.push(("<WebView2 默认目录>".to_string(), None));
    // 稳定的回退目录：不用 per-pid，否则每次启动都会多出一份 57 MB 的 WebView2 配置。
    let fallback = data_dir.join("webview-fallback");
    candidates.push((fallback.to_string_lossy().to_string(), Some(fallback)));
    if let Some(paths) = test {
        candidates = vec![("isolated".into(), Some(paths.webview.clone()))];
    }

    let mut errors: Vec<(String, String)> = Vec::new();
    for (label, dir) in candidates {
        let mut builder = tauri::WebviewWindowBuilder::new(
            app,
            WINDOW_LABEL,
            tauri::WebviewUrl::App("index.html".into()),
        )
        .title(WINDOW_TITLE)
        .inner_size(WINDOW_WIDTH, WINDOW_HEIGHT)
        .min_inner_size(WINDOW_MIN_WIDTH, WINDOW_MIN_HEIGHT)
        // app://ready 若只在 setup 里发，会早于页面订阅（实测前端显示"未收到"）。
        // 页面加载完成后补发一次，让事件成为可靠的"已就绪"信号。
        .on_page_load(|window, payload| {
            let Some(state) = window.try_state::<AppState>() else {
                return;
            };
            if matches!(payload.event(), tauri::webview::PageLoadEvent::Started) {
                // A WebView reload discards the old JavaScript resume timer.
                // Only its transient reader pause belongs to that document.
                let _ = state.index.set_paused(false, Some("reader"));
                return;
            }
            if state.db().is_err() && state.db_error().is_none() {
                return; // setup will emit after installation or an explicit degraded startup
            }
            let version = commands::VERSION.to_string();
            let _ = window.app_handle().emit(
                contracts::evt::E_APP_READY,
                contracts::evt::AppReadyPayload { version },
            );
        });
        // v0.11 程序图标：exe 的文件/窗口图标由 tauri-build 在编译期从
        // icons/icon.ico（源自 design_pictures/legereicon.png）嵌入 Windows 资源段，
        // 窗口因此继承进程图标；无需运行期解码 PNG，也就不引入 image 依赖。
        #[cfg(windows)]
        {
            builder = builder.on_new_window(|url, _| {
                use windows::core::{w, HSTRING};
                use windows::Win32::UI::{
                    Shell::ShellExecuteW, WindowsAndMessaging::SW_SHOWNORMAL,
                };

                if matches!(
                    url.as_str(),
                    "https://github.com/PinelliaCSU/legere"
                        | "https://github.com/kevinraymond/florilegium"
                ) {
                    let address = HSTRING::from(url.as_str());
                    // Both links on the about page open in the registered system browser.
                    let result = unsafe {
                        ShellExecuteW(None, w!("open"), &address, None, None, SW_SHOWNORMAL)
                    };
                    if result.0 as isize <= 32 {
                        tracing::warn!(?url, "系统浏览器打开失败");
                    }
                }
                tauri::webview::NewWindowResponse::Deny
            });
        }
        if let Some(dir) = &dir {
            std::fs::create_dir_all(dir).ok();
            builder = builder.data_directory(dir.clone());
        }
        match builder.build() {
            Ok(window) => {
                tracing::info!(webview_data_dir = %label, "窗口已创建");
                return Ok(window);
            }
            Err(err) => {
                tracing::warn!(webview_data_dir = %label, ?err, "该 WebView2 目录建窗口失败，换下一个");
                errors.push((label, format!("{err:?}")));
            }
        }
    }
    Err(errors)
}
pub fn run() {
    let test = isolation::TestPaths::from_env().expect("拒绝启动未隔离的测试实例");
    tauri::Builder::default()
        .setup(move |app| {
            let candidates = match &test {
                Some(paths) => vec![paths.data.clone()],
                None => data_dir_candidates(app.handle()),
            };

            // 日志目录候选：LEGERE_LOG_DIR 优先，其次各数据目录下的 logs/；全部失败也不 panic。
            let mut log_candidates: Vec<PathBuf> = Vec::new();
            if let Some(dir) = std::env::var_os("LEGERE_LOG_DIR") {
                log_candidates.push(PathBuf::from(dir));
            }
            log_candidates.extend(candidates.iter().map(|d| d.join("logs")));
            if let Some(paths) = &test {
                log_candidates = vec![paths.logs.clone()];
            }
            match logging::init(&log_candidates) {
                Ok(guard) => {
                    tracing::info!(
                        log_dir = ?guard.log_dir,
                        version = commands::VERSION,
                        candidates = ?candidates,
                        "Legere 启动"
                    );
                    app.manage(guard);
                }
                Err(err) => {
                    if test.is_some() { return Err(err.into()); }
                    eprintln!("日志初始化失败（继续运行）: {err}");
                }
            }

            // 数据目录：取第一个可写候选。
            let data_dir = candidates
                .iter()
                .find(|dir| logging::probe_directory(dir).is_ok())
                .cloned()
                .or_else(|| test.is_none().then(|| std::env::temp_dir().join("legere")))
                .ok_or("隔离数据目录不可写")?;
            tracing::info!(?data_dir, "数据目录已选定");

            app.manage(AppState::new(data_dir.clone()));

            // 先建窗口：即使后端全挂，用户也要看到界面与原因。
            //
            // 为什么这里要「多目录重试」：WebView2 的用户数据目录同一时刻只能被一个进程占用，
            // 抢不到时 CreateWebview 直接返回 0x800700AA（ERROR_BUSY，「请求的资源在使用中」）。
            // 以前遇到这种情况只写一个 startup-error.txt 就没有窗口了 —— 用户看到的就是
            // 「窗口闪一下然后消失」（双击连按两次、或上一个进程的 WebView2 还没退干净都会触发）。
            // 现在依次尝试：显式指定的目录 → WebView2 默认目录 → 数据目录下的唯一目录，
            // 只要有一个能建出窗口，应用就能正常启动。
            match build_main_window(app.handle(), &data_dir, test.as_ref()) {
                Ok(_) => tracing::info!("窗口已创建"),
                Err(errors) => {
                    if test.is_some() { return Err(format!("隔离窗口创建失败 {errors:?}").into()); }
                    tracing::error!(?errors, "窗口创建失败（已尝试全部 WebView2 数据目录）");
                    eprintln!("window build failed: {errors:?}");
                    // release 没有控制台：把原因写到 exe 同级，避免「双击后什么都没有」。
                    if let Ok(exe) = std::env::current_exe() {
                        if let Some(dir) = exe.parent() {
                            let mut msg = String::from("窗口创建失败：所有 WebView2 数据目录都不可用\n");
                            msg.push_str(&format!("应用数据目录: {}\n\n", data_dir.display()));
                            for (candidate, error) in &errors {
                                msg.push_str(&format!("- {} => {}\n", candidate, error));
                            }
                            msg.push_str("\n处理建议：\n  1. 关闭其它 Legere 窗口后重试；\n  2. 仍失败可把 WebView2 默认目录下的 EBWebView 改名后再启动；\n  3. 三个目录全失败时，先检查这个 exe 的完整性标签：\n     icacls legere.exe\n     若出现 \"Low Mandatory Level\"，说明它是被低完整性进程构建出来的：低完整性进程\n     既写不了 AppData，也起不了 WebView2。执行下面这行改回 Medium 后重试：\n     icacls legere.exe /setintegritylevel Medium\n");
                            let _ = std::fs::write(dir.join("startup-error.txt"), msg);
                        }
                        // 没有窗口就不要留一个僵尸进程在后台：任务管理器里会看到一个「看不见的 Legere」，
                        // 反而让人以为启动成功了。
                        eprintln!("no window could be created, exiting");
                        std::process::exit(1);
                    }
                }
            }
            // 再开数据库：失败只登记错误，不阻断启动。
            let db_path = data_dir.join("legere.db");
            match db::Db::open(&db_path) {
                Ok(handle) => {
                    tracing::info!(
                        db = ?handle.path(),
                        fts5 = handle.capabilities().fts5,
                        contentless_delete = handle.capabilities().contentless_delete,
                        "数据库就绪"
                    );
                    app.state::<AppState>().install_db(handle);
                }
                Err(err) => {
                    if test.is_some() { return Err(format!("隔离数据库打开失败 {err:?}").into()); }
                    tracing::error!(?err, "数据库初始化失败（降级运行）");
                    eprintln!("数据库初始化失败（降级运行）: {err:?}");
                    if let Some(state) = app.try_state::<AppState>() {
                        state.set_db_error(format!("{err:?}"));
                    }
                }
            }

            // 为已启用的库根启动文件监控（触发器，真正的 diff 在 scan_root）。
            if let Some(state) = app.try_state::<AppState>() {
                let repos = db::repo::SqlRepos;
                let roots = state
                    .with_db(|db| {
                        db.with_read(|conn| db::repo::LibraryRootRepo::list(&repos, conn))
                    })
                    .unwrap_or_default();
                for root in roots.into_iter().filter(|r| r.enabled) {
                    if let Some(watcher) = library::watch::start_watcher(
                        app.handle().clone(),
                        root.id,
                        PathBuf::from(&root.path),
                    ) {
                        state.keep_watcher(root.id, watcher);
                        tracing::info!(root_id = root.id, path = %root.path, "已启动文件监控");
                    } else {
                        tracing::warn!(root_id = root.id, path = %root.path, "文件监控启动失败");
                    }
                }
            }

            // 索引工作线程（M10）：随应用启动一次。
            if let Some(state) = app.try_state::<AppState>() {
                state.index.spawn_worker(app.handle().clone());
                tracing::info!("索引工作线程已启动");
            }

            if let Some(paths) = &test {
                let db = app.state::<AppState>().db().map_err(|e| format!("数据库未就绪 {e:?}"))?;
                paths.ready(db.path(), &app.state::<logging::LogGuard>().log_dir)?;
            }
            app.emit(
                contracts::evt::E_APP_READY,
                contracts::evt::AppReadyPayload { version: commands::VERSION.to_string() },
            )
            .ok();

            Ok(())
        })
        .register_asynchronous_uri_scheme_protocol(PDF_SCHEME, |app, request, responder| {
            if request.method() == tauri::http::Method::OPTIONS {
                responder.respond(protocol::build_preflight_response());
                return;
            }
            let handle = app.app_handle().clone();
            tauri::async_runtime::spawn_blocking(move || {
                let (response, held) = protocol::serve::serve(&handle.state::<AppState>(), request);
                responder.respond(response);
                drop(held);
            });
        })
        .on_window_event(|window, event| {
            if window.label() != WINDOW_LABEL {
                return;
            }
            if matches!(event, tauri::WindowEvent::CloseRequested { .. }) {
                tracing::debug!("window.close_requested");
            }
            if matches!(event, tauri::WindowEvent::Destroyed) {
                tracing::debug!("window.destroyed");
                if let Some(state) = window.try_state::<AppState>() {
                    state.index.shutdown();
                    let watchers = state.watchers.lock().map(|mut w| std::mem::take(&mut *w));
                    drop(watchers);
                    state.pdf_cache.clear();
                    tracing::debug!("window.resources_released");
                }
            }
        })
        .invoke_handler(tauri::generate_handler![
            commands::ping,
            commands::app_info,
            commands::db_integrity_check,
            commands::library::library_root_list,
            commands::library::library_root_add,
            commands::library::library_root_remove,
            commands::library::library_scan_start,
            commands::library::library_scan_now,
            commands::library::library_pick_folder,
            commands::library::library_directory,
            commands::library::library_resume,
            commands::library::document_list,
            commands::library::document_recent,
            commands::library::document_reading_history,
            commands::library::document_get,
            commands::library::document_url,
            commands::library::document_text,
            commands::library::document_touch_opened,
            commands::library::document_record_delete,
            commands::library::library_root_update,
            commands::library::library_root_replace,
            commands::index::index_enqueue,
            commands::index::index_cancel,
            commands::index::index_status,
            commands::index::index_pause,
            commands::index::index_rebuild_all,
            commands::index::search_global,
            commands::index::search_global_count,
            commands::misc::bookmark_list,
            commands::misc::bookmark_create,
            commands::misc::bookmark_update,
            commands::misc::bookmark_delete,
            commands::misc::progress_get,
            commands::misc::progress_save,
            commands::misc::settings_get_all,
            commands::misc::settings_set
        ])
        .run(tauri::generate_context!())
        .expect("Legere 启动失败");
}
