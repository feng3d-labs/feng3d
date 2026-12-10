/**
 * GPU 资源池（issue #98；架构文档 §2.3「五项新增能力」的 Resource Pool）。
 *
 * ## 解决的问题
 * 高频换装（纹理 / 几何 / uniform 切换）会反复创建与销毁 GPU 对象：销毁是一次真正的
 * `GPUBuffer.destroy()`，下一次创建又要 `createBuffer()` 重新分配。churn 量级下这就是
 * 分配抖动的来源。池把「已不再被数据侧引用的 GPU 对象」按规格暂留，供下一个同规格请求复用。
 *
 * ## 随帧生命周期
 * 归还进池的对象先保留 `releaseDelayFrames` 帧供复用，池时钟由 `advanceFrame()` 推进；
 * 达到延迟帧数后在随帧回收中真正销毁。容量淘汰与显式 clear 仍会立即销毁。
 *
 * ## 与 issue #89（deferred release）的关系
 * 本池只负责「何时不再值得保留」。#89 负责「必须销毁时，命令缓冲是否已经提交」；
 * 接入现有 `runSubmit` 时应在 `queue.submit()` 与 `flushDeferredReleases()` 之后推进池时钟。
 * 阶段 1 不替代 #89，也不改变其引用计数语义。
 *
 * ## 时机前提（调用方责任）
 * 复用时的新数据一律经 `queue.writeBuffer` / 复制命令写入。WebGPU 队列模型保证写入排在
 * **已提交**命令之后，不会篡改上一帧命令读到的数据。调用方必须保证「归还者已不再被待提交
 * 命令引用」——归还应发生在数据侧对象 dispose 时。
 */

/** 可入池的 GPU 资源：容量淘汰与 clear 时需要真正释放 */
export interface PoolableResource
{
    destroy(): void;
}

/** 池化读数（每个 device 一份的只读快照） */
export interface ResourcePoolStats
{
    /** acquire 在池中找到同规格闲置资源的次数 */
    readonly hits: number;
    /** acquire 在池中未找到同规格闲置资源的次数 */
    readonly misses: number;
    /** 由注入工厂真正创建资源的次数 */
    readonly creates: number;
    /** 命中闲置资源并复用的次数 */
    readonly reused: number;
    /** 归还入池的次数 */
    readonly released: number;
    /** 达到延迟帧数后由随帧回收销毁的次数 */
    readonly expired: number;
    /** 真正销毁的次数（容量淘汰 + clear 清空） */
    readonly destroyed: number;
    /** 当前闲置（池中）资源数 */
    readonly idle: number;
}

/** 池配置 */
export interface ResourcePoolOptions<T extends PoolableResource>
{
    /** 池空时创建资源；提供后可直接使用 acquire，否则使用 tryAcquire/take 并自行创建 */
    readonly create?: (device: GPUDevice, key: string) => T;
    /** 单个规格键最多保留的闲置资源数（默认 4）；置 0 等价于关闭池化 */
    readonly maxIdlePerKey?: number;
    /** 单个 device 最多保留的闲置资源数（默认 32）；置 0 等价于关闭池化 */
    readonly maxIdleTotal?: number;
    /** 归还后保留多少帧供复用（默认 2）；达到该帧数后下一次 advanceFrame 真正销毁 */
    readonly releaseDelayFrames?: number;
    /** 真正销毁资源时的回调（缺省调用 `resource.destroy()`）；用于同步显存统计等副作用 */
    readonly onDestroy?: (device: GPUDevice, resource: T) => void;
}

/** GPU 资源池 */
export interface ResourcePool<T extends PoolableResource>
{
    /**
     * 取同规格闲置资源；池空时调用注入的 create。
     * 未注入 create 时池空会抛错，调用方应改用 tryAcquire 并自行创建。
     */
    acquire(device: GPUDevice, key: string): T;
    /** 尝试取同规格闲置资源，池空返回 undefined（不负责创建） */
    tryAcquire(device: GPUDevice, key: string): T | undefined;
    /** 取同规格闲置资源；池空返回 undefined（不负责创建，创建策略由调用方决定） */
    take(device: GPUDevice, key: string): T | undefined;
    /** 归还闲置资源；超出容量时按「最旧优先」真正销毁 */
    release(device: GPUDevice, key: string, resource: T): void;
    /** 归还闲置资源；与 release 等价，保留给已有调用方 */
    put(device: GPUDevice, key: string, resource: T): void;
    /** 调用方自行创建资源后记录一次 creates 计数 */
    recordCreate(device: GPUDevice): void;
    /** 推进该 device 的池时钟，并销毁已超过 releaseDelayFrames 的闲置资源 */
    advanceFrame(device: GPUDevice): void;
    /** 销毁该 device 的全部闲置资源 */
    clear(device: GPUDevice): void;
    /** 读数快照（未使用过的 device 返回全 0） */
    getStats(device: GPUDevice): ResourcePoolStats;
}

/** 闲置资源及其归还时的池帧号 */
interface IdleResource<T extends PoolableResource>
{
    readonly resource: T;
    readonly releasedAtFrame: number;
}

/** 每个 device 的池状态 */
interface DevicePoolState<T extends PoolableResource>
{
    /** 规格键 → 闲置资源（数组尾部最新，头部最旧） */
    readonly buckets: Map<string, IdleResource<T>[]>;
    /** 该 device 独立的池时钟 */
    frame: number;
    hits: number;
    misses: number;
    creates: number;
    reused: number;
    released: number;
    expired: number;
    destroyed: number;
    idle: number;
}

const EMPTY_RESOURCE_POOL_STATS: ResourcePoolStats = {
    hits: 0,
    misses: 0,
    creates: 0,
    reused: 0,
    released: 0,
    expired: 0,
    destroyed: 0,
    idle: 0,
};

/** GPU 缓冲区池键描述（用途固定为 buffer） */
export interface GpuBufferPoolKey
{
    readonly size: number;
    readonly usage: number;
}

/** GPU 纹理池键描述（用途固定为 texture） */
export interface GpuTexturePoolKey
{
    readonly size: GPUExtent3DStrict;
    readonly format: string;
    readonly usage: number;
    readonly dimension?: string;
    readonly mipLevelCount?: number;
    readonly sampleCount?: number;
    readonly viewFormats?: Iterable<string>;
}

/**
 * 生成 GPU 缓冲区池键：资源用途 + 字节尺寸 + WebGPU usage 位标志。
 * usage 必须包含在键内，否则 vertex / uniform / storage 等不同用途会互相串用。
 */
export function createGpuBufferPoolKey(descriptor: GpuBufferPoolKey): string
{
    return `buffer|${descriptor.size}|${descriptor.usage}`;
}

/**
 * 生成 GPU 纹理池键：资源用途 + 三维尺寸 + 格式 + usage，并纳入维度、mip、
 * 采样数与 viewFormats。viewFormats 排序后写入，声明顺序不同但规格相同的纹理可复用。
 */
export function createGpuTexturePoolKey(descriptor: GpuTexturePoolKey): string
{
    const size = descriptor.size;
    const isObjectSize = !Array.isArray(size) && 'width' in size;
    const extent = isObjectSize ? null : Array.from(size);
    const width = isObjectSize ? size.width : extent![0];
    const height = isObjectSize ? (size.height ?? 1) : (extent![1] ?? 1);
    const depthOrArrayLayers = isObjectSize ? (size.depthOrArrayLayers ?? 1) : (extent![2] ?? 1);
    const viewFormats = descriptor.viewFormats ? [...descriptor.viewFormats].sort().join(',') : '';

    return [
        'texture',
        `${width}x${height}x${depthOrArrayLayers}`,
        descriptor.format,
        descriptor.usage,
        descriptor.dimension ?? '2d',
        descriptor.mipLevelCount ?? 1,
        descriptor.sampleCount ?? 1,
        viewFormats,
    ].join('|');
}

/**
 * 创建 GPU 资源池。
 *
 * 每个 device 一份状态（WeakMap：device 回收后池状态随之释放，不延长 device 生命周期）。
 * 容量按「单键 + 单 device」两级控制，淘汰顺序为最旧优先（近似 LRU——只有入池时间，
 * 没有命中时间；命中即出池，所以闲置项的存在时长就是它的年龄）。
 *
 * @param options 池配置
 */
export function createResourcePool<T extends PoolableResource>(options?: ResourcePoolOptions<T>): ResourcePool<T>
{
    const maxIdlePerKey = Math.max(0, options?.maxIdlePerKey ?? 4);
    const maxIdleTotal = Math.max(0, options?.maxIdleTotal ?? 32);
    const releaseDelayFrames = Math.max(0, options?.releaseDelayFrames ?? 2);

    let states: WeakMap<GPUDevice, DevicePoolState<T>> | null = null;

    /** 取 states 缓存（首次使用时创建；R2 零模块级副作用，issue #88） */
    function getStates(): WeakMap<GPUDevice, DevicePoolState<T>>
    {
        if (!states) states = new WeakMap();

        return states;
    }

    function getState(device: GPUDevice): DevicePoolState<T>
    {
        let state = getStates().get(device);

        if (!state)
        {
            state = {
                buckets: new Map(),
                frame: 0,
                hits: 0,
                misses: 0,
                creates: 0,
                reused: 0,
                released: 0,
                expired: 0,
                destroyed: 0,
                idle: 0,
            };
            getStates().set(device, state);
        }

        return state;
    }

    function destroyResource(device: GPUDevice, resource: T): void
    {
        if (options?.onDestroy)
        {
            options.onDestroy(device, resource);
        }
        else
        {
            resource.destroy();
        }
    }

    /** 从最旧的桶头淘汰一个闲置资源；没有可淘汰项时返回 false */
    function evictOldest(device: GPUDevice, state: DevicePoolState<T>): boolean
    {
        for (const [key, items] of state.buckets)
        {
            if (items.length === 0) continue;

            const oldest = items.shift()!;

            destroyResource(device, oldest.resource);
            state.idle--;
            state.destroyed++;
            if (items.length === 0) state.buckets.delete(key);

            return true;
        }

        return false;
    }

    function takeResource(device: GPUDevice, key: string, state: DevicePoolState<T>): T | undefined
    {
        const items = state.buckets.get(key);

        if (!items || items.length === 0)
        {
            state.misses++;

            return undefined;
        }

        const resource = items.pop()!.resource;

        if (items.length === 0) state.buckets.delete(key);
        state.idle--;
        state.hits++;
        state.reused++;

        return resource;
    }

    function releaseResource(device: GPUDevice, key: string, resource: T, state: DevicePoolState<T>): void
    {
        state.released++;

        // 容量为 0 或零帧延迟 = 关闭驻留：立即真正释放，行为等同于「不池化」
        if (maxIdlePerKey === 0 || maxIdleTotal === 0 || releaseDelayFrames === 0)
        {
            destroyResource(device, resource);
            state.destroyed++;

            return;
        }

        let items = state.buckets.get(key);

        if (!items)
        {
            items = [];
            state.buckets.set(key, items);
        }

        // 单键容量：先淘汰最旧，再入池
        while (items.length >= maxIdlePerKey)
        {
            const oldest = items.shift()!;

            destroyResource(device, oldest.resource);
            state.idle--;
            state.destroyed++;
        }

        // 单 device 总容量：跨键淘汰最旧
        while (state.idle >= maxIdleTotal && evictOldest(device, state))
        {
            // 淘汰到有空位为止
        }

        items.push({ resource, releasedAtFrame: state.frame });
        state.idle++;
    }

    return {
        acquire(device, key)
        {
            const state = getState(device);
            const reused = takeResource(device, key, state);

            if (reused) return reused;

            if (!options?.create)
            {
                throw new Error('资源池未注入 create，池空时请使用 tryAcquire() 并自行创建资源');
            }

            const resource = options.create(device, key);

            state.creates++;

            return resource;
        },
        tryAcquire(device, key)
        {
            return takeResource(device, key, getState(device));
        },
        take(device, key)
        {
            return takeResource(device, key, getState(device));
        },
        release(device, key, resource)
        {
            releaseResource(device, key, resource, getState(device));
        },
        put(device, key, resource)
        {
            releaseResource(device, key, resource, getState(device));
        },
        recordCreate(device)
        {
            getState(device).creates++;
        },
        advanceFrame(device)
        {
            const state = getStates().get(device);

            if (!state) return;

            state.frame++;

            for (const [key, items] of state.buckets)
            {
                let kept = 0;

                for (let i = 0; i < items.length; i++)
                {
                    const item = items[i];

                    if (state.frame - item.releasedAtFrame >= releaseDelayFrames)
                    {
                        destroyResource(device, item.resource);
                        state.idle--;
                        state.expired++;
                        state.destroyed++;
                    }
                    else
                    {
                        items[kept++] = item;
                    }
                }

                items.length = kept;
                if (items.length === 0) state.buckets.delete(key);
            }
        },
        clear(device)
        {
            const state = getState(device);

            for (const [key, items] of state.buckets)
            {
                for (const item of items)
                {
                    destroyResource(device, item.resource);
                    state.destroyed++;
                }
                state.buckets.delete(key);
            }
            state.idle = 0;
        },
        getStats(device)
        {
            const state = getStates().get(device);

            if (!state) return EMPTY_RESOURCE_POOL_STATS;

            return {
                hits: state.hits,
                misses: state.misses,
                creates: state.creates,
                reused: state.reused,
                released: state.released,
                expired: state.expired,
                destroyed: state.destroyed,
                idle: state.idle,
            };
        },
    };
}
