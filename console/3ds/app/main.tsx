// PlayStation 3 / PS Vita / Nintendo 3DS Unified Three.js r187 Showcase on Old & New 3DS:
// - Top screen (400x240): Hardware DMP PICA200 3D PBR + Stenciled Mirror + Stereoscopic 3D + minimal HUD
// - Bottom screen (320x240): Interactive touch orbit, Demo switcher, HDRI switcher, and live telemetry
import * as THREE from "three";
import { createSignal, For, Show } from "solid-js";
import { mount } from "@pocketjs/framework/solid";
import { AuxiliarySurface, Text, View } from "@pocketjs/framework/components";
import { BTN, touches } from "@pocketjs/framework/input";
import { analogX, analogY, onFrame } from "@pocketjs/framework/lifecycle";
import { ConsoleRenderer } from "../../js/renderer.ts";
import { createHdriPresets, createShowcaseDemos } from "../../showcase/demos.ts";

interface DeviceInfo {
  model: string;
  ip: string;
  port: number;
  linearFree: number;
  vramFree: number;
  reloads: number;
  slider3d: number;
}

interface ControlPayload {
  demo?: number;
  hdri?: number;
  yaw?: number;
  pitch?: number;
  distance?: number;
  mirror?: boolean;
  hud?: boolean;
  autoRotate?: boolean;
  simTime?: number;
}

declare global {
  // eslint-disable-next-line no-var
  var __threert3ds:
    | {
        getDeviceInfo(): string | null;
        pollControl(): string | null;
      }
    | undefined;
}

function readDeviceInfo(): DeviceInfo {
  try {
    const raw = globalThis.__threert3ds?.getDeviceInfo();
    if (raw) return JSON.parse(raw) as DeviceInfo;
  } catch {}
  return {
    model: "Old 3DS",
    ip: "0.0.0.0",
    port: 9333,
    linearFree: 0,
    vramFree: 0,
    reloads: 0,
    slider3d: 0,
  };
}

function App() {
  const renderer = new ConsoleRenderer();
  renderer.toneMappingExposure = 1.06;

  const hdriPresets = createHdriPresets();
  const demos = createShowcaseDemos(renderer, hdriPresets);
  const camera = new THREE.PerspectiveCamera(46, 400 / 240, 0.15, 95);

  const [demoIndex, setDemoIndex] = createSignal(0);
  const [hdriIndex, setHdriIndex] = createSignal(0);
  const [hudVisible, setHudVisible] = createSignal(true);
  const [autoRotate, setAutoRotate] = createSignal(true);
  const [mirrorOn, setMirrorOn] = createSignal(true);

  const [fps, setFps] = createSignal(30);
  const [triangles, setTriangles] = createSignal(0);
  const [drawCalls, setDrawCalls] = createSignal(0);
  const [renderMs, setRenderMs] = createSignal(0);
  const [computeMs, setComputeMs] = createSignal(0);
  const [vramMb, setVramMb] = createSignal("0.0");
  const [devInfo, setDevInfo] = createSignal<DeviceInfo>(readDeviceInfo());

  let yaw = demos[0]!.defaultYaw;
  let pitch = demos[0]!.defaultPitch;
  let distance = demos[0]!.defaultDistance;
  let simTime = 0;
  let paused = false;

  let fpsFrames = 0;
  let fpsWindowStart = renderer.nowMs();
  let lastMs = fpsWindowStart;
  let lastTouchX: number | null = null;
  let lastTouchY: number | null = null;
  let touchWasDown = false;

  const applyDemo = (idx: number) => {
    const wrapped = ((idx % demos.length) + demos.length) % demos.length;
    setDemoIndex(wrapped);
    const d = demos[wrapped]!;
    yaw = d.defaultYaw;
    pitch = d.defaultPitch;
    distance = d.defaultDistance;
    d.applyHdri?.(hdriPresets[hdriIndex()]!);
    renderer.setSky(d.sky);
    renderer.setMirror(d.mirror);
    renderer.setBloom(d.bloom);
    renderer.mirrorEnabled = mirrorOn();
  };

  const applyHdri = (idx: number) => {
    const wrapped = ((idx % hdriPresets.length) + hdriPresets.length) % hdriPresets.length;
    setHdriIndex(wrapped);
    const d = demos[demoIndex()]!;
    if (d.applyHdri) {
      d.applyHdri(hdriPresets[wrapped]!);
      renderer.setSky(d.sky);
    }
  };

  applyDemo(0);

  let prevButtons = 0;

  onFrame((held) => {
    const pressed = held & ~prevButtons;
    prevButtons = held;
    const now = renderer.nowMs();
    const dt = Math.min(0.08, Math.max(0.001, (now - lastMs) / 1000));
    lastMs = now;

    // 1. Remote Wi-Fi DevShell CONTROL payload
    const ctrlRaw = renderer.pollControl();
    if (ctrlRaw) {
      try {
        const ctrl = JSON.parse(ctrlRaw) as ControlPayload;
        if (typeof ctrl.demo === "number" && ctrl.demo !== demoIndex()) {
          applyDemo(ctrl.demo);
        }
        if (typeof ctrl.hdri === "number" && ctrl.hdri !== hdriIndex()) {
          applyHdri(ctrl.hdri);
        }
        if (typeof ctrl.mirror === "boolean") {
          setMirrorOn(ctrl.mirror);
          renderer.mirrorEnabled = ctrl.mirror;
        }
        if (typeof ctrl.hud === "boolean") setHudVisible(ctrl.hud);
        if (typeof ctrl.autoRotate === "boolean") setAutoRotate(ctrl.autoRotate);
        if (typeof ctrl.yaw === "number") yaw = ctrl.yaw;
        if (typeof ctrl.pitch === "number") pitch = ctrl.pitch;
        if (typeof ctrl.distance === "number") distance = ctrl.distance;
        if (typeof ctrl.simTime === "number") simTime = ctrl.simTime;
      } catch {}
    }

    // 2. Physical 3DS buttons (L/R demo, Y=SQUARE HDRI, X=TRIANGLE mirror, A=CIRCLE auto-rotate, B=CROSS pause, SELECT HUD)
    if (pressed & BTN.LTRIGGER) applyDemo(demoIndex() - 1);
    if (pressed & BTN.RTRIGGER) applyDemo(demoIndex() + 1);
    if (pressed & BTN.SQUARE) applyHdri(hdriIndex() + 1);
    if (pressed & BTN.TRIANGLE) {
      const next = !mirrorOn();
      setMirrorOn(next);
      renderer.mirrorEnabled = next;
    }
    if (pressed & BTN.CIRCLE) setAutoRotate((v) => !v);
    if (pressed & BTN.CROSS) paused = !paused;
    if (pressed & BTN.SELECT) setHudVisible((v) => !v);

    // 3. Circle Pad orbit + D-Pad zoom
    const lx = analogX();
    const ly = analogY();
    if (Math.abs(lx) > 0.14) yaw -= lx * dt * 1.9;
    if (Math.abs(ly) > 0.14) {
      pitch = Math.max(-0.55, Math.min(1.28, pitch + ly * dt * 1.35));
    }
    if (held & BTN.UP) distance = Math.max(2.4, distance - dt * 3.8);
    if (held & BTN.DOWN) distance = Math.min(18.0, distance + dt * 3.8);

    // 4. Bottom touchscreen: tap top half buttons OR drag bottom orbit zone
    const activeTouches = touches();
    if (activeTouches && activeTouches.length > 0 && activeTouches[0]) {
      const tx = activeTouches[0].x;
      const ty = activeTouches[0].y;
      if (!touchWasDown) {
        // Button tap zones on bottom 320x240 screen
        if (ty >= 36 && ty <= 72) {
          // 5 demo tabs across width
          const col = Math.min(demos.length - 1, Math.max(0, Math.floor(((tx - 8) / 304) * demos.length)));
          applyDemo(col);
        } else if (ty >= 78 && ty <= 108) {
          // 3 HDRI buttons on left + Mirror toggle on right
          if (tx < 230) {
            const hcol = Math.min(2, Math.max(0, Math.floor(((tx - 8) / 222) * 3)));
            applyHdri(hcol);
          } else {
            const next = !mirrorOn();
            setMirrorOn(next);
            renderer.mirrorEnabled = next;
          }
        }
      }
      // Touch-drag anywhere below y=112 orbits camera smoothly
      if (ty >= 112 && lastTouchX !== null && lastTouchY !== null) {
        yaw -= (tx - lastTouchX) * 0.015;
        pitch = Math.max(-0.55, Math.min(1.28, pitch + (ty - lastTouchY) * 0.012));
      }
      lastTouchX = tx;
      lastTouchY = ty;
      touchWasDown = true;
    } else {
      lastTouchX = null;
      lastTouchY = null;
      touchWasDown = false;
    }

    const demo = demos[demoIndex()]!;
    if (!paused) {
      simTime += dt;
      if (autoRotate()) yaw += dt * 0.24;
    }

    // 5. Update active Three.js scene + orbit camera
    const cosP = Math.cos(pitch);
    camera.position.set(
      Math.sin(yaw) * cosP * distance,
      demo.targetY + Math.sin(pitch) * distance,
      Math.cos(yaw) * cosP * distance,
    );
    camera.lookAt(0, demo.targetY, 0);
    camera.updateMatrixWorld(false);

    demo.update(simTime, dt);

    // 6. Render Three.js r187 scene graph via PICA200 (__pica3d)
    renderer.render(demo.scene, camera);

    // 7. Update telemetry at 2 Hz
    fpsFrames++;
    const elapsed = now - fpsWindowStart;
    if (elapsed >= 500) {
      setFps(Math.round((fpsFrames * 1000) / Math.max(1, elapsed)));
      fpsFrames = 0;
      fpsWindowStart = now;

      const st = renderer.getNativeStats();
      setTriangles(st.triangles);
      setDrawCalls(st.drawCalls);
      setRenderMs(Math.round(st.renderMs * 10) / 10);
      setVramMb((st.vramBytes / (1024 * 1024)).toFixed(1));
      const spu = renderer.getSpuStats();
      setComputeMs(Math.round(spu.lastMs * 10) / 10);
      setDevInfo(readDeviceInfo());
    }
  });

  const demoTitles = [
    "Damaged Helmet (glTF PBR)",
    "Liquid Metal + Stencil Mirror",
    "Living Earth & 3D Cosmos",
    "Instanced Kinetic Wave (64 PBR)",
    "PBR Material Grid (3x6)",
  ] as const;
  const demoTabs = ["Helmet", "Metal", "Earth", "Wave", "Grid"] as const;
  const hdriTabs = ["Esplanade", "Sunset", "Studio"] as const;

  const currentDemo = () => demos[demoIndex()]!;
  const currentTitle = () => demoTitles[demoIndex()] ?? currentDemo().title;
  const currentHdriLabel = () => hdriTabs[hdriIndex()] ?? hdriPresets[hdriIndex()]!.label;
  const mb = (bytes: number) => `${(bytes / (1024 * 1024)).toFixed(1)} MB`;

  return (
    <View class="w-[400px] h-[240px] flex flex-col justify-between p-[8px]">
      <Show when={hudVisible()}>
        <View class="flex flex-row justify-between items-center bg-[#060b16aa] px-[8px] py-[4px] rounded-[4px]">
          <Text class="text-[12px] font-bold text-[#f8fafc]">{currentTitle()}</Text>
          <Text class="text-[12px] font-bold text-[#38bdf8]">{`${fps()} fps`}</Text>
        </View>
      </Show>

      <Show when={hudVisible()}>
        <View class="flex flex-row justify-between items-center bg-[#060b16aa] px-[8px] py-[3px] rounded-[4px]">
          <Text class="text-[10px] text-[#cbd5e1]">
            {`${triangles().toLocaleString()} tris · ${drawCalls()} draws · ${vramMb()} MB`}
          </Text>
          <Text class="text-[10px] text-[#34d399]">
            {devInfo().slider3d > 0.02
              ? `Stereo 3D ${Math.round(devInfo().slider3d * 100)}%`
              : `${devInfo().model} · PICA200`}
          </Text>
        </View>
      </Show>

      <AuxiliarySurface>
        <View class="w-[320px] h-[240px] bg-[#0b101a] p-[8px] flex flex-col justify-between">
          {/* Header */}
          <View class="flex flex-row justify-between items-center">
            <Text class="text-[14px] font-bold text-[#f8fafc]">ThreeRT · 3DS PICA200</Text>
            <Text class="text-[10px] text-[#38bdf8]">{`three r${THREE.REVISION} · ${fps()} fps`}</Text>
          </View>

          {/* 5 Demo Switcher Tabs */}
          <View class="flex flex-row gap-[3px]">
            <For each={demoTabs}>
              {(label, i) => (
                <View
                  class={
                    demoIndex() === i()
                      ? "flex-1 bg-[#0284c7] py-[8px] px-[2px] rounded-[4px] items-center"
                      : "flex-1 bg-[#1e293b] py-[8px] px-[2px] rounded-[4px] items-center"
                  }
                >
                  <Text class="text-[10px] font-bold text-[#f8fafc]">{label}</Text>
                </View>
              )}
            </For>
          </View>

          {/* 3 HDRI Presets + Mirror Toggle */}
          <View class="flex flex-row gap-[4px]">
            <For each={hdriTabs}>
              {(label, i) => (
                <View
                  class={
                    hdriIndex() === i() && currentDemo().supportsHdri
                      ? "flex-1 bg-[#0f766e] py-[6px] px-[4px] rounded-[4px] items-center"
                      : "flex-1 bg-[#172033] py-[6px] px-[4px] rounded-[4px] items-center"
                  }
                >
                  <Text class="text-[10px] text-[#e2e8f0]">{label}</Text>
                </View>
              )}
            </For>
            <View
              class={
                mirrorOn()
                  ? "w-[80px] bg-[#b45309] py-[6px] px-[4px] rounded-[4px] items-center"
                  : "w-[80px] bg-[#172033] py-[6px] px-[4px] rounded-[4px] items-center"
              }
            >
              <Text class="text-[10px] text-[#f8fafc]">
                {mirrorOn() ? "Mirror On" : "Mirror Off"}
              </Text>
            </View>
          </View>

          {/* Touch Orbit Pad + Telemetry */}
          <View class="bg-[#111827] p-[8px] rounded-[6px] flex flex-col gap-[4px] h-[92px] justify-between">
            <Text class="text-[10px] text-[#94a3b8]">
              Drag / Circle Pad: orbit · D-Pad: zoom · L/R: demo
            </Text>
            <View class="flex flex-col gap-[2px]">
              <Text class="text-[10px] text-[#e2e8f0]">
                {`GPU ${renderMs()} ms · ARM11 ${computeMs()} ms · Env: ${currentHdriLabel()}`}
              </Text>
              <Text class="text-[10px] text-[#94a3b8]">
                {`${devInfo().model} · Linear ${mb(devInfo().linearFree)} · VRAM ${mb(devInfo().vramFree)} · :9333`}
              </Text>
            </View>
          </View>

          <View class="flex flex-row justify-between">
            <Text class="text-[10px] text-[#64748b]">Slide 3D for stereoscopic Three.js</Text>
            <Text class="text-[10px] text-[#64748b]">L+R+START exit</Text>
          </View>
        </View>
      </AuxiliarySurface>
    </View>
  );
}

mount(() => <App />);
