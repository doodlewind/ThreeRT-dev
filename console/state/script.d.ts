// What a script finds under this name: bundle.ts makes it from the game's own state (--state).
declare module "threert:state" {
  /** Numbers in a row, with the digest that is the first. */
  export const length: number;
  export const digest: number;
  export function write(state: object, row: Float32Array): void;
}
