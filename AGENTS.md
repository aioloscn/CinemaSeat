# AGENTS.md

Notes for coding agents working on this repo. Read [README.md](README.md) first for what the demo is.

## Setup

- `npm install`, then `npm start` creates or updates the desktop `Cinema Seat.lnk`
  with `assets/app-icon.ico` and launches the Electron host. `npm run dev` skips the
  shortcut update. `npm run smoke` verifies the B站 WebView attaches, plays, pauses,
  mutes and seeks, and writes
  `%TEMP%/cinema-seat-smoke.png`.
- The renderer is still plain HTML, CSS and ES modules. `main.mjs` serves it over a local
  range-capable HTTP server. Three.js r186, CSS3DRenderer and GSAP are vendored in `js/lib/`.
- `videos.json` is the B站 video catalog. Keep B站 authentication, video commands and
  cinema audio in `preload.cjs`; quality is executed by `main.mjs` and the HUD talks to
  `js/player.js`.
- `main.mjs` watches the active `videos.json` and pushes validated configuration updates to
  `js/player.js`; current playback is preserved when its BVID/page still exists. The guest
  `edge` event automatically advances through the flattened playlist.
- Playback state is persisted in `playback-state.json` under the app user-data directory.
  Startup restores the last BVID/page and position with autoplay disabled.

## Map

| Path                 | What it is |
| -------------------- | ---------- |
| `js/layout.js`       | The room in metres: screen, rows, seats (position, number, arc angle), taken seats (seeded), best-seat region and eye heights. Everything else reads from here. |
| `js/light.js`        | The lighting every material uses (`lit`, `lightAt`): the film's 8x3 light patches, the house lights (`houseDim`) and the 4D strobes (`strobe`). |
| `js/room.js`         | Floor, stadium steps, aisle steps and their LEDs, stage, walls with sconces, ceiling lights, screen, doors, exit signs, projection booth and beam. |
| `js/seats.js`        | Instanced seats (backs, cushions, armrests), folding cushions, hover/taken states, picking boxes. |
| `js/film.js`         | The video, its texture, the poster, and sampling each frame into the light patches. |
| `js/rig.js`          | The camera: flights between the overview and seats, head turn, drag to look, tilt, 4D rumble and sway. |
| `js/map.js`          | The SVG seat map. |
| `js/preview.js`      | "View from this seat": renders the room from a seat into a texture, drawn into the map's preview window in the final pass. |
| `js/effects.js`      | 4D particles (fog, smoke, drizzle, embers, spark bursts) and strobe flashes, all on the GPU. |
| `js/cues.js`         | The 4D track: spans and events in seconds of `assets/charge.mp4`. |
| `js/audio.js`        | The film's sound from two speakers at the screen, placed in 3D, plus a small room echo. |
| `js/gyro.js`         | Tilt to look around on phones. |
| `js/audience.js`     | People in the taken seats (decoration). Heads stay at most 1.2 m above their floor, so they never cross a sightline to the screen; don't raise that. |
| `js/app.js`          | Start-up and the battery preloader's steps, render loop, pointer handling, fixed player dock and progress UI. |
| `js/player.js` | Config loading, B站 WebView surface and the HUD-facing playback API. |
| `preload.cjs` | Sandboxed B站 guest preload: hides player UI, controls the real `<video>` and runs the HRTF cinema-audio graph. |
| `main.mjs` | Electron window, B站 session policy and range-capable local static server. |
| `css/base.css`       | All styles: frame, seat panel, dock, controls line, small-screen sheet. |
| `videos.json` | Enabled B站 video catalog and default selection. |
| `assets/`            | `charge.mp4` (our 55s cut of Charge, 1280x536) and `charge-poster.jpg`. |

## How it works

- Units are metres. x to the right, y up, z from the screen (z = 0) to the back. Rows are arcs around `ARC_CENTER_Z`; a seat's place on its row is its arc length `s`.
- Materials are `MeshBasicNodeMaterial`s whose colour is `albedo × lightAt(position, normal)`. There are no three.js lights. A new surface in the room should use `lit()` so the film and the strobes reach it.
- The camera is `rig.position` plus `rig.direction`, with offsets added in `rig.update`: pointer head turn (seated only), drag, tilt, rumble, sway. Moves are `rig.flyTo(seat)`: one cubic curve lifted over the seat backs, the gaze held on the screen. With reduced motion, moves crossfade instead.
- The 4D track only sets levels (`effects.set`) and fires events (flash, jolt, burst). Particle positions are functions of a per-particle seed and time in TSL; viewer-centred effects wrap into a box around the camera (`aroundCamera`). Effects that are off aren't drawn.
- The final pass is `preview.composite(scene + bloom)`. The preview window in the HTML is just an empty frame; keep it free of `backdrop-filter`, or the preview gets blurred.
- In Electron, the WebGL screen is hidden and a CSS3D surface at the same screen transform
  hosts the B站 WebView. The guest preload removes all player chrome; HUD commands must go
  through `window.cinemaPlayer`, never by attaching controls to the guest page.
- While the guest WebView exists, `main.mjs` subscribes to presentation frames, throttles them
  to 15 FPS and sends 64x27 thumbnails to the renderer. `Film.sample()` turns them into the
  same 8x3 light patches used by `charge.mp4`. This is independent of the 4D button, which
  continues to control only the original effects layer.
- `app.js` sends the current cinema camera position/forward/up vectors to `js/player.js` at
  up to 20 Hz. `preload.cjs` applies them to the WebAudio listener while the two screen
  speakers use HRTF, inverse-distance panning and the original room convolution.
- Quality labels are derived from the real video resolution/QN, never a hard-coded default.
  `preload.cjs` only reports quality options and the current QN. `main.mjs` applies the
  anchor-tv-compatible `player.requestQuality`/menu path and `js/player.js` owns pending,
  confirmed and failed state. Restricted options open the shared B站 login window; after
  login the guest reloads in place, resumes the saved position, and retries the target QN.
- The fixed `.player-shell` groups the seek bar and dock. Escape toggles its `is-hidden`
  state; there are no other global shortcuts. Quality and volume controls use local
  popovers and are wired through `window.cinemaPlayer`. Previous/next and the right-aligned
  playlist operate on the flattened `videos.json` source list through `BilibiliPlayer.select`.
- Seat rows use numeric labels 1–12. Within a row, numbering increases left-to-right from
  the audience looking at the screen. Space keydown/keyup inside the player shell must not
  activate a focused button.
- `main.mjs` owns Electron keyboard handling so shortcuts also work while the B站 WebView
  has focus: `Ctrl+H`, arrows for seek/volume. Player buttons and range controls intentionally
  suppress focus outlines. The production window maximizes before it is shown.
- `Ctrl+Y` toggles the `has-curtain` class on the CSS3D screen surface, clipping the top 9%
  of the WebView to reveal the black screen backing without moving the video.

## Style

- Two-space indentation, single quotes, semicolons, trailing commas.
- Comments say what something is or why, in plain words. No italics in anything visible.
- Electron is the only runtime dependency. Do not add build tooling unless the renderer
  workflow actually needs it.

## Ask before changing

- The film, its cut and the credits.
- The `<title>`, meta, frame links and tags (`#three.js #webgpu #tsl`).
- The room's proportions (screen size and height, first-row distance), and the 4D cue times.
