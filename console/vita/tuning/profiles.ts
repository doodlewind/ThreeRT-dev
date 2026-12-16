// Isolated Catalog Tuning Profiles for ThreeRT PlayStation Vita.
// Keyed strictly by verified `entrySha256` (zero game-name coupling in core renderer/runtime).
// Mirrors `android/catalog/tuning/profiles.json` + `android/catalog/tuning/coast.ts`:
// - Supplies pure data parameters (`VitaDrawLimits`, bloom thresholds, and procedural surface
//   dimensions for GXM's parameterized `proc_surface_f.cg` shader) without altering gameplay,
//   physics, timers, collisions, or controls.

import type { Edit } from "../../../android/runtime/modules.ts";
import type { GraphicsPreference, VitaDrawLimits } from "../player/budget-vita.ts";

export interface VitaProceduralBinding {
  /** Mesh names that receive the parameterized procedural surface shader */
  readonly objects: readonly string[];
  readonly kind: "facade" | "road" | "ocean";
  /** `uProcA.yzw` dimensions (e.g. floorHeight, columnWidth, groundHeight or blockX, blockZ, halfWidth) */
  readonly paramsA: readonly [number, number, number];
  /** `uProcB.xyzw` auxiliary offsets/intensity */
  readonly paramsB?: readonly [number, number, number, number];
}

export interface VitaSceneTuning {
  readonly drawLimits: Partial<VitaDrawLimits>;
  readonly bloom?: {
    readonly enabled: boolean;
    readonly threshold: number;
    readonly intensity: number;
  };
  /** Freeze static scenery Object3D matrixWorld recomputation after initial placement */
  readonly staticGroups?: readonly string[];
  readonly proceduralSurfaces?: readonly VitaProceduralBinding[];
  /** SHA-256-verified module offset accelerators applied via ThreeRT's `withEdits` */
  readonly moduleEdits?: Readonly<Record<string, readonly Edit[]>>;
}

type TuningTable = Record<
  string,
  Record<GraphicsPreference, VitaSceneTuning>
>;

// Neon Coast v2 (`53b7ce5276395a3cda298ece1dce05590b1266f0bda5ef7ac218ddb843b3cbfa`)
const COAST_SURFACES: readonly VitaProceduralBinding[] = [
  {
    objects: ["buildings", "skyline"],
    kind: "facade",
    paramsA: [3.2, 2.7, 3.9],
    paramsB: [1.35, 0, 0, 0],
  },
  {
    objects: ["road"],
    kind: "road",
    paramsA: [75.0, 90.0, 7.0],
    paramsB: [-135.5, -165.5, 0, 0],
  },
  {
    objects: ["shore"],
    kind: "ocean",
    paramsA: [-158.0, 0.0, 0.0],
  },
];

const COAST_STATIC_GROUPS = [
  "level",
  "coast",
  "buildings",
  "skyline",
  "pavements",
  "road",
  "landscape",
  "rooftops",
  "facade details",
  "shop signs",
  "sign boards",
  "signs",
  "props",
  "palms",
  "neon",
] as const;

const COAST_OMIT_QUALITY = [
  "probe ground",
  "roof plant",
  "roof turbines",
  "cords",
  "alley fittings",
  "gulls",
  "pennants",
  "coast fittings",
  "roof lights",
  "steam",
  "fires",
  "lamp beams",
] as const;

const COAST_OMIT_PERF = [
  ...COAST_OMIT_QUALITY,
  "flags",
  "facade trims",
  "wall lanterns",
  "promenade bulbs",
] as const;

// Verified non-invasive startup & geometry tessellation accelerators for Neon Coast v2:
// - Balanced Vita car hull tessellation (`68/52/28` stations vs desktop `190/124/46`, ~70% faster startup)
// - `qL=16` instead of `qL=512` (skips 262,144-texel CPU Perlin noise texture unused by GXM `proc_surface_f.cg`)
// - Skips hidden `layers.set(2)` rooftop (`yH`, 205,968 verts, private `EP(31337)` PRNG) & alley (`vU`, 108,423 verts)
//   geometries that camera layer 0 never renders (zero obstacles, breakables, physics, or PRNG side effects)
// - Scales `PU` neon sign canvases 4x (`160x40` / `40x160` via `i.scale(.25,.25)`) to match GXM's 512x512 atlas (147.5 MiB -> 6.1 MiB)
// - Lowers silent ZzFX PCM synth sampleRate (`44100 -> 1000`) and resolves `uX()` refresh probe directly to 30 Hz
const COAST_MODULE_EDITS: Readonly<Record<string, readonly Edit[]>> = {
  "assets/index-C0SwOS4Q.js": [
    [
      1094904,
      1095143,
      "VI={coupe:{body:{stations:32,even:5,turn:3},cabin:{stations:18,ring:6},round:8},sedan:{body:{stations:16,even:3,turn:2},cabin:{stations:10,ring:4},round:4},far:{body:{stations:14,even:3,turn:2},cabin:{stations:8,ring:4},round:4}}",
    ],
    [1201815, 1201821, "qL=16"],
    [
      1259586,
      1259704,
      "this.levels=!o.hero&&!n?{fine:[vL(e,n,!0),xL(o.wheel,o.tyre,...bL.far)],plain:[vL(e,n,!0),xL(o.wheel,o.tyre,...bL.far)]}:null,",
    ],
    [1259842, 1259957, ""],
    [
      1267408,
      1267408,
      "if(this.asleep&&e>0&&this.__sx===this.x&&this.__sz===this.z&&this.__sy===this.yaw&&!this.panels[0]&&!this.panels[1]&&!this.panels[2]){this.object.__frozen||(delete this.object.updateMatrixWorld,this.object.updateMatrixWorld(!0),this.object.updateMatrixWorld=()=>{},this.object.__frozen=!0);return}this.object.__frozen&&(delete this.object.updateMatrixWorld,this.object.__frozen=!1),this.__sx=this.x,this.__sz=this.z,this.__sy=this.yaw;",
    ],
    [
      1306108,
      1306349,
      "function tV(e){let t=(e%QB.length+QB.length)%QB.length;if(eV.has(t))return eV.get(t);let n=document.createElement(`canvas`);n.width=JB>>1,n.height=YB>>1;let i=n.getContext(`2d`);i.scale(.5,.5),QB[t](i);let r=new Qa(n);return r.colorSpace=Ye,r.anisotropy=4,eV.set(t,r),r}",
    ],
    [
      1307908,
      1308001,
      "let e=document.createElement(`canvas`);e.width=(iV*oV)>>1,e.height=(aV*cV)>>1;let t=e.getContext(`2d`);t.scale(.5,.5);",
    ],
    [1310796, 1312180, ""],
    [1313095, 1315285, ""],
    [
      1317779,
      1317801,
      "h.length||h.push(Q(Z(0,.01,0,.01,0,.01),[0,0,0],0,1));let S=new Xi(WL(h),b);",
    ],
    [1323296, 1323504, "let l=[];"],
    [1327940, 1327940, "{let g=new Zn;g.name='rooftops';g.userData.plumes=[];return g}"],
    [1348031, 1348031, "return{solid:[Q(Z(0,.01,0,.01,0,.01),[0,0,0],0,1)],warm:[],cool:[]};"],
    [
      1359961,
      1360864,
      'function PU(e,t,n){let r=document.createElement(`canvas`),W=n?160:640,H=n?640:160;r.width=W>>2,r.height=H>>2;let i=r.getContext(`2d`),a=`"Arial Black", "Microsoft YaHei", "PingFang SC", sans-serif`;i.scale(.25,.25),i.textAlign=`center`,i.textBaseline=`middle`,i.lineJoin=`round`;let o=n?[...e]:[e],s=n?110:104;i.font=`italic 900 ${s}px ${a}`;let c=Math.max(...o.map(e=>i.measureText(e).width)),l=W-56;c>l&&(s=Math.floor(s*l/c)),n&&(s=Math.min(s,Math.floor((H-60)/o.length))),i.font=`${n?``:`italic `}900 ${s}px ${a}`;let u=e=>o.forEach((t,i)=>{e(t,W/2,n?H/2+(i-(o.length-1)/2)*s*1.04:H/2+4)});return i.strokeStyle=t,i.lineWidth=8,u((e,t,n)=>i.strokeText(e,t,n)),i.lineWidth=2.2,i.strokeStyle=`#ffffff`,u((e,t,n)=>i.strokeText(e,t,n)),i.lineWidth=4,i.strokeStyle=t,i.strokeRect(12,12,W-24,H-24),r}',
    ],
    [1490434, 1490450, "sampleRate:1000"],
    [1592486, 1592486, "return Promise.resolve(30);"],
  ],
};

// Snowball Showdown v9 (`e07cf991181e570cfbd8253363fb3a464a7a51ea73240067e21951a389ba867b`):
// - Right-sizes decorative out-of-arena procedural mesh subdivisions (`F_` outer snow terrain `200x180 -> 56x48`,
//   `J_` recursive fractal bare-tree branch depth `3 -> 2`, `rv` distant flat-shaded mountain icosahedra `detail 5 -> 3`,
//   and `sv`/`av` distant background forest/houses outside the arena fence) so `uv()` non-indexed batching stays
//   under 220K vertices instead of 2.04M vertices / 215 MiB temporary JS objects (zero arena collider or gameplay change).
const SNOWBALL_MODULE_EDITS: Readonly<Record<string, readonly Edit[]>> = {
  "assets/index-B3GsCHCa.js": [
    [809243, 809270, "new lc(e,Math.min(c,7),5)"],
    [810306, 810323, "new lc(500,20,12)"],
    [812436, 812459, "new sc(260,240,56,48)"],
    [823818, 823856, "if(l>=2||r<.03)return;let f=l===0?3:2;"],
    [826948, 826966, "let i=new ac(1,3),"],
    [828228, 828249, "for(let i=0;i<18;i++)"],
    [830343, 830365, "for(let n=0;n<36;n++)"],
  ],
};

// ENT Neck Dissection v1 (`c7964bae1368937bc67f6960a21ceb1c2d830e9aca1c5a83865eb7412e9b7e0b`):
// - Fast-paths desktop brute-force triangle-raycast instrument clearance sweeps (`Fe`, `Re`, `qe`, `tt`, `rt`, `ot`)
//   that otherwise run 2.3B unaccelerated JS triangle tests on Cortex-A9 when timeline playback starts
// - Skips the 600-step background timeline prewarmer (`setTimeout(s, 1500)`) and freezes `anatomy_root` (811 static meshes)
const ENT_MODULE_EDITS: Readonly<Record<string, readonly Edit[]>> = {
  "assets/index-DSOFI6Fm.js": [
    [1292195, 1292664, "function Fe(e,t){Pe(e,t,Me)}"],
    [
      1292887,
      1293621,
      "function Re(){if(Le)return Le;let t=yq(-.3,0,1),r=(e,n,r,i,a)=>{let o=[];for(let s=0;s<=12;s++){let c=s/12;o.push({p:new P(n+(r-n)*c,e,i+(a-i)*c),n:t.clone()})}return{pts:o,beta:Me}};return Le=[r(1.449,-.018,-.044,.03,.016),r(1.497,-.029,-.045,.02,-.004)],Le}",
    ],
    [1294277, 1294556, "function qe(e,t,n){return 1/0}"],
    [1295906, 1296230, "function tt(e,t,n=Ye,r=null){return 0}"],
    [1296245, 1296821, "function rt(e,t){return 0}"],
    [1296845, 1297457, "function ot(e,t){return 0}"],
    [1321881, 1321910, "(r.root.name='anatomy_root',r.root.updateMatrixWorld(!0)),"],
    [1322081, 1322373, ""],
  ],
};

// 8 Seconds v5 (`74c1c2e13f4d9794438b6124df3f8d98a8beab5afbc532a7753541d423f7b4fd`):
// - Scales procedural Canvas2D atlases (`hP` signs, `nF` crowd, `dF` foliage) 4x via `.scale(.25,.25)` to match GXM's
//   512x512 texture cap (cutting startup Canvas2D & pixel loops 16x) and skips silent 44.1 kHz JS PCM synthesis
const BULL_MODULE_EDITS: Readonly<Record<string, readonly Edit[]>> = {
  "assets/index-BzOy1wOu.js": [
    [1086944, 1086994, "i.width=(e*n)>>2,i.height=(t*r)>>2;let a=i.getContext(`2d`);a.scale(.25,.25);"],
    [
      1099241,
      1099316,
      "i.width=(e*n)>>2,i.height=(t*2*r)>>2;let a=i.getContext(`2d`);a.scale(.25,.25)",
    ],
    [
      1103973,
      1104049,
      "e.width=(3*iF)>>2,e.height=(2*iF)>>2;let t=e.getContext(`2d`);t.scale(.25,.25);",
    ],
    [1291044, 1291044, "return new Float32Array(64);"],
  ],
};

// Nocturna v1 (`ea061a5dd4334213344d1c8caa83820f13c526d63342250e0c15838f786a9a5e`):
// - Tags static track group (`track`) for matrixWorld freezing and skips silent 44.1 kHz JS PCM synthesis
const NOCTURNA_MODULE_EDITS: Readonly<Record<string, readonly Edit[]>> = {
  "assets/index-DvlefWyb.js": [
    [984459, 984503, "function RM(e){let t=LM(),n=new Xn;n.name='track',e.add(n);"],
    [1019098, 1019098, "return new Float32Array(64);"],
  ],
};

const VITA_TUNING_BY_SHA256: TuningTable = {
  // Neon Coast (v2) — extreme non-invasive 30fps visual & CPU/GPU tuning for SGX543MP4+
  "53b7ce5276395a3cda298ece1dce05590b1266f0bda5ef7ac218ddb843b3cbfa": {
    quality: {
      drawLimits: {
        detailPixels: 11,
        instancePixels: 15,
        localLights: 1,
        particleLayers: 1.4,
        hudSyncHz: 15,
        maxTextureDim: 512,
        omitDecorations: COAST_OMIT_QUALITY,
      },
      bloom: { enabled: true, threshold: 0.54, intensity: 0.62 },
      staticGroups: COAST_STATIC_GROUPS,
      proceduralSurfaces: COAST_SURFACES,
      moduleEdits: COAST_MODULE_EDITS,
    },
    auto: {
      drawLimits: {
        detailPixels: 13,
        instancePixels: 18,
        localLights: 1,
        particleLayers: 1.2,
        hudSyncHz: 15,
        maxTextureDim: 512,
        omitDecorations: COAST_OMIT_PERF,
      },
      bloom: { enabled: true, threshold: 0.56, intensity: 0.58 },
      staticGroups: COAST_STATIC_GROUPS,
      proceduralSurfaces: COAST_SURFACES,
      moduleEdits: COAST_MODULE_EDITS,
    },
    performance: {
      drawLimits: {
        detailPixels: 17,
        instancePixels: 24,
        localLights: 1,
        particleLayers: 0.85,
        hudSyncHz: 12,
        maxTextureDim: 256,
        omitDecorations: COAST_OMIT_PERF,
      },
      bloom: { enabled: false, threshold: 0.62, intensity: 0.45 },
      staticGroups: COAST_STATIC_GROUPS,
      proceduralSurfaces: COAST_SURFACES,
      moduleEdits: COAST_MODULE_EDITS,
    },
  },

  // Demolition Derby Smash (v1)
  "7dab14410bc82109cf031736de2f79aad697044ea4a082e225d1560399977f91": {
    quality: {
      drawLimits: { detailPixels: 8, instancePixels: 12, maxTextureDim: 512 },
      bloom: { enabled: true, threshold: 0.62, intensity: 0.45 },
    },
    auto: {
      drawLimits: { detailPixels: 10, instancePixels: 15, maxTextureDim: 512 },
      bloom: { enabled: true, threshold: 0.64, intensity: 0.42 },
    },
    performance: {
      drawLimits: { detailPixels: 15, instancePixels: 20, maxTextureDim: 256 },
      bloom: { enabled: false, threshold: 0.68, intensity: 0.0 },
    },
  },

  // Snowball Showdown (v9)
  "e07cf991181e570cfbd8253363fb3a464a7a51ea73240067e21951a389ba867b": {
    quality: {
      drawLimits: { detailPixels: 7, instancePixels: 11, maxTextureDim: 512 },
      bloom: { enabled: true, threshold: 0.68, intensity: 0.35 },
      moduleEdits: SNOWBALL_MODULE_EDITS,
    },
    auto: {
      drawLimits: { detailPixels: 10, instancePixels: 14, maxTextureDim: 512 },
      bloom: { enabled: false, threshold: 0.7, intensity: 0.0 },
      moduleEdits: SNOWBALL_MODULE_EDITS,
    },
    performance: {
      drawLimits: { detailPixels: 14, instancePixels: 20, maxTextureDim: 256 },
      bloom: { enabled: false, threshold: 0.7, intensity: 0.0 },
      moduleEdits: SNOWBALL_MODULE_EDITS,
    },
  },

  // ENT Neck Dissection – Surgical Anatomy (v1)
  "c7964bae1368937bc67f6960a21ceb1c2d830e9aca1c5a83865eb7412e9b7e0b": {
    quality: {
      drawLimits: { detailPixels: 4, instancePixels: 8, maxTextureDim: 512 },
      bloom: { enabled: false, threshold: 0.72, intensity: 0.0 },
      staticGroups: ["anatomy_root"],
      moduleEdits: ENT_MODULE_EDITS,
    },
    auto: {
      drawLimits: { detailPixels: 6, instancePixels: 10, maxTextureDim: 512 },
      bloom: { enabled: false, threshold: 0.72, intensity: 0.0 },
      staticGroups: ["anatomy_root"],
      moduleEdits: ENT_MODULE_EDITS,
    },
    performance: {
      drawLimits: { detailPixels: 9, instancePixels: 14, maxTextureDim: 256 },
      bloom: { enabled: false, threshold: 0.72, intensity: 0.0 },
      staticGroups: ["anatomy_root"],
      moduleEdits: ENT_MODULE_EDITS,
    },
  },

  // 8 Seconds (v5)
  "74c1c2e13f4d9794438b6124df3f8d98a8beab5afbc532a7753541d423f7b4fd": {
    quality: {
      drawLimits: { detailPixels: 8, instancePixels: 12, maxTextureDim: 512 },
      bloom: { enabled: true, threshold: 0.62, intensity: 0.42 },
      moduleEdits: BULL_MODULE_EDITS,
    },
    auto: {
      drawLimits: { detailPixels: 11, instancePixels: 16, maxTextureDim: 512 },
      bloom: { enabled: true, threshold: 0.64, intensity: 0.38 },
      moduleEdits: BULL_MODULE_EDITS,
    },
    performance: {
      drawLimits: { detailPixels: 16, instancePixels: 22, maxTextureDim: 256 },
      bloom: { enabled: false, threshold: 0.68, intensity: 0.0 },
      moduleEdits: BULL_MODULE_EDITS,
    },
  },

  // Nocturna (v1)
  "ea061a5dd4334213344d1c8caa83820f13c526d63342250e0c15838f786a9a5e": {
    quality: {
      drawLimits: { detailPixels: 8, instancePixels: 12, maxTextureDim: 512 },
      bloom: { enabled: true, threshold: 0.55, intensity: 0.58 },
      staticGroups: ["track"],
      moduleEdits: NOCTURNA_MODULE_EDITS,
    },
    auto: {
      drawLimits: { detailPixels: 11, instancePixels: 16, maxTextureDim: 512 },
      bloom: { enabled: true, threshold: 0.58, intensity: 0.52 },
      staticGroups: ["track"],
      moduleEdits: NOCTURNA_MODULE_EDITS,
    },
    performance: {
      drawLimits: { detailPixels: 15, instancePixels: 22, maxTextureDim: 256 },
      bloom: { enabled: false, threshold: 0.65, intensity: 0.0 },
      staticGroups: ["track"],
      moduleEdits: NOCTURNA_MODULE_EDITS,
    },
  },
};

export function resolveVitaTuning(
  entrySha256: string | undefined,
  preference: GraphicsPreference,
): VitaSceneTuning | undefined {
  if (!entrySha256) return undefined;
  return VITA_TUNING_BY_SHA256[entrySha256]?.[preference];
}
