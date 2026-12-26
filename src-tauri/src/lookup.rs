//! Recherche des paroles (LRCLIB) et de la pochette en grand (Deezer), avec cache disque.
use crate::media::{data_url, same_picture, thumb, Image, Track};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    fs,
    hash::{DefaultHasher, Hash, Hasher},
    path::Path,
    sync::LazyLock,
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use ureq::tls::{RootCerts, TlsConfig, TlsProvider};

const DAY: u64 = 86_400;
const MAX_DURATION_GAP: f64 = 2.0;
const MAX_CLIP_GAP: f64 = 3.0;

type Res<T> = Result<T, String>;

#[derive(Clone, Default, Serialize, Deserialize, PartialEq, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Lyrics {
    /// `synced`, `plain` (texte sans minutage) ou `instrumental`.
    pub kind: String,
    pub lrc: Option<String>,
    /// Format YAML de LRCLIB, avec minutage par mot.
    pub lyricsfile: Option<String>,
}

/// Partagé : les connexions ouvertes resservent, au lieu d'en négocier une par pochette comparée.
static AGENT: LazyLock<ureq::Agent> = LazyLock::new(|| {
    // Chiffrement et certificats de Windows.
    let tls = TlsConfig::builder().provider(TlsProvider::NativeTls).root_certs(RootCerts::PlatformVerifier).build();
    ureq::Agent::config_builder()
        .timeout_global(Some(Duration::from_secs(15)))
        .user_agent("MyVerse")
        .tls_config(tls)
        .build()
        .into()
});

/// `Ok(Null)` si la ressource n'existe pas, `Err` si le réseau ou le service échoue.
fn get_json(url: &str, query: &[(&str, &str)]) -> Res<Value> {
    match AGENT.get(url).query_pairs(query.iter().copied()).call() {
        Ok(mut res) => res.body_mut().read_json().map_err(|e| e.to_string()),
        Err(ureq::Error::StatusCode(404)) => Ok(Value::Null),
        Err(e) => Err(e.to_string()),
    }
}

/// Les échecs réseau ne sont jamais mis en cache ; une absence l'est pour un jour.
fn cached(dir: &Path, kind: &str, track: &Track, variant: impl Hash, fetch: impl FnOnce() -> Res<Value>) -> Res<Value> {
    let mut hasher = DefaultHasher::new();
    (&track.key, &track.album, track.duration_ms / 1000, variant).hash(&mut hasher);
    let file = dir.join(format!("{kind}-{:016x}.json", hasher.finish()));
    let now = SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_secs();

    if let Some(entry) = fs::read(&file).ok().and_then(|b| serde_json::from_slice::<Value>(&b).ok()) {
        let ttl = if entry["value"].is_null() { DAY } else { 30 * DAY };
        if now.saturating_sub(entry["at"].as_u64().unwrap_or(0)) < ttl {
            return Ok(entry["value"].clone());
        }
    }
    let value = fetch()?;
    // Un cache non enregistrable ne doit pas priver l'utilisateur de ses paroles.
    let _ = fs::create_dir_all(dir)
        .and_then(|_| fs::write(&file, json!({ "at": now, "value": value }).to_string()));
    Ok(value)
}

/// Ces mentions changent l'enregistrement, donc le minutage : on les garde.
const KEEP: [&str; 6] = ["live", "acoustic", "remix", "remixed", "sped up", "slowed"];

/// Cherche ces mentions en mots entiers : « Oliver » n'est pas « live ».
fn other_recording(s: &str) -> bool {
    let words = s.to_lowercase().split(|c: char| !c.is_alphanumeric()).collect::<Vec<_>>().join(" ");
    KEEP.iter().any(|k| format!(" {words} ").contains(&format!(" {k} ")))
}

/// Retire « feat. », « Remastered » et autres suffixes d'édition.
pub fn clean_title(title: &str) -> String {
    const NOISE: [&str; 10] = [
        "feat", "ft.", "with ", "remaster", "edition", "version", "deluxe", "mono", "stereo", "from ",
    ];
    strip(title, |s| NOISE.iter().any(|n| s.contains(n)) && !other_recording(s))
}

/// Retire du titre les parenthèses et la fin « - … » que `noisy` désigne, en minuscules.
fn strip(title: &str, noisy: impl Fn(&str) -> bool) -> String {
    let noisy = |s: &str| noisy(&s.to_lowercase());
    let mut out = title.to_string();
    for (open, close) in [('(', ')'), ('[', ']')] {
        let mut from = 0;
        while let Some(start) = out[from..].find(open).map(|i| i + from) {
            let Some(end) = out[start..].find(close).map(|i| i + start) else { break };
            if noisy(&out[start..end]) {
                out.replace_range(start..=end, "");
                from = start;
            } else {
                from = end;
            }
        }
    }
    if let Some(i) = out.rfind(" - ") {
        if noisy(&out[i..]) {
            out.truncate(i);
        }
    }
    let out = out.split_whitespace().collect::<Vec<_>>().join(" ");
    if out.is_empty() { title.to_string() } else { out }
}

fn norm(s: &str) -> String {
    s.to_lowercase().chars().filter(|c| c.is_alphanumeric()).collect()
}

fn same_title(a: &str, b: &str) -> bool {
    norm(&clean_title(a)) == norm(&clean_title(b))
}

/// Titre sans la parenthèse finale où Spotify nomme parfois les artistes : « Song (A & B) ».
fn short_title(track: &Track) -> String {
    let title = clean_title(&track.title);
    let artist = norm(track.artist.split(", ").next().unwrap_or_default());
    let Some(start) = title.rfind(" (").filter(|_| title.ends_with(')') && !artist.is_empty()) else { return title };
    let end = title[start..].to_lowercase();
    if norm(&end).contains(&artist) && !other_recording(&end) { title[..start].to_string() } else { title }
}

fn is_title_of(found: &Value, track: &Track) -> bool {
    let found = found.as_str().unwrap_or("");
    same_title(found, &track.title) || same_title(found, &short_title(track))
}

/// « Artiste - Titre (Official Video) » : paroles calées sur le clip.
fn is_video_of(found: &Value, track: &Track) -> bool {
    let found = found.as_str().unwrap_or("");
    let title = strip(found, |s| (s.contains("video") || s.contains("clip")) && !s.contains("lyric"));
    let song = match title.split_once(" - ") {
        Some((artist, song)) if same_artist(artist, &track.artist) => song,
        _ => &title,
    };
    title.len() < found.len() && is_title_of(&song.into(), track)
}

/// « A, B » et « A & B » doivent correspondre à « A ».
fn same_artist(a: &str, b: &str) -> bool {
    let (a, b) = (norm(a), norm(b));
    !a.is_empty() && !b.is_empty() && (a.contains(&b) || b.contains(&a))
}

fn text(v: &Value) -> Option<String> {
    v.as_str().filter(|s| !s.trim().is_empty()).map(str::to_string)
}

/// Meilleur résultat pour ce titre : minutage par mot, puis même album, puis durée la plus proche.
fn pick(results: &[Value], track: &Track) -> Option<Lyrics> {
    pick_among(results, track, MAX_DURATION_GAP, is_title_of)
}

fn pick_among(results: &[Value], track: &Track, max_gap: f64, is_it: fn(&Value, &Track) -> bool) -> Option<Lyrics> {
    let duration = track.duration_ms as f64 / 1000.0;
    let gap = |r: &Value| (r["duration"].as_f64().unwrap_or(f64::MAX) - duration).abs();
    let rank = |r: &Value| {
        let words = r["hasWordSync"] == true && text(&r["lyricsfile"]).is_some();
        let kind = if words {
            0
        } else if text(&r["syncedLyrics"]).is_some() {
            1
        } else if r["instrumental"] == true {
            2
        } else {
            3
        };
        let album = norm(r["albumName"].as_str().unwrap_or("")) != norm(&track.album);
        (kind, album, (gap(r) * 1000.0) as i64)
    };
    let best = results
        .iter()
        .filter(|r| {
            gap(r) <= max_gap
                && is_it(&r["trackName"], track)
                && same_artist(r["artistName"].as_str().unwrap_or(""), &track.artist)
        })
        .min_by_key(|r| rank(r))?;
    let kind = match rank(best).0 {
        0 | 1 => "synced",
        2 => "instrumental",
        _ => "plain",
    };
    Some(Lyrics {
        kind: kind.into(),
        lrc: text(&best["syncedLyrics"]),
        lyricsfile: text(&best["lyricsfile"]).filter(|_| best["hasWordSync"] == true),
    })
}

fn fetch_lyrics(track: &Track, clip: bool) -> Res<Value> {
    let title = short_title(track);
    let artist = track.artist.split(", ").next().unwrap_or_default();
    if clip {
        let found = get_json("https://lrclib.net/api/search", &[("q", &format!("{artist} {title} video"))])?;
        let results = found.as_array().map(Vec::as_slice).unwrap_or_default();
        // Les copies du clip en ligne ont souvent une ou deux secondes de générique en plus.
        let best = pick_among(results, track, MAX_CLIP_GAP, is_video_of);
        if best.is_some() {
            return serde_json::to_value(best).map_err(|e| e.to_string());
        }
    }
    let duration = (track.duration_ms as f64 / 1000.0).round().to_string();
    let exact = get_json(
        "https://lrclib.net/api/get",
        &[
            ("artist_name", &track.artist),
            ("track_name", &track.title),
            ("album_name", &track.album),
            ("duration", &duration),
        ],
    )?;
    let mut results = vec![exact];
    // La fiche exacte n'a pas toujours le minutage par mot, alors qu'une fiche jumelle peut l'avoir.
    if results[0]["hasWordSync"] != true {
        // Beaucoup de fiches ne nomment que le premier artiste : LRCLIB ne les trouve pas avec tous les autres.
        for name in [track.artist.as_str(), artist] {
            let found = get_json("https://lrclib.net/api/search", &[("artist_name", name), ("track_name", &title)])?;
            results.extend(found.as_array().cloned().unwrap_or_default());
            if name == artist || pick(&results, track).is_some_and(|l| l.kind != "plain") {
                break;
            }
        }
    }
    serde_json::to_value(pick(&results, track)).map_err(|e| e.to_string())
}

/// `clip` : Spotify joue le clip, dont l'intro et la durée diffèrent de la version audio.
pub fn lyrics(dir: &Path, track: &Track, clip: bool) -> Res<Option<Lyrics>> {
    let value = cached(dir, "lyrics", track, clip, || fetch_lyrics(track, clip))?;
    serde_json::from_value(value).map_err(|e| e.to_string())
}

/// Pochettes possibles, la plus sûre d'abord : même titre à la lettre près, puis album d'origine.
fn pick_covers(results: &[Value], track: &Track) -> Vec<String> {
    let gap = |r: &Value| r["duration"].as_i64().map_or(i64::MAX, |d| (d - track.duration_ms / 1000).abs());
    let mut found: Vec<_> = results
        .iter()
        .filter(|r| {
            is_title_of(&r["title"], track)
                && same_artist(r["artist"]["name"].as_str().unwrap_or(""), &track.artist)
        })
        .collect();
    found.sort_by_key(|r| {
        // « Song (B Version) » est une reprise de « Song », pas le même enregistrement.
        let other = norm(r["title"].as_str().unwrap_or("")) != norm(&track.title);
        (other, !same_title(r["album"]["title"].as_str().unwrap_or(""), &track.album), gap(r))
    });
    let mut urls = vec![];
    for url in found.iter().filter_map(|r| text(&r["album"]["cover_xl"])) {
        // Adresse sans identifiant : l'album n'a pas d'image.
        if !url.contains("/cover//") && !urls.contains(&url) {
            urls.push(url);
        }
    }
    urls
}

fn download(url: &str) -> Res<Vec<u8>> {
    let mut image = AGENT.get(url).call().map_err(|e| e.to_string())?;
    image.body_mut().read_to_vec().map_err(|e| e.to_string())
}

/// Ce que l'image de Spotify apprend sur le morceau.
#[derive(Clone, Default, Serialize, Deserialize, PartialEq, Debug)]
pub struct Seen {
    pub clip: bool,
    /// Pochette chez Deezer.
    pub cover: Option<String>,
}

/// Compare l'image de Spotify aux pochettes du titre chez Deezer : si aucune ne lui ressemble, c'est une vue
/// du clip, et la pochette la plus sûre la remplace.
pub fn recognize(dir: &Path, track: &Track, image: Option<&Image>) -> Res<Seen> {
    let value = cached(dir, "seen", track, image.map(|i| &i.thumb), || {
        // Avec tous les invités, Deezer répond surtout des reprises.
        let artist = track.artist.split(", ").next().unwrap_or_default();
        let query = format!("{artist} {}", short_title(track));
        let found = get_json("https://api.deezer.com/search", &[("q", &query), ("limit", "50")])?;
        // Deezer signale ses erreurs avec un code 200.
        let results = found["data"].as_array().ok_or_else(|| found["error"].to_string())?;
        let covers = pick_covers(results, track);
        let Some(first) = covers.first() else { return Ok(Value::Null) };
        if let Some(image) = image.filter(|i| !i.clip) {
            // shortcut: un titre audio dont la pochette n'est pas parmi ces 20 passe pour un clip ; à élargir si ça arrive.
            for url in covers.iter().take(20) {
                let small = download(&url.replace("1000x1000", "100x100"))?;
                if thumb(&small).is_ok_and(|t| same_picture(&t, &image.thumb)) {
                    return Ok(json!(Seen { clip: false, cover: Some(url.clone()) }));
                }
            }
        }
        Ok(json!(Seen { clip: image.is_some(), cover: Some(first.clone()) }))
    })?;
    if value.is_null() {
        return Ok(Seen { clip: image.is_some_and(|i| i.clip), cover: None });
    }
    serde_json::from_value(value).map_err(|e| e.to_string())
}

/// Pochette en grand, sous forme d'URL `data:`.
pub fn cover(url: &str) -> Res<String> {
    // Deezer annonce 1000 pixels mais en sert plus, sans jamais agrandir l'original.
    Ok(data_url(&download(&url.replace("1000x1000", "1400x1400"))?))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn track() -> Track {
        Track {
            key: "A|Song".into(),
            title: "Song (feat. B) - 2011 Remaster".into(),
            artist: "A".into(),
            album: "Album".into(),
            duration_ms: 200_000,
        }
    }

    fn result(duration: f64, words: bool, album: &str) -> Value {
        json!({ "trackName": "Song", "artistName": "A & B", "albumName": album, "duration": duration,
            "hasWordSync": words, "syncedLyrics": album, "lyricsfile": "lines: []", "instrumental": false })
    }

    #[test]
    fn cleans_edition_noise_but_keeps_other_recordings() {
        assert_eq!(clean_title("Song (feat. B) - 2011 Remaster"), "Song");
        assert_eq!(clean_title("Song (Live) [Deluxe Edition]"), "Song (Live)");
        assert_eq!(clean_title("Song - Live Version"), "Song - Live Version");
        assert_eq!(clean_title("Song (Remixed Version)"), "Song (Remixed Version)");
        assert_eq!(clean_title("Song (feat. Oliver Tree)"), "Song");
        assert_eq!(clean_title("(I Can't Get No) Satisfaction"), "(I Can't Get No) Satisfaction");
        assert_eq!(clean_title("Été (feat. É"), "Été (feat. É");
        assert_eq!(clean_title("(From Zero)"), "(From Zero)");
    }

    #[test]
    fn artists_named_in_the_title_do_not_hide_the_song() {
        let named = |title: &str| Track { title: title.into(), artist: "A, B".into(), ..track() };
        assert_eq!(short_title(&named("Song (A & B)")), "Song");
        assert!(is_title_of(&json!("Song"), &named("Song (A & B)")));
        assert!(is_title_of(&json!("Song (A & B)"), &named("Song (A & B)")));
        assert!(!is_title_of(&json!("Song"), &named("Song (Live)")));
        assert!(!is_title_of(&json!("Song"), &named("Song (A Remix)")));
        assert_eq!(short_title(&Track { artist: String::new(), ..named("Song (Live)") }), "Song (Live)");
    }

    #[test]
    fn cover_comes_from_the_same_album_first_and_never_from_another_artist() {
        let hit = |artist: &str, album: &str, duration: i64, url: &str| {
            json!({ "title": "Song", "artist": { "name": artist }, "duration": duration,
                "album": { "title": album, "cover_xl": url } })
        };
        let all = [
            hit("Tribute", "Album", 200, "reprise"),
            hit("A", "Song", 200, "single"),
            // Un clip n'a pas la durée du titre : elle ne doit pas écarter l'album.
            hit("A", "Album (Deluxe Edition)", 260, "album"),
        ];
        assert_eq!(pick_covers(&all, &track()), ["album", "single"]);
        assert_eq!(pick_covers(&all[..2], &track()), ["single"]);
        assert!(pick_covers(&all[..1], &track()).is_empty());
        assert!(pick_covers(&[hit("A", "Album", 200, "https://x/cover//1000.jpg")], &track()).is_empty());
        let mut remade = hit("A", "Song", 200, "reprise");
        remade["title"] = "Song (B Version)".into();
        let song = Track { title: "Song".into(), album: "Song".into(), ..track() };
        assert_eq!(pick_covers(&[remade, hit("A", "Album", 185, "album")], &song), ["album", "reprise"]);
    }

    #[test]
    fn prefers_word_sync_then_album_and_rejects_other_durations() {
        let all = [
            result(200.0, false, "Album"),
            result(201.0, true, "Other"),
            result(201.5, true, "Album"),
            result(230.0, true, "Album"),
        ];
        let best = pick(&all, &track()).unwrap();
        assert_eq!(best.lrc.as_deref(), Some("Album"));
        assert!(best.lyricsfile.is_some());
        assert!(pick(&all[..1], &track()).unwrap().lyricsfile.is_none());
        assert_eq!(pick(&all[3..], &track()), None);
        assert_eq!(pick(&[Value::Null], &track()), None);
    }

    #[test]
    fn clip_lyrics_are_told_from_the_album_ones() {
        let song = Track { title: "One".into(), artist: "A".into(), ..track() };
        for title in ["One (Official Video)", "A - One (Official Music Video)", "One [Clip officiel]", "One (Official Video) (Audio from video)"] {
            assert!(is_video_of(&title.into(), &song), "{title}");
        }
        for title in ["One", "A - One", "Someone (Official Video)", "One (Official Lyric Video)", "One (Live) (Official Video)"] {
            assert!(!is_video_of(&title.into(), &song), "{title}");
        }
    }

    /// Intro du clip plus longue que celle de l'album : 33,8 s puis 37,8 s pour le premier vers.
    #[test]
    #[ignore = "réseau : cargo test -- --ignored"]
    fn a_clip_gets_its_own_timing_and_the_album_cover() {
        let dir = std::env::temp_dir().join("myverse-test-clip");
        let _ = std::fs::remove_dir_all(&dir);
        let audio = Track {
            key: "p".into(),
            title: "Pumped Up Kicks".into(),
            artist: "Foster The People".into(),
            album: "Pumped Up Kicks".into(),
            duration_ms: 239_600,
        };
        let clip = Track { duration_ms: 255_807, ..audio.clone() };
        let first = |t: &Track, clip| lyrics(&dir, t, clip).unwrap().unwrap().lrc.unwrap()[..6].to_string();
        assert_eq!((first(&audio, false), first(&clip, true)), ("[00:33".into(), "[00:37".into()));
        let ophelia = Track { title: "Ophelia".into(), artist: "The Lumineers".into(), duration_ms: 160_722, ..audio.clone() };
        assert_eq!(first(&ophelia, true), "[00:10");

        let torches = "https://cdn-images.dzcdn.net/images/cover/fc73624907c40d356ca26152754cef43/1000x1000-000000-80-0-0.jpg";
        let shown = |thumb| Image { url: String::new(), clip: false, thumb };
        let album = shown(thumb(&download(&torches.replace("1000x1000", "300x300")).unwrap()).unwrap());
        let seen = |clip| Seen { clip, cover: Some(torches.into()) };
        assert_eq!(recognize(&dir, &audio, Some(&album)).unwrap(), seen(false));
        // Vue du clip sans bandes noires : rien ne la distingue, sauf qu'elle n'est la pochette de personne.
        let view = shown((0..768).map(|i| (i % 256) as u8).collect());
        assert_eq!(recognize(&dir, &clip, Some(&view)).unwrap(), seen(true));
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    #[ignore = "réseau : cargo test -- --ignored"]
    fn lyrics_filed_under_the_first_artist_are_found() {
        let dir = std::env::temp_dir().join("myverse-test-artists");
        let _ = std::fs::remove_dir_all(&dir);
        let track = Track {
            title: "Creepin' (with The Weeknd & 21 Savage)".into(),
            artist: "Metro Boomin, The Weeknd, 21 Savage".into(),
            album: "HEROES & VILLAINS".into(),
            duration_ms: 221_520,
            ..track()
        };
        assert_eq!(lyrics(&dir, &track, false).unwrap().unwrap().kind, "synced");
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    #[ignore = "réseau : cargo test -- --ignored"]
    fn both_services_answer() {
        let dir = std::env::temp_dir().join("myverse-test");
        let _ = std::fs::remove_dir_all(&dir);
        let track = Track {
            title: "Blinding Lights".into(),
            artist: "The Weeknd".into(),
            album: "After Hours".into(),
            ..track()
        };
        assert_eq!(lyrics(&dir, &track, false).unwrap().unwrap().kind, "synced");
        let seen = recognize(&dir, &track, None).unwrap();
        assert!(!seen.clip && cover(&seen.cover.unwrap()).unwrap().starts_with("data:image/"));
        std::fs::remove_dir_all(dir).unwrap();
    }
}
