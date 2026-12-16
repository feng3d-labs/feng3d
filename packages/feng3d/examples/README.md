# feng3d examples（虚拟几何示例页说明）

本目录为 `feng3d` 示例页 Vite 工程。与虚拟几何（M1）相关的示例页为 `src/renderer/VirtualMeshMetricsDemo.html`（能力/指标/调试开关/数据表见 [docs/virtual-mesh-benchmarks.md](../../../docs/virtual-mesh-benchmarks.md)，同资产同相机 1:1 对比见 [docs/virtual-mesh-same-asset.md](../../../docs/virtual-mesh-same-asset.md)）。

## 启动与参数

```sh
npm ci --ignore-scripts
npm run dev --workspace feng3d-examples -- --host 127.0.0.1 --port 3000
# 打开 http://127.0.0.1:3000/src/renderer/VirtualMeshMetricsDemo.html
```

`VirtualMeshMetricsDemo` URL 参数与 `window.__vmMetrics` 能力：

- `?asset=/virtual-mesh/<file>.vgm`：切换 `.vgm` 资产（默认 `/virtual-mesh/citadel_1024.vgm`；大资产不入库，见下）。
- `?fov=<度>` / `__vmMetrics.setFov(<度>)`：设置垂直 FOV（默认 50；与 VM Studio 视角对齐用 `fov=48`）。
- `?hud=0` / `__vmMetrics.setHudVisible(false)`：隐藏 HUD/状态/诊断/控制面板（无覆盖层截图用）。
- `?threshold=<px>`、`?assetCache=1`（Cache Storage 冷/热加载对照）、`?no-webgpu=1`（回退提示验证）。
- `__vmMetrics.runSampling({ warmupFrames, sampleFrames, keepCamera:true })`：保持当前相机（`setTarget`+`setOrbit`+`setFov` 设置的同相机 pose）做预热/采样，不重置为 A/B/C 书签。
- 其余接口与 HUD/调试开关见 [docs/virtual-mesh-benchmarks.md](../../../docs/virtual-mesh-benchmarks.md) §3。

## 资产准备（大资产不入库）

`.gitignore` 忽略 `resources/virtual-mesh/*.vgm` / `.vgs` / `.vmt3.gz` / `.wmeta.gz`；干净 clone 后按 [docs/virtual-mesh-same-asset.md](../../../docs/virtual-mesh-same-asset.md) §11 用 #1053 离线管线生成（WSL2 Ubuntu 24.04 + g++ 13.3）并复制到 `resources/virtual-mesh/`：

```sh
bash tools/vgm-offline/build-vgm-builder.sh
bash tools/vgm-offline/build-asset.sh --preset citadel --res 512  --out tools/vgm-offline/out/citadel_512.vgm
bash tools/vgm-offline/build-asset.sh --preset reliquary         --out tools/vgm-offline/out/reliquary_1536.vgm
bash tools/vgm-offline/build-asset.sh --preset citadel --res 1024 --out tools/vgm-offline/out/citadel_1024.vgm
cp tools/vgm-offline/out/{citadel_512,reliquary_1536,citadel_1024}.vgm packages/feng3d/examples/resources/virtual-mesh/
```

期望 sha256：`citadel_512.vgm=96b1792e…`、`reliquary_1536.vgm=78af6f43…`、`citadel_1024.vgm=a3c73822…`（完整值与确定性说明见同资产文档 §4/§11）。

## 同资产同相机 1:1 对比采集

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

验收证据（并排图/单侧 clean/HUD 截图与日志）在 `pr-screenshots` 分支 `1075/`，不随源码分支提交。
