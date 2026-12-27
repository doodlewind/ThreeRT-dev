// The names of a program in a module that it shares with the programs of other materials.

/** What the code of a program reads of the shader around it. A name of the program must not stand in front of these. */
export const TAKEN = "i m o p mp fx hit vert base motion source placement properties normalOut".split(" ");

/**
 * Whatever `helpers` declares for the whole module gets the name of its program in front. Gives the helpers with these
 * names, and the function that writes the names into the rest of the program.
 */
export function ownNames(helpers: string, program: string) {
  const functions: string[] = [],
    others: string[] = [];
  let depth = 0;
  for (const [text, kind, name] of helpers
    .replace(/\/\/[^\n]*|\/\*[\s\S]*?\*\//g, "")
    .matchAll(/[{}]|\b(fn|struct|alias|const|override|var(?:\s*<[^>]*>)?)\s+(\w+)/g)) {
    if (text === "{") depth++;
    else if (text === "}") depth--;
    else if (!depth) (kind === "fn" ? functions : others).push(name!);
  }
  const write = (code: string, others: string[]) => {
    const uses: string[] = [];
    // A variable can have the name of a function,
    if (functions.length) uses.push(`\\b(?:${functions.join("|")})\\b(?=\\s*\\()`);
    // and a member that of anything: it comes after a dot, or before a colon in the braces of its struct.
    if (others.length) uses.push(`(?<![.\\w])(?:${others.join("|")})\\b(?!\\s*:[^(){};=]*\\})`);
    return uses.length ? code.replace(new RegExp(uses.join("|"), "g"), name => `${program}_${name}`) : code;
  };
  const read = others.filter(name => !TAKEN.includes(name));
  return { helpers: write(helpers, others), rename: (code: string) => write(code, read) };
}
