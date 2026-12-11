# AGENTS.md

Notes for coding agents working on this repo. Read [README.md](README.md) first for what the demo is.

## Setup

- `npm install`, then `npm start` creates or updates the desktop `Cinema Seat.lnk`
  with `assets/app-icon.ico` and launches the Electron host. `npm run dev` skips the
  shortcut update. `npm test` covers the snapshot/roster bridge without launching Electron.
  `npm run smoke` verifies the B站 WebView attaches, plays, pauses,
  mutes and seeks, and writes
  `%TEMP%/cinema-seat-smoke.png`.
- The renderer is still plain HTML, CSS and ES modules. `main.mjs` serves it over a local
  range-capable HTTP server. Three.js r186, CSS3DRenderer and GSAP are vendored in `js/lib/`.
- `videos.json` is the B站 video catalog. Optional `keywords` entries disambiguate
  same-title works and travel through the playback snapshot to the AI context. Optional
  `lightsOnTime` entries raise the house lights for the rest of that video. Keep B站
  authentication, video commands and cinema audio in `preload.cjs`; quality is executed by
  `main.mjs` and the HUD talks to `js/player.js`.
- `main.mjs` watches the active `videos.json` and pushes validated configuration updates to
  `js/player.js`; current playback is preserved when its BVID/page still exists. The guest
  `edge` event automatically advances through the flattened playlist.
- Playback state is persisted in `playback-state.json` under the app user-data directory.
  Startup restores the last BVID/page and position with autoplay disabled. If no state exists,
  no default video is loaded until the user presses play or selects an entry.

## Map

| Path                 | What it is |
| -------------------- | ---------- |
| `js/layout.js`       | The room in metres: screen, rows, seats (position, number, arc angle), taken seats (seeded), best-seat region and eye heights. Everything else reads from here. |
| `js/light.js`        | The lighting every material uses (`lit`, `lightAt`): the film's 8x3 light patches and the house lights (`houseDim`). |
| `js/room.js`         | Floor, stadium steps, aisle steps and their LEDs, stage, walls with sconces, ceiling lights, screen, doors, exit signs, projection booth and beam. |
| `js/seats.js`        | Instanced seats (backs, cushions, armrests), folding cushions, hover/taken states, picking boxes. |
| `js/film.js`         | The video, its texture, the poster, and sampling each frame into the light patches. |
| `js/rig.js`          | The camera: flights between the overview and seats, head turn, drag to look and tilt. |
| `js/map.js`          | The SVG seat map. |
| `js/preview.js`      | "View from this seat": renders the room from a seat into a texture, drawn into the map's preview window in the final pass. |
| `js/audio.js`        | The film's sound from two speakers at the screen, placed in 3D, plus a small room echo. |
| `js/gyro.js`         | Tilt to look around on phones. |
| `js/audience.js`     | Real platform viewers in randomly assigned seats, with head-top `[抖]/[B]` username labels. Heads stay at most 1.2 m above their floor; don't raise the head. |
| `js/audience-directory.js` | Pure viewer identity/prefix, tiered seat priority and random-free-seat helpers used by the live audience roster. |
| `js/app.js`          | Start-up and the battery preloader's steps, render loop, pointer handling, fixed player dock and progress UI. |
| `js/player.js` | Config loading, B站 WebView surface and the HUD-facing playback API. |
| `preload.cjs` | Sandboxed B站 guest preload: hides player UI, controls the real `<video>` and runs the HRTF cinema-audio graph. |
| `main.mjs` | Electron window, B站 session policy and range-capable local static server. |
| `electron/cinema-snapshot-server.mjs` | `127.0.0.1:5195` snapshot API plus token-gated fixed playback commands for the AI backend. |
| `electron/cinema-snapshot-runtime.mjs` | Prefers 5195, falls back to an ephemeral port, writes snapshot/control discovery, and reports startup status to the UI. |
| `electron/cinema-live-client.mjs` | Reconnecting local backend WebSocket plus audience-roster reconciliation. |
| `css/base.css`       | All styles: frame, seat panel, dock, controls line, small-screen sheet. |
| `videos.json` | Enabled B站 video catalog and default selection. |
| `assets/`            | `charge.mp4` (our 55s cut of Charge, 1280x536) and `charge-poster.jpg`. |

## How it works

- Units are metres. x to the right, y up, z from the screen (z = 0) to the back. Rows are arcs around `ARC_CENTER_Z`; a seat's place on its row is its arc length `s`.
- Materials are `MeshBasicNodeMaterial`s whose colour is `albedo × lightAt(position, normal)`. There are no three.js lights. A new surface in the room should use `lit()` so the film and house lights reach it.
- The camera is `rig.position` plus `rig.direction`, with offsets added in `rig.update`: pointer head turn (seated only), drag and tilt. Moves are `rig.flyTo(seat)`: one cubic curve lifted over the seat backs, the gaze held on the screen. With reduced motion, moves crossfade instead.
- The preview window is drawn into the rendered scene only while a seat preview is active. Its composite pipeline is warmed once behind the loader. The HTML element is just an empty frame; keep it free of `backdrop-filter`, or the preview gets blurred.
- Seat previews temporarily use a 320x180 video frame sampled by the guest at about 6 FPS.
  Capture starts on pointer-over and stops on pointer-leave; the main WebGL screen stays hidden.
- In Electron, the WebGL screen is hidden and a CSS3D surface at the same screen transform
  hosts the B站 WebView. The guest preload removes all player chrome; HUD commands must go
  through `window.cinemaPlayer`, never by attaching controls to the guest page. The CSS3D
  transform is recomputed only after camera, FOV, or viewport changes.
- Between already-initialized videos, the CSS3D screen shows a static black `下一场` card
  with the next full title until `frameReady`; avoid spinner or progress UI there. The host
  WebView uses both opacity and visibility hiding, and the guest body stays hidden until its
  video has valid dimensions.
- The guest preload samples the B站 video into an 8x3 RGB grid at up to 12.5 FPS and sends the
  tiny numeric grid to the renderer. `Film` turns it into the same light patches used by
  `charge.mp4`. A low-rate `capturePage()` path remains only as a fallback. Page mutations
  debounce video discovery by 250 ms; the 1.2 s interval remains the fallback.
- CinemaSeat prefers `5195` for film/audience state and falls back to an ephemeral port when
  it is occupied. The actual URL is written to `%TEMP%\cinema-seat\snapshot.json` for the AI
  backend, and a startup toast reports the fallback or failure. The reverse bridge is a local
  WebSocket from Electron main to `/ws/console`; the renderer only consumes normalized
  enter/leave/sync events through `renderer-preload.cjs`.
- Backend viewer presence uses a 10-minute activity lease renewed by chat, gifts, likes and
  other live events. CinemaSeat syncs immediately when those events arrive, so an expired
  viewer who becomes active again gets a new random seat while capacity is available.
- `LIVECHAT_RECEIVED` creates a five-second CanvasTexture speech bubble above the matching
  person. Bubble top stays below `SCREEN.bottom`; chat content is bounded and rendered in at
  most three lines.
- Audience labels only recompute while the camera/viewport changes or a person/bubble marks
  the label view dirty. A chat from an existing seated viewer shows immediately; a viewer
  without a seat stays queued until roster sync assigns one, then shows after the 320 ms
  placement delay.
- `mock` chat creates a transient `[模拟]` person instead of a roster viewer. The person and
  seat are removed when the bubble expires and never enter the AI audience snapshot.
- Seat allocation is tiered rather than globally random: middle-front central seats first,
  middle-front sides second, then rear-center, with the final rows' side seats last.
- The auditorium has no scripted NPC occupants. Every person corresponds to a current
  Douyin/Bilibili viewer, receives a random free seat and keeps it until leave/platform
  reset. `TAKEN` is runtime-only. Occupied seats keep the same fabric colour; only the
  cushion folds down and the head-top `[抖]/[B]` username label appears. The SVG seat map
  returns to the original grey `is-taken` state; only the 3D fabric colour stays unchanged.
- `app.js` sends the current cinema camera position/forward/up vectors to `js/player.js` at
  up to 20 Hz. `preload.cjs` applies them to the WebAudio listener while the two screen
  speakers use HRTF, inverse-distance panning and the original room convolution.
- Quality labels are derived from the real video resolution/QN, never a hard-coded default.
  `preload.cjs` follows Anchor TV's proven flow: after video ready it waits for the quality
  menu, clicks the preferred tier directly, and reports both QN and decoded dimensions.
  `main.mjs` remains the fallback `player.requestQuality`/menu path. `js/player.js` persists
  the preferred quality (1080P by default) and only marks a switch confirmed when
  `videoWidth/videoHeight` reach that tier. Restricted options open the shared B站 login
  window; after login the guest reloads in place, resumes the saved position, and retries.
- The fixed `.player-shell` groups the seek bar and dock. Escape toggles its `is-hidden`
  state; there are no other global shortcuts. The volume button opens its slider on the first
  click and toggles mute on subsequent clicks while it stays visible. Button mute displays a
  0% slider and restores the previous volume on unmute; a manually zeroed slider restores to
  65%. Quality and volume controls use local popovers and are wired through
  `window.cinemaPlayer`. Previous/next and the right-aligned playlist operate on the flattened
  `videos.json` source list through `BilibiliPlayer.select`.
- Seat rows use numeric labels 1–12 and display as `1排1座` with no separator inside the
  seat identifier. Within a row, numbering increases left-to-right from the audience looking
  at the screen. Space keydown/keyup inside the player shell must not activate a focused button.
- `main.mjs` owns Electron keyboard handling so shortcuts also work while the B站 WebView
  has focus: `Ctrl+H` and arrows for seek/volume. Player buttons and range controls intentionally
  suppress focus outlines. The production window maximizes before it is shown.
- `Ctrl+Y` toggles the configured `curtain` clip path on the CSS3D screen surface, revealing
  the black screen backing without moving the video. Unconfigured videos start closed and use
  a temporary top 10% curtain only when `Ctrl+Y` opens one.

## Style

- Two-space indentation, single quotes, semicolons, trailing commas.
- Comments say what something is or why, in plain words. No italics in anything visible.
- Electron is the only runtime dependency. Do not add build tooling unless the renderer
  workflow actually needs it.

## Ask before changing

- The film, its cut and the credits.
- The `<title>`, meta, frame links and tags (`#three.js #webgpu #tsl`).
- The room's proportions (screen size and height, first-row distance).
