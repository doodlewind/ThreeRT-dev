// Prepare verified ThreeRT PS Vita module plans (`console/vita/catalog/generated-plans.ts`)
// and warm the USBHostFS cache (`threert-cache/`) for HTML + JS entry modules.
// Mirrors `android/tools/prepare.ts`: only offset plans and SHA-256 digests are emitted into source.

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { Modules } from "../../../android/runtime/modules.ts";
import { planVitaModule } from "./plan-vita.ts";

const THREERT_ROOT = resolve(import.meta.dir, "../../..");
const LAND_PATH = resolve(THREERT_ROOT, "android/catalog/land.json");
const OUT_TS_PATH = resolve(THREERT_ROOT, "console/vita/catalog/generated-plans.ts");
const DEFAULT_SHARE = resolve(
  process.env.VITA_USB_SHARE ??
    resolve(THREERT_ROOT, "../pocket-devkit/.pocket-build/vita-usb/share"),
);
const CACHE_DIR = join(DEFAULT_SHARE, "threert-cache");

export function normalizeCacheUrl(url: string): string {
  const qIdx = url.indexOf("?");
  if (qIdx === -1) return url;
  const base = url.slice(0, qIdx);
  const query = url.slice(qIdx + 1);
  const kept = query.split("&").filter((kv) => {
    const eq = kv.indexOf("=");
    if (eq !== -1) {
      const k = kv.slice(0, eq);
      const v = kv.slice(eq + 1);
      if ((k === "v" || k === "t" || k === "_") && /^\d+$/.test(v)) {
        return false;
      }
    }
    return kv.length > 0;
  });
  return kept.length === 0 ? base : `${base}?${kept.join("&")}`;
}

export function cacheKey(url: string): string {
  return createHash("sha256").update(normalizeCacheUrl(url)).digest("hex");
}

function guessMime(url: string): string {
  const p = url.split("?")[0]!.toLowerCase();
  if (p.endsWith(".html") || p.endsWith("/")) return "text/html; charset=utf-8";
  if (p.endsWith(".js") || p.endsWith(".mjs")) return "application/javascript; charset=utf-8";
  if (p.endsWith(".json")) return "application/json; charset=utf-8";
  return "application/octet-stream";
}

async function downloadAndCache(url: string): Promise<Uint8Array> {
  const key = cacheKey(url);
  const binPath = join(CACHE_DIR, `${key}.bin`);
  const metaPath = join(CACHE_DIR, `${key}.meta`);
  if (existsSync(binPath) && existsSync(metaPath)) {
    return new Uint8Array(readFileSync(binPath));
  }
  const resp = await fetch(url);
  if (!resp.ok) {
    throw new Error(`HTTP ${resp.status} fetching ${url}`);
  }
  const bytes = new Uint8Array(await resp.arrayBuffer());
  mkdirSync(CACHE_DIR, { recursive: true });
  writeFileSync(binPath, bytes);
  writeFileSync(
    metaPath,
    JSON.stringify({
      status: resp.status,
      mime: resp.headers.get("content-type") || guessMime(url),
      url,
    }),
  );
  return bytes;
}

const land = JSON.parse(readFileSync(LAND_PATH, "utf8"));
// Combine pinned + games + supplemental (matching android/catalog/sources.ts) and exclude Christmas Crunchy Candy.
const seenSlugs = new Set<string>();
const catalogGames = [
  ...((land.pinned as any[]) ?? []),
  ...((land.games as any[]) ?? []),
  ...((land.supplemental as any[]) ?? []),
].filter((g) => {
  if (!g?.slug || g.slug === "christmas-crunchy-candy-w75wp7gdb54j" || seenSlugs.has(g.slug)) {
    return false;
  }
  seenSlugs.add(g.slug);
  return true;
});

const allPlans: Record<string, Modules> = {};

for (const game of catalogGames) {
  if (game.roomRequired) continue;
  const base = new URL(".", game.playUrl);
  const modules: Modules = {};
  const work: string[] = [game.entry];
  await downloadAndCache(game.playUrl);

  while (work.length > 0) {
    const batch = [...new Set(work.splice(0, 4))].filter(
      (k) => !Object.prototype.hasOwnProperty.call(modules, k),
    );
    await Promise.all(
      batch.map(async (relPath) => {
        const url = new URL(relPath, base);
        const bytes = await downloadAndCache(url.href);
        const isEntry = relPath === game.entry;
        const { plan, children } = planVitaModule(
          bytes,
          isEntry ? game.renderer : undefined,
        );
        if (isEntry && plan.sha256 !== game.entrySha256) {
          throw new Error(
            `SHA-256 mismatch for ${game.slug}: expected ${game.entrySha256}, got ${plan.sha256}`,
          );
        }
        modules[relPath] = plan;
        for (const child of children) {
          const dep = new URL(child, url);
          if (!dep.href.startsWith(base.href)) {
            throw new Error(`Import escaped version root in ${game.slug}: ${child}`);
          }
          work.push(dep.href.slice(base.href.length));
        }
      }),
    );
  }

  allPlans[game.slug] = Object.fromEntries(
    Object.entries(modules).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
  );
  console.log(
    `[prepare-vita] ${game.slug}: ${modules[game.entry]?.path} (${Object.keys(modules).length} modules, ${modules[game.entry]?.edits.length} edits)`,
  );
}

mkdirSync(resolve(THREERT_ROOT, "console/vita/catalog"), { recursive: true });
const outSource =
  `// Auto-generated by console/vita/tools/prepare-vita.ts — DO NOT EDIT MANUALLY.\n` +
  `// Contains only verified SHA-256 digests, catalog metadata, and AST edit offsets.\n` +
  `import type { Modules } from "../../../android/runtime/modules.ts";\n\n` +
  `export const VITA_CATALOG_GAMES = ${JSON.stringify(catalogGames, null, 2)} as const;\n\n` +
  `export const VITA_MODULE_PLANS: Record<string, Modules> = ${JSON.stringify(allPlans)};\n`;

writeFileSync(OUT_TS_PATH, outSource);
console.log(`[prepare-vita] Wrote ${OUT_TS_PATH}`);
