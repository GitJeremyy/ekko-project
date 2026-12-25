export interface Palette {
  text: string;
  accent: string;
  shadow: string;
}

const BUCKETS = 12;

function hsl(r: number, g: number, b: number) {
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const d = max - min;
  const l = (max + min) / 2;
  if (!d) return { h: 0, s: 0, l };
  const h = max === r ? ((g - b) / d + 6) % 6 : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
  return { h: h * 60, s: d / (1 - Math.abs(2 * l - 1)), l };
}

/** Teinte vive dominante de la pochette, éclaircie pour rester lisible. `null` si elle est grise. */
export function extractPalette(rgba: ArrayLike<number>): Palette | null {
  const buckets = Array.from({ length: BUCKETS }, () => ({ weight: 0, x: 0, y: 0, s: 0 }));
  let total = 0;
  for (let i = 0; i < rgba.length; i += 4) {
    const { h, s, l } = hsl(rgba[i] / 255, rgba[i + 1] / 255, rgba[i + 2] / 255);
    const weight = s * (1 - Math.abs(2 * l - 1)) * (rgba[i + 3] / 255); // pénalise gris, noir et blanc
    const b = buckets[Math.floor(h / (360 / BUCKETS)) % BUCKETS];
    b.weight += weight;
    b.x += Math.cos((h * Math.PI) / 180) * weight;
    b.y += Math.sin((h * Math.PI) / 180) * weight;
    b.s += s * weight;
    total++;
  }
  const best = buckets.reduce((a, b) => (b.weight > a.weight ? b : a));
  if (best.weight < total * 0.01) return null;
  const h = Math.round((Math.atan2(best.y, best.x) * 180) / Math.PI + 360) % 360;
  const s = Math.round(Math.min(95, Math.max(55, (best.s / best.weight) * 100)));
  return { text: `hsl(${h} 30% 96%)`, accent: `hsl(${h} ${s}% 72%)`, shadow: `hsl(${h} 45% 8%)` };
}

const SIDE = 64;

async function draw(url: string) {
  const img = new Image();
  img.src = url;
  await img.decode();
  const ctx = new OffscreenCanvas(SIDE, SIDE).getContext("2d", { willReadFrequently: true })!;
  ctx.drawImage(img, 0, 0, SIDE, SIDE);
  return ctx;
}

export const coverPalette = async (url: string) =>
  extractPalette((await draw(url)).getImageData(0, 0, SIDE, SIDE).data);

/** Attente d'une pochette avant de conclure que le titre n'en a pas : celle de Spotify arrive en 2,5 s au plus. */
const COVER_WAIT_MS = 4000;
/**
 * Donne à `show` les couleurs de chaque pochette, ou `null` sans elle.
 * D'un titre à l'autre, la pochette manque un instant : les couleurs d'avant restent.
 */
export function followCover(show: (colors: Palette | null) => void) {
  let current: string | null | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  return (cover: string | null) => {
    if (cover === current) return;
    current = cover;
    clearTimeout(timer);
    const apply = (found: Palette | null) => {
      if (current === cover) show(found); // sinon, pochette remplacée pendant le calcul
    };
    if (cover) coverPalette(cover).then(apply, () => apply(null));
    else timer = setTimeout(apply, COVER_WAIT_MS, null);
  };
}

const BLOCK = 8;
/** Écart de luminosité encore permis entre le fond des paroles et la couleur d'ombre. */
const MAX_GAP = 0.26;
const light = (rgba: ArrayLike<number>, i: number) => (0.2126 * rgba[i] + 0.7152 * rgba[i + 1] + 0.0722 * rgba[i + 2]) / 255;

/** Opacité du voile couleur d'ombre à poser sur l'image, d'après sa zone la plus gênante. */
export function veilAmount(rgba: ArrayLike<number>, side: number, shadow: number) {
  let worst = 0;
  // Par blocs : un reflet isolé ne gêne pas la lecture, une zone claire si.
  for (let y = 0; y < side; y += BLOCK) {
    for (let x = 0; x < side; x += BLOCK) {
      let sum = 0;
      for (let i = 0; i < BLOCK * BLOCK; i++) sum += light(rgba, ((y + Math.floor(i / BLOCK)) * side + x + (i % BLOCK)) * 4);
      worst = Math.max(worst, Math.abs(sum / (BLOCK * BLOCK) - shadow));
    }
  }
  return Math.max(0.2, 1 - MAX_GAP / worst);
}

/** Couleur moyenne du bord de l'image, qui la prolonge sans démarcation. */
export function edgeColor(rgba: ArrayLike<number>, side: number) {
  const sum = [0, 0, 0];
  let count = 0;
  for (let y = 0; y < side; y++) {
    for (let x = 0; x < side; x++) {
      if (x && y && x < side - 1 && y < side - 1) continue;
      for (const c of [0, 1, 2]) sum[c] += rgba[(y * side + x) * 4 + c];
      count++;
    }
  }
  return `rgb(${sum.map((n) => Math.round(n / count)).join(" ")})`;
}

export async function veilFor(url: string, shadow: string) {
  const ctx = await draw(url);
  const { data } = ctx.getImageData(0, 0, SIDE, SIDE);
  ctx.fillStyle = shadow;
  ctx.fillRect(0, 0, 1, 1);
  return { amount: veilAmount(data, SIDE, light(ctx.getImageData(0, 0, 1, 1).data, 0)), edge: edgeColor(data, SIDE) };
}
