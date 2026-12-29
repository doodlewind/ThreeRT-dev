// Takes the methods out of a module that nothing in it ever names. A class of a library comes whole, for a bundler cannot know
// who calls what; compiled ahead of time every method costs a console memory, and its linker has an end.
//
// A name counts wherever it stands but where a method of a class is made: after a dot, in a string, in a pattern. What a
// method that stays says counts too, until nothing new comes up.
import ts from "typescript";

/** Those that the language itself calls. */
const ASKED = ["constructor", "toString", "valueOf", "then", "next", "return"];
export function unused(code: string) {
  const source = ts.createSourceFile("app.js", code, ts.ScriptTarget.ES2022, false, ts.ScriptKind.JS);
  const said = new Set(ASKED), waiting = new Map<string, ts.Node[]>(), todo: ts.Node[] = [source];
  const name = (n: ts.Node) => (ts.isMethodDeclaration(n) || ts.isGetAccessor(n) || ts.isSetAccessor(n)) && ts.isClassLike(n.parent) && (ts.isIdentifier(n.name) || ts.isPrivateIdentifier(n.name) || ts.isStringLiteral(n.name)) ? n.name.text : undefined;
  const say = (text: string) => {
    if (said.has(text)) return;
    said.add(text);
    if (text === "stringify") say("toJSON");
    todo.push(...waiting.get(text) ?? []);
    waiting.delete(text);
  };
  const visit = (n: ts.Node, parent?: ts.Node) => {
    if (parent) (n as { parent: ts.Node }).parent = parent;
    const method = parent && name(n);
    if (method !== undefined && method !== "" && !said.has(method as string)) { waiting.set(method as string, [...waiting.get(method as string) ?? [], n]); return; }
    within(n);
  };
  const within = (n: ts.Node) => {
    const own = n.parent ? name(n) : undefined;
    if (ts.isIdentifier(n) || ts.isPrivateIdentifier(n) || ts.isStringLiteralLike(n)) say(n.text);
    ts.forEachChild(n, (c) => { if (own === undefined || c !== (n as ts.MethodDeclaration).name) visit(c, n); });
  };
  while (todo.length) within(todo.pop()!);
  const cuts = [...waiting.values()].flat().map((n) => [n.getFullStart(), n.end] as const).sort((a, b) => b[0] - a[0]);
  for (const [from, to] of cuts) code = code.slice(0, from) + code.slice(to);
  return code;
}

/**
 * tsn finds out which of Node's modules a script needs from the words in it. A variable with such a name brings all of
 * `crypto` or of the web's streams along, some megabytes of C. Variables get another name here; `Math.sign` is play/page.ts's.
 */
const WORDS = new Set(["sign", "stream"]);
export function respelt(code: string): string {
  const source = ts.createSourceFile("app.js", code, ts.ScriptTarget.ES2022, true, ts.ScriptKind.JS), at: [number, number, string][] = [];
  const visit = (n: ts.Node) => {
    if (ts.isIdentifier(n) && WORDS.has(n.text)) {
      const p = n.parent, key = "name" in p && p.name === n || "propertyName" in p && p.propertyName === n;
      if (ts.isShorthandPropertyAssignment(p)) at.push([n.getStart(), n.end, `${n.text}: ${n.text}_`]);
      else if (ts.isBindingElement(p) && p.name === n && !p.propertyName && ts.isObjectBindingPattern(p.parent)) at.push([n.getStart(), n.end, `${n.text}: ${n.text}_`]);
      else if (!key || ts.isVariableDeclaration(p) || ts.isParameter(p) || ts.isFunctionLike(p) && !ts.isClassElement(p) || ts.isBindingElement(p) && p.name === n) at.push([n.getStart(), n.end, n.text + "_"]);
    }
    ts.forEachChild(n, visit);
  };
  visit(source);
  for (const [from, to, text] of at.reverse()) code = code.slice(0, from) + text + code.slice(to);
  return code;
}
