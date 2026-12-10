# GPU Resource Pool（阶段 1）

本文记录 issue #98 阶段 1 的 Buffer / Texture 池基础设施。目标是在高频换装、粒子与几何
churn 中，按 GPU 资源规格复用已经分配好的 `GPUBuffer` / `GPUTexture`，把重复的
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
- 任一容量为 0 等价于关闭驻留，`release` 立即销毁。
- 容量满时先淘汰最旧项，因此闲置项同时受单 key 与总容量约束。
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
setGpuBufferPoolEnabled(true, 32, 2, 4);
setGpuTexturePoolEnabled(true, 16, 2, 4);
```

后三个参数依次为 `maxIdleTotal`、`releaseDelayFrames`、`maxIdlePerKey`。未启用时
`getGpuBufferPoolStats()` / `getGpuTexturePoolStats()` 返回全 0 快照。

阶段 2 应以 benchmark 和真实 GPU 画面验证决定是否默认开启，而不是在基础设施落地时
直接改变现有创建语义。可观测入口仍是上述 `getGpu*PoolStats()` 与示例页的 churn 场景。

## 限制

- 不探测 GPU 是否仍在使用资源。调用方必须在数据侧对象 dispose、且命令编码引用结束后归还。
- 不跨 device 复用；不同 device 的规格、能力与资源生命周期彼此隔离。
- 帧钟是“提交帧”而非墙钟；没有提交时不会自动老化。
- key 不包含 label 和内容。Buffer 只有在初始数据完整覆盖时才接入复用；Texture 只在 sources
  完整覆盖整张 mip 0 时才接入复用。
- 当前没有碎片整理、优先级保留、按显存字节限额或跨池 quota。容量按资源条数控制。
- 本阶段不实现 issue #89；池的 `onDestroy` 可与 #89 的 deferred release 配合，但两者职责分开。
- 单元测试只使用 mock device 验证 CPU 侧语义；真实 GPU 的分配收益、显存曲线与画面正确性
  仍需 benchmark / 真机验收。
