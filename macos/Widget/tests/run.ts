// Drives a built widget by its test hooks (macos/Widget/Kit/Hooks.swift), away from the person's own files. It shows a
// window, so it waits until nobody uses the Mac, and closes the widget when they come back.
import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const rest = (ms: number) => new Promise(f => setTimeout(f, ms));
/** Seconds since the last key or movement. */
export const idle = () => +(execFileSync("ioreg", ["-c", "IOHIDSystem"], { encoding: "utf8" }).match(/"HIDIdleTime" = (\d+)/)?.[1] ?? 0) / 1e9;
/** Behind the lock screen WebKit draws nothing. */
export const locked = () => /"CGSSessionScreenIsLocked"=Yes/.test(execFileSync("ioreg", ["-n", "Root", "-d1"], { encoding: "utf8" }));
/** False when the Mac was in use for all of `seconds`. `behindLock`: what needs no web view also runs while it is locked. */
export async function free(seconds: number, behindLock = false): Promise<boolean> {
  for (const end = Date.now() + seconds * 1000; idle() < 45 || (locked() && !behindLock); await rest(3000)) if (Date.now() > end) return false;
  return true;
}
/** Somebody is back at the Mac. */
export class Gone extends Error {}

export interface State {
  pid: number; t: number; toFirstPicture: number; failure: string | null; typing: boolean;
  /** In the last quarter of a second. */
  frames: number; busyMs: number; slowestMs: number;
  widget: { shown: boolean; scale: number; size: [number, number]; pinned: boolean; over: boolean; clicksPass: boolean; key: boolean; cell: number; frame: [number, number, number, number]; number: number; html: boolean; shape: string[] };
  [more: string]: unknown;
}

export class Run<S extends State = State> {
  readonly folder: string;
  private readonly begun = Date.now();
  private shots = 0;
  constructor(app: string, folder: string, env: Record<string, string> = {}, data = join(folder, "data")) {
    this.folder = folder;
    for (const f of ["drive", "state.json", "log.txt"]) rmSync(join(folder, f), { force: true });
    mkdirSync(data, { recursive: true });
    writeFileSync(join(folder, "drive"), "");
    const all = { THREERT_DATA: data, THREERT_DRIVE: join(folder, "drive"), THREERT_STATE: join(folder, "state.json"), ...env }, log = join(folder, "log.txt");
    execFileSync("open", ["-n", "-g", "--stdout", log, "--stderr", log, ...Object.entries(all).flatMap(([k, v]) => ["--env", `${k}=${v}`]), app]);
  }
  get state(): S | null { try { return JSON.parse(readFileSync(join(this.folder, "state.json"), "utf8")); } catch { return null; } }
  do(e: object) { appendFileSync(join(this.folder, "drive"), JSON.stringify(e) + "\n"); }
  /** Waits until it is so. Throws when it takes too long, when the page stopped or when somebody came back. */
  async until(what: string, f: (s: S) => unknown, seconds = 10): Promise<S> {
    for (const t = Date.now(); ; await rest(80)) {
      if (idle() < (Date.now() - this.begun) / 1000 - 3) throw new Gone();
      const s = this.state;
      if (s?.failure) throw new Error(`the page stopped: ${s.failure}`);
      if (s && f(s)) return s;
      if (Date.now() - t > seconds * 1000) throw new Error(`${what}: not after ${seconds} s; ${JSON.stringify({ ...s, widget: { ...s?.widget, shape: undefined } })}`);
    }
  }
  async wait(ms: number) { const t = Date.now(); await this.until("wait", () => Date.now() - t > ms, 999); }
  async click(x: number, y: number, more: object = {}) { this.do({ type: "click", x, y, ...more }); await this.wait(350); }
  async shot(label: string) {
    const file = join(this.folder, `${++this.shots}-${label}.png`);
    if (!locked()) execFileSync("screencapture", ["-x", "-o", `-l${this.state!.widget.number}`, file]);
    return file;
  }
  async close() {
    const pid = this.state?.pid;
    this.do({ type: "quit" });
    await rest(700);
    try { if (pid) process.kill(pid); } catch { /* it is gone */ }
  }
  get log() { const f = join(this.folder, "log.txt"); return existsSync(f) ? readFileSync(f, "utf8") : ""; }
}
