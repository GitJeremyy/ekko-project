import { getCurrentWebviewWindow } from "@tauri-apps/api/webviewWindow";
import { onSound, openFullScreen, setHitArea, updateSettings, type Settings } from "./api.ts";
import { Live } from "./live.ts";
import { stretch } from "./resize.ts";
import { nextVisualizer } from "./visualizer.ts";

let dragging = false;

const root = document.getElementById("stage")!;
const free = document.getElementById("area")!;

// `place` vise le centre des paroles : il ne bouge pas quand la longueur des lignes change.
// Près d'un bord, les paroles s'y collent au lieu de déborder.
let place = { x: 0.5, y: 1 };
const clamp = (n: number, max: number) => Math.min(max, Math.max(0, n));
function showPlace() {
  const [w, h] = [root.offsetWidth, root.offsetHeight];
  root.style.left = `${clamp(place.x * free.clientWidth - w / 2, free.clientWidth - w)}px`;
  root.style.top = `${clamp(place.y * free.clientHeight - h / 2, free.clientHeight - h)}px`;
  // Le volet s'ouvre à droite de la pochette, ou à gauche s'il n'y a pas la place.
  const right = free.clientWidth - root.offsetLeft - w;
  const panel = root.querySelector<HTMLElement>(".panel:not([hidden])");
  root.classList.toggle("panel-left", !!panel && right < panel.offsetWidth + h * 0.15 && root.offsetLeft > right);
  if (root.dataset.lyrics !== "below") return;
  // La pochette ne bouge jamais : ce sont les paroles qui se casent autour d'elle.
  const slot = root.querySelector<HTMLElement>(".slot")!;
  const [above, below] = [root.offsetTop, free.clientHeight - root.offsetTop - h];
  const up = below < h * 0.6 && above > below;
  root.classList.toggle("up", up);
  root.style.setProperty("--room", `${up ? above : below}px`);
  const left = root.offsetLeft + (w - slot.offsetWidth) / 2;
  root.style.setProperty("--shift", `${clamp(left, free.clientWidth - slot.offsetWidth) - left}px`);
}
const resized = new ResizeObserver(showPlace);
resized.observe(root);
resized.observe(free);

/** Bords à tirer pour agrandir, comme ceux d'une fenêtre. Les coins d'abord : `drag.rs` retient la première zone touchée. */
const edges = [[-1, -1], [1, -1], [-1, 1], [1, 1], [0, -1], [-1, 0], [1, 0], [0, 1]];
const grips = edges.map(([x, y]) => {
  const grip = document.createElement("div");
  grip.className = "grip";
  grip.dataset.action = `resize:${x},${y}`;
  grip.style.cssText = `--x: ${x}; --y: ${y}`;
  if (x && y) grip.classList.add("angle");
  return grip;
});
const largest = () => Math.min(160, free.clientHeight / 7); // la pochette fait 7em de côté
/** Taille et place au moment où un bord a été saisi, puis chemin de la souris. */
let pulled = { size: 0, box: { x: 0, y: 0, w: 0, h: 0 }, moved: { x: 0, y: 0 } };

type Drag = { phase: "grab" | "move" | "drop"; dx: number; dy: number; edge: string | null };
getCurrentWebviewWindow().listen<Drag>("drag", ({ payload }) => {
  const { phase, dx, dy, edge } = payload;
  dragging = phase !== "drop";
  root.classList.toggle("grabbed", dragging);
  if (phase === "grab") {
    // Collées à un bord, les paroles ne sont pas centrées sur `place` : on part de leur vraie position.
    place.x = (root.offsetLeft + root.offsetWidth / 2) / free.clientWidth;
    place.y = (root.offsetTop + root.offsetHeight / 2) / free.clientHeight;
    const box = { x: place.x * free.clientWidth, y: place.y * free.clientHeight, w: root.offsetWidth, h: root.offsetHeight };
    pulled = { size: Math.min(live.settings.size, largest()), box, moved: { x: 0, y: 0 } };
  }
  const [x, y] = [dx / devicePixelRatio, dy / devicePixelRatio];
  if (edge) {
    pulled.moved.x += x;
    pulled.moved.y += y;
    const next = stretch(pulled.box, pulled.size, edge.split(",").map(Number), pulled.moved, largest());
    live.settings.size = next.size;
    place = { x: next.x / free.clientWidth, y: next.y / free.clientHeight };
    live.applyTheme();
  } else {
    place.x += x / free.clientWidth;
    place.y += y / free.clientHeight;
  }
  showPlace();
  if (phase !== "drop") return;
  const size = Math.round(live.settings.size);
  updateSettings({ place: { x: clamp(place.x, 1), y: clamp(place.y, 1) }, ...(edge && { size }) }).catch(console.error);
});

/** Les boutons de lecture sont traités par `drag.rs`. */
function press(action: string) {
  if (action === "panel") updateSettings({ panel: !live.settings.panel }).catch(console.error);
  if (action === "full") openFullScreen(rect(root.querySelector(".art")!)).catch(console.error);
  if (action === "visualizer") updateSettings({ visualizer: nextVisualizer(live.settings.visualizer) }).catch(console.error);
  if (action === "effects") live.stage.toggle("menu");
  if (action.startsWith("effect:")) {
    const effect = action.slice(7) as Settings["effect"] | "none";
    updateSettings(effect === "none" ? { coverLyrics: "none" } : { effect }).catch(console.error);
  }
  if (action === "offset") live.stage.toggle("offset");
  if (action.startsWith("offset:")) {
    live.shiftOffset(Number(action.slice(7)));
    live.stage.popup("offset");
  }
  if (action.startsWith("line:")) live.seekLine(Number(action.slice(5)));
  if (action === "translate") updateSettings({ translate: !live.settings.translate }).catch(console.error);
  if (action !== "volume") return;
  live.readVolume();
  live.stage.toggle("volume");
}

getCurrentWebviewWindow().listen<{ phase: "hover" | "press"; action: string }>("button", ({ payload }) => {
  if (payload.phase === "press") press(payload.action);
  for (const button of root.querySelectorAll<HTMLElement>("[data-action]")) {
    const target = button.dataset.action === payload.action;
    if (payload.phase === "hover") button.classList.toggle("hover", target);
    else if (target) button.animate([{ scale: 0.75 }, { scale: 1 }], { duration: 260, easing: "ease-out" });
  }
});

getCurrentWebviewWindow().listen<{ phase: "move" | "end"; at: number; slider: string }>("scrub", ({ payload }) => {
  const { phase, at, slider } = payload;
  if (slider === "timeline") return live.scrubTo(at, phase === "end");
  live.setVolume(at);
  live.stage.popup("volume");
});
// Un cran de molette vaut 120, vers le haut.
getCurrentWebviewWindow().listen<number>("wheel", ({ payload }) => live.stage.scrollBy(-payload * 0.8));
onSound((sound) => live.away || live.stage.setSound(sound));

// Le plein écran prend la place du widget, puis la lui rend.
let awayTimer = 0;
getCurrentWebviewWindow().listen<boolean>("away", ({ payload: away }) => {
  clearTimeout(awayTimer);
  root.classList.toggle("away", away);
  root.classList.toggle("returning", !away);
  if (!away) live.away = false;
  // Une fois effacé, ou revenu.
  awayTimer = window.setTimeout(() => (away ? (live.away = true) : root.classList.remove("returning")), 500);
});

const rect = (node: Element) => {
  const { left, top, right, bottom } = node.getBoundingClientRect();
  return [left, top, right, bottom];
};

// La taille des paroles change à chaque ligne : on signale la zone dès qu'elle bouge.
let sent = "";
let busy = false;
/** Déplacée d'un écran à l'autre, la fenêtre garde le même contenu, mais ses zones ont changé de place. */
let moves = 0;
getCurrentWebviewWindow().onMoved(() => moves++);
setInterval(async () => {
  const empty = root.classList.contains("off") || !root.offsetWidth || !root.innerText.trim();
  let area = empty ? null : rect(root);
  for (const part of root.querySelectorAll<HTMLElement>(":scope > .slot > .lyrics, :scope > .panel:not([hidden])")) {
    if (area && part.innerText.trim()) area = rect(part).map((n, i) => (i < 2 ? Math.min : Math.max)(n, area![i]));
  }
  const buttons = [...root.querySelectorAll<HTMLElement>("[data-action]")].map((b): [string, number[]] => [b.dataset.action!, rect(b)]);
  const panel = root.querySelector(".panel:not([hidden])");
  if (panel) {
    // Les lignes défilées hors du volet ne doivent rien recevoir.
    const [, top, , bottom] = rect(panel);
    for (const [action, area] of buttons) if (action.startsWith("line:")) [area[1], area[3]] = [Math.max(top, area[1]), Math.min(bottom, area[3])];
    buttons.push(["lines", rect(panel)]);
  }
  // Entre deux boutons, un clic mal visé ne doit pas atteindre la fenêtre du dessous.
  for (const bar of root.querySelectorAll(".bar, .volume-pop, .menu, .offsets")) buttons.push(["", rect(bar)]);
  const key = JSON.stringify([area, buttons, moves]);
  if (busy || dragging || key === sent) return;
  busy = true;
  await setHitArea(area, buttons).then(() => (sent = key), console.error);
  busy = false;
}, 100);

const live = new Live(root, () => Math.min(live.settings.size, largest()), (settings) => {
  live.stage.setLayout(settings);
  root.append(...grips);
  if (!dragging) place = { ...settings.place };
  showPlace();
});
addEventListener("resize", () => live.settings && live.applyTheme());
