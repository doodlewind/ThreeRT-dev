// What tools/check-pixi.ts renders and measures. `?part=`:
//   picture  a square that shows a RenderTexture of four colours, seen straight on
//   light    a grey floor under a RenderTexture that is red, then blue (`?after`: frames until it changes)
//   place    a white box off the middle, under a turned and scaled parent, on both sides of the wipe
import { Camera3D, Container3D, CubeGeometry, Material3D, Mesh3D, PlaneGeometry, PointLight } from "@pixi/3d";
import { PathTracedView3D } from "@threert/pixi";
import { autoDetectRenderer, Container, Graphics, RenderTexture } from "pixi.js";

const host = globalThis as unknown as { __threertGpuCanvas: HTMLCanvasElement; __threertReady(): void; __native: { sys: { exit(code: number): void } } };

async function main(): Promise<void> {
  const query = new URLSearchParams(location.search);
  const part = query.get("part");
  const renderer = await autoDetectRenderer({ preference: "webgpu", canvas: host.__threertGpuCanvas, width: innerWidth, height: innerHeight });
  if (!PathTracedView3D.supported) throw new Error("the host has no path tracer");
  const camera = new Camera3D({ fov: 40 });
  camera.position.set(0, 0, 4);
  const view = new PathTracedView3D({ autoResize: true, camera, background: 0x000000, split: Number(query.get("split") ?? 0) });
  const picture = RenderTexture.create({ width: 64, height: 64 });
  const art = new Graphics();
  const add = (mesh: Mesh3D, parent: Container3D = view.root) => parent.addChild(mesh);
  if (part === "picture") {
    art.rect(0, 0, 32, 32).fill(0xff0000).rect(32, 0, 32, 32).fill(0x00ff00).rect(0, 32, 32, 32).fill(0x0000ff).rect(32, 32, 32, 32).fill(0xffffff);
    const square = add(new Mesh3D({ geometry: new PlaneGeometry(), material: new Material3D({ baseColor: 0x000000, roughness: 1, emissive: { texture: picture, strength: 1 } }) }));
    square.scale.set(2);
  } else if (part === "light") {
    camera.position.set(0, 1.5, 4);
    camera.lookAt({ x: 0, y: 0, z: 0 });
    const lamp = add(new Mesh3D({ geometry: new CubeGeometry(), material: new Material3D({ baseColor: 0x000000, emissive: { texture: picture, strength: 8 } }) }));
    lamp.position.set(0, 3, 0);
    lamp.scale.set(1.5, 0.1, 1.5);
    const floor = add(new Mesh3D({ geometry: new CubeGeometry(), material: new Material3D({ baseColor: 0x808080, roughness: 1 }) }));
    floor.scale.set(6, 0.1, 6);
  } else {
    const light = new PointLight({ intensity: 60 });
    light.position.set(2, 3, 4);
    view.root.addChild(light);
    const parent = view.root.addChild(new Container3D());
    parent.position.set(0.5, 0.25, 0);
    parent.rotation.z = Math.PI / 6;
    parent.scale.set(0.5);
    const box = add(new Mesh3D({ geometry: new CubeGeometry(), material: new Material3D({ baseColor: 0xffffff, roughness: 1 }) }), parent);
    box.position.set(1, 0, 0);
    const hidden = add(new Mesh3D({ geometry: new CubeGeometry(), material: new Material3D() }));
    hidden.position.set(-1, -0.7, 0);
    hidden.visible = false;
  }
  const stage = new Container();
  stage.addChild(view, new Graphics().rect(4, 4, 24, 24).fill(0xff00ff));

  const after = Number(query.get("after") ?? Infinity);
  let frames = 0;
  const frame = () => {
    requestAnimationFrame(frame);
    if (part === "light") art.clear().rect(0, 0, 64, 64).fill(frames < after ? 0xff0000 : 0x0000ff);
    renderer.render({ container: art, target: picture });
    renderer.render(stage);
    if (++frames === 1) host.__threertReady();
  };
  frame();
}

main().catch((e: Error) => {
  console.error(String(e), e.stack);
  host.__native.sys.exit(1);
});
