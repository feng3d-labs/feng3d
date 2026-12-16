# `@feng3d/virtual-mesh`（M1 #1055 原型 + M2 #1060 Phase A 编解码）

虚拟几何（cluster DAG / micro-LOD）运行时最小闭环：加载 `.vgm` v3（#1053 离线管线产物）或 **VGC1 压缩分片容器**（`.vgc`，#1060 Phase A）→ VMZ8 页解码（VGC1 经 VGS1/rANS 解码还原）→ 单资产 GPU 页池 → compute 选层/剔除 + 4 桶压缩 → `drawIndexedIndirect`（baseVertex = 0/512/1024/1536）→ TSL 最小材质/调试视图；通过 feng3d `View.passes` 显式声明接入（`VirtualMeshCull` + `VirtualMeshShade`），不修改 feng3d 核心渲染链、`@feng3d/webgpu` 或 `@feng3d/tsl`。

- 设计/缓冲布局/AC 实测/VM 对照/许可合规：[`docs/virtual-mesh-runtime.md`](../../docs/virtual-mesh-runtime.md)
- 压缩分片格式与编解码契约（#1060 Phase A）：[`docs/virtual-mesh-codec.md`](../../docs/virtual-mesh-codec.md)（VGC1 格式/分片与 #1059 Range 契约/离线编码器 `tools/vgm-offline/pack-vgc1.mjs`/运行时解码 API/量化基准 [`docs/benchmarks/1060-codec-bench.json`](../../docs/benchmarks/1060-codec-bench.json)）
- 示例页：`packages/feng3d/examples/src/renderer/VirtualMeshDemo.html`（默认资产 `/virtual-mesh/citadel_1024.vgm`，生成方式与放置路径见 `docs/virtual-mesh-runtime.md` §6；大资产不入库）
- 指标示例页（#1056/#1076，固定视角书签/调试开关/HUD/采样 API）：`packages/feng3d/examples/src/renderer/VirtualMeshMetricsDemo.html`（加载顺序 `?asset=` → 资产清单 `virtual-mesh/manifest.json`：在线预览只含预览轻量资产 `citadel_128.vgm` 时直接加载且零 404 探测，本地含完整 `citadel_1024.vgm` 时先用完整资产，清单不可用/完整资产 404 或失败时自动回退 `citadel_128.vgm`；完整 10M+ 放置方式与 `?asset=` 示例见 [`docs/virtual-mesh-benchmarks.md`](../../docs/virtual-mesh-benchmarks.md) §3.1 与 [`packages/feng3d/examples/README.md`](../feng3d/examples/README.md)）
- 基准记录、量化表、VM 口径对照与复现步骤：[`docs/virtual-mesh-benchmarks.md`](../../docs/virtual-mesh-benchmarks.md)；采集脚本 `scripts/bench-virtual-mesh.mjs`，落盘数据 `docs/benchmarks/`；编码/解码基准见 `scripts/bench-virtual-mesh-codec.mjs`（`1060-codec-bench.*`）
- 自动验证脚本：`packages/feng3d/examples/src/renderer/virtualMeshVerify.mjs`
- 自动测试：`npx vitest run packages/virtual-mesh`（或 `npm run test:virtual-mesh`；9 个常规测试文件 / 69 条通过，另 `vgc-codec-bench.spec.ts` 仅在设置 `VM_CODEC_BENCH_INPUT` 时运行、默认 skip；含 M1 15 条 + #1065 Phase A 41 条 + #1060 Phase A 13 条 VGC1 编解码/契约测试；测试清单、夹具与覆盖缺口见 [`docs/virtual-mesh-tests.md`](../../docs/virtual-mesh-tests.md)，VGC1 契约见 [`docs/virtual-mesh-codec.md`](../../docs/virtual-mesh-codec.md)）

```ts
import {
  createVirtualMeshRuntime, createVirtualMeshScene,
  parseVgc, parseVgcCodebooks, decodeAllVgcPages,
  decodeVgcRootPage, decodeVgcSliceRange,
} from '@feng3d/virtual-mesh';

// `.vgm` v3 或 VGC1 `.vgc` 均自动嗅探（loadVirtualMeshAsset 内部按 magic 分派）
const sceneData = createVirtualMeshScene({ assetUrl: '/virtual-mesh/citadel_1024.vgm' });
const runtime = await createVirtualMeshRuntime({ webgpu, view, data: sceneData, enableTimestamp: true });
// View.passes = ['VirtualMeshCull', 'main', 'VirtualMeshShade']（由示例显式声明）

// #1060 运行时解码器 API（流式 #1059 可按 slice 字节段独立解码）
// const vgc = parseVgc(vgcBuffer); const cb = parseVgcCodebooks(vgc);
// const pages = decodeVgcSliceRange(vgc, sliceIndex, sliceBytes, cb); // [{ pageId, payload }]
// const rootPayload = decodeVgcRootPage(vgc, rootDataBytes, 0);
```

## 约束（#1055 AC-4）

- 仅使用注入的 `@feng3d/webgpu` `WebGPU` 唯一 device；包内源码不自行创建设备、不直接获取画布上下文、不直接向队列提交命令（不直调浏览器 WebGPU 设备/上下文/提交 API）。
- 每渲染帧 1 个 `Submit`（1 个 `CommandEncoder`：reset/cull/finalize 三个 ComputePass + 主 pass + Shade RenderPass）。
- 静止相机不写响应式数据 → `Submit.version` 不变 → 不重复提交。
- 统计回读经 `webgpu.readBuffer`（节流/显式调用，不改 `WebGPU.submitCount`）。

## 许可

包内 `src/format/meshlet-decoder.ts` 复用 webgpu-virtual-mesh（Apache-2.0，commit `563e2b04…`）的 VMZ8 解码器并附修改声明；其余为本仓原创（MIT）。详见根 [`THIRD_PARTY_NOTICES.md`](../../THIRD_PARTY_NOTICES.md) 与 [`LICENSE-APACHE-2.0`](../../LICENSE-APACHE-2.0)。
