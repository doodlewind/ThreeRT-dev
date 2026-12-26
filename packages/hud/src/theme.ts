/** Colours as #rrggbbaa, sizes in logical pixels: what both ways of drawing have in common. */
export const theme = {
  ink: "#fff8ecff",
  accent: "#ffd297ff",
  /** Words and icons on `accent`. */
  dark: "#1d2025ff",
  glass: "#0e1319bd",
  line: "#ffffff40",
  ring: "#fffcf194",
  well: "#12171e55",
  knob: "#fff8ecb0",
  button: { height: 44, gap: 6, icon: 16, stroke: 1.8, text: 12 },
  /** Of a stick's radius: how far the thumb goes from its middle, and the radius of the disc under it. */
  stick: { throw: 0.68, knob: 0.34, border: 1.5, text: 10 },
} as const;
