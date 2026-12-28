// The film of a prepared scene, in numbers: for whoever has no three.js, as a script on a console.

/** AgX as three.js has it (agxToneMapping) and the step to sRGB in one, for whoever has little time: a polynomial of its
 *  logarithm, two powers and four matrices become a root for each colour and two sums. `grey` of all three colours goes into each,
 *  then `(x - less) / sqrt(x (x + a) + b)`, then `much` of that without `off` of all three. On 20 000 colours it is off by 2 of 255
 *  on average and by 5 for 19 of 20; only the darkest pure blue is off by up to 44, in its red. */
export const FILM = { grey: [0.12027, 0.23668, 0.145], a: 0.79251, b: 0.00224, less: 0.0062, much: 1.33931, off: [0.08211, 0.19933, 0.05663] } as const;
/** A colour of light as the display shows it. */
export function filmed(light: readonly number[]): [number, number, number] {
  const { grey, a, b, less, much, off } = FILM, seen = [0, 0, 0], shown: [number, number, number] = [0, 0, 0];
  const all = grey[0]! * light[0]! + grey[1]! * light[1]! + grey[2]! * light[2]!;
  for (let k = 0; k < 3; k++) {
    const x = light[k]! + all;
    seen[k] = (x - less) / Math.sqrt(x * (x + a) + b);
  }
  const gone = off[0]! * seen[0]! + off[1]! * seen[1]! + off[2]! * seen[2]!;
  for (let k = 0; k < 3; k++) shown[k] = Math.min(1, Math.max(0, much * seen[k]! - gone));
  return shown;
}
