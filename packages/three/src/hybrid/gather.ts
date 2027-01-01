/// <reference types="@webgpu/types" />
// Select camera receivers, off-screen casters and secondary surfaces once.
// Previews stop after selection. Only a live draw can advance instance and
// motion history or submit acceleration-structure inputs.
import * as THREE from "three/webgpu";
import { rendererTime, type RayScene } from "../three-compat.ts";
import { isRayGroup, type RayGroup } from "../streaming/group.ts";
import { Crowds } from "./passes/prepare/crowds.ts";
import type { Drawn, View } from "./passes/prepare/drawn.ts";
import { type MeshInput, onlyTraced, SceneMeshes } from "./passes/prepare/meshes.ts";
import type { ParticleSet } from "./passes/prepare/particle-sets.ts";
import { particleDraw, type ParticleBatch, usesObject } from "./passes/prepare/particles.ts";
import type { ReflectionEmitters } from "./passes/reflections/emitter-sampling.ts";
import { drawInstances } from "./scene/attributes.ts";
import type { HybridStats } from "./settings/options.ts";
import { effectSettings, hasSettings, mirroredOnly, unmarkedLimit } from "./scene/effects.ts";
import { newRound } from "./scene/geometry-content.ts";
import { writeMovers } from "./scene/movers.ts";
import { blendLayer } from "./scene/sections.ts";
import { tracedSky } from "./shared/receiver.ts";
import type { BounceMaterials } from "./tables/bounce.ts";
import { compositeOnly } from "./tables/diagnostics.ts";
import { HitReader } from "./tables/hit-reader.ts";
import { type LightInput, SceneLights } from "./tables/lights/scene-lights.ts";
import { MotionReader } from "./tables/motion-reader.ts";
import { hitAt } from "./tables/materials/layout.ts";
import type { Lack } from "./tables/materials/programs.ts";
import type { RayChunks } from "./tables/rays/chunks.ts";
import { RayClusters } from "./tables/rays/clusters.ts";
import { Placing } from "./tables/rays/placing.ts";
import type { InstanceReader } from "./tables/rays/reader.ts";
import { RayShapes } from "./tables/rays/shapes.ts";
import { CameraDraws } from "./view/camera-draws.ts";
import { RayNumbers, VelocityReader } from "./view/draws/meshlet.ts";
import type { VisibleTriangles } from "./view/draws/visible.ts";

/** All that rays need of it is made, and none meets it yet. */
const parked = (o: THREE.Object3D) => o.userData.threeRTTraced === "soon";

const identity = new THREE.Matrix4();
/** Whether a mesh needs something that the shader of the rays does not have yet. */
function waits({ asks, parts }: Drawn, lack: Lack) {
  if (lack.has(asks)) return true;
  for (const { hit } of parts) if (hit && lack.of(hit.values[hitAt.program], hit.traits, hit.info.needs)) return true;
  return false;
}
/** The rays of shadows and occlusion. They ask nothing of a solid surface but where it is. */
const plainRays = 1 | 2;

interface SceneInput extends MeshInput, LightInput {
  rays: RayScene;
  /** Metres from which a figure's acceleration structure can lag behind its pose. */
  distantRefits?: number;
  /** The most instances that rays meet. */
  maxRayInstances?: number;
  emitters?: ReflectionEmitters;
  visible?: VisibleTriangles;
  chunks?: RayChunks;
}

export class SceneDraws {
  private readonly input: Readonly<SceneInput>;
  private readonly size = new THREE.Vector2();
  /** Those of the view being gathered and drawn. A compile puts its own here. */
  camera = new CameraDraws();
  readonly lights: SceneLights;
  private readonly meshes: SceneMeshes;
  /** The effects among them that rays meet, which share structures. */
  private readonly traced = new Map<ParticleBatch, Drawn>();
  private readonly placing: Placing;
  private readonly clusters?: RayClusters;
  private readonly shapes: RayShapes;
  private readonly crowds: Crowds;
  private currentFrame = 0;
  private pending = false;
  private lastScene = -1;
  private lastCamera = -1;
  private lastTarget?: THREE.RenderTarget | null;
  get frame() {
    return this.currentFrame;
  }
  constructor(input: SceneInput) {
    this.input = input;
    this.placing = new Placing(input.renderer, input.rays, input.distantRefits);
    this.shapes = new RayShapes(input.renderer, input.rays, this.placing);
    this.crowds = new Crowds(input.rays, this.placing, input.maxRayInstances);
    this.lights = new SceneLights(input);
    if (input.rays.clusters) this.clusters = new RayClusters(input.renderer, input.rays.clusters, !!input.emitters);
    this.meshes = new SceneMeshes(input, this.placing, this.clusters);
  }

  collect(scene: THREE.Scene, camera: THREE.Camera, view: View) {
    const { renderer, rays, motion } = this.input;
    const { hits, effects, particles, lights, params, inspector, stats, preview, routed } = view, { meshes } = this;
    const target = renderer.getRenderTarget();
    if (!preview) {
      this.abort();
      const cut = this.lastScene !== scene.id || this.lastCamera !== camera.id || this.lastTarget !== target;
      this.lastScene = scene.id;
      this.lastCamera = camera.id;
      this.lastTarget = target;
      this.pending = true;
      lights.length = 0;
      motion?.begin(cut);
      this.placing.begin(cut || !!motion?.renewed);
      rays.begin();
      rays.world.beginFrame();
      this.currentFrame++;
    }
    this.camera.clear();
    this.camera.discards = hits.discards;
    meshes.begin(view, this.camera);
    this.lights.begin();
    const clock = rendererTime(renderer);
    const size = target ?? renderer.getDrawingBufferSize(this.size);
    effects.begin(camera, size.height);
    particles.begin(scene, camera, clock, size.width, size.height, params.normalBias);
    if (!preview) this.input.deformations.begin(scene, camera, clock);
    hits.begin(scene, camera, params, clock);
    if (view.projection?.canSimplify) view.origins = !this.input.reflections?.reuse || hits.textures.reserveOrigin();
    view.sky = tracedSky(scene, !!params.environment);
    // A shadow proxy is often on a layer the main camera never draws.
    // Defer only those meshes until we know the lights, in either scene order.
    let proxies: THREE.Mesh[] | undefined, groups: RayGroup[] | undefined;
    // Without rays that could meet it, an effect that nobody marked is not missing anywhere.
    const unmarked = this.input.bounce ? unmarkedLimit[this.input.effects] : 0;
    if (!preview && scene.matrixWorldAutoUpdate) scene.updateMatrixWorld();
    if (!preview && !camera.parent && camera.matrixWorldAutoUpdate) camera.updateMatrixWorld();
    // The sprites with a material that share a batch. Once the first one has gone through the questions below, others with
    // no settings of their own only have to join it.
    const crowds = new Map<THREE.Material, THREE.Sprite[]>();
    scene.traverseVisible(o => {
      if (isRayGroup(o)) {
        if (o.shapes.length && (this.input.shadows || this.input.bounce)) (groups ??= []).push(o);
        return;
      }
      if (!o.layers.test(camera.layers)) {
        if (
          (this.input.shadows || this.input.bounce || onlyTraced(o)) &&
          (o.castShadow || onlyTraced(o)) &&
          o instanceof THREE.Mesh &&
          !(o.material instanceof THREE.VolumeNodeMaterial) &&
          (Array.isArray(o.material) || !particleDraw(o, o.material))
        ) {
          (proxies ??= []).push(o);
          return;
        }
        if (
          inspector &&
          (o.userData.threeRTComposite === true ||
            o instanceof THREE.Points ||
            o instanceof THREE.Sprite ||
            o instanceof THREE.Line)
        )
          inspector.other(o, "camera-layers");
        return;
      }
      const plain = o instanceof THREE.Sprite && o.count === 1 && !hasSettings(o);
      if (plain) {
        const crowd = crowds.get(o.material);
        if (crowd) {
          crowd.push(o);
          return;
        }
      }
      // Match the LOD the subsequent raster projection will select.
      if (!preview && o instanceof THREE.LOD && o.autoUpdate) o.update(camera);
      if (this.input.bounce && o.userData.threeRTVolume) hits.media.add(o, o.userData.threeRTVolume, params);
      if (this.input.bounce && o instanceof THREE.Light) hits.sceneLight(o);
      this.lights.see(o, lights);
      if (!view.air && this.input.bounce && o instanceof THREE.Mesh) view.air = this.camera.inAir(o, camera, view.sky);
      if (o instanceof THREE.Mesh && o.material instanceof THREE.VolumeNodeMaterial) {
        const m = o.material;
        if (!m.visible) return;
        const settings = effectSettings(o, m, unmarked);
        if (
          !this.input.bounce ||
          compositeOnly(o, m) ||
          !settings ||
          o.userData.threeRTVolume
        ) {
          inspector?.other(o, !this.input.bounce ? "effect-visibility" : "overlay");
          return;
        }
        const count = o.geometry.index?.count ?? o.geometry.getAttribute("position")?.count ?? 0;
        hits.volume(o, m, params, mirroredOnly(this.input.effects, o, m), inspector?.record(o, m, -1, 0, count));
        return;
      }
      if (o instanceof THREE.Mesh && (Array.isArray(o.material) || !particleDraw(o, o.material))) {
        if (!preview) view.projection?.rays.delete(o);
        meshes.add(view, o);
        if (view.velocity && (!this.input.motion || !this.camera.receivers.has(o))) (view.rasterPoses ??= []).push(o);
      } else if (
        o instanceof THREE.Points ||
        o instanceof THREE.Sprite ||
        o instanceof THREE.Mesh ||
        o instanceof THREE.Line
      ) {
        const m = o.material;
        if (Array.isArray(m) || !m.visible || compositeOnly(o, m)) {
          inspector?.other(o);
          return;
        }
        const settings = effectSettings(o, m, unmarked);
        if (!settings) {
          inspector?.other(o, unmarked && effectSettings(o, m, Infinity) ? "effect-count" : undefined);
          return;
        }
        if (
          this.input.bounce &&
          blendLayer(o, m, true) &&
          (particleDraw(o, m) || (o instanceof THREE.Points && (settings.batch ?? (this.input.effects === "world" || mirroredOnly(this.input.effects, o, m)))))
        ) {
          // Diagnostics have a row for each sprite.
          const joined = o instanceof THREE.Sprite && o.count === 1 &&
            particles.join(o, m, !mirroredOnly(this.input.effects, o, m), inspector ? o : m);
          if (!Array.isArray(joined)) meshes.addEffect(view, o, joined || particles.add(o, m, settings));
          else if (plain && !inspector) crowds.set(m, joined);
          return;
        }
        const effect = !this.input.bounce
          ? "effect-visibility"
          : !blendLayer(o, m, true) || o instanceof THREE.Mesh || o instanceof THREE.Line
            ? "effect-blend"
            : effects.add(o as THREE.Points, m as THREE.PointsMaterial, settings);
        if (typeof effect === "string") {
          inspector?.other(o, effect);
          stats.skippedMeshes++;
        } else meshes.addPoints(view, effect, o);
      } else inspector?.other(o);
    });
    for (const { sprite, batch } of particles.joined()) meshes.addEffect(view, sprite, batch);

    this.lights.finish(lights, this.camera.shadowCandidates, camera, hits, params, !!preview, routed);
    if (proxies) for (const proxy of proxies) if (onlyTraced(proxy) || hits.shadowLayers.caster(proxy)) meshes.add(view, proxy, true);
    if (groups) for (const group of groups) {
      const { sample, shapes } = group, { visible } = meshes, at = visible.length;
      sample.geometry = shapes[0].geometry;
      sample.layers.mask = group.layers.mask;
      sample.castShadow = group.castShadow;
      meshes.add(view, sample, true);
      if (preview) preview.slots += shapes.length - 1;
      else if (visible.length > at) {
        if (this.shapes.add(hits, visible[at], group)) visible[at].group = group;
        // With a shadow of its own the sample has two.
        else visible.length = at;
      }
    }
    meshes.end(view);
    stats.lights = this.input.shadows ? lights.length : 0;
    return view;
  }

  /** So many slots the full scene needs. Submission still checks transforms, shadow layers and the actual (possibly sparse)
   * slots. */
  estimate(hits: BounceMaterials) {
    let slots = 0;
    for (const { o, deformed, mask, group } of this.meshes.visible) {
      if (!mask || (mask === 1 && !hits.shadowLayers.caster(o))) continue;
      if (group) slots += group.shapes.length;
      else slots += !deformed?.instances && o instanceof THREE.InstancedMesh ? drawInstances(o) : 1;
    }
    return slots;
  }

  /** Everything that keeps something for the instances of the ray scene, in the order in which it hears of them. */
  private readers(view: View) {
    const { motion, reflections, emitters, visible } = this.input, readers: InstanceReader[] = [];
    if (this.clusters) readers.push(this.clusters.reader());
    // The others know a copy by the history that it gets here.
    if (motion) readers.push(new MotionReader(motion));
    if (view.velocity) readers.push(new VelocityReader(view.velocity, this.camera.receivers, view.rasterPoses,
      view.seedVelocity ? (mesh, out) => this.placing.last(mesh, out) : undefined));
    readers.push(new HitReader(view.hits, reflections?.mode === "hit-reuse"));
    if (emitters) readers.push(emitters);
    if (visible) readers.push(visible);
    if (view.origins && view.projection?.canSimplify) readers.push(new RayNumbers(view.projection));
    return readers;
  }

  submit(camera: THREE.Camera, view: View) {
    const { meshes: { visible }, placing, frame } = this, { hits, inspector, stats, particles, lack } = view;
    if (this.input.stillOcclusion) writeMovers(view.params, visible);
    const waiting = lack && new Set<THREE.Mesh>();
    const chunks = view.projection || inspector ? undefined : this.input.chunks;
    if (!chunks) this.input.chunks?.suspend();
    const maskOf = ({ o, mask, faces = 0 }: Pick<Drawn, "o" | "mask" | "faces">) => {
      const met = parked(o) ? 0 : mask & 1 ? (mask & ~1) | hits.shadowLayers.caster(o) : mask;
      return met && met | faces;
    };
    // The numbers of meshlets go by the copies of the scene.
    if (view.projection) this.crowds.clear();
    else stats.skippedCopies = this.crowds.arrange(visible, camera, draw => maskOf(draw) !== 0, !!this.input.motion);
    if (view.velocity) for (const { crowd } of visible) if (crowd) (view.rasterPoses ??= []).push(crowd.source);
    // The one look at what has become of every mesh and its geometry. All that follows only reads it.
    const round = newRound();
    for (const { record, content, batch } of visible) {
      record.look(frame);
      if (!batch) content.look(round);
    }
    chunks?.arrange(visible, maskOf);
    placing.start(frame, camera, stats, this.readers(view), chunks);
    for (const draw of visible) {
      const { o, geometry, mask: categories, faces = 0, parts, batch, group } = draw;
      // Filter just the shadow bit. A camera-visible mesh can still be hit
      // by AO and reflection rays when a light excludes its layer.
      let mask = categories & 1 ? (categories & ~1) | hits.shadowLayers.caster(o) : categories;
      // A cutout with no compiled case must not block rays as a solid, and nothing could say how another surface looks.
      // Preserve its camera draw, animation and history. All sections of the instance wait if any of them needs the new
      // shader, but a solid one still blocks the rays that only ask where it is.
      if (mask && lack && waits(draw, lack)) {
        mask &= draw.solid ? plainRays : 0;
        waiting!.add(o);
        if (inspector) for (const { diagnostic } of parts) if (diagnostic) inspector.wait(diagnostic, mask !== 0);
      }
      // An instance of no category is in the scene and out of every ray's way.
      const met = parked(o) || !mask ? 0 : mask | faces;
      if (group) {
        this.shapes.place(hits, stats, group, parts[0], met, frame);
        continue;
      }
      if (inspector) for (const { diagnostic, hit, traced } of parts)
        if (diagnostic && hit) hits.describe(inspector, diagnostic, traced, geometry, hit.info);
      if (!batch) placing.place(draw, mask !== 0, met);
      else if (met) {
        // Its hits are all there is of it. They share ray structures, which are known after the last one.
        this.traced.set(batch, draw);
        particles.sets.add(batch, met, batch.moves || usesObject(parts[0].hit!.info.fn));
      }
    }
    for (const set of particles.sets.arrange(this.input.device)) this.addParticles(view, set);
    this.traced.clear();
    stats.pendingMeshes = waiting?.size ?? 0;
    visible.length = 0;
    this.input.deformations.end();
    particles.end();
    placing.end();
  }

  private addParticles({ hits, stats }: View, { key, buffer, vertices, revision, mask, world, sections, members }: ParticleSet) {
    const { matrixWorld } = members[0].mesh;
    const slot = this.input.rays.add(key, buffer!, vertices, revision, null, 0, 0, 0, mask, (world ? identity : matrixWorld).elements, sections);
    // Always a group, so that a second effect needs no other shader.
    hits.startGroup(slot);
    for (const batch of members) {
      const { parts: [part], triangles } = this.traced.get(batch)!;
      hits.add(hits.surface(part.hit!, 0, undefined, part.side, part.layer), slot, undefined, 0, 0, true);
      stats.triangles += triangles;
    }
    this.placing.other(slot);
    stats.instances++;
  }

  // Publish on the same boundary as the native TLAS, including empty
  // scenes and builds with no writes. Drawing can still fail afterwards.
  // `height`: how many pixels the picture has before any upscaling.
  build(camera: THREE.Camera, height: number, stats: HybridStats) {
    const result = this.input.rays.build();
    this.clusters?.build(camera, height, stats);
    this.pending = false;
    this.input.chunks?.built();
    if (!this.placing.commit(this.frame)) this.invalidateHistory();
    return result;
  }

  invalidateHistory() {
    this.lastCamera = -1;
  }

  abort() {
    if (!this.pending) return;
    this.pending = false;
    this.invalidateHistory();
    this.placing.abort();
    this.input.rays.abort();
  }

  dispose() {
    this.abort();
    this.lastTarget = undefined;
    this.crowds.clear();
    this.placing.dispose();
    this.meshes.dispose();
    this.camera.clear();
    this.lights.sun = undefined;
  }
}
