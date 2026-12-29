// A game's script for a world in pieces as one module, for tsn:
//
//   bundle({ script, game, baked, out })
//
// `@game/` is the game's own source, `@baked/` what ../pack said about the world, `threert:world` the library in play/. Where a
// module of the game says `three/webgpu` it gets three.js's own mathematics, and where it says `window` or `AudioContext`
// what play/page.ts has of a browser.
import { build } from "esbuild";
import { writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { respelt, unused } from "./unused.ts";

const HERE = import.meta.dirname, THREE = resolve(dirname(createRequire(import.meta.url).resolve("three")), "..");
export async function bundle({ script, game, baked, out }: { script: string; game: string; baked: string; out: string }) {
  const { outputFiles } = await build({
    entryPoints: [script], bundle: true, write: false, format: "esm", target: "es2022", platform: "neutral", legalComments: "none", charset: "utf8", logLevel: "silent",
    external: ["node:wasi"], inject: [join(HERE, "play/page.ts")], define: { "import.meta.env": "{}", "Math.sign": "signOf" },
    plugins: [{
      name: "world",
      setup(b) {
        b.onResolve({ filter: /^@game\// }, ({ path }) => ({ path: resolve(game, path.slice(6)) }));
        b.onResolve({ filter: /^@baked\// }, ({ path }) => ({ path: resolve(baked, path.slice(7)) }));
        b.onResolve({ filter: /^threert:world$/ }, () => ({ path: join(HERE, "play/index.ts") }));
        b.onResolve({ filter: /^three(\/webgpu)?$/ }, () => ({ path: join(HERE, "play/three.ts") }));
        b.onResolve({ filter: /^three\/src\// }, ({ path }) => ({ path: join(THREE, path.slice(6)) }));
        b.onResolve({ filter: /^three\// }, ({ path, importer }) => ({ errors: [{ text: `${importer} imports ${path}, which draws: a console's script has only what happens` }] }));
      },
    }],
  }).catch((e: { errors?: { text: string }[] }) => { throw new Error(e.errors?.map((m) => m.text).join("\n") ?? String(e)); });
  const code = respelt(unused(outputFiles[0]!.text));
  writeFileSync(out, code);
  return code.length;
}
