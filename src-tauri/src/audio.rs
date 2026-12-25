//! Son de Spotify, analysé et envoyé aux fenêtres pour le visualiseur.
use crate::{
    media,
    settings::{Display, FullView, Visualizer},
    App,
};
use serde::Serialize;
use std::{
    f32::consts::PI,
    mem::ManuallyDrop,
    sync::mpsc::{channel, Sender},
    thread,
    time::{Duration, Instant},
};
use tauri::{AppHandle, Emitter, Manager};
use windows::{
    core::{implement, Error, Interface, Ref, Result},
    Win32::{
        Foundation::{E_FAIL, S_OK},
        Media::Audio::{
            eConsole, eRender, ActivateAudioInterfaceAsync, IActivateAudioInterfaceAsyncOperation,
            IActivateAudioInterfaceCompletionHandler, IActivateAudioInterfaceCompletionHandler_Impl, IAudioCaptureClient,
            IAudioClient, IMMDeviceEnumerator, MMDeviceEnumerator, AUDCLNT_BUFFERFLAGS_SILENT, AUDCLNT_SHAREMODE_SHARED,
            AUDCLNT_STREAMFLAGS_AUTOCONVERTPCM, AUDCLNT_STREAMFLAGS_LOOPBACK, AUDCLNT_STREAMFLAGS_SRC_DEFAULT_QUALITY,
            AUDIOCLIENT_ACTIVATION_PARAMS, AUDIOCLIENT_ACTIVATION_PARAMS_0, AUDIOCLIENT_ACTIVATION_TYPE_PROCESS_LOOPBACK,
            AUDIOCLIENT_PROCESS_LOOPBACK_PARAMS, PROCESS_LOOPBACK_MODE_INCLUDE_TARGET_PROCESS_TREE,
            VIRTUAL_AUDIO_DEVICE_PROCESS_LOOPBACK, WAVEFORMATEX,
        },
        System::{
            Com::{
                CoCreateInstance, CoInitializeEx,
                StructuredStorage::{PROPVARIANT, PROPVARIANT_0, PROPVARIANT_0_0, PROPVARIANT_0_0_0},
                BLOB, CLSCTX_ALL, COINIT_MULTITHREADED,
            },
            Variant::VT_BLOB,
        },
    },
};

const RATE: usize = 48_000;
const WINDOW: usize = 2048;
const BANDS: usize = 16;
const FRAME: Duration = Duration::from_millis(33);
const FLOAT_FORMAT: u16 = 3; // WAVE_FORMAT_IEEE_FLOAT
/// Une bande plus faible que la plus forte de ce nombre de décibels compte comme du silence relatif.
const FLOOR_DB: f32 = 22.0;
/// Niveau du silence. Très bas : Spotify peut jouer avec son volume presque à zéro.
const SILENCE_DB: f32 = -110.0;

/// Points de la forme d'onde, chacun résumant `STEP` échantillons.
const WAVE: usize = 128;
const STEP: usize = 6;

/// Ce que les fenêtres reçoivent 30 fois par seconde.
#[derive(Clone, Serialize)]
struct Frame {
    /// Force de chaque bande, de 0 à 255.
    levels: [u8; BANDS],
    /// Forme d'onde, de -127 à 127.
    wave: Vec<i8>,
    /// Force du battement qui commence, de 1 à 255 ; 0 entre deux battements.
    beat: u8,
}

/// Écoute seulement quand le visualiseur est à l'écran et que la musique joue. Occupe le fil appelant.
pub fn run(app: AppHandle) {
    let _ = unsafe { CoInitializeEx(None, COINIT_MULTITHREADED) };
    loop {
        if wanted(&app) {
            if let Err(e) = listen(&app) {
                eprintln!("visualiseur : {e}");
            }
            let _ = app.emit("sound", Frame { levels: [0; BANDS], wave: vec![0; WAVE], beat: 0 });
        }
        thread::sleep(Duration::from_millis(300));
    }
}

fn wanted(app: &AppHandle) -> bool {
    let state = app.state::<App>();
    let full_screen = state.full_screen.lock().unwrap().is_some();
    let shown = {
        let s = state.settings.lock().unwrap();
        s.visualizer != Visualizer::None && (s.visible && s.display == Display::Cover || full_screen && s.full_view == FullView::Cover)
    };
    shown && state.snapshot.lock().unwrap().as_ref().is_some_and(|s| s.playing)
}

/// Reçoit le résultat de `ActivateAudioInterfaceAsync`.
#[implement(IActivateAudioInterfaceCompletionHandler)]
struct Activated(Sender<()>);

impl IActivateAudioInterfaceCompletionHandler_Impl for Activated_Impl {
    fn ActivateCompleted(&self, _: Ref<IActivateAudioInterfaceAsyncOperation>) -> Result<()> {
        let _ = self.0.send(());
        Ok(())
    }
}

/// Le son de Spotify seul, avant les réglages de la sortie audio.
fn spotify_client() -> Result<IAudioClient> {
    let process = media::spotify_process().ok_or(Error::from(E_FAIL))?;
    let mut params = AUDIOCLIENT_ACTIVATION_PARAMS {
        ActivationType: AUDIOCLIENT_ACTIVATION_TYPE_PROCESS_LOOPBACK,
        Anonymous: AUDIOCLIENT_ACTIVATION_PARAMS_0 {
            ProcessLoopbackParams: AUDIOCLIENT_PROCESS_LOOPBACK_PARAMS {
                TargetProcessId: process,
                ProcessLoopbackMode: PROCESS_LOOPBACK_MODE_INCLUDE_TARGET_PROCESS_TREE,
            },
        },
    };
    let blob = BLOB { cbSize: size_of_val(&params) as u32, pBlobData: &mut params as *mut _ as *mut u8 };
    // `ManuallyDrop` : libérer cette valeur libérerait `params`, qui est sur la pile.
    let prop = ManuallyDrop::new(PROPVARIANT {
        Anonymous: PROPVARIANT_0 {
            Anonymous: ManuallyDrop::new(PROPVARIANT_0_0 {
                vt: VT_BLOB,
                wReserved1: 0,
                wReserved2: 0,
                wReserved3: 0,
                Anonymous: PROPVARIANT_0_0_0 { blob },
            }),
        },
    });
    let (done, wait) = channel();
    let handler: IActivateAudioInterfaceCompletionHandler = Activated(done).into();
    unsafe {
        let operation =
            ActivateAudioInterfaceAsync(VIRTUAL_AUDIO_DEVICE_PROCESS_LOOPBACK, &IAudioClient::IID, Some(&*prop), &handler)?;
        // Sans limite de temps : `params` doit rester valable jusqu'à la réponse de Windows.
        let _ = wait.recv();
        let (mut status, mut client) = (S_OK, None);
        operation.GetActivateResult(&mut status, &mut client)?;
        status.ok()?;
        client.ok_or(Error::from(E_FAIL))?.cast()
    }
}

/// Tout le son de la sortie par défaut, pour les Windows 10 qui ne savent pas isoler un programme.
fn output_client() -> Result<IAudioClient> {
    unsafe {
        let devices: IMMDeviceEnumerator = CoCreateInstance(&MMDeviceEnumerator, None, CLSCTX_ALL)?;
        devices.GetDefaultAudioEndpoint(eRender, eConsole)?.Activate(CLSCTX_ALL, None)
    }
}

fn start(client: IAudioClient) -> Result<(IAudioClient, IAudioCaptureClient)> {
    let format = WAVEFORMATEX {
        wFormatTag: FLOAT_FORMAT,
        nChannels: 1,
        nSamplesPerSec: RATE as u32,
        nAvgBytesPerSec: RATE as u32 * 4,
        nBlockAlign: 4,
        wBitsPerSample: 32,
        cbSize: 0,
    };
    unsafe {
        client.Initialize(
            AUDCLNT_SHAREMODE_SHARED,
            AUDCLNT_STREAMFLAGS_LOOPBACK | AUDCLNT_STREAMFLAGS_AUTOCONVERTPCM | AUDCLNT_STREAMFLAGS_SRC_DEFAULT_QUALITY,
            2_000_000, // 200 ms, en pas de 100 ns
            0,
            &format,
            None,
        )?;
        let capture = client.GetService()?;
        client.Start()?;
        Ok((client, capture))
    }
}

fn listen(app: &AppHandle) -> Result<()> {
    let (client, capture) = spotify_client().and_then(start).or_else(|_| output_client().and_then(start))?;
    let mut samples = vec![0.0f32; WINDOW];
    let mut meter = Meter::default();
    let mut heard = Instant::now();
    while wanted(app) {
        thread::sleep(FRAME);
        if read_packets(&capture, &mut samples)? {
            heard = Instant::now();
        } else if heard.elapsed() > Duration::from_secs(2) {
            break; // plus aucun son : la sortie par défaut a peut-être changé, on la rouvre
        }
        samples.drain(..samples.len() - WINDOW);
        let _ = app.emit("sound", meter.frame(&samples));
    }
    unsafe { client.Stop() }
}

/// Ajoute à `samples` le son reçu depuis le dernier appel. `false` s'il n'y en a pas.
fn read_packets(capture: &IAudioCaptureClient, samples: &mut Vec<f32>) -> Result<bool> {
    let mut any = false;
    unsafe {
        while capture.GetNextPacketSize()? > 0 {
            let (mut data, mut frames, mut flags) = (std::ptr::null_mut(), 0, 0);
            capture.GetBuffer(&mut data, &mut frames, &mut flags, None, None)?;
            if flags & AUDCLNT_BUFFERFLAGS_SILENT.0 as u32 != 0 || data.is_null() {
                samples.resize(samples.len() + frames as usize, 0.0);
            } else {
                samples.extend_from_slice(std::slice::from_raw_parts(data as *const f32, frames as usize));
            }
            capture.ReleaseBuffer(frames)?;
            any = true;
        }
    }
    Ok(any)
}

/// Transformée de Fourier rapide, sur place. La longueur doit être une puissance de deux.
fn fft(re: &mut [f32], im: &mut [f32]) {
    let n = re.len();
    for i in 0..n {
        let j = i.reverse_bits() >> (usize::BITS - n.trailing_zeros());
        if i < j {
            re.swap(i, j);
            im.swap(i, j);
        }
    }
    let mut half = 1;
    while half < n {
        for k in 0..half {
            let (sin, cos) = (-PI * k as f32 / half as f32).sin_cos();
            for a in (k..n).step_by(2 * half) {
                let b = a + half;
                let (x, y) = (re[b] * cos - im[b] * sin, re[b] * sin + im[b] * cos);
                (re[b], im[b]) = (re[a] - x, im[a] - y);
                (re[a], im[a]) = (re[a] + x, im[a] + y);
            }
        }
        half *= 2;
    }
}

/// Force de chaque bande en décibels, des graves (50 Hz) aux aigus (12,8 kHz).
fn bands(samples: &[f32]) -> [f32; BANDS] {
    let n = samples.len();
    let mut re: Vec<f32> =
        samples.iter().enumerate().map(|(i, s)| s * (0.5 - 0.5 * (2.0 * PI * i as f32 / n as f32).cos())).collect();
    let mut im = vec![0.0; n];
    fft(&mut re, &mut im);
    let bin = |band: usize| (50.0 * 2f32.powf(band as f32 / 2.0) * n as f32 / RATE as f32) as usize;
    std::array::from_fn(|band| {
        let (from, to) = (bin(band).max(1), bin(band + 1).max(bin(band).max(1) + 1));
        let loudest = (from..to).map(|i| re[i].hypot(im[i])).fold(0.0, f32::max);
        // Les aigus sont toujours plus faibles que les graves : on les relève.
        20.0 * (loudest / n as f32 + 1e-7).log10() + band as f32 * 1.6
    })
}

/// Compare le son à son niveau habituel, qui ne change que lentement : un passage calme reste petit.
struct Meter {
    peaks: [f32; BANDS],
    levels: [f32; BANDS],
    loudest: f32,
    /// Nombre d'images d'affilée loin sous le niveau habituel.
    quiet: u32,
    /// Amplitude de chaque bande à l'image précédente.
    before: [f32; BANDS],
    /// Montée moyenne du son d'une image à l'autre.
    usual_rise: f32,
    since_beat: u32,
}

impl Default for Meter {
    fn default() -> Self {
        Self {
            peaks: [SILENCE_DB; BANDS],
            levels: [0.0; BANDS],
            loudest: 0.0,
            quiet: 0,
            before: [0.0; BANDS],
            usual_rise: 0.0,
            since_beat: 0,
        }
    }
}

impl Meter {
    fn frame(&mut self, samples: &[f32]) -> Frame {
        let bands = bands(samples);
        let loudest = |bands: &[f32]| bands.iter().copied().fold(f32::MIN, f32::max);
        self.quiet = if loudest(&self.peaks) - loudest(&bands) > 12.0 { self.quiet + 1 } else { 0 };
        // 0,15 dB par seconde ; 6 dB par seconde après 2 s très basses, car le volume a dû être baissé.
        let fall = if self.quiet > 60 { 0.2 } else { 0.005 };
        for (peak, db) in self.peaks.iter_mut().zip(bands) {
            *peak = db.max(*peak - fall).max(SILENCE_DB);
        }
        let floor = loudest(&self.peaks) - FLOOR_DB;
        let now: [f32; BANDS] = std::array::from_fn(|b| 10f32.powf((bands[b] - self.peaks[b].max(floor)) / 20.0));
        for (level, now) in self.levels.iter_mut().zip(now) {
            *level = now.max(*level * 0.78);
        }
        Frame { levels: self.levels.map(|l| (l * 255.0) as u8), wave: self.wave(samples, fall), beat: self.beat(now) }
    }

    /// Un battement est une montée soudaine du son, surtout dans les graves (bandes 0 à 3).
    fn beat(&mut self, now: [f32; BANDS]) -> u8 {
        let rises = now.iter().zip(self.before).map(|(now, before)| (now - before).max(0.0));
        let rise = rises.enumerate().map(|(b, r)| if b < 4 { 3.0 * r } else { r }).sum::<f32>() / 12.0;
        self.before = now;
        self.since_beat += 1;
        // Au moins 7 images (230 ms) entre deux battements.
        let beat = rise > 0.08 && rise > self.usual_rise * 2.2 && self.since_beat > 6;
        self.usual_rise += (rise - self.usual_rise) * 0.06;
        if !beat {
            return 0;
        }
        self.since_beat = 0;
        (rise.min(1.0) * 255.0) as u8
    }

    /// Fin du signal, dont la hauteur suit le volume de la musique.
    fn wave(&mut self, samples: &[f32], fall: f32) -> Vec<i8> {
        let spare = samples.len() - WAVE * STEP;
        // Départ sur une montée par zéro : l'onde reste en place au lieu de défiler.
        let from = (1..spare).rev().find(|&i| samples[i - 1] < 0.0 && samples[i] >= 0.0).unwrap_or(spare);
        let points = samples[from..from + WAVE * STEP].chunks(STEP).map(|c| c.iter().sum::<f32>() / STEP as f32);
        let points: Vec<f32> = points.collect();
        let loudest = points.iter().fold(0.0, |max: f32, p| max.max(p.abs()));
        self.loudest = loudest.max(self.loudest * 10f32.powf(-fall / 20.0)).max(1e-5);
        points.iter().map(|p| (p / self.loudest * 127.0) as i8).collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tone(hz: f32, volume: f32) -> Vec<f32> {
        (0..WINDOW).map(|i| volume * (2.0 * PI * hz * i as f32 / RATE as f32).sin()).collect()
    }

    /// Une grosse caisse toutes les demi-secondes sur une nappe tenue, `volume` par seconde de musique.
    fn song(volumes: &[f32]) -> Vec<Frame> {
        let sample = |i: usize| {
            let t = i as f32 / RATE as f32;
            let kick = (2.0 * PI * 60.0 * t).sin() * (-(t % 0.5) * 18.0).exp();
            let pad = 0.15 * ((2.0 * PI * 220.0 * t).sin() + (2.0 * PI * 90.0 * t).sin());
            volumes[i / RATE] * (kick + pad)
        };
        let samples: Vec<f32> = (0..volumes.len() * RATE).map(sample).collect();
        let mut meter = Meter::default();
        (WINDOW..samples.len()).step_by(RATE / 30).map(|end| meter.frame(&samples[end - WINDOW..end])).collect()
    }

    fn bass(frames: &[Frame]) -> f32 {
        frames.iter().map(|f| *f.levels[..4].iter().max().unwrap() as f32).sum::<f32>() / frames.len() as f32
    }

    #[test]
    fn a_tone_lights_its_own_band_at_any_volume() {
        for volume in [1.0, 0.05, 0.002] {
            // 50 Hz × 2^(band / 2) : 1 kHz tombe dans la bande 8, 8 kHz dans la 14.
            for (hz, band) in [(1000.0, 8), (8000.0, 14)] {
                let levels = Meter::default().frame(&tone(hz, volume)).levels;
                assert_eq!(levels[band], 255, "{hz} Hz : {levels:?}");
                assert!(levels[2] < 60, "{hz} Hz : {levels:?}");
            }
        }
    }

    #[test]
    fn every_kick_is_a_beat_even_with_spotify_turned_down() {
        for volume in [0.5, 0.002] {
            let frames = song(&[volume; 8]);
            let beats: Vec<usize> = (0..frames.len()).filter(|&i| frames[i].beat > 0).collect();
            // Le premier coup précède la première image.
            assert!((14..=16).contains(&beats.len()), "{beats:?}");
            assert!(beats[1..].windows(2).all(|w| (14..=16).contains(&(w[1] - w[0]))), "{beats:?}");
        }
    }

    #[test]
    fn a_quiet_passage_stays_small_but_a_lower_volume_is_adopted() {
        // 8 s à moitié moins fort : toujours moitié moins haut à la fin.
        let quieter = song(&[[0.5; 8], [0.25; 8]].concat());
        let ratio = bass(&quieter[420..]) / bass(&quieter[180..230]);
        assert!((0.4..0.65).contains(&ratio), "{ratio}");
        // Volume de Spotify baissé de 40 dB : d'abord presque rien, puis de nouveau visible.
        let lowered = song(&[[0.5; 4], [0.005; 4], [0.005; 4]].concat());
        assert!(bass(&lowered[125..155]) < 10.0);
        let (before, after) = (bass(&lowered[60..115]), bass(&lowered[320..]));
        assert!(after > before * 0.15, "{before} puis {after}");
    }

    #[test]
    fn the_wave_fills_its_range_at_any_volume_and_starts_on_a_rise() {
        for volume in [1.0, 0.05] {
            let wave = Meter::default().frame(&tone(200.0, volume)).wave;
            assert_eq!(wave.len(), WAVE);
            assert!(wave.iter().max().unwrap() > &120 && wave.iter().min().unwrap() < &-120, "{wave:?}");
            assert!((0..20).contains(&wave[0]) && wave[3] > wave[0], "{wave:?}");
        }
        assert_eq!(Meter::default().frame(&[0.0; WINDOW]).wave, vec![0; WAVE]);
    }

    #[test]
    fn silence_fades_to_nothing() {
        let mut meter = Meter::default();
        meter.frame(&tone(1000.0, 1.0));
        for _ in 0..60 {
            meter.frame(&[0.0; WINDOW]);
        }
        assert_eq!(meter.frame(&[0.0; WINDOW]).levels, [0; BANDS]);
    }

    /// Demande que Spotify soit ouvert : `cargo test -- --ignored`.
    #[test]
    #[ignore]
    fn spotify_alone_can_be_heard() {
        let _ = unsafe { CoInitializeEx(None, COINIT_MULTITHREADED) };
        start(spotify_client().unwrap()).unwrap();
    }
}
