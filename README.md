# Cinema Seat Preview

Pick a seat in a 3D cinema, fly to it and watch the film from there. The film lights the room as it plays. Built with three.js, its WebGPU renderer and TSL (it falls back to WebGL 2 where WebGPU isn't available).

A new take on the 2016 [Cinema Seat Preview Experiment](https://github.com/codrops/SeatPreview), which was made with CSS 3D transforms.

[Demo](https://tympanus.net/Demos/CinemaSeatPreview/)

## What's in it

- A cinema at real proportions: a curved widescreen 12 m wide, 12 stadium rows, the first one about as far from the screen as the screen is wide.
- The film lights the room: each frame is split into 8x3 patches that light every surface like small area lights.
- Fly to any seat by clicking it in the room or on the seat map. Hovering a seat on the map shows the live view from it.
- The best viewing area is marked; seats are filled by real Douyin/Bilibili viewers when the AI anchor console is running.
- Sound from the screen, placed in 3D, so you hear it from where you sit.
- An audience in the taken seats, lit by the film, plus an optional NPC test audience toggled with `Ctrl+N`. Nobody's head reaches a sightline to the screen, from any seat.
- A preloader taken from the film's first shot: a battery charging from 2% as the demo loads.
- Tilt your phone to look around.
- A fixed bottom player with previous/next, play/pause, seek bar, source-aware quality,
  volume and a playlist popover.

## Controls

- Click a seat (in the room or on the map) to fly there. Drag to look around.
- Arrow keys: jump into a seat, then move seat by seat (left and right) or row by row (up and down).
- Stand up returns to a natural view that frames the two ceiling-light rows directly above the screen.
- Use the bottom player for playback, seeking, quality and volume. Esc slides the player and seek bar out of view or back in.
- Click the volume button to open its slider, then click it again to mute. The slider shows 0%
  while muted; clicking again restores the previous audible volume and slider position. If the
  slider was dragged to 0 manually, unmuting restores it to 65%.
- Space pauses or resumes playback, including while the B站 WebView has focus.
- Playback volume and mute state persist across restarts and video changes.
- Rows are numbered 1–12 from the screen outwards; seats in each row are numbered left-to-right from the audience view.
- Space is ignored while a player control has keyboard focus, so it never re-triggers the last clicked button.
- Electron opens maximized. `Ctrl+H` toggles native fullscreen, left/right seek by 5 seconds,
  and up/down adjust volume by 10% without showing a player-side volume overlay.
- `Ctrl+Y` closes or opens the black curtain shape configured for the current video. While
  it is open, `Ctrl+Up` shortens the top curtain by 1%, and `Ctrl+Down` extends it by 1%.
- `Ctrl+N` toggles the optional NPC test audience.
- `Ctrl+Shift+L` starts or stops local English vocabulary recognition for the current video.
  It only works when the current catalog entry has `englishLearning: true`; switching to an
  entry without that flag automatically turns recognition off.
- On the map, Tab in, then use the arrow keys and Enter.

## Installation

The desktop player runs as an Electron app so B站 pages can be loaded in a sandboxed
`webview`. The preload hides the B站 player chrome and exposes a narrow playback command
channel, leaving the big screen as video only.

```powershell
npm install
npm start
```

`npm start` 会创建或更新桌面 `Cinema Seat.lnk`，使用应用图标，然后启动播放器。
`npm run shortcut` 同样会创建或更新快捷方式；`npm run dev` 只启动开发窗口。
`npm run smoke:local` 会实际加载配置中的第一部本地视频并校验 1080P、起点播放和采光，
截图写入 `%TEMP%\cinema-seat-local-smoke.png`。

Video sources are read from `videos.json`. It supports flat B站 video entries, Bangumi
`/bangumi/play/ss…` or `/bangumi/play/ep…` pages, and `items` lists with `page`, `start` and
`end`, matching the existing B站 video catalog shape.
An optional `keywords` field can hold same-title disambiguation terms as an array (or a
comma-separated string); collection-level keywords are inherited by every item. The AI
anchor bridge receives the current entry's keywords with the playback snapshot.
An optional `curtain` object defines full top/bottom coverage and optional corner rectangles.
For example, `"curtain": {"top":10,"bottom":2.5,"bottomLeft":{"width":18,"height":12}}`.
All values are percentages and may be decimal numbers. Corner widths and heights are
percentages of the screen. Collection items inherit the whole object. A video with no
configured curtain starts with no black coverage. Pressing `Ctrl+Y` on such a video opens a
temporary 10% top curtain; configured videos use their configured shape.
An optional `lightsOnTime` field raises the house lights when the video reaches that media
time and keeps them on for the rest of that entry, for example `"lightsOnTime": "1:52:00"`.
It uses the same timeline as `start` and `end` and is inherited by collection items.
An optional `volume` percentage (0–100) applies a built-in source attenuation without
changing the persisted cinema volume shown in the HUD. Set it at the catalog root as a
default, or on a source/item to override it: UI 90% with source volume 80 outputs 72%.
Local MP4 collections use `"platform": "local"` and a filesystem `path` on each item.
They are streamed by the local range server, skip the B站 login and quality flow, and report
their native 1080P picture directly in the HUD.
A multi-part B站 video can set `"allPages": true` to turn every `pages[]` entry of that BV
into a playlist item. This lets one catalog object represent a whole season when its BV
contains every episode, instead of listing each `page` by hand. The object's `sort` becomes
the first page's sort value, and later pages increment from it. Explicit `items` with the
same `page` can still override the generated title, sort, start or end.
Editing and saving `videos.json` updates the running playlist without restarting playback.
In a packaged build, place the editable file beside the application executable; if that
location is not writable, the app falls back to its user-data directory.
The desktop-only playback surface keeps the original `assets/charge.mp4` demo intact.
External screen lighting is sampled inside the guest WebView at up to 12.5 FPS as an 8x3
RGB grid, so wall/seat reflections react to the picture without reading back full video frames.
The room renders at 20 FPS while idle and 60 FPS while the camera or a preview is moving; the
WebView video keeps its own frame rate.
Hovering a seat map entry starts a preview-only 320x180 video capture at about 6 FPS. The
captured frame is mapped onto the preview room's screen; capture stops when the pointer leaves.
When switching after a video has already loaded, the screen shows a static black `下一场`
card with the next title until the new video is ready. The host WebView and guest page stay
hidden until a valid video frame exists, so the B站 page itself is never revealed.

## AI anchor bridge

CinemaSeat stays optional and independent from the AI backend. It prefers the read-only
snapshot at `http://127.0.0.1:5195/api/cinema/snapshot`; the AI backend pulls it on demand
and injects the current film, progress and cinema audience as optional live context. Set
`CINEMA_SEAT_SNAPSHOT_PORT` to override the preferred port.

If the preferred port is already in use, CinemaSeat starts the snapshot on a random free
port, writes `%TEMP%\cinema-seat\snapshot.json`, and shows a visible startup notice with the
new port. The AI backend reads that discovery file and follows the fallback port. Set
`CINEMA_SEAT_DISCOVERY_FILE` to override the announcement path.

The Electron main process also connects to `ws://127.0.0.1:8088/ws/console?client=cinema-seat`.
`VIEWER_ENTERED` assigns a random free seat, while `VIEWER_LEFT`, platform disconnect/live-off
events and periodic roster reconciliation remove the viewer. Usernames are rendered above the
avatar without platform prefixes. Occupied seats restore the grey state in the SVG seat map;
the 3D seat fabric itself does not change colour.

The backend keeps a 10-minute activity lease per viewer. Chat, gifts, likes and other valid
live events renew the lease; inactivity removes the viewer and frees the seat. If that viewer
appears again later, CinemaSeat reconciles immediately and assigns a new random free seat.

`LIVECHAT_RECEIVED` is also rendered as a short speech bubble above the matching seated
viewer for about five seconds. Bubbles are capped below the bottom of the cinema screen.
Audience allocation is tiered: middle-front central seats are used first, then middle-front
sides, then rear-central seats; the final rows' side seats remain empty until everything else
is occupied. When the NPC test audience is enabled, the first eight rows fill with NPCs and
the final four rows receive eight NPCs each. NPCs never enter the AI audience snapshot.

When no real platform is live, mock console messages can be used to test the effect. A mock
viewer is transient: CinemaSeat shows the username and bubble, then removes both the person
and seat after the bubble disappears. Mock viewers are not added to the 10-minute audience
roster or the AI snapshot.

Start the AI backend first for live seats, then run CinemaSeat. If the backend is stopped,
the real audience remains empty while CinemaSeat reconnects in the
background. The bridge can be overridden with `CINEMA_SEAT_BACKEND_WS_URL`.

CinemaSeat also writes its token-gated local control URL into the same discovery file:
`controlUrl` and `controlToken`. The AI backend may send only `PAUSE`, `RESUME`, `NEXT`,
`PREVIOUS`, `SET_VOLUME`, `ADJUST_VOLUME` and `PLAY_TITLE` to that URL. Relative volume is
applied to the persisted user volume, not the catalog's built-in attenuation. Title playback
resolves against the active `videos.json`; ambiguous titles return candidates without changing
the current video.

Bilibili audio is routed through the guest preload into the same cinema-style graph as the
local demo. It keeps a 55% original stereo bed, adds 60% HRTF direct sound from virtual
speakers at `±6 m`, geometry-based early reflections at 65%, distance-dependent air
absorption, and a seat-aware convolution reverb at 80%. Seat flights move the HRTF and
reflection paths continuously, while the room profile crossfades after the listener settles.
A 220 Hz low shelf and fixed loudness compensation add body without making the whole signal
louder.
Before those cinema effects, an optional local English recognizer receives eight-second
mono chunks with a short overlap. The raw tap is intentionally taken before HRTF, room
reflections and volume attenuation, so muted or spatially mixed playback still produces a
clean signal for speech recognition.
The quality control reports the actual decoded resolution, not only Bilibili's selected QN.
The preferred quality defaults to 1080P and is persisted with playback state; after a logged-in
video becomes ready, the guest bridge waits for the quality menu and applies the preference.
A switch is confirmed only after `<video>.videoWidth/videoHeight` reach the requested tier.
Logged-out sessions show the actual low quality and mark restricted higher qualities with a
login badge.
When a video reaches its configured end, playback automatically advances to the next entry.
If a source cannot load, exposes a fatal media error or makes no playback progress, CinemaSeat
also advances automatically. It retries a complete playlist with backoff when every source is
unavailable, so unattended playback never remains parked on a broken entry.
On launch the app restores the last video and position in a paused state; it never starts
playing until the play button is pressed. With no saved playback state, the screen stays
black and the default catalog entry is not loaded until the user presses play or selects it.

For a browser-only preview of the original demo, serve the directory with a static server
that supports range requests, for example `npx serve .`.

## Local English vocabulary

When the local Whisper model and runtime are present, CinemaSeat transcribes English film
dialogue after `Ctrl+Shift+L` is pressed. Matching CET-4, CET-6, IELTS and TOEFL words or phrases
appear above the player in five fixed slots. Each card stays in its slot for eleven seconds.
New cards use the next free slot, existing cards do not move, and cues are skipped while all
five slots are occupied. Empty slots are invisible.
Displayed words enter a ten-minute in-memory cooldown and are not shown again during that
window. When the player is hidden with Escape, an enabled learning display remains visible
and moves down to the former bottom edge of the player. The matcher maps inflected forms back
to their dictionary headword, for example `committed` to `commit`, and checks curated
multi-word phrases before individual words. Entries ranked among roughly the 2,200 most
common contemporary words are skipped, while phrases remain eligible.

Expected local files:

```text
.local\models\whisper\ggml-distil-small.en.bin
.local\models\whisper\ggml-silero-v5.1.2.bin
.local\bin\whisper\Release\whisper-server.exe
.local\models\qwen3.5-4b\Qwen3.5-4B-Q4_K_M.gguf
.local\bin\llama.cpp\llama-server.exe
```

`.local/` is ignored by Git. Models, runtimes, generated learning data, Electron playback
state and the B站 login/WebView profile stay inside the project checkout, so deleting the
project also removes these large local assets.

The default model is the English-only Distil-Whisper `small.en` GGML file and the runtime is
the official x64 OpenBLAS build. Recognition starts disabled; after `Ctrl+Shift+L`, the
server starts lazily on the first complete audio chunk and stays loaded while CinemaSeat is
running. No model inference or vocabulary lookup uses the network.
Whisper runs with Silero VAD so music, studio idents and silent openings do not reach the
English-only recognizer as dialogue. Segments with low speech probability, weak log
probability or fewer than two recognized words are also discarded.

`englishLearning` is an opt-in boolean on a `videos.json` entry. Collection values are
inherited by their items and can be overridden per item. Entries without the flag keep the
learning shortcut disabled and cannot consume model resources accidentally.

When Qwen3.5-4B and `llama-server.exe` are available, the first roughly two minutes of
accepted dialogue are also sent as one batch to Qwen. It selects movie-specific words and
phrases, estimates their exam categories, supplies IPA and concise Chinese definitions. Every
term is checked against the original transcript before use; terms containing ellipses,
missing from the dialogue or failing the JSON schema are discarded. Later batches run about
every three minutes. Existing ECDICT exam tags and phonetics take precedence over Qwen's
estimates. Qwen output is always classified as CET-4, CET-6, IELTS or TOEFL; MOVIE is not a
display category.

Generated movie vocabularies are stored under `.local\learning\movies\`, keyed by title,
keywords and episode identity. Cross-film entries are recorded in
`.local\learning\personal-vocabulary.json`. Qwen is loaded only when a vocabulary batch is
ready, and its server stops when recognition is disabled or CinemaSeat exits.

The paths can be overridden with `CINEMA_SEAT_WHISPER_MODEL` and
`CINEMA_SEAT_WHISPER_SERVER`; `CINEMA_SEAT_WHISPER_VAD_MODEL` overrides the VAD path. Set
`CINEMA_SEAT_LEARNING_ENABLED=0` to disable capture and inference without removing the files.

Qwen paths can be overridden with `CINEMA_SEAT_QWEN_MODEL`, `CINEMA_SEAT_QWEN_SERVER` and
`CINEMA_SEAT_LEARNING_DATA`. Set `CINEMA_SEAT_QWEN_ENABLED=0` to keep Whisper vocabulary
recognition without running the dynamic movie lexicon.

`data/exam-vocabulary.json` is generated from MIT-licensed
[ECDICT](https://github.com/skywind3000/ECDICT) tags plus the curated phrase set in
`data/exam-phrases.json`. Rebuild it with:

```powershell
node tools/build-exam-vocabulary.mjs "$env:TEMP\cinema-ecdict.csv"
```

Run a real local recognition check against whisper.cpp's JFK sample with:

```powershell
node tools/qa-learning.mjs
```

Run a complete Qwen vocabulary-generation and persistence check with:

```powershell
node tools/qa-qwen.mjs
```

## Credits

- The film is a cut of Charge (2022), © Blender Foundation | [studio.blender.org/charge](https://studio.blender.org/charge), licensed under [Creative Commons Attribution 4.0](https://creativecommons.org/licenses/by/4.0/). Shortened to about 55 seconds and re-encoded for this demo.
- [three.js](https://threejs.org/) and [GSAP](https://gsap.com/).

## Misc

Follow Codrops: [Bluesky](https://bsky.app/profile/codrops.bsky.social), [Facebook](https://www.facebook.com/codrops), [GitHub](https://github.com/codrops), [Instagram](https://www.instagram.com/codropsss/), [X](https://www.x.com/codrops)

## License

The code is [MIT](LICENSE). The film in `assets/` isn't covered by the MIT license: it's licensed under [Creative Commons Attribution 4.0](https://creativecommons.org/licenses/by/4.0/) (see Credits).
