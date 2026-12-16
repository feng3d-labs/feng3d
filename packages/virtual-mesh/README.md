# `@feng3d/virtual-mesh`（M1 #1055 原型）

虚拟几何（cluster DAG / micro-LOD）运行时最小闭环：加载 `.vgm` v3（#1053 离线管线产物）→ VMZ8 页解码 → 单资产 GPU 页池 → compute 选层/剔除 + 4 桶压缩 → `drawIndexedIndirect`（baseVertex = 0/512/1024/1536）→ TSL 最小材质/调试视图；通过 feng3d `View.passes` 显式声明接入（`VirtualMeshCull` + `VirtualMeshShade`），不修改 feng3d 核心渲染链、`@feng3d/webgpu` 或 `@feng3d/tsl`。

- 设计/缓冲布局/AC 实测/VM 对照/许可合规：[`docs/virtual-mesh-runtime.md`](../../docs/virtual-mesh-runtime.md)
- 示例页：`packages/feng3d/examples/src/renderer/VirtualMeshDemo.html`（默认资产 `/virtual-mesh/citadel_1024.vgm`，生成方式与放置路径见 `docs/virtual-mesh-runtime.md` §6；大资产不入库）
- 指标示例页（#1056/#1076，固定视角书签/调试开关/HUD/采样 API）：`packages/feng3d/examples/src/renderer/VirtualMeshMetricsDemo.html`（加载顺序 `?asset=` → 资产清单 `virtual-mesh/manifest.json`：在线预览只含预览轻量资产 `citadel_128.vgm` 时直接加载且零 404 探测，本地含完整 `citadel_1024.vgm` 时先用完整资产，清单不可用/完整资产 404 或失败时自动回退 `citadel_128.vgm`；完整 10M+ 放置方式与 `?asset=` 示例见 [`docs/virtual-mesh-benchmarks.md`](../../docs/virtual-mesh-benchmarks.md) §3.1 与 [`packages/feng3d/examples/README.md`](../feng3d/examples/README.md)）
- 基准记录、量化表、VM 口径对照与复现步骤：[`docs/virtual-mesh-benchmarks.md`](../../docs/virtual-mesh-benchmarks.md)；采集脚本 `scripts/bench-virtual-mesh.mjs`，落盘数据 `docs/benchmarks/`
- 自动验证脚本：`packages/feng3d/examples/src/renderer/virtualMeshVerify.mjs`
- 自动测试：`npx vitest run packages/virtual-mesh`（或 `npm run test:virtual-mesh`；8 文件 / 56 条，含 #1065 Phase A 格式往返/健壮错误/离线 DAG 不变量与变异/解码与页池边界/CPU 选层与 indirect；测试清单、夹具与覆盖缺口见 [`docs/virtual-mesh-tests.md`](../../docs/virtual-mesh-tests.md)）

```ts
import { createVirtualMeshRuntime, createVirtualMeshScene } from '@feng3d/virtual-mesh';

const sceneData = createVirtualMeshScene({ assetUrl: '/virtual-mesh/citadel_1024.vgm' });
const runtime = await createVirtualMeshRuntime({ webgpu, view, data: sceneData, enableTimestamp: true });
// View.passes = ['VirtualMeshCull', 'main', 'VirtualMeshShade']（由示例显式声明）
```

## 约束（#1055 AC-4）

- 仅使用注入的 `@feng3d/webgpu` `WebGPU` 唯一 device；包内源码不自行创建设备、不直接获取画布上下文、不直接向队列提交命令（不直调浏览器 WebGPU 设备/上下文/提交 API）。
- 每渲染帧 1 个 `Submit`（1 个 `CommandEncoder`：reset/cull/finalize 三个 ComputePass + 主 pass + Shade RenderPass）。
- 静止相机不写响应式数据 → `Submit.version` 不变 → 不重复提交。
- 统计回读经 `webgpu.readBuffer`（节流/显式调用，不改 `WebGPU.submitCount`）。

## 许可

包内 `src/format/meshlet-decoder.ts` 复用 webgpu-virtual-mesh（Apache-2.0，commit `563e2b04…`）的 VMZ8 解码器并附修改声明；其余为本仓原创（MIT）。详见根 [`THIRD_PARTY_NOTICES.md`](../../THIRD_PARTY_NOTICES.md) 与 [`LICENSE-APACHE-2.0`](../../LICENSE-APACHE-2.0)。
