# Third-Party Notices

本仓库包含以下第三方开源项目的代码/着色器片段。以下声明按 Apache License 2.0 §4 的要求保留来源、许可证与修改说明。

## webgpu-virtual-mesh

- 项目：webgpu-virtual-mesh
- 来源 URL：<https://github.com/ericflo/webgpu-virtual-mesh>
- 锁定 commit：`563e2b04bdfeeb52ebbcc7da6d061f2a433a4167`（2026-12-05）
- 许可证：Apache License 2.0
- 版权/署名：ericflo/webgpu-virtual-mesh 贡献者（原仓库源码无版权头、无 NOTICE 文件，此事实据实记录）
- 许可证副本：仓库根目录 [`LICENSE-APACHE-2.0`](./LICENSE-APACHE-2.0)（与上游 `LICENSE` 逐字节一致，11,357 B，SHA-256 `C71D239DF91726FC519C6EB72D318EC65820627232B2F796219E87DCF35D0AB4`）
- 上游 NOTICE 事实：上游仓库**没有** `NOTICE` 文件，因此无额外 NOTICE 内容需要保留。

### 使用范围（#1054 @feng3d/webgpu 能力适配 spike）

本分支仅将以下两个 VM WGSL 文件原文用于 **wgsl_reflect 反射兼容性单元测试**（作为“VM 原始着色器口径”对照样本），未在运行时示例/spike 页面中加载或执行它们：

| 仓库内文件 | 上游文件 | 修改说明 | 日期 |
|---|---|---|---|
| `packages/webgpu/test/fixtures/vm/cull_select.wgsl` | `src/engine/shaders/cull_select.wgsl` | 仅在文件开头添加 Apache-2.0 修改声明注释行，正文未改动 | 2026-12-16 |
| `packages/webgpu/test/fixtures/vm/hiz_build.wgsl` | `src/engine/shaders/hiz_build.wgsl` | 仅在文件开头添加 Apache-2.0 修改声明注释行，正文未改动 | 2026-12-16 |

上述两个文件头部均包含「修改自 webgpu-virtual-mesh（Apache-2.0，…commit 563e2b04…）；由 feng3d 贡献者于 2026-12-16 修改」声明。

### 仅借鉴思路、未复制代码的部分

`packages/webgpu/src/data/DispatchIndirect.ts`（间接 compute dispatch 数据类型）、`packages/webgpu/src/internal/runComputeObject.ts` 的 `dispatchWorkgroupsIndirect` 分支、`packages/webgpu/examples/src/webgpu/virtualMeshCapabilitySpike/` 下的示例页/TSL 着色器/验证脚本，以及 `docs/virtual-mesh-webgpu-spike.md`：

- **未复制** webgpu-virtual-mesh 的源码或着色器文本；
- 仅借鉴其公开的架构约束与机制：每 bind group ≤8 个 storage buffer、`firstInstance = 0`、`requiredLimits` 请求 `maxStorageBufferBindingSize`/`maxBufferSize`、`timestamp-query` 可选、`dispatchWorkgroupsIndirect` / `drawIndexedIndirect` 用法、`GPUBufferUsage.INDIRECT` 间接参数由 compute 写入等（见 `ARCHITECTURE.md` §4 与 `src/engine/renderer.ts`）。

### 商标与命名

本仓库新增代码、注释、文档、示例与截图不包含受保护引擎/产品商标字样（沿用 VM `check:trademarks` 口径）；统一使用「虚拟几何 / micro-LOD / cluster DAG」等中性命名。
