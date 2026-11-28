// console → native log (stderr of the app process).
const sys = __native.sys;

function inspect(v: unknown, depth = 0, seen = new Set<unknown>()): string {
  if (typeof v === "string") return depth ? JSON.stringify(v) : v;
  if (typeof v === "function") return `[Function ${v.name || "anonymous"}]`;
  if (typeof v !== "object" || v === null) return String(v);
  if (v instanceof Error) return v.stack ? `${v.name}: ${v.message}\n${v.stack}` : `${v.name}: ${v.message}`;
  if (seen.has(v)) return "[Circular]";
  if (depth > 2) return Array.isArray(v) ? "[Array]" : "[Object]";
  seen.add(v);
  try {
    if (Array.isArray(v)) return `[${v.slice(0, 50).map((x) => inspect(x, depth + 1, seen)).join(", ")}${v.length > 50 ? ", …" : ""}]`;
    if (ArrayBuffer.isView(v)) return `${v.constructor.name}(${(v as any).length})`;
    if (v instanceof Map) return `Map(${v.size})`;
    if (v instanceof Set) return `Set(${v.size})`;
    const tag = (v as any).constructor?.name;
    if (tag && /^HTML|Element$|^Text$|^Document$/.test(tag)) return `<${(v as any).tagName?.toLowerCase?.() ?? tag}>`;
    const entries = Object.keys(v as object).slice(0, 30).map((k) => `${k}: ${inspect((v as any)[k], depth + 1, seen)}`);
    return `${tag && tag !== "Object" ? tag + " " : ""}{ ${entries.join(", ")} }`;
  } catch { return "[object]"; }
}

function format(args: unknown[]) {
  if (typeof args[0] === "string" && /%[sdifoOc]/.test(args[0])) {
    let i = 1;
    const head = (args[0] as string).replace(/%[sdifoOc]/g, (m) => {
      if (m === "%c") { i++; return ""; }
      const a = args[i++];
      return m === "%d" || m === "%i" ? String(parseInt(String(a))) : m === "%f" ? String(Number(a)) : inspect(a, 1);
    });
    return [head, ...args.slice(i).map((a) => inspect(a))].join(" ");
  }
  return args.map((a) => inspect(a)).join(" ");
}

const counts = new Map<string, number>();
const times = new Map<string, number>();
export const console = {
  log: (...a: unknown[]) => sys.log("log", format(a)),
  info: (...a: unknown[]) => sys.log("info", format(a)),
  debug: (...a: unknown[]) => sys.log("debug", format(a)),
  warn: (...a: unknown[]) => sys.log("warn", format(a)),
  error: (...a: unknown[]) => sys.log("error", format(a)),
  trace: (...a: unknown[]) => sys.log("debug", format(a) + "\n" + new Error().stack),
  assert: (c: unknown, ...a: unknown[]) => { if (!c) sys.log("error", "Assertion failed: " + format(a)); },
  table: (d: unknown) => sys.log("log", inspect(d)),
  dir: (d: unknown) => sys.log("log", inspect(d)),
  group: (...a: unknown[]) => sys.log("log", format(a)),
  groupCollapsed: (...a: unknown[]) => sys.log("log", format(a)),
  groupEnd: () => {},
  count: (l = "default") => { const n = (counts.get(l) ?? 0) + 1; counts.set(l, n); sys.log("log", `${l}: ${n}`); },
  time: (l = "default") => { times.set(l, sys.now()); },
  timeEnd: (l = "default") => { const t = times.get(l); if (t !== undefined) sys.log("log", `${l}: ${(sys.now() - t).toFixed(2)}ms`); times.delete(l); },
  timeLog: (l = "default") => { const t = times.get(l); if (t !== undefined) sys.log("log", `${l}: ${(sys.now() - t).toFixed(2)}ms`); },
};
