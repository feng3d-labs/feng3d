# feng3d 示例（`packages/feng3d/examples`）

feng3d 引擎示例静态站（Vite）。开发与构建：

```sh
npm run dev --workspace feng3d-examples -- --host 127.0.0.1 --port 3000
npm run build --workspace feng3d-examples   # 或 npx vite build --config vite.config.ts
```

`vite.config.ts` 的 `publicDir` 为 `resources`：`resources/` 下的文件在 dev 下按站点根路径提供（如
`resources/virtual-mesh/citadel_128.vgm` → `/virtual-mesh/citadel_128.vgm`），构建时整体复制到 `public/`，
因此会随引擎示例静态站（Pages `/preview/engine/` 与 PR 预览 `engine/`）一起发布。

## 虚拟几何示例页资产

在线入口（GitHub Pages；合并到 master 后自动重建）：

- 验收入口：<https://feng3d-labs.github.io/feng3d/preview/>
- 虚拟几何运行时 / 画质调试：<https://feng3d-labs.github.io/feng3d/preview/engine/src/renderer/VirtualMeshDemo.html>
- 虚拟几何指标与调试：<https://feng3d-labs.github.io/feng3d/preview/engine/src/renderer/VirtualMeshMetricsDemo.html>
- 虚拟几何流式加载：<https://feng3d-labs.github.io/feng3d/preview/engine/src/renderer/VirtualMeshStreamingDemo.html>
- 编辑器只读预览：<https://feng3d-labs.github.io/feng3d/preview/editor/>
- 用户指南 / 迁移回退 / 发布文档：[`docs/virtual-mesh-user-guide.md`](../../../docs/virtual-mesh-user-guide.md)、[`docs/virtual-mesh-migration.md`](../../../docs/virtual-mesh-migration.md)、[`docs/virtual-mesh-release.md`](../../../docs/virtual-mesh-release.md)

相关页面：

- [`src/renderer/VirtualMeshMetricsDemo.html`](./src/renderer/VirtualMeshMetricsDemo.html)（指标/调试/采样示例页，支持在线预览轻量资产与 `?asset=`）
- [`src/renderer/VirtualMeshDemo.html`](./src/renderer/VirtualMeshDemo.html)（最小闭环示例页，M2 #1061 Phase A：Hi-Z 两阶段遮挡 + Visibility Buffer/8×8 tile 调试；Phase B 新增 `?pbr=1`（VTC1 四通道 PBR 贴图/BRDF/IBL 近似）、`?shadows=1`（方向光自阴影 PCF）、`?tricull=1`（逐三角形剔除 + DrawIndirect，`?tricullpx=`/`?tricullcap=`）、`?post=0`（HDR 后处理旁路）、`?preservebg=1`（保留主 pass 背景/天空盒）、`?baseline=0`（10M+ 跳过静态基线构建），并支持 `?asset=../../virtual-mesh/citadel_1024.vgc` 10M+ 压缩资产；默认按资产清单选择完整 `citadel_1024.vgm`，缺失时回退轻量 `citadel_128.vgm`，支持 PR 预览/Pages 子路径；`__vm` 新增 `setPbr/setShadows/setPostProcess/setPreserveBackground/setTriangleCulling/verifyTriangleCulling/getQualityProfile`）
- 详细口径、数据表与复现步骤：[`docs/virtual-mesh-benchmarks.md`](../../../docs/virtual-mesh-benchmarks.md)（§3.1 资产加载与 `?asset=`）、[`docs/virtual-mesh-offline-pipeline.md`](../../../docs/virtual-mesh-offline-pipeline.md)（离线资产管线 #1053）、[`docs/virtual-mesh-same-asset.md`](../../../docs/virtual-mesh-same-asset.md)（同资产同相机 1:1 对比 #1075）

### 在线预览轻量资产（随仓库发布）

`packages/feng3d/examples/resources/virtual-mesh/citadel_128.vgm` 是仓库内**唯一入库**的 `.vgm` 预览资产
（`.gitignore` 对 `resources/virtual-mesh/*.vgm` 的单文件例外），供 PR 预览/Pages 等无法携带大资产的静态部署
默认可运行虚拟几何路径：

| 项 | 值 |
|---|---|
| 来源 | 离线管线 #1053 程序化预设 `citadel --res 128`（无第三方素材） |
| 大小 | **2,470,327 B（2.36 MiB）** |
| sha256 | `7c937be174eb659449032be0dd930bdb63c210148eaf7f83332fc12395e12646` |
| 规模 | 196,608 源三角形 / 98,306 源顶点 / 3,520 簇 / 10 LOD（maxLod=9）/ 200 页（16 KiB/页）/ 405 组 / DAG 392,182 三角形 |
| 随构建发布 | `resources/` 复制到 `public/` → `virtual-mesh/citadel_128.vgm` 与插件生成的 `virtual-mesh/manifest.json`（dev 下由中间件实时扫描生成） |

重新生成（与 #1053 文档中 `citadel --res 128` 同命令、同 sha256）：

```sh
bash tools/vgm-offline/build-asset.sh --preset citadel --res 128 --out tools/vgm-offline/out/citadel_128.vgm
sha256sum tools/vgm-offline/out/citadel_128.vgm
# 期望 7c937be174eb659449032be0dd930bdb63c210148eaf7f83332fc12395e12646
cp tools/vgm-offline/out/citadel_128.vgm packages/feng3d/examples/resources/virtual-mesh/citadel_128.vgm
```

### 完整 10M+ 资产（本地放置，不入库）

完整资产 `citadel_1024.vgm`（12,582,912 源三角形，154,191,370 B / 147.05 MiB，sha256
`a3c73822e15dce9cfe50b1545e038e4b7ba9b9c58dd76776cab2ab6d77ddd746`）按约定不入库，本地复现时生成并放入
`packages/feng3d/examples/resources/virtual-mesh/citadel_1024.vgm`（被 `.gitignore` 忽略，dev server 自动提供为
`/virtual-mesh/citadel_1024.vgm`）：

```sh
bash tools/vgm-offline/build-asset.sh --preset citadel --res 1024 --out tools/vgm-offline/out/citadel_1024.vgm
cp tools/vgm-offline/out/citadel_1024.vgm packages/feng3d/examples/resources/virtual-mesh/citadel_1024.vgm
sha256sum packages/feng3d/examples/resources/virtual-mesh/citadel_1024.vgm
```

`VirtualMeshMetricsDemo` 的资产加载顺序：

1. `?asset=<url>`（若提供）：按示例页 URL 解析并校验**同源 http(s)**（拒绝跨源/非 http(s)/带凭据 URL）；校验失败会提示并忽略，回到默认链；指定资产加载失败则继续回退预览资产（提示中带失败原因）。
2. 资产清单 `virtual-mesh/manifest.json`（`vite.config.ts` 的 `virtual-mesh-asset-manifest` 插件扫描 `resources/virtual-mesh/*.vgm` 生成；dev 下实时扫描，build 时写入产物）：在线预览/Pages 清单只含 `citadel_128.vgm` → **直接加载预览资产（默认零 404 探测）**；本地已放入 `citadel_1024.vgm` 时清单含它 → 先加载完整资产；清单缺失/不可解析 → 走下面的保守探测链。
3. 默认 `citadel_1024.vgm`（等价 `/virtual-mesh/citadel_1024.vgm`，内部相对示例页解析为 `../../virtual-mesh/citadel_1024.vgm`，在子路径部署下同样有效）；本地存在完整资产时使用它。缺失/404/响应不是 VGM3 时自动回退随仓库发布的 `citadel_128.vgm`，并在状态栏/HUD 明确提示「在线预览使用轻量资产；完整 10M+ 请放置 citadel_1024.vgm 或用 ?asset=」，**虚拟几何路径继续运行**（不回落 CubeGeometry）。
4. 仅当预览轻量资产也失败（404/解析/初始化失败）或 WebGPU 不可用时，才回退现有网格渲染路径（`CubeGeometry` + `ForwardRenderer`）并显示明确提示。

`?asset=` 示例：

```text
http://127.0.0.1:3000/src/renderer/VirtualMeshMetricsDemo.html?asset=/virtual-mesh/citadel_1024.vgm
http://127.0.0.1:3000/src/renderer/VirtualMeshMetricsDemo.html?asset=../../virtual-mesh/citadel_1024.vgm
http://127.0.0.1:3000/src/renderer/VirtualMeshMetricsDemo.html?asset=http://127.0.0.1:3000/virtual-mesh/citadel_1024.vgm
# 跨源 URL（如 https://example.com/x.vgm）会被校验拒绝并显示提示
```

说明：`?asset=` 与默认路径都会按同源路径展示到 HUD/`loadStats.assetUrl`；`window.__vmMetrics.getAssetSelection()` /
`getInfo().assetSelection` 可查看本次候选链与每次尝试结果。`docs/virtual-mesh-benchmarks.md` §5 的 #1056 指标数据
仍使用完整 10M+ `citadel_1024.vgm` 采集，未因预览轻量资产改动而重跑，也不应使用 `citadel_128.vgm` 复现基准数字。

## 同资产同相机 1:1 对比（#1075）

`VirtualMeshMetricsDemo` 新增可选的对齐参数与采样能力（默认行为不变：`fov=50`、A/B/C 书签、默认资产加载链不变）：

- `?fov=<度>` / `__vmMetrics.setFov(<度>)`：设置垂直 FOV（默认 50；与 VM Studio 视角对齐用 `fov=48`）。
- `?hud=0` / `__vmMetrics.setHudVisible(false)`：隐藏 HUD/状态/诊断/控制面板（无覆盖层截图用）。
- `__vmMetrics.runSampling({ warmupFrames, sampleFrames, keepCamera:true })`：保持当前相机（`setTarget` + `setOrbit` + `setFov` 设置的同相机 pose）做预热/采样，不重置为 A/B/C 书签。

同资产同相机 1:1 对比（A1：VM 在线 Studio 资产 `basalt_citadel`/`obsidian_reliquary` ↔ feng3d `citadel_512.vgm`/`reliquary_1536.vgm`；A2：本地 VM 最小静态包 `citadel_1024` ↔ feng3d `citadel_1024.vgm`）的资产对齐、Studio 视角、A2 最小静态包准备、截图/指标与复现步骤见
[`docs/virtual-mesh-same-asset.md`](../../../docs/virtual-mesh-same-asset.md)（§4/§8/§11）。采集命令：

```sh
# 先启动上面的 dev server；A1 = VM 在线 Studio 资产 4+2 视角
node scripts/bench-virtual-mesh-same-asset.mjs --target a1 \
  --fg-url http://127.0.0.1:3000/src/renderer/VirtualMeshMetricsDemo.html \
  --out docs/benchmarks/1075-same-asset-metrics.json --screenshots ./tmp/1075-shots
# A2 = 本地 VM 最小静态包 citadel_1024（准备步骤见同资产文档 §8）
node scripts/bench-virtual-mesh-same-asset.mjs --target a2 --vm-local-dir tmp/vm-static --vm-budget-mb 64 \
  --fg-url http://127.0.0.1:3000/src/renderer/VirtualMeshMetricsDemo.html \
  --out docs/benchmarks/1075-same-asset-a2-metrics.json --screenshots ./tmp/1075-shots-a2
```

同资产采集的资产 `citadel_512.vgm` / `reliquary_1536.vgm` / `citadel_1024.vgm` 按约定不入库（放 `packages/feng3d/examples/resources/virtual-mesh/`，被 `.gitignore` 忽略，仅 `citadel_128.vgm` 例外）；生成步骤与 sha256 见同资产文档 §11。验收证据（并排图/单侧 clean/HUD 截图与日志）在 `pr-screenshots` 分支 `1075/`，不随源码分支提交。
