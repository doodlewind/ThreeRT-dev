import assert from "node:assert/strict";
import { test } from "node:test";
import { windowsJscDef } from "../../windows-jsc.ts";

const cycle = "?cycle@RunLoop@WTF@@SA?AW4CycleResult@12@I@Z";

test("Windows development and release builds import the same C API and run loop", () => {
  const names = ["JSValueMakeNull", "JSEvaluateScript", cycle, "?unrelated@WTF@@", "JSValueMakeNull"];
  const dumpbin = names.map((s, i) => `    ${i}    1 00100ABC ${s}\r\n`).join("");
  const llvm = names.map(s => `Export {\n  Name: ${s}\n  RVA: 0x8E4\n}\n`).join("");
  const expected = `LIBRARY JavaScriptCore.dll\nEXPORTS\nJSEvaluateScript\nJSValueMakeNull\n${cycle}\n`;
  for (const text of [dumpbin, llvm]) {
    assert.equal(windowsJscDef(text, "test.dll"), expected);
    assert.throws(() => windowsJscDef(text.replace(cycle, cycle + "2"), "test.dll"), /RunLoop::cycle/);
    assert.throws(() => windowsJscDef(text.replace("JSEvaluateScript", "missing"), "test.dll"), /C exports/);
  }
});
