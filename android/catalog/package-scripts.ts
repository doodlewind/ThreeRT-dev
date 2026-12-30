// The first module of a package whose entry is a page (cli/src/package.ts). The page's modules are the package's script, and
// a client evaluates that alone, so its classic scripts run from in there, before the modules, as they do in a browser.
import { runScripts } from "../../runtime/dom/scripts.ts";

/** The `src` of the scripts that are files of the package. A client may read others from its server, unchecked: they do not run. */
declare const __PAGE_SCRIPTS__: string[];

const texts = new Map<string, string>();
await Promise.all(__PAGE_SCRIPTS__.map(async src => {
  const url = new URL(src, document.baseURI).href, reply = await fetch(url);
  if (reply.ok) texts.set(url, await reply.text());
}));
void runScripts(document, {
  read: url => texts.get(url.href),
  // (Not called by its own name, `eval` runs a text in the global scope.)
  evaluate: (source, url) => { (0, eval)(source + "\n//# sourceURL=" + url); },
  modules: async () => {},
});
