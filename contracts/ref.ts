// Where a project lives, and a repository of many (docs/HOSTS.md).
//
//   songs/yoru                               a folder of this repository
//   github:owner/repo                        the project at another repository's root
//   github:owner/repo/songs/yoru@v1.2        a folder of it, at a tag, branch or commit
//
// A folder is a project when it has a threert.json with an `entry`. A
// threert.json with `contents` and no `entry` is a collection: the list of the
// projects the repository offers, its own and other people's. One repository
// can so be one project, an album of them, or a selection that mostly points
// elsewhere. Collections do not nest.

export type Ref =
  | { kind: "folder"; path: string }
  | { kind: "github"; owner: string; repo: string; path: string; at?: string };

const PART = /^[^\\/@?#:*"<>|\p{Cc}]{1,100}$/u;
const folder = (path: string) => path.split("/").every(p => PART.test(p) && p !== "." && p !== ".." && !p.startsWith(".")) && path.length <= 300;

/** Undefined when it is neither form. */
export function parseRef(text: unknown): Ref | undefined {
  if (typeof text !== "string") return;
  const s = text.normalize("NFC");
  if (!s.startsWith("github:")) return folder(s) ? { kind: "folder", path: s } : undefined;
  const m = /^github:([A-Za-z0-9](?:[A-Za-z0-9-]{0,38}))\/([A-Za-z0-9._-]{1,100})(?:\/([^@]+))?(?:@([A-Za-z0-9][A-Za-z0-9._\/-]{0,199}))?$/.exec(s);
  if (!m || m[2] === "." || m[2] === ".." || (m[3] && !folder(m[3])) || m[4]?.includes("..")) return;
  return { kind: "github", owner: m[1], repo: m[2].replace(/\.git$/, ""), path: m[3] ?? "", ...(m[4] ? { at: m[4] } : {}) };
}

/** A page of github.com as people copy it, or a ref: what an "Add from GitHub" field takes. */
export function readRef(text: string): Extract<Ref, { kind: "github" }> | undefined {
  const s = text.trim(), direct = parseRef(s);
  if (direct?.kind === "github") return direct;
  const m = /^(?:https?:\/\/)?(?:www\.)?github\.com\/([^/\s]+)\/([^/\s?#]+)(?:\/tree\/([^/\s?#]+)(?:\/([^?#]+?))?)?\/?(?:[?#].*)?$/.exec(s) ?? /^([^/\s:]+)\/([^/\s:]+)$/.exec(s);
  if (!m) return;
  let path = m[4]; try { path = path && decodeURIComponent(path); } catch { return; }
  const ref = parseRef(`github:${m[1]}/${m[2].replace(/\.git$/, "")}${path ? "/" + path : ""}${m[3] ? "@" + m[3] : ""}`);
  return ref?.kind === "github" ? ref : undefined;
}

export function writeRef(ref: Ref): string {
  return ref.kind === "folder" ? ref.path : `github:${ref.owner}/${ref.repo}${ref.path ? "/" + ref.path : ""}${ref.at ? "@" + ref.at : ""}`;
}

/** The same place whatever its version: what a program that keeps settings for a project keys them by. */
export function placeOf(ref: Ref): string {
  return ref.kind === "folder" ? ref.path : `github:${ref.owner.toLowerCase()}/${ref.repo.toLowerCase()}${ref.path ? "/" + ref.path : ""}`;
}

/** A folder named in a repository, as a place of its own: "songs/yoru" in github:a/b@v1 is github:a/b/songs/yoru@v1. */
export function within(base: Ref | undefined, ref: Ref): Ref {
  if (!base || ref.kind === "github") return ref;
  const path = [base.path, ref.path].filter(Boolean).join("/");
  return { ...base, path };
}
