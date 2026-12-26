<div align="center">

<img src="icon.svg" width="110" alt="Ekko logo" />

# Ekko

**Your music has something to say. Put it on your screen.**

Live lyrics for Spotify on Windows, lighting up word by word as they are sung.

</div>

---

Press play in Spotify. That's the whole tutorial.

Ekko spots the song, finds the lyrics and floats them over your desktop, right on the beat. Work, browse or pretend to work: the words follow the music, and your clicks go straight through them to the window underneath.

No account. No API key. No excuse for singing the wrong words.

## 🎤 Pick your mood

Five ways to bring a line to life:

| Style | What happens |
|---|---|
| **Karaoke** | The line being sung takes the stage, every word bounces on cue, and the next line waits in the wings. |
| **3D drift** | Words materialize on a gently swaying plane, then float up, blur and evaporate. You choose the tilt, from 0 to 45°. |
| **Big wall** | Huge capitals slam in letter by letter and shake a wall that keeps on climbing. Subtle? Absolutely not. |
| **Focus** | Everything is a blur, until each word snaps into focus the moment it is sung. |
| **Messages** | The song turns into a chat, with lines answering each other in bubbles. |

## 💿 Turn the cover into the show

Switch to **Album cover** and the artwork becomes a mini player:

- **Everything at hand:** play, pause, skip, jump 10 seconds, drag the progress bar, set the volume.
- **A visualizer that listens:** bars, waveform, rings, cover pulse, glow or particles, all driven by the actual sound of Spotify.
- **Lyrics where you want them:** below the cover, right on top of it, or nowhere at all.
- **The full text, one click away:** scroll through the song and click any line to jump straight to it. Add a French or English translation under each line if you like.

And when nobody is singing? Little notes keep the seat warm.

## 🌙 Go full screen

Turn your monitor into the best-looking clock in the room: time, date and the line being sung, on a calm black background. Click the cover in the corner and it takes over the screen, visualizer included.

Colors come from the album art, lyrics scale from 60 to 160%, and the controls slip away as soon as your mouse stops moving.

| Key | Action |
|---|---|
| `Space` | Play or pause |
| `←` `→` | Back or forward 10 seconds |
| `↑` `↓` | Volume |
| `+` `-` | Lyrics 0.1 s earlier or later |
| `Esc` | Back to the real world |

## 🖱️ Make it yours

- **Move it:** drag it anywhere on the screen.
- **Resize it:** pull an edge or a corner.
- **Lock it:** every click passes through, buttons included. Perfect once you have found the right spot.
- **Command it:** the icon next to the clock shows, hides, locks, restyles or quits Ekko.
- **Translate it:** the FR / EN button in the settings switches the whole app.

## 🚀 Get Ekko

You need Windows 10 or 11 and the Spotify desktop app.

Check the [Releases page](../../releases) for a ready-made installer. Nothing there yet? [Build your own](#-under-the-hood), it only takes a few commands.

The installer is not signed, so Windows may raise an eyebrow. Choose **More info**, then **Run anyway**.

## 🔒 What leaves your PC

Ekko has no server and no account. It only asks a few public services for what it needs:

| Service | What it receives | Why |
|---|---|---|
| [LRCLIB](https://lrclib.net) | Title, artist, album, duration | To find the lyrics |
| [Deezer](https://developers.deezer.com) | Title and first artist | To get a larger cover |
| [MyMemory](https://mymemory.translated.net) | The lyrics, only when you display their translation | To translate them |

The visualizer listens to Spotify only, and never records or sends anything. On older versions of Windows 10 that cannot isolate a single app, it listens to all the sound of the PC instead.

Settings live in `%APPDATA%\dev.myverse.desktop\settings.json` and the cache in `%LOCALAPPDATA%\dev.myverse.desktop`. That folder still carries Ekko's former name, MyVerse: renaming it would wipe everyone's settings.

## 🎭 The honest part

- Some songs have no word-by-word timing. Ekko then estimates it from the syllables, and says so in the settings.
- When Spotify plays a music video, Ekko looks for lyrics timed to the video. They don't always exist.
- Free translation is limited to about 5,000 characters a day, roughly 3 to 5 songs. Each translation is saved, so replays are free.
- A game in exclusive full screen can hide the lyrics.
- The volume control is the one in the Windows mixer. It works on top of Spotify's own slider and does not move it.
- Dragging from the lyrics moves the lyrics, not the window underneath.

## 🔧 Under the hood

Built with [Tauri 2](https://tauri.app), Rust and TypeScript. You need Node 24, stable Rust and the Visual Studio C++ Build Tools.

```sh
npm install
npm run tauri dev      # run it
npm run tauri build    # program and installer
```

The installer lands in `src-tauri/target/release/bundle/nsis/`.

```sh
npm test                                                       # clock, lyrics, palette, translation
cargo test --manifest-path src-tauri/Cargo.toml                # Rust side
cargo test --manifest-path src-tauri/Cargo.toml -- --ignored   # online services, and Spotify playing
```

<details>
<summary><b>Where things live</b></summary>

| File | Role |
|---|---|
| `src-tauri/src/media.rs` | Reads and controls Spotify through the Windows media controls |
| `src-tauri/src/lookup.rs` | Lyrics, cover and cache |
| `src-tauri/src/audio.rs` | Spotify's sound, split into bands and beats for the visualizer |
| `src-tauri/src/volume.rs` | Spotify's volume in the Windows mixer |
| `src-tauri/src/drag.rs` | Moving the display and pressing its buttons with the mouse |
| `src-tauri/src/windows_ui.rs` | One window per screen, full screen and tray icon |
| `src/live.ts` | Follows the song, shared by `overlay.ts` and `full.ts` (full screen) |
| `src/translate.ts` | Lyrics translation |
| `src/clock.ts` | Smooth position between two readings |
| `src/lyrics.ts` | Lyrics formats and estimated timing |
| `src/visualizer.ts` | Visualizer drawings |
| `src/i18n.ts` | English texts; the tray menu keeps its own in `windows_ui.rs` |
| `src/styles.ts` | Animations |

**Adding an animation:** extend `Words` and register it in `EFFECTS`, in `Effect` (`api.ts` and `settings.rs`), in `index.html` and in the tray menu (`windows_ui.rs`).

**Releasing a version:** raise `version` in `src-tauri/tauri.conf.json`, run `npm run tauri build`, then run the new installer. It replaces the installed version and keeps the settings.

Code comments are in French.

</details>

---

Ekko is a personal project, not affiliated with Spotify, Deezer, LRCLIB or MyMemory. Lyrics remain protected by copyright: distributing them publicly would require licenses.
