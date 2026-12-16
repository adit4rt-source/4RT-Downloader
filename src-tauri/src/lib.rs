mod automation;
mod bridge;
mod commands;
mod engine;
mod limiter;
mod model;
mod popups;
mod segments;
mod store;
mod themes;
mod torrent;
mod util;

use engine::Engine;
use std::sync::Arc;
use std::time::Duration;
use tauri::menu::{Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Manager, RunEvent, WindowEvent};

/// True when the app was started with `--minimized` (autostart at login): the
/// window then stays in the tray until the user opens it.
pub struct LaunchedHidden(pub bool);

fn show_main_window(app: &AppHandle) {
    if let Some(win) = app.get_webview_window("main") {
        let _ = win.show();
        let _ = win.unminimize();
        let _ = win.set_focus();
    }
}

/// Pause everything, flush to disk, then exit. Safe to call more than once.
fn quit_gracefully(app: &AppHandle) {
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        if let Some(engine) = app.try_state::<Arc<Engine>>() {
            let engine = Arc::clone(&engine);
            engine.shutdown().await;
        }
        app.exit(0);
    });
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let launched_hidden = std::env::args().any(|a| a == "--minimized");

    let mut builder = tauri::Builder::default();

    // Must be the first plugin: a second launch just brings the first one forward.
    #[cfg(desktop)]
    {
        builder = builder.plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            show_main_window(app);
        }));
        builder = builder.plugin(tauri_plugin_autostart::init(
            tauri_plugin_autostart::MacosLauncher::LaunchAgent,
            Some(vec!["--minimized"]),
        ));
    }

    let app = builder
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_notification::init())
        .manage(LaunchedHidden(launched_hidden))
        .setup(move |app| {
            // `FOURRT_DATA_DIR` keeps every piece of state in a folder of your
            // choice (portable installs, or a throw-away profile for testing).
            let data_dir = std::env::var_os("FOURRT_DATA_DIR")
                .filter(|v| !v.is_empty())
                .map(std::path::PathBuf::from)
                .unwrap_or_else(|| {
                    app.path()
                        .app_data_dir()
                        .expect("failed to resolve app data dir")
                });
            let download_dir = app
                .path()
                .download_dir()
                .unwrap_or_else(|_| data_dir.join("Downloads"));

            let engine = Engine::new(app.handle().clone(), data_dir, download_dir);
            app.manage(Arc::clone(&engine));

            engine.persist_settings();
            engine.start_ticker();
            automation::start_clipboard_watch(Arc::clone(&engine));
            bridge::start_bridge(Arc::clone(&engine));

            let show_i = MenuItem::with_id(app, "show", "Open 4RT", true, None::<&str>)?;
            let pause_i = MenuItem::with_id(app, "pause_all", "Pause all", true, None::<&str>)?;
            let resume_i = MenuItem::with_id(app, "resume_all", "Resume all", true, None::<&str>)?;
            let folder_i = MenuItem::with_id(
                app,
                "open_folder",
                "Open downloads folder",
                true,
                None::<&str>,
            )?;
            let quit_i = MenuItem::with_id(app, "quit", "Quit 4RT", true, None::<&str>)?;
            let sep1 = PredefinedMenuItem::separator(app)?;
            let sep2 = PredefinedMenuItem::separator(app)?;
            let menu = Menu::with_items(
                app,
                &[&show_i, &sep1, &pause_i, &resume_i, &folder_i, &sep2, &quit_i],
            )?;

            let mut tray_builder = TrayIconBuilder::with_id("main")
                .menu(&menu)
                .tooltip("4RT Download Manager")
                .show_menu_on_left_click(false)
                .on_menu_event(|app, event| match event.id.as_ref() {
                    "show" => show_main_window(app),
                    "pause_all" => {
                        if let Some(eng) = app.try_state::<Arc<Engine>>() {
                            eng.pause_all();
                        }
                    }
                    "resume_all" => {
                        if let Some(eng) = app.try_state::<Arc<Engine>>() {
                            eng.resume_all();
                        }
                    }
                    "open_folder" => {
                        use tauri_plugin_opener::OpenerExt;
                        if let Some(eng) = app.try_state::<Arc<Engine>>() {
                            let dir = eng.settings.lock().unwrap().download_dir.clone();
                            let _ = std::fs::create_dir_all(&dir);
                            let _ = app.opener().open_path(dir, None::<&str>);
                        }
                    }
                    "quit" => quit_gracefully(app),
                    _ => {}
                })
                .on_tray_icon_event(|tray, event| {
                    if let TrayIconEvent::Click {
                        button: MouseButton::Left,
                        button_state: MouseButtonState::Up,
                        ..
                    } = event
                    {
                        show_main_window(tray.app_handle());
                    }
                });

            if let Some(icon) = app.default_window_icon().cloned() {
                tray_builder = tray_builder.icon(icon);
            }
            let _ = tray_builder.build(app)?;

            // The window is created hidden so it never flashes blank; the UI calls
            // `app_ready` once it has rendered. If the page fails to load for any
            // reason, this fallback still makes the window reachable.
            if !launched_hidden {
                let handle = app.handle().clone();
                tauri::async_runtime::spawn(async move {
                    tokio::time::sleep(Duration::from_secs(4)).await;
                    show_main_window(&handle);
                });
            }

            Ok(())
        })
        .on_window_event(|window, event| {
            if window.label() != "main" {
                // Popup windows simply close; closing "New download" means Cancel.
                if let (WindowEvent::Destroyed, Some(token)) = (event, window.label().strip_prefix("start-")) {
                    if let Some(eng) = window.app_handle().try_state::<Arc<Engine>>() {
                        eng.popups.take(token);
                    }
                }
                return;
            }
            if let WindowEvent::CloseRequested { api, .. } = event {
                let app = window.app_handle();
                let to_tray = app
                    .try_state::<Arc<Engine>>()
                    .map(|eng| eng.settings.lock().unwrap().close_to_tray)
                    .unwrap_or(false);

                api.prevent_close();
                if to_tray {
                    let _ = window.hide();
                } else {
                    quit_gracefully(app);
                }
            }
        })
        .invoke_handler(tauri::generate_handler![
            commands::app_ready,
            commands::get_state,
            commands::probe_url,
            commands::probe_media,
            commands::probe_torrent,
            commands::pick_torrent_file,
            commands::torrent_details,
            commands::check_tools,
            commands::add_download,
            commands::pause_download,
            commands::pause_many,
            commands::pause_all,
            commands::resume_download,
            commands::resume_many,
            commands::resume_all,
            commands::remove_download,
            commands::remove_many,
            commands::redownload,
            commands::clear_completed,
            commands::get_settings,
            commands::save_settings,
            commands::pick_folder,
            commands::open_download,
            commands::reveal_download,
            commands::open_downloads_folder,
            commands::quit_app,
            commands::verify_checksum,
            commands::set_after_action,
            commands::pending_info,
            commands::probe_pending,
            commands::confirm_pending,
            commands::discard_pending,
            commands::show_progress,
        ])
        .build(tauri::generate_context!())
        .expect("error while building 4RT");

    app.run(|app_handle, event| {
        // Safety net for exits we did not start ourselves (e.g. the OS shutting
        // down): make sure the state on disk reflects "everything paused".
        if let RunEvent::Exit = event {
            if let Some(engine) = app_handle.try_state::<Arc<Engine>>() {
                engine.pause_all();
                engine.persist_downloads();
                engine.persist_settings();
            }
        }
    });
}
