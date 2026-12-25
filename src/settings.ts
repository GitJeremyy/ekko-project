import {
  diagnose, follow, getAutostart, listScreens, lyricsCheck, offsetKey, onSound, palette, setAutostart, updateSettings,
  type Now, type Screen, type Settings,
} from "./api.ts";
import { setLanguage, t, translatable } from "./i18n.ts";
import { estimate, type Lyrics } from "./lyrics.ts";
import { coverPalette, type Palette } from "./palette.ts";
import { Stage } from "./stage.ts";

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const form = $<HTMLFormElement>("form");
const field = (name: string) => form.elements.namedItem(name) as HTMLInputElement | HTMLSelectElement | RadioNodeList;

let settings: Settings;
let now: Now;
let colors: Palette | null = null;

/** Celles en « Variable » sont livrées avec l'application, sauf Segoe, fournie par Windows 11. */
const FONTS = [
  "Segoe UI", "Segoe UI Variable Display", "Segoe UI Black", "Nunito Variable", "Mulish Variable", "Jost Variable",
  "Bahnschrift", "Arial Rounded MT Bold", "Century Gothic", "Trebuchet MS", "Bodoni Moda Variable", "Georgia",
  "Cambria", "Consolas", "Comic Sans MS", "Impact",
];
const fontName = (family: string) => (family.startsWith("Segoe") ? family.replace(" Display", "") : family.replace(" Variable", ""));

// Texte original : l'aperçu fonctionne sans musique ni réseau.
const DEMO_MS = 13_000;
const demo = (...lines: string[]): Lyrics => ({
  timing: "estimated",
  lines: lines.map((text, i) => estimate(text, 300 + 3500 * i, 3600 + 3500 * i)),
});
const DEMOS = {
  fr: demo("Les fenêtres s'allument une à une", "La ville apprend ton refrain", "Et chaque mot trouve sa place"),
  en: demo("The windows light up one by one", "The city learns your song tonight", "And every word finds its own place"),
};
const translatePage = translatable(document.body);
const stage = new Stage($("stage"), () => performance.now() % DEMO_MS);
onSound((sound) => stage.setSound(sound));
const animatePreview = () => stage.setPlaying(!document.hidden);
document.addEventListener("visibilitychange", animatePreview);

const showError = (e: unknown) => {
  $("error").textContent = String(e);
  $("error").hidden = false;
};
const save = (patch: Partial<Settings>) =>
  updateSettings(patch).then(
    () => ($("error").hidden = true),
    (e) => showError(`${t("Réglages non enregistrés")} : ${e}`),
  );

function showLanguage() {
  if (document.documentElement.lang === settings.language && field("language").value) return;
  document.documentElement.lang = settings.language;
  setLanguage(settings.language);
  translatePage();
  stage.setLyrics(DEMOS[settings.language]);
  showScreens();
  if (now) showNow();
}

function showSettings() {
  showLanguage();
  for (const name of ["visible", "coverColors"] as const) (field(name) as HTMLInputElement).checked = settings[name];
  for (const name of ["language", "display", "effect", "coverLyrics", "visualizer", "translateTo"] as const) field(name).value = settings[name];
  // Aucune case cochée si les paroles ont été placées à la main.
  field("y").value = settings.place.x === 0.5 ? String(settings.place.y) : "";
  for (const id of ["cover-lyrics", "visualizer"]) $(id).hidden = settings.display !== "cover";
  $("amplitude").hidden = settings.display !== "cover" || settings.visualizer === "none";
  for (const name of ["size", "tilt", "amplitude", "font", "textColor", "accentColor", "shadowColor"] as const) {
    if (field(name) !== document.activeElement || field(name) instanceof HTMLSelectElement) {
      field(name).value = String(settings[name]);
    }
  }
  $("tilt").hidden = settings.effect !== "drift";
  $("tilt-value").textContent = `${settings.tilt}°`;
  $("colors").classList.toggle("auto", settings.coverColors);
  for (const box of $("screens").querySelectorAll("input")) box.checked = !settings.disabledScreens.includes(box.value);
  // L'aperçu est plus petit que l'écran : la taille y est réduite.
  const visual = settings.visualizer !== "none";
  const largest = settings.display === "lyrics" ? 34 : settings.coverLyrics === "below" ? (visual ? 19 : 22) : visual ? 31 : 38;
  stage.setTheme(palette(settings, colors), Math.min(settings.size * 0.6, largest), settings.font);
  stage.setLayout(settings);
  showOffset();
}

function showOffset() {
  const key = now && offsetKey(now);
  const ms = (key && settings?.offsets[key]) || 0;
  $("offset").textContent = `${ms > 0 ? "+" : ""}${(ms / 1000).toLocaleString(settings?.language, { minimumFractionDigits: 1 })} s`;
  for (const b of document.querySelectorAll<HTMLButtonElement>(".stepper button")) b.disabled = !key;
}

function setOffset(change: (ms: number) => number) {
  const key = offsetKey(now);
  if (!key) return;
  const { [key]: old = 0, ...offsets } = settings.offsets;
  const ms = change(old);
  if (ms) offsets[key] = ms;
  settings.offsets = offsets; // deux clics rapides doivent s'additionner
  showOffset();
  save({ offsets });
}

async function showChecks() {
  const { running, session, error } = await diagnose();
  const checks: [boolean | null, string][] = [
    [running, running ? t("Spotify est ouvert") : t("Spotify n'est pas ouvert sur ce PC")],
    [running ? session : null, session ? t("Lecture accessible") : error ?? t("Lance un morceau dans Spotify pour rendre la lecture accessible")],
    [now.track ? true : null, now.track ? t("Titre reconnu") : t("Titre")],
    lyricsCheck(now),
  ];
  $("checks").replaceChildren(
    ...checks.map(([ok, text]) => {
      const li = document.createElement("li");
      li.dataset.state = ok === null ? "wait" : ok ? "ok" : "bad";
      li.textContent = text;
      return li;
    }),
  );
}

/** Absente du PC, une police laisse la place à la suivante : la largeur du texte dépend alors de celle-ci. */
const ruler = document.createElement("canvas").getContext("2d")!;
const installed = (font: string) => {
  const [a, b] = ["monospace", "serif"].map((other) => {
    ruler.font = `40px "${font}", ${other}`;
    return ruler.measureText("Which 10 glyphs?").width;
  });
  return a === b;
};
const bundled = (font: string) => font.endsWith(" Variable");
(field("font") as HTMLSelectElement).append(...FONTS.filter((f) => bundled(f) || installed(f)).map((f) => new Option(fontName(f), f)));

document.addEventListener("input", (e) => {
  const input = e.target as HTMLInputElement;
  if (input.form !== form) return;
  if (input.closest("#screens")) {
    const others = settings.disabledScreens.filter((s) => s !== input.value);
    save({ disabledScreens: input.checked ? others : [...others, input.value] });
  } else if (input.name === "y") {
    save({ place: { x: 0.5, y: Number(input.value) } });
  } else {
    const value = input.type === "checkbox" ? input.checked : input.type === "range" ? Number(input.value) : input.value;
    save({ [input.name]: value });
  }
});
form.addEventListener("submit", (e) => e.preventDefault());

for (const b of document.querySelectorAll<HTMLButtonElement>("[data-step]")) {
  b.addEventListener("click", () => setOffset((ms) => ms + Number(b.dataset.step)));
}
$("offset-reset").addEventListener("click", () => setOffset(() => 0));

const autostart = $<HTMLInputElement>("autostart");
getAutostart().then((on) => (autostart.checked = on), showError);
autostart.addEventListener("change", () =>
  setAutostart(autostart.checked).catch((e) => {
    autostart.checked = !autostart.checked;
    showError(e);
  }),
);

let screens: Screen[] = [];
listScreens().then((found) => {
  screens = found;
  showScreens();
}, showError);

function showScreens() {
  for (const label of $("screens").querySelectorAll("label")) label.remove();
  for (const [i, s] of screens.entries()) {
    const label = document.createElement("label");
    label.className = "row";
    const box = Object.assign(document.createElement("input"), { type: "checkbox", value: s.name });
    box.checked = !settings?.disabledScreens.includes(s.name);
    label.append(`${t("Écran")} ${i + 1} (${s.width} × ${s.height})`, box);
    $("screens").append(label);
  }
}

function showNow() {
  $("track").textContent = now.track ? `${now.track.title} · ${now.track.artist}` : t("Aucun morceau en cours");
  showOffset();
  showChecks().catch(showError);
}

follow({
  settings(value) {
    settings = value;
    showSettings();
  },
  now(value) {
    now = value;
    showNow();
    stage.setTrack(now.track, now.cover);
    document.body.style.setProperty("--cover", now.cover ? `url("${now.cover}")` : "none");
    const { cover } = now;
    (cover ? coverPalette(cover).catch(() => null) : Promise.resolve(null)).then((found) => {
      if (now.cover !== cover) return;
      colors = found;
      showSettings();
    });
  },
  snapshot() {},
}).then(animatePreview, showError);
setInterval(() => !document.hidden && now && showChecks().catch(showError), 3000);
