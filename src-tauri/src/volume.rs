//! Volume de Spotify, celui du mélangeur de Windows. Les contrôles multimédias n'en ont pas.
use crate::media;
use windows::{
    core::{Interface, Result},
    Win32::{
        Media::Audio::{
            eRender, AudioSessionStateActive, IAudioSessionControl2, IAudioSessionManager2, IMMDeviceEnumerator,
            ISimpleAudioVolume, MMDeviceEnumerator, DEVICE_STATE_ACTIVE,
        },
        System::Com::{CoCreateInstance, CoInitializeEx, CLSCTX_ALL, COINIT_MULTITHREADED},
    },
};

/// Réglages de volume de Spotify sur toutes les sorties audio, ceux qui jouent en premier.
fn sessions() -> Result<Vec<ISimpleAudioVolume>> {
    let spotify = media::spotify_processes();
    let mut found = vec![];
    unsafe {
        let _ = CoInitializeEx(None, COINIT_MULTITHREADED);
        let devices: IMMDeviceEnumerator = CoCreateInstance(&MMDeviceEnumerator, None, CLSCTX_ALL)?;
        let outputs = devices.EnumAudioEndpoints(eRender, DEVICE_STATE_ACTIVE)?;
        for i in 0..outputs.GetCount()? {
            // Une sortie débranchée à cet instant ne doit pas empêcher de régler les autres.
            let Ok(manager) = outputs.Item(i).and_then(|o| o.Activate::<IAudioSessionManager2>(CLSCTX_ALL, None)) else {
                continue;
            };
            let list = manager.GetSessionEnumerator()?;
            for j in 0..list.GetCount()? {
                let session: IAudioSessionControl2 = list.GetSession(j)?.cast()?;
                if session.GetProcessId().is_ok_and(|id| spotify.iter().any(|(spotify, _)| *spotify == id)) {
                    let playing = session.GetState()? == AudioSessionStateActive;
                    found.insert(if playing { 0 } else { found.len() }, session.cast()?);
                }
            }
        }
    }
    Ok(found)
}

/// De 0 à 1, ou `None` si Spotify n'a encore rien joué.
pub fn get() -> Result<Option<f32>> {
    let sessions = sessions()?;
    let Some(volume) = sessions.first() else { return Ok(None) };
    unsafe { Ok(Some(if volume.GetMute()?.as_bool() { 0.0 } else { volume.GetMasterVolume()? })) }
}

pub fn set(level: f32) -> Result<()> {
    for volume in sessions()? {
        unsafe {
            volume.SetMasterVolume(level.clamp(0.0, 1.0), std::ptr::null())?;
            // Rendu muet dans le mélangeur, Spotify le resterait malgré le nouveau niveau.
            volume.SetMute(false, std::ptr::null())?;
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Demande que Spotify ait joué. Remet le volume d'avant.
    #[test]
    #[ignore]
    fn the_volume_can_be_changed() {
        let before = get().unwrap().expect("Spotify n'a rien joué");
        let other = if before > 0.5 { before - 0.05 } else { before + 0.05 };
        set(other).unwrap();
        let after = get().unwrap().unwrap();
        set(before).unwrap();
        assert!((after - other).abs() < 0.001, "{after} au lieu de {other}");
    }
}
