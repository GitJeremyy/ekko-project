import type { Language } from "./i18n.ts";

/** Le service refuse plus de 500 octets à la fois. */
const MAX_BYTES = 480;
const bytes = (text: string) => new TextEncoder().encode(text).length;

/** Regroupe les lignes à traduire, sans les vides ni les répétitions : le nombre de caractères par jour est compté. */
export function batches(lines: string[]) {
  const groups: string[][] = [];
  for (const line of new Set(lines.map((l) => l.trim()).filter((l) => /\p{L}/u.test(l) && bytes(l) <= MAX_BYTES))) {
    const group = groups.at(-1);
    if (group && bytes([...group, line].join("\n")) <= MAX_BYTES) group.push(line);
    else groups.push([line]);
  }
  return groups;
}

export class QuotaError extends Error {}

/** Traductions d'un groupe, une par ligne et jamais vides, ou `null` si le service a fusionné des lignes. */
export function readAnswer(answer: { responseStatus: number | string; responseData: { translatedText: string } }, group: string[]) {
  const { translatedText } = answer.responseData;
  if (/DISTINCT LANGUAGES/i.test(translatedText)) return group; // déjà dans la bonne langue
  if (Number(answer.responseStatus) === 429 || /^MYMEMORY WARNING/i.test(translatedText)) throw new QuotaError(translatedText);
  if (Number(answer.responseStatus) !== 200) throw new Error(`traduction : ${translatedText}`);
  const text = translatedText.replace(/&#39;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, "&");
  const lines = group.length === 1 ? [text.replace(/\n/g, " ")] : text.split("\n");
  // Décalées, les traductions seraient sous les mauvaises lignes.
  return lines.length === group.length ? lines.map((line, i) => line.trim() || group[i]) : null;
}

const keyOf = (lines: string[], to: Language) => `translation:${to}:${lines.join("\n")}`;

/** Traductions gardées sur le PC, une par ligne, vide si elle manque encore. */
export function savedLines(lines: string[], to: Language): string[] {
  return JSON.parse(localStorage.getItem(keyOf(lines, to)) ?? "null") ?? lines.map(() => "");
}

/** Une traduction par ligne. Chaque groupe reçu est gardé aussitôt : après un échec, seule la suite est redemandée. */
export function translateLines(lines: string[], to: Language): Promise<string[]> {
  const key = keyOf(lines, to);
  // Verrou commun à toutes les fenêtres : la deuxième trouve le travail de la première déjà fait.
  return navigator.locks.request(key, async () => {
    const texts = savedLines(lines, to);
    const queue = batches(lines.filter((_, i) => !texts[i]));
    for (let group = queue.shift(); group; group = queue.shift()) {
      const query = new URLSearchParams({ q: group.join("\n"), langpair: `autodetect|${to}` });
      const answer = await fetch(`https://api.mymemory.translated.net/get?${query}`);
      if (answer.status === 429) throw new QuotaError("429");
      const found = readAnswer(await answer.json(), group);
      if (!found) {
        queue.unshift(...group.map((line) => [line])); // redemandées une à une
        continue;
      }
      for (const [i, line] of lines.entries()) texts[i] ||= found[group.indexOf(line.trim())] ?? "";
      save(key, JSON.stringify(texts));
    }
    return texts;
  });
}

function save(key: string, value: string) {
  try {
    localStorage.setItem(key, value);
  } catch {
    localStorage.clear(); // plein : il ne contient que des traductions
    localStorage.setItem(key, value);
  }
}
