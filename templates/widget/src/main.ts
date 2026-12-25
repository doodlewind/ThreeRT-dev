// A clock that stands on the desktop. The page is clear where the clock is not, and it draws once a second: between
// two ticks nothing runs (docs/WIDGETS.md).
import * as THREE from "three/webgpu";

const kept = JSON.parse(localStorage.getItem("clock") ?? "{}") as { seconds?: boolean; night?: boolean };
let { seconds = true, night = false } = kept;

const renderer = new THREE.WebGPURenderer({ antialias: true, alpha: true });
renderer.setPixelRatio(devicePixelRatio);
renderer.setSize(innerWidth, innerHeight);
renderer.setClearColor(0, 0);
renderer.toneMapping = THREE.AgXToneMapping;
renderer.toneMappingExposure = 1.35;
document.body.append(renderer.domElement);
await renderer.init();

const scene = new THREE.Scene(), camera = new THREE.PerspectiveCamera(24, innerWidth / innerHeight, 0.1, 50);
camera.position.set(0.7, 1, 8.6);
camera.lookAt(0, 0.1, 0);
camera.updateMatrixWorld();

// What the metal reflects: a dark room with a window on the left and a lamp above.
{
  const room = new THREE.Scene(), light = (w: number, h: number, power: number, colour: number, at: [number, number, number]) => {
    const m = new THREE.Mesh(new THREE.PlaneGeometry(w, h), new THREE.MeshBasicMaterial({ color: new THREE.Color(colour).multiplyScalar(power), side: THREE.DoubleSide }));
    m.position.set(...at);
    m.lookAt(0, 0, 0);
    room.add(m);
  };
  room.add(new THREE.Mesh(new THREE.SphereGeometry(12), new THREE.MeshBasicMaterial({ color: 0x3a3733, side: THREE.BackSide })));
  light(4, 7, 7, 0xf3f6ff, [-7, 3, 4]);
  light(5, 2, 9, 0xffe2bd, [1, 8, 3]);
  light(1.2, 6, 3, 0xffffff, [8, 1, 2]);
  scene.environment = new THREE.PMREMGenerator(renderer).fromScene(room, 0.02).texture;
}
const sun = new THREE.DirectionalLight(0xfff2df, 2.2);
sun.position.set(-3, 4, 5);
sun.castShadow = true;
sun.shadow.mapSize.set(1024, 1024);
sun.shadow.radius = 4;
Object.assign(sun.shadow.camera, { left: -2, right: 2, top: 2, bottom: -2, near: 1, far: 14 });
scene.add(sun);
renderer.shadowMap.enabled = true;
renderer.shadowMap.type = THREE.PCFShadowMap;

const brass = new THREE.MeshStandardMaterial({ color: 0xc89b56, metalness: 1, roughness: 0.24 });
const enamel = new THREE.MeshPhysicalMaterial({ color: 0xf4efe4, roughness: 0.38, clearcoat: 0.6, clearcoatRoughness: 0.2 });
const ink = new THREE.MeshStandardMaterial({ color: 0x1d2126, roughness: 0.45, metalness: 0.2 });
const red = new THREE.MeshStandardMaterial({ color: 0xb5321f, roughness: 0.4 });
const clock = new THREE.Group();
scene.add(clock);
function part(geometry: THREE.BufferGeometry, material: THREE.Material, parent: THREE.Object3D = clock) {
  const m = new THREE.Mesh(geometry, material);
  m.castShadow = m.receiveShadow = true;
  parent.add(m);
  return m;
}
/** A solid of revolution about the clock's axis, from [radius, depth] pairs. */
const turned = (profile: [number, number][]) => new THREE.LatheGeometry(profile.map(([r, z]) => new THREE.Vector2(r, z)), 128).rotateX(Math.PI / 2);

part(turned([[0, -0.42], [0.95, -0.42], [1.22, -0.3], [1.32, -0.05], [1.36, 0.1], [1.33, 0.17], [1.24, 0.19], [1.17, 0.13], [1.15, 0.02]]), brass);
part(new THREE.CircleGeometry(1.17, 96).translate(0, 0, 0.02), enamel);
for (let i = 0; i < 60; i++) {
  const hour = i % 5 === 0, a = i * Math.PI / 30, r = hour ? 0.98 : 1.045;
  part(new THREE.BoxGeometry(hour ? 0.045 : 0.012, hour ? 0.19 : 0.05, 0.012), ink).position.set(Math.sin(a) * r, Math.cos(a) * r, 0.03);
  clock.children.at(-1)!.rotation.z = -a;
}
for (const side of [-1, 1]) {
  const foot = part(new THREE.CapsuleGeometry(0.075, 0.34, 8, 24), brass);
  foot.position.set(side * 0.78, -1.22, -0.02);
  foot.rotation.z = side * 0.42;
}
part(new THREE.TorusGeometry(0.2, 0.035, 24, 64), brass).position.set(0, 1.52, -0.1);
part(new THREE.CylinderGeometry(0.06, 0.08, 0.12, 32), brass).position.set(0, 1.35, -0.1);

/** A hand from its pivot, `tail` behind it. */
function hand(length: number, width: number, tail: number, z: number, material: THREE.Material) {
  const shape = new THREE.Shape([[-width, -tail], [width, -tail], [width * 0.55, length], [0, length + width], [-width * 0.55, length]].map(([x, y]) => new THREE.Vector2(x, y)));
  const pivot = new THREE.Group();
  part(new THREE.ExtrudeGeometry(shape, { depth: 0.012, bevelSize: 0.006, bevelThickness: 0.006, bevelSegments: 2 }), material, pivot);
  pivot.position.z = z;
  clock.add(pivot);
  return pivot;
}
const hours = hand(0.58, 0.045, 0.14, 0.06, ink), minutes = hand(0.88, 0.033, 0.16, 0.09, ink), ticking = hand(0.95, 0.011, 0.24, 0.12, red);
part(new THREE.CylinderGeometry(0.06, 0.06, 0.09, 32).rotateX(Math.PI / 2), brass).position.z = 0.12;

// ---- Where the thing is: it can be held at its rim, ring and feet, and the dial is the page's.
const widget = ThreeRT.widget!;
/** What lies between two corners of the clock's plane, in the page's pixels. */
function region(left: number, top: number, right: number, bottom: number, touch: "move" | "press" = "move") {
  const [a, b] = [[left, top], [right, bottom]].map(([x, y]) => new THREE.Vector3(x, y, 0).project(camera)).map(v => ({ x: (v.x + 1) / 2 * innerWidth, y: (1 - v.y) / 2 * innerHeight }));
  return { x: a.x, y: a.y, width: b.x - a.x, height: b.y - a.y, radius: Math.min(b.x - a.x, b.y - a.y) / 2, touch };
}
widget.shape([region(-1.36, 1.36, 1.36, -1.36), region(-0.24, 1.78, 0.24, 1.2), region(-1, -1, -0.6, -1.55), region(0.6, -1, 1, -1.55), region(-1.15, 1.15, 1.15, -1.15, "press")]);

function look() {
  enamel.color.set(night ? 0x20262c : 0xf4efe4);
  ink.color.set(night ? 0xe9dfca : 0x1d2126);
  ticking.visible = seconds;
  widget.menu([{ id: "seconds", title: "Second Hand", checked: seconds }, { id: "night", title: "Dark Dial", checked: night }]);
  localStorage.setItem("clock", JSON.stringify({ seconds, night }));
}
widget.on("menu", id => {
  if (id === "seconds") seconds = !seconds;
  if (id === "night") night = !night;
  look();
  show();
});
// A click on the dial.
renderer.domElement.addEventListener("click", () => { night = !night; look(); show(); });

// ---- The time
let timer = 0;
function show() {
  clearTimeout(timer);
  const now = new Date(), s = now.getSeconds(), m = now.getMinutes() + (seconds ? s / 60 : 0), h = now.getHours() % 12 + m / 60;
  hours.rotation.z = -h * Math.PI / 6;
  minutes.rotation.z = -m * Math.PI / 30;
  ticking.rotation.z = -s * Math.PI / 30;
  renderer.render(scene, camera);
  // The next tick; without a second hand, the next minute.
  timer = setTimeout(() => requestAnimationFrame(show), seconds ? 1000 - now.getMilliseconds() : 60_000 - s * 1000 - now.getMilliseconds());
}
look();
show();
