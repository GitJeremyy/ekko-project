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

/** Traductions d'un groupe, dans l'ordre ; aucune si le texte est déjà dans la bonne langue. */
export function readAnswer(answer: { responseStatus: number | string; responseData: { translatedText: string } }, count: number) {
  const { translatedText } = answer.responseData;
  if (/DISTINCT LANGUAGES/i.test(translatedText)) return [];
  if (Number(answer.responseStatus) === 429 || /^MYMEMORY WARNING/i.test(translatedText)) throw new QuotaError(translatedText);
  if (Number(answer.responseStatus) !== 200) throw new Error(`traduction : ${translatedText}`);
  const lines = translatedText.replace(/&#39;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, "&").split("\n");
  // Décalées, les traductions seraient sous les mauvaises lignes : mieux vaut s'en passer.
  return lines.length === count ? lines.map((line) => line.trim()) : [];
}

const pending = new Map<string, Promise<string[]>>();

/** Une traduction par ligne, vide si elle manque. Gardée sur le PC : un morceau n'est demandé qu'une fois. */
export function translateLines(lines: string[], to: Language): Promise<string[]> {
  const key = `translation:${to}:${lines.join("\n")}`;
  const saved = localStorage.getItem(key);
  if (saved) return Promise.resolve(JSON.parse(saved));
  const running = pending.get(key) ?? fetchAll(lines, to, key).finally(() => pending.delete(key));
  pending.set(key, running);
  return running;
}

async function fetchAll(lines: string[], to: Language, key: string) {
  const found = new Map<string, string>();
  for (const group of batches(lines)) {
    const query = new URLSearchParams({ q: group.join("\n"), langpair: `autodetect|${to}` });
    const answer = await fetch(`https://api.mymemory.translated.net/get?${query}`);
    if (answer.status === 429) throw new QuotaError("429");
    for (const [i, text] of readAnswer(await answer.json(), group.length).entries()) found.set(group[i], text);
  }
  const texts = lines.map((line) => found.get(line.trim()) ?? "");
  try {
    localStorage.setItem(key, JSON.stringify(texts));
  } catch {
    localStorage.clear(); // plein : il ne contient que des traductions
  }
  return texts;
}
