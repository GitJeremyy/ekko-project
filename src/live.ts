import {
  changeOffset, follow, getVolume, lyricsCheck, offsetKey, palette, seek, setVolume, updateSettings, type Now, type Settings,
} from "./api.ts";
import { Clock } from "./clock.ts";
import { setLanguage, t } from "./i18n.ts";
import { readLyrics, type Lyrics } from "./lyrics.ts";
import { followCover, type Palette } from "./palette.ts";
import { Stage } from "./stage.ts";
import { textOf } from "./styles.ts";
import { QuotaError, savedLines, translateLines } from "./translate.ts";

/** Affichage qui suit le morceau en cours. Partagé par l'overlay et le plein écran. */
export class Live {
  settings!: Settings;
  readonly stage: Stage;
  volume = 1;
  /** Résolue quand le morceau en cours est affiché. */
  readonly ready: Promise<void>;
  #away = false;
  #now: Now | null = null;
  #lyrics: Lyrics | null = null;
  /** Ce dont dépendent les paroles affichées. */
  #source = "";
  /** Paroles et langue de la traduction affichée ou demandée. */
  #translated: [Lyrics, string] | null = null;
  #colors: Palette | null = null;
  #followCover = followCover((colors) => {
    this.#colors = colors;
    this.applyTheme();
  });
  #clock = new Clock();
  /** Position montrée pendant que la barre de lecture est tenue, puis jusqu'à ce que Spotify l'ait suivie. */
  #scrub: number | null = null;
  #scrubEnd = 0;
  #size: () => number;

  /** `show` applique les réglages propres à la fenêtre. */
  constructor(root: HTMLElement, size: () => number, show: (settings: Settings) => void) {
    this.#size = size;
    this.stage = new Stage(root, () => this.#scrub ?? this.#clock.position(), () => this.#offset());
    this.readVolume();
    this.ready = follow({
      settings: (value) => {
        this.settings = value;
        setLanguage(value.language);
        this.applyTheme();
        show(value);
        this.#translate();
      },
      now: (value) => this.#show(value),
      snapshot: (value) => {
        this.#clock.onSnapshot(value);
        // Relâchée, la barre rend la main dès que Spotify annonce une position proche de celle visée.
        if (this.#scrubEnd && this.#scrub !== null && Math.abs(this.#clock.position() - this.#scrub) < 1500) this.releaseScrub();
        this.stage.setPlaying(this.#clock.playing && !this.#away);
        this.stage.draw();
      },
    });
  }

  /** Caché derrière le plein écran, le widget ne calcule plus rien. */
  set away(away: boolean) {
    this.#away = away;
    this.stage.setPlaying(this.#clock.playing && !away);
    this.stage.draw();
  }
  get away() {
    return this.#away;
  }

  applyTheme() {
    this.stage.setTheme(palette(this.settings, this.#colors), this.#size(), this.settings.font);
  }

  /** Barre de lecture tenue à cet endroit, de 0 à 1 ; `end` quand elle est relâchée. */
  scrubTo(at: number, end: boolean) {
    this.#scrub = at * (this.#now?.track?.durationMs ?? 0);
    this.stage.draw();
    clearTimeout(this.#scrubEnd);
    this.#scrubEnd = 0;
    // Filet de sécurité : Spotify peut refuser le saut, pendant une publicité par exemple.
    if (end) this.#scrubEnd = window.setTimeout(() => this.releaseScrub(), 1500);
  }

  /** La barre suit de nouveau la musique. */
  releaseScrub() {
    clearTimeout(this.#scrubEnd);
    [this.#scrub, this.#scrubEnd] = [null, 0];
    this.stage.draw();
  }

  /** Va au début de cette ligne. */
  seekLine(index: number) {
    const [line, duration] = [this.#lyrics?.lines[index], this.#now?.track?.durationMs];
    if (!line || !duration) return;
    // Un rien plus loin, pour ne pas retomber sur la fin de la ligne d'avant.
    const at = Math.min(1, Math.max(0, (line.start - this.#offset() + 20) / duration));
    this.stage.followAgain();
    this.scrubTo(at, true);
    seek(at).catch(console.error);
  }

  /** Avance ou retarde les paroles de ce titre, et renvoie leur nouveau décalage. */
  shiftOffset(by: number) {
    const offsets = this.#now && changeOffset(this.settings.offsets, this.#now, (ms) => ms + by);
    if (offsets) {
      this.settings.offsets = offsets; // deux appuis rapides doivent s'additionner
      this.stage.draw();
      updateSettings({ offsets }).catch(console.error);
    }
    return this.#offset();
  }

  setVolume(level: number) {
    this.volume = Math.min(1, Math.max(0, level));
    this.stage.setVolume(this.volume);
    setVolume(this.volume);
  }

  /** Le volume a pu changer dans le mélangeur de Windows. */
  readVolume() {
    getVolume().then((level) => {
      this.volume = level ?? 1;
      this.stage.setVolume(this.volume);
    }, console.error);
  }

  #offset() {
    return this.settings?.offsets[(this.#now && offsetKey(this.#now)) ?? ""] ?? 0;
  }

  /** Traduit les paroles seulement quand elles sont toutes affichées. */
  #translate() {
    const lyrics = this.#lyrics;
    const { translate, translateTo } = this.settings;
    const wanted = lyrics && translate && this.stage.panelOpen ? ([lyrics, translateTo] as [Lyrics, typeof translateTo]) : null;
    if (wanted?.[0] === this.#translated?.[0] && wanted?.[1] === this.#translated?.[1]) return;
    this.#translated = wanted;
    this.stage.setTranslation(null);
    if (!wanted) return;
    const lines = wanted[0].lines.map(textOf);
    translateLines(lines, wanted[1]).then(
      (texts) => this.#translated === wanted && this.stage.setTranslation(texts),
      (e) => {
        console.error(e);
        if (this.#translated !== wanted) return;
        // Ce qui a été traduit avant l'échec. Nouvel essai au prochain morceau, ou en rallumant la traduction.
        this.stage.setTranslation(savedLines(lines, wanted[1]));
        this.stage.note(e instanceof QuotaError ? t("Traductions gratuites épuisées pour aujourd'hui") : t("Traduction indisponible"));
      },
    );
  }

  #show(value: Now) {
    const { cover, track, status, lyrics, error } = value;
    this.#now = value;
    // Souvent, seule la pochette a changé : relues, les mêmes paroles rejoueraient la ligne en cours.
    const source = JSON.stringify([track?.key, status, lyrics, error]);
    if (source !== this.#source) {
      this.#source = source;
      this.#lyrics = readLyrics(lyrics);
      this.stage.setLyrics(this.#lyrics, track ? lyricsCheck(value)[1] : t("Aucun morceau en cours"));
    }
    this.stage.setTrack(track, cover);
    this.#translate();
    this.#followCover(cover);
  }
}
