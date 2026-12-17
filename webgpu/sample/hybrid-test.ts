// Native integration fixtures driven by tools/check-hybrid.ts. A frame ends
// before the next shot, so these also test deferred queue submission.
import * as THREE from "three/webgpu";
import { texture, uniform } from "three/tsl";
import { createHybridPass, enableHybridRayTracing } from "@threert/three/hybrid";
import { createStudio } from "./studio.ts";

declare const __THREERT_SHOT_DIR__: string;
declare const __native: { sys: { exit(code: number): void; shot(path: string): void } };

function check(value: unknown, why: string) {
  if (!value) throw new Error(why);
}

function fail(err: unknown) {
  console.error(String(err));
  __native.sys.exit(1);
}

async function main() {
  const { renderer, scene, camera, knot, floor, key, rim } = await createStudio();
  const original = renderer.contextNode;
  const pass = createHybridPass(renderer, { lightRadius: 0.08, aoRadius: 1.6 });
  const shadows = createHybridPass(renderer, { lightRadius: 0, aoRadius: 0, denoise: false });
  const ao = createHybridPass(renderer, { shadows: false, aoRadius: 1.6 });
  const diffuse = createHybridPass(renderer, { shadows: false, aoRadius: 0, diffuseSamples: 8 });
  const reflections = createHybridPass(renderer, { shadows: false, aoRadius: 0, reflectionSamples: 4 });
  const balanced = createHybridPass(renderer, { rayScale: 0.5, diffuseSamples: 2, reflectionSamples: 2 });
  const temporalSettings = { lightRadius: 0.16, aoRadius: 2, aoStrength: 1 };
  const reference = createHybridPass(renderer, { ...temporalSettings, shadowSamples: 96, aoSamples: 96 });
  const temporal = createHybridPass(renderer, { ...temporalSettings, denoiser: "temporal", historyLength: 12,
    shadowSamples: 2, aoSamples: 2 });
  const folder = typeof __THREERT_SHOT_DIR__ === "string" ? __THREERT_SHOT_DIR__ : "out/hybrid/test";
  const shot = (name: string) => __native.sys.shot(folder + "/" + name + ".png");
  key.castShadow = rim.castShadow = knot.castShadow = knot.receiveShadow = floor.receiveShadow = true;
  knot.rotation.set(0.4, 0.9, 0);

  if (!pass.available) {
    console.log("No ray queries. Testing raster fallback.");
    requestAnimationFrame(() => {
      renderer.render(scene, camera);
      shot("fallbackReference");
      requestAnimationFrame(() => {
        try {
          pass.render(scene, camera);
          check(!pass.stats.active && pass.stats.rasterReason === "ray-query-unavailable", "unexpected RT without ray queries");
          shot("fallback");
          __native.sys.exit(0);
        } catch (err) { fail(err); }
      });
    });
    return;
  }

  const draw = (p: typeof pass, name: string) => {
    p.render(scene, camera);
    check(renderer.getRenderTarget() === null && renderer.contextNode === original &&
      !renderer.shadowMap.enabled && renderer.getRenderObjectFunction() === null, "leaked render state");
    check(p.stats.active === p.enabled, name + " did not use the requested mode");
    shot(name);
  };
  const box = new THREE.BoxGeometry(1.3, 1.3, 1.3).toNonIndexed();
  const casters = new THREE.InstancedMesh(box, new THREE.MeshStandardMaterial(), 2);
  casters.castShadow = true;
  // The caster stays outside the camera. Only its ray-traced shadow can
  // reveal whether an animated bone and a morph reached the native BLAS.
  const skin = box.clone();
  const count = skin.getAttribute("position").count;
  const weights = new Float32Array(count * 4);
  const offset = new Float32Array(count * 3);
  for (let i = 0; i < count; i++) { weights[4 * i] = 1; offset[3 * i] = -16; }
  skin.setAttribute("skinIndex", new THREE.BufferAttribute(new Uint16Array(count * 4), 4));
  skin.setAttribute("skinWeight", new THREE.BufferAttribute(weights, 4));
  skin.morphTargetsRelative = true;
  skin.morphAttributes.position = [new THREE.BufferAttribute(offset, 3)];
  const joint = new THREE.Bone();
  const posed = new THREE.SkinnedMesh(skin, new THREE.MeshStandardMaterial());
  posed.add(joint);
  posed.bind(new THREE.Skeleton([joint]));
  posed.position.set(3, 4.5, 3);
  posed.castShadow = true;
  const emitter = new THREE.Mesh<THREE.BoxGeometry, THREE.MeshBasicMaterial | THREE.MeshBasicNodeMaterial>(new THREE.BoxGeometry(1.25, 1.25, 1.25), new THREE.MeshBasicMaterial({ color: 0xff2266 }));
  emitter.position.set(0, 3.8, -3.4);
  const atlas = new THREE.DataTexture(new Uint8Array([255, 5, 4, 255, 8, 10, 255, 255]), 2, 1);
  atlas.wrapS = THREE.RepeatWrapping;
  atlas.needsUpdate = true;
  const glow = new THREE.MeshBasicNodeMaterial();
  const power = uniform(1);
  glow.colorNode = texture(atlas).mul(power);
  const glass = new THREE.Mesh(new THREE.BoxGeometry(1.6, 1.4, 0.4), new THREE.MeshPhysicalMaterial({
    transmission: 1, roughness: 0, ior: 1.5, attenuationDistance: 0.2, attenuationColor: 0x33ff99,
  }));
  glass.position.set(0, 3.15, -2.2);
  const steps = [
    () => { renderer.render(scene, camera); shot("raster"); },
    () => {
      draw(pass, "hybrid");
      check(pass.stats.instanceUpdates === 2 && pass.stats.blasBuilds === 2 && pass.stats.tlasBuilt, "expected two new BLASes");
    },
    () => {
      draw(pass, "unchanged");
      check(pass.stats.instanceUpdates === 0 && !pass.stats.tlasBuilt && pass.stats.blasBuilds === 0, "rebuilt static scene");
    },
    () => { pass.enabled = false; draw(pass, "disabled"); check(pass.stats.rasterReason === "disabled", "missing disabled reason"); pass.enabled = true; },
    () => {
      renderer.setScissorTest(true);
      try {
        pass.render(scene, camera);
        check(!pass.stats.active && pass.stats.rasterReason === "scissor" && renderer.getScissorTest(), "scissored view should stay on original renderer");
        shot("scissor");
      } finally { renderer.setScissorTest(false); }
    },
    () => { draw(shadows, "shadows"); },
    () => { draw(reference, "reference"); },
    ...Array.from({ length: 12 }, (_, i) => () => {
      temporal.render(scene, camera);
      check(temporal.stats.active && temporal.stats.historyFrames === i + 1 && temporal.stats.denoiser === "temporal", "no history");
      if (i === 0 || i === 11) shot(i === 0 ? "first" : "converged");
      if (i) check(!temporal.stats.motionUploadBytes, "static motion table uploaded again");
    }),
    () => {
      temporal.resetHistory();
      draw(temporal, "reset");
      check(temporal.stats.historyFrames === 1, "explicit history reset");
    },
    () => {
      camera.position.x += 0.04;
      draw(temporal, "panned");
      check(temporal.stats.historyFrames === 2 && !temporal.stats.movingInstances, "moving camera reset");
    },
    () => {
      camera.position.x -= 0.04;
      knot.position.x += 0.35;
      draw(temporal, "displaced");
      check(temporal.stats.movingInstances === 1 && temporal.stats.motionUploadBytes === 64, "missing rigid motion");
    },
    () => {
      knot.position.x -= 0.35;
      camera.position.x += 5;
      temporal.render(scene, camera);
      check(temporal.stats.historyFrames === 1, "camera cut retained history");
      camera.position.x -= 5;
    },
    () => { draw(ao, "ao"); },
    () => {
      draw(diffuse, "diffuse");
      check(diffuse.stats.bounce, "requested indirect light missing");
    },
    () => {
      draw(balanced, "balanced");
      check(balanced.stats.rayWidth === 321 && balanced.stats.rayHeight === 201,
        "half-resolution queries need to cover the last row and column");
      check(balanced.stats.normalUploadBytes === balanced.stats.triangles * 16, "triangle normal upload");
    },
    () => {
      knot.rotation.y += 0.8;
      draw(pass, "rotated");
      check(pass.stats.instanceUpdates === 1 && pass.stats.tlasBuilt && !pass.stats.blasBuilds, "rigid motion must reuse the BLAS");
    },
    () => {
      draw(balanced, "balancedMoved");
      check(balanced.stats.tlasBuilt && !balanced.stats.blasBuilds &&
        balanced.stats.normalUploadBytes === 0, "a transform invalidated geometry data");
    },
    () => {
      knot.geometry.translate(0.2, 0, 0);
      draw(pass, "edited");
      check(pass.stats.blasBuilds === 1, "a vertex upload must replace only the affected BLAS");
    },
    () => {
      draw(balanced, "balancedEdited");
      check(balanced.stats.blasBuilds === 1 && balanced.stats.normalUploadBytes === knot.geometry.index!.count / 3 * 16,
        "a position edit should only refresh that geometry's BLAS and normal table");
    },
    () => {
      scene.remove(knot, rim);
      renderer.render(scene, camera);
      shot("ground");
    },
    () => {
      scene.add(posed);
      draw(shadows, "skinned");
      check(shadows.stats.blasBuilds === 1 && shadows.stats.deformedVertices === count &&
        !shadows.stats.preparedVertexBytes, "skinned shadow geometry must stay on GPU");
    },
    () => {
      draw(shadows, "stillSkin");
      check(!shadows.stats.tlasBuilt && !shadows.stats.preparedVertexBytes &&
        !shadows.stats.deformedVertices && !shadows.stats.deformationUploadBytes, "rebuilt unchanged pose");
    },
    () => {
      joint.position.x = 16;
      draw(shadows, "bent");
      check(shadows.stats.blasBuilds === 1 && shadows.stats.instanceUpdates === 1, "missed bone edit");
    },
    () => {
      posed.morphTargetInfluences![0] = 1;
      draw(shadows, "morphed");
      check(shadows.stats.blasBuilds === 1 && shadows.stats.instanceUpdates === 1, "missed morph edit");
    },
    () => {
      scene.remove(posed);
      skin.dispose();
      posed.skeleton.dispose();
      posed.material.dispose();
      // Both boxes are outside the frustum. The first lies between the
      // center of the visible floor and the directional key light.
      casters.setMatrixAt(0, new THREE.Matrix4().makeTranslation(3, 4.5, 3));
      casters.setMatrixAt(1, new THREE.Matrix4().makeTranslation(5, 4.5, 3));
      scene.add(casters);
      draw(shadows, "outside");
      check(shadows.stats.instances === 2 && shadows.stats.blasBuilds === 1, "instances must share one BLAS");
    },
    () => {
      temporal.render(scene, camera);
      casters.setMatrixAt(1, new THREE.Matrix4().makeTranslation(5.2, 4.5, 3));
      casters.instanceMatrix.needsUpdate = true;
    },
    () => {
      temporal.render(scene, camera);
      check(temporal.stats.movingInstances === 1 && temporal.stats.instanceUpdates === 1 &&
        temporal.stats.reusedInstances === 1, "instance motion");
    },
    () => {
      temporal.render(scene, camera);
      check(temporal.stats.reusedInstances === 2 && !temporal.stats.movingInstances &&
        temporal.stats.motionUploadBytes === 64 && !temporal.stats.tlasBuilt, "stale instance velocity");
    },
    () => {
      temporal.render(scene, camera);
      check(temporal.stats.reusedInstances === 2 && !temporal.stats.motionUploadBytes, "stationary instances");
      // No version bump, and both casters are outside the raster frustum.
      casters.instanceMatrix.array[16 + 12] = 5.45;
    },
    () => {
      temporal.render(scene, camera);
      check(temporal.stats.reusedInstances === 1 && temporal.stats.instanceUpdates === 1 &&
        temporal.stats.movingInstances === 1, "missed direct matrix write");
    },
    () => {
      casters.position.x = 20;
      draw(shadows, "moved");
      check(shadows.stats.blasBuilds === 0 && shadows.stats.tlasBuilt && !shadows.stats.reusedInstances &&
        shadows.stats.instanceUpdates === 2, "instance transform update");
    },
    () => {
      casters.position.x = 0;
      casters.material.transparent = true;
      casters.material.blending = THREE.AdditiveBlending;
      pass.render(scene, camera);
      check(pass.stats.skippedMeshes === 1 && pass.stats.instances === 1, "unmarked additive mesh in ray scene");
      shot("transparent");
    },
    () => {
      scene.remove(casters);
      camera.position.set(0, 1.3, 6.4);
      camera.lookAt(0, -1.3, 0);
      floor.material.roughness = 0.04;
      renderer.render(scene, camera);
      shot("bare");
    },
    () => {
      // The red box is entirely above the top edge, but its mirror image
      // falls in the middle of the floor. Screen-space rays cannot see it.
      scene.add(emitter);
      renderer.render(scene, camera);
      shot("invisible");
    },
    () => {
      draw(reflections, "mirror");
      check(reflections.stats.bounce && reflections.stats.instances === 2, "missing reflected geometry");
    },
    () => {
      scene.remove(floor);
      scene.add(floor);
      draw(reflections, "reordered");
      check(reflections.stats.instanceUpdates === 0, "traversal order changed the TLAS");
    },
    () => {
      const texels = new Uint8Array(128 * 64 * 4).fill(24);
      const environment = new THREE.DataTexture(texels, 128, 64);
      environment.mapping = THREE.EquirectangularReflectionMapping;
      environment.needsUpdate = true;
      scene.environment = environment;
      scene.remove(emitter);
      draw(reflections, "environment");
    },
    () => {
      scene.add(emitter);
      draw(reflections, "envReflection");
      check(reflections.stats.sampledTextures === 1, "missing environment texture");
    },
    () => {
      scene.environment?.dispose();
      scene.environment = null;
      draw(reflections, "restored");
    },
    () => {
      emitter.material.color.set(0x22ff66);
      draw(reflections, "retinted");
      check(!reflections.stats.tlasBuilt, "material-only update rebuilt the TLAS");
    },
    () => {
      emitter.material.color.set(0xffffff);
      emitter.material.map = atlas;
      draw(reflections, "mapped");
      check(reflections.stats.sampledTextures === 1 && !reflections.stats.tlasBuilt, "map missing in ray material");
    },
    () => {
      atlas.offset.x = 0.5;
      draw(reflections, "offset");
      check(reflections.stats.materialUploadBytes === 32, "UV-only edit should touch one transform");
    },
    () => {
      atlas.offset.x = 0;
      emitter.material = glow;
      draw(reflections, "nodeMirror");
      check(reflections.stats.fallbackMaterials === 0 && reflections.stats.sampledTextures === 1, "TSL fallback");
    },
    () => {
      power.value = 0.05;
      draw(reflections, "dimmed");
      // One f32 changes. Keep every other property and the TLAS resident.
      check(!reflections.stats.tlasBuilt && reflections.stats.materialUploadBytes === 4, "TSL parameter change");
    },
    () => {
      power.value = 1;
      scene.add(glass);
      draw(reflections, "transmitted");
      check(reflections.stats.instances === 3, "missing glass in reflected path");
      scene.remove(glass);
    },
    () => {
      scene.remove(emitter, floor);
      reflections.render(scene, camera);
      check(!reflections.stats.active && reflections.stats.instanceUpdates === 3, "empty scene retained instances");
      scene.add(floor);
    },
    () => {
      draw(reflections, "reused");
      check(reflections.stats.instanceUpdates === 1 && reflections.stats.blasBuilds === 1, "stale binding after empty scene");
      floor.material.roughness = 0.72;
      camera.position.set(0, 2.1, 6.4);
      camera.lookAt(0, 1.35, 0);
    },
    () => {
      scene.add(knot);
      renderer.setSize(385, 259, false);
      camera.aspect = 385 / 259;
      camera.updateProjectionMatrix();
      draw(pass, "resized");
    },
    () => {
      draw(temporal, "resizedHistory");
      check(temporal.stats.historyFrames === 1, "resize retained history");
    },
    () => {
      const render = renderer.render;
      const handle = enableHybridRayTracing(renderer, { quality: "balanced", upscaler: "fsr", denoiser: "temporal" });
      check(handle.available, "installed renderer lost ray capability");
      const target = new THREE.RenderTarget(120, 90);
      renderer.setRenderTarget(target);
      renderer.render(scene, camera);
      check(!handle.stats.active && renderer.getRenderTarget() === target, "captured a nested target");
      renderer.setRenderTarget(null);
      target.dispose();
      renderer.render(scene, camera);
      check(handle.stats.active && handle.stats.upscaler === "fsr" && handle.stats.historyFrames === 1,
        "renderer did not use the installed pass");
      handle.enabled = false;
      renderer.render(scene, camera);
      check(!handle.stats.active, "installed pass cannot be disabled");
      handle.enabled = true;
      renderer.render(scene, camera);
      check(handle.stats.historyFrames === 1, "reused stale history after re-enabling");
      handle.dispose();
      check(renderer.render === render && renderer.contextNode === original, "did not restore original renderer");
    },
    () => {
      reference.dispose(); temporal.dispose();
      pass.dispose(); shadows.dispose(); ao.dispose(); diffuse.dispose(); reflections.dispose(); balanced.dispose();
      renderer.render(scene, camera);
      shot("disposed");
    },
  ];
  const step = () => {
    try {
      steps.shift()!();
      if (steps.length) requestAnimationFrame(step);
      else __native.sys.exit(0);
    } catch (err) { fail(err); }
  };
  requestAnimationFrame(step);
}

main().catch(fail);
