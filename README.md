# Cinema Seat Preview

Pick a seat in a 3D cinema, fly to it and watch the film from there. The film lights the room as it plays, and a 4D track adds fog, drizzle, smoke, sparks, embers, strobes and seat motion at the right moments. Built with three.js, its WebGPU renderer and TSL (it falls back to WebGL 2 where WebGPU isn't available).

A new take on the 2016 [Cinema Seat Preview Experiment](https://github.com/codrops/SeatPreview), which was made with CSS 3D transforms.

[Demo](https://tympanus.net/Demos/CinemaSeatPreview/)

## What's in it

- A cinema at real proportions: a curved widescreen 12 m wide, 12 stadium rows, the first one about as far from the screen as the screen is wide.
- The film lights the room: each frame is split into 8x3 patches that light every surface like small area lights.
- Fly to any seat by clicking it in the room or on the seat map. Hovering a seat on the map shows the live view from it.
- Some seats are already taken; the best viewing area is marked.
- Sound from the screen, placed in 3D, so you hear it from where you sit.
- A 4D track cued to the film, with a switch to turn it off.
- An audience in the taken seats, lit by the film. Nobody's head reaches a sightline to the screen, from any seat.
- A preloader taken from the film's first shot: a battery charging from 2% as the demo loads.
- Tilt your phone to look around.
- A fixed bottom player with previous/next, play/pause, seek bar, B站 quality, 4D,
  volume and a playlist popover.

## Controls

- Click a seat (in the room or on the map) to fly there. Drag to look around.
- Arrow keys: jump into a seat, then move seat by seat (left and right) or row by row (up and down).
- Use the bottom player for playback, seeking, quality and volume. Esc slides the player and seek bar out of view or back in.
- Rows are numbered 1–12 from the screen outwards; seats in each row are numbered left-to-right from the audience view.
- Space is ignored while a player control has keyboard focus, so it never re-triggers the last clicked button.
- Electron opens maximized. `Ctrl+H` toggles native fullscreen, left/right seek by 5 seconds,
  and up/down adjust volume by 10% without showing a player-side volume overlay.
- `Ctrl+Y` toggles a black curtain over the top 9% of the big screen.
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

Video sources are read from `videos.json`. It supports flat B站 video entries and
`items` lists with `page`, `start` and `end`, matching the existing B站 video catalog shape.
Editing and saving `videos.json` updates the running playlist without restarting playback.
In a packaged build, place the editable file beside the application executable; if that
location is not writable, the app falls back to its user-data directory.
The desktop-only playback surface keeps the original `assets/charge.mp4` demo intact.
External screen lighting is always active: the guest WebView is sampled at up to 15 FPS and
the same wall/seat light patches react to the current picture. The 4D button continues to
control only fog, rain, flashes, seat motion and other 4D effects.

Bilibili audio is routed through the guest preload into the same cinema-style graph as the
local demo: split stereo speakers behind the screen, HRTF panners, and a short convolution
reverb. The guest receives the cinema camera position and orientation through IPC, so the
listener follows seat flights and view changes. Headphones show the spatial effect best.
The quality control reports the player's real QN/resolution. Logged-out sessions show the
actual low quality and mark restricted higher qualities with a login badge.
When a video reaches its configured end, playback automatically advances to the next entry.
On launch the app restores the last video and position in a paused state; it never starts
playing until the play button is pressed.

For a browser-only preview of the original demo, serve the directory with a static server
that supports range requests, for example `npx serve .`.

## Credits

- The film is a cut of Charge (2022), © Blender Foundation | [studio.blender.org/charge](https://studio.blender.org/charge), licensed under [Creative Commons Attribution 4.0](https://creativecommons.org/licenses/by/4.0/). Shortened to about 55 seconds and re-encoded for this demo.
- [three.js](https://threejs.org/) and [GSAP](https://gsap.com/).

## Misc

Follow Codrops: [Bluesky](https://bsky.app/profile/codrops.bsky.social), [Facebook](https://www.facebook.com/codrops), [GitHub](https://github.com/codrops), [Instagram](https://www.instagram.com/codropsss/), [X](https://www.x.com/codrops)

## License

The code is [MIT](LICENSE). The film in `assets/` isn't covered by the MIT license: it's licensed under [Creative Commons Attribution 4.0](https://creativecommons.org/licenses/by/4.0/) (see Credits).
