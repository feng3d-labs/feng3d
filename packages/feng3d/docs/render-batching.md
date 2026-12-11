# 渲染数据合并（批处理）阶段 3

对应 issue [#128](https://github.com/feng3d-labs/feng3d/issues/128)。

阶段 1 固定了「收集 → 稳定排序 → 相邻合并 → 输出」的纯函数契约；阶段 2 已把同几何、
同材质、同渲染状态的不透明对象接入 `ForwardRenderer`，物化为 GPU instanced draw。
阶段 3 在此基础上增加材质参数容差、实用的候选集排序、合批前后统计与回退诊断。

材质类型相同但材质实例不同时，只要参与比较的数值参数都在容差内，规划层可以合并；
`ForwardRenderer` 会使用批次代表材质的 uniform，并以严格检查保护纹理、采样器和其他
逐对象 binding。超出容差或存在无法安全忽略的差异时，对象继续走原 `RenderObject[]` 路径。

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
RenderBatchNode[] + 合批前后统计
```

逻辑计划位于 `src/render/batch/RenderBatch.ts`；`ForwardRenderer` 接入层位于
`src/render/renderer/ForwardRenderer.ts`，实例数据和 shader 派生辅助位于
`src/render/batch/ForwardBatch.ts`。

### 数据模型

- `RenderDataSource`：渲染路径提供的最小数据，包括 `renderObject`、材质实例键、几何键、
  可选材质类型键、材质参数快照和状态键。
- `RenderData`：收集后的叶条目，`kind: 'renderData'` 判别节点，保留 `sourceIndex`
  用于稳定排序和诊断。
- `RenderDataBatch`：合并插件产出的多层节点，`children` 保持左右原始顺序，`depth`
  表示合并树深度，`renderDataCount` 表示覆盖的叶条目数。
- `RenderBatchResult`：同时给出原始输入、排序结果、顶层输出节点和统计。

键只使用 `string | number`。调用方负责为真实材质、几何和状态生成稳定键；同一批输入中
相同对象必须使用相同键。

`materialKey` 标识具体材质实例；`materialTypeKey` 标识材质类型（例如
`StandardMaterial`）。只有两侧都提供 `materialParameters` 时，不同 `materialKey`
才可能按容差进入同一批。参数快照支持数值标量与数值数组：

```ts
const source: RenderDataSource = {
    id: 'sphere-1',
    renderObject,
    materialKey: 'material-instance-1',
    materialTypeKey: 'StandardMaterial',
    geometryKey: 'sphere-geometry',
    materialParameters: {
        roughness: 0.52,
        diffuse: [0.18, 0.56, 0.82],
    },
    stateKey: 'opaque',
};
```

调用方必须把影响最终像素且需要参与比较的数值参数放进快照。纹理、采样器、混合状态等
无法按数值插值的资源要继续编码进 `materialKey` / `materialTypeKey` / `stateKey`；
遗漏这些维度会让规划层误判为可合批。

这些批处理计划含运行时 `RenderObject` 与 GPU 绑定资源，不属于可由编辑器属性面板构造的
场景数据，因此使用 `kind` 而不是 `__type__` 判别，避免进入可挂载纯数据类型 schema。

## 排序插件

`RenderSortPlugin` 的 `compare` 返回负数、0 或正数。多个插件按数组顺序组成词典序比较：
前一个插件返回非零结果时立即结束，全部相等时由 `sourceIndex` 保持原序。

内置插件：

- `renderStateSortPlugin`
- `renderMaterialSortPlugin`
- `renderGeometrySortPlugin`
- `renderMaterialTypeSortPlugin`
- `renderBatchGroupSortPlugin`（状态 → 几何 → 材质类型 → 材质实例）

阶段 1 默认顺序是状态 → 材质 → 几何。阶段 3 的 `renderBatchGroupSortPlugin` 先保持渲染
状态硬边界，再把相同几何和材质类型相邻，使参数在容差内的不同材质实例更容易进入同一批。
三种常用配置：

```ts
// 候选集优先（阶段 3 的 ForwardRenderer 默认策略）
sortPlugins: [renderBatchGroupSortPlugin]

// 材质优先（阶段 1 默认）
sortPlugins: [renderStateSortPlugin, renderMaterialSortPlugin, renderGeometrySortPlugin]

// 几何优先
sortPlugins: [renderStateSortPlugin, renderGeometrySortPlugin, renderMaterialSortPlugin]
```

所有策略最终都以 `sourceIndex` 作为兜底比较键，因此完全相同的排序键不会因排序实现而乱序。
自定义插件只需实现 `RenderSortPlugin` 并传入 `batchRenderData` 的 `sortPlugins`；
传入空数组可完全关闭排序。

## 合并插件与材质容差

`RenderMergePlugin` 由 `canMerge` 与 `merge` 两部分组成：

- `canMerge` 必须是只读检查；
- `merge` 必须返回新的 `RenderDataBatch`，不能修改两侧输入；
- 合并结果在下一个条目到来时会再次进入 `canMerge`，所以相同键的三个叶条目会形成
  `((A + B) + C)` 的合并树。

默认 `sameMaterialGeometryInstanceMergePlugin` 保持阶段 1 的严格材质实例键行为。需要允许
参数差异时，用工厂注入容差：

```ts
const mergePlugin = createSameMaterialGeometryInstanceMergePlugin({
    parameterTolerance: {
        defaultTolerance: 0.01,
        byParameter: {
            roughness: 0.002,
            diffuse: 0.01,
        },
    },
});
```

材质是否可以合批按以下顺序判断：

1. 几何键与状态键必须相同；
2. 材质类型键必须相同（未提供类型键时退回材质实例键）；
3. 两侧都没有参数快照时，材质实例键必须相同；
4. 只有一侧提供参数快照时不合批；
5. 两侧都有快照时，参数名集合必须相同，每个数值或数组分量的绝对差不得超过该参数容差。

缺失参数不会被当作零；数组长度不同、出现 `NaN` / `Infinity`、容差为负数或非有限数时均
判定为不兼容。该规则宁可回退成多次 draw，也不静默吞掉材质差异。

`ForwardRenderer.materialParameterTolerance` 默认是 `0`，切换时会使已缓存的渲染 computed
失效。渲染器从 `material_uniforms.value` 收集数值快照；批次内使用第一个材质参数作为代表值。

## ForwardRenderer 接入

`ForwardRenderer.draw` 在原有「不透明 → 半透明」两次遍历中，完成共享 uniform 注入、
`RenderObject` 准备和材质 / 几何身份收集。不透明对象统一使用 `stateKey: 'opaque'`，
通过 `renderBatchGroupSortPlugin` 与带容差的合并插件生成计划。

每个 `RenderDataBatch` 物化前还要通过以下兼容检查：

1. 所有叶节点使用同一 pipeline；
2. `vertices`、`indices` 与 draw 形状一致；
3. 除 `transform` 外，所有 bindingResources 包装实际指向兼容的数据；
4. `material_uniforms` 的数值快照必须在配置容差内；
5. 对象本身没有已有的 `stepMode: 'instance'` 顶点属性，draw 也不是间接绘制。

纹理、采样器、Billboard uniform 或其他逐对象 binding 任一不同仍会回退，不会为了减少 draw
而丢失组件写入的差异。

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
storage binding 槽位取顶点 / 片段着色器现有 group 0 最大 binding + 1，避免冲突。

实例数据初始容量 64，不足时按 64、128、256… 翻倍。数据对象与 binding 在批缓存中稳定复用；
每帧把已使用区间挂到 `Buffer.writeBuffers`，由既有上传机制在提交前写入 GPU。批缓存按
scene → camera → 批次键保存，避免眼相对矩阵或不同相机裁切列表互相覆盖。当前相机本帧未命中的
批次会确定性调用 `destroyGpuResourcesOf(bindingResources)`；`ForwardRenderer.clearBatchResources(scene)`
可显式清空该场景所有相机的批次资源。

### 开关与统计

- `forwardRenderer.batchingEnabled` 是运行期开关。
- `forwardRenderer.materialParameterTolerance` 控制材质数值参数的最大绝对差。
- `forwardRenderer.getBatchStats(scene, camera)` 返回最近一帧的 `drawCalls`、`instances`、
  `batchCount`、`instancedObjectCount`、`inputObjects` 与 `fallbackObjects`。
- 阶段 1 `RenderBatchStats` 同时提供规划层 `drawCallBefore` / `drawCallAfter`、
  `instanceCountBefore` / `instanceCountAfter`、`batchCount` 与 `fallbackCount`。
- 阶段 2 示例页 `RenderBatchTest.html` 展示真实 GPU 合批开关；阶段 3 示例页
  `RenderBatchStage3Test.html` 展示候选集策略、参数容差和规划统计。

规划统计与真实 GPU 统计用途不同：前者验证收集和合并计划，后者验证最终提交结果。阶段 3 的
示例明确区分两者，避免把「计划减少」误读成「GPU 已经减少」。

## 当前限制

1. 容差比较只支持数值标量与数值数组；纹理、采样器、字符串和布尔材质差异必须走严格键。
2. 容差合批使用批内第一个材质参数作为代表值；视觉误差上界由容差配置和材质语义共同决定。
3. 透明对象继续逐对象绘制，保持 `ScenePickCache` 的相机相关深度顺序。
4. 逐对象颜色、UV、裁剪参数等通用实例属性通道尚未实现；相关 binding 不同会回退。
5. 同一材质 / 几何的对象仍需在排序后相邻；间接绘制和已有实例顶点属性不进入二次合批。
6. 参数快照目前用于规划与材质 uniform 兼容检查，不做 shader / bind-group 反射式自动发现。

## 阶段 4 欠账

1. 引入 shader / bind-group 反射式材质参数发现，降低手工维护 `materialParameters` 的遗漏风险。
2. 增加通用逐实例颜色、UV 变换、裁剪参数等材质通道。
3. 为透明对象设计不破坏逐对象深度排序的实例化策略。
4. 把实例 storage buffer 接入 #98 `ResourcePool`，按 device / 用途复用并在提交后推进释放时钟。
5. 支持 indirect draw 与 GPU-driven culling，把 draw 数量进一步压缩到批次级。
6. 为相机移动、材质换装、几何替换、对象增删、容量扩容、透明对象和空场景补更多真实 GPU 回归。
7. 评估“参数桶”策略（先按量化参数分桶再排序），减少大量近似材质仍因链式比较导致的分裂批次。

## 验收

核心验收不依赖 WebGPU 设备：用纯对象构造 `RenderData`，验证参数容差、排序稳定性、
不可合批回退与统计。真实 GPU 端到端使用 `RenderBatchTest.html` 对比「64 draw / 64 实例」
与「1 draw / 64 实例」，阶段 3 页面则用 `drawCallBefore → drawCallAfter` 展示规划层收益。
