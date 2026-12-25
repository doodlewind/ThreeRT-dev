import assert from "node:assert/strict";
import test from "node:test";
import { planRayGrid } from "../src/hybrid/settings/options.ts";
import * as T from "three/webgpu";
import { NormalMaterials } from "../src/hybrid/raster/prepass.ts";
import { shadersOf } from "./view-program.ts";

test("the rays of the receivers trace panes too and share one material program with them",()=>{
  const base={paths:()=>"// test",motion:true,grid:planRayGrid({rayScale:0.5}),guide:true};
  for(const code of Object.values(shadersOf(base))) assert.ok(!code.includes("thinGuide"));
  const {"receiver rays":rays,"pane filter":filter,...others}=shadersOf({...base,thinReflections:true});
  const main=rays.slice(rays.indexOf("fn indirectLight("));
  assert.equal(main.split("indirect(").length-1,1);
  assert.equal(main.split("textureStore(thinOutput").length-1,1);
  assert.ok(main.includes("paneZ>=z") && main.includes("query = EyeRay("));
  assert.ok(main.includes("query.specular,layer==0u)"));
  assert.ok(filter.includes("fn thinHorizontal(") && filter.includes("fn thinVertical("));
  for(const code of Object.values(others)) assert.ok(!code.includes("thinGuide"));
  const repair=shadersOf({...base,thinReflections:true,coverageRepair:true})["receiver rays"];
  assert.ok(repair.includes("query.specular,layer==0u && !repair)"));
});

test("a thin guide writes independent depth and preserves the source alpha blend",()=>{
  const pane=new T.MeshStandardMaterial({transparent:true,depthWrite:false,opacity:0.43,side:T.DoubleSide});
  const geometry=new T.PlaneGeometry();
  const materials=new NormalMaterials(true);
  materials.begin();
  const guide=materials.get(pane,geometry,false);
  assert.ok(guide.depthWrite && guide.depthTest && !guide.transparent);
  assert.ok(pane.transparent && !pane.depthWrite);
  assert.equal(pane.opacity,0.43);
  assert.equal(guide.side,T.DoubleSide);
  materials.end();
  materials.dispose();
  pane.dispose();
  geometry.dispose();
});
