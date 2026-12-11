# 渲染合批阶段 3

> 状态：**现行**。对应 issue [#128](https://github.com/feng3d-labs/feng3d/issues/128) 阶段 3；
> 实现与 API 细节见 [包内完整文档](../packages/feng3d/docs/render-batching.md)。

阶段 1（PR [#1006](https://github.com/feng3d-labs/feng3d/pull/1006)）提供了
「收集 → 稳定排序 → 相邻合并 → 计划统计」的纯函数核心。阶段 2（PR
[#1045](https://github.com/feng3d-labs/feng3d/pull/1045)）已把同几何、同材质计划物化为
ForwardRenderer 的 GPU instanced draw。阶段 3 在合并后的 master 上增加材质参数容差、
候选集排序与真实 / 规划两层统计。

## 阶段 3 范围

- `RenderDataSource` / `RenderData` 增加 `materialTypeKey` 与 `materialParameters`；
- `isRenderMaterialParameterCompatible` 支持数值标量、数值数组以及默认 / 按参数名容差；
- `createSameMaterialGeometryInstanceMergePlugin` 允许同材质类型、参数差异在窗口内的不同材质实例合批；
- `ForwardRenderer.materialParameterTolerance` 把同一容差用于真实 GPU 实例化物化；
- 新增 `renderMaterialTypeSortPlugin` 与候选集策略 `renderBatchGroupSortPlugin`；
- `RenderBatchStats` 增加规划前后 draw call、实例数、批次数与回退数；
- 示例 `renderer/RenderBatchStage3Test.html` 提供合批开关、策略选择、容差滑杆与 HUD 对比；
- 单测覆盖参数容差、排序稳定性、不可合批回退和统计正确性。

## 安全边界

参数快照必须包含所有 GPU 可见的数值材质参数。纹理、采样器、混合状态等非数值资源应进入
`materialKey`、`materialTypeKey` 或 `stateKey`，不能交给容差比较。参数缺失、数组长度不同、
非有限数值、负数容差或任一参数超窗都会拒绝合批并回退为独立绘制。

容差合批使用批内第一个材质参数作为代表值，视觉误差上界由调用方配置。透明对象的相机相关
深度排序、真实 GPU 参数上传以及逐实例材质通道不在阶段 3 范围内。

## 阶段 4 欠账

1. shader / bind-group 反射式参数发现，减少手工快照遗漏；
2. 逐实例颜色、UV、裁剪参数等材质通道；
3. 与阶段 2 真实 GPU 统计合并，覆盖透明对象、间接绘制和资源池；
4. 真实 GPU 容差边界视觉回归；
5. 参数桶 / 量化预排序，降低长链容差比较造成的批次分裂。

## 示例与验收

示例页：[RenderBatchStage3Test.html](../packages/feng3d/examples/src/renderer/RenderBatchStage3Test.html)

默认配置应显示真实 draw call `16 → 3`、实例数 `16 → 16`、真实批次 `2`、回退 `1`；
同一 HUD 第二行显示候选集计划 draw call `16 → 5`、批次 `1`、回退 `4`。
将容差设为 0 时，三种容差内材质实例不再跨实例合并；关闭合批后 draw call 保持 16。
HUD 第一行是 ForwardRenderer 的真实 GPU 提交统计，第二行是独立规划统计。

核心验收命令：

```sh
npx vitest run packages/feng3d/src/render/batch/RenderBatch.spec.ts \
  packages/feng3d/src/render/batch/RenderBatchStage3.spec.ts
npm run types --workspace feng3d
npm run lint:examples
```
