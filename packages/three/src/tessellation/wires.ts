/// <reference types="@webgpu/types" />
// The edges of the triangles that the GPU has made, for a look at them.
import * as THREE from "three/webgpu";
import { cameraProjectionMatrix, modelViewMatrix, positionGeometry, vec4 } from "three/tsl";
import { nativeBackend } from "../three-compat.ts";
import { sized } from "../streaming/geometry.ts";
import type { TessellatedGeometry } from "./geometry.ts";

export class Wires {
  visible = false;
  readonly material = new THREE.LineBasicNodeMaterial({ color: 0x9ff5d2, transparent: true, opacity: 0.55, depthWrite: false });
  private readonly renderer: THREE.WebGPURenderer;
  private readonly lines = new Map<TessellatedGeometry, { object: THREE.LineSegments; buffer: GPUBuffer }>();

  constructor(renderer: THREE.WebGPURenderer) {
    this.renderer = renderer;
    // A little before the surface, or it would hide them.
    const clip = cameraProjectionMatrix.mul(modelViewMatrix.mul(vec4(positionGeometry, 1)).mul(vec4(0.9985, 0.9985, 0.9985, 1)));
    this.material.vertexNode = clip as unknown as THREE.Node<"vec4">;
  }

  private make(g: TessellatedGeometry) {
    const backend = nativeBackend(this.renderer) as unknown as { device: GPUDevice; get(a: object): { buffer?: GPUBuffer } };
    const buffer = backend.device.createBuffer({ label: "ThreeRT tessellation lines", size: g.capacity * 24, usage: GPUBufferUsage.INDEX | GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });
    const shape = new THREE.BufferGeometry(), index = sized(new Uint32Array(1), 1, g.capacity * 6);
    shape.setAttribute("position", g.getAttribute("position"));
    shape.setIndex(index);
    shape.boundingSphere = g.boundingSphere;
    backend.get(index).buffer = buffer;
    const object = new THREE.LineSegments(shape, this.material);
    object.matrixAutoUpdate = object.matrixWorldAutoUpdate = false;
    object.userData.threeRTEffect = false;
    const made = { object, buffer };
    this.lines.set(g, made);
    return made;
  }
  buffer(g: TessellatedGeometry) { return (this.lines.get(g) ?? this.make(g)).buffer; }
  of(g: TessellatedGeometry, mesh: THREE.Mesh) {
    const { object } = this.lines.get(g) ?? this.make(g);
    object.matrixWorld = mesh.matrixWorld;
    object.layers.mask = mesh.layers.mask;
    return object;
  }
  release(g: TessellatedGeometry) {
    const made = this.lines.get(g);
    if (!made) return;
    this.lines.delete(g);
    // (The positions belong to the triangles.)
    made.object.geometry.deleteAttribute("position");
    made.object.geometry.dispose();
    made.buffer.destroy();
  }
  dispose() { for (const g of [...this.lines.keys()]) this.release(g); this.material.dispose(); }
}
