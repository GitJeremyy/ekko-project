import { parse } from "yaml";

export interface Word {
  /** Espace final compris. */
  text: string;
  start: number;
  end: number;
}
export interface Line {
  start: number;
  end: number;
  words: Word[];
}
export interface Lyrics {
  lines: Line[];
  timing: "word" | "estimated";
}
export interface LyricsSource {
  kind: "synced" | "plain" | "instrumental";
  lrc: string | null;
  lyricsfile: string | null;
}

const MS_PER_SYLLABLE = 380;
const CJK = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u;

function syllables(word: string) {
  const plain = word.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();
  if (CJK.test(plain)) return [...plain].filter((c) => /\p{L}/u.test(c)).length || 1;
  return plain.match(/[aeiouyœæ]+/g)?.length ?? 1;
}

function split(text: string): string[] {
  if (!CJK.test(text)) return text.match(/\S+\s*/g) ?? [];
  return [...new Intl.Segmenter("ja", { granularity: "word" }).segment(text)].map((s) => s.segment);
}

/** Répartit la ligne selon les syllabes, sans étirer les mots sur un passage instrumental. */
export function estimate(text: string, start: number, limit: number): Line {
  const words = split(text.trim());
  const weights = words.map(syllables);
  const total = weights.reduce((a, b) => a + b, 0);
  const unit = Math.min(MS_PER_SYLLABLE, Math.max(0, limit - start) / (total || 1));
  let at = start;
  const timed = words.map((text, i) => ({ text, start: at, end: (at += weights[i] * unit) }));
  return { start, end: at, words: timed };
}

export function parseLrc(lrc: string): Line[] {
  const raw: { start: number; text: string }[] = [];
  const offset = Number(lrc.match(/^\[offset:\s*([+-]?\d+)\s*\]/im)?.[1] ?? 0);
  for (const row of lrc.split(/\r?\n/)) {
    const [, tags, text] = row.match(/^\s*((?:\[\d+:\d+(?:[.:]\d+)?\]\s*)+)(.*)$/) ?? [];
    if (tags === undefined) continue;
    for (const [, min, sec] of tags.matchAll(/\[(\d+):(\d+(?:[.:]\d+)?)\]/g)) {
      raw.push({ start: Number(min) * 60_000 + Number(sec.replace(":", ".")) * 1000 - offset, text });
    }
  }
  raw.sort((a, b) => a.start - b.start);
  // Une ligne vide marque la fin de la précédente : elle sert de limite mais ne s'affiche pas.
  return raw
    .map(({ start, text }, i) => estimate(text, start, raw[i + 1]?.start ?? Infinity))
    .filter((line) => line.words.some((w) => /[\p{L}\p{N}]/u.test(w.text)));
}

interface RawLine {
  text?: string;
  start_ms?: number;
  end_ms?: number;
  words?: { text: string; start_ms: number; end_ms?: number }[];
}

export function parseLyricsfile(yaml: string): Lyrics | null {
  const doc = parse(yaml) as { lines?: RawLine[] } | null;
  const raw = (doc?.lines ?? [])
    .filter((l): l is RawLine & { start_ms: number } => typeof l.start_ms === "number")
    .sort((a, b) => a.start_ms - b.start_ms);
  let timing: Lyrics["timing"] = "estimated";
  const lines = raw.flatMap((l, i) => {
    const limit = Math.max(l.end_ms ?? raw[i + 1]?.start_ms ?? Infinity, l.start_ms);
    if (!l.words?.length) return l.text?.trim() ? [estimate(String(l.text), l.start_ms, limit)] : [];
    timing = "word";
    const words = l.words.map((w, j, all) => {
      const text = String(w.text);
      const natural = w.start_ms + syllables(text) * MS_PER_SYLLABLE;
      const end = w.end_ms ?? all[j + 1]?.start_ms ?? (l.end_ms || Math.min(limit, natural));
      return { text, start: w.start_ms, end: Math.max(end, w.start_ms + 80) };
    });
    return [{ start: l.start_ms, end: Math.max(limit === Infinity ? 0 : limit, words.at(-1)!.end), words }];
  });
  return lines.length ? { lines, timing } : null;
}

export function readLyrics(source: LyricsSource | null): Lyrics | null {
  if (source?.lyricsfile) {
    try {
      const found = parseLyricsfile(source.lyricsfile);
      if (found) return found;
    } catch (e) {
      console.warn("Fichier mot par mot illisible, repli sur le LRC", e);
    }
  }
  const lines = source?.lrc ? parseLrc(source.lrc) : [];
  return lines.length ? { lines, timing: "estimated" } : null;
}

const LINGER_MS = 1200;
const ANNOUNCE_MS = 4000;
/** Silence à partir duquel les notes de musique remplacent la ligne. */
const GAP_MS = 4500;

/** Deux lignes sans long silence entre elles. */
export const follows = (line: Line, next: Line) => next.start - line.end < GAP_MS;

/** Ligne chantée, ou `null` pendant un passage sans paroles, et ligne suivante si elle est proche. */
export function lineAt(lines: Line[], pos: number): { line: Line | null; next: Line | null } {
  const i = lines.findLastIndex((l) => l.start <= pos);
  const next = lines[i + 1] ?? null;
  const soon = next && next.start - pos < ANNOUNCE_MS ? next : null;
  const current = lines[i];
  // Entre deux lignes proches, on garde la première plutôt que de laisser un trou.
  const bridged = current && next && follows(current, next);
  if (current && (bridged || pos < current.end + LINGER_MS)) return { line: current, next };
  return { line: null, next: soon };
}
