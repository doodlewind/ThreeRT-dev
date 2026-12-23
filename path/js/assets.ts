// `URL.createObjectURL` / `blob:` registry + local `--assets` `fetch` + `HTMLImageElement` (`Image`)
// so official `THREE.GLTFLoader`, `HDRLoader`, `EXRLoader`, and `TextureLoader` run unmodified!

const g = globalThis as Record<string, any>;

function makeBytesResponse(buf: ArrayBuffer, mime = "application/octet-stream", url = ""): any {
  if (typeof g.Response === "function") {
    return new g.Response(buf, { status: 200, statusText: "OK", headers: { "content-type": mime } });
  }
  return {
    ok: true,
    status: 200,
    statusText: "OK",
    url,
    headers: { get: (k: string) => (k.toLowerCase() === "content-type" ? mime : null) },
    arrayBuffer: () => Promise.resolve(buf),
    bytes: () => Promise.resolve(new Uint8Array(buf)),
    blob: () =>
      Promise.resolve(
        typeof g.Blob === "function"
          ? new g.Blob([buf], { type: mime })
          : { type: mime, size: buf.byteLength, arrayBuffer: () => Promise.resolve(buf) },
      ),
    text: () => Promise.resolve(new TextDecoder().decode(buf)),
    json: () => Promise.resolve(JSON.parse(new TextDecoder().decode(buf))),
  };
}

function guessMime(path: string): string {
  const lower = path.toLowerCase();
  if (lower.endsWith(".png")) return "image/png";
  if (lower.endsWith(".jpg") || lower.endsWith(".jpeg")) return "image/jpeg";
  if (lower.endsWith(".webp")) return "image/webp";
  if (lower.endsWith(".glb")) return "model/gltf-binary";
  if (lower.endsWith(".gltf") || lower.endsWith(".json")) return "application/json";
  if (lower.endsWith(".hdr")) return "image/vnd.radiance";
  if (lower.endsWith(".exr")) return "image/x-exr";
  return "application/octet-stream";
}

/** Local files come from `readAsset`, anything else from the runtime's own `fetch`. */
export function installAssets(readAsset: (path: string) => ArrayBuffer | null): void {
  const blobRegistry = new Map<string, Blob>();
  let blobSeq = 0;

  if (g.URL) {
    g.URL.createObjectURL = (obj: Blob) => {
      const url = `blob:threert/${++blobSeq}`;
      blobRegistry.set(url, obj);
      return url;
    };
    g.URL.revokeObjectURL = (url: string) => {
      blobRegistry.delete(String(url));
    };
  }

  const baseFetch: ((input: any, init?: any) => Promise<any>) | undefined = g.fetch;

  g.fetch = async (input: any, init?: any): Promise<any> => {
    const rawUrl = typeof input === "string" ? input : typeof input?.url === "string" ? input.url : String(input);

    if (rawUrl.startsWith("blob:")) {
      const blob = blobRegistry.get(rawUrl);
      if (!blob) throw new TypeError(`fetch: unknown or revoked blob URL ${rawUrl}`);
      const buf = await blob.arrayBuffer();
      return makeBytesResponse(buf, blob.type || "application/octet-stream", rawUrl);
    }

    {
      let relPath: string | null = null;
      if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(rawUrl)) {
        relPath = rawUrl.split("?")[0]!.split("#")[0]!;
      } else if (rawUrl.startsWith("http://localhost/") || rawUrl.startsWith("file://")) {
        try {
          const parsed = new g.URL(rawUrl);
          relPath = decodeURIComponent(parsed.pathname).replace(/^\/+/, "");
        } catch {
          relPath = null;
        }
      }
      if (relPath) {
        const localBuf = readAsset(relPath);
        if (localBuf) {
          return makeBytesResponse(localBuf, guessMime(relPath), rawUrl);
        }
      }
    }

    if (baseFetch) {
      return baseFetch(input, init);
    }
    throw new TypeError(`fetch: cannot load ${rawUrl}`);
  };
}
