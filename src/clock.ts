export interface Snapshot {
  trackKey: string;
  positionMs: number;
  /** Heure Unix (ms) de la mesure. */
  updatedAt: number;
  playing: boolean;
}

const JUMP_MS = 300;

/** Position de lecture continue, interpolée entre les mesures ponctuelles de Windows. */
export class Clock {
  playing = false;
  #last: Snapshot | null = null;
  #base = 0;
  #anchor = 0;

  position(now = performance.now()) {
    return this.#base + (this.playing ? now - this.#anchor : 0);
  }

  onSnapshot(s: Snapshot | null, now = performance.now(), wall = Date.now()) {
    const last = this.#last;
    const current = this.position(now);
    this.#last = s;
    this.#anchor = now;
    this.playing = s?.playing ?? false;
    if (!s) {
      this.#base = 0;
      return;
    }
    const sameTrack = last?.trackKey === s.trackKey;
    if (last && s.updatedAt === last.updatedAt) {
      // Mesure déjà vue : seule la lecture a changé, ou c'est encore la position du titre précédent.
      this.#base = sameTrack ? current : 0;
      return;
    }
    const measured = s.positionMs + (s.playing ? wall - s.updatedAt : 0);
    const drift = measured - current;
    const smooth = sameTrack && last.playing && s.playing && Math.abs(drift) <= JUMP_MS;
    this.#base = smooth ? current + drift * 0.2 : measured;
  }
}
