# 渲染数据合并（批处理）阶段 1

对应 issue [#128](https://github.com/feng3d-labs/feng3d/issues/128)。

本阶段只交付独立、可测试的批处理核心，不改变 `ForwardRenderer` 当前的 `RenderObject[]` 产出与 GPU 提交路径。
目的是先把「收集 → 排序 → 合并 → 输出」的扩展契约固定下来，再在后续阶段接入真实渲染链。

## 架构

```text
RenderDataSource[]
      │ collectRenderData
      ▼
  RenderData[]
      │ sortRenderData（稳定、插件链词典序）
      ▼
  有序条目
      │ batchRenderData（相邻检查、多层节点）
      ▼
RenderBatchNode[] + 统计
```

公开实现位于 `src/render/batch/RenderBatch.ts`，并从 `feng3d` 包入口导出。

### 数据模型

- `RenderDataSource`：现有渲染路径向批处理层提供的最小数据，包括 `renderObject`、材质键、几何键和可选状态键。
- `RenderData`：收集后的叶条目，`kind: 'renderData'` 判别节点，保留 `sourceIndex` 用于稳定排序和诊断。
- `RenderDataBatch`：合并插件产出的多层节点，`kind: 'renderBatch'` 判别节点，`children` 保持左右原始顺序，`depth` 表示合并树深度，`renderDataCount` 表示覆盖的叶条目数。
- `RenderBatchResult`：同时给出原始输入、排序结果、顶层输出节点和合并统计。

键只使用 `string | number`。调用方负责为真实材质、几何和状态生成稳定键；同一批输入中相同对象必须使用相同键。

这些批处理计划含运行时 `RenderObject` 与 GPU 绑定资源，不属于可由编辑器属性面板构造的场景数据，
因此使用 `kind` 而不是 `__type__` 判别，避免进入可挂载纯数据类型 schema。

## 排序插件

`RenderSortPlugin` 的 `compare` 返回负数、0 或正数。多个插件按数组顺序组成词典序比较：
前一个插件返回非零结果时立即结束，全部相等时由 `sourceIndex` 保持原序。

内置插件：

- `renderStateSortPlugin`
- `renderMaterialSortPlugin`
- `renderGeometrySortPlugin`

默认顺序是状态 → 材质 → 几何。键的分组次序取它在输入中的首次出现位置，不使用字典序，
因此不会无理由颠倒场景原有的材质倾向，只会把后续同键条目移动到同一组。

自定义排序插件只需实现 `RenderSortPlugin` 并传入 `batchRenderData` 的 `sortPlugins`：

```ts
const shaderSort: RenderSortPlugin = {
    name: 'shader',
    compare(left, right, context)
    {
        return context.rank('material', left.materialKey) - context.rank('material', right.materialKey);
    },
};
```

传入 `sortPlugins: []` 可完全关闭排序。

## 合并插件与多层级合并

`RenderMergePlugin` 由 `canMerge` 与 `merge` 两部分组成：

- `canMerge` 必须是只读检查；
- `merge` 必须返回新的 `RenderDataBatch`，不能修改两侧输入；
- 合并结果在下一个条目到来时会再次进入 `canMerge`，所以相同键的三个叶条目会形成 `((A + B) + C)` 的合并树。

内置 `sameMaterialGeometryInstanceMergePlugin` 在材质键、几何键和状态键全部相同时合并。
它产出**逻辑实例合批计划**，`renderDataCount` 就是下一阶段应生成的实例数。

传入 `mergePlugins: []` 可关闭合并。自定义插件可从 `batchRenderData` 的 `mergePlugins` 注入，
并通过 `RenderMergeContext.nextBatchId` 生成运行内唯一节点标识。

## 当前限制

1. 阶段 1 不把逻辑合批计划转换成 GPU 实例属性，也不复用 `bindGroup` 或写实例缓冲。
2. `RenderObject` 内的独立 transform/material uniform 尚未改为逐实例数据，因此不能直接把 `RenderDataBatch` 当作单个 `RenderObject` 提交。
3. 批处理模块不扫描场景，也不判断透明排序、相机相关性或遮挡；调用方需先给出与本帧绘制约束一致的顺序和键。
4. 当前 `ForwardRenderer.draw` 只公开最终 `RenderObject[]`，没有材质与几何身份。接入时需要一个能同时读取 `ScenePickCache` 与 `Renderable` 的适配器。

## 下一阶段接入说明

推荐按以下边界接入，避免重写整个渲染管线：

1. 在 `ForwardRenderer` 生成 `RenderObject` 的同一循环中收集 `RenderDataSource`；材质键与几何键使用原始纯数据对象的稳定标识。
2. 保留现有的不透明/半透明分组与深度规则，把它们编码进 `stateKey`，批处理排序必须在这些硬约束之后运行。
3. 将 `RenderDataBatch` 物化为实例属性与实例缓冲：transform、颜色等逐对象数据进入 `stepMode: 'instance'` 顶点属性，共享材质与几何只创建一次绑定。
4. 用同一份叶顺序做逐帧对比与回退：无法物化或状态不一致的节点直接展开回原 `RenderObject[]`。
5. 为相机移动、材质换装、几何替换、透明对象和空场景补接入层视觉/行为回归。

阶段 1 的验收不依赖 WebGPU 设备：可以用纯对象构造 `RenderData`，直接验证收集、稳定排序、相邻合并、不可合并保序和空列表行为。
