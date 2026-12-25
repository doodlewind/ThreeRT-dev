// Finds the mark drawn by hand: three of its coordinates close together, in whatever language. Also for other
// repositories (brand/sync.ts), so it needs nothing but Node.
import { execFileSync } from "node:child_process";
import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { MARK, pathOf, SMALL } from "./mark.ts";

const NUMBERS = [MARK, SMALL].map((g) => [...new Set([...g.mesh, ...pathOf(g.mesh)].flat().map((n) => String(Math.round(n * 100 + 1e-6) / 100)).filter((n) => /\.\d\d$/.test(n)))]);
const NEAR = 240;

export function drawsTheMark(text: string): boolean {
  return NUMBERS.some((set) => {
    const hits = [...text.matchAll(new RegExp(`(?<![\\d.])(?:${set.map((n) => n.replace(".", "\\.")).join("|")})(?!\\d)`, "g"))];
    return hits.some((h, i) => { const near = new Set<string>(); for (let k = i; k < hits.length && hits[k].index - h.index < NEAR; k++) near.add(hits[k][0]); return near.size >= 3; });
  });
}

/** The files of a repository that draw the mark. */
export function copies(root: string, ours: (file: string) => boolean): string[] {
  const files = execFileSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], { cwd: root, encoding: "utf8", maxBuffer: 1 << 28 }).split("\0").filter(Boolean);
  return files.filter((f) => {
    if (ours(f)) return false;
    try {
      const at = statSync(join(root, f));
      if (!at.isFile() || at.size > 3_000_000) return false;
      const b = readFileSync(join(root, f));
      return !b.subarray(0, 4000).includes(0) && drawsTheMark(b.toString("utf8"));
    } catch { return false; }
  });
}
