//! Lecture de Spotify via les contrôles multimédias de Windows (SMTC).
use base64::{engine::general_purpose::STANDARD, Engine};
use serde::Serialize;
use std::{
    sync::Mutex,
    time::{SystemTime, UNIX_EPOCH},
};
use windows::{
    core::Result,
    Graphics::Imaging::{
        BitmapAlphaMode, BitmapDecoder, BitmapInterpolationMode, BitmapPixelFormat, BitmapTransform, ColorManagementMode,
        ExifOrientationMode,
    },
    Media::Control::{
        GlobalSystemMediaTransportControlsSession as Session,
        GlobalSystemMediaTransportControlsSessionManager as Manager,
        GlobalSystemMediaTransportControlsSessionPlaybackStatus as Status,
    },
    Storage::Streams::{DataReader, DataWriter, InMemoryRandomAccessStream},
    Win32::{
        Foundation::CloseHandle,
        System::Diagnostics::ToolHelp::{
            CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W,
            TH32CS_SNAPPROCESS,
        },
    },
};

#[derive(Clone, PartialEq, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Track {
    /// Identifie le titre pour l'horloge et le décalage mémorisé.
    pub key: String,
    pub title: String,
    pub artist: String,
    pub album: String,
    pub duration_ms: i64,
}

#[derive(Clone, PartialEq, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Snapshot {
    pub track_key: String,
    pub position_ms: i64,
    /// Heure Unix (ms) à laquelle Spotify a mesuré la position.
    pub updated_at: i64,
    pub playing: bool,
}

pub fn manager() -> Result<Manager> {
    Manager::RequestAsync()?.get()
}

pub fn spotify_session(manager: &Manager) -> Result<Option<Session>> {
    for session in manager.GetSessions()? {
        if session.SourceAppUserModelId()?.to_string().to_lowercase().contains("spotify") {
            return Ok(Some(session));
        }
    }
    Ok(None)
}

pub fn read(session: &Session) -> Result<Option<(Track, Snapshot)>> {
    let props = session.TryGetMediaPropertiesAsync()?.get()?;
    let title = props.Title()?.to_string();
    if title.is_empty() {
        return Ok(None); // transition entre deux titres
    }
    let artist = props.Artist()?.to_string();
    let timeline = session.GetTimelineProperties()?;
    let track = Track {
        key: format!("{artist}|{title}"),
        title,
        artist,
        album: props.AlbumTitle()?.to_string(),
        duration_ms: timeline.EndTime()?.Duration / TICKS_PER_MS,
    };
    let snapshot = Snapshot {
        track_key: track.key.clone(),
        position_ms: timeline.Position()?.Duration / TICKS_PER_MS,
        // FILETIME (pas de 100 ns depuis 1601) vers heure Unix
        updated_at: timeline.LastUpdatedTime()?.UniversalTime / TICKS_PER_MS - 11_644_473_600_000,
        playing: session.GetPlaybackInfo()?.PlaybackStatus()? == Status::Playing,
    };
    Ok(Some((track, snapshot)))
}

const TICKS_PER_MS: i64 = 10_000;
const SEEK_MS: i64 = 10_000;

/// Dernier saut demandé : mesure de Spotify alors connue, position visée, heure de la demande.
type LastSeek = (Snapshot, i64, i64);
static LAST_SEEK: Mutex<Option<LastSeek>> = Mutex::new(None);

/// Position à viser pour avancer ou reculer de `by` ms.
fn seek_target(now: i64, seen: &Snapshot, last: &Option<LastSeek>, by: i64, duration: i64) -> i64 {
    // Tant que Spotify n'a pas publié le saut précédent, on part de la position qu'il visait :
    // deux appuis rapides font bien 20 s.
    let (from, at) = match last {
        Some((before, target, at)) if before == seen => (*target, *at),
        _ => (seen.position_ms, seen.updated_at),
    };
    let current = from + if seen.playing { now - at } else { 0 };
    (current + by).clamp(0, (duration - 1000).max(0))
}

/// Exécute un bouton de la barre d'action : `toggle`, `previous`, `next`, `back` ou `forward`.
pub fn control(action: &str) -> Result<()> {
    let Some(session) = spotify_session(&manager()?)? else { return Ok(()) };
    let by = match action {
        "toggle" => return session.TryTogglePlayPauseAsync()?.get().map(drop),
        "previous" => return session.TrySkipPreviousAsync()?.get().map(drop),
        "next" => return session.TrySkipNextAsync()?.get().map(drop),
        "back" => -SEEK_MS,
        "forward" => SEEK_MS,
        _ => return Ok(()),
    };
    let Some((track, seen)) = read(&session)? else { return Ok(()) };
    // Verrou gardé jusqu'à la fin : le saut suivant doit partir de celui-ci.
    let mut last = LAST_SEEK.lock().unwrap();
    let target = seek_target(now_ms(), &seen, &last, by, track.duration_ms);
    seek(&session, target, seen, &mut last)
}

/// Va à cet endroit du morceau, de 0 (début) à 1 (fin).
pub fn seek_to(fraction: f64) -> Result<()> {
    let Some(session) = spotify_session(&manager()?)? else { return Ok(()) };
    let Some((track, seen)) = read(&session)? else { return Ok(()) };
    let target = (fraction * track.duration_ms as f64) as i64;
    seek(&session, target, seen, &mut LAST_SEEK.lock().unwrap())
}

fn seek(session: &Session, target: i64, seen: Snapshot, last: &mut Option<LastSeek>) -> Result<()> {
    session.TryChangePlaybackPositionAsync(target * TICKS_PER_MS)?.get()?;
    *last = Some((seen, target, now_ms()));
    Ok(())
}

fn now_ms() -> i64 {
    SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_millis() as i64
}

/// Image fournie par Spotify : la pochette, ou une vue du clip quand il joue celui-ci.
#[derive(Clone, PartialEq)]
pub struct Image {
    /// Sous forme d'URL `data:`.
    pub url: String,
    /// Vue du clip à coup sûr. Certaines, recadrées, ne se distinguent pas d'une pochette.
    pub clip: bool,
    pub thumb: Vec<u8>,
}

pub fn image(session: &Session) -> Result<Image> {
    let stream = session
        .TryGetMediaPropertiesAsync()?
        .get()?
        .Thumbnail()?
        .OpenReadAsync()?
        .get()?;
    let size = stream.Size()? as u32;
    let reader = DataReader::CreateDataReader(&stream)?;
    let loaded = reader.LoadAsync(size)?.get()?;
    let mut bytes = vec![0; loaded as usize];
    reader.ReadBytes(&mut bytes)?;
    Ok(Image { url: data_url(&bytes), clip: is_clip(&pixels(&bytes, SIDE)?), thumb: thumb(&bytes)? })
}

const SIDE: usize = 64;

/// Miniature qui sert à reconnaître une même pochette d'un service à l'autre.
pub fn thumb(image: &[u8]) -> Result<Vec<u8>> {
    pixels(image, 16)
}

/// Écart moyen toléré : seules la compression et la taille changent entre deux copies d'une pochette.
pub fn same_picture(a: &[u8], b: &[u8]) -> bool {
    let gap: u32 = a.iter().zip(b).map(|(a, b)| a.abs_diff(*b) as u32).sum();
    a.len() == b.len() && gap <= 14 * a.len() as u32
}

/// L'image réduite à un carré de `side` pixels, trois octets par pixel.
fn pixels(image: &[u8], side: usize) -> Result<Vec<u8>> {
    let stream = InMemoryRandomAccessStream::new()?;
    let writer = DataWriter::CreateDataWriter(&stream)?;
    writer.WriteBytes(image)?;
    writer.StoreAsync()?.get()?;
    stream.Seek(0)?;
    let small = BitmapTransform::new()?;
    small.SetScaledWidth(side as u32)?;
    small.SetScaledHeight(side as u32)?;
    small.SetInterpolationMode(BitmapInterpolationMode::Fant)?;
    let data = BitmapDecoder::CreateAsync(&stream)?.get()?.GetPixelDataTransformedAsync(
        BitmapPixelFormat::Bgra8,
        BitmapAlphaMode::Ignore,
        &small,
        ExifOrientationMode::IgnoreExifOrientation,
        ColorManagementMode::DoNotColorManage,
    )?;
    Ok(data.get()?.DetachPixelData()?.chunks_exact(4).flat_map(|p| [p[0], p[1], p[2]]).collect())
}

/// Une vue du clip est plus large que haute : Spotify la complète par deux bandes noires, en haut et en bas.
/// Une pochette à bord noir, elle, l'est aussi sur les côtés.
fn is_clip(pixels: &[u8]) -> bool {
    let dark = |x: usize, y: usize| pixels[(y * SIDE + x) * 3..][..3].iter().all(|c| *c < 20);
    let band = |rows: std::ops::Range<usize>| rows.into_iter().all(|y| (0..SIDE).all(|x| dark(x, y)));
    let sides = (0..SIDE).any(|y| !dark(0, y) || !dark(SIDE - 1, y));
    band(0..5) && band(SIDE - 5..SIDE) && sides
}

pub fn data_url(image: &[u8]) -> String {
    let mime = if image.starts_with(b"\x89PNG") { "image/png" } else { "image/jpeg" };
    format!("data:{mime};base64,{}", STANDARD.encode(image))
}

/// Processus principal de Spotify, parent de tous les autres.
pub fn spotify_process() -> Option<u32> {
    let all = spotify_processes();
    all.iter().find(|(_, parent)| !all.iter().any(|(id, _)| id == parent)).map(|(id, _)| *id)
}

/// Processus de Spotify, chacun avec son parent.
pub fn spotify_processes() -> Vec<(u32, u32)> {
    let mut entry = PROCESSENTRY32W {
        dwSize: size_of::<PROCESSENTRY32W>() as u32,
        ..Default::default()
    };
    let mut found = vec![];
    unsafe {
        let Ok(list) = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0) else { return found };
        let mut next = Process32FirstW(list, &mut entry);
        while next.is_ok() {
            let end = entry.szExeFile.iter().position(|c| *c == 0).unwrap_or(0);
            if String::from_utf16_lossy(&entry.szExeFile[..end]).eq_ignore_ascii_case("spotify.exe") {
                found.push((entry.th32ProcessID, entry.th32ParentProcessID));
            }
            next = Process32NextW(list, &mut entry);
        }
        let _ = CloseHandle(list);
    }
    found
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_clip_is_known_by_its_two_black_bands() {
        let picture = |lit: fn(usize, usize) -> bool| -> Vec<u8> {
            (0..SIDE * SIDE).flat_map(|i| [if lit(i % SIDE, i / SIDE) { 90 } else { 3 }; 3]).collect()
        };
        assert!(is_clip(&picture(|_, y| (8..56).contains(&y))));
        assert!(!is_clip(&picture(|_, _| true)));
        assert!(!is_clip(&picture(|x, y| (8..56).contains(&y) && (8..56).contains(&x))));
        assert!(!is_clip(&picture(|_, y| y >= 8)));
    }

    #[test]
    fn quick_seeks_add_up_and_stay_inside_the_track() {
        let seen = Snapshot { track_key: "a".into(), position_ms: 50_000, updated_at: 1000, playing: true };
        assert_eq!(seek_target(3000, &seen, &None, 10_000, 200_000), 62_000);
        // Spotify n'a pas encore publié le premier saut, demandé une demi-seconde plus tôt.
        let last = Some((seen.clone(), 62_000, 3000));
        assert_eq!(seek_target(3500, &seen, &last, 10_000, 200_000), 72_500);
        // Il l'a publié : sa mesure fait foi.
        let fresh = Snapshot { position_ms: 62_000, updated_at: 3100, ..seen.clone() };
        assert_eq!(seek_target(4100, &fresh, &last, -10_000, 200_000), 53_000);
        assert_eq!(seek_target(1000, &seen, &None, -90_000, 200_000), 0);
        assert_eq!(seek_target(1000, &seen, &None, 10_000, 55_000), 54_000);
    }
}
