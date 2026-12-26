import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { changeOffset, type Now } from "../src/api.ts";
import { Clock } from "../src/clock.ts";
import { estimate, lineAt, parseLrc, readLyrics } from "../src/lyrics.ts";
import { stretch } from "../src/resize.ts";
import { rowsOf } from "../src/styles.ts";
import { batches, QuotaError, readAnswer, savedLines, translateLines } from "../src/translate.ts";
import { EN } from "../src/i18n.ts";
import { edgeColor, extractPalette, followCover, veilAmount } from "../src/palette.ts";
import { outline } from "../src/visualizer.ts";

const snap = (positionMs: number, updatedAt: number, playing = true, trackKey = "a") => ({
  trackKey, positionMs, updatedAt, playing,
});

test("l'horloge avance entre deux mesures et tient compte de leur âge", () => {
  const c = new Clock();
  c.onSnapshot(snap(10_000, 1000), 0, 1500);
  assert.equal(c.position(0), 10_500);
  assert.equal(c.position(2000), 12_500);
});

test("petite dérive lissée, saut appliqué d'un coup", () => {
  const c = new Clock();
  c.onSnapshot(snap(0, 0), 0, 0);
  c.onSnapshot(snap(1100, 1000), 1000, 1000);
  assert.equal(c.position(1000), 1020);
  c.onSnapshot(snap(60_000, 2000), 2000, 2000);
  assert.equal(c.position(2000), 60_000);
});

test("pause puis reprise sans nouvelle mesure : aucun saut", () => {
  const c = new Clock();
  c.onSnapshot(snap(0, 0), 0, 0);
  c.onSnapshot(snap(0, 0, false), 3000, 3000);
  assert.equal(c.position(9000), 3000);
  c.onSnapshot(snap(0, 0, true), 9000, 9000);
  assert.equal(c.position(9500), 3500);
});

test("un nouveau titre ignore la position périmée du précédent", () => {
  const c = new Clock();
  c.onSnapshot(snap(200_000, 0), 0, 0);
  c.onSnapshot(snap(200_000, 0, true, "b"), 4000, 4000);
  assert.equal(c.position(4000), 0);
  c.onSnapshot(snap(500, 4500, true, "b"), 4600, 4600);
  assert.equal(c.position(4600), 600);
});

test("LRC : balises multiples, lignes vides, décalage, ordre", () => {
  const lines = parseLrc("[offset:100]\n[ar:X]\n[00:10.00][00:30.00] Refrain ici\n[00:12.5]\n[00:20.00] Couplet\n");
  assert.deepEqual(lines.map((l) => l.start), [9900, 19_900, 29_900]);
  assert.ok(lines[0].end <= 12_400);
});

test("l'estimation suit les syllabes et ne s'étire pas sur un long silence", () => {
  const line = estimate("la banana", 0, 800);
  assert.deepEqual(line.words.map((w) => [w.text, w.start, w.end]), [["la ", 0, 200], ["banana", 200, 800]]);
  assert.ok(estimate("la banana", 0, 60_000).end < 2000);
  assert.ok(estimate("夜に駆ける", 0, 2000).words.length > 1);
});

test("minutage par mot réel, avec repli sur le LRC si le fichier est illisible", () => {
  const lyricsfile = `lines:
- text: I love
  start_ms: 1000
  end_ms: 3000
  words:
  - text: 'I '
    start_ms: 1000
  - text: love
    start_ms: 1500
- text: No words
  start_ms: 5000
`;
  const found = readLyrics({ kind: "synced", lrc: null, lyricsfile })!;
  assert.equal(found.timing, "word");
  assert.deepEqual(found.lines[0].words[0], { text: "I ", start: 1000, end: 1500 });
  assert.equal(found.lines[0].words[1].end, 3000);
  assert.ok(Number.isFinite(found.lines[1].end));
  const fallback = readLyrics({ kind: "synced", lrc: "[00:01.00] Salut", lyricsfile: "lines: [" });
  assert.equal(fallback?.timing, "estimated");
  assert.equal(readLyrics({ kind: "plain", lrc: null, lyricsfile: null }), null);
});

test("la ligne s'efface pendant un long instrumental et la suivante est annoncée", () => {
  const lines = [estimate("Un", 1000, 2000), estimate("Deux", 60_000, 61_000)];
  assert.deepEqual(lineAt(lines, 0), { line: null, next: lines[0] });
  assert.equal(lineAt(lines, 1100).line, lines[0]);
  assert.deepEqual(lineAt(lines, 30_000), { line: null, next: null });
  // Annoncée, mais sans faire réapparaître la ligne déjà finie.
  assert.deepEqual(lineAt(lines, 58_000), { line: null, next: lines[1] });
  assert.equal(lineAt(lines, 60_000).line, lines[1]);
  const close = [estimate("Un", 1000, 2000), estimate("Deux", 5000, 6000)];
  assert.equal(lineAt(close, 4900).line, close[0]);
});

test("palette : teinte dominante, y compris autour du rouge, et rien pour une image grise", () => {
  const image = (...px: number[][]) => px.flatMap((p) => [...p, 255]);
  assert.match(extractPalette(image([20, 40, 230], [20, 40, 230], [128, 128, 128]))!.accent, /^hsl\(234 /);
  assert.match(extractPalette(image([230, 20, 20]))!.accent, /^hsl\(0 /);
  assert.equal(extractPalette(image([90, 90, 90], [0, 0, 0])), null);
});

test("voile : léger sur une pochette sombre, fort sur une claire ou autour d'une zone claire", () => {
  const image = (value: (x: number, y: number) => number) =>
    Array.from({ length: 64 * 64 }, (_, i) => value(i % 64, Math.floor(i / 64))).flatMap((v) => [v, v, v, 255]);
  assert.equal(veilAmount(image(() => 20), 64, 0.05), 0.2);
  const onWhite = veilAmount(image(() => 255), 64, 0.05);
  assert.ok(Math.abs((1 - onWhite) * 0.95 - 0.26) < 0.001);
  assert.equal(veilAmount(image((x, y) => (x < 8 && y < 8 ? 255 : 20)), 64, 0.05), onWhite);
  assert.ok(veilAmount(image(() => 0), 64, 1) > 0.7); // texte sombre sur ombre claire
});

test("couleur du bord : moyenne du pourtour, sans l'intérieur", () => {
  const image = Array.from({ length: 16 }, (_, i) => ([5, 6, 9, 10].includes(i) ? [255, 255, 255, 255] : [i % 2 ? 40 : 20, 60, 10, 255])).flat();
  assert.equal(edgeColor(image, 4), "rgb(30 60 10)");
});

test("d'un titre à l'autre, les couleurs restent jusqu'à la pochette suivante", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const shown: unknown[] = [];
  const follow = followCover((colors) => shown.push(colors));
  follow(null);
  t.mock.timers.tick(3999);
  assert.deepEqual(shown, []);
  t.mock.timers.tick(1);
  assert.deepEqual(shown, [null]); // ce titre n'a pas de pochette
  follow("a"); // illisible ici, faute de navigateur : seul compte l'arrêt de l'attente
  follow(null);
  follow("b");
  t.mock.timers.tick(9000);
  assert.deepEqual(shown, [null]);
});

test("décalage : par titre, à part pour le clip, et rien de gardé à zéro", () => {
  const now = { track: { key: "a" }, clip: false } as Now;
  assert.deepEqual(changeOffset({ b: 5 }, now, (ms) => ms + 100), { b: 5, a: 100 });
  assert.deepEqual(changeOffset({ b: 5, a: 100 }, now, (ms) => ms - 100), { b: 5 });
  assert.deepEqual(changeOffset({ a: 100 }, { ...now, clip: true }, (ms) => ms - 100), { a: 100, "a|clip": -100 });
  assert.equal(changeOffset({}, { ...now, track: null }, () => 100), null);
});

test("chaque texte français de l'interface a sa traduction", () => {
  const read = (file: string) => readFileSync(new URL(`../${file}`, import.meta.url), "utf8");
  const html = read("index.html").replace(/<title>.*<\/title>/, "");
  const texts = [
    ...[...html.matchAll(/>([^<>]+)</g)].map((m) => m[1].trim()),
    ...[...html.matchAll(/aria-label="([^"]+)"/g)].map((m) => m[1]),
    ...[...(read("src/settings.ts") + read("src/api.ts") + read("src/live.ts") + read("src/full.ts") + read("src/stage.ts")).matchAll(/\bt\("([^"]+)"\)/g)].map((m) => m[1]),
    ...[...read("src/stage.ts").matchAll(/^  \["\w+", "([^"]+)"/gm)].map((m) => m[1]),
  ].filter((s) => /\p{L}/u.test(s) && !["FR", "EN", "Français", "English", "0,0 s"].includes(s));
  assert.ok(texts.length > 50);
  assert.deepEqual(texts.filter((s) => !EN[s]), []);
});

test("bord tiré : le côté opposé ne bouge pas et la taille reste bornée", () => {
  const box = { x: 500, y: 400, w: 200, h: 100 };
  const right = stretch(box, 40, [1, 0], { x: 100, y: 30 }, 160);
  assert.deepEqual(right, { size: 60, x: 550, y: 400 }); // bord gauche : 550 - 300 / 2 = 400, comme avant
  const corner = stretch(box, 40, [-1, -1], { x: -200, y: -100 }, 160);
  assert.deepEqual(corner, { size: 80, x: 400, y: 350 });
  assert.equal(stretch(box, 40, [0, 1], { x: 0, y: 9000 }, 160).size, 160);
  assert.equal(stretch(box, 40, [0, 1], { x: 0, y: -9000 }, 160).size, 20);
});

test("rangées courtes et équilibrées, sans perdre de mot", () => {
  const rows = (text: string) => rowsOf(estimate(text, 0, 4000).words).map((row) => row.map((w) => w.text).join("").trim());
  assert.deepEqual(rows("Oh my"), ["Oh my"]);
  assert.deepEqual(rows("The city learns your song tonight"), ["The city learns", "your song tonight"]);
  assert.deepEqual(rowsOf([]), []);
});

test("traduction : refrains envoyés une fois, groupes assez courts, jamais de décalage", () => {
  const long = "é".repeat(200);
  assert.deepEqual(batches(["Oh my ", "", "Oh my", "♪", "Home", long, `${long}a`]), [["Oh my", "Home", long], [`${long}a`]]);
  const answer = (translatedText: string, responseStatus: number | string = 200) => ({ responseStatus, responseData: { translatedText } });
  assert.deepEqual(readAnswer(answer("J&#39;arrive\nMaison"), ["I'm coming", "Home"]), ["J'arrive", "Maison"]);
  assert.equal(readAnswer(answer("Une seule"), ["One", "Two"]), null);
  assert.deepEqual(readAnswer(answer("Une\nseule"), ["One"]), ["Une seule"]);
  assert.deepEqual(readAnswer(answer("PLEASE SELECT TWO DISTINCT LANGUAGES", "403"), ["Un", "Deux"]), ["Un", "Deux"]);
  assert.throws(() => readAnswer(answer("MYMEMORY WARNING: YOU USED ALL AVAILABLE FREE TRANSLATIONS FOR TODAY"), ["One"]), QuotaError);
  assert.throws(() => readAnswer(answer("INVALID", 500), ["One"]));
});

test("traduction : gardée malgré un échec, jamais redemandée, même par deux fenêtres à la fois", async (t) => {
  const store = new Map<string, string>();
  const storage = { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v) };
  Object.defineProperty(globalThis, "localStorage", { value: storage, configurable: true });
  t.after(() => Reflect.deleteProperty(globalThis, "localStorage"));
  const asked: string[][] = [];
  let left = 1;
  t.mock.method(globalThis, "fetch", async (url: string) => {
    const lines = new URL(url).searchParams.get("q")!.split("\n");
    if (!left--) return { status: 429 };
    asked.push(lines);
    const translatedText = lines.length === 2 && lines[1] === "fused" ? "tout" : lines.map((l) => l.toUpperCase()).join("\n");
    return { status: 200, json: async () => ({ responseStatus: 200, responseData: { translatedText } }) };
  });
  const [a, b] = ["a".repeat(300), "b".repeat(300)];
  const song = [a, "", b, a];
  await assert.rejects(translateLines(song, "fr"), QuotaError);
  assert.deepEqual(savedLines(song, "fr"), [a.toUpperCase(), "", "", a.toUpperCase()]);
  left = 99;
  const done = [a.toUpperCase(), "", b.toUpperCase(), a.toUpperCase()];
  assert.deepEqual(await Promise.all([translateLines(song, "fr"), translateLines(song, "fr")]), [done, done]);
  assert.deepEqual(asked, [[a], [b]]);
  // Deux lignes rendues en une seule : redemandées une à une.
  assert.deepEqual(await translateLines(["one", "fused"], "fr"), ["ONE", "FUSED"]);
});

test("contour du visualiseur : fermé, continu, dirigé vers l'extérieur", () => {
  const points = Array.from({ length: 400 }, (_, i) => outline(i / 400, 100, 10));
  assert.deepEqual(outline(0.125, 100, 10).map(Math.round).slice(2), [0, -1]); // milieu du haut
  for (const [i, [x, y, nx, ny]] of points.entries()) {
    const [px, py] = points.at(i - 1)!;
    assert.ok(Math.hypot(x - px, y - py) < 1.3, `saut au point ${i}`);
    assert.ok(Math.max(Math.abs(x), Math.abs(y)) <= 60.001 && x * nx + y * ny > 0);
    assert.ok(Math.abs(Math.hypot(nx, ny) - 1) < 1e-9);
  }
});
