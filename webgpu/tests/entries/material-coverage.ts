// A plain r188 application for testing the desktop conversion and report.
// Each band exercises a distinct coverage status without any renderer hooks.
import * as T from "three/webgpu";
import { attribute, float, instanceIndex, positionGeometry, screenUV, vec2, vec3, vec4 } from "three/tsl";

const renderer = new T.WebGPURenderer();
await renderer.init();
renderer.setSize(innerWidth, innerHeight);
const scene = new T.Scene();
scene.name = "Coverage";
scene.background = new T.Color(0x0b1220);
const camera = new T.OrthographicCamera(-5,5,2.9,-2.9,0.1,15);
camera.position.z = 5;
const emit = new T.MeshPhysicalNodeMaterial({ clearcoat: 0.3, roughness: 0.5 });
emit.emissiveNode = vec3(screenUV,0);
emit.roughnessNode = float(0.3);
const paint = new T.MeshStandardNodeMaterial();
paint.positionNode = positionGeometry.add(attribute("offset","vec3").mul(float(instanceIndex).add(1)));
const warp = new T.MeshStandardNodeMaterial();
// Straight to the screen, without the projection of the camera. This has no place in the world for a ray to meet.
warp.vertexNode = vec4(positionGeometry.xy.add(vec2(2,0)).div(vec2(5,2.9)),0.5,1);
const left = new T.MeshStandardMaterial({ transparent: true, opacity: 0.5, blending: T.AdditiveBlending });
left.userData.threeRTEffect = false;
const overlay = new T.MeshBasicMaterial({ transparent: true, depthWrite: false });
overlay.userData.threeRTComposite = true;
const materials = [
  paint, emit, left, warp, overlay,
];
const geometry = new T.BoxGeometry(1.78,3.4,0.5);
geometry.setAttribute("offset", new T.BufferAttribute(new Float32Array(geometry.getAttribute("position").count*3),3));
for (const [i, m] of materials.entries()) {
  const mesh = new T.Mesh(geometry,m);
  mesh.name = ["Paint", "Screen input", "Transparent", "Warp", "Overlay"][i];
  mesh.position.x = (i-2)*2;
  mesh.castShadow = mesh.receiveShadow = true;
  scene.add(mesh);
}
const sun = new T.DirectionalLight(0xffffff, 2);
sun.position.set(-3,4,5);
sun.castShadow = true;
scene.add(sun);
const flash = new T.Mesh(geometry,new T.MeshBasicMaterial({wireframe:true}));
flash.name = "Transient";
flash.position.x = 6;
scene.add(flash);
let tick = 0;
await renderer.setAnimationLoop(() => {
  flash.visible = ++tick === 2;
  renderer.render(scene,camera);
});
