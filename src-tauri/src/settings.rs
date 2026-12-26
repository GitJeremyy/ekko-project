use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{collections::BTreeMap, fs, path::Path};

#[derive(Clone, Serialize, Deserialize, PartialEq, Debug)]
#[serde(rename_all = "camelCase", default)]
pub struct Settings {
    pub language: Language,
    pub visible: bool,
    /// Tous les clics passent au travers de l'affichage, boutons compris.
    pub locked: bool,
    pub display: Display,
    pub effect: Effect,
    /// Rotation de la dérive 3D, en degrés.
    pub tilt: u32,
    pub cover_lyrics: CoverLyrics,
    /// Volet de paroles à côté de la pochette.
    pub panel: bool,
    /// À côté de la grande pochette du plein écran, toutes les paroles au lieu de la seule ligne chantée.
    pub long_lyrics: bool,
    pub full_view: FullView,
    /// La pochette derrière l'heure, au lieu d'un fond noir.
    pub full_backdrop: bool,
    pub full_tint: FullTint,
    /// Taille des paroles en plein écran, en pourcentage.
    pub full_size: u32,
    /// Traduction sous chaque ligne, quand toutes les paroles sont affichées.
    pub translate: bool,
    pub translate_to: Language,
    /// Animation du son autour de la pochette.
    pub visualizer: Visualizer,
    /// Ampleur du visualiseur, en pourcentage.
    pub amplitude: u32,
    pub place: Place,
    pub size: u32,
    pub font: String,
    pub cover_colors: bool,
    pub text_color: String,
    pub accent_color: String,
    pub shadow_color: String,
    /// Identifiants donnés par `windows_ui::screen_id`.
    pub disabled_screens: Vec<String>,
    /// Décalage en millisecondes, par titre.
    pub offsets: BTreeMap<String, i32>,
}

#[derive(Clone, Copy, Serialize, Deserialize, PartialEq, Debug)]
#[serde(rename_all = "camelCase")]
pub enum Display {
    Lyrics,
    Cover,
}

#[derive(Clone, Copy, Serialize, Deserialize, PartialEq, Debug)]
#[serde(rename_all = "camelCase")]
pub enum Effect {
    Karaoke,
    Drift,
    Wall,
    Focus,
    Messages,
}

/// Place des paroles quand la pochette est affichée.
#[derive(Clone, Copy, Serialize, Deserialize, PartialEq, Debug)]
#[serde(rename_all = "camelCase")]
pub enum CoverLyrics {
    None,
    Below,
    Over,
}

/// Fond derrière l'heure.
#[derive(Clone, Copy, Serialize, Deserialize, PartialEq, Debug)]
#[serde(rename_all = "camelCase")]
pub enum FullTint {
    /// La couleur du bord de la pochette.
    Edge,
    /// Sa couleur vive.
    Accent,
    Black,
}

/// Vue du plein écran.
#[derive(Clone, Copy, Serialize, Deserialize, PartialEq, Debug)]
#[serde(rename_all = "camelCase")]
pub enum FullView {
    /// L'heure, la date et les paroles, comme un écran de veille. A remplacé la vue `lyrics`.
    #[serde(alias = "lyrics")]
    Clock,
    /// La pochette en grand, les paroles dessous.
    Cover,
}

#[derive(Clone, Copy, Serialize, Deserialize, PartialEq, Debug)]
#[serde(rename_all = "camelCase")]
pub enum Visualizer {
    None,
    Bars,
    Wave,
    Rings,
    Pulse,
    Glow,
    Particles,
}

#[derive(Clone, Copy, Serialize, Deserialize, PartialEq, Debug)]
#[serde(rename_all = "camelCase")]
pub enum Language {
    Fr,
    En,
}

/// Centre de l'affichage, en fraction de l'écran : 0 = gauche ou haut, 1 = droite ou bas.
#[derive(Clone, Copy, Serialize, Deserialize, PartialEq, Debug)]
pub struct Place {
    pub x: f64,
    pub y: f64,
}

impl Default for Settings {
    fn default() -> Self {
        Self {
            language: Language::Fr,
            visible: true,
            locked: false,
            display: Display::Lyrics,
            effect: Effect::Karaoke,
            tilt: 10,
            cover_lyrics: CoverLyrics::None,
            panel: false,
            long_lyrics: false,
            full_view: FullView::Clock,
            full_backdrop: false,
            full_tint: FullTint::Edge,
            full_size: 100,
            translate: true,
            translate_to: Language::Fr,
            visualizer: Visualizer::None,
            amplitude: 100,
            place: Place { x: 0.5, y: 1.0 },
            size: 40,
            font: "Segoe UI".into(),
            cover_colors: true,
            text_color: "#ffffff".into(),
            accent_color: "#ffd166".into(),
            shadow_color: "#000000".into(),
            disabled_screens: vec![],
            offsets: BTreeMap::new(),
        }
    }
}

impl Settings {
    pub fn load(file: &Path) -> Self {
        let Ok(bytes) = fs::read(file) else { return Self::default() };
        Self::parse(&bytes).unwrap_or_else(|_| {
            // Fichier illisible : on le garde de côté plutôt que de l'écraser.
            let _ = fs::rename(file, file.with_extension("invalide.json"));
            Self::default()
        })
    }

    fn parse(bytes: &[u8]) -> serde_json::Result<Self> {
        let mut all: Value = serde_json::from_slice(bytes)?;
        // Ces réglages ont d'abord été de simples cases à cocher.
        for (key, checked) in [("coverLyrics", "below"), ("visualizer", "bars")] {
            if let Some(on) = all.get(key).and_then(Value::as_bool) {
                all[key] = if on { checked } else { "none" }.into();
            }
        }
        if all.get("fullCover") == Some(&Value::Bool(true)) {
            all["fullView"] = "cover".into();
        }
        // « Aucune » a été une animation : seul `coverLyrics` cache maintenant les paroles.
        if all["effect"] == "none" {
            all["effect"] = "karaoke".into();
            all["coverLyrics"] = "none".into();
        }
        serde_json::from_value(all)
    }

    /// Applique une modification partielle et refuse les valeurs invalides.
    pub fn patched(&self, patch: Value) -> Result<Self, String> {
        let mut all = serde_json::to_value(self).map_err(|e| e.to_string())?;
        let patch = patch.as_object().ok_or("objet attendu")?;
        // Choisir une animation montre les paroles, même si elles étaient absentes de la pochette.
        if patch.contains_key("effect") && self.display == Display::Cover && self.cover_lyrics == CoverLyrics::None {
            all["coverLyrics"] = "over".into();
        }
        for (key, value) in patch {
            all[key] = value.clone();
        }
        serde_json::from_value(all).map_err(|e| e.to_string())
    }

    pub fn save(&self, file: &Path) -> Result<(), String> {
        let write = || -> std::io::Result<()> {
            if let Some(dir) = file.parent() {
                fs::create_dir_all(dir)?;
            }
            let temp = file.with_extension("tmp");
            fs::write(&temp, serde_json::to_vec_pretty(self)?)?;
            fs::rename(temp, file)
        };
        write().map_err(|e| e.to_string())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn patch_keeps_other_values_and_rejects_invalid_ones() {
        let s = Settings::default().patched(json!({ "display": "cover", "offsets": { "A|B": -100 } })).unwrap();
        assert_eq!((s.display, s.size, s.offsets["A|B"]), (Display::Cover, 40, -100));
        assert!(s.patched(json!({ "display": "inconnu" })).is_err());
    }

    #[test]
    fn choosing_an_animation_shows_the_lyrics_on_the_cover() {
        let cover = Settings { display: Display::Cover, ..Default::default() };
        let chosen = |s: &Settings, patch| s.patched(patch).unwrap().cover_lyrics;
        assert_eq!(chosen(&cover, json!({ "effect": "wall" })), CoverLyrics::Over);
        assert_eq!(chosen(&cover, json!({ "effect": "wall", "coverLyrics": "none" })), CoverLyrics::None);
        assert_eq!(chosen(&cover, json!({ "size": 50 })), CoverLyrics::None);
        assert_eq!(chosen(&Settings::default(), json!({ "effect": "wall" })), CoverLyrics::None);
        let below = Settings { cover_lyrics: CoverLyrics::Below, ..cover };
        assert_eq!(chosen(&below, json!({ "effect": "wall" })), CoverLyrics::Below);
    }

    #[test]
    fn settings_from_older_versions_still_load() {
        let first = Settings::parse(br#"{ "style": "clip", "position": "center", "size": 36 }"#).unwrap();
        assert_eq!((first.size, first.display), (36, Display::Lyrics));
        let second = Settings::parse(br#"{ "display": "cover", "coverLyrics": true }"#).unwrap();
        assert_eq!((second.display, second.cover_lyrics), (Display::Cover, CoverLyrics::Below));
        let third = Settings::parse(br#"{ "coverLyrics": "over", "visualizer": true }"#).unwrap();
        assert_eq!((third.cover_lyrics, third.visualizer), (CoverLyrics::Over, Visualizer::Bars));
        let silent = Settings::parse(br#"{ "effect": "none", "coverLyrics": "below", "size": 36 }"#).unwrap();
        assert_eq!((silent.effect, silent.cover_lyrics, silent.size), (Effect::Karaoke, CoverLyrics::None, 36));
        assert_eq!(Settings::parse(br#"{ "fullCover": true }"#).unwrap().full_view, FullView::Cover);
        assert_eq!(Settings::parse(br#"{ "fullView": "lyrics" }"#).unwrap().full_view, FullView::Clock);
    }
}
