export type Visualizer = "none" | "bars" | "wave" | "rings" | "pulse" | "glow" | "particles";

/** Reçu 30 fois par seconde : 16 bandes de 0 à 255, 128 points d'onde de -127 à 127, battement de 0 à 255. */
export interface Sound {
  levels: number[];
  wave: number[];
  beat: number;
}

/** L'origine du dessin est le centre de la pochette, l'unité vaut un septième de son côté. */
interface Frame {
  ctx: CanvasRenderingContext2D;
  levels: number[];
  wave: number[];
  bass: number;
  /** Force du battement qui commence, 0 entre deux battements. */
  beat: number;
  side: number;
  unit: number;
  amplitude: number;
  silent: boolean;
  now: number;
  cover: HTMLImageElement;
}
export type Draw = (frame: Frame) => void;

/** Point du contour de la pochette, agrandi de `grow`, pour `t` de 0 à 1 ; puis la direction vers l'extérieur. */
export function outline(t: number, side: number, grow: number): [x: number, y: number, nx: number, ny: number] {
  const radius = side * 0.05 + grow;
  const straight = side * 0.9;
  const arc = (Math.PI / 2) * radius;
  const quarter = Math.floor(t * 4) % 4;
  const along = ((t * 4) % 1) * (straight + arc);
  const angle = along < straight ? 0 : (along - straight) / radius;
  // Côté du haut, de gauche à droite, puis son coin droit.
  const x = Math.min(along, straight) - straight / 2 + Math.sin(angle) * radius;
  const y = -straight / 2 - Math.cos(angle) * radius;
  const [c, s] = [[1, 0], [0, 1], [-1, 0], [0, -1]][quarter];
  const [nx, ny] = [Math.sin(angle), -Math.cos(angle)];
  return [x * c - y * s, x * s + y * c, nx * c - ny * s, nx * s + ny * c];
}

function frameAround(ctx: CanvasRenderingContext2D, side: number, grow: number) {
  ctx.beginPath();
  ctx.roundRect(-side / 2 - grow, -side / 2 - grow, side + 2 * grow, side + 2 * grow, side * 0.05 + grow);
}

const BARS = 32;
/** Fines barres : graves au milieu de chaque côté, aigus vers les coins. */
const bars = (): Draw => ({ ctx, levels, side, unit, amplitude, silent }) => {
  if (silent) return;
  const corner = side * 0.05;
  const pitch = (side - 2 * corner) / BARS;
  ctx.beginPath();
  for (let turn = 0; turn < 4; turn++) {
    for (let i = 0; i < BARS; i++) {
      const height = levels[Math.floor(Math.abs(i - (BARS - 1) / 2))] * unit * 0.72 * amplitude;
      ctx.roundRect(-side / 2 + corner + (i + 0.3) * pitch, -side / 2 - unit * 0.1 - height, pitch * 0.4, height, pitch * 0.2);
    }
    ctx.rotate(Math.PI / 2);
  }
  ctx.fill();
};

const POINTS = 256;
/** La vraie forme d'onde du son, enroulée autour de la pochette et doublée de son reflet. */
const wave = (): Draw => ({ ctx, wave, side, unit, amplitude, silent }) => {
  if (silent) return;
  ctx.lineWidth = unit * 0.06;
  ctx.lineJoin = "round";
  for (const [sign, alpha] of [[-1, 0.35], [1, 1]]) {
    ctx.globalAlpha = alpha;
    ctx.beginPath();
    for (let i = 0; i < POINTS; i++) {
      // Aller puis retour : les deux bouts de l'onde se rejoignent.
      const value = wave[Math.min(wave.length - 1, Math.floor((1 - Math.abs((2 * i) / POINTS - 1)) * wave.length))];
      const [x, y, nx, ny] = outline(i / POINTS, side, unit * 0.12);
      const out = Math.max(0, 0.3 + 0.3 * value * sign) * amplitude * unit;
      ctx.lineTo(x + nx * out, y + ny * out);
    }
    ctx.closePath();
    ctx.stroke();
  }
};

/** Un contour part de la pochette à chaque battement et s'efface en s'éloignant. */
const rings = (): Draw => {
  let born: { at: number; force: number }[] = [];
  return ({ ctx, side, unit, amplitude, bass, beat, now, silent }) => {
    born = silent ? [] : born.filter((ring) => now - ring.at < 1100);
    if (beat) born.push({ at: now, force: beat });
    if (silent) return;
    for (const { at, force } of born) {
      const t = (now - at) / 1100;
      ctx.globalAlpha = (1 - t) ** 1.5 * Math.min(1, 0.35 + force);
      ctx.lineWidth = unit * 0.09 * (1 - t) * (0.5 + force);
      frameAround(ctx, side, unit * (0.06 + (0.35 + 0.45 * force) * amplitude * (1 - (1 - t) ** 2)));
      ctx.stroke();
    }
    ctx.globalAlpha = 0.5;
    ctx.lineWidth = unit * 0.03;
    frameAround(ctx, side, unit * (0.06 + 0.12 * bass * amplitude));
    ctx.stroke();
  };
};

/** L'image bat au rythme de la musique et déborde en échos ; le cadre et ses boutons ne bougent pas. */
const pulse = (): Draw => {
  let smooth = 0;
  return ({ ctx, side, unit, amplitude, bass, beat, silent, cover }) => {
    smooth = silent ? 0 : Math.max(Math.sqrt(beat), 0.25 * bass, smooth * 0.82);
    cover.style.scale = silent ? "" : String(1.03 + 0.09 * smooth * amplitude);
    if (silent || cover.hidden || !cover.complete) return;
    for (const [reach, alpha] of [[0.7, 0.25], [0.42, 0.45], [0.18, 0.8]]) {
      const grow = unit * reach * smooth * amplitude;
      ctx.save();
      ctx.globalAlpha = alpha;
      frameAround(ctx, side, grow);
      ctx.clip();
      ctx.drawImage(cover, -side / 2 - grow, -side / 2 - grow, side + 2 * grow, side + 2 * grow);
      ctx.restore();
    }
  };
};

/** Une lueur diffuse qui s'étend avec les basses et s'embrase à chaque battement. */
const glow = (): Draw => {
  let smooth = 0;
  return ({ ctx, side, unit, amplitude, bass, beat, silent }) => {
    smooth = silent ? 0 : Math.max(Math.sqrt(beat), 0.5 * bass, smooth * 0.88);
    if (silent) return;
    // Couches empilées plutôt qu'un flou, bien plus coûteux à chaque image.
    const layers = 14;
    const reach = unit * (0.12 + 0.7 * smooth) * amplitude;
    ctx.globalAlpha = 0.03 + 0.17 * smooth;
    for (let i = 1; i <= layers; i++) {
      frameAround(ctx, side, reach * (i / layers) ** 1.4);
      ctx.fill();
    }
  };
};

const LIFE_MS = 1200;
/** De petites étincelles quittent le bord ; plus la musique est forte, plus elles sont nombreuses. */
const particles = (): Draw => {
  let sparks: { at: number; t: number; speed: number; size: number }[] = [];
  return ({ ctx, side, unit, amplitude, levels, beat, now, silent }) => {
    sparks = silent ? [] : sparks.filter((s) => now - s.at < LIFE_MS);
    const energy = levels.reduce((a, b) => a + b, 0) / levels.length;
    const count = silent ? 0 : Math.round(energy * 4 + Math.random()) + Math.round(beat * 28);
    for (let i = 0; i < count && sparks.length < 160; i++) {
      sparks.push({ at: now, t: Math.random(), speed: 0.3 + 0.7 * Math.random(), size: 0.4 + Math.random() });
    }
    for (const { at, t, speed, size } of sparks) {
      const age = (now - at) / LIFE_MS;
      const [x, y, nx, ny] = outline(t, side, 0);
      const out = unit * 0.75 * amplitude * speed * (1 - (1 - age) ** 2);
      ctx.globalAlpha = (1 - age) ** 1.2;
      ctx.beginPath();
      ctx.arc(x + nx * out, y + ny * out, unit * 0.075 * size, 0, 2 * Math.PI);
      ctx.fill();
    }
  };
};

/** Chaque appel crée une animation neuve, avec sa propre mémoire. */
export const VISUALIZERS: Record<Exclude<Visualizer, "none">, () => Draw> = { bars, wave, rings, pulse, glow, particles };

const STYLES = ["none", ...Object.keys(VISUALIZERS)] as Visualizer[];
/** Style suivant, pour le bouton qui les passe en revue. */
export const nextVisualizer = (name: Visualizer) => STYLES[(STYLES.indexOf(name) + 1) % STYLES.length];
