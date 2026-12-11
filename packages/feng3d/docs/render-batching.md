# 渲染数据合并（批处理）阶段 2

对应 issue [#128](https://github.com/feng3d-labs/feng3d/issues/128)。

阶段 2 在阶段 1 的逻辑合批计划之上，把「同几何 + 同材质 + 同渲染状态」的不透明对象接入
`ForwardRenderer`，物化为一次 instanced draw。材质或几何身份不同的对象仍走原 `RenderObject[]` 路径；
透明对象保持 `ScenePickCache` 的原有深度排序，不进入本阶段合批。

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

逻辑计划位于 `src/render/batch/RenderBatch.ts`；`ForwardRenderer` 接入层位于
`src/render/renderer/ForwardRenderer.ts`，实例数据与 shader 派生辅助位于
`src/render/batch/ForwardBatch.ts`。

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
它产出实例合批计划，`renderDataCount` 就是物化后 draw 的实例数。

传入 `mergePlugins: []` 可关闭合并。自定义插件可从 `batchRenderData` 的 `mergePlugins` 注入，
并通过 `RenderMergeContext.nextBatchId` 生成运行内唯一节点标识。

## ForwardRenderer 接入

`ForwardRenderer.draw` 在原有「不透明 → 半透明」两次遍历中，同时完成共享 uniform 注入、
`RenderObject` 准备和材质/几何身份收集。材质与几何键使用原始数据对象的 `WeakMap` 身份编号；
默认回退材质/几何使用类型名作为键。不透明对象统一使用 `stateKey: 'opaque'`，再调用
`collectRenderData` 与 `batchRenderData`。

每个 `RenderDataBatch` 物化前还要通过以下兼容检查：

1. 所有叶节点使用同一 pipeline；
2. `vertices`、`indices` 与 draw 形状一致；
3. 除 `transform` 外，所有 `bindingResources` 包装实际指向兼容的数据；
4. 对象本身没有已有的 `stepMode: 'instance'` 顶点属性，draw 也不是间接绘制。

第 3 条会比较 `BufferBinding.value` / `bufferView`：不同 wrapper 只要实际 uniform 内容一致仍可合批；
逐对象颜色、Billboard uniform 等任一内容不同则回退。这样不会为了减少 draw 而丢失组件写入的差异。

### 实例数据与 shader

接入层从对象 logic 取得 `local2world` 与 `ITlocal2world`；眼相对模式取得相对相机的模型矩阵。
每帧把这些矩阵写入一个只读 storage buffer：

```wgsl
struct ForwardBatchTransformData
{
    u_modelMatrix: mat4x4<f32>,
    u_ITModelMatrix: mat4x4<f32>,
}
```

`ForwardBatch.ts` 从原材质顶点着色器派生批次变体：保留原 uniform、纹理和片元阶段，
把 `transform.u_modelMatrix` / `transform.u_ITModelMatrix` 替换为
`forwardBatchTransformStorage[instance_index]` 读取，并新增 `@builtin(instance_index)` 参数。
storage binding 槽位取顶点/片段着色器现有 group 0 最大 binding + 1，避免冲突。

实例数据初始容量 64，不足时按 64、128、256… 翻倍。数据对象与 binding 在批缓存中稳定复用；
每帧把已使用区间挂到 `Buffer.writeBuffers`，由既有上传机制在提交前写入 GPU。批缓存按
scene → camera → 批次键保存，避免眼相对矩阵或不同相机裁切列表互相覆盖。当前相机本帧未命中的
批次会确定性调用 `destroyGpuResourcesOf(bindingResources)`；`ForwardRenderer.clearBatchResources(scene)`
可显式清空该场景所有相机的批次资源。

### 开关与统计

- `forwardRenderer.batchingEnabled` 是运行期开关；切换会使已缓存的渲染 computed 失效。
- `forwardRenderer.getBatchStats(scene, camera)` 返回最近一帧的 `drawCalls`、`instances`、
  `batchCount`、`instancedObjectCount`、`inputObjects` 与 `fallbackObjects`。
- 示例页 `packages/feng3d/examples/src/renderer/RenderBatchTest.html` 默认显示合批开关和 HUD；
  `?batch=0` 以关闭合批启动，`?static=1` 固定对象朝向，便于 before/after 截图。

## 当前限制

1. 本阶段只合批不透明对象；透明对象继续逐对象绘制，保持 `ScenePickCache` 的深度顺序。
2. 不同材质对象即使 shader 相同也不会合并。当前要求材质身份键一致；材质参数差异不能通过实例矩阵表达。
3. 逐对象差异若写入除 `transform` 外的 binding，兼容检查会回退。尚未提供颜色、UV 偏移等通用逐实例属性通道。
4. 同一材质/几何的对象仍需在默认排序后相邻；间接绘制和已有实例顶点属性的对象不进入二次合批。
5. 自定义顶点着色器必须实际读取 `transform.u_modelMatrix`，且不能已声明 `instance_index`，否则派生失败并回退。
6. storage buffer 当前按 scene / camera 的批次键缓存；跨 scene / 跨 renderer 的 buffer 池化尚未接入 #98 的资源池。

## 阶段 3 欠账

推荐按以下边界接入，避免重写整个渲染管线：

1. 增加通用逐实例属性通道，把颜色、UV 变换、裁剪参数等差异纳入实例 buffer，并保留材质参数等价的判定规则。
2. 为透明对象设计不破坏逐对象深度排序的实例化策略，或把排序结果编码成兼容的实例顺序。
3. 把实例 storage buffer 接入 #98 `ResourcePool`，按 device / 用途复用并在帧提交后推进释放时钟。
4. 支持 indirect draw 与 GPU-driven culling，把 draw 数量进一步压缩到批次级。
5. 扩展 shader 派生验证：对内置材质做离线 WGSL 反射覆盖，对自定义材质暴露显式 opt-in 契约，替代字符串能力探测。
6. 为相机移动、材质换装、几何替换、对象增删、容量扩容、透明对象和空场景补更多真实 GPU 回归。

单元测试不依赖 WebGPU 设备，覆盖收集后合并计划、实例矩阵写入、容量增长、shader 派生、开关回退、
材质差异回退与统计。GPU 端到端使用 `RenderBatchTest.html` 在 headless Chromium WebGPU 中对比
「64 draw / 64 实例」与「1 draw / 64 实例」，并检查 HUD 外像素保持一致。
