# GPU Resource Pool

本文记录 issue #98 的 Buffer / Texture 池：阶段 1 是可复用基础设施与现有创建路径接入，
阶段 2 是真实 GPU 上的开 / 关对比基准、典型场景接入与「是否默认开启」的结论，阶段 3
补上**按估算字节的容量预算**（大纹理与小 buffer 不再同权）。目标是在高频换装、粒子与
几何 churn 中，按 GPU 资源规格复用已经分配好的 `GPUBuffer` / `GPUTexture`，把重复的
`createBuffer()` / `createTexture()` 与立即 `destroy()` 收敛为可观测的池命中与随帧回收。

## API

基础设施位于 `packages/webgpu/src/utils/ResourcePool.ts`，由 `@feng3d/webgpu` 主入口导出。

```ts
import {
    createGpuBufferPoolKey,
    createResourcePool,
} from '@feng3d/webgpu';

const pool = createResourcePool<GPUBuffer>({
    create: (device) => device.createBuffer({
        size: 16,
        usage: GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST,
    }),
    maxIdlePerKey: 4,
    maxIdleTotal: 32,
    maxIdleBytes: 16 * 1024 * 1024,
    estimateSize: (gpuBuffer) => gpuBuffer.size,
    releaseDelayFrames: 2,
    onDestroy: (device, resource) =>
    {
        resource.destroy();
        // 在这里同步显存统计、遥测等副作用。
    },
});

const key = createGpuBufferPoolKey({
    size: 16,
    usage: GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST,
});
const resource = pool.acquire(device, key);

pool.release(device, key, resource);
pool.advanceFrame(device);
```

核心接口：

| API | 语义 |
|---|---|
| `acquire(device, key)` | 命中则复用；未命中调用注入的 `create`。未注入工厂时池空会抛错 |
| `tryAcquire(device, key)` | 只尝试命中，未命中返回 `undefined`；适合现有创建逻辑自行构造 GPU 对象 |
| `recordCreate(device)` | `tryAcquire` 未命中、调用方自行创建成功后记录一次 `creates` |
| `release(device, key, resource)` | 归还资源并记录归还帧；超出容量时立即淘汰最旧资源 |
| `advanceFrame(device)` | 推进该 device 的池时钟；达到 `releaseDelayFrames` 的资源在此销毁 |
| `clear(device)` | 立即销毁该 device 的全部闲置资源 |
| `getStats(device)` | 返回当前 device 的只读计数快照 |

`take` / `put` 是 `tryAcquire` / `release` 的兼容别名，新代码应使用后者。

## 池 key

池 key 是稳定字符串，必须包含所有会改变 GPU 资源二进制布局或合法用途的字段。

Buffer key 为 `buffer|size|usage`：

```ts
createGpuBufferPoolKey({ size: 256, usage: bufferUsageFlags });
```

`size` 是字节数，`usage` 是 `GPUBufferUsageFlags`。两者都参与分桶，避免 vertex、
uniform、storage 等用途互相串用。

Texture key 为
`texture|widthxheightxdepth|format|usage|dimension|mipLevelCount|sampleCount|viewFormats`：

```ts
createGpuTexturePoolKey(descriptor);
```

`viewFormats` 会排序后写入，声明顺序不同但集合相同的纹理仍可复用。标签、初始内容与
数据来源不属于规格，不进入 key；复用方必须保证重新写入完整内容，或资源本身可被完整覆盖。

## 容量与随帧回收

- `maxIdlePerKey`：单个规格 key 的闲置上限，默认 4。
- `maxIdleTotal`：单个 device 的闲置总数上限，默认 32。
- `maxIdleBytes`：单个 device 的闲置**估算字节预算**，默认 `Infinity`（只按条数限制）。
- `estimateSize`：单资源字节估算器；启用有限字节预算时必须提供（不提供、预算大于 0 时创建池即抛错）。
- 任一容量为 0 等价于关闭驻留，`release` 立即销毁。
- 三条上限**同时生效，取先到者**：单键条数 → 单 device 条数 → 单 device 字节预算依次检查；
  容量满时先淘汰最旧项，因此闲置项同时受单 key、总条数与总字节约束。
- 字节预算下的特殊规则：单个资源的估算字节**超过整池预算时不入池**（归还即销毁），
  否则它会一入池就永久越界；估算器返回 `NaN` / 负数 / `Infinity` 时按 0 记账，小数向下取整。
- `releaseDelayFrames`：归还后允许复用的帧数，默认 2；0 表示归还即销毁。
- 每个 device 拥有独立帧钟。资源在第 `F` 帧归还，在第 `F + N` 帧的
  `advanceFrame()` 中到期销毁；到期前仍可被 `acquire` / `tryAcquire` 命中。

现有 `runSubmit()` 在 `queue.submit()` 与 `flushDeferredReleases()` 之后推进 Buffer / Texture
池时钟。池只决定“何时不再保留”，不替代 issue #89 的引用计数和提交后销毁机制。

## 统计

`ResourcePoolStats` 提供：

| 字段 | 含义 |
|---|---|
| `hits` | `acquire` / `tryAcquire` 从池中取到资源的次数 |
| `misses` | 未取到资源的次数 |
| `creates` | 注入工厂创建次数，或调用方经 `recordCreate` 上报的创建次数 |
| `reused` | 实际复用闲置资源的次数（当前与命中一一对应） |
| `released` | 归还次数 |
| `expired` | 因达到 `releaseDelayFrames` 被随帧回收的次数 |
| `destroyed` | 所有真正销毁次数（容量淘汰、超时回收与 `clear`） |
| `idle` | 当前驻留在池中的资源数 |
| `idleBytes` | 当前驻留资源的估算字节数合计 |
| `releasedBytes` | 累计归还的估算字节数（含未驻留、归还即销毁的部分） |
| `reusedBytes` | 累计命中复用（出池）的估算字节数 |
| `destroyedBytes` | 累计真正销毁的估算字节数（容量淘汰、超时回收与 `clear`） |
| `peakIdleBytes` | 池内估算字节数的历史峰值（观察淘汰前是否越界） |

字节字段在未提供 `estimateSize` 时恒为 0；只要提供估算器，即使没设 `maxIdleBytes` 也会记账。
任一时刻满足不变式 `releasedBytes = reusedBytes + destroyedBytes + idleBytes`（`clear`、超时回收与
淘汰都在该式内闭合），可作为统计自检。

benchmark 可直接比较 `creates`、`reused` 与 `destroyed` 随帧增长的斜率，验证 churn 是否
被复用吸收；测试可断言上述计数与资源 `destroy()` 次数一致。

## 现有创建路径接入

阶段 1 已预留并接入两个可选路径，默认均关闭：

- `WGPUBuffer`：在 computed 创建点先 `tryAcquire`，未命中才 `createBuffer`；实例销毁或
  配置重建时 `release`。启用函数为 `setGpuBufferPoolEnabled()`。
- `WGPUTexture`：同样在创建点复用、在销毁点归还；只复用 sources 完整覆盖、无 mipmap
  生成的单 mip 纹理。启用函数为 `setGpuTexturePoolEnabled()`。
- `advanceGpuBufferPoolFrame()` / `advanceGpuTexturePoolFrame()` 供显式帧驱动；
  `runSubmit()` 已统一调用。

启用示例：

```ts
setGpuBufferPoolEnabled(true, 32, 2, 4, 16 * 1024 * 1024);
setGpuTexturePoolEnabled(true, 16, 2, 4, 64 * 1024 * 1024);
```

后四个参数依次为 `maxIdleTotal`、`releaseDelayFrames`、`maxIdlePerKey`、`maxIdleBytes`
（字节预算默认 `Infinity`，即不限制；置 0 等价于关闭）。未启用时
`getGpuBufferPoolStats()` / `getGpuTexturePoolStats()` 返回全 0 快照。

阶段 2 以真实 GPU 基准与真机画面验证决定是否默认开启，而不是在基础设施落地时直接改变
现有创建语义。可观测入口是上述 `getGpu*PoolStats()`、基准页与验证页（见下节）。

## 阶段 2：真实 GPU 基准与默认建议

### 基准页

`packages/feng3d/examples/src/base/PoolBenchmark.html`（**benchmark 专用，不进示例导航**）
在同一台 device 上先跑「池化关闭」再跑「池化开启」：每轮创建并立即销毁 N 个同规格 Buffer
与 N 个同规格 Texture，制造换装 churn。页面直接驱动 `WGPUBuffer` / `WGPUTexture` 的创建路径，
并在 device 的 `createBuffer` / `createTexture` 上计数，区分「WGPU 包装类新建」与「真实 GPU 分配」。

URL 参数（均可选）：`buffers`（默认 8）、`textures`（默认 8）、`bufferSize`（默认 4096 字节）、
`textureSize`（默认 64，正方形 rgba8unorm）、`cycles`（默认 90）、`warmup`（默认 10）。
完成后 `window.__benchResult = { off, on, comparison, recommendation, report }`。

纯函数部分在 `packages/webgpu/src/utils/benchmarkStats.ts`（`summarizeSamples` /
`compareBenchmarkRuns` / `recommendPoolDefault` / `formatBenchmarkReport`），与 GPU 无关，
由 `packages/webgpu/test/benchmarkStats.spec.ts` 覆盖分位数口径、开 / 关对比与阈值判定。

e2e：`e2e/poolBenchmark.spec.ts`（`GPU_E2E=1` 运行；CI 无 GPU 默认跳过）。它守住：开启后测量段
**真实分配降到 0**、确有复用、耗时无明显回退、显存增量低于 16 MiB、页面无控制台错误。

### 实测读数

2026-12-11，Windows + headless Chrome（真实 WebGPU），NVIDIA Ampere；参数
`buffers=8 textures=8 bufferSize=4096 textureSize=64 cycles=200 warmup=15`：

| 指标 | 池化关闭 | 池化开启 | 变化 |
|---|---|---|---|
| Buffer 真实分配次数 | 1600 | **0** | −100% |
| Texture 真实分配次数 | 1600 | **0** | −100% |
| 复用次数（buffer / texture） | 0 / 0 | **1600 / 1600** | — |
| 每轮耗时均值 | 0.726 ms | **0.621 ms** | −14.6% |
| 每轮耗时中位数 / p95 | 0.700 / 1.100 ms | 0.599 / 0.800 ms | 下降 |
| 运行结束显存 | 0 KiB | 160.0 KiB | +160 KiB（闲置驻留） |
| JS 堆（结束） | — | — | 波动大（GC 时机影响），不作判据 |

口径说明：每轮耗时只包住同步的「创建 + 上传 + 销毁 + 推进池帧」，不含浏览器 yield；
显存取 `getGPUDeviceStats().totalMemory`；池化开启时闲置资源仍驻留，因此结束时显存更高是
预期行为，也是默认建议要约束的部分。

### 是否默认开启

`recommendPoolDefault(comparison, thresholds?)` 在三条同时满足时给出「建议默认开启」：
分配次数下降达到门槛（默认 50%）、平均耗时回退不超过 5%、结束时多驻留显存不超过 16 MiB。
上述 churn 负载下三条均满足，结论为**该负载下建议默认开启**；但**引擎库级默认仍为 opt-in**
（`setGpuBufferPoolEnabled()` / `setGpuTexturePoolEnabled()` 默认关闭）——池化会改变显存驻留与
销毁时机，应由应用按实际负载决定是否开启，而不是在库内一刀切。阈值可用 `PoolDefaultThresholds`
覆盖，便于不同场景重估。

### 典型场景接入

真实渲染场景的接入参考是验证页 `packages/feng3d/examples/src/base/PoolVerify.html?pool=1`
（立方体 + 相机 + `TextureMaterial` 的普通场景，每 30 帧换一次同规格纹理并归还旧纹理）。
开关即上面两个函数，参数按场景 churn 周期调整——验证页把 `releaseDelayFrames` 放宽到 64，
让切走的纹理活到下一次切回时真正命中复用。`e2e/poolVerify.spec.ts` 在真机上断言「静止画面
开 / 关逐像素一致」「换装 churn 确实复用」「画面跟随当前纹理」。应用侧只需在初始化阶段调用：

```ts
// 按实际负载显式 opt-in；参数依次为 maxIdleTotal / releaseDelayFrames / maxIdlePerKey / maxIdleBytes
setGpuBufferPoolEnabled(true, 32, 64, 8, 16 * 1024 * 1024);
setGpuTexturePoolEnabled(true, 16, 64, 8, 64 * 1024 * 1024);
```

## 阶段 3：字节预算与估算精度

### 动机

阶段 2 的容量只按条数控制，一张 2048×2048 的 rgba8 纹理（16 MiB）和一个 16 B 的 uniform
buffer 在池里同权。显存压力主要来自大纹理，条数上限既可能过早淘汰小 buffer、也可能让
大纹理堆到不可控的总量。阶段 3 增加 `maxIdleBytes`：按**估算字节**设每 device 的预算，
与条数上限同时生效、取先到者，淘汰仍是「最旧优先」。

```ts
const pool = createResourcePool<GPUTexture>({
    maxIdlePerKey: 4,
    maxIdleTotal: 16,
    maxIdleBytes: 64 * 1024 * 1024, // 每 device 最多驻留 64 MiB（估算值）
    estimateSize: (gpuTexture) => estimateGpuTexturePoolBytes({
        width: gpuTexture.width,
        height: gpuTexture.height,
        depthOrArrayLayers: gpuTexture.depthOrArrayLayers,
        sampleCount: gpuTexture.sampleCount,
        mipLevelCount: gpuTexture.mipLevelCount,
        bytesPerPixel: Texture.getTextureBytesPerPixel(gpuTexture.format) ?? 0,
    }),
});
```

`Texture.getTextureBytesPerPixel()` 对压缩格式返回 `undefined`。池不会自己去猜格式，
`estimateSize` 由调用方提供，因此引擎现有的两个接入点各自知道怎么算：

- `setGpuBufferPoolEnabled()` 用 `GPUBuffer.size`（精确字节数，WebGPU 已按 4 字节对齐）；
- `setGpuTexturePoolEnabled()` 用 `WGPUTexture._gpuTextureBytes()`，即下面的
  `estimateGpuTexturePoolBytes()`。

### 纹理估算公式与精度

`estimateGpuTexturePoolBytes({ width, height, depthOrArrayLayers, sampleCount, mipLevelCount, bytesPerPixel })`
返回：

```text
width × height × depthOrArrayLayers × sampleCount × bytesPerPixel × mipFactor
```

其中 `mipFactor` 在单 mip 时为 1，多 mip 时取 4/3。这是**逻辑字节下界**，不是设备真实
驻留。已知偏差来源与量级：

| 偏差来源 | 估算值 | 实际值 | 误差量级 |
|---|---|---|---|
| 未压缩格式、单 mip、行宽已对齐 | 尺寸 × 格式字节数 | 逻辑字节数 | 逻辑口径精确（如 512×512 rgba8 = 1 MiB） |
| 每行 256 字节对齐（`bytesPerRow`） | 按 `width × bytesPerPixel` 计 | 每行向上对齐到 256 B | 窄纹理最坏：3 px 宽 rgba8 逻辑 12 B/行 → 物理 256 B/行，约 **21.3 倍**低估；行宽恰为 256 整数倍（如 64 px rgba8、512 px rgba8）时无此项误差 |
| 多 mip 用 4/3 近似 | `4/3 ×` 基础级 | 精确级数和 | 2 级高估 **6.7%**（1.25 → 1.333）、3 级高估 **1.6%**、4 级 0.4%、≥8 级 <0.1%；级数越多越接近 4/3 |
| 压缩格式（bc / etc2 / eac / astc） | `bytesPerPixel = 0` → 估算 0 | 真实压缩块占用 | **100% 低估**（完全不计字节，池仍按条数管理） |
| tiling / 驱动内部对齐 / 元数据 | 未计 | 实际显存 | 依实现而定，通常为额外上界 |
| `depthOrArrayLayers` / `sampleCount` | 显式乘入 | 乘入 | 无偏差（默认 1） |

**结论与用法**：预算应按逻辑下界设置并留出对齐余量；把 `maxIdleBytes` 当作「引擎口径的
显存上限」会偏乐观，尤其对压缩纹理与窄纹理。需要精确显存时应读
`getGPUDeviceStats().totalMemory`（同样按这套估算口径累计），而不是假设预算等于实测。

### 统计

阶段 3 在 `ResourcePoolStats` 上补 `idleBytes` / `releasedBytes` / `reusedBytes` /
`destroyedBytes` / `peakIdleBytes` 五个字节读数，语义见上文「统计」表；不变式
`releasedBytes = reusedBytes + destroyedBytes + idleBytes` 对所有路径成立。`getGpu*PoolStats()`
在池未开启时返回全 0，不会残留上一轮的字节计数。

### 真机验证（大纹理 + 小 buffer 混合）

`PoolBenchmark.html` 在阶段 3 追加混合场景：条数上限放大到 1024（不生效），只让
`maxIdleBytes` 约束。2026-12-11，Windows + headless Chrome（真实 WebGPU），
NVIDIA Ampere；**32 条 4 KiB buffer（128 KiB，预算 64 KiB）+ 4 张 512² rgba8 纹理
（各 1 MiB、共 4 MiB，预算 2 MiB），12 轮 + 2 轮预热**：

| 指标 | Buffer（4 KiB/条） | Texture（1 MiB/张） |
|---|---|---|
| 字节预算 | 64 KiB | 2 MiB |
| 稳态池内字节 | **64 KiB（16 条）** | **2 MiB（2 张）** |
| 稳态每轮真实新建 | **16 条**（32 − 16） | **2 张**（4 − 2） |
| 12 轮复用次数 / 字节 | 208 / 832 KiB | 26 / 26 MiB |
| 12 轮淘汰次数 / 字节 | 224 / 896 KiB | 28 / 28 MiB |
| 池内字节峰值 | 64 KiB（=预算） | 2 MiB（=预算） |

结论：字节预算把「条数远未到上限」的驻留量精确挡在预算线上，稳态每轮只需补足
预算装不下的部分；同一页面的阶段 2 主场景复跑仍为真实分配 1600+1600 → 0+0、
每轮均值 0.812 → 0.685 ms（−15.7%）。e2e `e2e/poolBenchmark.spec.ts` 现在同时断言
每轮池内字节不超过预算、稳态新建条数（16 / 2）、淘汰字节与复用均 > 0。
结构化结果在 `window.__mixedResult`；本地运行会输出 `POOL_MIXED_RESULT=...`。

### 覆盖

`packages/webgpu/test/ResourcePool.spec.ts` 用 mock device / 假资源覆盖：跨键字节淘汰、
条数与字节「先到者」、单资源超预算不入池、估算值非法兜底、字节预算为 0、超时与 `clear`
记账、统计不变式；`estimateGpuTexturePoolBytes` 另测多 mip 误差、压缩格式与行对齐偏差边界。
`WGPUBufferPool.spec.ts` / `WGPUTexturePool.spec.ts` 各有一条接入测试，验证真实创建路径按
`GPUBuffer.size` 与纹理尺寸估算（而不是恒 0）记账。

## 限制

- 不探测 GPU 是否仍在使用资源。调用方必须在数据侧对象 dispose、且命令编码引用结束后归还。
- 不跨 device 复用；不同 device 的规格、能力与资源生命周期彼此隔离。
- 帧钟是“提交帧”而非墙钟；没有提交时不会自动老化。
- key 不包含 label 和内容。Buffer 只有在初始数据完整覆盖时才接入复用；Texture 只在 sources
  完整覆盖整张 mip 0 时才接入复用。
- 当前没有碎片整理、优先级保留或跨池 quota。容量已按「条数 + 估算字节」双维度控制，
  但字节是**逻辑下界估算**（见阶段 3 的精度表），不等于设备真实驻留；预算应留对齐余量。
- 本阶段不实现 issue #89；池的 `onDestroy` 可与 #89 的 deferred release 配合，但两者职责分开。
- 单元测试只使用 mock device 验证 CPU 侧语义。真实 GPU 的分配收益、显存与画面正确性由阶段 2
  的基准页 / 验证页与阶段 3 的混合字节预算场景覆盖，但**仍只在单卡、有限负载上实测**；
  其他资源规格、纹理尺寸与设备需按场景重跑基准，默认建议与字节预算的阈值也应据此重估。
