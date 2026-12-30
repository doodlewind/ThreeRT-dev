// A classic script as a function, for a host that compiles its scripts before (iphone/README.md) and so can evaluate none:
// what the script declares with `var` or `function` at its top, and what it sets without declaring it, are properties of the
// global object, where the scripts after it look. The page calls the function with that object as `this`.
//
// As in the compiled page's other scripts (build.ts), the code is strict, and a name that nobody has declared reads as undefined.
import { transformSync } from "esbuild";
import ts from "typescript";
import { namesOf } from "./build.ts";

/** A module whose default export is the function. It throws for a script that is not strict JavaScript. */
export function classicModule(source: string): string {
  const file = ts.createSourceFile("script.js", source, ts.ScriptTarget.Latest, false, ts.ScriptKind.JS);
  const names = new Set<string>(), functions: string[] = [], edits: { from: number; to: number; code: string }[] = [];
  const text = (from: number, to: number) => source.slice(from, to), start = (node: ts.Node) => node.getStart(file);

  function declare(name: ts.BindingName) {
    if (ts.isIdentifier(name)) names.add(name.text);
    else for (const part of name.elements) if (!ts.isOmittedExpression(part)) declare(part.name);
  }
  /** `var a = 1, b, {c} = d` as the assignments that it makes. */
  function assignments(list: ts.VariableDeclarationList) {
    for (const { name } of list.declarations) declare(name);
    return list.declarations.filter(one => one.initializer).map(one => text(start(one), one.end)).join(", ");
  }
  const isVar = (node: ts.Node | undefined): node is ts.VariableDeclarationList => !!node && ts.isVariableDeclarationList(node) && !(node.flags & ts.NodeFlags.BlockScoped);
  function visit(node: ts.Node) {
    if (ts.isFunctionLike(node) || ts.isClassLike(node)) return;
    if (ts.isVariableStatement(node)) {
      if (!isVar(node.declarationList)) return;
      const made = assignments(node.declarationList);
      // (A statement that starts with a bracket would go on with the line before it.)
      edits.push({ from: start(node), to: node.end, code: made ? `void (${made});` : ";" });
      return;
    }
    if (ts.isForStatement(node) && isVar(node.initializer)) {
      const made = assignments(node.initializer);
      edits.push({ from: start(node.initializer), to: node.initializer.end, code: made && `(${made})` });
    } else if ((ts.isForInStatement(node) || ts.isForOfStatement(node)) && isVar(node.initializer)) {
      const { name } = node.initializer.declarations[0];
      declare(name);
      edits.push({ from: start(node.initializer), to: node.initializer.end, code: text(start(name), name.end) });
    }
    ts.forEachChild(node, visit);
  }
  for (const node of file.statements) {
    if (!ts.isFunctionDeclaration(node) || !node.name) { visit(node); continue; }
    // There from the start, and under this name where the script may give it another value.
    const { text: name } = node.name;
    functions.push(`globalThis.${name} = ({ ${name}: ${text(start(node), start(node.name))}${text(node.name.end, node.end)} }).${name};`);
    edits.push({ from: start(node), to: node.end, code: ";" });
  }

  let body = "", at = 0;
  for (const { from, to, code } of edits) { body += text(at, from) + code; at = to; }
  body += text(at, source.length);
  const all = `export default function () {
for (const name of ${JSON.stringify([...names])}) if (!(name in globalThis)) globalThis[name] = undefined;
${functions.join("\n")}
${body}
}`;
  // A name that nothing here declares is the global object's.
  const define = Object.fromEntries(namesOf(all).filter(name => name !== "globalThis").map(name => [name, "globalThis." + name]));
  return transformSync(all, { define, format: "esm", target: "esnext", legalComments: "inline", logLevel: "silent" }).code;
}
