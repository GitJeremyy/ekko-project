import {
  closeFullScreen, control, leaveFullScreen, onSound, seek, showFullScreen, updateSettings, type Settings,
} from "./api.ts";
import { offsetText, t } from "./i18n.ts";
import { Live } from "./live.ts";
import { nextVisualizer } from "./visualizer.ts";

const root = document.getElementById("stage")!;

const clock = document.createElement("div");
clock.className = "clock";
const [date, time] = [document.createElement("div"), document.createElement("time")];
clock.append(date, time);
/** Date dans la langue choisie, heure au format de Windows, sans AM ni PM. */
function showClock() {
  const now = new Date();
  date.textContent = now.toLocaleDateString(live.settings.language, { weekday: "short", day: "numeric", month: "short" });
  const parts = new Intl.DateTimeFormat([], { hour: "numeric", minute: "2-digit" }).formatToParts(now);
  time.textContent = parts.filter((p) => p.type !== "dayPeriod").map((p) => p.value).join("").trim();
}
setInterval(() => clock.isConnected && showClock(), 1000);
/** Un seizième de la largeur, moins sur un écran très allongé. */
const live = new Live(root, () => Math.min(innerWidth / 16, innerHeight / 9), (settings) => {
  document.documentElement.lang = settings.language;
  // D'abord les classes : la taille des paroles dépend de la place qu'elles leur laissent.
  const { fullView } = settings;
  const long = settings.longLyrics && fullView === "cover";
  root.classList.toggle("long", long);
  root.classList.toggle("large", fullView === "cover");
  root.classList.toggle("standby", fullView === "clock");
  live.stage.setLayout({ ...settings, display: "full", panel: long });
  if (fullView === "clock") root.prepend(clock);
  showClock();
});
onSound((sound) => live.stage.setSound(sound));
addEventListener("resize", () => live.settings && live.applyTheme());

// Les commandes et le pointeur disparaissent quand la souris ne bouge plus.
let idle = 0;
function wake() {
  clearTimeout(idle);
  root.classList.remove("idle");
  idle = window.setTimeout(() => root.classList.add("idle"), 2500);
}
wake();

/** Fonds passés en revue par le bouton de couleur. */
const TINTS = ["edge", "accent", "black"] as const;
let heard = 1;
function act(action: string) {
  if (action === "leave") return leave();
  if (action === "panel") return updateSettings({ longLyrics: !live.settings.longLyrics });
  if (action === "effects") return live.stage.toggle("menu");
  if (action === "size") return live.stage.toggle("size");
  if (action.startsWith("size:")) {
    live.stage.popup("size");
    return updateSettings({ fullSize: Math.min(160, Math.max(60, live.settings.fullSize + Number(action.slice(5)))) });
  }
  if (action.startsWith("effect:")) {
    // Sans `coverLyrics`, ce choix ferait aussi apparaître les paroles sur le widget.
    return updateSettings({ effect: action.slice(7) as Settings["effect"], coverLyrics: live.settings.coverLyrics });
  }
  if (action.startsWith("line:")) return live.seekLine(Number(action.slice(5)));
  if (action === "translate") return updateSettings({ translate: !live.settings.translate });
  if (action === "backdrop") return updateSettings({ fullBackdrop: !live.settings.fullBackdrop });
  if (action === "tint") return updateSettings({ fullTint: TINTS[(TINTS.indexOf(live.settings.fullTint) + 1) % TINTS.length] });
  if (action === "cover") return updateSettings({ fullView: live.settings.fullView === "cover" ? "clock" : "cover" });
  if (action === "visualizer") return updateSettings({ visualizer: nextVisualizer(live.settings.visualizer) });
  if (action !== "volume") return control(action);
  // Ici la barre de volume est toujours là : le bouton coupe et remet le son.
  if (live.volume) heard = live.volume;
  live.setVolume(live.volume ? 0 : heard);
}
const run = (action: string) => Promise.resolve(act(action)).catch(console.error);

root.addEventListener("click", ({ target, detail }) => {
  const button = (target as Element).closest<HTMLElement>("button[data-action], p[data-action]");
  if (!["effects", "size"].includes(button?.dataset.action ?? "")) live.stage.popup("");
  if (!button) return;
  run(button.dataset.action!);
  if (detail) button.blur(); // cliqué à la souris, il ne doit pas garder la touche Espace
});

/** Place de la pochette du widget : gauche, haut, droite, bas. */
let home: number[] | null = null;
const FLIGHT_MS = 480;
/** La pochette voyage entre le widget et sa place ici ; la vue de l'heure n'en a pas, elle s'y efface. */
async function fly(opening: boolean) {
  const cover = root.querySelector<HTMLImageElement>(".cover");
  if (!home || !cover || cover.hidden || matchMedia("(prefers-reduced-motion: reduce)").matches) return;
  const [left, top, right] = home;
  const still = root.classList.contains("standby");
  const to = still ? new DOMRect(left, top, right - left, right - left) : cover.getBoundingClientRect();
  const ghost = Object.assign(new Image(), { src: cover.src, alt: "", className: "fly" });
  Object.assign(ghost.style, { left: `${to.x}px`, top: `${to.y}px`, width: `${to.width}px`, height: `${to.width}px` });
  document.body.append(ghost);
  cover.style.visibility = "hidden";
  const frames = [
    { transform: `translate(${left - to.x}px, ${top - to.y}px) scale(${(right - left) / to.width})`, opacity: 1 },
    { transform: "none", opacity: still ? 0 : 1 },
  ];
  const options = { duration: FLIGHT_MS, easing: "cubic-bezier(0.3, 0.7, 0.2, 1)", fill: "forwards" } as const;
  await ghost.animate(opening ? frames : frames.reverse(), options).finished;
  if (!opening) return; // la fenêtre se ferme : la pochette reste posée sur le widget
  cover.style.visibility = "";
  ghost.remove();
}

const wait = (ms: number) => new Promise((done) => setTimeout(done, ms));
async function enter() {
  await live.ready.catch(console.error);
  const cover = root.querySelector<HTMLImageElement>(".cover");
  // Sans image prête, la transition commencerait par un trou.
  if (cover?.src) await Promise.race([cover.decode().catch(() => {}), wait(400)]);
  home = await showFullScreen();
  root.classList.remove("entering");
  await fly(true);
}
enter().catch(console.error);

let leaving = false;
async function leave() {
  if (leaving) return;
  leaving = true;
  root.classList.add("entering");
  await leaveFullScreen().catch(console.error);
  await Promise.all([fly(false), wait(FLIGHT_MS)]);
  await closeFullScreen();
}

let held: HTMLElement | null = null;
function slide(e: PointerEvent, end = false) {
  if (!held) return;
  const { left, width } = held.getBoundingClientRect();
  const at = Math.min(1, Math.max(0, (e.clientX - left) / width));
  if (held.dataset.action === "volume-rail") return live.setVolume(at);
  live.scrubTo(at, end);
  if (end) seek(at).catch(console.error);
}
root.addEventListener("pointerdown", (e) => {
  held = e.button ? null : (e.target as Element).closest<HTMLElement>(".timeline");
  held?.setPointerCapture(e.pointerId);
  slide(e);
});
root.addEventListener("pointermove", (e) => {
  wake();
  slide(e);
});
root.addEventListener("pointerup", (e) => {
  slide(e, true);
  held = null;
});
// Geste repris par Windows : sans cela, la barre et les paroles resteraient figées.
root.addEventListener("pointercancel", () => {
  held = null;
  live.releaseScrub();
});

const shift = (by: number) => live.stage.note(`${t("Décalage du titre")} ${offsetText(live.shiftOffset(by))}`);
const KEYS: Record<string, () => unknown> = {
  "+": () => shift(100),
  "=": () => shift(100), // la même touche, sans Maj
  "-": () => shift(-100),
  Escape: () => run("leave"),
  F11: () => run("leave"),
  " ": () => run("toggle"),
  ArrowLeft: () => run("back"),
  ArrowRight: () => run("forward"),
  ArrowUp: () => live.setVolume(live.volume + 0.05),
  ArrowDown: () => live.setVolume(live.volume - 0.05),
};
addEventListener("keydown", (e) => {
  wake();
  // Espace sur un bouton choisi au clavier appuie déjà dessus.
  if (!KEYS[e.key] || (e.key === " " && document.activeElement instanceof HTMLButtonElement)) return;
  e.preventDefault();
  KEYS[e.key]();
});
