# Ekko

Affiche à l'écran les paroles du morceau en cours dans l'application Spotify pour Windows, et allume chaque mot quand il est chanté. Projet personnel, non prévu pour être diffusé.

## Utiliser

Installe `src-tauri/target/release/bundle/nsis/Ekko_0.11.0_x64-setup.exe`, puis lance un morceau dans Spotify. L'icône près de l'horloge permet d'afficher ou masquer les paroles, de verrouiller l'affichage, de changer de style ou d'animation, d'ouvrir les réglages et de quitter.

- **Karaoké** : la ligne chantée, dont chaque mot bondit, et la suivante en petit.
- **Dérive 3D** : deux rangées courtes sur un plan qui se balance. Les mots se matérialisent doucement ; la rangée finie glisse vers le haut, se floute puis s'évapore. La rotation se règle, de 0 à 45°.
- **Grand mur** : des capitales qui s'écrasent lettre par lettre et font trembler un mur qui monte.
- **Mise au point** : les mots, flous, deviennent nets quand ils sont chantés.
- **Messages** : les lignes se répondent dans des bulles, comme une conversation, d'un côté ou de l'autre au hasard. Texte en San Francisco si elle est installée, sinon en Inter.

Le style **Pochette** montre l'album et une barre d'action : titre, artiste, reculer de 10 s, précédent, lecture ou pause, suivant, avancer de 10 s, et une barre de lecture à faire glisser. Un visualiseur audio peut l'entourer (barres, onde, anneaux, pulsation, halo ou particules). Le bouton haut-parleur ouvre une barre de volume. Les boutons en haut à droite changent le visualiseur, décalent les paroles du titre, choisissent l'animation (ou aucune parole), ouvrent un volet avec toutes les paroles, et le plein écran. Dans ce volet, la molette fait défiler, un clic sur une ligne y emmène la musique, et un bouton montre ou cache la traduction sous chaque ligne. Les paroles peuvent s'afficher dessous (ou au-dessus s'il manque de place) ou sur l'image, alors assombrie juste assez pour rester lisibles. Entre deux passages chantés, de petites notes les remplacent.

En **plein écran**, l'heure, la date et la ligne chantée s'affichent seules sur fond noir, comme un écran de veille. Un clic sur la pochette, en bas à gauche, la montre en grand, avec la ligne chantée dessous et le visualiseur autour ; les boutons du coin changent le visualiseur, ramènent à l'heure ou montrent toutes les paroles, à faire défiler ou cliquer comme dans le volet. Devant l'heure, un bouton met la pochette en fond, et un autre choisit la couleur derrière : celle du bord de la pochette, sa couleur vive ou le noir. Un dernier règle la taille des paroles, de 60 à 160 %. Les commandes s'effacent quand la souris ne bouge plus. Clavier : Échap pour sortir, Espace pour lecture ou pause, gauche et droite pour 10 s, haut et bas pour le volume, + et − pour avancer ou retarder les paroles de 0,1 s.

Pour déplacer l'affichage, fais-le glisser à la souris ; pour l'agrandir ou le réduire, tire sur un bord ou un coin. Un simple clic passe à la fenêtre du dessous, sauf sur la barre d'action. Verrouillé, depuis les réglages ou l'icône près de l'horloge, l'affichage laisse passer tous les clics, boutons compris. Le bouton FR / EN des réglages change la langue.

## Développer

Il faut Node 24, Rust stable et les Build Tools C++ de Visual Studio.

```
npm install
npm run tauri dev      # lancer
npm test               # horloge, paroles, palette
cargo test --manifest-path src-tauri/Cargo.toml
cargo test --manifest-path src-tauri/Cargo.toml -- --ignored   # services en ligne
npm run tauri build    # exécutable et installateur
```

| Fichier | Rôle |
|---|---|
| `src-tauri/src/media.rs` | Lecture et commande de Spotify via les contrôles multimédias de Windows |
| `src-tauri/src/lookup.rs` | Paroles, pochette et cache |
| `src-tauri/src/audio.rs` | Son de Spotify, bandes et battements pour le visualiseur |
| `src-tauri/src/volume.rs` | Volume de Spotify dans le mélangeur de Windows |
| `src-tauri/src/drag.rs` | Déplacement et boutons, à la souris |
| `src-tauri/src/windows_ui.rs` | Fenêtres par écran, plein écran et zone de notification |
| `src/live.ts` | Suivi du morceau, commun à `overlay.ts` et `full.ts` (plein écran) |
| `src/translate.ts` | Traduction des paroles |
| `src/clock.ts` | Position continue entre deux mesures |
| `src/lyrics.ts` | Formats de paroles et minutage estimé |
| `src/visualizer.ts` | Dessins du visualiseur |
| `src/i18n.ts` | Textes anglais ; le menu a les siens dans `windows_ui.rs` |
| `src/styles.ts` | Animations ; en ajouter une = étendre `Words` et l'inscrire dans `EFFECTS`, `Effect` (`api.ts`, `settings.rs`), `index.html` et le menu (`windows_ui.rs`) |

## Mettre à jour et partager

1. Augmente `version` dans `src-tauri/tauri.conf.json`.
2. Lance `npm run tauri build`.
3. Lance le nouvel installateur : il remplace la version en place et garde les réglages.

Le même fichier suffit pour une autre personne (Windows 10 ou 11, application Spotify). L'exécutable n'est pas signé : Windows affiche un avertissement, à passer par « Informations complémentaires » puis « Exécuter quand même ».

## Données

- Titre, artiste et position viennent de Spotify, par les contrôles multimédias de Windows.
- Titre, artiste, album et durée sont envoyés à [LRCLIB](https://lrclib.net). Aucun compte, aucune clé.
- Quand toutes les paroles sont affichées avec leur traduction, leur texte est envoyé à [MyMemory](https://mymemory.translated.net), sans compte ni clé. Le service offre environ 5000 caractères par jour, soit 3 à 5 morceaux ; chaque traduction est gardée sur le PC.
- La pochette est celle de Spotify, prise en plus grand chez [Deezer](https://developers.deezer.com), qui reçoit le titre et le premier artiste. Quand Spotify joue un clip, il ne fournit qu'une vue de la vidéo : la pochette vient alors de Deezer, et les paroles d'une fiche calée sur le clip s'il en existe une.
- Le visualiseur écoute le son de Spotify seul, sans rien enregistrer ni envoyer. Sur un Windows 10 trop ancien pour isoler un programme, il écoute tout le son du PC.
- Réglages : `%APPDATA%\dev.myverse.desktop\settings.json`. Cache : `%LOCALAPPDATA%\dev.myverse.desktop`. Ce dossier garde l'ancien nom de l'application (MyVerse) : le changer ferait perdre les réglages.

## Limites

- Un jeu en plein écran exclusif peut masquer les paroles.
- Sans minutage par mot chez LRCLIB, celui-ci est estimé selon les syllabes ; les réglages l'indiquent.
- Le volume est celui de Spotify dans le mélangeur de Windows : il s'ajoute au curseur de Spotify, sans le déplacer.
- Un glisser commencé sur les paroles les déplace : il n'atteint pas la fenêtre du dessous.
- Les paroles restent soumises au droit d'auteur : une diffusion publique demanderait des licences.
