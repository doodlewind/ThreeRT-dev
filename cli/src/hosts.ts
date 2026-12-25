// Host contracts for the CLI: the ones in hosts/, or somebody else's by path
// or address (docs/HOSTS.md), and `threert check`.
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join, relative, resolve as absolute } from "node:path";
import { KNOWN_FIELDS } from "../../android/catalog/manifest.ts";
import { HOST_FILE, validateHost, type HostContract } from "../../contracts/host.ts";
import { isCollection, validateCollection, validateHostFields, type Collection } from "../../contracts/project.ts";
import { parseRef } from "../../contracts/ref.ts";
import { checkSections, explain, resolve, type Resolution } from "../../contracts/resolve.ts";
import { sentence, unknownKeywords, type JsonSchema } from "../../contracts/schema.ts";
import { REPO } from "./bundle.ts";
import { validateManifest } from "./manifest.ts";

export interface Host { contract: HostContract; sections: Record<string, JsonSchema>; from: string }

const HOSTS = join(REPO, "hosts");
export const hostIds = () => readdirSync(HOSTS).filter(id => existsSync(join(HOSTS, id, HOST_FILE))).sort();

async function read(at: string): Promise<unknown> {
  let text: string;
  if (/^https:/.test(at)) {
    const r = await fetch(at);
    if (!r.ok) throw new Error(`${at}: ${r.status}`);
    text = await r.text();
  } else {
    if (!existsSync(at)) throw new Error(`${at} does not exist`);
    text = readFileSync(at, "utf8");
  }
  try { return JSON.parse(text); } catch (e) { throw new Error(`${at} is not valid JSON: ${(e as Error).message}`); }
}

/** A built-in host's id, the path of a threert.host.json (or its folder), or its https address. */
export async function loadHost(name: string): Promise<Host> {
  let at = name;
  if (!/^https:/.test(name)) {
    const path = absolute(name);
    at = hostIds().includes(name) ? join(HOSTS, name, HOST_FILE) : existsSync(path) && statSync(path).isDirectory() ? join(path, HOST_FILE) : path;
    if (!existsSync(at)) throw new Error(`No host ${name}. ThreeRT has ${hostIds().join(", ")}; another one is the path or https address of its ${HOST_FILE}`);
  }
  const raw = await read(at), problems = validateHost(raw, KNOWN_FIELDS);
  if (problems.length) throw new Error(`${at}:\n  ${problems.join("\n  ")}`);
  const contract = raw as HostContract, sections: Record<string, JsonSchema> = {};
  for (const [key, s] of Object.entries(contract.sections ?? {})) {
    sections[key] = typeof s.schema !== "string" ? s.schema : await read(/^https:/.test(at) ? new URL(s.schema, at).href : join(dirname(at), s.schema)) as JsonSchema;
    const strange = unknownKeywords(sections[key]);
    if (strange.length) throw new Error(`${at}: the schema of ${key} cannot be used (docs/HOSTS.md lists the keywords):\n  ${strange.map(sentence).join("\n  ")}`);
  }
  return { contract, sections, from: at };
}

export interface Report {
  /** Relative to where the check began: "" or "songs/yoru". */
  folder: string;
  name: string;
  problems: string[];
  /** Per host asked about, or per host in hosts/. */
  hosts: { id: string; resolution: Resolution }[];
}

function readProject(folder: string): unknown {
  const file = join(folder, "threert.json");
  if (!existsSync(file)) throw new Error(`No threert.json in ${folder}`);
  try { return JSON.parse(readFileSync(file, "utf8")); } catch (e) { throw new Error(`${file} is not valid JSON: ${(e as Error).message}`); }
}

function checkProject(root: string, folder: string, raw: unknown, hosts: Host[], one: boolean): Report {
  const m = raw as Record<string, unknown>, embedded = one && hosts[0].contract.form === "embedded";
  const sections = hosts.flatMap(h => Object.keys(h.sections));
  return {
    folder: relative(root, folder), name: String(m?.name ?? folder),
    problems: validateManifest(raw, folder, { embedded, sections }),
    // (Fields that are wrong in themselves are among the problems already; no host can say more about them.)
    hosts: m && typeof m === "object" && !validateHostFields(m).length ? hosts.map(h => ({ id: h.contract.id, resolution: resolve(m, h.contract, h.sections) })) : [],
  };
}

/** A project, or a collection and every project of its own folders. */
export async function check(root: string, hostName?: string): Promise<Report[]> {
  const hosts = hostName ? [await loadHost(hostName)] : await Promise.all(hostIds().map(loadHost)), raw = readProject(root);
  if (!isCollection(raw)) return [checkProject(root, root, raw, hosts, !!hostName)];
  const names = hosts.flatMap(h => Object.entries(h.contract.sections ?? {}).filter(([, s]) => s.in === "collection").map(([n]) => n));
  const problems = validateCollection(raw, names);
  for (const h of hosts) problems.push(...checkSections(raw as unknown as Record<string, unknown>, h.contract, h.sections, "collection").map(sentence));
  const out: Report[] = [{ folder: "", name: (raw as Collection).name ?? root, problems, hosts: [] }];
  for (const text of Array.isArray(raw.contents) ? raw.contents : []) {
    const ref = parseRef(text);
    if (ref?.kind !== "folder") continue; // another repository's is that repository's to check
    const folder = join(root, ref.path);
    if (!existsSync(join(folder, "threert.json"))) { problems.push(`contents: ${text} has no threert.json`); continue; }
    const project = readProject(folder);
    if (isCollection(project)) problems.push(`contents: ${text} is a collection itself`);
    else out.push(checkProject(root, folder, project, hosts, !!hostName));
  }
  return out;
}

/** Prints the reports; false when something is wrong. `asked`: one host was named, so it has to fit. */
export function print(reports: Report[], asked: boolean, log: (line: string) => void = console.log): boolean {
  let good = true;
  for (const r of reports) {
    const fits = r.hosts.filter(h => h.resolution.ok);
    const ok = !r.problems.length && (!asked || fits.length === r.hosts.length);
    good &&= ok;
    log(`${ok ? "✓" : "✗"} ${r.name}${r.folder ? `  ${r.folder}` : ""}`);
    for (const p of r.problems) log(`    ${p}`);
    for (const { id, resolution } of r.hosts) {
      if (resolution.ok) {
        const { plan } = resolution, notes = plan.notes.map(explain);
        log(`    ${id}: ${plan.viewport.size.join(" × ")}${plan.viewport.fixed ? "" : `, ${plan.viewport.min.join(" × ")} to ${plan.viewport.max.join(" × ")}`}${notes.length ? `  (${notes.join("; ")})` : ""}`);
      } else if (asked) for (const d of resolution.diagnostics) log(`    ${d.level === "error" ? "" : "note: "}${explain(d)}  [${d.code}]`);
      else log(`    ${id}: no, ${explain(resolution.diagnostics.find(d => d.level === "error")!)}`);
    }
  }
  return good;
}
