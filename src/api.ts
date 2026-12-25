import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import type { Snapshot } from "./clock.ts";
import { t, type Language } from "./i18n.ts";
import { readLyrics, type LyricsSource } from "./lyrics.ts";
import type { Palette } from "./palette.ts";
import type { Sound, Visualizer } from "./visualizer.ts";

export type Effect = "karaoke" | "drift" | "wall" | "focus" | "messages";

export interface Settings {
  language: Language;
  visible: boolean;
  /** Tous les clics passent au travers de l'affichage, boutons compris. */
  locked: boolean;
  display: "lyrics" | "cover";
  effect: Effect;
  /** Rotation de la dérive 3D, en degrés. */
  tilt: number;
  coverLyrics: "none" | "below" | "over";
  panel: boolean;
  /** À côté de la grande pochette du plein écran, toutes les paroles au lieu de la seule ligne chantée. */
  longLyrics: boolean;
  /** Vue du plein écran : heure et paroles, comme un écran de veille, ou pochette en grand. */
  fullView: "clock" | "cover";
  /** La pochette derrière l'heure, au lieu d'un fond noir. */
  fullBackdrop: boolean;
  /** Fond derrière l'heure, avec ou sans cette pochette : couleur de son bord, sa couleur vive, ou noir. */
  fullTint: "edge" | "accent" | "black";
  /** Taille des paroles en plein écran, en pourcentage. */
  fullSize: number;
  /** Traduction sous chaque ligne, quand toutes les paroles sont affichées. */
  translate: boolean;
  translateTo: Language;
  visualizer: Visualizer;
  /** En pourcentage. */
  amplitude: number;
  /** Centre de l'affichage, en fraction de l'écran : 0 = gauche ou haut, 1 = droite ou bas. */
  place: { x: number; y: number };
  size: number;
  font: string;
  coverColors: boolean;
  textColor: string;
  accentColor: string;
  shadowColor: string;
  disabledScreens: string[];
  offsets: Record<string, number>;
}

export interface Now {
  track: { key: string; title: string; artist: string; album: string; durationMs: number } | null;
  /** Spotify joue le clip, pas la version audio. */
  clip: boolean;
  status: "" | "searching" | "ready" | "missing" | "error";
  lyrics: LyricsSource | null;
  cover: string | null;
  error: string | null;
}

/** Clé du décalage réglé à la main : le clip n'a pas le minutage de la version audio. */
export const offsetKey = ({ track, clip }: Now) => track && (clip ? `${track.key}|clip` : track.key);

/** Décalages une fois changé celui du titre en cours, ou `null` sans titre. Un décalage nul n'est pas gardé. */
export function changeOffset(all: Settings["offsets"], now: Now, change: (ms: number) => number) {
  const key = offsetKey(now);
  if (!key) return null;
  const { [key]: old = 0, ...offsets } = all;
  const ms = change(old);
  if (ms) offsets[key] = ms;
  return offsets;
}

export interface Screen {
  name: string;
  width: number;
  height: number;
}

interface State {
  settings: Settings;
  now: Now;
  snapshot: Snapshot | null;
}

export const updateSettings = (patch: Partial<Settings>) => invoke<void>("update_settings", { patch });
/** Zone de l'affichage à l'écran, où la souris peut le saisir, et boutons qu'elle contient. */
export const setHitArea = (area: number[] | null, buttons: [action: string, area: number[]][]) =>
  invoke<void>("set_hit_area", { area, buttons });
/** `cover` : gauche, haut, droite et bas de la pochette du widget, d'où part la transition. */
export const openFullScreen = (cover: number[]) => invoke<void>("open_full_screen", { cover });
/** Montre la fenêtre, une fois prête, et renvoie la place de la pochette du widget. */
export const showFullScreen = () => invoke<number[] | null>("show_full_screen");
/** Le widget revient… */
export const leaveFullScreen = () => invoke<void>("leave_full_screen");
/** …puis la fenêtre se ferme. */
export const closeFullScreen = () => invoke<void>("close_full_screen");
/** Bouton de lecture, tel que le comprend `media::control`. */
export const control = (action: string) => invoke<void>("control", { action });
/** Va à cet endroit du morceau, de 0 à 1. */
export const seek = (at: number) => invoke<void>("seek", { at });
/** De 0 à 1, ou `null` si Spotify n'a encore rien joué. */
export const getVolume = () => invoke<number | null>("get_volume");
let volumeWanted: number | null = null;
let volumeBusy = false;
/** Pendant un glisser, seul le dernier niveau demandé compte : les autres sont sautés. */
export async function setVolume(level: number) {
  volumeWanted = level;
  if (volumeBusy) return;
  volumeBusy = true;
  while (volumeWanted !== null) {
    const next = volumeWanted;
    volumeWanted = null;
    await invoke("set_volume", { level: next }).catch(console.error);
  }
  volumeBusy = false;
}
export const onSound = (handler: (sound: Sound) => void) => listen<Sound>("sound", (e) => handler(e.payload));
export const listScreens = () => invoke<Screen[]>("list_screens");
export const diagnose = () => invoke<{ running: boolean; session: boolean; error: string | null }>("diagnose");
export const getAutostart = () => invoke<boolean>("get_autostart");
export const setAutostart = (enabled: boolean) => invoke<void>("set_autostart", { enabled });

/** Suit l'état du programme : valeurs actuelles d'abord, puis chaque changement. */
export async function follow(handlers: { [K in keyof State]: (value: State[K]) => void }) {
  await Promise.all([
    listen<Settings>("settings", (e) => handlers.settings(e.payload)),
    listen<Now>("now", (e) => handlers.now(e.payload)),
    listen<Snapshot | null>("snapshot", (e) => handlers.snapshot(e.payload)),
  ]);
  const state = await invoke<State>("get_state");
  handlers.settings(state.settings);
  handlers.now(state.now);
  handlers.snapshot(state.snapshot);
}

export const palette = (s: Settings, cover: Palette | null): Palette =>
  (s.coverColors && cover) || { text: s.textColor, accent: s.accentColor, shadow: s.shadowColor };

/** État des paroles : trouvées, absentes ou en cours de recherche (`null`), et sa description. */
export function lyricsCheck(now: Now): [boolean | null, string] {
  switch (now.status) {
    case "ready": {
      if (now.lyrics?.kind === "instrumental") return [true, t("Morceau instrumental, sans paroles")];
      const lyrics = readLyrics(now.lyrics);
      if (!lyrics) return [false, t("Paroles trouvées, mais sans minutage")];
      return [true, lyrics.timing === "word" ? t("Paroles minutées mot par mot") : t("Paroles trouvées, minutage des mots estimé")];
    }
    case "missing": return [false, t("Aucune parole trouvée pour ce titre")];
    case "error": return [false, `${t("Service de paroles injoignable, nouvel essai dans 30 s")} (${now.error})`];
    case "searching": return [null, t("Recherche des paroles…")];
    default: return [null, t("Paroles")];
  }
}
