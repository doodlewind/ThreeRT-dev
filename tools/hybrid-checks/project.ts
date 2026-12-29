// A regular application with top-level await and a standard GLTFLoader, packaged by the CLI. Its three textures, two
// morphed meshes and original code travel unchanged.
import { strict as assert } from "node:assert";
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { PNG } from "pngjs";
import { launch, out, root } from "./harness.ts";

let app: Promise<string> | undefined;
export const project = () => app ??= pack();
async function pack() {
  const project = join(out, "test/project");
  const main = join(project, "src/main.ts");
  const assets = join(project, "assets");
  mkdirSync(join(project, "src", "maps"), { recursive: true });
  mkdirSync(assets, { recursive: true });
  const nested = join(project, "src", "maps", "test.ts");
  writeFileSync(nested, [
    'import { TextureLoader } from "three/webgpu";',
    'const name: string = "../../assets/Texture%20map.png?version=1";',
    'const url = new URL(name, import.meta.url);',
    'const map = await new TextureLoader().loadAsync(url.href);',
    'if (map.image.naturalWidth !== 5 || map.image.naturalHeight !== 3 || !map.image.complete) throw new Error("TextureLoader failed");',
    'map.dispose();',
    'console.log("local texture decoded");',
  ].join("\n"));
  const png = new PNG({ width: 5, height: 3 });
  png.data.fill(230);
  writeFileSync(join(assets, "Texture map.png"), PNG.sync.write(png));
  writeFileSync(main, 'import "./maps/test.ts";\n' + readFileSync(join(root, "webgpu/sample/loader-test.ts"), "utf8"));
  copyFileSync(join(root, "showcase/museum/assets/horse_statue_01_1k.glb"), join(assets, "Horse sculpture.glb"));
  const cli = await launch(process.execPath, [join(root, "cli/threert.ts"), "build", "--renderer", "hybrid",
    "--project", project, "--assets", "assets", "--entry", "src/main.ts", "--quality", "medium",
    "--upscaler", "fsr", "--reflection-mode", "hit-reuse", "--ray-sampling", "adaptive",
    "--reflection-samples", "3", "--render-scale", "0.75", "--js-only"]);
  assert.equal(cli.status, 0, cli.stdout + cli.stderr);
  return join(project, ".threert/desktop/sample.js");
}
