// The first module of a package whose entry is a page (cli/src/package.ts). The page's modules are the package's script, and
// a client evaluates that alone, so its classic scripts run from in there, before the modules, as they do in a browser.
import { runScripts, type ScriptHost } from "../../runtime/dom/scripts.ts";

const run = (host: Omit<ScriptHost, "modules">) => void runScripts(document, { ...host, modules: async () => {} });
const address = (src: string) => new URL(src, document.baseURI).href;

/**
 * Evaluates them. `files`: the `src` of those that are files of the package. A client may read others from its server,
 * unchecked: they do not run.
 */
export async function evaluateScripts(files: string[]) {
  const texts = new Map<string, string>();
  await Promise.all(files.map(async src => {
    const url = address(src), reply = await fetch(url);
    if (reply.ok) texts.set(url, await reply.text());
  }));
  run({
    read: url => texts.get(url.href),
    // (Not called by its own name, `eval` runs a text in the global scope.)
    evaluate: (source, url) => { (0, eval)(source + "\n//# sourceURL=" + url); },
  });
}

/** Runs them where nothing can be evaluated: `made` has each as a function, under its place among the page's scripts. */
export function callScripts(made: Record<number, () => void>) {
  const all = Array.from(document.querySelectorAll("script"));
  const files = new Set(Object.keys(made).map(at => all[+at].getAttribute("src")).filter(src => src !== null).map(address));
  run({
    read: url => files.has(url.href) ? "" : undefined,
    evaluate: (_source, _url, script) => { made[all.indexOf(script as HTMLScriptElement)].call(globalThis); },
  });
}
