# Budots

A minimalist black-and-green Spotify-inspired responsive music web app powered by the **Deezer API** (music database) and the **SoundCloud Embedded Player API** (`SC.Widget`).

## Features
- **Music Discovery & Playback**: Deezer charts, search, artists, albums, playlists, and genres paired with embedded SoundCloud `SC.Widget` playback.
- **Loop & A-B Section Loop**: Instant song looping (`Loop Off` / `Loop Queue` / `Loop Song`), custom A-B section loop markers, keyboard shortcuts (`L`, `Space`, `↑`/`↓` volume, `←`/`→` seek, `M` mute).
- **Budots Audio Studio**: 5-band Web Audio API Equalizer (`60 Hz – 14 kHz`) with presets (`Budots Bass`, `Club / EDM`, `Pop`, `Vocal`, `Acoustic`, `Late Night`), Bass Boost, live canvas visualizer, master volume slider with `%`, playback speed (`0.75× – 2×`), and Sleep Timer.
- **Customizable Appearance**: Accent color swatches + custom color picker, surface themes (`Pure Black`, `Forest Dark`, `Midnight`, `Charcoal`), row density, corner radius, ambient glow, and text scale.
- **Offline Downloads & Playlists**: Save tracks to browser IndexedDB for offline playback, export `.mp3` files, and manage custom playlists.
- **Installable App**: Full PWA (`manifest.json` + Service Worker) and downloadable iOS Web Clip profile (`Budots.mobileconfig`).

## Quick Start

```bash
node server.js
```

Open `http://localhost:3000` (or open `public/index.html` with VS Code Live Server).

- **Username:** `wakengwapo`
- **Password:** `waken123`
