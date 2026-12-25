export interface Box {
  /** Centre, largeur et hauteur en pixels. */
  x: number;
  y: number;
  w: number;
  h: number;
}

/**
 * Affichage tiré par un bord ou un coin, comme une fenêtre : le côté opposé reste en place.
 * `edge` donne le côté tenu (-1, 0 ou 1 sur chaque axe) et `moved` le chemin de la souris.
 */
export function stretch(from: Box, size: number, [ex, ey]: number[], moved: { x: number; y: number }, max: number) {
  const [w, h] = [ex * from.w, ey * from.h];
  const wanted = size * (1 + (moved.x * w + moved.y * h) / (w * w + h * h));
  const next = Math.min(max, Math.max(20, wanted));
  const grown = next / size - 1;
  return { size: next, x: from.x + (w * grown) / 2, y: from.y + (h * grown) / 2 };
}
