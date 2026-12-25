import type { Effect } from "./api.ts";
import { follows, type Line, type Word } from "./lyrics.ts";

export interface LyricStyle {
  mount(root: HTMLElement): void;
  /** `previous` : lignes déjà chantées, la plus récente en dernier. */
  setLine(line: Line | null, next: Line | null, previous: Line[]): void;
  /** Appelé à chaque image. L'état découle uniquement de la position, jamais d'une minuterie. */
  frame(positionMs: number): void;
}

export const clamp = (n: number) => Math.min(1, Math.max(0, n));
/** Avancement de 0 à 1 d'un mouvement de `duration` ms commencé à `start`, ralenti à l'arrivée. */
const ease = (pos: number, start: number, duration: number) => 1 - (1 - clamp((pos - start) / duration)) ** 3;
/** Comme `ease`, avec un léger dépassement avant de se poser. */
const spring = (t: number) => 1 + 2.4 * (t - 1) ** 3 + 1.4 * (t - 1) ** 2;

const el = (tag: string, className: string, text = "") => {
  const node = document.createElement(tag);
  node.className = className;
  node.textContent = text;
  return node;
};
export const textOf = (line?: Line | null) => line?.words.map((w) => w.text).join("") ?? "";

/** N'appelle `paint` que si la valeur a changé : un mot immobile n'est jamais redessiné. */
export class Painted {
  #last = NaN;
  #paint: (value: number) => void;
  constructor(paint: (value: number) => void) {
    this.#paint = paint;
  }
  set(value: number) {
    if (value === this.#last) return;
    this.#last = value;
    this.#paint(value);
  }
}

/** Force d'un mot de 0 à 1 : plus il est tenu longtemps, plus il frappe fort. */
const force = (w: Word) => 0.4 + 0.6 * clamp((w.end - w.start - 150) / 700);
/** Monte à 1 quand la voix atteint le mot, y reste tant qu'il est tenu, puis retombe. */
const hit = (pos: number, w: Word) => ease(pos, w.start - 60, 130) * (1 - ease(pos, w.end, 380));

/** Grossissement d'un mot chanté, borné pour ne pas toucher ses voisins. */
const growth = (w: Word) => Math.min(0.22, 0.7 / w.text.length);

abstract class Words implements LyricStyle {
  protected line: Line | null = null;
  protected box = el("p", "line");
  protected parts: ((pos: number) => void)[] = [];
  /** Copie de la ligne précédente, le temps qu'elle quitte l'écran. */
  #ghost: HTMLElement | null = null;
  #leaveAt = NaN;

  /** Prépare un mot et renvoie la fonction qui le dessine à une position donnée. */
  protected abstract word(node: HTMLElement, word: Word): (pos: number) => void;
  /** Sortie d'une ligne, `t` allant de 0 à 1. Sans elle, la ligne disparaît d'un coup. */
  protected leave?(ghost: HTMLElement, t: number): void;
  protected leaveMs = 340;

  mount(root: HTMLElement) {
    root.append(this.box);
  }

  setLine(line: Line | null, next: Line | null, previous: Line[]) {
    if (line === this.line) return;
    this.#dropGhost();
    if (this.line && this.leave) this.#keepGhost();
    this.line = line;
    this.parts = [];
    this.box.replaceChildren(...this.lay(line, next, previous));
  }

  /** Contenu de la ligne. */
  protected lay(line: Line | null, _next: Line | null, _previous: Line[]): Node[] {
    return this.words(line?.words ?? []);
  }

  protected words(words: Word[]) {
    return words.map((w) => {
      const node = el("span", "word", w.text);
      this.parts.push(this.word(node, w));
      return node;
    });
  }

  frame(pos: number) {
    for (const draw of this.parts) draw(pos);
    if (!this.#ghost) return;
    if (Number.isNaN(this.#leaveAt)) this.#leaveAt = pos;
    const t = (pos - this.#leaveAt) / this.leaveMs;
    if (t < 0 || t >= 1) this.#dropGhost();
    else this.leave!(this.#ghost, t);
  }

  /** Secousse de 0 à 1 à l'attaque du dernier mot chanté. */
  protected beat(pos: number) {
    const w = this.line?.words.findLast((w) => w.start <= pos);
    return w ? force(w) * (1 - clamp((pos - w.start) / 300)) ** 2 : 0;
  }

  #keepGhost() {
    const { offsetTop, offsetWidth, parentElement } = this.box;
    const ghost = this.box.cloneNode(true) as HTMLElement;
    ghost.classList.add("ghost");
    // La ligne suivante change la taille du bloc et du texte : la copie reste calée sur son centre.
    Object.assign(ghost.style, {
      left: `calc(50% - ${offsetWidth / 2}px)`,
      top: `calc(50% + ${offsetTop - parentElement!.offsetHeight / 2}px)`,
      width: `${offsetWidth}px`,
      fontSize: getComputedStyle(this.box).fontSize,
    });
    this.box.before(ghost);
    this.#ghost = ghost;
    this.#leaveAt = NaN;
  }

  #dropGhost() {
    this.#ghost?.remove();
    this.#ghost = null;
  }
}

/** La ligne entière est visible ; une couleur la parcourt et chaque mot bondit quand il est chanté. */
class Karaoke extends Words {
  #next = el("p", "next");
  // La ligne part de l'endroit où elle était annoncée et vient prendre sa place.
  #enter = new Painted((t) => {
    this.box.style.opacity = String(0.6 + 0.4 * t);
    this.box.style.transform = `translateY(${(1 - spring(t)) * 1.3}em) scale(${0.5 + 0.5 * spring(t)})`;
  });

  override mount(root: HTMLElement) {
    root.classList.add("karaoke");
    super.mount(root);
    root.append(this.#next);
  }

  protected word(node: HTMLElement, w: Word) {
    node.dataset.text = w.text;
    const fill = new Painted((t) => node.style.setProperty("--p", String(t)));
    const hop = new Painted((t) => {
      const h = t * force(w);
      node.style.setProperty("--hit", String(h));
      node.style.transform = `translateY(${h * -0.07}em) scale(${1 + growth(w) * h})`;
    });
    return (pos: number) => {
      fill.set(clamp((pos - w.start) / (w.end - w.start || 1)));
      hop.set(hit(pos, w));
    };
  }

  protected override leave(ghost: HTMLElement, t: number) {
    ghost.style.opacity = String((1 - t) ** 2);
    ghost.style.transform = `translateY(${ease(t, 0, 1) * -1.7}em) scale(${1 - 0.35 * t})`;
  }

  override setLine(line: Line | null, next: Line | null, previous: Line[]) {
    super.setLine(line, next, previous);
    this.#next.textContent = textOf(next);
  }

  override frame(pos: number) {
    super.frame(pos);
    if (this.line) this.#enter.set(clamp((pos - this.line.start) / 380));
  }
}

const ROW_CHARS = 18;
/** Coupe une ligne en rangées courtes, de longueurs proches. */
export function rowsOf(words: Word[]) {
  const total = words.reduce((n, w) => n + w.text.length, 0);
  const goal = total / Math.ceil(total / ROW_CHARS);
  const rows: Word[][] = [];
  let length = Infinity;
  for (const w of words) {
    if (length + w.text.length / 2 > goal) {
      rows.push([]);
      length = 0;
    }
    rows.at(-1)!.push(w);
    length += w.text.length;
  }
  return rows;
}

/** Avancement de 0 à 1, doux au départ comme à l'arrivée. */
const glide = (pos: number, start: number, duration: number) => {
  const t = clamp((pos - start) / duration);
  return t * t * t * (t * (6 * t - 15) + 10);
};

/**
 * Deux rangées sur un plan qui se balance. Les mots se matérialisent sur celle du bas ; finie, elle
 * glisse en haut, se ternit et se floute, puis s'évapore quand la suivante monte à son tour.
 */
class Drift extends Words {
  protected override leaveMs = 700;
  /** Début de la ligne si rien ne la précède : ses premiers mots ne peuvent pas apparaître avant. */
  #floor = -Infinity;
  /** Inclinaison du plan au départ de la dernière rangée. */
  #pose = "";
  // `--tilt` : rotation choisie dans les réglages, en degrés.
  #plane = new Painted((pos) => {
    const [x, y] = [0.3 * Math.sin(pos / 3100), Math.sin(pos / 2300)];
    this.box.style.transform = `rotateX(calc(var(--tilt) * ${x}deg)) rotateY(calc(var(--tilt) * ${y}deg)) rotateZ(calc(var(--tilt) * ${y / -8}deg))`;
  });

  override mount(root: HTMLElement) {
    root.classList.add("drift");
    super.mount(root);
  }

  /** Les rangées voisines sont là aussi : d'une ligne à l'autre, le mouvement continue sans coupure. */
  protected override lay(line: Line | null, next: Line | null, previous: Line[]) {
    if (!line) return [];
    const before: Line[] = [];
    for (const l of [...previous].reverse()) {
      if (!follows(l, before[0] ?? line)) break;
      before.unshift(l);
    }
    const tail = before.flatMap((l) => rowsOf(l.words)).slice(-2);
    const head = next && follows(line, next) ? rowsOf(next.words).slice(0, 1) : [];
    this.#floor = tail.length ? -Infinity : line.start;
    const rows = [...tail, ...rowsOf(line.words), ...head];
    const starts = rows.map((row) => row[0].start - 250);
    return rows.map((words, i) => {
      const row = el("span", "row");
      row.append(...this.words(words));
      const [from, up, away] = [i ? starts[i] : -Infinity, starts[i + 1] ?? Infinity, starts[i + 2] ?? Infinity];
      let shown = "";
      this.parts.push((pos) => {
        const [come, rise, dim, gone] = [glide(pos, from, 600), glide(pos, up, 600), glide(pos, up + 100, 900), glide(pos, away, 600)];
        const key = `${come} ${rise} ${dim} ${gone}`;
        if (key === shown) return;
        shown = key;
        const blur = 0.04 * dim + 0.22 * gone;
        row.style.opacity = String((1 - 0.55 * dim) * (1 - gone));
        row.style.filter = blur ? `blur(${blur}em)` : "none";
        row.style.transform = `translateY(${(1 - come - rise - 0.5 * gone) * 1.15}em) scale(${1 - 0.06 * gone})`;
      });
      return row;
    });
  }

  protected word(node: HTMLElement, w: Word) {
    const from = Math.max(w.start - 220, this.#floor);
    const appear = new Painted((t) => {
      node.style.opacity = String(t);
      node.style.filter = t === 1 ? "none" : `blur(${(1 - t) * 0.2}em)`;
      node.style.transform = `scale(${0.92 + 0.08 * t})`;
    });
    const glow = new Painted((t) => node.style.setProperty("--lit", `${t * 100}%`));
    const grow = new Painted((t) => node.style.setProperty("--hit", String(t)));
    return (pos: number) => {
      appear.set(glide(pos, from, 650));
      glow.set(pos < w.start ? 1 : 1 - clamp((pos - w.end) / 900));
      grow.set(hit(pos, w) * force(w));
    };
  }

  override setLine(line: Line | null, next: Line | null, previous: Line[]) {
    if (line !== this.line) this.#pose = this.box.style.transform;
    // Seulement avant un silence : sinon les rangées passent elles-mêmes d'une ligne à l'autre.
    this.leave = line ? undefined : this.#evaporate;
    super.setLine(line, next, previous);
  }

  #evaporate = (ghost: HTMLElement, t: number) => {
    const gone = glide(t, 0, 1);
    ghost.style.opacity = String(1 - gone);
    ghost.style.filter = `blur(${gone * 0.22}em)`;
    ghost.style.transform = `translateY(${gone * -0.6}em) ${this.#pose}`;
  };

  override frame(pos: number) {
    super.frame(pos);
    if (this.line) this.#plane.set(pos);
  }
}

/** Un mur de grandes capitales qui monte ligne après ligne ; les lettres s'y écrasent et le font trembler. */
class Wall extends Words {
  #past = el("div", "past");
  // La ligne finie rétrécit jusqu'à sa place dans le mur.
  #rise = new Painted((t) => {
    this.#past.style.transform = `translateY(${(1 - t) * 1.4}em)`;
    const last = this.#past.lastElementChild as HTMLElement | null;
    if (last) last.style.cssText = `opacity: ${1 - 0.45 * t}; transform: scale(${1 + 0.7 * (1 - t)})`;
  });
  #shake = new Painted((beat) => {
    const [x, y] = [Math.sin(beat * 40) * 0.09, Math.cos(beat * 31) * 0.06].map((n) => n * beat);
    this.box.style.transform = `translate(${x}em, ${y}em) scale(${1 + 0.07 * beat}) rotate(${x * 16}deg)`;
  });

  override mount(root: HTMLElement) {
    root.classList.add("wall");
    root.append(this.#past);
    super.mount(root);
  }

  protected word(node: HTMLElement, w: Word) {
    const letters = [...w.text].map((c) => el("span", "letter", c));
    node.replaceChildren(...letters);
    const step = Math.min(45, (w.end - w.start) / letters.length);
    const slams = letters.map(
      (letter, i) =>
        [
          w.start - 90 + i * step,
          new Painted((t) => {
            const far = (1 - t) ** 2;
            letter.style.opacity = String(clamp(t * 3));
            letter.style.transform = `translateY(${far * -0.5}em) scale(${1 + 2.2 * far}) rotate(${far * (i % 2 ? 22 : -22)}deg)`;
          }),
        ] as const,
    );
    // Un mot tenu s'étire vers le haut.
    const stretch = new Painted((t) => {
      node.style.setProperty("--lit", `${100 - t * 100}%`);
      node.style.transform = `scale(${1 + 0.05 * t}, ${1 + 0.28 * t})`;
    });
    return (pos: number) => {
      for (const [start, slam] of slams) slam.set(clamp((pos - start) / 200));
      stretch.set(hit(pos, w) * force(w));
    };
  }

  override setLine(line: Line | null, next: Line | null, previous: Line[]) {
    super.setLine(line, next, previous);
    this.#past.replaceChildren(...(line ? previous.slice(-2) : []).map((l) => el("p", "", textOf(l))));
  }

  override frame(pos: number) {
    super.frame(pos);
    if (!this.line) return;
    this.#rise.set(ease(pos, this.line.start, 380));
    this.#shake.set(this.beat(pos));
  }
}

/** Les mots sont déjà là, flous et plus grands ; la voix les rend nets d'un coup et les fait rayonner. */
class Focus extends Words {
  override mount(root: HTMLElement) {
    root.classList.add("focus");
    super.mount(root);
  }

  protected word(node: HTMLElement, w: Word) {
    const sharpen = new Painted((t) => {
      node.style.opacity = String(0.22 + 0.78 * t);
      node.style.filter = t === 1 ? "none" : `blur(${(1 - t) * 0.22}em)`;
    });
    const swell = new Painted((t) => {
      node.style.setProperty("--hit", String(t));
      node.style.transform = `scale(${1 + growth(w) * t})`;
    });
    const glow = new Painted((t) => node.style.setProperty("--lit", `${t * 100}%`));
    return (pos: number) => {
      sharpen.set(ease(pos, w.start - 100, 300));
      swell.set(hit(pos, w) * force(w));
      glow.set(pos < w.start ? 1 : 1 - clamp((pos - w.end) / 1200));
    };
  }

  /** La ligne finie se dissout vers le spectateur. */
  protected override leave(ghost: HTMLElement, t: number) {
    ghost.style.opacity = String((1 - t) ** 2);
    ghost.style.filter = `blur(${t * 0.35}em)`;
    ghost.style.transform = `scale(${1 + 0.35 * t})`;
  }
}

/** Côté du message, au hasard mais toujours le même pour une ligne donnée. */
const mine = (line: Line) => Math.abs(Math.sin(line.start * 12.9898) * 43758.5453) % 1 < 0.5;

/** Une conversation : chaque ligne est un message, reçu ou envoyé, qui pousse les précédents. */
class Messages extends Words {
  #thread = el("div", "thread");
  #past: HTMLElement[] = [];
  #push = new Painted((t) => {
    const left = 1 - ease(t, 0, 1);
    this.#thread.style.transform = `translateY(calc(${this.box.offsetHeight * left}px + ${0.18 * left}em))`;
    this.box.style.opacity = String(clamp(t * 3));
    this.box.style.scale = String(0.5 + 0.5 * spring(t));
    for (const [i, bubble] of this.#past.entries()) bubble.style.opacity = String(clamp(1 - (this.#past.length - i - 1 + t) / 6));
  });

  override mount(root: HTMLElement) {
    root.classList.add("messages");
    this.#thread.append(this.box);
    root.append(this.#thread);
  }

  protected word(node: HTMLElement, w: Word) {
    const ink = new Painted((t) => (node.style.opacity = String(0.55 + 0.45 * t)));
    return (pos: number) => ink.set(ease(pos, w.start - 60, 200));
  }

  override setLine(line: Line | null, next: Line | null, previous: Line[]) {
    if (line === this.line) return;
    this.#thread.classList.toggle("over", !line);
    if (!line) return void (this.line = null); // la conversation s'efface en gardant ses messages
    super.setLine(line, next, previous);
    const side = (l: Line) => (mine(l) ? "bubble mine" : "bubble");
    this.box.className = `line ${side(line)}`;
    this.#past = previous.map((l) => el("p", side(l), textOf(l)));
    this.#thread.replaceChildren(...this.#past, this.box);
  }

  override frame(pos: number) {
    super.frame(pos);
    if (this.line) this.#push.set(clamp((pos - this.line.start) / 420));
  }
}

const EFFECTS: Record<Exclude<Effect, "none">, new () => LyricStyle> = {
  karaoke: Karaoke, drift: Drift, wall: Wall, focus: Focus, messages: Messages,
};

export const createStyle = (effect: Effect): LyricStyle | null => (effect === "none" ? null : new EFFECTS[effect]());
