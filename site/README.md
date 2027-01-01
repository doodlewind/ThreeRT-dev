# ThreeRT site

Static pages, no build step. three.js and the QR encoder come from the repo's own devDependencies; the images in
`media/` are committed.

```bash
npm install                 # once, at the repo root (three, qrcode-generator, sharp)
bun site/serve.ts           # http://localhost:4173/        [port] [--lan]
bun site/tools/build.ts     # a static copy for any file host -> out/site/
```

`--lan` listens on every interface and prints the LAN address, so a phone on the same network can open the pages and
the packages in `play/` (`threert://<lan ip>:<port>/play/<id>`).

**Live at https://threert.dev** (www.threert.dev redirects there). Deploy after a change:

```bash
wrangler login              # once, as a member of the Cloudflare account that holds threert.dev
bun site/tools/deploy.ts    # build out/site (strict, see below), then wrangler deploy (site/wrangler.jsonc)
```

It is a Cloudflare Worker, `threert-site`: static assets from `out/site` on the custom domains threert.dev and
www.threert.dev; `site/worker.ts` redirects www to the apex, serves the clients' files
from R2 and hands everything else to the assets.
Workers static assets take **25 MiB a file**, and the macOS disk image is about 34 MiB (it carries the `threert`
command line). So the clients' files are not static assets: the disk image (`.dmg`), the Linux tarball (`.tar.gz`)
and the Android APK (`.apk`) live in the R2 bucket `threert-releases` under their file names, and `worker.ts` serves
them at the URL the Download page links, `/releases/<file>` (ranges, `ETag`, `HEAD`), each with its type
(`application/x-apple-diskimage`, `application/gzip`, `application/vnd.android.package-archive`) and
`content-disposition: attachment`, so a phone's browser saves the APK instead of trying to show it. R2 rather
than a GitHub release because the client is closed source and has no public repository to carry one. Once:

```bash
bunx wrangler@4 r2 bucket create threert-releases
```

`deploy.ts` uploads every file `releases/latest.json` names, then deploys. A file the bucket already has is not sent
again: the script asks the live site (`HEAD /releases/<file>`) and skips one with the same size (and the same MD5,
where the object's ETag is one). `build.ts` leaves the clients' files out of `out/site` (`--with-image` copies them,
for a plain file host). Locally, `serve.ts` serves them from `site/releases/`.
To check the Worker itself without an account: `bunx wrangler@4 r2 object put threert-releases/<file> --file
site/releases/<file> --local --config site/wrangler.jsonc`, then `bunx wrangler@4 dev --config site/wrangler.jsonc`.

## Pages

Every page links visitors to the docs, downloads, and **a star** on github.com/meshy-dev/ThreeRT.

Every page has the same nav, top right: **Blog** (`blog/`), **Download**, **Docs**, then **Star** (GitHub's mark, the word and the repository's star count: `a.star`, below),
Discord (discord.gg/n7vsVmAKCK) and X (x.com/ThreeRT3D) as their marks; on a phone Star is GitHub's mark alone. The
footer has the same links, over the line that says whose it is: a research project from MeshyAI (meshy.ai), © MeshyAI.
The markup is repeated in each page; change it in all of them (the privacy page has the three words only).

| Page | What is on it |
|---|---|
| `index.html` | The landing page (below). |
| `download/` | The five clients, a card each (below), then how a client opens a project from GitHub: `threert package`, publish, open the `threert://github.com/…` link (EdinburghRT's, as a QR code). |
| `docs/` | Getting started: install the client, open an example, write a scene, the dev loop with the `threert` CLI, the package format and building standalone native apps, links to the reference documents in `docs/` on GitHub. |
| `docs/desktop/` | Desktop apps: desk pets, screensavers and overlays in three.js as native Mac apps on the desktop host of [threert/examples](https://github.com/threert/examples). Written from that repository's code (`hosts/desktop/src/{lib,bridge,mac}.rs`, `build.mjs`, the apps, `bench/README.md`) and ThreeRT's `docs/OS-ASSETS.md` and `docs/WEB-AUDIO.md`: window kinds, the bridge as reference tables, frames on demand, `ThreeRT.os`, Web Audio, Rapier, three recipes (each built and run headless against the examples' commit the page names), tests and recordings, signing, sizes, the Electron numbers, the examples. Re-check it when the host's bridge changes. |
| `docs/integrate/` | Integration FAQ: keep the three.js web build, add a download button. One codebase, two builds (a diagram: the browser lane unlit, the app lane lit), the code side by side with `threert.json` (the two lines that matter, `renderer` and `package`, lit; the whole file is a minimal manifest `threert package` accepts), the player's trip (Play in browser → Get ThreeRT → Open in ThreeRT), the iPhone order (TestFlight first; EdinburghRT's "didn't open" check), a device table, publishing and updates, EdinburghRT as the reference. Written from `docs/PROJECTS.md`, `cli/`, the clients (`macos/`, `windows/app/`, `iphone/`) and threert/EdinburghRT; the sizes come from `releases/latest.json` at run time. Android traces shadows only (android/app HybridProfile.java), at about 15 fps for EdinburghRT on an AYN Thor; the Steam Deck plays the browser build until its client opens GitHub projects: change the table's last row then. |
| `docs/performance/` | Rendering statistics and adaptive quality: the panel, what limits a frame, `ThreeRT.quality.declare`, how the controller decides, a good order of steps, a run under load (the figure is drawn from two trials of EdinburghRT on an M3 Max, `play` in `docs/STATS.md`), the same game on a phone, devices. Written from `docs/STATS.md`, which is the reference: change both. `media/performance/panel.webp` is a frame of such a trial. The phone section comes from a run of the tour on a Moto G Play (2024) with the light street (`npm run walk:light` in EdinburghRT) on 2026-12-27, `phone.webp` is a frame of its screen recording; change the callout there when these files are published. The last lines say which release brings it: change them with that release. |
| `blog/` | The blog: an index (`blog/index.html`, a row per post, newest first) and a directory a post (`blog/ps3/`). A post is the docs article layout (contents on the left) with its own figures drawn in HTML and SVG, its own `og:image` and `og:type` article. The first: three.js on a Sony PS3. |
| `privacy/` | What the apps and the site do with data, including the requests the pages make to other services (below). |
| `showcase/` | Points readers to standalone examples on GitHub (`threert/examples`), the desktop apps guide, and the comparisons on the front page. `showcase/community.json` stays where it is for backwards compatibility. |

### The landing page

One line and what it means: **Three.js at full power, native everywhere.** Under it: "ThreeRT gives your three.js the
newest GPU hardware: ray-traced light, virtual geometry and RTX Mega Geometry, in native apps. Your scene stays
three.js, and your web build keeps working." The first screen names the big features; each has a section after it, in
the same order, that shows it on screen and says what it needs. Nothing on it is said twice, and every label says what
it is: no chips or badges a visitor has to decode.

**Light.** The page is unlit ink behind a sheet of glass, with light flowing under it (`js/glass.js`, one WebGL2
fragment shader on a fixed canvas behind everything). The sheet is a low-poly mesh of irregular triangles, about 96 px
each. Every triangle is a facet with its own tilt: it shows the light behind it shifted, shades across its thickness,
and now and then catches a moving glint; its edges catch the light where there is any. The light is the hero's: a warm
key behind the headline, a cool rim top right and a warm bounce under the reel, with a domain-warped flow running
through them; it moves off slower than the page scrolls, and a little warm light follows a mouse. The shader draws at
most 30 frames a second, below the screen's resolution, nothing while the tab is hidden, and one still frame under
reduced motion. Without WebGL2 the hero keeps the same light in CSS (`html:not(.glass-on) .hx::before`, `::after`).
Over the sheet: a highlight runs across "native everywhere." every 9 s; each section is lit in its
colour behind what it shows (the features and the end tungsten, `#desktop` a teal, `--c-desk`, the keychain pet's, `#mobile` a violet, `--c-mob`, `#lab` the PlayStation
3's blue). Warm light is tungsten, the one accent, and means light; nothing else uses it.

**Prompts first, docs second.** The first button, in the hero and at the end, is **Try with your agent** (filled): it
opens a dialog (`dialog.dlg`) with a short prompt for a coding agent, a **Copy prompt** button, and under it a small
link to the docs. The prompt is the README's "Try it with your agent", word for word: change the two together. It
ends by asking, kindly, for a star. The second button is **Star on GitHub** (outlined, with the count). Without script
the first button is a link to `docs/`.

1. **Hero:** the headline, the line under it, the buttons, and the reel (`media/features/reel.mp4`, `stage` in
   `js/features.js`): five features, four seconds each, over a row of tabs in the order of the sections. The tab of the
   feature on screen is lit; each is a link to its section.
2. **Hybrid Renderer** (`#hybrid`): EdinburghRT in a browser against the app, one divider (`media/edinburgh/`), and the
   two lines that change.
3. **Virtual Geometry Pipeline** (`#virtual`): TokyoRT from the air, and how much of it is in memory.
4. **RTX Mega Geometry** (`#mega`): one pierced lantern; rays meet the stand-in (left) or the clusters the camera draws
   (right), both sides in one clip. It says who gets it: GeForce RTX through Vulkan; other ray-tracing GPUs trace the
   stand-in, browsers draw the scene with WebGPU.
5. **City-speed streaming** (`#speed`): the flight through TokyoRT with its instruments (footnote 6: the machine, the
   prewarmed route, the resolution).
6. **Web Workers** (`#workers`): the page storm of the Great Library, on the main thread and in a Worker.
7. **More for your three.js** (`#more`): adaptive tessellation, automatic batching, and path tracing (`#rt`).
8. **Keep your web build. Add a download button.** (`#integrate`): what a developer adds, drawn as
   their own page with its three buttons (Play in browser, Get ThreeRT, Open in ThreeRT) beside `threert.json` with
   its two lines lit, then **Integration FAQ** (`docs/integrate/`).
9. **Ship it like a native app.** (`#desktop`): one paragraph, three tiles: **System access** (`ThreeRT.os`: every
   app icon with physics), **Desk pets** and **Live wallpapers** (the Linux wallpaper and the macOS screensaver, one
   tile). A tile opens a dialog with a prompt to build one like it, which ends by asking kindly for a star, and a small
   link to its part of `docs/desktop/` (`#os`, `#pet`, `#saver`); without script the tile is that link. Then the size
   of the same three.js desk pet natively and in Electron (footnote 3), **Build a desktop app** (`docs/desktop/`) and
   **Example apps** (github.com/threert/examples).
10. **Android and iOS apps, straight from three.js.** (`#mobile`): one line, the `threert` commands, and what the app
   gets (its own name, icon and id; it opens straight into the scene; Vulkan or Metal).
11. **Down to the bare metal.** (`#lab`, experimental): ThreeRT makes three.js work where there is no browser and no
   OpenGL or Vulkan. A picture for each console whose capture is in `media/console/`: the PS3 (from the console; it
   links to `blog/ps3/`) and the 3DS (from the Azahar emulator at 3× internal resolution). The PS Vita joins when
   `media/console/vita.webp` does; footnote 4 says where each picture comes from.
12. **Bring your three.js.** The mark, the buttons, a line of links.

A clip is muted, plays only on screen, and has a pause button; under reduced motion its still stays (`loop` in
`js/features.js`).

**Notes.** A footnote mark is a link (`sup a.fn`) to its note in the footer. The notes stay folded
(`details#notes`, "Notes and measurements") until one is followed: then the notes open, the note scrolls into view and
is lit for a moment. A link to `/#n2` opens it the same way.

Taken off this page in the rewrites, and still in the repository: the Bistro and Zero-Day comparisons of the path tracer
(`media/bistro/`, `media/zero-day/`; the numbers are in `docs/COMPARE.md`), the comparisons of three.js's `WebGPURenderer` with
and without the hybrid pass (`media/hybrid/`, the page's ray tracing section before it showed the path tracer), the
other Bistro and Zero-Day stills (`media/*/ref.webp`, `strongest.webp`), the macOS launch film
(`media/desktop/film-*.mp4`, its poster), the PS3 frames with their HUD (`media/ps3/`, in the blog post), the reel
(`media/reel/`, `site/tools/reel.ts`; its still is `docs/images/reel.webp`), the hello-world reel (`media/hello/`,
`media/code/`), the camera moves (`media/*/move/`), and the 3D device shelf (`js/devices.js`,
`media/devices/`).

### The Download page

Four cards, the same anatomy in each: a glyph, the name, one requirement line, three short lines, then one button
with the version and the size beside it, and under it at most a fine line and the file's SHA-256 behind a
disclosure. **Keep it that terse**: a card that grows a paragraph stops matching the others.

| Card | From `latest.json` | Under the button |
|---|---|---|
| ThreeRT for Windows | `windows`: the per-user EXE installer (x64) | unsigned preview notice, portable ZIP, SHA-256 file and installer digest |
| ThreeRT for macOS | `macos`: the disk image | SHA-256 |
| ThreeRT for iPhone | `ios.url`: TestFlight or the App Store | the link as a QR code in the card's corner |
| ThreeRT for Steam Deck | `linux`: the tarball (x86_64; Linux is in the requirement line) | the two commands that install it, in a block with a Copy button (`tar xzf ~/Downloads/<file>`, `ThreeRT/install.sh`: what the tarball's README says, with the place a browser saves to), one line on what they do, SHA-256 |
| ThreeRT for Android | `android`: the APK of the Android client (`android/`, dev.threert.android, arm64, Android 10 or later): GitHub projects, ray-traced shadows with Vulkan ray queries | Installation instructions, SHA-256 and a QR code for the APK |

Since 0.6.6 the Android card is the [Android client](../android/), signed with the same release key as the retired path-tracing APK (0.5.3).

Two cards a row from 1021 px up, one column below. The two cards of a row share their rows (`subgrid`), so the
buttons are level whatever the lines above them wrap to; the pairs stay together (macOS with iPhone, Steam Deck with
Android). The visitor's own client comes first and is the lit card (`platform()` in `js/site.js`: an Android browser
says Linux too, so it is asked first; `Linux x86_64` is what a Steam Deck's browsers say in Desktop Mode and in Game
Mode); the QR codes show from 1241 px up, and never for the device the visitor is on. A client `latest.json` has no
entry for gets a disabled button and "No … build is published on this host yet."

### The Star buttons

Every `a.star` has a `<b data-stars hidden>`; `js/site.js` (which every page but the privacy page imports) fills them
from GitHub's public API (`api.github.com/repos/meshy-dev/ThreeRT`: no token, 60 requests an hour for an address). The
count is kept in localStorage for six hours (`threert:stars`), a failed request is not repeated for an hour, and
without a count the button is simply "Star". A count under `STARS.min` (10) is not shown either: set it to 0 to show
every count.

## The two generated directories

`site/releases/` and `site/play/` are not committed (.gitignore): the first holds a build of the closed-source
client, the second packages built with it. The client repository's release script writes both, whole. Without `releases/` the Download page says that no build is published on this host.
`serve.ts` and `build.ts` warn; `build.ts --require-release` (what `deploy.ts` runs) stops instead, so a deploy never
puts up a Download button with nothing behind it.

`releases/latest.json`, next to the files it names. An entry a client; each has its own `version` and `date`,
because clients are released on different days (an entry without them has the top-level ones, which are the macOS
release's). A client without an entry is not published on this host:

```jsonc
{
  "version": "0.4.0", "date": "2026-11-13",
  "macos": { "version": "0.4.0", "date": "2026-11-13",
             "file": "ThreeRT-0.4.0-macos-arm64.dmg", "size": 35754483, "sha256": "…", "minOS": "14.0", "arch": "arm64",
             "url": null,              // null: `releases/<file>` on this host (R2 behind the Worker; site/releases/ locally);
                                       // or the https URL of the file when it is hosted elsewhere. The same in every entry
             "signed": "developer-id", // or "adhoc" (a local preview)
             "notarized": true },      // build.ts --require-release (the deploy) refuses anything but a notarized Developer ID build
  "ios": { "version": "0.4.0", "date": "2026-11-13",
           "url": null,                // the TestFlight / App Store link; null: "TestFlight beta not open yet"
           "channel": "testflight",    // or "appstore"
           "minOS": "17.0" },
  "linux": { "version": "0.4.0", "date": "2026-11-13",
             "file": "ThreeRT-0.4.0-linux-x86_64.tar.gz", "url": null, "size": 18871783, "sha256": "…", "arch": "x86_64",
             "needs": "SteamOS 3 or a Linux with Vulkan ray queries" },
  "android": { "version": "0.4.0", "date": "2026-11-13",
               "file": "ThreeRT-0.4.0-android-arm64.apk", "url": null, "size": 10012854, "sha256": "…", "arch": "arm64",
               "minOS": "10",          // the Android release
               "signed": true }        // with the release key; the deploy refuses anything else
}
```

`build.ts` checks that every file named is in `site/releases/` at the size named (`--require-release`: or stops).
The release script keeps the entries and files of the clients a release does not make.

`releases/appcast.xml`, written by the same release for a signed build, is the update feed installed copies of ThreeRT
for macOS read (Sparkle, from 0.3.0; `https://threert.dev/releases/appcast.xml` is in the app's Info.plist): one item,
the release, its image's URL and length and the EdDSA signature the apps check. It is a static asset next to
`latest.json`; the image it names is the one `deploy.ts` puts in R2 first. `build.ts` stops on a feed that offers
another version, file or size than `latest.json`'s macOS entry, or a non-https URL.

`play/index.json`, next to a thumbnail and a package directory for each game:

```jsonc
{
  "client": "0.1.0",
  "games": [{ "id": "light-room", "title": "Light Room", "caption": "…", "kind": "game" /* or "scene" */, "thumb": "light-room.jpg" }]
}
```

`play/<id>/` is a ThreeRT package (the client repository's docs/CLIENT.md § 1): `threert.json` (format `threert/1`),
`game.js`, `game.mjs`, the same game as three.js (`index.html`, `web.js`), `presets/`, `assets/`. Its addresses, from
where it is served:

| | over https | over http (a dev machine) |
|---|---|---|
| Open in ThreeRT | `threerts://<host>/play/<id>` | `threert://<host>:<port>/play/<id>` |
| three.js in the browser | `https://<host>/play/<id>/` | `http://<host>:<port>/play/<id>/` |
| QR code | the plain `https://` URL: the phone's camera opens the three.js page, the app's scanner opens the package | the `threert://` link, which the camera hands to the app |

## Files

| Path | What |
|---|---|
| `index.html`, `download/`, `docs/`, `privacy/` | The pages (sections, their styles and their script) |
| `showcase/` | Points to standalone examples on GitHub (`threert/examples`), plus `community.json` |
| `css/threert.css` | The visual system: ink, bone and tungsten tokens, type, the nav and footer (with the Star button), the comparison and player components, the cards, steps and QR tiles of the inner pages |
| `js/threert.js` | The wipe comparison (and the clip that can play over its two stills), the reel behind the landing page's headline, the film player of `#desktop` (`film`), the synced camera-move player, the code highlighter. A divider follows a finger only once it moves sideways, so scrolling past one does not move it |
| `js/site.js` | What the pages share: the visitor's platform (macOS, iPhone, Android, Linux x86_64), the clients released on this host, the Star buttons' count, QR codes |
| `js/features.js` | The landing page's feature clips: a loop over its still, and the reel with its tabs |
| `js/devices.js` | The 3D device rows (three.js), with a still fallback when WebGL is off (no page uses them now) |
| `js/glass.js` | The landing page's background: a sheet of glass triangles over a flowing light, one WebGL2 fragment shader on a fixed canvas; adds `glass-on` to `<html>` when it draws |
| `brand/card.jpg` | The share card (Open Graph, 1200 x 630): the landing page's hero without the bar's links and the buttons. `bun site/tools/card.ts` takes it, the README's picture (`docs/images/hero.webp`) and GitHub's social preview (`docs/images/social-preview.jpg`, uploaded in the repository's settings: the API cannot set it). Run it again when the hero or the mark changes |
| `brand/`, `js/mark.js` | The mark and its variants, live and still: written by `npm run brand` from [`brand/mark.ts`](../brand/README.md), like the large mark in `index.html`. Do not edit them here. `avatar.svg` is the profile picture (X, Discord), for a round crop |
| `media/` | The renders, WebP, and the clips (the reel, the Bistro comparison), H.264. Generated; never retouched |
| `serve.ts`, `tools/` | Local server, static build, deploy, media and device-still generators; `tools/vendor.ts` names the npm files the pages import (three.js, qrcode-generator) |
| `worker.ts`, `wrangler.jsonc` | The Cloudflare Worker (www redirect, the clients' files from R2 as downloads, byte ranges for the clips, static assets) and its config (threert.dev) |
| `releases/`, `play/` | Generated, not committed (above) |

## Media

The EdinburghRT stills come from the [Build 5 project](https://github.com/threert/EdinburghRT/tree/8740aae1ae5c71e94bb3cb0e4e37d2ebbcf4c79c).
Copy `web/site/media/webview.webp` and `native.webp` as a pair into `site/media/edinburgh/` as `web.webp` and
`rt.webp`. The two views share a camera, pose and lighting inputs. The integration guide uses the project's
`web/site/card.jpg` for link previews. Use the first 12 SHA-256 digits of each file for its `?v=` parameter.
The Apple and Windows clients use `docs/after-rain.webp` from the project. Android packages a 512 × 256 WebP
thumbnail of the native view. The [2026 Tesla Model Y Performance](https://sketchfab.com/3d-models/2026-tesla-model-y-performance-8a0bc252f9da4015a02a7bd99efd4847)
by [BloxBloger](https://sketchfab.com/BloxBloger) is licensed under [CC BY-NC 4.0](https://creativecommons.org/licenses/by-nc/4.0/). The [vehicle credits](https://github.com/threert/EdinburghRT/blob/main/notices/README.md#vehicles)
list the changes made for the walk.

Every image is a benchmark render, re-encoded and nothing else, except `media/desktop/`: the macOS launch film as rendered (it was shot live on a Mac's desktop) and frames of it, and the examples' own renders of the pets:

```bash
bun site/tools/desktop.ts --film <dir with threert-macos-1080.mp4, -720.mp4, poster.png> --examples <threert/examples checkout>
```

The landing page's feature clips and stills (`media/features/`) are cut from the launch films by
`bun site/tools/features.ts <dir with the films>`; the script names each film and the seconds it takes.

The Path tracing tile is `media/bistro/live.webp` at 800 px (`live-800.webp`). The consoles
(`media/console/`) and the comparisons that were on the page before it (`media/hybrid/`) are stills, cut and encoded
with ffmpeg and `cwebp`. Statue and Orrery are 800 × 450 crops of `docs/images/hybrid-comparison.jpg` (row i at
y = 80 + 454 i; the left image at x = 0, the right at x = 804). Race track is the native hybrid build of the circuit
with ray tracing off and on, 1280 × 720 on an Apple M5. Nightline 04, on the hero's card, is a still of
`webgpu/sample/nightline.ts`. The PS3 is a crop of `media/ps3/instanced.webp` without its HUD; the 3DS is the Helmet
demo in the Azahar emulator at 3× internal resolution.

The rest: regenerate after the comparisons it draws on:

```bash
node tools/milestone1.ts && node tools/compare/strongest.ts && node tools/compare/hello.ts
bun site/tools/media.ts            # out/ -> site/media (stills, camera-move frames, hello-world code)
bun site/tools/device-stills.ts    # the 3D device rows -> site/media/devices (headless Chrome, software WebGL)
```

The reel (off the landing page since the rewrite; kept for other uses) is recorded on the machine at hand, a clip a demo (`node tools/site-reel.ts` lists them and
what each needs: Bistro and the Quaternius mannequin, the Tokyo tiles, `tools/voxel-level/generate.ts` at mesh,
region and object granularity, Zero-Day), then laid out and encoded:

```bash
node tools/site-reel.ts <clip> --probe   # one frame a second, to compose a clip
node tools/site-reel.ts all              # every clip, 8.5 s at 1280 x 720 (render scale 0.5-0.75), in lockstep at 60 fps -> out/site-reel/<clip>/
bun site/tools/reel.ts                   # out/site-reel -> site/media/reel/reel*.mp4, reel*.webp, reel.json
```

The OpenStrike clip (`openstrike`) comes from OpenStrike's own repository
([pocket-nexus/openstrike](https://github.com/pocket-nexus/openstrike); the game is not in this one): first person in
practice mode on its own map, Foundry, recorded in lockstep (a local recorder built on that repository's
`tools/shots.ts`, not committed there), 510 frames to `out/site-reel/openstrike/` with a
`meta.json` like the others'. It was recorded on 2026-11-20 at OpenStrike e9ca434.

The Bistro comparison clip (the landing page's camera move) is recorded apart (it needs Bistro in the asset store: `bun scripts/orca.ts
bistro`, and ffmpeg):

```bash
node tools/site-hero.ts --probe --width 1920 --height 1080 --reach 2.2 --scale auto   # the scale 60 fps holds here
node tools/site-hero.ts --width 1920 --height 1080 --reach 2.2 --scale 0.5            # record at that scale, fixed
node tools/site-hero.ts --probe --width 1920 --height 1080 --reach 2.2 --scale 0.5    # its GPU times, back to back
bun site/tools/hero.ts             # out/site-hero -> site/media/bistro/hero*.mp4, hero-*.webp, hero.json
```

Every frame of the clip is one frame the live renderer drew, in lockstep at 60 fps; the probe draws the same move
back to back, as on screen, with nothing else on the GPU, and `media/bistro/hero.json` keeps what it measured. The
landing page's second footnote quotes that file (machine, size, scale, GPU ms): change the footnote when the clip
changes. Since the clip took its place there, the 60 poses of Bistro's camera move (`media/bistro/move/`, still
written by `media.ts`) are on no page.
The one committed was recorded on an Apple M3 Max at 2d4e88a: 1920 × 1080 at render scale 0.5, 14.4 / 14.9 ms p50 / p95
(before the live frame's temporal upscaler, #30, the same size took 22 ms there), a slow 2.2 s stretch of the scene's
camera move taken in 6 s.

The reel's Bistro clip has the crowd without traffic (room `w150-v0`): with the vans (`--room w150-v60`) their roofs
and the street round them still show blotches on 2d4e88a.

The numbers behind the rest of the page (Apple M5, 1280 × 720, 2026-11-08) are in [`docs/COMPARE.md`](../docs/COMPARE.md).
On 2026-11-13 ThreeRT's side of those images was drawn again on an Apple M3 Max at 2d4e88a (after the temporal
upscaler, #30): `bistro/live.webp`, `bistro/move/rt-*.webp` (the same poses, 6 frames a pose in lockstep) and
`hello/{material-grid,glb-asset}-rt.webp`, with `node tools/compare/strongest.ts --steps ours`,
`node tools/compare/hello.ts --steps ours` and the same encodings as `site/tools/media.ts`. three.js's side, the
offline references and every number on the page are still the M5 run's. Kept from the M5 run, because the new frames
were not plainly better: `hello/sun-room-rt.webp` (its walls read more mottled on 2d4e88a) and all of Zero-Day
(sharper on 2d4e88a, but more orange fireflies in its dark floor and walls).
Amazon Lumberyard Bistro and Zero-Day are from NVIDIA's ORCA (CC BY 4.0); the credits are in the page's footer.

### Windows preview releases

Windows is distributed directly as an unsigned preview; a Microsoft Store account or paid signing service is not required for this channel. SmartScreen may warn on first use. The page states this without asking people to disable protection. Windows 10 2004+ or Windows 11 x64 and a DirectX 12 GPU with ray queries are required. The installer runs per-user and updates an existing install; the ZIP is a portable alternative.

`latest.json.windows` has the installer `file`, `size`, `sha256`, `version`, `date`, `arch`, `minOS`, `signed: false`, and `channel: "preview"`. Its `portable` and `checksums` objects each have `file`, `size`, and `sha256`. All three files are checked, uploaded to R2, and served as attachments with HEAD and range support. The shared release script carries them over when another platform releases.

From the client checkout, after Windows installation and runtime acceptance:

```sh
bun tools/release.ts --no-macos --windows-file dist/ThreeRT-<version>-windows-x64-setup.exe --site <site-checkout>/site
```

The matching ZIP must be beside the installer. The release script computes the checksums and preserves other platforms and the live macOS appcast. In this checkout run `bun test site/worker.test.ts`, `bun site/tools/build.ts --require-release`, `bunx wrangler deploy --dry-run --config site/wrangler.jsonc`, then `bun site/tools/deploy.ts`. Wrangler is pinned in package-lock.json. Before publishing from a separate checkout, refresh the release drop from the current live manifest so another platform's newer release is retained.
