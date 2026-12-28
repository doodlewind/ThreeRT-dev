// What a thread of threads.ts does.
import { parentPort, workerData } from "node:worker_threads";
import { body, type BodyWork } from "./body.ts";
import { air, onward, straight, type AirWork, type LightWork } from "./light.ts";
import { reduce, type ReduceWork } from "./reduce.ts";
import { looked, visible, type SeenWork } from "./seen.ts";
import { look, type SightWork } from "./sight.ts";
import { under, type UnderWork } from "./under.ts";

const nothing = <A extends unknown[]>(f: (...a: A) => void) => (...a: A) => { f(...a); return undefined; };
const tasks: Record<string, (work: never) => (job: number) => unknown> = {
  straight: (w: LightWork) => nothing(straight(w)),
  onward: ({ work, turn }: { work: LightWork; turn: number }) => nothing(onward(work, turn)),
  looked: (w: SeenWork) => nothing(looked(w)),
  visible: (w: SeenWork) => nothing(visible(w)),
  air: (w: AirWork) => air(w),
  reduce: (w: ReduceWork) => reduce(w),
  look: (w: SightWork) => look(w),
  under: (w: UnderWork) => under(w),
  body: (w: BodyWork) => body(w),
};
const { task, work } = workerData as { task: string; work: never }, run = tasks[task](work);
parentPort!.on("message", async ([from, to]: [number, number]) => {
  const out: unknown[] = [];
  for (let job = from; job < to; job++) out.push(await run(job));
  parentPort!.postMessage([from, out[0] === undefined ? [] : out]);
});
