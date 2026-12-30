#!/usr/bin/env node
// threert: make, run and package three.js games for mobile and desktop.
//
//   threert init <dir> [--name "My Game"] [--id com.example.mygame] [--template game|raytraced|widget]
//   threert dev android|ios          the game from a dev server, reloaded on save
//   threert run android|ios|macos    build, install and launch the standalone app
//   threert build android|ios|macos  an installable app: .apk, .app for the simulator (ray traced: for iPhones), or .app for the Mac's desktop
//   threert build web                a page for a browser: .threert/web (threert run web serves it)
//   threert bundle                   only the game's script and files (.threert/bundle)
//   threert package                  the desktop clients' download of a GitHub project (.threert/package)
//   threert check [--host <id>]      threert.json, and the hosts the project fits (docs/HOSTS.md)
//   threert doctor                   what this machine has for each platform
//
// Options: --project <dir> (default: the current folder), --release, --device <serial|udid>, --port <n>,
// --rebuild, --team <id> --archive, --iphone --identity <name> --profile <file>.
import { relative, resolve } from "node:path";
import { loadManifest } from "./src/manifest.ts";
import { buildDesktop, desktopValueFlags } from "./src/desktop.ts";
import { bundle } from "./src/bundle.ts";

const HELP = `threert: package a three.js game for mobile or desktop

  threert init <dir> [--name "My Game"] [--id com.example.mygame] [--template game|raytraced|widget]
  threert dev android|ios        run the game from a dev server and reload it on save
  threert run android|ios|macos  build, install and launch the standalone app
  threert build android|ios      build an installable app (.apk, or .app for the iOS simulator; a ray traced game's
                                 .app is for iPhones and iPads)
  threert build web              build a page for a browser into .threert/web; threert run web serves it too
  threert build macos            build a widget: an app that is a thing on the Mac's desktop, without a window
                                 (docs/WIDGETS.md); signed for this Mac, or with --identity <name>
  threert build [app.ts|index.html] --renderer hybrid [--analyze]   build a native desktop WebGPURenderer game
  threert bundle                 bundle the game's script and stage its files
  threert package                stage what ThreeRT for macOS and Windows download to play the project
                                 (index.html, game.js, the assets, files.json); publish it and name its URL
                                 in threert.json "package"
  threert check [--host <id>]    check threert.json, and which hosts the project fits: one of ThreeRT's, or
                                 another program's by the path or https address of its threert.host.json
  threert doctor                 check this machine's tools for each platform

Options
  --entry <file>     desktop entry inside the project, a script or the page of a Vite project
                     (default: threert.json or the built-in demos)
  --bundler <mode>   auto (run declared Vite projects), vite or esbuild for desktop entries
  --html <file>      initial desktop markup and styles for the native window overlay
  --assets <dir>     package a folder of offline assets from this project
  --out <dir>        destination for the build
  --ray-sampling <name>     sobol, adaptive
  --diffuse-bounces <n>     Diffuse path length (1 to 4) including traced sky
  --reflection-samples <n>  Maximum samples per ray cell (0 to 64)
  --shadow-lights <n>       Lights with a traced shadow at one pixel (1 to 11, default 7)
  --bounces <n>             Specular segments (1 to 4)
  --transparent-layers <n>  Ordered surface layers (1 to 16)
  --transmission-crossings <n>  Refraction and internal reflection events (1 to 16)
  --effects <name>   rays that meet unmarked particles: reflections (default), marked (none), world (all)
  --reflection-mode <name>  hardware, screen-first, hit-reuse
  --quality <name>   low, medium, high (default), ultra
  --upscaler <name>  auto, off, temporal, fsr, dlss, metalfx
  --target-fps N     adapt internal resolution to GPU time
  --max-render-pixels N  cap the internal view before reconstruction
  --denoiser <name>  auto, off, spatial, temporal, oidn, dlss-rr, metalfx-denoised
  --render-scale <n> internal resolution scale, 1/3 to 1
  --ray-scale <n>    default ray resolution, 0.5 or 1
  --shadow-ray-scale <n>     shadow and AO resolution, 0.5 or 1
  --diffuse-ray-scale <n>    diffuse resolution, 0.5 or 1
  --reflection-ray-scale <n> reflection resolution, 0.5 or 1
  --with-dlss        build with the NVIDIA SDK
  --with-fsr         build with the AMD FSR SDK for Vulkan
  --with-oidn        build with Open Image Denoise
  --analyze          run the hybrid entry and save a coverage image, HTML and JSON
  --analyze-frame <n>  inspect a particular frame (1-based, implies --analyze)
  --analyze-frames <n>  track compatibility changes from frame 1 through n
  --js-only          bundle JavaScript without building the desktop host
  --project <dir>    the game project (default: current folder)
  --release          optimized native code and a minified script, no dev server
  --device <id>      adb serial, or simulator UDID or name (default: the only one connected / booted)
  --port <n>         dev server port (default 8642)
  --rebuild          dev: rebuild and reinstall the development app even if it is current
  --iphone           build ios, run ios: for a real iPhone or iPad (a ray traced game always is)
  --identity <name> --profile <file>   what signs it
  Of a game with a page or ray tracing, for a real iPhone:
  --team <id>        the Apple team that signs it (or THREERT_TEAM)
  --archive          an .xcarchive, to send to the App Store from Xcode
  --bundle-id <id>   under another id, for a test beside the published app
  --interpreted      without compiling its scripts to machine code (several times slower)
`;

export interface Args { _: string[]; flags: Map<string, string | true> }

export function parseArgs(argv: string[]): Args {
  const _: string[] = [], flags = new Map<string, string | true>();
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg.startsWith("--")) { _.push(arg); continue; }
    const [key, inline] = arg.slice(2).split(/=(.*)/s, 2);
    if (inline !== undefined) flags.set(key, inline);
    else if (["project", "device", "port", "name", "id", "out", "identity", "profile", "team", "bundle-id", "renderer", "entry", "html", "assets", "host", "template", ...desktopValueFlags].includes(key) && argv[i + 1] && !argv[i + 1].startsWith("--")) flags.set(key, argv[++i]);
    else flags.set(key, true);
  }
  return { _, flags };
}

const str = (args: Args, key: string) => { const v = args.flags.get(key); return typeof v === "string" ? v : undefined; };

function portOf(args: Args) {
  const port = Number(str(args, "port") ?? 8642);
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error("--port must be from 1024 to 65535");
  return port;
}

async function main(argv: string[]) {
  const args = parseArgs(argv);
  const [command, platform] = args._;
  const project = resolve(str(args, "project") ?? ".");
  const release = args.flags.has("release");
  const device = str(args, "device");
  switch (command) {
    case "init": {
      const { init } = await import("./src/init.ts");
      if (!platform) throw new Error("threert init <dir>");
      return init(resolve(platform), { name: str(args, "name"), id: str(args, "id"), template: str(args, "template") });
    }
    case "bundle": {
      const m = loadManifest(project);
      const out = await bundle(project, m, { release, out: str(args, "out") });
      console.log(`${out.out}  ·  game.js ${(out.size / 1024).toFixed(0)} KiB  ·  ${out.files} files`);
      return;
    }
    case "package": {
      const m = loadManifest(project);
      const { packageProject } = await import("./src/package.ts");
      const out = await packageProject(project, m, { out: str(args, "out"), release: !args.flags.has("debug") });
      console.log(`${out.out}  ·  game.js ${(out.script / 1024).toFixed(0)} KiB  ·  ${out.files} files, ${(out.bytes / 1048576).toFixed(1)} MiB`);
      if (m.package) console.log(`Publish the folder at ${m.package} (threert.json "package").`);
      else console.log('Publish the folder on https and name its URL in threert.json "package".');
      return;
    }
    case "build": case "run": case "dev": {
      if (args.flags.has("renderer") || platform === "desktop") {
        return buildDesktop(args);
      }
      if (platform === "macos" && command !== "dev") {
        const target = await import("./src/macos.ts"), m = loadManifest(project), opts = { release, identity: str(args, "identity") };
        if (command === "run") return target.launch(project, m, opts);
        const path = await target.build(project, m, opts);
        console.log(`\n${m.name} ${m.version} (${m.build}) → ${relative(process.cwd(), path)}`);
        return;
      }
      if (platform === "web" && command !== "dev") {
        const { buildWeb, serveFolder } = await import("./src/web.ts"), m = loadManifest(project), port = portOf(args);
        const made = await buildWeb(project, m, { release, out: str(args, "out") });
        console.log(`${relative(process.cwd(), made.out)}  ·  game.js ${(made.script / 1024).toFixed(0)} KiB  ·  ${made.files} files${made.hud ? `  ·  HUD ${made.hud}` : ""}`);
        if (command === "run") { await serveFolder(made.out, port); console.log(`http://127.0.0.1:${port}  (Ctrl+C stops)`); }
        return;
      }
      if (platform !== "android" && platform !== "ios") throw new Error(`threert ${command} android|ios${command === "dev" ? "" : "|macos|web"}`);
      const target = platform === "android" ? await import("./src/android.ts") : await import("./src/ios.ts");
      const m = loadManifest(project);
      const opts = { release, device, iphone: args.flags.has("iphone"), identity: str(args, "identity"), profile: str(args, "profile"),
        team: str(args, "team"), id: str(args, "bundle-id"), archive: args.flags.has("archive"),
        interpreted: args.flags.has("interpreted") };
      if (platform !== "ios") for (const f of ["iphone", "team", "archive", "bundle-id", "interpreted"]) if (args.flags.has(f)) throw new Error(`--${f} is for threert build ios`);
      if (command === "dev" && platform === "ios" && m.renderer === "hybrid") throw new Error("threert dev ios has no ray traced games yet: use threert run ios");
      if (command === "build") {
        const path = await target.build(project, m, opts);
        console.log(`\n${m.name} ${m.version} (${m.build}) → ${relative(process.cwd(), path)}`);
        return;
      }
      if (command === "run") return target.run(project, m, opts);
      const port = portOf(args);
      const { dev } = await import("./src/dev.ts");
      return dev(project, m, target, { device, port, rebuild: args.flags.has("rebuild") });
    }
    case "check": {
      const { check, print } = await import("./src/hosts.ts"), host = str(args, "host");
      if (args.flags.has("host") && !host) throw new Error("--host needs an id, a path or an address");
      if (!print(await check(project, host), !!host)) process.exitCode = 1;
      return;
    }
    case "doctor": {
      const { doctor } = await import("./src/doctor.ts");
      return doctor();
    }
    case undefined: case "help": case "--help":
      console.log(HELP);
      return;
    default:
      throw new Error(`Unknown command ${command}\n\n${HELP}`);
  }
}

if (import.meta.main) {
  main(process.argv.slice(2)).catch(error => {
    console.error(`threert: ${error instanceof Error ? error.message : error}`);
    process.exit(1);
  });
}
