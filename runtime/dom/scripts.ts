// The scripts of a page that is itself the game's entry, in the order the HTML
// standard gives them: classic scripts as the parser meets them, then the
// deferred ones and the modules, which the build has joined into one. The
// parser is through before the first of them runs, so a script can already
// see the elements below it.
import { fire } from "../js/core/fire.ts";
import { scriptKind } from "./script-kind.ts";

export interface ScriptHost {
  /** Runs a classic script, that of the element. What it declares is there for the scripts after it. */
  evaluate(source: string, url: string, script: Element): void;
  /** The text of a file in the package. */
  read(url: URL): string | undefined;
  modules(): Promise<unknown>;
}

export async function runScripts(doc: any, host: ScriptHost) {
  function run(script: Element) {
    const src = script.getAttribute("src");
    let source: string | undefined = script.textContent ?? "", url = doc.URL;
    if (src !== null) {
      const from = src && URL.canParse(src, doc.baseURI) ? new URL(src, doc.baseURI) : undefined;
      source = from && host.read(from);
      if (source === undefined) {
        console.error(`The page's script ${src} is not in the package`);
        fire(script, new Event("error"));
        return;
      }
      url = from!.href;
    }
    doc.currentScript = script;
    // (One that fails does not stop the next.)
    try { host.evaluate(source, url, script); } catch (e) { reportError(e); }
    doc.currentScript = null;
    if (src !== null) fire(script, new Event("load"));
  }
  const scripts: Element[] = Array.from(doc.querySelectorAll("script"));
  const of = (wanted: string) => scripts.filter(script => scriptKind(script) === wanted);
  doc.currentScript = null;
  doc.readyState = "loading";
  of("classic").forEach(run);
  doc.readyState = "interactive";
  fire(doc, new Event("readystatechange"));
  of("deferred").forEach(run);
  if (of("module").length) await host.modules();
}
