//! Fenêtres overlay (une par écran), plein écran, fenêtre de réglages et zone de notification.
use crate::{drag, patch_settings, App};
use serde_json::{json, Value};
use std::{collections::HashMap, sync::mpsc::Receiver, thread, time::Duration};
use tauri::{
    menu::{CheckMenuItem, Menu, MenuItem, MenuItemKind, PredefinedMenuItem, Submenu},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    utils::config::WindowEffectsConfig,
    window::Effect,
    AppHandle, Emitter, Listener, Manager, Theme, WebviewUrl, WebviewWindow, WebviewWindowBuilder, WindowEvent, Wry,
};

use windows::{
    core::{HSTRING, PCWSTR},
    Win32::{
        Graphics::Gdi::{EnumDisplayDevicesW, DISPLAY_DEVICEW},
        UI::WindowsAndMessaging::EDD_GET_DEVICE_INTERFACE_NAME,
    },
};

const OVERLAY: &str = "overlay-";
const FULL_SCREEN: &str = "full";

/// Identifiant du moniteur branché sur cette sortie : son modèle et sa prise. Le nom de la sortie, comme
/// `\\.\DISPLAY1`, change au fil des veilles et des branchements ; il ne sert qu'à défaut.
pub fn screen_id(output: &str) -> String {
    let mut monitor = DISPLAY_DEVICEW { cb: size_of::<DISPLAY_DEVICEW>() as u32, ..Default::default() };
    let name = HSTRING::from(output);
    let found = unsafe { EnumDisplayDevicesW(PCWSTR(name.as_ptr()), 0, &mut monitor, EDD_GET_DEVICE_INTERFACE_NAME) };
    let id = String::from_utf16_lossy(&monitor.DeviceID);
    let id = id.trim_end_matches('\0');
    if found.as_bool() && !id.is_empty() { id.into() } else { output.into() }
}

/// Aligne les fenêtres sur les écrans branchés, à chaque réglage modifié et toutes les 2 s
/// (branchement à chaud, changement d'échelle, sortie de veille).
pub fn overlay_loop(app: AppHandle, refreshed: Receiver<()>) {
    loop {
        if let Err(e) = sync_overlays(&app) {
            eprintln!("overlay : {e}");
        }
        let _ = refreshed.recv_timeout(Duration::from_secs(2));
    }
}

fn sync_overlays(app: &AppHandle) -> tauri::Result<()> {
    let settings = app.state::<App>().settings.lock().unwrap().clone();
    let mut wanted = HashMap::new();
    for monitor in app.available_monitors()? {
        let name = monitor.name().cloned().unwrap_or_default();
        if settings.visible && !settings.disabled_screens.contains(&screen_id(&name)) {
            let id: String = name.chars().filter(char::is_ascii_alphanumeric).collect();
            wanted.insert(format!("{OVERLAY}{id}"), *monitor.work_area());
        }
    }
    for (label, window) in app.webview_windows() {
        if label.starts_with(OVERLAY) && !wanted.contains_key(&label) {
            window.destroy()?;
            drag::set_area(&label, None);
        }
    }
    for (label, area) in wanted {
        let window = match app.get_webview_window(&label) {
            Some(window) => window,
            None => {
                let window = WebviewWindowBuilder::new(app, &label, WebviewUrl::App("overlay.html".into()))
                    .title("MyVerse")
                    .transparent(true)
                    .decorations(false)
                    .shadow(false)
                    .always_on_top(true)
                    .skip_taskbar(true)
                    .resizable(false)
                    .focused(false)
                    .focusable(false)
                    .visible(false)
                    .build()?;
                window.set_ignore_cursor_events(true)?;
                window
            }
        };
        if window.outer_position()? != area.position {
            window.set_position(area.position)?;
        }
        if window.inner_size()? != area.size {
            window.set_size(area.size)?;
        }
        // Gardé caché derrière le plein écran : le widget revient ainsi sans attendre.
        let show = app.state::<App>().full_screen.lock().unwrap().as_ref() != Some(&label);
        if window.is_visible()? != show {
            if show { window.show() } else { window.hide() }?;
        }
    }
    Ok(())
}

/// Crée la fenêtre, transparente et encore cachée : elle se montre une fois son contenu prêt.
pub fn open_full_screen(from: &WebviewWindow, [left, top, right, bottom]: [f64; 4]) -> tauri::Result<()> {
    let app = from.app_handle();
    let Some(monitor) = from.current_monitor()? else { return Ok(()) };
    if let Some(window) = app.get_webview_window(FULL_SCREEN) {
        window.show()?;
        return window.set_focus();
    }
    // La barre des tâches décale l'overlay, pas le plein écran.
    let (origin, scale) = (from.outer_position()?, monitor.scale_factor());
    let x = f64::from(origin.x - monitor.position().x) / scale;
    let y = f64::from(origin.y - monitor.position().y) / scale;
    let cover = [left + x, top + y, right + x, bottom + y];
    *app.state::<App>().full_screen_from.lock().unwrap() = Some((from.label().to_string(), cover));
    let window = WebviewWindowBuilder::new(app, FULL_SCREEN, WebviewUrl::App("full.html".into()))
        .title("MyVerse")
        .decorations(false)
        .shadow(false)
        .transparent(true)
        .visible(false)
        .build()?;
    let handle = app.clone();
    window.on_window_event(move |event| {
        // Quelle que soit la façon de fermer, l'affichage habituel revient.
        if let WindowEvent::Destroyed = event {
            leave_full_screen(&handle);
        }
    });
    window.set_position(*monitor.position())?;
    window.set_fullscreen(true)
}

pub fn show_full_screen(window: &WebviewWindow) -> tauri::Result<Option<[f64; 4]>> {
    window.show()?;
    window.set_focus()?;
    let app = window.app_handle().clone();
    let state = app.state::<App>();
    let Some((overlay, cover)) = state.full_screen_from.lock().unwrap().clone() else { return Ok(None) };
    app.emit_to(&overlay, "away", true)?;
    *state.full_screen.lock().unwrap() = Some(overlay);
    let app = app.clone();
    thread::spawn(move || {
        thread::sleep(Duration::from_millis(450)); // le temps que le widget s'efface
        let _ = app.state::<App>().refresh_windows.lock().unwrap().send(());
    });
    Ok(Some(cover))
}

pub fn leave_full_screen(app: &AppHandle) {
    let state = app.state::<App>();
    let Some(overlay) = state.full_screen.lock().unwrap().take() else { return };
    if let Some(window) = app.get_webview_window(&overlay) {
        let _ = window.show();
    }
    let _ = app.emit_to(&overlay, "away", false);
    let _ = state.refresh_windows.lock().unwrap().send(());
}

pub fn open_settings(app: &AppHandle) {
    let app = app.clone();
    // Créer une fenêtre depuis un gestionnaire d'événement synchrone bloque WebView2.
    thread::spawn(move || {
        if let Some(window) = app.get_webview_window("settings") {
            let _ = window.unminimize();
            let _ = window.set_focus();
            return;
        }
        let built = WebviewWindowBuilder::new(&app, "settings", WebviewUrl::App("index.html".into()))
            .title("MyVerse")
            .inner_size(960.0, 780.0)
            .min_inner_size(560.0, 480.0)
            .center()
            // Verre dépoli de Windows : le bureau se devine derrière la fenêtre.
            .transparent(true)
            .theme(Some(Theme::Dark))
            .effects(WindowEffectsConfig { effects: vec![Effect::Acrylic], ..Default::default() })
            .build();
        if let Err(e) = built {
            eprintln!("réglages : {e}");
        }
    });
}

/// Texte d'un élément du menu, en français puis en anglais.
fn menu_text(id: &str) -> (&'static str, &'static str) {
    match id {
        "visible" => ("Afficher à l'écran", "Show on screen"),
        "locked" => ("Verrouiller (les clics passent au travers)", "Lock (clicks go through)"),
        "displays" => ("Affichage", "Display"),
        "display:lyrics" => ("Paroles", "Lyrics"),
        "display:cover" => ("Pochette", "Album cover"),
        "effects" => ("Animation", "Animation"),
        "effect:karaoke" => ("Karaoké", "Karaoke"),
        "effect:drift" => ("Dérive 3D", "3D drift"),
        "effect:wall" => ("Grand mur", "Big wall"),
        "effect:focus" => ("Mise au point", "Focus"),
        "effect:messages" => ("Messages", "Messages"),
        "settings" => ("Réglages…", "Settings…"),
        "quit" => ("Quitter", "Quit"),
        _ => ("", ""),
    }
}

/// Met les textes et les coches du menu en accord avec les réglages.
fn refresh_menu(items: Vec<MenuItemKind<Wry>>, settings: &Value) -> tauri::Result<()> {
    for item in items {
        let id = item.id().as_ref().to_string();
        let (fr, en) = menu_text(&id);
        let text = if settings["language"] == "en" { en } else { fr };
        match item {
            MenuItemKind::MenuItem(item) => item.set_text(text)?,
            MenuItemKind::Submenu(menu) => {
                menu.set_text(text)?;
                refresh_menu(menu.items()?, settings)?;
            }
            MenuItemKind::Check(item) => {
                item.set_text(text)?;
                item.set_checked(match id.split_once(':') {
                    Some((key, value)) => settings[key] == value,
                    None => settings[&id] == true,
                })?;
            }
            _ => {}
        }
    }
    Ok(())
}

pub fn create_tray(app: &AppHandle) -> tauri::Result<()> {
    // Chaque choix porte l'identifiant « réglage:valeur ».
    let check = |id: &str| CheckMenuItem::with_id(app, id, "", true, false, None::<&str>);
    let plain = |id: &str| MenuItem::with_id(app, id, "", true, None::<&str>);
    let menu = Menu::with_items(
        app,
        &[
            &check("visible")?,
            &check("locked")?,
            &Submenu::with_id_and_items(
                app, "displays", "", true,
                &[&check("display:lyrics")?, &check("display:cover")?],
            )?,
            &Submenu::with_id_and_items(
                app, "effects", "", true,
                &[
                    &check("effect:karaoke")?, &check("effect:drift")?, &check("effect:wall")?,
                    &check("effect:focus")?, &check("effect:messages")?,
                ],
            )?,
            &PredefinedMenuItem::separator(app)?,
            &plain("settings")?,
            &plain("quit")?,
        ],
    )?;
    refresh_menu(menu.items()?, &json!(&*app.state::<App>().settings.lock().unwrap()))?;

    let shown = menu.clone();
    app.listen_any("settings", move |event| {
        let Ok(settings) = serde_json::from_str::<Value>(event.payload()) else { return };
        if let Err(e) = shown.items().and_then(|items| refresh_menu(items, &settings)) {
            eprintln!("menu : {e}");
        }
    });

    TrayIconBuilder::<Wry>::new()
        .icon(app.default_window_icon().expect("icône fournie par tauri.conf.json").clone())
        .tooltip("MyVerse")
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| {
            let id = event.id().as_ref().to_string();
            match id.as_str() {
                "settings" => return open_settings(app),
                "quit" => return app.exit(0),
                _ => {}
            }
            let app = app.clone();
            // Hors du fil principal, qui ne doit jamais attendre le verrou des réglages.
            thread::spawn(move || {
                let patch = match id.split_once(':') {
                    Some((key, value)) => json!({ key: value }),
                    None => {
                        let settings = json!(&*app.state::<App>().settings.lock().unwrap());
                        json!({ &id: settings[&id] != true })
                    }
                };
                if let Err(e) = patch_settings(&app, patch) {
                    eprintln!("{e}");
                }
            });
        })
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click { button: MouseButton::Left, button_state: MouseButtonState::Up, .. } = event {
                open_settings(tray.app_handle());
            }
        })
        .build(app)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_screen_is_known_by_its_monitor_or_by_its_name() {
        assert_eq!(screen_id("inconnu"), "inconnu");
        // Première sortie allumée de ce PC, s'il a un écran.
        let mut output = DISPLAY_DEVICEW { cb: size_of::<DISPLAY_DEVICEW>() as u32, ..Default::default() };
        let lit = (0..16).any(|i| unsafe { EnumDisplayDevicesW(None, i, &mut output, 0) }.as_bool() && output.StateFlags.0 & 1 != 0);
        if lit {
            let id = screen_id(String::from_utf16_lossy(&output.DeviceName).trim_end_matches('\0'));
            assert!(id.starts_with(r"\\?\DISPLAY#"), "{id}");
        }
    }
}
