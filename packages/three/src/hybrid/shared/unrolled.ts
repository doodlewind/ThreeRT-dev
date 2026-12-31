/** A loop of a few rounds, written out: `round` is the text of one, and `counter` the name of its number. A shader compiler
 * does this by itself, but not here: every loop gets a check that it ends at some time, and behind it the compiler no
 * longer sees how soon. What stays are the jumps, and array elements that are looked up by number. Where every pixel goes
 * through such a loop many times, they cost more than its work. A round can't have a `continue` or a `break`. */
export const unrolled = (counter: string, rounds: number, round: string) =>
  Array.from({ length: rounds }, (_, i) => `{ const ${counter} = ${i}u; ${round} }`).join("\n");
