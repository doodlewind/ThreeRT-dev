// The room: CC0 scans from Poly Haven (`node tools/fetch-polyhaven.ts --set pixi --res 2k`), three bunnies and a
// television whose picture is a Pixi `RenderTexture`. Everything is a plain Pixi 3D node, light and material: the same
// scene is what Pixi's own renderer draws on the other side of the wipe.

import { Container3D, CubeGeometry, Geometry3D, getAttributeData, Material3D, Mesh3D, Model3D, PointLight, type Scene3DSource, SpotLight } from "@pixi/3d";
import { Assets, type RenderTexture, type Texture } from "pixi.js";
import { bunnyFigure } from "./figure.ts";

const POLYHAVEN = "polyhaven";
const RESOLUTION = "2k";

type Place = { at: [number, number, number]; turn?: number; scale?: number };

export interface Room {
  root: Container3D;
  /** The tube's glass: its emission is the picture. */
  screen: Material3D;
  lamp: SpotLight;
  corner: PointLight;
  /** Where the middle of the picture is. */
  tv: [number, number, number];
}

async function model(root: Container3D, name: string, place: Place, pick?: (label: string) => boolean): Promise<Model3D> {
  const source = await Assets.load<Scene3DSource>(`${POLYHAVEN}/models/${name}_${RESOLUTION}.glb`);
  const made = new Model3D({ source });
  if (pick) {
    for (const node of made.children) node.visible = pick(node.label ?? "");
  }
  made.position.set(...place.at);
  made.rotation.set(0, place.turn ?? 0, 0);
  made.scale.set(place.scale ?? 1);
  root.addChild(made);
  return made;
}

/** A scanned surface, `size` metres to a tile. */
async function surface(id: string, more: ConstructorParameters<typeof Material3D>[0] = {}): Promise<Material3D> {
  const load = async (map: string): Promise<Texture> => {
    const texture = await Assets.load<Texture>({ src: `${POLYHAVEN}/tex/${id}/${id}_${map}_${RESOLUTION}.jpg`, data: { autoGenerateMipmaps: true, addressMode: "repeat" } });
    texture.source.style.addressMode = "repeat";
    return texture;
  };
  const [color, normal, rough] = await Promise.all([load("diff"), load("nor_gl"), load("rough")]);
  return new Material3D({ baseColorTexture: color!, normalTexture: normal!, metallicRoughnessTexture: rough!, roughness: 1, metallic: 0, ...more });
}

/** A plane with its own UVs in metres over `tile`. */
function sheet(width: number, height: number, tile: number): Geometry3D {
  const [w, h, u, v] = [width / 2, height / 2, width / tile, height / tile];
  return new Geometry3D({
    positions: new Float32Array([-w, -h, 0, w, -h, 0, w, h, 0, -w, h, 0]),
    normals: new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1]),
    uvs: new Float32Array([0, v, u, v, u, 0, 0, 0]),
    indices: new Uint32Array([0, 1, 2, 0, 2, 3]),
  });
}

/**
 * The set's own glass is a part of its one mesh, told by its corner of the texture (television_02's atlas). It is
 * taken out, and comes back as a mesh of its own whose UVs span the picture. The lip around it is another: it lies in
 * the light of the whole screen at no distance, and has to be blacker than the rest of the set not to burn out.
 */
function splitScreen(geometry: Geometry3D): { shell: Geometry3D; lip: Geometry3D; glass: Geometry3D } {
  const positions = getAttributeData(geometry, "aPosition", 3);
  const normals = getAttributeData(geometry, "aNormal", 3);
  const uvs = getAttributeData(geometry, "aUV", 2);
  const indices = geometry.indices!;
  const isGlass = (i: number) => uvs[i * 2]! > 0.69 && uvs[i * 2 + 1]! < 0.236 && positions[i * 3 + 2]! > 0.0899 && positions[i * 3 + 1]! > 0.139 && Math.abs(positions[i * 3]! + 0.002) < 0.1585;
  const shell: number[] = [];
  const lip: number[] = [];
  const glass: number[] = [];
  const isLip = (i: number) => Math.abs(positions[i * 3]! + 0.002) < 0.176 && positions[i * 3 + 1]! > 0.124 && positions[i * 3 + 1]! < 0.394 && positions[i * 3 + 2]! > 0.06;
  for (let i = 0; i < indices.length; i += 3) {
    const triangle = [indices[i]!, indices[i + 1]!, indices[i + 2]!];
    (triangle.every(isGlass) ? glass : triangle.every(isLip) ? lip : shell).push(...triangle);
  }
  const box = { x0: Infinity, x1: -Infinity, y0: Infinity, y1: -Infinity };
  for (const i of glass) {
    box.x0 = Math.min(box.x0, positions[i * 3]!);
    box.x1 = Math.max(box.x1, positions[i * 3]!);
    box.y0 = Math.min(box.y0, positions[i * 3 + 1]!);
    box.y1 = Math.max(box.y1, positions[i * 3 + 1]!);
  }
  const picture = new Float32Array(uvs.length);
  for (let i = 0; i < picture.length / 2; i++) {
    // (The picture ends before the glass does, as a tube's does.)
    picture[i * 2] = ((positions[i * 3]! - box.x0) / (box.x1 - box.x0) - 0.5) * 1.07 + 0.5;
    picture[i * 2 + 1] = ((box.y1 - positions[i * 3 + 1]!) / (box.y1 - box.y0) - 0.5) * 1.07 + 0.5;
  }
  return {
    shell: new Geometry3D({ positions, normals, uvs, indices: new Uint32Array(shell) }),
    lip: new Geometry3D({ positions, normals, uvs, indices: new Uint32Array(lip) }),
    glass: new Geometry3D({ positions, normals, uvs: picture, indices: new Uint32Array(glass) }),
  };
}

function meshes(node: Container3D, out: Mesh3D[] = []): Mesh3D[] {
  if (node instanceof Mesh3D) out.push(node);
  for (const child of node.children) meshes(child as Container3D, out);
  return out;
}

export async function buildRoom(root: Container3D, picture: RenderTexture, poster: Texture): Promise<Room> {
  const TOP = 0.68;
  const [floor, wall, rug] = await Promise.all([surface("herringbone_parquet"), surface("beige_wall_001"), surface("wool_boucle")]);
  rug!.metallic = 0;

  const add = (geometry: Geometry3D, material: Material3D, at: [number, number, number], euler: [number, number, number] = [0, 0, 0]) => {
    const mesh = new Mesh3D({ geometry, material });
    mesh.position.set(...at);
    mesh.rotation.set(...euler);
    root.addChild(mesh);
    return mesh;
  };
  const right = Math.PI / 2;
  add(sheet(7, 5, 1.6), floor, [0, 0, 2.1], [-right, 0, 0]);
  add(sheet(7, 2.8, 2.2), wall, [0, 1.4, -0.44]);
  add(sheet(5, 2.8, 2.2), wall, [-2.35, 1.4, 2.1], [0, right, 0]);
  add(sheet(5, 2.8, 2.2), wall, [2.75, 1.4, 2.1], [0, -right, 0]);
  // The skirting.
  const paint = new Material3D({ baseColor: 0xe8e2d6, roughness: 0.35 });
  const skirt = add(new CubeGeometry(), paint, [0, 0.05, -0.43]);
  skirt.scale.set(7, 0.1, 0.02);
  const mat = add(sheet(2.5, 1.7, 0.7), rug, [0.05, 0.014, 1.45], [-right, 0, 0]);
  const edge = add(new CubeGeometry(), rug, [0.05, 0.0065, 1.45]);
  edge.scale.set(2.5, 0.013, 1.7);
  mat.castShadow = edge.castShadow = false;

  const S = 1.35;
  // Turned to the left: what the screen lights is then what the camera sees of the wall, the shelf and the floor.
  const TV = { x: 0.6, z: 0.0, turn: -0.62 };
  const [tv] = await Promise.all([
    model(root, "television_02", { at: [TV.x, TOP, TV.z], turn: TV.turn, scale: S }),
    model(root, "modern_wooden_cabinet", { at: [0, 0, 0] }).then((cabinet) => cabinet.scale.set(1, 1, 1.3)),
    model(root, "boombox", { at: [-0.84, TOP, 0.02], turn: 0.22, scale: 0.86 }),
    model(root, "book_encyclopedia_set_01", { at: [-0.36, TOP, -0.14] }, (label) => Number(label.slice(-2)) <= 12),
    model(root, "potted_plant_04", { at: [1.06, TOP, 0.03], turn: 0.6 }),
    model(root, "rubber_duck_toy", { at: [TV.x + 0.06, TOP + 0.411 * S, TV.z - 0.02], turn: -0.5, scale: 0.42 }),
    model(root, "alarm_clock_01", { at: [1.02, TOP, 0.24], turn: -0.5, scale: 0.95 }),
    model(root, "gaming_console", { at: [0.62, 0.014, 0.95], turn: -0.25 }),
    model(root, "gamepad", { at: [0.25, 0.015, 1.3], turn: -0.3 }),
    model(root, "throw_pillows_01", { at: [-1.35, 0.03, 0.95], turn: 0.55 }),
    model(root, "ceramic_vase_02", { at: [-1.62, 0, 0.12], scale: 1.5 }),
    model(root, "potted_plant_02", { at: [1.72, 0, 0.22], turn: 2.2, scale: 1.25 }),
    model(root, "portable_cassette_player", { at: [0.92, 0.036, 1.12], turn: 0.9 }),
    model(root, "hanging_picture_frame_01", { at: [-0.66, 1.46, -0.435], scale: 0.9 }).then((frame) => {
      const art = meshes(frame).find((m) => m.material.label === "hanging_picture_frame_01_artwork");
      if (art) art.material = new Material3D({ baseColorTexture: poster, roughness: 0.6 });
      const pane = meshes(frame).find((m) => m.material.label === "hanging_picture_frame_01_glass");
      if (pane) pane.visible = false;
    }),
  ]);
  // (Lying on its back, on the rug.)
  for (const child of root.children) for (const mesh of meshes(child as Container3D)) mesh.castShadow = mesh.receiveShadow = true;

  const screen = new Material3D({ baseColor: 0x050505, roughness: 0.09, emissive: { color: 0xffffff, texture: picture, strength: 1 } });
  const black = new Material3D({ baseColor: 0x060606, roughness: 0.9, specular: { factor: 0.1 } });
  for (const mesh of meshes(tv!)) {
    const { shell, lip, glass } = splitScreen(mesh.geometry);
    mesh.geometry = shell;
    mesh.addChild(new Mesh3D({ geometry: lip, material: black }), new Mesh3D({ geometry: glass, material: screen }));
  }

  const crystal = new Material3D({ baseColor: 0xffffff, roughness: 0.16, ior: 1.5, transmission: { factor: 1, thickness: 0.05, attenuationColor: 0xe6f0ff, attenuationDistance: 0.3 } });
  const gold = new Material3D({ baseColor: 0xf2b44c, metallic: 1, roughness: 0.34 });
  const china = new Material3D({ baseColor: 0xffffff, roughness: 0.45, vertexColors: true, clearcoat: { factor: 1, roughness: 0.05 } });
  const bunny = (height: number, material: Material3D, at: [number, number, number], turn: number, rounds = 1, colored = false) => {
    const mesh = add(bunnyFigure(height, rounds, colored), material, at, [0, turn, 0]);
    mesh.castShadow = mesh.receiveShadow = true;
    return mesh;
  };
  bunny(0.25, crystal, [0.15, TOP, 0.24], 0.15);
  bunny(0.2, china, [-0.13, TOP, 0.2], 0.42, 5, true);
  bunny(0.12, gold, [-0.37, TOP, 0.25], 0.72, 3);
  bunny(0.34, china, [-0.42, 0.014, 0.98], 0.45, 5, true);

  // A lamp over the shoulder, and one in the corner behind the plant.
  const lamp = new SpotLight({ color: 0xffb070, intensity: 2.2, coneAngle: 40, penumbra: 0.9, radius: 0.12, castShadow: true });
  lamp.position.set(1.9, 2.5, 2.3);
  lamp.lookAt({ x: -0.5, y: 0.6, z: 0.2 });
  root.addChild(lamp);
  const corner = new PointLight({ color: 0xff9a50, intensity: 0.5, radius: 0.06 });
  corner.position.set(2.2, 0.35, 0.0);
  root.addChild(corner);

  return { root, screen, lamp, corner, tv: [TV.x + Math.sin(TV.turn) * 0.12 * S, TOP + 0.2585 * S, TV.z + Math.cos(TV.turn) * 0.12 * S] };
}
