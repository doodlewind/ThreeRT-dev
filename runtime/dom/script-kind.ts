/** Of a <script>, in the document that runs it (scripts.ts) and in the build that looks for it. */
export interface ScriptElement { getAttribute(name: string): string | null; hasAttribute(name: string): boolean }

const javascript = /^(?:(?:application|text)\/(?:x-)?(?:java|ecma)script|text\/(?:javascript1\.[0-5]|jscript|livescript))$/i;

/** When it runs, or that it is no script. */
export function scriptKind(script: ScriptElement) {
  const type = script.getAttribute("type")?.trim() ?? "";
  if (type.toLowerCase() === "module") return "module";
  if (type && !javascript.test(type) || script.hasAttribute("nomodule")) return "data";
  const deferred = script.hasAttribute("src") && script.hasAttribute("defer") && !script.hasAttribute("async");
  return deferred ? "deferred" : "classic";
}
