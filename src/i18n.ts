export type Language = "fr" | "en";

/** Le texte français sert de clé : une traduction oubliée s'affiche donc en français. */
export const EN: Record<string, string> = {
  "Aperçu": "Preview",
  "Langue": "Language",
  "Lecture en cours": "Now playing",
  "Aucun morceau en cours": "Nothing playing",
  "Décalage du titre": "Timing for this song",
  "Retarder les paroles de 0,1 seconde": "Delay the lyrics by 0.1 second",
  "Avancer les paroles de 0,1 seconde": "Advance the lyrics by 0.1 second",
  "Remettre à zéro": "Reset",
  "Appuie sur + si les paroles arrivent en retard.": "Press + if the lyrics come late.",
  "Affichage": "Display",
  "Afficher à l'écran": "Show on screen",
  "Verrouiller l'affichage": "Lock the display",
  "Verrouillé, il laisse passer tous les clics, même sur ses boutons.": "When locked, it lets every click through, even on its buttons.",
  "Style": "Style",
  "Paroles": "Lyrics",
  "Pochette": "Album cover",
  "Paroles avec la pochette": "Lyrics with the cover",
  "Aucune": "None",
  "Dessous": "Below",
  "Dessus": "On top",
  "Visualiseur audio autour de la pochette": "Audio visualizer around the cover",
  "Aucun": "None",
  "Barres": "Bars",
  "Onde": "Waveform",
  "Anneaux": "Rings",
  "Pulsation": "Cover pulse",
  "Halo": "Glow",
  "Particules": "Particles",
  "Amplitude": "Amplitude",
  "Afficher ou cacher le volet de paroles": "Show or hide the lyrics panel",
  "Plein écran": "Full screen",
  "Quitter le plein écran": "Exit full screen",
  "Volume": "Volume",
  "Voir la pochette en grand": "Show the large cover",
  "Revenir à l'heure et aux paroles": "Back to the clock and lyrics",
  "Animation des paroles": "Lyrics animation",
  "Karaoké": "Karaoke",
  "Dérive 3D": "3D drift",
  "Grand mur": "Big wall",
  "Messages": "Messages",
  "Rotation": "Rotation",
  "Langue de la traduction": "Translation language",
  "Afficher ou cacher la traduction des paroles": "Show or hide the lyrics translation",
  "Traductions gratuites épuisées pour aujourd'hui": "No free translations left for today",
  "Traduction indisponible": "Translation unavailable",
  "Taille des paroles": "Lyrics size",
  "Réduire les paroles": "Smaller lyrics",
  "Agrandir les paroles": "Larger lyrics",
  "Afficher la pochette en fond": "Show the cover as background",
  "Mise au point": "Focus",
  "Position": "Position",
  "Haut": "Top",
  "Centre": "Center",
  "Bas": "Bottom",
  "Pour placer l'affichage où tu veux, fais-le glisser à la souris. Pour l'agrandir ou le réduire, tire sur un bord ou un coin. Un simple clic passe au travers.":
    "Drag the display with the mouse to put it anywhere. Pull an edge or a corner to resize it. A simple click goes through it.",
  "Écrans": "Screens",
  "Écran": "Screen",
  "Texte et couleurs": "Text and colors",
  "Taille": "Size",
  "Police": "Font",
  "Couleurs de la pochette": "Colors from the cover",
  "Texte": "Text",
  "Mot chanté": "Sung word",
  "Ombre": "Shadow",
  "Démarrage": "Startup",
  "Lancer MyVerse avec Windows": "Start MyVerse with Windows",
  "Fermer cette fenêtre laisse MyVerse actif près de l'horloge. Pour l'arrêter : clic droit sur son icône, puis Quitter.":
    "Closing this window leaves MyVerse running next to the clock. To stop it, right-click its icon, then choose Quit.",
  "Morceau instrumental, sans paroles": "Instrumental, no lyrics",
  "Paroles trouvées, mais sans minutage": "Lyrics found, but without timing",
  "Paroles minutées mot par mot": "Lyrics timed word by word",
  "Paroles trouvées, minutage des mots estimé": "Lyrics found, word timing estimated",
  "Aucune parole trouvée pour ce titre": "No lyrics found for this song",
  "Service de paroles injoignable, nouvel essai dans 30 s": "Lyrics service unreachable, trying again in 30 s",
  "Recherche des paroles…": "Looking for lyrics…",
  "Spotify est ouvert": "Spotify is open",
  "Spotify n'est pas ouvert sur ce PC": "Spotify is not open on this PC",
  "Lecture accessible": "Playback is readable",
  "Lance un morceau dans Spotify pour rendre la lecture accessible": "Play a song in Spotify to make playback readable",
  "Titre reconnu": "Song recognized",
  "Titre": "Song",
  "Réglages non enregistrés": "Settings not saved",
  "Reculer de 10 secondes": "Back 10 seconds",
  "Titre précédent": "Previous song",
  "Lecture ou pause": "Play or pause",
  "Titre suivant": "Next song",
  "Avancer de 10 secondes": "Forward 10 seconds",
};

let language: Language = "fr";
export const setLanguage = (value: Language) => (language = value);
export const t = (french: string) => (language === "en" && EN[french]) || french;
/** Décalage des paroles : « +0,1 s ». */
export const offsetText = (ms: number) => `${ms > 0 ? "+" : ""}${(ms / 1000).toLocaleString(language, { minimumFractionDigits: 1 })} s`;

/** Relève les textes français d'une page et renvoie la fonction qui les affiche dans la langue choisie. */
export function translatable(root: HTMLElement) {
  const updates: (() => void)[] = [];
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  while (walker.nextNode()) {
    const node = walker.currentNode as Text;
    const french = node.data.trim();
    if (EN[french]) updates.push(() => (node.data = node.data.replace(node.data.trim(), t(french))));
  }
  for (const node of root.querySelectorAll("[aria-label]")) {
    const french = node.getAttribute("aria-label")!;
    updates.push(() => node.setAttribute("aria-label", t(french)));
  }
  return () => {
    for (const update of updates) update();
  };
}
