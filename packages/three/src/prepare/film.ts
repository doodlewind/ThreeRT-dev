// The film of a prepared scene, in numbers: for whoever has no three.js, as a script on a console.

/** AgX as three.js has it (agxToneMapping) and the step to sRGB in one, for a phone: a polynomial of its logarithm, two
 *  powers and four matrices become a fraction and two. On 20 000 colours it is off by 2 of 255 on average, by 7 at most.
 *  The matrices by rows; the fraction's four factors and what is taken off. */
export const FILM = { into: [0.5448, 0.3738, 0.0814, 0.1404, 0.7541, 0.1054, 0.0888, 0.1789, 0.7323], curve: [12.7313, 9.1986, 12.3313, 14.6495, 0.0131], out: [1.9649, -0.8559, -0.1088, -0.2994, 1.3264, -0.027, -0.1644, -0.2382, 1.4025] } as const;
/** A colour of light as the display shows it. */
export function filmed(light: readonly number[]): [number, number, number] {
  const { into, curve, out } = FILM, a = curve[0], b = curve[1], c = curve[2], d = curve[3], less = curve[4];
  const seen = [0, 0, 0], shown: [number, number, number] = [0, 0, 0];
  for (let k = 0; k < 3; k++) {
    const x = into[3 * k]! * light[0]! + into[3 * k + 1]! * light[1]! + into[3 * k + 2]! * light[2]!;
    seen[k] = Math.max(0, (x * (a * x + b) - less) / (x * (c * x + d) + 1));
  }
  for (let k = 0; k < 3; k++) shown[k] = Math.min(1, Math.max(0, out[3 * k]! * seen[0]! + out[3 * k + 1]! * seen[1]! + out[3 * k + 2]! * seen[2]!));
  return shown;
}
