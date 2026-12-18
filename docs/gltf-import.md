# 通用场景导入（Phase 1）：glTF/GLB + KTX2/Basis + VM 虚拟几何与可配置页大小

> 状态：**现行（Phase 1 MVP）**。范围：任意标准 glTF 2.0 / GLB 场景导入（含 KTX2/Basis 贴图）、
> glTF→VM 离线转换、16/32/64 KiB 可配置页大小、示例页与 headless 证据。
> 关联 issue：[#1059](https://github.com/feng3d-labs/feng3d/issues/1059)、[#1060](https://github.com/feng3d-labs/feng3d/issues/1060)（均保持 OPEN）。
> 负责人口径：速度优先，跳过边缘功能/额外测试/非必要打磨；平台兼容/发布/编辑器不在本阶段。

## 1. 入口与用法

### 1.1 示例页

`packages/feng3d/examples/src/renderer/VirtualMeshImportDemo.html`（合并后 Pages 公开地址：
`https://feng3d-labs.github.io/feng3d/preview/engine/src/renderer/VirtualMeshImportDemo.html`）：

| 参数 / 入口 | 说明 |
|---|---|
| `?gltf=<url>` / `?glb=<url>` | 直渲任意 glTF/GLB（CORS 公开 URL 或相对示例页路径）；`.gltf` 自动取回外部 `.bin`，外部贴图按相对 URL 解析 |
| `?vm=<url>` / `?vgc=` / `?vgm=` | 加载 `.vgm`/`.vgc` 走现有 `@feng3d/virtual-mesh` 虚拟几何运行时 |
| `?sample=damagedhelmet\|flighthelmet\|chronographwatch\|sponza\|large-vm` | 快捷样例（Khronos glTF-Sample-Assets 公开 CDN；`large-vm` 为本地生成的大样例） |
| `?streaming=1` | VM 路径优先尝试 VGC1 HTTP Range 流式（不支持 Range 时自动回退整包静态） |
| `?shadows=0` / `?ibl=0` / `?gtao=0` / `?post=0` | 关闭 VM 画质项（默认阴影/IBL/GTAO/ACES 后处理全开） |
| `?threshold=<px>` / `?hud=0` / `?no-webgpu=1` | VM 误差阈值 / 隐藏 HUD / 模拟无 WebGPU 回退 |
| 文件选择 / 拖拽 | 支持 `.glb` 与自包含 `.gltf`（内嵌 buffer/data URI；多文件 `.gltf` 请用 URL） |
| 调试 API | `window.__vmImport`（`ready`/`kind`/`metrics`/`errors`/`info`/`loadGltf`/`loadVm`），供 headless 量化 |

示例页 UI 提供 URL 输入、文件选择、拖拽与 Khronos 样例按钮；左键旋转 / 滚轮缩放 / 右键平移。

> 线上 1M 样例：`large_1m_{16,32,64}k.vgc`（同一程序化 1,002,528 三角 GLB 的三档页大小 VGC，合计约 10 MB）
> 随仓库/Pages 发布，可直接打开 `?sample=large-vm`（64 KiB）或 `?vm=../../gltf-samples/large_1m_16k.vgc` /
> `?vm=../../gltf-samples/large_1m_32k.vgc` 切换 16/32 KiB；Khronos FlightHelmet/ChronographWatch/Sponza
> 大样例仍按需下载缓存或走公开 CDN，不入库。外部 KTX2 贴图由 loader 并发取回后顺序转码（缩短远程样例加载时间）。

### 1.2 两种渲染路径（说明哪些直渲、哪些虚拟化）

| 路径 | 能力 | 适用 |
|---|---|---|
| **glTF/GLB 直渲**（`@feng3d/addons` `GLTFLoader` + 引擎 `StandardMaterial` PBR） | 原生 glTF 材质/贴图、多 mesh/多 primitive/多材质/节点实例、顶点属性（POSITION/NORMAL/TEXCOORD/COLOR/TANGENT、蒙皮 JOINTS/WEIGHTS）、动画/形变、相机/灯光元数据；KTX2/Basis 转码为 RGBA8 后参与 PBR | 小/中场景（示例 1.5 万~10 万三角级别）保留完整原生材质与贴图 |
| **glTF → VM 虚拟几何**（`tools/vgm-offline/gltf-to-vm.mjs` → `.vgm`/`.vgc` → VM 运行时） | 把 glTF 三角网格烘焙到世界空间并转成 cluster-DAG 虚拟几何；运行时支持 VGC1 HTTP Range 流式、页池/淘汰/feedback、PBR（VTC1/真实 1K AVIF 或回退纯色）、阴影、IBL、GTAO、ACES、FXAA | 大场景（示例 100 万+ 三角）与需要流式/虚拟几何的场景 |

> MVP 口径：glTF→VM 转换当前**只虚拟化几何**（位置/索引；VM 运行时重算法线/腔体，PBR 材质来自
> 独立 VM PBR 贴图/纯色回退，不把 glTF 多材质/VWP1 一一映射；可后续扩展）。小场景原生 PBR 直渲，
> 大场景几何虚拟化；需要原生多材质贴图的场景保持直渲或等待后续 VWP1 材质导入。

## 2. glTF/GLB 导入能力与限制

复用并扩展 `packages/addons/src/loaders/GLTFLoader.ts`（既有 14 个 glTF 测试保持通过）：

- **容器**：GLB（JSON+BIN chunk）、`.gltf` JSON + 内嵌 base64/external buffer（`loadGLTFWithExternalBuffersFromUrl`）、
  内存字节加载（`loadGLTFFromBuffer`，供文件选择/拖拽）。`byteStride` 交错顶点缓冲已支持（FlightHelmet 等标准资产必需）。
- **几何**：多 mesh / 多 primitive / 节点层级与 TRS/matrix 变换（烘焙到世界空间）/ 实例节点复用 mesh；TRIANGLES/STRIP/FAN；
  POSITION/NORMAL/TEXCOORD_0/COLOR_0/JOINTS/WEIGHTS、缺失 NORMAL/TANGENT 自动计算。
- **材质**：PBR 因子 + baseColor/metallicRoughness/normal/emissive 贴图、sampler、doubleSided、alpha MASK/cutoff；
  **多 primitive 同节点**在引擎侧修复了 `Renderable` 组件间 `beforeRender` 互相递归（ChronographWatch 19 primitive 标准资产）。
- **贴图格式**：PNG/JPG/WebP/AVIF 由浏览器原生解码（URL 透传/`data:` URI）；**KTX2/Basis**（`KHR_texture_basisu`
  / `.ktx2` / `image/ktx2`，支持 bufferView、data URI、外部 `.ktx2`）经 Basis Universal transcoder 转 **RGBA8** 后交给
  现有 `Texture` 路径。转码器资产在 `packages/feng3d/examples/resources/basis/`（`jsUrl`/`wasmUrl` 可配置，或注入
  `basisFactory`+`wasmBinary`）；调用 `loadGLTF...` 时传 `{ ktx2: { jsUrl, wasmUrl } }`。
- **相机/灯光**：解析 `cameras` 与 `KHR_lights_punctual` 为 `GLTFResult.cameras/lights` 元数据（投影参数、颜色、强度、节点名），
  示例页用于默认视角/主光；不创建引擎相机/灯光组件的完整 glTF 场景图。
- **明确暂不支持（MVP 限制，会明确报错或忽略）**：
  - `KHR_draco_mesh_compression` / `EXT_meshopt_compression`（必需扩展直接报错）；
  - `alphaMode: BLEND` 透明混合、`occlusionTexture` 映射到材质（信息保留在纹理索引链，材质不采样）；
  - `KHR_texture_transform`、`KHR_materials_*`（transmission/variants/clearcoat 等）扩展语义；
  - KTX2 只转 mip0/layer0/face0 为 RGBA8，不做 BC/ETC/ASTC 压缩纹理直传（显存比压缩格式大，FlightHelmet 15 张 KTX2
    解码后约 204 MiB 像素 / GPU 纹理 ~290 MiB）；`.basis` 独立文件容器未单独接入（glTF 标准用 KTX2）；
  - 示例页不播放 glTF 动画（loader 解析 `animationClips` 与现有动画测试仍在）；`POINTS/LINES` 图元不支持。

## 3. glTF → VM 转换与打包工具

- 生成大样例（程序化标准 GLB，无第三方素材）：`node tools/vgm-offline/make-large-gltf.mjs --tris 1000000 --out <path.glb>`
- 转换/打包：`node tools/vgm-offline/gltf-to-vm.mjs --gltf <scene.glb|.gltf> --out <asset.vgc> --page-bytes 65536 --pack --name <id>`
  - 解析 glTF/GLB 并把多 mesh/多 primitive/节点变换/实例烘焙为世界空间网格 → 写临时 `.vmesh2` → 调用现有
    `tools/vgm-builder`（支持 `--page-bytes`、`--merge-disconnected`；Windows 自动经 WSL 调用，可用
    `--vgm-builder`/`--wsl-distro` 覆盖）→ 生成 `.vgm` → 可选经 `vgc-codec.mjs` 打包 `.vgc`（`--verify` 逐页回环）→
    写 `<name>.gltf-vm.json` 清单（源三角/页大小/页数/簇数/sha256/耗时）。
  - 限制：只支持三角网格（POINTS/LINES/Draco/Meshopt 报错）；不写材质/VWP1；大场景贴图仍走 VM PBR/VTC1 或直渲。

## 4. 可配置页大小（16 / 32 / 64 KiB）

- **离线**：`tools/vgm-builder` 已有 `--page-bytes <N>`（默认 16384；本阶段支持 16384/32768/65536），
  写 `.vgm` 头 `maxPageBytes` 并按页大小切页；`pack-vgc1.mjs` 透传 `maxPageBytes` 到 VGC1 头；
  `verify-vgm.mjs` / `verify-vgc.mjs` 对三种页大小均 `RESULT=OK`（逐页 bit-exact 回环）。
- **glTF→VM 工具**：`--page-bytes 16384|32768|65536`，非法值报错；页大小写入输出头与清单，同类资产页数约
  16 KiB : 32 KiB : 64 KiB 递减（见 §5 实测 984 / 445 / 218 页）。
- **运行时**：`VirtualMeshRuntime` / 解码页校验 / VGC/VWP1 解析均按资产头 `maxPageBytes` 动态工作（不写死 16 KiB）。
  共享 GPU 4 KB 页池（`createSharedGpuPagePool`）在 32/64 KiB 且未显式给 `blockBytes` 时自动把块大小放大到
  `maxPageBytes/4`（8192/16384 B，仍 16 的倍数、单页载荷 ≤4 块），16 KiB 默认仍为 4096 B **逐字节兼容旧资产**；
  显式 `blockBytes` 仍按 `maxPageBytes ≤ blockBytes×4` 校验（原有非法值 20000 行为不变）。
- **格式兼容**：`maxPageBytes` 字段在 `.vgm` v3 / VGC1 v1.0/v1.1 头内已有，旧 16 KiB 资产无需迁移、旧代码默认值不变；
  新工具/运行时按头解析，不依赖固定常量。VWP1 内嵌 VGC1，同样随内嵌资产头携带页大小。

## 5. 演示与量化证据（本机）

环境：Windows 10 / Chrome 159 headless / NVIDIA Ampere / 1440×840 DPR=1 / Node 22.24。
（headless 截图仅本地/PR 附件，不入库；页面覆盖层用 `?hud=0` 关闭后统计非背景像素。）

| 样例 | 路径 | 三角/primitive | 贴图/KTX2 | 加载 | FPS | 错误 | GPU 显存 | 备注 |
|---|---|---:|---|---:|---:|---|---:|---|
| DamagedHelmet.glb（文件选择） | 直渲 | 15,452 / 1 | 5 / 0（PNG/JPG） | 155 ms（本地） | ~43-60 | 0 | — | CC-BY-4.0 |
| DamagedHelmet.glb（公开 CDN `?sample=`） | 直渲 | 15,452 / 1 | 5 / 0 | ~14 s（网络） | 60.0 | 0 | — | CORS 公开 URL 验证 |
| FlightHelmet.gltf（KTX2/Basis） | 直渲 | 94,722 / 6 | 15 / 15 | 1.21 s（本地） | 59.9 | 0 | ~290 MB | 交错 `byteStride` 修复后正常；CC0/CC-BY-4.0 |
| ChronographWatch.gltf（KTX2/Basis） | 直渲 | 100,002 / 19 | 8 / 8 | 0.53 s（本地） | 60.0 | 0 | ~53 MB（像素） | 多 primitive 修复；`KHR_texture_transform` 未实现；CC-BY-4.0 |
| 程序化 1M 地形 → VM 16 KiB | VM 静态 | 1,002,528 / 1 | VM PBR 4 通道 | 807 ms | 58.0* | 0 | ~98 MB | 984 页 / 17,901 簇 / 3.45 MB VGC |
| 程序化 1M 地形 → VM 32 KiB | VM 静态 | 1,002,528 / 1 | VM PBR 4 通道 | 872 ms | 60.0 | 0 | ~98 MB | 445 页 / 3.34 MB VGC |
| 程序化 1M 地形 → VM 64 KiB | VM 静态 | 1,002,528 / 1 | VM PBR 4 通道 | 785 ms | 60.0 | 0 | ~98 MB | 218 页 / 3.27 MB VGC；GTAO/阴影/IBL/ACES 全开 |
| 程序化 1M 地形 → VM 64 KiB（`?streaming=1`） | VGC1 Range 流式 | 1,002,528 / 1 | VM PBR 4 通道 | 262 ms | 60.0 | 0 | — | 2 次 Range 请求 / 290,890 B（Vite dev 206） |

\* 同构建重复采样约 60 FPS；单次短采样受预热/截图影响，不作为权威性能数据（参考 docs/virtual-mesh-benchmarks.md 口径）。
补充：Pack/Verify 三种页大小验证（49,152 tri 小资产）：16 KiB 55+1 页 341,119 B、32 KiB 25+1 页 330,795 B、
64 KiB 12+1 页 327,170 B，`verify-vgc --decode` 全部 bit-exact `RESULT=OK`。WebP/AVIF 贴图 glTF 夹具均加载成功、
0 错误（浏览器原生解码）；PNG/JPG 由上述样例覆盖。

## 6. 后续路线图（通用格式优先级与工作量，粗略）

| 优先级 | 方向 | 说明 | 预估（1 人，MVP→可用） |
|---|---|---|---|
| P0（已做） | **glTF/GLB + KTX2/Basis** | 本阶段；直渲 + glTF→VM 几何转换 + 16/32/64 KiB 页 | 已交付 |
| P1 | **3D Tiles（OGC）** | tileset.json 分块流式（b3dm/i3dm/glb + 区域 LOD）；复用 VM/VGC Range 与页池，按 tile 级 LRU/优先级 | 2–4 周 |
| P1 | **点云（PLY/LAS/LAZ/PCD）** | 先 PLY/PCD 十进制定点/索引化渲染与 LOD 分块；LAS/LAZ 需 laz-perf 或 WASM 解码；可并入 VM 页池或独立点渲染管线 | 2–3 周 |
| P2 | **3DGS / 高斯泼溅（SPZ/PLY）** | SPZ 解析 + 排序/压缩/高斯 splat 光栅（TSL）；与 VM 混合需深度/合成；先做 PLY/SPZ 单场景 | 3–5 周 |
| P2 | **USD / USDZ** | 先 USDZ 解包 + UsdGeom mesh 子集（UsdPreviewSurface 贴图）；复杂 shading/骨架/动画耗时大 | 3–6 周 |
| P2 | **统一可配置页 / 流式** | 页大小 16/32/64 KiB 向上抽成资产/管线通用参数；统一 Range/分块/缓存/Worker 调度；glTF→VWP1 多材质/贴图映射 | 2–4 周（与上面各项交叉） |
| 不纳入 | **VM 私有兼容** | VM 的 WMT1 打包/64 KiB 页/hooks 等仍属 `webgpu-virtual-mesh` 私有协议；本仓只按自身公开格式与通用标准实现，**不做专有兼容**（除非负责人另有指示） | — |
