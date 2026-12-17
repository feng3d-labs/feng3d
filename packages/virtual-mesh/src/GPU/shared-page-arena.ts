/**
 * 共享 4 KB 块 arena 分配器（#1059 Phase B）：跨资产/跨实例统一显存页池的最小可复用分配核心。
 *
 * - 块大小默认 4096 B；每次按 `ceil(byteLength / blockBytes)` 申请**连续块区间**（页载荷 + 页解包渲染数据
 *   合并为一次分配），空闲时归还并**向后/向前合并**相邻空闲段（coalesce），降低碎片；
 * - 确定性 best-fit 分配（选能容纳的最小空闲段，同尺寸按起始块最小）；分配/释放全用块号，不依赖 GPU API，
 *   可在 Node 单测/基准中确定性验证；运行时可用于映射统一 GPU buffer 的 4 KB 块（GPU 装配留 Phase C）；
 * - 记录分配/释放/失败/峰值/最大空闲段/碎片率统计，提供 `canAllocate` 供页池做 LRU 淘汰规划。
 */
export interface SharedPageArenaOptions
{
    /** 总预算字节（默认 8 MiB） */
    readonly memoryBudgetBytes?: number;
    /** 块大小字节（默认 4096） */
    readonly blockBytes?: number;
}

export interface SharedArenaAllocation
{
    readonly blockStart: number;
    readonly blockCount: number;
    readonly byteOffset: number;
    readonly byteLength: number;
}

export interface SharedPageArenaStats
{
    readonly blockBytes: number;
    readonly budgetBytes: number;
    readonly totalBlocks: number;
    readonly usedBlocks: number;
    readonly freeBlocks: number;
    readonly usedBytes: number;
    readonly allocations: number;
    readonly frees: number;
    readonly failedAllocations: number;
    readonly coalesces: number;
    readonly peakUsedBlocks: number;
    readonly largestFreeRunBlocks: number;
    /** 碎片率：1 - 最大空闲段 / 总空闲块（0 = 无碎片或无空闲） */
    readonly fragmentation: number;
}

export interface SharedPageArena
{
    readonly blockBytes: number;
    readonly budgetBytes: number;
    readonly totalBlocks: number;
    readonly blocksFor: (byteLength: number) => number;
    readonly canAllocate: (byteLength: number) => boolean;
    readonly allocate: (byteLength: number) => SharedArenaAllocation | null;
    readonly free: (blockStart: number, blockCount: number) => boolean;
    readonly stats: () => SharedPageArenaStats;
    readonly reset: () => void;
}

interface FreeRun
{
    start: number;
    count: number;
}

export function createSharedPageArena(options: SharedPageArenaOptions = {}): SharedPageArena
{
    const blockBytes = Math.floor(options.blockBytes ?? 4096);
    const budgetBytes = Math.floor(options.memoryBudgetBytes ?? 8 * 1024 * 1024);

    if (!Number.isFinite(blockBytes) || blockBytes <= 0)
    {
        throw new Error(`共享页 arena blockBytes 非法：${options.blockBytes}`);
    }
    if (!Number.isFinite(budgetBytes) || budgetBytes <= 0)
    {
        throw new Error(`共享页 arena 预算非法：${options.memoryBudgetBytes}`);
    }
    const totalBlocks = Math.floor(budgetBytes / blockBytes);

    if (totalBlocks < 1)
    {
        throw new Error(`共享页 arena 预算 ${budgetBytes} B 小于单块 ${blockBytes} B`);
    }
    let freeRuns: FreeRun[] = [{ start: 0, count: totalBlocks }];
    const allocated = new Map<number, number>();
    let usedBlocks = 0;
    let allocations = 0;
    let frees = 0;
    let failedAllocations = 0;
    let coalesces = 0;
    let peakUsedBlocks = 0;

    const blocksFor = (byteLength: number): number =>
    {
        if (!Number.isFinite(byteLength) || byteLength <= 0) return 0;

        return Math.ceil(byteLength / blockBytes);
    };

    function canAllocate(byteLength: number): boolean
    {
        const blocks = blocksFor(byteLength);

        if (blocks <= 0) return false;

        for (const run of freeRuns) if (run.count >= blocks) return true;

        return false;
    }

    function allocate(byteLength: number): SharedArenaAllocation | null
    {
        const blocks = blocksFor(byteLength);

        if (blocks <= 0 || blocks > totalBlocks)
        {
            failedAllocations++;

            return null;
        }
        let bestIndex = -1;

        for (let i = 0; i < freeRuns.length; i++)
        {
            const run = freeRuns[i];

            if (run.count < blocks) continue;
            if (bestIndex < 0 || run.count < freeRuns[bestIndex].count)
            {
                bestIndex = i;
            }
        }
        if (bestIndex < 0)
        {
            failedAllocations++;

            return null;
        }
        const run = freeRuns[bestIndex];
        const blockStart = run.start;

        if (run.count === blocks) freeRuns.splice(bestIndex, 1);
        else
        {
            run.start += blocks;
            run.count -= blocks;
        }
        allocated.set(blockStart, blocks);
        usedBlocks += blocks;
        allocations++;
        if (usedBlocks > peakUsedBlocks) peakUsedBlocks = usedBlocks;

        return {
            blockStart,
            blockCount: blocks,
            byteOffset: blockStart * blockBytes,
            byteLength: blocks * blockBytes,
        };
    }

    function free(blockStart: number, blockCount: number): boolean
    {
        if (!Number.isInteger(blockStart) || !Number.isInteger(blockCount) || blockCount <= 0) return false;
        const stored = allocated.get(blockStart);

        if (stored === undefined || stored !== blockCount) return false;
        allocated.delete(blockStart);
        usedBlocks -= blockCount;
        frees++;
        let mergedStart = blockStart;
        let mergedCount = blockCount;
        let index = 0;

        while (index < freeRuns.length && freeRuns[index].start < mergedStart) index++;
        // 与后一个空闲段相邻则合并
        if (index < freeRuns.length && mergedStart + mergedCount === freeRuns[index].start)
        {
            mergedCount += freeRuns[index].count;
            freeRuns.splice(index, 1);
            coalesces++;
        }
        // 与前一个空闲段相邻则合并
        if (index > 0 && freeRuns[index - 1].start + freeRuns[index - 1].count === mergedStart)
        {
            const prev = freeRuns[index - 1];

            mergedStart = prev.start;
            mergedCount += prev.count;
            freeRuns.splice(index - 1, 1);
            index--;
            coalesces++;
        }
        freeRuns.splice(index, 0, { start: mergedStart, count: mergedCount });

        return true;
    }

    function stats(): SharedPageArenaStats
    {
        const freeBlocks = totalBlocks - usedBlocks;
        let largestFreeRunBlocks = 0;

        for (const run of freeRuns) if (run.count > largestFreeRunBlocks) largestFreeRunBlocks = run.count;
        const fragmentation = freeBlocks > 0 ? 1 - largestFreeRunBlocks / freeBlocks : 0;

        return {
            blockBytes,
            budgetBytes,
            totalBlocks,
            usedBlocks,
            freeBlocks,
            usedBytes: usedBlocks * blockBytes,
            allocations,
            frees,
            failedAllocations,
            coalesces,
            peakUsedBlocks,
            largestFreeRunBlocks,
            fragmentation,
        };
    }

    function reset(): void
    {
        freeRuns = [{ start: 0, count: totalBlocks }];
        allocated.clear();
        usedBlocks = 0;
    }

    return {
        blockBytes,
        budgetBytes,
        totalBlocks,
        blocksFor,
        canAllocate,
        allocate,
        free,
        stats,
        reset,
    };
}
