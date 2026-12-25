//! Glisser les paroles à la souris pour les déplacer, ou leur bord pour les agrandir.
//!
//! L'overlay laisse passer tous les clics : il ne voit donc jamais la souris. Un crochet souris
//! retient l'appui gauche posé sur les paroles, puis tranche : glissé ou maintenu, il déplace les
//! paroles ; relâché aussitôt, c'est un clic, rejoué pour la fenêtre du dessous ou donné au bouton
//! de la barre d'action qui se trouve là. Un appui sur la barre de lecture ou de volume la règle.
use crate::{media, App};
use serde_json::json;
use std::{
    cell::RefCell,
    collections::HashMap,
    sync::{
        atomic::{AtomicBool, Ordering::Relaxed},
        Mutex, OnceLock,
    },
    thread,
    time::{Duration, Instant},
};
use tauri::{AppHandle, Emitter, Manager};
use windows::Win32::{
    Foundation::{LPARAM, LRESULT, POINT, WPARAM},
    System::LibraryLoader::GetModuleHandleW,
    UI::{
        Input::KeyboardAndMouse::{
            SendInput, INPUT, INPUT_0, INPUT_MOUSE, MOUSEEVENTF_LEFTDOWN, MOUSEEVENTF_LEFTUP, MOUSEINPUT,
        },
        WindowsAndMessaging::{
            CallNextHookEx, GetMessageW, KillTimer, SetTimer, SetWindowsHookExW, HC_ACTION, MSG,
            MSLLHOOKSTRUCT, WH_MOUSE_LL, WM_LBUTTONDOWN, WM_LBUTTONUP, WM_MOUSEMOVE, WM_MOUSEWHEEL, WM_TIMER,
        },
    },
};

const HOLD_MS: u32 = 300;
const JITTER_PX: i32 = 5;
const MOVE_EVERY: Duration = Duration::from_millis(12);
/// Noms donnés par l'interface aux barres à faire glisser : la lecture et le volume.
const TIMELINE: &str = "timeline";
const VOLUME: &str = "volume-rail";
/// Début du nom des bords à tirer, suivi du côté : `resize:1,-1` pour le coin en haut à droite.
const EDGE: &str = "resize:";
/// Début du nom des lignes du volet de paroles (`line:3`) et de son fond (`lines`), que la molette fait défiler.
const LINE: &str = "line";
/// Marque nos propres clics rejoués, pour ne pas les retenir à nouveau.
const REPLAYED: usize = 0x4D59_5645;

type Point = (i32, i32);
/// Gauche, haut, droite, bas, en pixels physiques de l'écran.
pub type Area = [i32; 4];

static APP: OnceLock<AppHandle> = OnceLock::new();
/// Zone de l'affichage, puis ses boutons. Un bouton sans nom arrête les clics sans rien faire.
type Zones = (Area, Vec<(String, Area)>);
static AREAS: Mutex<Option<HashMap<String, Zones>>> = Mutex::new(None);

/// Affichage verrouillé : il ne reçoit plus rien. Copie du réglage, dont le verrou ferait attendre le crochet.
static LOCKED: AtomicBool = AtomicBool::new(false);

pub fn set_locked(locked: bool) {
    LOCKED.store(locked, Relaxed);
}

/// Zones occupées par une fenêtre, ou `None` si elle n'affiche rien.
pub fn set_area(label: &str, area: Option<Zones>) {
    let mut areas = AREAS.lock().unwrap();
    let areas = areas.get_or_insert_default();
    match area {
        Some(area) => areas.insert(label.to_string(), area),
        None => areas.remove(label),
    };
}

/// Fenêtre située sous ce point et, s'il y en a un, bouton visé.
fn target_at((x, y): Point) -> Option<(String, Option<(String, Area)>)> {
    if LOCKED.load(Relaxed) {
        return None;
    }
    let hidden = APP.get().and_then(|app| app.state::<App>().full_screen.lock().unwrap().clone());
    let areas = AREAS.lock().unwrap();
    let hit = |a: &Area| x >= a[0] && x < a[2] && y >= a[1] && y < a[3];
    let (label, (_, buttons)) = areas.as_ref()?.iter().find(|(label, (area, _))| hit(area) && hidden.as_ref() != Some(label))?;
    Some((label.clone(), buttons.iter().find(|(_, area)| hit(area)).cloned()))
}

#[derive(Debug, PartialEq, Clone, Copy)]
enum Input {
    Down(Point),
    Move(Point),
    Up(Point),
    /// L'appui dure depuis `HOLD_MS`.
    Held,
}

/// Ce qui se trouve sous un appui.
#[derive(Debug, PartialEq, Clone, Copy)]
enum On {
    Nothing,
    Display,
    /// La barre de lecture ou celle du volume.
    Slider,
}

#[derive(Debug, PartialEq)]
enum Action {
    Pass,
    Swallow,
    ReplayClick,
    Grab,
    Drag(Point),
    Drop(Point),
    /// La barre suit la souris…
    Scrub(Point),
    /// …jusqu'au relâchement, où la musique va à l'endroit choisi.
    Seek(Point),
}

#[derive(Default)]
enum Press {
    #[default]
    Idle,
    Pending(Point),
    Dragging(Point),
    Scrubbing,
}

impl Press {
    fn step(&mut self, input: Input, on: On) -> Action {
        let (next, action) = match (&*self, input) {
            (Press::Idle, Input::Down(at)) if on == On::Display => (Press::Pending(at), Action::Swallow),
            (Press::Idle, Input::Down(at)) if on == On::Slider => (Press::Scrubbing, Action::Scrub(at)),
            (Press::Scrubbing, Input::Move(at)) => (Press::Scrubbing, Action::Scrub(at)),
            (Press::Scrubbing, Input::Up(at)) => (Press::Idle, Action::Seek(at)),
            (Press::Pending(from), Input::Move(at)) => {
                if (at.0 - from.0).abs().max((at.1 - from.1).abs()) <= JITTER_PX {
                    return Action::Pass;
                }
                // Le départ reste `from` : le prochain mouvement rattrape la distance déjà faite.
                (Press::Dragging(*from), Action::Grab)
            }
            (Press::Pending(_), Input::Up(_)) => (Press::Idle, Action::ReplayClick),
            (Press::Pending(from), Input::Held) => (Press::Dragging(*from), Action::Grab),
            (Press::Dragging(from), Input::Move(at)) => {
                (Press::Dragging(at), Action::Drag((at.0 - from.0, at.1 - from.1)))
            }
            (Press::Dragging(from), Input::Up(at)) => {
                (Press::Idle, Action::Drop((at.0 - from.0, at.1 - from.1)))
            }
            _ => return Action::Pass,
        };
        *self = next;
        action
    }
}

#[derive(Default)]
struct State {
    press: Press,
    label: String,
    button: Option<String>,
    /// Bord tenu, si l'appui agrandit l'affichage au lieu de le déplacer.
    edge: Option<String>,
    /// Bords gauche et droit de la barre saisie.
    slider: (i32, i32),
    /// Fenêtre et bouton survolés.
    hovered: Option<(String, String)>,
    timer: usize,
    last_move: Option<Instant>,
}

thread_local!(static STATE: RefCell<State> = RefCell::default());

struct Decision {
    action: Action,
    label: String,
    button: Option<String>,
    edge: Option<String>,
    slider: (i32, i32),
}

/// Fait avancer l'état et renvoie l'action à mener, avec la fenêtre et le bouton concernés.
fn decide(input: Input) -> Decision {
    STATE.with_borrow_mut(|s| {
        // Les souris rapides envoient jusqu'à 1000 positions par seconde ; la suivante rattrape.
        let recent = s.last_move.is_some_and(|at| at.elapsed() < MOVE_EVERY);
        let decision = |action, s: &State| Decision {
            action,
            label: s.label.clone(),
            button: s.button.clone(),
            edge: s.edge.clone(),
            slider: s.slider,
        };
        if matches!((&s.press, input), (Press::Dragging(_) | Press::Scrubbing, Input::Move(_))) && recent {
            return decision(Action::Pass, s);
        }
        let mut on = On::Nothing;
        if let (Press::Idle, Input::Down(at)) = (&s.press, input) {
            if let Some((label, button)) = target_at(at) {
                s.label = label;
                on = On::Display;
                if let Some((TIMELINE | VOLUME, area)) = button.as_ref().map(|(action, area)| (action.as_str(), area)) {
                    s.slider = (area[0], area[2]);
                    on = On::Slider;
                }
                s.button = button.map(|(action, _)| action);
                // Un simple clic sur un bord passe au travers, comme ailleurs sur l'affichage.
                s.edge = s.button.as_ref().and_then(|b| b.strip_prefix(EDGE)).map(Into::into);
                s.button.take_if(|b| b.starts_with(EDGE));
            }
        }
        let action = s.press.step(input, on);
        match action {
            // Un appui un peu long sur un bouton reste un clic.
            Action::Swallow if s.button.is_some() => {}
            Action::Swallow => s.timer = unsafe { SetTimer(None, 0, HOLD_MS, None) },
            Action::Drag(_) | Action::Scrub(_) => s.last_move = Some(Instant::now()),
            _ => {}
        }
        decision(action, s)
    })
}

/// Traite un événement et indique s'il faut le cacher aux autres applications.
fn handle(input: Input) -> bool {
    // `SendInput` rappelle le crochet avant de rendre la main : l'état ne doit plus être emprunté.
    let Decision { action, label, button, edge, slider } = decide(input);
    let emit = |phase: &str, (dx, dy): Point| {
        if let Some(app) = APP.get() {
            let _ = app.emit_to(&label, "drag", json!({ "phase": phase, "dx": dx, "dy": dy, "edge": edge }));
        }
    };
    // Position sur la barre, de 0 à 1.
    let along = move |(x, _): Point| {
        (f64::from(x - slider.0) / f64::from((slider.1 - slider.0).max(1))).clamp(0.0, 1.0)
    };
    let emit_scrub = |phase: &str, at: f64| {
        if let Some(app) = APP.get() {
            let _ = app.emit_to(&label, "scrub", json!({ "phase": phase, "at": at, "slider": button }));
        }
    };
    match action {
        Action::Pass => return false,
        Action::Scrub(at) => emit_scrub("move", along(at)),
        Action::Seek(at) => {
            emit_scrub("end", along(at));
            // Le volume, lui, est réglé par l'interface à chaque mouvement.
            if button.as_deref() == Some(TIMELINE) {
                thread::spawn(move || {
                    if let Err(e) = media::seek_to(along(at)) {
                        eprintln!("barre de lecture : {e}");
                    }
                });
            }
        }
        Action::Swallow => {}
        Action::ReplayClick => match button {
            Some(button) => press_button(&label, button),
            None => replay_click(),
        },
        Action::Grab => emit("grab", (0, 0)),
        Action::Drag(by) => emit("move", by),
        Action::Drop(by) => emit("drop", by),
    }
    // Seuls les boutons sont cachés : bloquer un mouvement figerait le pointeur.
    !matches!(input, Input::Move(_))
}

fn press_button(label: &str, action: String) {
    if action.is_empty() {
        return;
    }
    emit_button(label, "press", &action);
    // Windows retire un crochet trop lent : l'ordre part d'un autre fil.
    thread::spawn(move || {
        if let Err(e) = media::control(&action) {
            eprintln!("{action} : {e}");
        }
    });
}

fn emit_button(label: &str, phase: &str, action: &str) {
    if let Some(app) = APP.get() {
        let _ = app.emit_to(label, "button", json!({ "phase": phase, "action": action }));
    }
}

/// L'overlay ne voit pas la souris : on lui signale le bouton survolé, ou `""` en le quittant.
fn hover(at: Point) {
    let over = target_at(at).and_then(|(label, button)| Some((label, button.map(|(action, _)| action).filter(|b| !b.is_empty())?)));
    let left = STATE.with_borrow_mut(|s| (s.hovered != over).then(|| std::mem::replace(&mut s.hovered, over.clone())));
    let Some(left) = left else { return };
    if let Some((label, _)) = left {
        emit_button(&label, "hover", "");
    }
    if let Some((label, action)) = over {
        emit_button(&label, "hover", &action);
    }
}

/// Fait défiler le volet de paroles s'il est sous la souris, et l'indique.
fn wheel(at: Point, delta: i16) -> bool {
    let Some((label, Some((name, _)))) = target_at(at) else { return false };
    if !name.starts_with(LINE) {
        return false;
    }
    if let Some(app) = APP.get() {
        let _ = app.emit_to(&label, "wheel", delta);
    }
    true
}

fn replay_click() {
    let inputs = [MOUSEEVENTF_LEFTDOWN, MOUSEEVENTF_LEFTUP].map(|flags| INPUT {
        r#type: INPUT_MOUSE,
        Anonymous: INPUT_0 { mi: MOUSEINPUT { dwFlags: flags, dwExtraInfo: REPLAYED, ..Default::default() } },
    });
    unsafe { SendInput(&inputs, size_of::<INPUT>() as i32) };
}

unsafe extern "system" fn hook(code: i32, message: WPARAM, data: LPARAM) -> LRESULT {
    if code == HC_ACTION as i32 {
        let info = unsafe { &*(data.0 as *const MSLLHOOKSTRUCT) };
        let POINT { x, y } = info.pt;
        let input = match message.0 as u32 {
            WM_LBUTTONDOWN => Some(Input::Down((x, y))),
            WM_MOUSEMOVE => Some(Input::Move((x, y))),
            WM_LBUTTONUP => Some(Input::Up((x, y))),
            _ => None,
        };
        if message.0 as u32 == WM_MOUSEMOVE {
            hover((x, y));
        }
        // La molette est dans la moitié haute de `mouseData`.
        if message.0 as u32 == WM_MOUSEWHEEL && wheel((x, y), (info.mouseData >> 16) as i16) {
            return LRESULT(1);
        }
        if info.dwExtraInfo != REPLAYED && input.is_some_and(handle) {
            return LRESULT(1);
        }
    }
    unsafe { CallNextHookEx(None, code, message, data) }
}

/// Installe le crochet et sert ses messages. Occupe le fil appelant.
pub fn run(app: AppHandle) {
    let _ = APP.set(app);
    unsafe {
        let module = GetModuleHandleW(None).ok().map(Into::into);
        if let Err(e) = SetWindowsHookExW(WH_MOUSE_LL, Some(hook), module, 0) {
            eprintln!("déplacement indisponible : {e}");
            return;
        }
        let mut msg = MSG::default();
        while GetMessageW(&mut msg, None, 0, 0).0 > 0 {
            if msg.message == WM_TIMER {
                let _ = KillTimer(None, msg.wParam.0);
                // Une minuterie d'un appui déjà terminé ne doit pas agir sur le suivant.
                if STATE.with_borrow(|s| s.timer == msg.wParam.0) {
                    handle(Input::Held);
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn play(inputs: &[Input]) -> Vec<Action> {
        let mut press = Press::default();
        inputs.iter().map(|&i| press.step(i, On::Display)).collect()
    }

    #[test]
    fn short_click_goes_to_the_window_below() {
        use Input::*;
        assert_eq!(play(&[Down((0, 0)), Move((2, 2)), Up((2, 2))]), [Action::Swallow, Action::Pass, Action::ReplayClick]);
    }

    #[test]
    fn long_press_moves_the_lyrics_by_the_exact_distance() {
        use Input::*;
        assert_eq!(
            play(&[Down((10, 10)), Held, Move((15, 30)), Up((16, 30)), Move((50, 50))]),
            [Action::Swallow, Action::Grab, Action::Drag((5, 20)), Action::Drop((1, 0)), Action::Pass]
        );
    }

    #[test]
    fn immediate_drag_loses_no_distance_and_ignores_the_late_timer() {
        use Input::*;
        assert_eq!(
            play(&[Down((0, 0)), Move((9, 0)), Held, Move((20, 0)), Up((20, 0))]),
            [Action::Swallow, Action::Grab, Action::Pass, Action::Drag((20, 0)), Action::Drop((0, 0))]
        );
    }

    #[test]
    fn the_timeline_follows_the_mouse_and_seeks_only_on_release() {
        use Input::*;
        let mut press = Press::default();
        let inputs = [Down((5, 0)), Held, Move((30, 90)), Up((40, 90)), Move((50, 0))];
        assert_eq!(
            inputs.map(|i| press.step(i, On::Slider)),
            [Action::Scrub((5, 0)), Action::Pass, Action::Scrub((30, 90)), Action::Seek((40, 90)), Action::Pass]
        );
    }

    #[test]
    fn an_edge_is_pulled_but_a_click_on_it_passes_through() {
        let zones = vec![("resize:1,1".into(), [90, 90, 100, 100]), ("next".into(), [40, 80, 60, 100])];
        set_area("test", Some(([0, 0, 100, 100], zones)));
        let press = |at| {
            let found = decide(Input::Down(at));
            assert_eq!(found.action, Action::Swallow);
            assert_eq!(decide(Input::Up(at)).action, Action::ReplayClick);
            (found.edge, found.button)
        };
        assert_eq!(press((95, 95)), (Some("1,1".into()), None));
        assert_eq!(press((50, 90)), (None, Some("next".into())));
        assert_eq!(press((10, 10)), (None, None));
        assert!(!wheel((50, 90), 120)); // hors du volet, la molette reste à la fenêtre du dessous
        // Verrouillé, même un bouton laisse passer.
        set_locked(true);
        assert_eq!(decide(Input::Down((50, 90))).action, Action::Pass);
        set_locked(false);
        set_area("test", None);
    }

    #[test]
    fn clicks_elsewhere_are_untouched() {
        assert_eq!(Press::default().step(Input::Down((0, 0)), On::Nothing), Action::Pass);
    }
}
