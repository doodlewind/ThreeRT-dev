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
www.threert.dev; `site/worker.ts` redirects www to the apex and the old Showcase page to threert.app, serves the clients' files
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

Two things are asked of a visitor, on every page: **a star** on github.com/meshy-dev/ThreeRT and **a visit to
[threert.app](https://threert.app)**, the platform where ThreeRT apps and games are published and found (a catalogue,
a page for each app at `<name>.threert.app`, `threert publish`, multiplayer rooms). threert.dev says what the engine
is and proves it; the apps live there. So the site has no catalogue of its own.

Every page has the same nav, top right: **Blog** (`blog/`), **Download**, **Docs**, then **Star** (GitHub's mark, the word and the repository's star count: `a.star`, below),
Discord (discord.gg/n7vsVmAKCK) and X (x.com/ThreeRT3D) as their marks; on a phone Star is GitHub's mark alone. The
footer has the same links and **Apps** (threert.app, in the same tab and without an external-link arrow: the platform is
the same product), over the line that says whose it is: a research project from MeshyAI (meshy.ai), © MeshyAI.
The markup is repeated in each page; change it in all of them (the privacy page has the three words only).

| Page | What is on it |
|---|---|
| `index.html` | The landing page (below). |
| `download/` | The five clients, a card each (below), then how a client loads a game: `threert dev`, scan, traced and live. |
| `docs/` | Getting started: install the client, open an example, write a scene, the dev loop with the `threert` CLI, the package format and publishing to threert.app, links to the reference documents in `docs/` on GitHub. |
| `blog/` | The blog: an index (`blog/index.html`, a row per post, newest first) and a directory a post (`blog/ps3/`). A post is the docs article layout (contents on the left) with its own figures drawn in HTML and SVG, its own `og:image` and `og:type` article. The first: three.js on a Sony PS3. |
| `privacy/` | What the apps and the site do with data, including the requests the pages make to other services (below). |
| `showcase/` | Gone as a page: what it listed is published on threert.app. The Worker answers `/showcase`, `/showcase/` and `/showcase/index.html` with a 301 to `https://threert.app/` (old links: the npm packages' READMEs, the pages of packages built before, earlier apps); `showcase/index.html` is what is left for a host without the Worker, a page that sends the reader on. `showcase/community.json` stays where it is, served as before: ThreeRT for macOS before 0.4.0 reads it (and `play/index.json`) for its Showcase. Nothing is added to it any more: people publish with `threert publish`. |

### The landing page

One line and what it means: **three.js, down to the metal**, with no browser between three.js and the hardware. The page
is short on purpose: the first screen
says all of it, and each section after proves one card of it. Nothing on it is said twice.

**Light.** The page is unlit ink behind a sheet of glass, with light flowing under it (`js/glass.js`, one WebGL2
fragment shader on a fixed canvas behind everything). The sheet is a low-poly mesh of irregular triangles, about 96 px
each. Every triangle is a facet with its own tilt: it shows the light behind it shifted, shades across its thickness,
and now and then catches a moving glint; its edges catch the light where there is any. The light is the hero's: a warm
key behind the headline, a cool rim top right and a warm bounce under the cards, with a domain-warped flow running
through them; it moves off slower than the page scrolls, and a little warm light follows a mouse. The shader draws at
most 30 frames a second, below the screen's resolution, nothing while the tab is hidden, and one still frame under
reduced motion. Without WebGL2 the hero keeps the same light in CSS (`html:not(.glass-on) .hx::before`, `::after`).
Over the sheet: a highlight runs across "down to the metal." every 9 s; the cards have a specular top edge and glow in
their own colour on hover; each section is lit in its answer's colour behind what it shows (`#light` silver-blue,
`#far` the PlayStation 3's blue, `#traced` and the end tungsten). Warm light is tungsten, the one accent, and means
light; nothing else uses it.

The buttons, in the hero and at the end: **Explore apps** (filled, to threert.app) and **Star on GitHub** (outlined,
with the count). One filled button a row. The end adds one line of links: the repository, **Download** (named for the
visitor's platform by `js/site.js`, `a[data-dl]`) and the docs.

1. **Hero:** "three.js, down to the metal." (the headline), under it what ThreeRT is ("ThreeRT is a native runtime for
   three.js: no browser between your scene and the GPU."), the buttons, and three cards, each a picture, a few words
   and a footnote: **45× smaller** (the `webgpu` wallpaper; footnote 1), **On a Sony PS3** (footnote 2), **Ray-traced,
   60 fps** (Bistro path-traced, on GPUs with ray-tracing hardware; footnote 3). Say "Sony PS3" or "Sony PlayStation
   3", never "a 2006 console"; and say where tracing happens (the path renderer, ray-tracing GPUs), never that
   everything is traced. Each card leads to its section.
2. **Ship it like a native app** (`#light`, `webgpu`): one paragraph, three numbers (installed size against Electron,
   CPU against Chromium, CPU while covered), the Omarchy wallpaper (`media/webgpu/`, from doodlewind/ThreeRT-dev#8;
   the Earth is NASA's Blue Marble and Black Marble).
3. **No WebGPU. No JIT. It still runs.** (`#far`, the Sony PS3, experimental): one paragraph that says what it is and
   what it can't do yet, two frames from the console (`media/ps3/`), a link to the blog post on the port
   (`blog/ps3/`). The code is in PocketJS.
4. **Ray-traced. At 60 fps.** (`#traced`, `path`): the one comparison with three.js at full power: Bistro night
   or Zero-Day; the left side picks three.js WebGL, three.js WebGPU with SSGI, or the path-traced reference; the right
   side is ThreeRT live. Under it one line of numbers and the clients it runs in.
5. **Made with ThreeRT. On threert.app.** Seven apps from the platform and an eighth cell that invites the reader's
   own (`threert publish`).
6. **Bring your three.js.** The mark, the buttons, the line of links.

Taken off this page in the rewrite, and still in the repository: the reel (`media/reel/`, `site/tools/reel.ts`; its
still is `docs/images/reel.webp`), the hello-world reel (`media/hello/`, `media/code/`), the camera moves (`media/bistro/hero*`,
`media/*/move/`), the 3D device shelf (`js/devices.js`, `media/devices/`) and OpenStrikeRT's section
(`media/openstrike/`, still written by `site/tools/platform.ts`).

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
| ThreeRT for Android | `android`: the APK (arm64) | one line on installing it, SHA-256; the APK's address as a QR code in the corner |

Two cards a row from 1021 px up, one column below. The two cards of a row share their rows (`subgrid`), so the
buttons are level whatever the lines above them wrap to; the pairs stay together (macOS with iPhone, Steam Deck with
Android). The visitor's own client comes first and is the lit card (`platform()` in `js/site.js`: an Android browser
says Linux too, so it is asked first; `Linux x86_64` is what a Steam Deck's browsers say in Desktop Mode and in Game
Mode); the QR codes show from 1241 px up, and never for the device the visitor is on. A client `latest.json` has no
entry for gets a disabled button and "No … build is published on this host yet."

### threert.app's apps on the landing page

`js/platform.js` decides which apps are shown and builds a tile; it has no DOM and no imports, so the page and the
tool below run the same code. The apps are the platform's "popular" list
(`GET https://threert.app/api/v1/apps?sort=top&limit=24`, CORS-open) without the starters (tag `starter`: the hello
world above already shows them) and without OpenStrikeRT (it has the section above), the first seven.

- **Baked:** `bun site/tools/platform.ts` asks the platform, writes the seven tiles into `index.html` between the two
  `apps:` comments, a 640 x 360 WebP of each cover into `media/apps/`, and OpenStrikeRT's pictures into
  `media/openstrike/`. That is the page without JavaScript, for a crawler, and whenever the platform does not answer:
  never an empty grid. Run it when the catalogue has moved on, and commit. `build.ts` stops a deploy whose page names
  a picture that is not there.
- **Live:** when the page loads it asks the same list and replaces the tiles that differ. Every tile has the same
  box (one line of title, two of summary), so nothing moves. A tile keeps this site's small copy of a cover as long
  as the app's cover is the one the copy was made from (`data-cover`); a new app, or a new cover, shows the
  platform's own picture. An answer with fewer than seven apps leaves the baked tiles alone. If OpenStrikeRT is in
  the answer with players in its rooms, its label says how many.

### The Star buttons

Every `a.star` has a `<b data-stars hidden>`; `js/site.js` (which every page but the privacy page imports) fills them
from GitHub's public API (`api.github.com/repos/meshy-dev/ThreeRT`: no token, 60 requests an hour for an address). The
count is kept in localStorage for six hours (`threert:stars`), a failed request is not repeated for an hour, and
without a count the button is simply "Star". A count under `STARS.min` (10) is not shown either: set it to 0 to show
every count.

## The two generated directories

`site/releases/` and `site/play/` are not committed (.gitignore): the first holds a build of the closed-source
client, the second packages built with it. The client repository's release script writes both, whole. No page reads
`play/` any more (the apps are on threert.app); it is still deployed because ThreeRT for macOS before 0.4.0 lists it
in its Showcase and opens its packages. Without `releases/` the Download page says that no build is published on this host.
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
| `showcase/` | The page that sends old links on to threert.app, and `community.json` for clients before 0.4.0 |
| `css/threert.css` | The visual system: ink, bone and tungsten tokens, type, the nav and footer (with the Star button and the arrow of a link to threert.app), the comparison and player components, the cards, steps and QR tiles of the inner pages |
| `js/threert.js` | The wipe comparison (and the clip that can play over its two stills), the reel behind the landing page's headline, the synced camera-move player, the code highlighter. A divider follows a finger only once it moves sideways, so scrolling past one does not move it |
| `js/site.js` | What the pages share: the visitor's platform (macOS, iPhone, Android, Linux x86_64), the clients released on this host, the Star buttons' count, QR codes |
| `js/platform.js` | threert.app on the landing page: which apps are shown, and a tile's markup (shared with `tools/platform.ts`) |
| `js/devices.js` | The 3D device rows (three.js), with a still fallback when WebGL is off (no page uses them now) |
| `js/glass.js` | The landing page's background: a sheet of glass triangles over a flowing light, one WebGL2 fragment shader on a fixed canvas; adds `glass-on` to `<html>` when it draws |
| `brand/card.jpg` | The share card (Open Graph, 1200 x 630): a screenshot of the hero (the headline, the line under it and the three cards; the nav's links, the buttons and the footnote marks hidden). The same screenshot is the README's picture (`docs/images/hero.webp`, at 2x) and GitHub's social preview (`docs/images/social-preview.jpg`, 1280 x 640, uploaded in the repository's settings: the API cannot set it) |
| `brand/` | The mark ("Three bounces": the three.js triangle, tilted as three.js draws it, and the closed light path inside it, which is three.js's own inner triangle) and its variants. `js/mark.js` draws it live in the lockup and on the landing page, and turns the path on hover. `avatar.svg` is the profile picture (X, Discord): the mark on black for a round crop, its triangle concentric with the circle, heavier strokes (4.2 against 3.2) so it holds at 32 px |
| `media/` | The renders, WebP, and the clips (the reel, the Bistro comparison), H.264. Generated; never retouched |
| `serve.ts`, `tools/` | Local server, static build, deploy, media and device-still generators; `tools/platform.ts` bakes threert.app's apps and OpenStrikeRT's pictures into the landing page; `tools/vendor.ts` names the npm files the pages import (three.js, qrcode-generator) |
| `worker.ts`, `wrangler.jsonc` | The Cloudflare Worker (www redirect, the old Showcase page to threert.app, the clients' files from R2 as downloads, byte ranges for the clips, static assets) and its config (threert.dev) |
| `releases/`, `play/` | Generated, not committed (above) |

## Media

Every image is a benchmark render, re-encoded and nothing else. Regenerate after the comparisons it draws on:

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
