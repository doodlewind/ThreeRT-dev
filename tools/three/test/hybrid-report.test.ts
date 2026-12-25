import { strict as assert } from "node:assert";
import { test } from "node:test";
import { CoverageTimeline } from "../../../webgpu/entry/timeline.ts";
import { buildReport, reportHTML } from "../../hybrid-report.ts";
import type { HybridReport } from "../../../packages/three/src/hybrid/materials/diagnostics.ts";

test("multiple views, transient problems, changing groups and late fallback survive analysis", () => {
  const timeline = new CoverageTimeline();
  const view: HybridReport = {
    version: 1, scene: "<svg onload='x'>", camera: "Main", active: true, rasterReason: null,
    stats: { triangles: 0 } as HybridReport["stats"], objects: 1, materials: 1,
    counts: {full:0,partial:0,risk:1,raster:0,overlay:0},
    draws: [{ objectId: 1, object: "Wave", path:"root", materialId: 3, material:"Fog", materialType:"Node",
      group: null, materialIndex: null, start: 0, count: 3, instances: 5, coverage: "risk", role: "raster",
      alphaTest: 0, compiled: [], packedTextures: [], issues: [{ reason: "positionNode", action: "</table>" }] }],
  };
  timeline.add(1,1,2,view);
  timeline.add(1,1,2,view);
  timeline.add(1,1,3,view);
  timeline.add(3,1,2,{...view,draws:[{...view.draws[0],instances:6,count:9}]});
  timeline.add(4,1,2,{...view,active:false,rasterReason:"disabled",draws:[
    {...view.draws[0],issues:[{reason:"disabled",action:"enable"}]}]});
  const result = timeline.result();
  assert.deepEqual(result.frames.map(s => [s.frame,s.views,s.fallbacks,s.counts.risk]),[
    [1,3,0,3],[3,1,0,1],[4,1,1,1]
  ]);
  assert.deepEqual(result.findings.map(f => [f.first,f.last,f.frames,f.draw.instances]),[
    [1,3,2,5],[1,1,1,5],[4,4,1,5],
  ]);
  const report = buildReport(4,[view],result);
  const html = reportHTML(report,"");
  assert.ok(html.includes('data-scope="past" hidden'));
  assert.ok(html.includes('data-scope="active" hidden'));
  assert.ok(!html.includes("<svg onload"));
  assert.ok(!reportHTML(buildReport(4,[view]),"").includes('value="history"'));
});
