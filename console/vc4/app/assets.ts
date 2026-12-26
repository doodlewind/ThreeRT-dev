// `@pocketjs/framework/pak` for the showcase: an asset is a file of the build.
declare const __asset: ((name: string) => Uint8Array | undefined) | undefined;

export const hasPack = (): boolean => typeof __asset === "function";
export function get(key: string): Uint8Array {
  const bytes = __asset?.(key.replace(":", "."));
  if (!bytes) throw new Error(`no asset ${key}`);
  return bytes;
}
