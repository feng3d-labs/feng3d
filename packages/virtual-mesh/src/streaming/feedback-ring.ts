/**
 * GPU feedback ring 编解码与确定性 mock/readback 驱动（#1059）。
 *
 * 协议：环形槽位存 `pageId + 1`（0 = 空槽），GPU feedback compute pass 每帧在 reset 阶段清零后
 * 由选中的簇写入（`feedback.ts`）；CPU 异步回读（每 N 帧）解码为去重 pageId 列表驱动页池驻留/淘汰。
 * 当真实 GPU 回读不可用（无反馈着色器/测试环境）时，可用本文件的 mock ring 以确定性方式模拟
 * 「按帧写入 → 异步回读 → 溢出截断」行为；两者共用 `encodeFeedbackRing` / `decodeFeedbackRing`。
 */
export interface FeedbackRingEncodeResult
{
    readonly ring: Uint32Array;
    readonly entries: number;
    readonly truncated: number;
}

/** 把 touched 页列表编码为 GPU ring 内容（槽位值 = pageId+1，超容量截断）。 */
export function encodeFeedbackRing(touches: readonly number[], ringSize: number): FeedbackRingEncodeResult
{
    const size = Math.max(1, Math.floor(ringSize));
    const ring = new Uint32Array(size);
    let entries = 0;
    let truncated = 0;

    for (let i = 0; i < touches.length; i++)
    {
        const page = touches[i];

        if (!Number.isInteger(page) || page < 0) continue;
        if (entries >= size)
        {
            truncated++;

            continue;
        }
        ring[entries++] = page + 1;
    }

    return { ring, entries, truncated };
}

/** 解码 GPU ring（忽略 0 空槽，去重保序；可选总页数校验）。 */
export function decodeFeedbackRing(ring: ArrayLike<number>, totalPages?: number): number[]
{
    const seen = new Set<number>();
    const out: number[] = [];

    for (let i = 0; i < ring.length; i++)
    {
        const value = ring[i] >>> 0;

        if (value === 0) continue;
        const page = value - 1;

        if (totalPages !== undefined && page >= totalPages) continue;
        if (seen.has(page)) continue;
        seen.add(page);
        out.push(page);
    }

    return out;
}

/** 回读结果（#1059 Phase C：ring + 可选原子计数，用于检测截断/自适应扩容）。 */
export interface FeedbackRingReadback
{
    readonly ring: Uint32Array;
    /** 本帧尝试写入的条目总数（feedbackCount 原子计数；> 有效 ring 容量即发生截断） */
    readonly count?: number;
}

export interface FeedbackRingPolicyOptions
{
    /** 资产总簇数（场景规模） */
    readonly totalClusters: number;
    /** 显式 ring 槽位数（提供时为固定模式，保持既有语义） */
    readonly requestedSize?: number;
    /** 缺省自适应：未提供 requestedSize 时启用（默认 true） */
    readonly adaptive?: boolean;
    /** 自适应下限（默认 min(2048, max(64, totalClusters))） */
    readonly minSize?: number;
    /** 自适应上限（默认 65536，向下取整到 64 的倍数） */
    readonly maxSize?: number;
    /** 初始容量占 totalClusters 的比例（默认 0.125，向上取 2 的幂） */
    readonly sceneRatio?: number;
}

export interface FeedbackRingPolicy
{
    readonly mode: 'fixed' | 'adaptive';
    readonly initialSize: number;
    /** 着色器/缓冲区容量（自适应模式为可扩容上限，显式固定模式等于 requestedSize） */
    readonly capacity: number;
    readonly minSize: number;
    readonly maxSize: number;
    readonly sceneRatio: number;
    readonly reason: string;
}

function nextPowerOfTwo(value: number): number
{
    const n = Math.max(1, Math.ceil(value));
    let p = 1;

    while (p < n) p *= 2;

    return p;
}

function clampSize(value: number, min: number, max: number): number
{
    return Math.max(min, Math.min(max, Math.floor(value)));
}

/**
 * 计算 feedback ring 容量策略（#1059 Phase C）：
 * - 显式 `feedbackRingSize`：固定容量（兼容 Phase A/B 行为，不自动扩容）；
 * - 缺省自适应：初始容量按场景规模 `nextPow2(totalClusters * sceneRatio)` 并夹在
 *   `[minSize, maxSize]`；着色器/缓冲区容量取 `min(maxSize, nextPow2(totalClusters))`
 *   （保证最大选中簇数 = totalClusters 时也不超过上限），运行期可据 `feedbackCount`
 *   扩容到容量上限。
 */
export function computeFeedbackRingPolicy(options: FeedbackRingPolicyOptions): FeedbackRingPolicy
{
    const totalClusters = Math.max(1, Math.floor(options.totalClusters || 1));

    if (options.requestedSize !== undefined)
    {
        if (!Number.isFinite(options.requestedSize) || options.requestedSize < 1)
        {
            throw new Error(`feedbackRingSize 非法：${options.requestedSize}`);
        }
        const size = Math.floor(options.requestedSize);

        return {
            mode: 'fixed',
            initialSize: size,
            capacity: size,
            minSize: size,
            maxSize: size,
            sceneRatio: 0,
            reason: `explicit:${size}`,
        };
    }
    if (options.adaptive === false)
    {
        const size = Math.max(1, Math.floor(Math.min(2048, Math.max(64, totalClusters))));

        return {
            mode: 'fixed',
            initialSize: size,
            capacity: size,
            minSize: size,
            maxSize: size,
            sceneRatio: 0,
            reason: `legacy-default:${size}`,
        };
    }
    const requestedMax = Math.floor(options.maxSize ?? 65536);
    const maxSize = Math.max(64, Math.floor(Math.max(64, requestedMax) / 64) * 64);
    const defaultMin = Math.min(2048, Math.max(64, totalClusters));
    const minSize = clampSize(options.minSize ?? defaultMin, 1, maxSize);
    const sceneRatio = Math.max(0.001, Math.min(1, options.sceneRatio ?? 0.125));
    const desiredInitial = nextPowerOfTwo(Math.max(1, Math.ceil(totalClusters * sceneRatio)));
    const initialSize = clampSize(Math.max(desiredInitial, minSize), minSize, maxSize);
    const sceneCapacity = nextPowerOfTwo(Math.min(totalClusters, maxSize));
    const capacity = clampSize(Math.max(initialSize, Math.min(sceneCapacity, maxSize)), initialSize, maxSize);

    return {
        mode: 'adaptive',
        initialSize,
        capacity,
        minSize,
        maxSize,
        sceneRatio,
        reason: `scene-scale:clusters=${totalClusters},ratio=${sceneRatio}`,
    };
}

/**
 * 根据 `feedbackCount` 计算扩容后的有效 ring 槽位数（不改变着色器容量上限）。
 * 未截断返回当前值；截断时至少翻倍，必要时按 count 向上取 2 的幂，并夹在容量上限。
 */
export function growFeedbackRingSize(currentSize: number, feedbackCount: number, capacity: number): number
{
    const current = Math.max(1, Math.floor(currentSize));
    const cap = Math.max(current, Math.floor(capacity));

    if (!Number.isFinite(feedbackCount) || feedbackCount <= current) return current;
    const byCount = nextPowerOfTwo(feedbackCount);
    const doubled = Math.min(cap, current * 2);

    return Math.max(current, Math.min(cap, Math.max(byCount, doubled)));
}

export interface FeedbackRingReadResult
{
    readonly frame: number;
    readonly touches: readonly number[];
    readonly entries: number;
    readonly truncated: boolean;
    readonly empty: boolean;
    readonly readMs: number;
}

export interface FeedbackRingMockOptions
{
    readonly ringSize?: number;
    /** 模拟异步回读延迟（ms，默认 0 → 微任务） */
    readonly readLatencyMs?: number;
    /** 总页数（解码时过滤越界值） */
    readonly totalPages?: number;
}

export interface FeedbackRingMockStats
{
    readonly frames: number;
    readonly reads: number;
    readonly emptyReads: number;
    readonly entriesWritten: number;
    readonly truncatedFrames: number;
    readonly droppedFrames: number;
    readonly duplicatesDropped: number;
    readonly lastReadTouches: number;
}

export interface FeedbackRingMock
{
    /** 模拟 GPU 在某帧写入 ring（覆盖上一帧未读内容；未读帧记 droppedFrames） */
    readonly writeFrame: (touches: readonly number[]) => void;
    /** 异步回读最近一帧 ring（无新帧返回 empty） */
    readonly readAsync: () => Promise<FeedbackRingReadResult>;
    /** 取最近一帧 ring 原始内容（调试/测试） */
    readonly lastRing: () => Uint32Array;
    readonly stats: () => FeedbackRingMockStats;
}

export function createFeedbackRingMock(options: FeedbackRingMockOptions = {}): FeedbackRingMock
{
    const ringSize = Math.max(1, Math.floor(options.ringSize ?? 64));
    const totalPages = options.totalPages;
    const latencyMs = Math.max(0, options.readLatencyMs ?? 0);
    let lastRing: Uint32Array = new Uint32Array(ringSize);
    let lastEntries = 0;
    let lastTruncated = false;
    let frame = 0;
    let pendingFrame = false;
    let reads = 0;
    let emptyReads = 0;
    let entriesWritten = 0;
    let truncatedFrames = 0;
    let droppedFrames = 0;
    let duplicatesDropped = 0;
    let lastReadTouches = 0;

    return {
        writeFrame: (touches: readonly number[]) =>
        {
            frame++;
            if (pendingFrame) droppedFrames++;
            const encoded = encodeFeedbackRing(touches, ringSize);

            lastRing = encoded.ring;
            lastEntries = encoded.entries;
            lastTruncated = encoded.truncated > 0;
            pendingFrame = true;
            entriesWritten += encoded.entries;
            if (encoded.truncated > 0) truncatedFrames++;
            // 统计去重前的重复条目（便于验收断言）
            const decoded = decodeFeedbackRing(lastRing, totalPages);

            duplicatesDropped += encoded.entries - decoded.length;
        },
        readAsync: async (): Promise<FeedbackRingReadResult> =>
        {
            const t0 = performance.now();

            if (latencyMs > 0) await new Promise<void>((resolve) => setTimeout(resolve, latencyMs));
            reads++;
            if (!pendingFrame)
            {
                emptyReads++;

                return { frame, touches: [], entries: 0, truncated: false, empty: true, readMs: performance.now() - t0 };
            }
            const snapshot = lastRing.slice();
            const entries = lastEntries;
            const truncated = lastTruncated;
            const frameAtWrite = frame;
            const touches = decodeFeedbackRing(snapshot, totalPages);

            pendingFrame = false;
            lastReadTouches = touches.length;

            return { frame: frameAtWrite, touches, entries, truncated, empty: touches.length === 0, readMs: performance.now() - t0 };
        },
        lastRing: () => lastRing.slice(),
        stats: () => ({
            frames: frame,
            reads,
            emptyReads,
            entriesWritten,
            truncatedFrames,
            droppedFrames,
            duplicatesDropped,
            lastReadTouches,
        }),
    };
}
