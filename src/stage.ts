import type { Now, Settings } from "./api.ts";
import { offsetText, t } from "./i18n.ts";
import { lineAt, type Line, type Lyrics } from "./lyrics.ts";
import { veilFor, type Palette } from "./palette.ts";
import { clamp, createStyle, Painted, textOf, type LyricStyle } from "./styles.ts";
import { VISUALIZERS, type Draw, type Sound, type Visualizer } from "./visualizer.ts";

const PREVIOUS_LINES = 5;

const seek = (path: string) =>
  `<path d="${path}" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/><text x="12" y="16.2">10</text>`;
/** Nom compris par `media::control`, nom affiché, dessin. */
const ACTIONS = [
  ["back", "Reculer de 10 secondes", seek("M7 5.5H12a8 8 0 1 1-8 8M9.5 2.5l-3 3 3 3")],
  ["previous", "Titre précédent", `<path d="M6 5h2.4v14H6zM19 5v14L9 12z"/>`],
  ["toggle", "Lecture ou pause", `<path class="play" d="M7 4v16l13-8z"/><path class="pause" d="M6.5 4.5h4v15h-4zM13.5 4.5h4v15h-4z"/>`],
  ["next", "Titre suivant", `<path d="M15.6 5H18v14h-2.4zM5 5v14l10-7z"/>`],
  ["forward", "Avancer de 10 secondes", seek("M17 5.5H12a8 8 0 1 0 8 8M14.5 2.5l3 3-3 3")],
] as const;

/** Choix du bouton des paroles. */
const EFFECTS = [
  ["karaoke", "Karaoké"],
  ["drift", "Dérive 3D"],
  ["wall", "Grand mur"],
  ["focus", "Mise au point"],
  ["messages", "Messages"],
] as const;

const icon = (paths: string) =>
  `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${paths}</svg>`;
const ICONS = {
  panel: icon(`<path d="M4 6.5h16M4 12h11M4 17.5h14"/>`),
  full: icon(`<path d="M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5"/>`),
  leave: icon(`<path d="M9 4v5H4M15 4v5h5M9 20v-5H4M15 20v-5h5"/>`),
  clock: icon(`<circle cx="12" cy="12" r="8.5"/><path d="M12 7v5l3.5 2"/>`),
  effects: icon(`<path d="M9 17.5V5.5l10-2v12"/><circle cx="6.5" cy="17.5" r="2.5"/><circle cx="16.5" cy="15.5" r="2.5"/>`),
  translate: icon(`<path d="M3.5 6h9M8 4v2c0 4-2 7-4.5 8.5M5.5 9c1 2.5 3 4.5 5.5 5.5M12 20l4.2-10 4.2 10M13.4 17h5.6"/>`),
  backdrop: icon(`<rect x="3.5" y="4.5" width="17" height="15" rx="2"/><circle cx="9" cy="10" r="1.6"/><path d="m4.5 17.5 5-4 3 2.5 3.5-3.5 4 4"/>`),
  size: icon(`<path d="m2.5 18 4-9.5 4 9.5M4 14.5h5M12.5 18 17 5.5 21.5 18M14.2 13.5h5.6"/>`),
  tint: icon(`<path d="M12 3.5c3.5 4 6 6.8 6 10a6 6 0 0 1-12 0c0-3.2 2.5-6 6-10z"/><path d="M12 16.5a3 3 0 0 0 3-3"/>`),
  visualizer: icon(`<path d="M4 10v4M8 6v12M12 9v6M16 4v16M20 10v4"/>`),
  offset: icon(`<path d="M12 5v14M8.5 8.5 5 12l3.5 3.5M15.5 8.5 19 12l-3.5 3.5"/>`),
  volume: icon(`<path d="M4 9.5v5h3.5l4.5 4V5.5l-4.5 4z" fill="currentColor"/><path class="low" d="M15.5 9.5a3.5 3.5 0 0 1 0 5"/><path class="high" d="M18 6.8a7.4 7.4 0 0 1 0 10.4"/><path class="mute" d="m16 9.5 5 5m0-5-5 5"/>`),
};

const NOTES = ["♪", "♫", "♪"];
const clockText = (ms: number) => `${Math.floor(ms / 60_000)}:${String(Math.floor(ms / 1000) % 60).padStart(2, "0")}`;

const div = (className: string, ...children: Node[]) => {
  const node = document.createElement("div");
  node.className = className;
  node.append(...children);
  return node;
};

/** Bouton rond ; `action` est le nom reçu au clic. */
const button = (action: string, html: string, label = "") => {
  const node = document.createElement("button");
  node.type = "button";
  node.dataset.action = action;
  node.setAttribute("aria-label", label);
  node.innerHTML = html;
  return node;
};
const slider = (action: string) => {
  const node = div("timeline", div("rail", div("played")));
  node.dataset.action = action;
  return node;
};

type Layout = Omit<Settings, "display"> & { display: Settings["display"] | "full" };

/** Relie une horloge, des paroles et une animation. Partagé par l'overlay, le plein écran et l'aperçu. */
export class Stage {
  #root: HTMLElement;
  #position: () => number;
  #offset: () => number;
  #cover = Object.assign(document.createElement("img"), { className: "cover", alt: "", hidden: true, draggable: false });
  #veil = div("veil");
  #title = div("title");
  #artist = div("artist");
  #track: Now["track"] = null;
  #timeline = slider("timeline");
  #elapsed = div("time");
  #total = div("time");
  #played = new Painted((at) => this.#timeline.style.setProperty("--at", String(at)));
  #seconds = new Painted((s) => (this.#elapsed.textContent = clockText(s * 1000)));
  #canvas = document.createElement("canvas");
  /** Élément large comme la pochette, autour duquel le visualiseur se dessine. */
  #frame: HTMLElement;
  #visualizer: Draw | null = null;
  #visualizerName: Visualizer = "none";
  #amplitude = 1;
  #panelButton = button("panel", ICONS.panel);
  #translateButton = button("translate", ICONS.translate);
  #tintButton = button("tint", ICONS.tint);
  /** Taille des paroles en plein écran, en pourcentage. */
  #percent = div("percent");
  /** Décalage des paroles de ce titre. */
  #delay = div("percent");
  #volumeButton = button("volume", ICONS.volume);
  #volume = slider("volume-rail");
  #popupTimer = 0;
  #noteTimer = 0;
  #backdrop = Object.assign(document.createElement("img"), { className: "backdrop", alt: "", draggable: false });
  /** En plein écran, dit pourquoi il n'y a pas de paroles. */
  #message = div("message");
  #userScroll = -Infinity;
  #panel = div("panel", div("scroll"));
  #panelLine = -1;
  #notes = div("notes", ...NOTES.map((note) => Object.assign(document.createElement("span"), { textContent: note })));
  /** Les notes se balancent 30 fois par seconde au plus : c'est assez, et deux fois moins coûteux. */
  #dance = new Painted((tick) => {
    for (const [i, note] of [...this.#notes.children].entries()) {
      const swing = tick / 14 - i * 0.9;
      (note as HTMLElement).style.transform = `translateY(${Math.sin(swing) * 0.22}em) rotate(${Math.sin(swing / 2) * 12}deg)`;
    }
  });
  #shadow = "";
  #style: LyricStyle | null = null;
  #text = div("lyrics");
  #layout = "";
  #lines: Line[] = [];
  #playing = false;
  #timer = 0;
  #shown: { style: LyricStyle | null; line: Line | null; next: Line | null } = { style: null, line: null, next: null };

  /** `offset` décale les paroles sans toucher à la barre de lecture. */
  constructor(root: HTMLElement, position: () => number, offset = () => 0) {
    this.#root = this.#frame = root;
    this.#position = position;
    this.#offset = offset;
    this.#panel.addEventListener("wheel", () => (this.#userScroll = performance.now()), { passive: true });
    this.setVolume(1);
    // Une police arrivée après coup change la largeur des mots.
    document.fonts.addEventListener("loadingdone", () => {
      if (this.#style) this.#fit();
      this.#scrollPanel();
    });
  }

  setLayout({ display, effect, tilt, coverLyrics, panel, visualizer, amplitude, language, fullView, fullBackdrop, fullTint, fullSize, translate }: Layout) {
    this.#root.style.setProperty("--tilt", String(tilt));
    this.#amplitude = amplitude / 100;
    this.#root.style.setProperty("--margin", `${0.85 * Math.max(1, this.#amplitude)}em`);
    this.#panelButton.setAttribute("aria-label", t("Afficher ou cacher le volet de paroles"));
    this.#panelButton.setAttribute("aria-pressed", String(panel));
    this.#translateButton.setAttribute("aria-label", t("Afficher ou cacher la traduction des paroles"));
    this.#translateButton.setAttribute("aria-pressed", String(translate));
    this.#translateButton.hidden = !panel;
    this.#tintButton.setAttribute("aria-label", t("Couleurs de la pochette"));
    this.#tintButton.setAttribute("aria-pressed", String(fullTint !== "black"));
    this.#percent.textContent = `${fullSize} %`;
    if (this.#root.style.getPropertyValue("--lyrics") !== String(fullSize / 100)) {
      this.#root.style.setProperty("--lyrics", String(fullSize / 100));
      if (this.#style) this.#fit();
      this.#scrollPanel("instant");
    }
    if (display === "full" && fullView === "clock") this.#root.dataset.tint = fullTint;
    else delete this.#root.dataset.tint;
    if (this.#panel.hidden === panel) {
      this.#panel.hidden = !panel;
      this.#resetPanel();
      this.#shown.style = null; // la place des paroles a changé : leur taille est à revoir
      this.draw();
    }
    const full = display === "full";
    const large = full && fullView === "cover";
    if (display === "lyrics" || (full && !large)) visualizer = "none";
    const place = full ? "full" : display === "cover" ? coverLyrics : "alone";
    const layout = `${place} ${effect} ${language} ${full ? `${fullView} ${fullBackdrop}` : ""}`;
    if (layout === this.#layout) return this.#showVisualizer(visualizer);
    this.#layout = layout;
    this.#root.replaceChildren();
    this.popup("");
    this.#root.dataset.display = display;
    this.#root.dataset.lyrics = place;
    this.#text = div("lyrics", this.#notes);
    this.#frame = this.#root;
    this.#visualizerName = "none";
    if (display === "lyrics") {
      this.#root.append(this.#text);
    } else if (full) {
      const slot = div("slot", this.#text);
      const corner = this.#corner("leave", t("Quitter le plein écran"), effect);
      corner.prepend(button("size", ICONS.size, t("Taille des paroles")));
      corner.append(div("sizes", button("size:-10", "−", t("Réduire les paroles")), this.#percent, button("size:10", "+", t("Agrandir les paroles"))));
      const scene = div("scene", slot, this.#message);
      if (large) {
        const back = t("Revenir à l'heure et aux paroles");
        this.#frame = button("cover", "", back);
        this.#frame.className = "frame";
        this.#frame.append(div("art", this.#cover));
        scene.prepend(this.#frame);
        corner.prepend(this.#visualizerButton(), button("cover", ICONS.clock, back));
        this.#root.append(scene, this.#panel, this.#fullBar(), corner);
      } else {
        const thumb = button("cover", "", t("Voir la pochette en grand"));
        thumb.append(this.#cover);
        this.#panelButton.remove(); // ici, une seule ligne à la fois
        const backdrop = button("backdrop", ICONS.backdrop, t("Afficher la pochette en fond"));
        backdrop.setAttribute("aria-pressed", String(fullBackdrop));
        corner.prepend(backdrop);
        corner.prepend(this.#tintButton);
        // Le voile reste sans la pochette : la couleur de fond ne change pas quand on la retire.
        this.#root.append(...(fullBackdrop ? [this.#backdrop] : []), this.#veil);
        this.#root.append(scene, this.#fullBar(thumb), corner);
      }
    } else {
      const slot = div("slot", this.#text);
      const sheet = div("sheet", this.#bar());
      const corner = this.#corner("full", t("Plein écran"), place === "none" ? "none" : effect);
      corner.prepend(this.#visualizerButton(), button("offset", ICONS.offset, t("Décalage du titre")));
      corner.append(div("offsets", button("offset:-100", "−", t("Retarder les paroles de 0,1 seconde")), this.#delay, button("offset:100", "+", t("Avancer les paroles de 0,1 seconde"))));
      this.#root.append(div("art", this.#cover, this.#veil, sheet, corner), this.#panel);
      if (place === "over") sheet.prepend(slot);
      if (place === "below") this.#root.append(slot);
    }
    this.#style = place === "none" ? null : createStyle(effect);
    this.#style?.mount(this.#text);
    if (!this.#style) this.#root.classList.remove("singing", "resting");
    this.#showVisualizer(visualizer);
    this.#showState();
    this.#resetPanel(); // remis en place, il est revenu en haut
    this.draw();
  }

  /** Ne touche à rien d'autre : tout reconstruire ferait remonter les paroles défilées. */
  #showVisualizer(name: Visualizer) {
    if (name === this.#visualizerName) return;
    this.#visualizerName = name;
    this.#canvas.remove();
    this.#visualizer = name === "none" ? null : VISUALIZERS[name]();
    this.#canvas = document.createElement("canvas");
    if (this.#visualizer) this.#frame.prepend(this.#canvas);
    this.#cover.style.scale = "";
    this.#root.classList.toggle("visualizer", name !== "none");
  }

  /** `status` remplace les paroles dans le volet quand il n'y en a pas. */
  setLyrics(lyrics: Lyrics | null, status = "") {
    this.#message.textContent = lyrics?.lines.length ? "" : status;
    this.#lines = lyrics?.lines ?? [];
    const texts = lyrics ? this.#lines.map((line) => textOf(line)) : [status];
    this.#panel.firstElementChild!.replaceChildren(
      ...texts.map((text, i) => {
        const node = Object.assign(document.createElement("p"), { textContent: text });
        if (lyrics) node.dataset.action = `line:${i}`;
        return node;
      }),
    );
    this.#resetPanel();
    this.draw();
  }

  /** Court message sous les boutons du coin. */
  note(text: string) {
    const corner = this.#root.querySelector<HTMLElement>(".corner");
    if (!corner) return;
    clearTimeout(this.#noteTimer);
    corner.dataset.note = text;
    this.#noteTimer = window.setTimeout(() => delete corner.dataset.note, 5000);
  }

  /** Une traduction par ligne, ou rien. */
  setTranslation(texts: string[] | null) {
    for (const [i, line] of [...this.#panel.firstElementChild!.children].entries()) {
      line.querySelector("small")?.remove();
      const text = texts?.[i];
      if (text && text !== line.textContent!.trim()) line.append(Object.assign(document.createElement("small"), { textContent: text }));
    }
    this.#scrollPanel("instant");
  }

  /** Toutes les paroles sont affichées. */
  get panelOpen() {
    return !this.#panel.hidden && this.#root.contains(this.#panel);
  }

  /** Défilement à la main : le volet cesse un moment de suivre la musique. */
  scrollBy(pixels: number) {
    this.#userScroll = performance.now();
    this.#panel.scrollBy({ top: pixels, behavior: "smooth" });
  }

  /** Reprend le suivi, droit à la ligne chantée. */
  #resetPanel() {
    this.#panelLine = -1;
    this.#userScroll = -Infinity;
  }
  followAgain() {
    this.#userScroll = -Infinity;
  }

  /** Ouvre la barre de volume, le choix de l'animation, la taille ou le décalage des paroles, qui se referment seuls ; `""` referme. */
  popup(name: "" | "volume" | "menu" | "size" | "offset") {
    this.#delay.textContent = offsetText(this.#offset());
    clearTimeout(this.#popupTimer);
    this.#root.dataset.open = name;
    if (name) this.#popupTimer = window.setTimeout(() => this.popup(""), 4000);
  }
  toggle(name: "volume" | "menu" | "size" | "offset") {
    this.popup(this.#root.dataset.open === name ? "" : name);
  }

  setTrack(track: Now["track"], cover: string | null) {
    this.#track = track;
    this.#total.textContent = clockText(track?.durationMs ?? 0);
    this.#title.textContent = track?.title ?? "";
    this.#artist.textContent = track?.artist ?? "";
    this.#showState();
    this.#cover.hidden = this.#backdrop.hidden = !cover;
    if (!cover || this.#cover.src === cover) return;
    this.#cover.src = this.#backdrop.src = cover;
    this.#adaptVeil();
  }

  /** De 0 à 1. */
  setVolume(level: number) {
    this.#volume.style.setProperty("--at", String(level));
    this.#volumeButton.dataset.level = level === 0 ? "mute" : level < 0.5 ? "low" : "high";
  }

  setTheme({ text, accent, shadow }: Palette, size: number, font: string) {
    const css = this.#root.style;
    css.setProperty("--text", text);
    css.setProperty("--accent", accent);
    css.setProperty("--shadow", shadow);
    css.fontSize = `${size}px`;
    css.fontFamily = `"${font.replace(/["\\]/g, "")}", "Segoe UI", sans-serif`;
    if (this.#style) this.#fit();
    if (shadow === this.#shadow) return;
    this.#shadow = shadow;
    this.#adaptVeil();
  }

  /** En pause, plus aucune image n'est calculée. */
  setPlaying(playing: boolean) {
    if (playing === this.#playing) return;
    this.#playing = playing;
    this.#showState();
    clearInterval(this.#timer);
    // Une minuterie plutôt que requestAnimationFrame : celui-ci fait recomposer tout l'écran à
    // chaque rafraîchissement (145 fois par seconde ici), même quand aucun mot ne change.
    if (playing) this.#timer = window.setInterval(() => this.draw(), 16);
  }

  setSound(sound: Sound) {
    if (!this.#visualizer) return;
    const canvas = this.#canvas;
    const size = Math.round(canvas.clientWidth * devicePixelRatio);
    if (canvas.width !== size) canvas.width = canvas.height = size;
    const ctx = canvas.getContext("2d")!;
    ctx.resetTransform();
    ctx.globalAlpha = 1;
    ctx.clearRect(0, 0, size, size);
    ctx.translate(size / 2, size / 2);
    ctx.fillStyle = ctx.strokeStyle = getComputedStyle(canvas).color;
    const side = this.#frame.offsetWidth * devicePixelRatio;
    const levels = sound.levels.map((n) => n / 255);
    this.#visualizer({
      ctx, levels, side,
      wave: sound.wave.map((n) => n / 127),
      bass: Math.max(...levels.slice(0, 4)),
      beat: sound.beat / 255,
      unit: side / 7,
      amplitude: this.#amplitude,
      silent: !levels.some(Boolean),
      now: performance.now(),
      cover: this.#cover,
    });
  }

  /** Garde la ligne chantée un peu au-dessus du milieu du volet, sauf 4 s après un défilement à la main. */
  #scrollPanel(behavior: ScrollBehavior = "smooth") {
    const list = this.#panel.firstElementChild as HTMLElement;
    const line = list.children[Math.max(0, this.#panelLine)] as HTMLElement | undefined;
    if (this.#panel.hidden || !line || performance.now() - this.#userScroll < 4000) return;
    this.#panel.scrollTo({ top: line.offsetTop + line.offsetHeight / 2 - this.#panel.clientHeight * 0.42, behavior });
  }

  #showPanel(pos: number) {
    const i = this.#lines.findLastIndex((line) => line.start <= pos);
    if (this.#panel.hidden || (i === this.#panelLine && i >= 0)) return;
    if (i < 0 && this.#panelLine === -2) return;
    // Volet tout juste rempli ou affiché : droit à la bonne ligne, sans défiler depuis le haut.
    const behavior = this.#panelLine === -1 ? "instant" : "smooth";
    this.#panelLine = i < 0 ? -2 : i;
    for (const [n, line] of [...this.#panel.firstElementChild!.children].entries()) {
      line.className = n === i ? "now" : n < i ? "sung" : "";
    }
    this.#scrollPanel(behavior);
  }

  /** En pause, les paroles s'effacent mais la pochette reste : son bouton sert à reprendre. */
  #showState() {
    const { display } = this.#root.dataset;
    const visible = this.#playing || display === "full" || (display === "cover" && !!this.#track);
    this.#root.classList.toggle("off", !visible);
    this.#root.classList.toggle("paused", !this.#playing);
  }

  #buttons() {
    this.#volumeButton.setAttribute("aria-label", t("Volume"));
    return ACTIONS.map(([action, label, paths]) => button(action, `<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">${paths}</svg>`, t(label)));
  }

  #bar() {
    const progress = div("progress", this.#elapsed, this.#timeline, this.#total);
    return div("bar", this.#title, this.#artist, progress, div("buttons", ...this.#buttons(), this.#volumeButton), div("volume-pop", this.#volume));
  }

  #fullBar(...thumb: HTMLElement[]) {
    const song = div("song", ...thumb, div("names", this.#title, this.#artist));
    const side = div("side buttons", this.#volumeButton, this.#volume, this.#elapsed, this.#total);
    return div("bar", song, div("buttons", ...this.#buttons()), side, this.#timeline);
  }

  #visualizerButton() {
    return button("visualizer", ICONS.visualizer, t("Visualiseur audio autour de la pochette"));
  }

  /**
   * Boutons en haut à droite : animation, traduction et volet des paroles, puis `full` pour agrandir ou `leave` pour revenir.
   * `none` : aucune parole sur la pochette. Le plein écran, lui, en montre toujours.
   */
  #corner(action: "full" | "leave", label: string, effect: Settings["effect"] | "none") {
    const choices = action === "full" ? [["none", "Aucune"] as const, ...EFFECTS] : EFFECTS;
    const menu = div("menu", ...choices.map(([name, text]) => {
      const choice = button(`effect:${name}`, t(text), t(text));
      choice.setAttribute("aria-pressed", String(name === effect));
      return choice;
    }));
    const effects = button("effects", ICONS.effects, t("Animation des paroles"));
    return div("corner", effects, this.#translateButton, this.#panelButton, button(action, ICONS[action], label), menu);
  }

  /** Assombrit la pochette juste assez pour que les paroles posées dessus se lisent. */
  #adaptVeil() {
    const { src } = this.#cover;
    if (!src || !this.#shadow) return;
    const shadow = this.#shadow;
    veilFor(src, shadow).then(({ amount, edge }) => {
      if (this.#cover.src !== src || this.#shadow !== shadow) return;
      this.#veil.style.setProperty("--amount", `${amount * 100}%`);
      this.#root.style.setProperty("--edge", edge);
    }, console.error);
  }

  /** Avec la pochette, la place est comptée : réduit le texte d'une ligne trop longue. */
  #fit() {
    const slot = this.#text.parentElement!;
    this.#text.style.fontSize = "";
    if (!slot.classList.contains("slot") || !slot.clientHeight) return;
    const line = this.#text.querySelector(".line:not(.ghost)")!;
    const bubble = line.classList.contains("bubble"); // son texte passe à la ligne, seule sa pointe dépasse
    const tooBig = () => this.#text.offsetHeight > slot.clientHeight || (!bubble && line.scrollWidth > line.clientWidth + 1);
    const full = parseFloat(getComputedStyle(this.#text).fontSize);
    for (let scale = 0.9; scale > 0.3 && tooBig(); scale *= 0.9) this.#text.style.fontSize = `${full * scale}px`;
  }

  /** À appeler aussi quand la position change en pause. */
  draw() {
    const now = this.#position();
    const duration = this.#track?.durationMs ?? 0;
    this.#played.set(duration ? Math.round(clamp(now / duration) * 1000) / 1000 : 0);
    this.#seconds.set(Math.floor(Math.max(0, duration ? Math.min(now, duration) : now) / 1000));
    const pos = now + this.#offset();
    this.#showPanel(pos);
    if (!this.#style) return;
    const { line, next } = lineAt(this.#lines, pos);
    const shown = this.#shown;
    if (shown.style !== this.#style || shown.line !== line || shown.next !== next) {
      this.#shown = { style: this.#style, line, next };
      const i = line ? this.#lines.indexOf(line) : 0;
      this.#style.setLine(line, next, this.#lines.slice(Math.max(0, i - PREVIOUS_LINES), i));
      this.#root.classList.toggle("singing", !!(line || next));
      this.#root.classList.toggle("resting", !line && this.#lines.length > 0);
      this.#fit();
    }
    if (!line) this.#dance.set(Math.floor(pos / 33));
    this.#style.frame(pos);
  }
}
