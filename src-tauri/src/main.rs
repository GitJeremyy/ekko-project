#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod audio;
mod drag;
mod lookup;
mod media;
mod settings;
mod volume;
mod windows_ui;

use lookup::{Lyrics, Seen};
use media::{Image, Snapshot, Track};
use serde::Serialize;
use serde_json::{json, Value};
use settings::Settings;
use std::{
    path::PathBuf,
    sync::{
        atomic::{AtomicU32, Ordering::Relaxed},
        mpsc::{channel, Sender},
        Mutex,
    },
    thread,
    time::{Duration, Instant},
};
use tauri::{AppHandle, Emitter, Manager, RunEvent, WebviewWindow};
use tauri_plugin_autostart::ManagerExt;

const POLL: Duration = Duration::from_millis(250);
const RETRY: Duration = Duration::from_secs(30);

/// Tout ce qui décrit le morceau en cours, envoyé d'un bloc aux fenêtres.
#[derive(Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
struct Now {
    track: Option<Track>,
    /// `searching`, `ready`, `missing` ou `error`.
    status: &'static str,
    lyrics: Option<Lyrics>,
    /// Spotify joue le clip, pas la version audio.
    clip: bool,
    cover: Option<String>,
    error: Option<String>,
}

struct App {
    settings_file: PathBuf,
    settings: Mutex<Settings>,
    now: Mutex<Now>,
    snapshot: Mutex<Option<Snapshot>>,
    /// Overlay d'où le plein écran a été ouvert, et sa pochette (gauche, haut, droite, bas, en pixels CSS de l'écran).
    full_screen_from: Mutex<Option<(String, [f64; 4])>>,
    /// Overlay remplacé par le plein écran, tant que celui-ci est affiché.
    full_screen: Mutex<Option<String>>,
    /// Réveille le gestionnaire de fenêtres après un changement de réglage.
    refresh_windows: Mutex<Sender<()>>,
}

fn update_now(app: &AppHandle, change: impl FnOnce(&mut Now)) {
    let state = app.state::<App>();
    // Émis sous verrou pour que les fenêtres reçoivent les états dans l'ordre.
    let mut now = state.now.lock().unwrap();
    change(&mut now);
    let _ = app.emit("now", &*now);
}

/// N'applique le résultat d'une recherche que si le morceau n'a pas changé entre-temps.
fn update_track(app: &AppHandle, track: &Track, change: impl FnOnce(&mut Now)) {
    let current = app.state::<App>().now.lock().unwrap().track.as_ref() == Some(track);
    if current {
        update_now(app, |now| {
            if now.track.as_ref() == Some(track) {
                change(now)
            }
        });
    }
}

fn set_snapshot(app: &AppHandle, snapshot: Option<Snapshot>) {
    let state = app.state::<App>();
    let mut last = state.snapshot.lock().unwrap();
    if *last != snapshot {
        *last = snapshot;
        let _ = app.emit("snapshot", &*last);
    }
}

fn cache_dir(app: &AppHandle) -> PathBuf {
    app.path().app_cache_dir().unwrap_or_else(|_| std::env::temp_dir().join("MyVerse"))
}

/// Numéro de la dernière recherche lancée : une plus ancienne, qui finirait après elle, est ignorée.
static SEARCH: AtomicU32 = AtomicU32::new(0);

/// Cherche les paroles et la pochette en grand ; à défaut, celle-ci est l'image de Spotify.
fn search(app: &AppHandle, track: Track, image: Option<Image>) {
    let id = SEARCH.fetch_add(1, Relaxed) + 1;
    let app = app.clone();
    thread::spawn(move || {
        let dir = cache_dir(&app);
        let seen = lookup::recognize(&dir, &track, image.as_ref()).unwrap_or_else(|e| {
            eprintln!("pochette : {e}");
            Seen { clip: image.as_ref().is_some_and(|i| i.clip), cover: None }
        });
        let update = |change: &dyn Fn(&mut Now)| {
            if SEARCH.load(Relaxed) == id {
                update_track(&app, &track, change);
            }
        };
        thread::scope(|scope| {
            scope.spawn(|| {
                let large = seen.cover.as_ref().and_then(|url| lookup::cover(url).ok());
                if let Some(cover) = large.or(image.map(|i| i.url)) {
                    update(&|now| now.cover = Some(cover.clone()));
                }
            });
            let lyrics = lookup::lyrics(&dir, &track, seen.clip);
            update(&|now| {
                now.clip = seen.clip;
                match &lyrics {
                    Ok(found) => {
                        now.status = if found.is_some() { "ready" } else { "missing" };
                        now.lyrics = found.clone();
                    }
                    Err(e) => {
                        now.status = "error";
                        now.error = Some(e.clone());
                    }
                }
            });
        });
    });
}

fn capture_loop(app: AppHandle) {
    let mut manager = None;
    let mut seen: Option<(Track, Instant)> = None;
    // Étapes déjà faites pour le titre courant : recherches lancées, nombre de lectures de l'image de Spotify.
    let (mut searched_at, mut reads) = (None::<Instant>, 0);
    let mut image: Option<Image> = None;
    // Album et image du titre d'avant.
    let mut previous: (String, Option<Image>) = Default::default();

    loop {
        thread::sleep(POLL);
        if manager.is_none() {
            manager = media::manager().ok();
        }
        let Some(m) = &manager else { continue };
        let session = match media::spotify_session(m) {
            Ok(Some(s)) => s,
            other => {
                if other.is_err() {
                    manager = None; // service multimédia redémarré, par exemple après une veille
                }
                if seen.take().is_some() {
                    set_snapshot(&app, None);
                    update_now(&app, |now| *now = Now::default());
                }
                continue;
            }
        };
        let Ok(Some((track, snapshot))) = media::read(&session) else { continue };
        set_snapshot(&app, Some(snapshot));

        let since = match &seen {
            Some((t, at)) if *t == track => at.elapsed(),
            _ => {
                seen = Some((track.clone(), Instant::now()));
                (searched_at, reads, image) = (None, 0, None);
                update_now(&app, |now| {
                    *now = Now { track: Some(track.clone()), status: "searching", ..Default::default() }
                });
                continue;
            }
        };
        // Titre, durée et image n'arrivent pas ensemble : on attend que le titre se stabilise.
        if since < 2 * POLL || track.duration_ms == 0 {
            continue;
        }
        // L'image est relue une fois, au cas où la première serait celle du titre précédent.
        let late = since >= 10 * POLL;
        let mut fresh = false;
        if reads == 0 || (reads == 1 && late) {
            let read = media::image(&session).ok();
            let leftover = read.is_some() && read == previous.1 && track.album != previous.0;
            if leftover && !late {
                continue;
            }
            reads += 1;
            fresh = reads == 1 || (read.is_some() && read != image);
            if fresh {
                image = read;
                previous = (track.album.clone(), image.clone());
            }
        }
        let (failed, bare) = {
            let state = app.state::<App>();
            let now = state.now.lock().unwrap();
            (now.status == "error", now.cover.is_none())
        };
        if fresh || (failed && searched_at.is_some_and(|at| at.elapsed() > RETRY)) {
            searched_at = Some(Instant::now());
            search(&app, track.clone(), image.clone());
        } else if let Some(image) = image.as_ref().filter(|_| bare && late) {
            // La recherche tarde : l'image de Spotify en attendant.
            update_track(&app, &track, |now| now.cover = Some(image.url.clone()));
        }
    }
}

pub fn patch_settings(app: &AppHandle, patch: Value) -> Result<(), String> {
    let state = app.state::<App>();
    let mut settings = state.settings.lock().unwrap();
    *settings = settings.patched(patch)?;
    drag::set_locked(settings.locked);
    let _ = app.emit("settings", &*settings);
    let _ = state.refresh_windows.lock().unwrap().send(());
    settings.save(&state.settings_file)
}

#[tauri::command]
async fn update_settings(app: AppHandle, patch: Value) -> Result<(), String> {
    patch_settings(&app, patch)
}

// Les commandes sont `async` pour ne jamais prendre un verrou sur le fil principal : celui qui
// tient le verrou peut attendre ce fil (menu, fenêtres), d'où un interblocage.
#[tauri::command]
async fn get_state(app: AppHandle) -> Value {
    let state = app.state::<App>();
    json!({
        "settings": &*state.settings.lock().unwrap(),
        "now": &*state.now.lock().unwrap(),
        "snapshot": &*state.snapshot.lock().unwrap(),
    })
}

/// Zone de l'affichage et boutons qu'elle contient, en pixels CSS : gauche, haut, droite, bas.
#[tauri::command]
async fn set_hit_area(
    window: WebviewWindow,
    area: Option<[f64; 4]>,
    buttons: Vec<(String, [f64; 4])>,
) -> Result<(), String> {
    let scale = window.scale_factor().map_err(|e| e.to_string())?;
    let origin = window.outer_position().map_err(|e| e.to_string())?;
    let on_screen = |[l, t, r, b]: [f64; 4]| {
        let px = |v: f64, from: i32| (v * scale).round() as i32 + from;
        [px(l, origin.x), px(t, origin.y), px(r, origin.x), px(b, origin.y)]
    };
    let buttons = buttons.into_iter().map(|(action, area)| (action, on_screen(area))).collect();
    drag::set_area(window.label(), area.map(|area| (on_screen(area), buttons)));
    Ok(())
}

/// Boutons du plein écran. Ceux de l'overlay passent par `drag`.
#[tauri::command]
async fn control(action: String) -> Result<(), String> {
    media::control(&action).map_err(|e| e.to_string())
}

#[tauri::command]
async fn seek(at: f64) -> Result<(), String> {
    media::seek_to(at.clamp(0.0, 1.0)).map_err(|e| e.to_string())
}

#[tauri::command]
async fn get_volume() -> Result<Option<f32>, String> {
    volume::get().map_err(|e| e.to_string())
}

#[tauri::command]
async fn set_volume(level: f32) -> Result<(), String> {
    volume::set(level).map_err(|e| e.to_string())
}

/// Prépare le plein écran sur l'écran de cet overlay. `cover` : place de sa pochette, en pixels CSS.
#[tauri::command]
async fn open_full_screen(window: WebviewWindow, cover: [f64; 4]) -> Result<(), String> {
    windows_ui::open_full_screen(&window, cover).map_err(|e| e.to_string())
}

/// Appelé par le plein écran une fois prêt. Renvoie la place de la pochette du widget.
#[tauri::command]
async fn show_full_screen(window: WebviewWindow) -> Result<Option<[f64; 4]>, String> {
    windows_ui::show_full_screen(&window).map_err(|e| e.to_string())
}

/// Le widget revient ; le plein écran se ferme lui-même, une fois sa transition finie.
#[tauri::command]
async fn leave_full_screen(app: AppHandle) {
    windows_ui::leave_full_screen(&app);
}

#[tauri::command]
async fn close_full_screen(window: WebviewWindow) -> Result<(), String> {
    window.close().map_err(|e| e.to_string())
}

#[tauri::command]
async fn list_screens(app: AppHandle) -> Result<Vec<Value>, String> {
    let screens = app.available_monitors().map_err(|e| e.to_string())?;
    Ok(screens
        .iter()
        .map(|m| json!({ "id": windows_ui::screen_id(m.name().map_or("", |n| n)), "width": m.size().width, "height": m.size().height }))
        .collect())
}

#[tauri::command]
async fn diagnose() -> Value {
    let session = media::manager().and_then(|m| media::spotify_session(&m));
    json!({
        "running": media::spotify_process().is_some(),
        "session": matches!(session, Ok(Some(_))),
        "error": session.err().map(|e| e.to_string()),
    })
}

#[tauri::command]
async fn get_autostart(app: AppHandle) -> Result<bool, String> {
    app.autolaunch().is_enabled().map_err(|e| e.to_string())
}

#[tauri::command]
async fn set_autostart(app: AppHandle, enabled: bool) -> Result<(), String> {
    let auto = app.autolaunch();
    if enabled { auto.enable() } else { auto.disable() }.map_err(|e| e.to_string())
}

fn main() {
    tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _, _| windows_ui::open_settings(app)))
        .plugin(tauri_plugin_autostart::init(
            tauri_plugin_autostart::MacosLauncher::LaunchAgent,
            Some(vec!["--hidden"]),
        ))
        .invoke_handler(tauri::generate_handler![
            get_state,
            update_settings,
            set_hit_area,
            control,
            seek,
            get_volume,
            set_volume,
            open_full_screen,
            show_full_screen,
            leave_full_screen,
            close_full_screen,
            list_screens,
            diagnose,
            get_autostart,
            set_autostart
        ])
        .setup(|app| {
            let settings_file = app.path().app_config_dir()?.join("settings.json");
            let (refresh, refreshed) = channel();
            let settings = Settings::load(&settings_file);
            drag::set_locked(settings.locked);
            app.manage(App {
                settings: Mutex::new(settings),
                settings_file,
                now: Mutex::default(),
                snapshot: Mutex::default(),
                full_screen_from: Mutex::default(),
                full_screen: Mutex::default(),
                refresh_windows: Mutex::new(refresh),
            });
            windows_ui::create_tray(app.handle())?;
            let handle = app.handle().clone();
            thread::spawn(move || windows_ui::overlay_loop(handle, refreshed));
            let handle = app.handle().clone();
            thread::spawn(move || capture_loop(handle));
            let handle = app.handle().clone();
            thread::spawn(move || drag::run(handle));
            let handle = app.handle().clone();
            thread::spawn(move || audio::run(handle));
            // Après une mise à jour, le démarrage avec Windows doit viser le programme actuel.
            #[cfg(not(debug_assertions))]
            if app.autolaunch().is_enabled().unwrap_or(false) {
                let _ = app.autolaunch().enable();
            }
            if !std::env::args().any(|a| a == "--hidden") {
                windows_ui::open_settings(app.handle());
            }
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("MyVerse n'a pas pu démarrer")
        .run(|_, event| {
            // Fermer les fenêtres laisse l'application dans la zone de notification.
            if let RunEvent::ExitRequested { code: None, api, .. } = event {
                api.prevent_exit();
            }
        });
}
