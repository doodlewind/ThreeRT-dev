# WebGPURenderer 游戏的材质与特效兼容性

主相机沿用 Three.js r187 的 WebGPU 绘制。阴影、环境遮蔽、间接光和反射会从其他位置发出射线。决定兼容性的关键是，光线在别处命中表面时，能否获得这次着色需要的输入。

[夜航 04 与 r187 API 对齐实测](HYBRID-API.zh-CN.md) 介绍主视图识别、多目标输出、阴影节点、局部灯光和 `compileAsync` 的覆盖范围。

新加入的材质、动态几何和光线预算详见[星潮鲸与 r187 回归记录](HYBRID-PATHS.zh-CN.md)。

## 用材质展厅检查屏幕外反射

[材质展厅](../webgpu/sample/material-studio.ts) 全部使用 Three.js 和官方扩展，自行生成几何和贴图。打开后从左到右是 Phong 金属光泽、Toon 折扇、MatCap 绳结和 SSS 花瓣。

```powershell
node cli/threert.ts build webgpu/sample/material-studio.ts --renderer hybrid --out out/material-studio --quality balanced --reflection-samples 4 --ray-sampling sobol --reflection-mode hardware --render-scale 1 --analyze
out/material-studio/threert-hybrid.exe --window --mode hybrid
```

- 按 `1` 到 `4` 拉近镜头，按 `R` 转向地面，此时展品本体在画面外。按 `L` 切换材质，观察倒影中的高光、色阶、贴图和背光。
- `0` 回到全景，`5` 自动巡览。`R` 独立切换地面视角，空格暂停。只核对反射可用 `--mode reflection`，用 `--mode raster` 看原画面。
- 查看 `compatibility.json` 中每个实际命中组的 `hitModel`、`compiled` 和 `issues`。仅处理可见性、独立合成和纯光栅组没有二次着色模型。`full` 表示当前采样状态没有已知缺项，不能保证任意视角逐像素相同。

| 模型 | 倒影如何着色 | 仍有限制的部分 |
| --- | --- | --- |
| Phong、Lambert | 漫反射，Phong 另算带菲涅耳的 Blinn–Phong 高光。`specularMap` 取红通道，读取相应 UV 通道和纹理变换 | 传统材质的环境贴图混合、任意自定义光照程序 |
| Toon | 由法线与光线的有符号点积索引 `gradientMap`，支持最近邻色阶 | 无渐变贴图时默认分界依赖屏幕导数，报告标记 `toon-step` |
| MatCap | 视线来自二次射线，使用相机上方向保留滚转。无 `matcap` 时使用默认灰度渐变 | 主相机与镜中的观察方向不同，采样到的颜色也会不同 |
| SSS | 沿用物理表面，并计算 `thicknessColorNode`、`thicknessDistortionNode`、`thicknessAmbientNode`、`thicknessAttenuationNode`、`thicknessPowerNode`、`thicknessScaleNode` 的逐灯散射项 | 该项模拟薄层背光，不求解物体内部多次体散射。关闭颜色节点时其余 5 个默认输入休眠 |

二次光照可使用场景中的方向光、点光、聚光灯、环境光和多盏半球光，含不投影的光。主视图的直接光追阴影仍限 3 盏。材质的 `lightsNode` 可切换为独立列表。`scene-light` 表示有光源、投影纹理或自定义阴影节点未完整参与。未知着色模型或覆盖内置光照方法的节点材质会标记 `material-model` 风险。仅依赖主屏幕坐标的输入需要能在命中点求值的分支，例如用 `rayTraced` 指定物体 UV。

| 更新前的二次着色 | 当前二次着色 |
| --- | --- |
| [![原有金球高光消失，绳结变白，花瓣发暗](images/hybrid-material-studio-before.webp)](images/hybrid-material-studio-before.webp) | [![金球高光、折扇色阶、绳结贴图和花瓣背光进入倒影](images/hybrid-material-studio.webp)](images/hybrid-material-studio.webp) |

两张图的相机、材质参数和三盏直射灯相同。为隔离反射效果，使用 `--mode reflection --size 1920x1080 --quality ultra --reflection-samples 8 --frames 8`。在这台机器上，禁用硬件查询的混合输出与同帧纯光栅 PNG 逐像素相同。

### 二次着色开销

同一台 RTX 5070 Laptop，Windows x64、Vulkan、1280 × 720。每组独立取硬件时间戳、无埋点的离屏整帧耗时和 JS 埋点，表中为中位数。以开工前的适配层为对照。原生宿主、运行时、Three.js 与各自的场景输入保持一致。

| 场景与版本 | 离屏整帧 | GPU | JS 场景准备 | JS 批量传输 | 传输占埋点帧 |
| --- | ---: | ---: | ---: | ---: | ---: |
| 展厅 · 更新前 | 3.480 ms | 1.833 ms | 0.217 ms | 0.066 ms | 1.81% |
| 展厅 · 当前 | 3.779 ms | 1.946 ms | 0.258 ms | 0.068 ms | 1.78% |
| 雨街 · 更新前 | 36.111 ms | 7.148 ms | 4.165 ms | 0.746 ms | 2.02% |
| 雨街 · 当前 | 35.905 ms | 7.135 ms | 4.289 ms | 0.759 ms | 2.00% |

- 展厅用平衡档，每像素 4 个反射样本。雨街用性能档，每像素 1 个反射样本并开启预热。两者都使用 Sobol 采样。各去掉 60 帧预热，展厅取 180 帧，雨街取 120 帧，交换光栅与混合顺序各测两轮。开销随光源、几何和材质组合变化，两组场景不可直接比较。
- 批量传输计时扣除了原生构建和提交工作，不含独立的纹理上传。原生读取缓冲的时间已包含在内。表中比例先逐帧计算，再取中位数。列与列之间可能包含或重叠，不能相加。首帧资源加载、编译和窗口呈现不计入这组稳态结果。
- 雨街每轮有 7 帧达到单帧 40 项分阶段时间戳上限。独立的 GPU 整帧计时包括全部 240 帧。两版均在其余 226 帧中统计可见性与着色的时间，分别为 2.931 ms、2.926 ms。
- 雨街有 86 / 240 个埋点帧另有纹理调用。仅光追实例传输的中位耗时为 0.0064 ms，典型实例参数量为每帧 14,028 字节。两轮未埋点首个渲染帧分别为 4.06 和 3.91 秒，不能据此推算整个应用启动时间。
- 每个材质记录新增一个四分量向量，实例记录大小不变。雨街第 264 帧有 1,240 个实例，材质上传从 136,096 变为 139,792 字节。单帧上传量不能代替整个场景的时间测量。

```powershell
node tools/profile-hybrid-cpu.ts --app out/material-studio --size 1280x720 --warmup 60 --frames 180 --require-rt
node tools/profile-hybrid.ts --app out/material-studio --size 1280x720 --warmup 60 --frames 180 --require-rt
```

## 用光谱花冠检查材质

[光谱花冠 · Spectral Bloom](../webgpu/sample/spectral-bloom.ts) 是独立的 Three.js 场景。代码只导入 `three/webgpu`、`three/tsl` 和官方 Bloom 模块，几何和环境贴图在本地生成。主画面使用 HDR 纹理，加上已有的主视图标记。底层替换发生在应用打包时，无需修改 Three.js 源码。

```powershell
node cli/threert.ts build webgpu/sample/spectral-bloom.ts --renderer hybrid --out out/bloom --quality balanced --reflection-samples 4 --ray-sampling sobol --render-scale 1 --analyze-frames 120
.\out\bloom\threert-hybrid.exe --window --mode hybrid --size 1280x720
```

数字键 1、2、3 依次看全景、近景和地面，4 自动巡览。空格暂停，左右方向键转动，M 开关花瓣薄膜与各向异性、帷幕织物光泽、金属拉丝和晶体色散，V 开关局部雾，F6 切换光栅与混合渲染。动画每帧前进 1/60 秒，便于按帧比对。

建议先按 3。这个角度下花瓣本身基本都在屏幕外。地面的倒影能同时检查花瓣的局部形变、分层颜色、遮罩、金属高光和粒子的实例色。一次旧版与新版使用相同入口、相机、帧号和采样数的对照中，旧版跳过 32 个网格，包含 31 片花瓣与一面镂空屏。新版 582 个实例共 201,596 个三角形，5 份节点材质数据使用 3 个着色函数，四个局部雾体生效。三组花瓣共用一个表面程序，各自保留变形和材质参数。

## 材质系统负责的三件事

1. **让光线看见正确的表面。** 相机仍由 Three.js 着色。一次屏幕外的反射命中，需要独立找到三角形、实例与材质组，插值自定义属性，求颜色、法线、透明度和光学参数。阴影射线也要先判断这个位置是否是孔洞。
2. **把程序和数据分开。** [程序表](../packages/three/src/hybrid-programs.ts) 只持有生成的 WGSL 和编号，纹理、对象、更新回调与数值留在各自记录。节点图结构相同且生成代码一致的材质共享函数。用 `uniform` 改颜色、粗糙度等参数，替换节点图时设置 `material.needsUpdate = true`。改一个浮点参数最少只写 4 字节。更换绑定布局、增加新程序或新灯光组合仍可能创建管线。
3. **控制首次构建出现在哪一帧。** 可选的 [预热](../packages/three/src/hybrid-warmup.ts) 在真实视图的首次绘制中提交零顶点的候选材质，覆盖隐藏和视锥外的普通节点网格。它会增加首次工作量。稳定帧中的场景遍历、绘制、GPU 光追和 BLAS 更新仍照常发生。

`materialPrograms` 是本次使用的二次命中函数数，`programmedMaterials` 是使用这些函数的参数记录数。两项都不包含 Three.js 自己的光栅管线总数。`prewarmedDraws` 只统计混合主视图当帧提交的预热绘制。诊断开销和 GPU 时间要分开测。

构建加 `--prewarm`，或程序里用 `enableHybridRayTracing(renderer, { prewarm: true })`。每个场景和相机第一次实际绘制时准备，后来新打开的相机图层也可触发准备。自动入口与安装接口还会单独处理辅助相机。原应用的渲染钩子仍接收实际绘制。预热跳过间接绘制、实例、批处理、蒙皮、顶点变形、透射、剪裁子树和带自定义绘制回调的对象。节点更新、图片上传和着色器创建仍可执行，有副作用的对象、父级或材质可设 `userData.threeRTPrewarm = false`。晚加载的资源仍会按需编译。

## 物理通道和光线输入

| 类别 | 支持的表达 | 注意事项 |
| --- | --- | --- |
| 基础和细节 | 颜色、自发光、金属度、粗糙度、切线或对象空间法线、凹凸、AO、光照贴图 | 凹凸以纹素差估算斜率，无法恢复屏幕导数 |
| 物理高光 | 高光强度和颜色、独立清漆法线、织物光泽、各向异性、薄膜干涉、粗糙漫反射、逆反射 | 使用二次命中的解析近似，层间共享切线基。多组法线使用不同切线时存在偏差 |
| 玻璃 | IOR、透射、厚度、吸收颜色与距离、色散、透明覆盖率 | 仅镜面路径遇到色散玻璃才追加红、蓝两条路径。三个色带无法还原连续光谱，未计算焦散 |
| TSL | 多通道共用节点、`attribute`、`bufferAttribute`、`instanceIndex`、`frontFacing`、`userData`、对象参数、`textureLoad` 和 `textureSize` | 每个命中函数 32 个参数浮点数、8 张图。复杂度还受宿主设备的存储与绑定上限约束 |
| 坐标 | 贴图通道 0 至 3、显式 UV、顶点及实例的 1 至 4 分量数据、交错和归一化输入 | 需要 CPU 可读取的数据。按 Three.js 约定更新 `needsUpdate` 或使用动态用法。主视图实例输入按每个实例一条数据准备 |

[扩展属性表](../packages/three/src/hybrid-attributes.ts) 按几何和实际声明布局复用。每个额外属性每源顶点或每源实例占 16 字节，另有布局头和索引。三角形命中按重心插值，实例属性按源实例号读取。缺失或过短的输入会使依赖该输入的节点退出编译。屏幕 UV、帧缓冲、导数、GPU 独占存储与完整自定义光照仍需单独表达。把能在世界空间计算的部分放进材质，并在主视图中保留屏幕特效。已经能取到的输入和编译成功的通道继续使用。

## 局部雾和透明体

Three.js 的 `Fog` 和 `FogExp2` 仍负责主画面雾。反射、透射按光路累计距离，连续透明边界之间使用两端透过率之比，避免每遇到一层玻璃就从零开始计算雾。开启反射或间接光后还可声明局部体积。

```ts
const mist = new THREE.Object3D();
mist.position.set(0, 1.2, -2);
mist.scale.set(2, 0.8, 1);
mist.userData.threeRTVolume = {
  shape: "sphere", density: 0.12, color: 0x80caff, intensity: 0.45,
};
scene.add(mist);
```

球体局部半径和盒体半边长均为 1。变换支持旋转、移动、父级和非均匀缩放。密度按世界单位的光程计算。每个视图最多 8 个有效体积，超限和不可逆变换记入 `skippedVolumes`，`volumes` 是实际数量。相机在参与的表面片元上积分到命中点。未命中天空、独立合成和加法发光不统一叠加这层雾。光线按入射和出射距离切分，均匀介质分段积分，重叠区同时累加消光与源项。可编译的 `VolumeNodeMaterial` 可用位置控制非均匀散射和自发光，相机仍由 Three 计算它的原始体积。多次散射、任意形状的体积边界和屏幕深度依赖仍有限制。

上帧相机颜色已经带有相机到物体的雾，不能直接给一条不同光程的反射用。因此启用场景雾或局部介质时，`screen-first` 与 `hit-reuse` 回到硬件命中着色，雾刚消失的第一帧也会拒绝旧色。节点和物理材质的视角相关高光同样重新着色。时域降噪仍可独立工作。

## 先跑可交互示例

[潮汐庭院](../webgpu/sample/tide-garden.ts) 使用 Three.js 的 WebGPU、TSL 和官方附加模块。可以在同一镜头里查看起伏水面、风吹草叶、飘带、透明玻璃、光点、烟雾和角色的倒影。主视图由 Three.js 绘制，在原生宿主上用 F6 切换光栅和混合模式。A、D 移动，空格跳跃，方向键旋转，P 暂停，W 切换风与水纹，G 切换玻璃，F 切换粒子是否参与二次光线。演示用固定步长方便同帧比较。

```sh
node cli/threert.ts build webgpu/sample/tide-garden.ts --renderer hybrid --out out/garden --quality balanced --ray-sampling sobol --reflection-samples 4 --analyze-frames 180
out/garden/threert-hybrid.exe --window --mode hybrid --size 1280x720
```

## 先检查一个真实镜头

在有原生构建依赖的仓库根目录运行下列命令。`--analyze` 会启动游戏并检查第 1 帧。`--analyze-frame N` 会在前 N−1 帧照常运行，在第 N 帧打开诊断。适合资源异步加载或需要走到特定位置的项目。

```sh
node cli/threert.ts build webgpu/sample/material-lab.ts --renderer hybrid --out out/orbit --quality balanced --ray-sampling sobol --reflection-samples 4 --analyze-frame 24
```

[Orbit 07](../webgpu/sample/material-lab.ts) 只依赖 Three.js。用空格暂停，左右方向键绕行，C 切换探针灯光。观察地板中的两块镂空灯板、底座上的字样、分段光环与旋转漆面。Windows 可在输出目录运行 `threert-hybrid.exe --window --mode hybrid --size 1280x720`。第一次升级宿主时完整构建，之后脚本变更可用 `--js-only`。

在自己的项目中传入 `--project ../my-game --entry src/main.ts --assets assets`。使用 `RenderPipeline` 时，可以从唯一的当前帧彩色 `PassNode` 自动识别主视图。手动画入全尺寸 HDR 纹理后再送到屏幕，首次成功展示后才能识别下一次相同绘制。需要首帧生效或有多个候选时，可用 `target.texture.userData.threeRTMainView = true` 指定。设为 `false` 可让辅助绘制始终使用光栅。

`--analyze-frames N` 按主视图采集第 1 至 N 帧，末帧显示标色图。`timeline.frames` 逐帧汇总绘制和回退视图，`timeline.findings` 按场景、相机、对象、组、材质和兼容性状态去重，保留首次、末次和实际出现帧数。缩小纹理与独立合成也会记录。出现帧数允许间断，绘制范围和实例数取首次值。没有主视图的帧不参与统计。可切换到“末帧已消失”找短暂出现的烟花、临时材质和过场特效。单帧与多帧参数互斥，旧宿主需要完整重建。诊断会增加 CPU 时间与内存，测性能时请关掉。

输出目录中的 `compatibility.html` 可离线按对象名、材质、节点和原因搜索。`compatibility.json` 是结构化结果，`coverage.png` 是标色预览。每一行代表一个视图内的一段绘制，包含对象路径、材质 ID、组号、绘制区间、实例数、实际编译的通道和处理建议。分组从 0 开始，区间左闭右开。一个实例网格可以同时对应多行。

| 颜色 | 含义 | 优先看哪里 |
| --- | --- | --- |
| 红 | 需检查 | 整个视图回退、不可用的几何或整套节点失败 |
| 黄 | 部分近似 | 展开 `issues` 查看具体通道和缺失的输入 |
| 橙 | 仅光栅 | 判断透明物是否需要投影或出现在镜中 |
| 蓝 | 独立合成 | 核对粒子、雨丝、UI 等是否应该保持独立 |
| 绿 | 已覆盖 | 当前检查没有发现已知缺失，仍需看真实倒影和运动 |

计数包含可能投影或出现在反射里的屏幕外表面。色调映射、后处理和其他合成层可能改变预览颜色。每份结果只代表采样帧与实际设备。贴图被缩小会在 `packedTextures` 中单列。应同时检查 `active`、`rasterReason`、`partialMaterials`、`fallbackMaterials`、`skippedMeshes`。组数、唯一材质数、实例数和像素数分别计量。

在使用显式 [混合渲染接口](../packages/three/src/hybrid.ts) 的游戏内，可以临时检查一帧。自动打包的游戏直接使用命令行诊断即可，无需再次安装渲染接口。

```ts
import { enableHybridRayTracing } from "@threert/three/hybrid";

await renderer.init();
const lighting = enableHybridRayTracing(renderer, { quality: "balanced" });
lighting.setDiagnostics("report");
renderer.render(scene, camera);
console.table(lighting.diagnostics?.draws.filter(d => d.coverage !== "full"));
lighting.setDiagnostics("coverage");
renderer.render(scene, camera);
lighting.setDiagnostics("off");
```

默认不收集报告。还可在创建时传 `diagnostics: true` 或 `debugView: "coverage"`。后者会替换可见表面颜色。诊断渲染不用于测帧率。

## 能自动处理的部分

- [绘制范围](../packages/three/src/hybrid-sections.ts) 跟随 Three.js。单材质使用 `drawRange`，材质数组逐组取交集。支持索引和非索引三角形。一个实例保留一个顶层加速结构槽位，按硬件命中组查材质。变更起止范围或遮罩类型可能需要重建底层加速结构。
- [镂空测试](../packages/three/src/hybrid-alpha.ts) 使用常规 `alphaTest`、`opacity`、颜色贴图的 Alpha、r187 WebGPURenderer 所用的 `alphaMap` 红通道以及顶点 Alpha。可编译的 `maskNode`、`alphaTestNode`、`opacityNode` 和 `colorNode` 也可控制覆盖率。在被裁掉的区域继续寻找下一个表面。法线与深度预绘制保留相同裁剪。纯不透明场景保留快速查询。
- `alphaHash` 估算物体空间下的像素范围，`wireframe` 在三角形命中处估算边距，`alphaToCoverage` 使用光线覆盖近似。光栅线段的开口边界和逐样本覆盖可能有偏差。可编译的 `Discard` 拒绝该候选，继续追踪其后的三角形。
- [TSL 编译](../packages/three/src/tsl.ts) 支持基础色、粗糙度、金属度、自发光、法线、清漆权重与粗糙度、可在命中点求值的环境光等。常用的受光通道共享一次节点构建。遇到屏幕依赖等限制时改为逐通道检查，保留通过的部分。将只随材质改变的常量设为 `uniform` 可让多种配色共用程序。
- [立方体探针](../packages/three/src/hybrid-surface.ts) 可直接使用可过滤的 `CubeTexture` 和 `CubeCamera` 更新的立方体目标，支持显式 mip 层级。探针更新在 GPU 上完成。每个 TSL 命中程序最多读取 8 张纹理，每视图最多 8 个立方体绑定，二维纹理直接绑定最多 12 个，两者共享设备预算。溢出的合格二维图进入 256 × 256 数组，最多 256 层，细字和法线可能损失细节。
- [清漆](../gpu/shaders/brdf.wgsl) 与路径追踪共用 GGX 计算。混合渲染在有限的反射段数下近似多层能量。[次级命中](../packages/three/src/hybrid-physical.ts) 可用独立的清漆法线贴图或 `clearcoatNormalNode`，与底层共享切线基。

## 动态几何与透明度

[顶点计算](../packages/three/src/hybrid-deform.ts) 会把标准 `displacementMap` 与局部 `positionNode` 按顺序算到紧密排列的 GPU 位置缓冲。主画面、法线深度预绘制和底层加速结构（BLAS）共用结果。原始 `positionGeometry` 仍可供其他材质节点使用。支持位置、法线、UV、可读的自定义顶点属性、顶点编号、时间、材质与对象参数，单个顶点程序最多使用 32 个参数浮点数和 8 张可过滤二维图。贴图遵守 UV 变换、寻址与过滤，变更图像后需按 Three.js 约定更新版本。纯材质参数相同的几何可以复用计算。对象参数不同则单独计算。

- 首次使用或基础属性被标脏时需要上传源数据。参数变化时只上传参数块，重算顶点和三角形几何法线、切线，复用缓冲和 BLAS 分配。变形后仍需执行 BLAS 构建与顶层结构更新。稳定帧会跳过无变化的计算。`deformedVertices` 和 `deformationUploadBytes` 单独统计，不含原有 Three.js 上传、光追材质表和加速结构内部工作量。
- `positionNode` 单独改变位置。平滑法线仍按原材质提供的顶点法线计算，需要面法线的水面可用 `flatShading`。对能保留前一姿态的网格，[时域滤波](HYBRID-MOTION.zh-CN.md)会按顶点位移和实例变换共同重投影。替换源数据或缺少可用位移时保守拒绝旧历史。幅度很大时请提供正确的包围体，避免被原始视锥裁剪。共面自交不保证命中同一三角形。
- 标准四权重蒙皮和 morph 由 GPU 计算形状，可继续叠加位移和 `positionNode`。`positionGeometry` 保留原始位置。`positionLocal` 读取当前形状和实例变换。`InstancedMesh` 支持 `instanceIndex`、逐实例属性和符合条件的 `setMorphAt` 绝对或相对位置、法线与 RGB/RGBA 颜色。不同顶点程序会拆开材质组，变形的实例按副本展开，显存和构建成本随顶点数增加。
- 屏幕输入、任意 GPU 间接绘制、缺少可读源数据的属性、完整裁剪空间 `vertexNode` 和部分实例 morph 仍不能通用转换。兼容性报告会指出相应绘制。

普通深度测试、普通 Alpha 混合的世界空间网格会自动进入反射和间接光。原相机保留 Three.js 透明排序。二次光线按距离从近到远合成，低层默认 4 层，`maxTransparentLayers` 可设 1 到 16 层，随后继续查找不透明背景。`--effects world` 还接收一部分可按这个顺序求值的 `CustomBlending`。支持贴图、顶点 Alpha、可编译的 `opacityNode` 和 `colorNode`。玻璃折射与贴花有独立预算。`transparentGroups` 按绘制分组计数。

直接阴影只对 `castShadow` 的普通透明薄面计算彩色透光。每层以 `(1−α) × mix(白色, 表面色, α)` 近似透光率，逐灯相乘。硬遮挡仍会截断光线。阴影能量参与现有时域滤波，色彩按空间滤波处理。可在光线命中点求值的遮罩和透明度节点可投这种阴影。加法发光体不参与。它无法重现体积散射、焦散和任意混合方程。透明层也不按实心几何计算 AO。`coloredShadows` 表示主视图启用了分灯彩色阴影。

## 需要游戏表达意图的部分

镂空树叶适合用普通不透明材质加 `alphaTest`。湿地标线、墙面喷绘和标牌属于贴在接收面上的图案，可以在对象或材质的 `userData` 上标记。透明烟雾、雨幕和 HUD 则通常保留原有的渲染层。

```ts
marking.material.userData.threeRTDecal = {
  depth: 0.02,
  minNormalDot: 0.5,
  order: 2,
};
rainMesh.userData.threeRTComposite = true;
```

`threeRTDecal = true` 使用默认深度 0.02、最小法线夹角余弦 0.5 和对象的 `renderOrder`。沿接收面法线向两侧各查找一段世界空间距离，最多按顺序混合 4 层，使用常规 Alpha 混合。贴花本身不产生独立遮挡。含贴花的视图会多做短程相交查询。`threeRTComposite` 表明该对象应留在游戏自己的光栅或合成路径，不会自动生成离屏粒子或替游戏设置相机层。

[精灵和点云](../packages/three/src/hybrid-effects.ts) 默认由原相机绘制。`--effects marked` 让显式标记的特效参与二次命中，`--effects world` 自动纳入支持的场景特效，包括加法混合的发光网格。对象配置优先于材质，`threeRTComposite` 始终优先。详见[冰火交锋、GPU 粒子与体积](HYBRID-VFX.zh-CN.md)。

```ts
smoke.userData.threeRTEffect = true;
sparks.material.userData.threeRTEffect = { diameter: 0.025 };
hud.userData.threeRTComposite = true;
```

`Sprite` 跟随中心、旋转、缩放和尺寸衰减。`Points` 支持索引、`drawRange` 和 RGB / RGBA 顶点色，默认按主视图的一个物理像素换算世界直径，`diameter` 可指定更大的光线代理。代理不会投射实心阴影。`effectInstances` 统计实际纳入光追的粒子和线段数量。[粒子批次](../packages/three/src/hybrid-particles.ts) 直接读同一设备上的浮点 GPU 属性，一个发射器在顶层加速结构中占一个实例。`particleBatches`、`computedParticles` 和 `particleUploadBytes` 分别记录批数、本帧重新计算的数量和粒子准备时的上传字节。已有的经典点云可用 `{ batch: true }` 启用批处理。任意跨粒子访问、无法重算的屏幕输入与依赖另一观察点的着色仍需要游戏提供可求值的替代逻辑。

如果湿地反射依赖 `screenUV` 和相机渲染目标，屏幕外无法恢复原始像素。可以为二次命中显式指定另一种可求值的输入。主画面的屏幕反射仍可保留。

```js
import { Fn, cubeTexture, reflectVector } from "three/tsl";

const forView = Fn(([camera, ray], builder) =>
  builder.isRayTraced === true ? ray : camera);
const local = cubeTexture(probe.texture, reflectVector).level(1.5).rgb;
material.envNode = forView(screenReflection, local);
```

[`rayTraced(raster, traced)`](../packages/three/src/nodes.ts) 也提供此选择。请在游戏中明确更新探针。屏幕空间导数、遮挡顺序、多层半透明和后处理历史不存在唯一的离屏答案。任意投影空间 `vertexNode` 仍需要等价的世界几何。依赖目标 Alpha 的混合、精确 MSAA 覆盖、`BatchedMesh`、缺少对应位置目标的颜色 morph 和不可读的实例权重仍有约束。诊断会列出可检测的缺失，不能证明与主画面逐像素等价。

## 预热成本实测

2026 年 12 月 16 日，Windows、RTX 5070 Laptop GPU、Vulkan。雨街的同一份固定路线入口，1280 × 720 离屏渲染，光线网格 640 × 360，性能档、单反射样本、Sobol 和时域滤波。只改变构建时的 `--prewarm` 标记。先开、关，再关、开。每个进程组内又按正序和反序各跑一次正常版和插桩版。每种配置在四轮中各取第 41 至 264 帧，共 896 帧。正常版计算帧时，插桩版定位开销。

| 指标 | 默认关闭 | 开启预热 |
| --- | ---: | ---: |
| 首个渲染帧中位数 | 3.27 s | 3.85 s |
| 帧时 P50 | 34.39 ms | 35.63 ms |
| 帧时 P95 | 60.06 ms | 44.69 ms |
| 帧时 P99 | 79.88 ms | 52.79 ms |
| 超过 50 ms 的帧 | 69 / 896 | 16 / 896 |
| 首帧同步节点构建 | 209 | 324 |
| 此后每 224 个测量帧同步节点构建 | 77 | 2 |
| 每轮测量段的同步构建合计均值 | 300.45 ms | 7.46 ms |
| JS 批量传输 P50 | 0.733 ms | 0.728 ms |
| 其中原生读取 P50 | 0.347 ms | 0.342 ms |
| 批量传输占帧时中位数 | 2.07% | 2.02% |

P95 降低约 25.6%，超过 50 ms 的帧减少 53 个。中位帧时略有上升。首帧多构建了 115 次，测量路段少构建 75 次。部分预备的对象可能根本不会进入镜头。第 130 帧的车身在镜像视图和主视图原本分别发生 6 次与 2 次同步构建，预热后均为 0。仍然会遇到第 151 帧的实例化水滴和第 200 帧的蒙皮对象。第 132 帧两组 720p 输出 RGB 逐像素一致。

首次开启的正常轮次耗时 9.25 秒，已计入首帧样本。为区分管线缓存与预热开销，另作两轮独立对照。每个条件用一个新的 `THREERT_PIPELINE_CACHE` 目录，随后用同一目录重新运行。空目录下首次渲染均值 9.12 s → 9.52 s，复用缓存后 3.28 s → 4.01 s。未清空系统或驱动缓存。首个渲染帧不计此前的进程启动和文件加载。

`tools/profile-hybrid-cpu.ts` 在每个 `run` 记录 `firstUs`、插桩首帧的 `firstBuilds`、测量帧序列和节点阶段。批量传输估算包含 JS 与宿主的命令、缓冲和场景数组调用，扣除原生加速结构和提交工作。读取耗时包含在内，纹理、场景收集和 GPU 执行单列。第 41 至 264 帧内，开启预热的场景收集 P50 约 4.16 ms。

```powershell
node cli/threert.ts build --renderer hybrid --project ../my-game --entry src/main.ts --quality performance --reflection-samples 1 --ray-sampling sobol --out out/cold
node cli/threert.ts build --renderer hybrid --project ../my-game --entry src/main.ts --quality performance --reflection-samples 1 --ray-sampling sobol --out out/warm --prewarm
node tools/profile-hybrid-cpu.ts --app out/cold --size 1280x720 --warmup 40 --frames 224 --require-rt
node tools/profile-hybrid-cpu.ts --app out/warm --size 1280x720 --warmup 40 --frames 224 --require-rt
```

独立 GPU 时间戳测试在同一台机器上测得，雨街光栅与混合的 GPU P50 分别为 2.20 和 7.14 ms。光谱花冠在平衡档、4 个反射样本、1280 × 720 下分别为 0.59 和 7.35 ms。花冠的可见性与二次光照计算约 5.09 ms，加速结构构建约 0.53 ms，顶点变形和几何面更新各约 0.014 ms。各阶段中位数不能直接相加。隐藏窗口的交换链获取偶有约半秒等待，光栅模式也出现过，不能把 GPU 时间换算成玩家实际帧率。

对光谱花冠的混合模式另做窗口测试，依次运行 FIFO、Immediate、Mailbox，再按相反顺序各运行一次。每轮预跑 40 帧后统计 360 帧。在 2,160 帧里有 28 帧获取交换链图像超过 100 ms，最长 489.97 ms。三种模式都有出现，尚未在可见交互窗口确认。这个等待位于应用渲染回调之前，单独计时。

## 上一阶段三个镜头的实测

在 Windows x64、NVIDIA GeForce RTX 5070 Laptop GPU、Vulkan 硬件光线查询下测试。Three.js r187 保持原样。下表单位为毫秒。离屏整帧取未插桩的对照运行，逐帧等待队列完成。GPU 时间戳、带计时的 CPU 样本和隐藏窗口各自单独运行，耗时不可相加。光栅列也使用原生宿主。视频是离线逐帧录制，播放速率与实时运行速度无直接关系。

| 场景 | 光栅整帧 P50 | 混合整帧 P50 / P95 | 混合 GPU P50 / P95 | 读取 JS 参数 P50 | 逐帧读取占比 P50 |
| --- | ---: | ---: | ---: | ---: | ---: |
| 雨街 · 投递 | 19.33 | 33.30 / 59.65 | 6.99 / 10.73 | 0.355 | 1.03% |
| 潮汐庭院 | 2.35 | 10.49 / 14.97 | 4.58 / 4.61 | 0.099 | 0.90% |
| Orbit 07 | 1.89 | 7.42 / 9.15 | 3.76 / 4.08 | 0.052 | 0.68% |

分辨率均为 1280 × 720，光线网格 640 × 360，Sobol 采样、时域滤波。雨街使用性能档、每像素一个反射样本，预热 40 帧后测量 208 帧。庭院和 Orbit 07 使用均衡档、4 个反射样本，预热 24 帧后测量 96 帧。每种状态各两轮，次序互换，汇总两轮有效样本。庭院与 Orbit 07 的演示影片使用更高的分辨率和采样数。固定镜头每帧按固定步长演进。实时输入、驱动和窗口状态都可能改变结果。

### 雨街的开销

- 混合路径批量参数中位 518.7 KiB，其中光追更新 13.0 KiB。原生读取光追更新仅 0.0035 毫秒。读取整帧命令、缓冲写入、提交编号和光追记录共 0.355 毫秒。把 JS 计时、调用和分派开销也算进来，并扣掉下游命令回放和加速结构处理，批量调用中位为 0.750 毫秒，占比中位 2.19%。这两个口径互相重叠，均不包括图片传输和 GPU 内部拷贝。纯光栅的原生读取中位也有 0.298 毫秒。
- 在开启计时的样本中，辅助相机与探针的 JS 平均 8.37 毫秒，主视图与后处理 4.70 毫秒，收集光追场景 3.40 毫秒，预绘制和其他混合处理 3.02 毫秒，其他回调 1.01 毫秒。原生 WebGPU 调用 6.63 毫秒，帧尾处理 0.66 毫秒，主动等待 GPU 空闲 8.66 毫秒。各项按独占用时统计，均值合计约 36.46 毫秒，含测量开销。辅助视图还包括游戏自有的离屏绘制。
- 只看辅助相机提交绘制的 JS 时间，中位 4.59 毫秒，P95 为 17.36 毫秒。原生命令提交与回放中位 4.87 毫秒，已包含在上面的原生调用里。先检查辅助相机绘制范围与刷新频率、动态对象切换细节时的资源和材质更新，再考虑减少通信次数。只优化光追记录的读取无法将该路线降到每帧 16.67 毫秒。
- 隐藏 FIFO 窗口的混合帧间隔中位 24.87 毫秒，P95 为 73.11 毫秒。第一轮第 157 帧用时 517.27 毫秒，其中取交换链图像等待 458.80 毫秒。两轮的第 130 帧取帧都约 0.02 毫秒，回调分别用了 91.08 和 132.06 毫秒。独立的 CPU 样本中同一帧也出现辅助绘制和主视图提交开销上升、约 1.86 MB 缓冲写入。隐藏窗口不代表前台显示延迟。
- 另一次逐对象诊断显示，第 130 帧在湿路面的镜像视图新建了 36 个绘制对象，主视图新建 28 个。Three.js 为车身和车窗等材质同步构建节点程序，镜像 6 次、主视图 2 次。第 129 和 131 帧两个视图均为 0 次。纯光栅也复现同样的 8 次构建。第 217 帧又出现相同的模式。这说明可优先试验在加载阶段预热常见的材质与视图组合，并验证是否能复用程序。不能把整个长帧都归因于这一项。
- 用新版分析器单独复测，不逐对象插桩。每轮 208 个有效样本中，混合模式 19 帧、纯光栅 17 帧出现同步构建。第 130 帧两轮混合模式的 8 次节点构建合计 30.97 和 32.27 毫秒，纯光栅合计 28.10 和 29.31 毫秒。第 217 帧混合模式为 30.17 和 30.32 毫秒。该数据已扣除嵌套原生调用。调用时间会受计时方式与进程状态影响，判断尖峰优先看跨轮次复现的构建次数、材质与视图。

### 动态几何与兼容性

庭院每个运动帧有 39,531 个动态顶点，三个参数块共 432 字节。首次准备会上传原始顶点、索引和布局，合计约 2.10 MB。GPU 位置更新中位 0.020 毫秒，面法线 0.015 毫秒，场景的 BLAS 和 TLAS 构建合计 0.606 毫秒。变形后复用底层分配，三个动态 BLAS 仍重新构建。这里最贵的 GPU 区间是可见性与二次光线，约 2.48 毫秒。

| 镜头 | 诊断范围 | 末帧 | 全程提示 |
| --- | ---: | --- | --- |
| 潮汐庭院 | 402 帧 | 358 组通过，73 组近似 | 4 组玻璃与 69 组特效，143 个代理实例 |
| 雨街 | 249 帧 | 1,202 组通过，8 组独立合成 | 265 条缩小贴图的绘制记录，9 条独立合成。伞沿滴水仅在第 151 至 184 帧出现 |
| Orbit 07 | 300 帧 | 263 组通过 | 未发现已知缺口 |

三段固定镜头未出现整个主视图回退。贴图记录按绘制去重，与纹理槽数不同。雨街末帧仍有 102 个缩小的采样槽。覆盖检查无法保证逐像素正确。光照、动画和反射还要看同一帧对照。

### 在自己的项目中复测

先构建可连续运行的原生应用。基准使用关闭诊断的独立进程，最好给它固定输入、相机路线和模拟步长。运行下面两条命令会在应用目录写入 `cpu-profile.json` 和 `app-timings.json`。

```sh
node tools/profile-hybrid-cpu.ts --app out/garden --size 1280x720 --warmup 24 --frames 96 --require-rt
node tools/profile-hybrid.ts --app out/garden --size 1280x720 --warmup 24 --frames 96 --window --require-rt
```

新版宿主的 `--cpu-profile` 还会在 `js.nodeBuilds` 中按阶段记录同步节点程序构建次数、JS 用时，以及最慢一次对应的材质和对象。`slowestNodeBuilds` 列出耗时最长的八个阶段记录，帧号与轮次从 1 开始。原始 `runs` 从 0 开始。节点构建已计入外层绘制阶段，不要重复计时。它不包含异步编译或驱动管线编译。旧包里的分析数据没有这个字段，升级宿主后可以复测。

`control` 是无插桩对照，`phases.data` 是各阶段的独占耗时。`summary.read`、`bulk` 和 `rayRead` 分别表示原生读取、批量调用和光追记录读取。窗口测量可选择 `--present-mode immediate` 或 `--present-mode mailbox`，以 `samples[].swapchain` 报告的实际模式为准。`samples[].parts` 各列顺序由 `stages` 给出。首个有效样本对应从 1 开始的第 `warmup + 1` 帧。不要将不同运行的阶段中位数求和。

## 雨街验证（上一阶段基线）

这里比较同一份 Three.js 游戏的三种构建。旧版使用本轮改动前的宿主和脚本，自动转换仅更换 ThreeRT，适配版还把地面标线声明为贴花，给湿路面提供局部探针与世界空间照度分支，把铺装差异改为统一参数，并标明独立合成层。三者均未修改 Three.js。

第 249 帧的计数来自固定行车路线。原场景中 32 个材质有部分通道未编译，13 个标线网格未进入光追。自动转换后仍有 5 个湿地材质依赖屏幕，13 组标线保持透明光栅绘制。适配后 1,202 段绘制在这一帧通过检查，包含 13 组贴花、3,232 个标线三角形，另有 8 组显式独立合成。115 个采样槽中有 2 个立方体和 102 个缩小的二维槽。绿色覆盖也可能存在质量损失。

下表为 RTX 5070 Laptop GPU 上的 Vulkan 离屏测量，单位为毫秒。分辨率 1280 × 720，光线网格 640 × 360，`performance`、Sobol、单反射样本，关闭诊断。三版交叉执行三轮，取各轮该统计量的中位数。CPU 分析每次 249 帧，GPU 分析每次 180 帧，各去掉前 40 帧。时间戳和主机耗时覆盖范围不同，不能相加。

| 版本 | 整帧中位 | 整帧 P95 | JS 场景处理 | 原生读取 JS 参数 | GPU 中位 |
| --- | ---: | ---: | ---: | ---: | ---: |
| 旧版 | 31.83 | 61.35 | 2.68 | 0.352 | 6.63 |
| 自动转换 | 33.16 | 59.38 | 3.08 | 0.346 | 6.98 |
| 游戏适配 | 33.60 | 58.24 | 3.17 | 0.354 | 6.95 |

适配版相对旧版的帧中位增加约 1.77 毫秒。原生端读取命令、写入数据、提交参数和光追更新的合计约占 1.05%。这个数字不含游戏 JS、Three.js 整理场景、原生命令回放和真正的 GPU 数据搬运。适配版另测得命令回放中位约 4.85 毫秒。三轮存在波动，不能由 P95 差异推断尾部延迟已改善。现有数据不支持稳定 60 FPS 的结论。

一次适配版启动观测中，首次创建管线约 4.56 秒，首帧约 8.01 秒。设置 `THREERT_PIPELINE_CACHE` 为应用本地可写目录后，复用同一设备和驱动的下一次启动创建管线约 62 毫秒，首帧约 3.85 秒。缓存失效或新增材质变体仍可能引起编译停顿。请在目标设备上用实际游戏路线重新测量。

## 验证方法

```sh
npm run typecheck
npm test
node tools/build.ts --renderer hybrid
node tools/check-hybrid.ts --require-rt --window
node tools/check-hybrid.ts --app out/orbit --frames 6 --window --require-rt
```

[材质模型测试](../webgpu/sample/material-models-test.ts) 在同一位置转换正交相机朝向，比较 Three 原生画面、混合主画面及其反向列序对应的镜面采样。覆盖常规材质和节点材质的动态改色、专用贴图、UV1、背光、风险报告和替代分支。灯光测试额外检查增加和移除第四盏投影灯时，独立灯光列表与空列表仍按材质选择。转动相机时应复用几何加速结构。

[顶点测试](../webgpu/sample/deformation-test.ts) 把动态表面的反射、阴影、间接光、位移贴图和仅接收阴影的几何与独立计算的几何对照。共面折叠处允许有限的命中差异。[透明层测试](../webgpu/sample/layers-test.ts) 用解析合成颜色与逐灯降低亮度的参考场景验证层序、四层预算、透明度节点、精灵和点云。还检查关闭硬件光追与恢复窗口后的渲染。

[材质回归](../webgpu/sample/materials-test.ts) 会比较镂空多材质网格与实际拆分的几何，检查绘制区间变化与恢复、立方体六面及 mip、探针更新、清漆、屏幕输入回退、贴花的移动、距离与层序。[检查脚本](../tools/check-hybrid.ts) 同时验证诊断颜色、无硬件支持时的光栅回退以及窗口呈现。Windows 上可加 `--dx12` 检查该后端的回退路径。
