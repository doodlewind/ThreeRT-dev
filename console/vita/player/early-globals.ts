// Installed as the very first ES module import of `console/vita/app/main.tsx` so third-party
// dependencies (`entities` / `htmlparser2` / `linkedom`) see `atob`, `btoa`, and `process.env`
// during top-level module evaluation inside PS Vita QuickJS.

const g = globalThis as any;

const B64_CHARS = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const B64_LUT = new Int16Array(128).fill(-1);
for (let i = 0; i < B64_CHARS.length; i++) {
  B64_LUT[B64_CHARS.charCodeAt(i)] = i;
}

if (typeof g.atob !== "function") {
  g.atob = (b64: string): string => {
    const clean = String(b64 ?? "").replace(/[\r\n\s=]/g, "");
    let acc = 0;
    let bits = 0;
    const chunks: string[] = [];
    let cur = "";
    for (let i = 0; i < clean.length; i++) {
      const code = clean.charCodeAt(i);
      const val = code < 128 ? B64_LUT[code]! : -1;
      if (val < 0) continue;
      acc = (acc << 6) | val;
      bits += 6;
      if (bits >= 8) {
        bits -= 8;
        cur += String.fromCharCode((acc >> bits) & 0xff);
        if (cur.length >= 4096) {
          chunks.push(cur);
          cur = "";
        }
      }
    }
    if (cur) chunks.push(cur);
    return chunks.join("");
  };
}

if (typeof g.btoa !== "function") {
  g.btoa = (bin: string): string => {
    const s = String(bin ?? "");
    let out = "";
    for (let i = 0; i < s.length; i += 3) {
      const a = s.charCodeAt(i) & 0xff;
      const b = i + 1 < s.length ? s.charCodeAt(i + 1) & 0xff : 0;
      const c = i + 2 < s.length ? s.charCodeAt(i + 2) & 0xff : 0;
      const n = (a << 16) | (b << 8) | c;
      out += B64_CHARS[(n >> 18) & 63];
      out += B64_CHARS[(n >> 12) & 63];
      out += i + 1 < s.length ? B64_CHARS[(n >> 6) & 63] : "=";
      out += i + 2 < s.length ? B64_CHARS[n & 63] : "=";
    }
    return out;
  };
}

g.process ??= { env: { NODE_ENV: "production" } };
