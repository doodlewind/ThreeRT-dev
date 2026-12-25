// What macos/Widget/tests/widget.ts drives: every part of ThreeRT.widget once. It keeps what happened in localStorage,
// where the test reads it.
import * as THREE from "three/webgpu";

const widget = ThreeRT.widget!, seen: Record<string, unknown> = { host: ThreeRT.host.id, has: ThreeRT.has("widget.near"), not: ThreeRT.has("input.touch"), runs: 1 + (JSON.parse(localStorage.getItem("seen") ?? "{}").runs ?? 0) };
const note = (key: string, value: unknown) => { seen[key] = value; localStorage.setItem("seen", JSON.stringify(seen)); };

const renderer = new THREE.WebGPURenderer({ antialias: true, alpha: true });
document.body.prepend(renderer.domElement);
await renderer.init();
const scene = new THREE.Scene(), camera = new THREE.OrthographicCamera(), disc = new THREE.Mesh(new THREE.CircleGeometry(80, 64), new THREE.MeshBasicMaterial({ color: 0x2f7d5b }));
scene.add(disc);
camera.position.z = 5;
function draw() {
  Object.assign(camera, { left: -innerWidth / 2, right: innerWidth / 2, top: innerHeight / 2, bottom: -innerHeight / 2 });
  camera.updateProjectionMatrix();
  renderer.setPixelRatio(devicePixelRatio);
  renderer.setSize(innerWidth, innerHeight);
  renderer.render(scene, camera);
}
draw();
note("size", [innerWidth, innerHeight, devicePixelRatio]);
addEventListener("resize", () => { note("size", [innerWidth, innerHeight, devicePixelRatio]); requestAnimationFrame(draw); });

// The disc is held, its middle belongs to the field; outside is the desktop's.
widget.shape((x, y) => {
  const dx = x - innerWidth / 2, dy = y - innerHeight / 2;
  return x > 55 && x < 245 && y > 85 && y < 120 ? "type" : Math.hypot(dx, dy) < 80 ? "move" : "none";
});
const field = document.querySelector<HTMLInputElement>("#field")!;
field.addEventListener("input", () => note("text", field.value));
renderer.domElement.addEventListener("click", e => { note("click", [Math.round(e.clientX), Math.round(e.clientY)]); disc.material.color.set(0xc8553d); requestAnimationFrame(draw); });
addEventListener("keydown", e => {
  if (e.key === "l") widget.resize(400, 300);
  if (e.key === "p") widget.pin(false);
  if (e.key === "g") { let n = 0; const go = () => { draw(); if (++n < 90) requestAnimationFrame(go); else note("animated", n); }; go(); }
  note("key", e.key);
});
widget.on("near", at => note("near", [Math.round(at.x), Math.round(at.y)]));
widget.on("hover", on => note("hover", on));
widget.on("change", c => note("change", c));
widget.on("drag", on => note("drag", on));
widget.on("drop", async files => note("drop", [files[0].name, new TextDecoder().decode(await files[0].arrayBuffer())]));
widget.menu([{ id: "one", title: "One" }, "-", { id: "more", title: "More", items: [{ id: "two", title: "Two", checked: true }] }]);
const reply = await fetch("index.html");
note("fetch", [reply.status, (await fetch("../../../etc/hosts")).status]);
// Nothing outside the package: neither by request nor by socket.
note("away", await fetch("https://example.com/").then(r => r.ok, () => false));
note("socket", await new Promise(done => { try { const s = new WebSocket("wss://example.com/"); s.onopen = () => done(true); s.onerror = s.onclose = () => done(false); } catch { done(false); } }));
