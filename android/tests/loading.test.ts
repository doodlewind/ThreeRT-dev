import assert from "node:assert/strict";
import { test } from "node:test";
import { installLoading } from "../runtime/loading.ts";

test("the host can render a progress bar while old players keep the status text", () => {
  const messages: object[] = [];
  const rt = {} as { loading(p: { stage: string; fraction: number }): void };
  installLoading(rt, m => messages.push(m));
  rt.loading({ stage: "  Prepare  ", fraction: -1 });
  rt.loading({ stage: "Prepare", fraction: 0.009 });
  rt.loading({ stage: "Prepare", fraction: 0.457 });
  rt.loading({ stage: "Upload", fraction: 0.457 });
  rt.loading({ stage: "Upload", fraction: 1.1 });
  assert.deepEqual(messages, [
    { type: "status", label: "Prepare", message: "Prepare (0%)", percent: 0 },
    { type: "status", label: "Prepare", message: "Prepare (45%)", percent: 45 },
    { type: "status", label: "Upload", message: "Upload (45%)", percent: 45 },
    { type: "status", label: "Upload", message: "Upload (100%)", percent: 100 }
  ]);
  assert.throws(() => rt.loading({ stage: " ", fraction: 0 }), TypeError);
  assert.throws(() => rt.loading({ stage: "X", fraction: NaN }), TypeError);
  assert.equal(messages.length, 4);
});
