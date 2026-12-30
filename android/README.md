# ThreeRT for Android

This experimental ARM64 host runs three.js r188 on JavaScriptCore and presents a [native raster renderer](../raster/README.md) on Vulkan. The PocketJS library offers titles from Meshy Land, the default source (set in [`catalog/sources.json`](catalog/sources.json)), and a local project picker.

- [Build, sign and install](SETUP.md), including the [development key](SETUP.md#development-signing) and [JavaScriptCore build](JSC.md).
- [Try a local project](examples/README.md) or learn the [library controls](ui/README.md). Only run code you trust.
- [Catalog selection, controls and limitations](catalog/README.md). The Meshy Land library includes Lockdown, Neon Coast, Brick Siege, Snowball Showdown and Fall Line.
- [Use the game menu](MENU.md): on the second screen of a dual-screen handheld or as a side sheet on one screen, with touchpad, keys, controls, stats and console, and the library's sources and covers. Games need no changes.
- [Input capabilities](INPUT.md): what each title needs, what the device has, controller and touch modes, and the matrix of which titles run where before anything is installed.
- [Open a GitHub project](../docs/PROJECTS.md): the **GitHub** source lists EdinburghRT and any repository opened with a `threert://github.com/<owner>/<repo>` link. The first Play downloads the project's package (every file checked against its digest, Brotli on the wire), later ones fetch only what changed. `"renderer": "hybrid"` projects are ray traced with Vulkan ray queries where the GPU has them (Adreno 740 and later); the game menu's **Stats** page has the ray tracing switch, and **Settings › Diagnostics** adds the GPU, ray queries and `rasterReason` to it.
- **Meshy Land** shows by default only on game handhelds (a built-in controller, no phone: AYN Thor, Retroid Pocket). On phones and tablets it starts off; **Sources** turns it on.
- [Package one game as its own app](../cli/README.md): `node android/build.ts --app <staged game>` builds this player as a single game with its own name, id, version and icon and no library. Such a game reaches the network by itself (the feature `network` of [`native/`](native)); the library's pages do not. The `threert` CLI stages the game and drives the build; the same game also builds for iOS ([ios/README.md](../ios/README.md)), which links [`native/`](native) as a static library.
- [Run the benchmark](bench/USAGE.md). The publisher comparison is a development feature. Treat adaptive resolution and fixed resolution as separate experiments.
- [Adaptive rendering and handheld profiles](HANDHELD.md) covers Auto, Quality and Performance, optional tuning for a verified game revision and HUD updates independent of gameplay.

Frame rates depend on scene complexity and the device. Inspect the actual display cadence and visual changes on the handheld before shipping.
