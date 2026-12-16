/**
 * GPU feedback ring 计算着色器（#1059 流式页驻留反馈，TSL 单源生成 WGSL）。
 *
 * 每帧（`VirtualMeshCull` beforeMain 阶段，流式模式启用时）：
 * 1. `clear`：清零 feedback ring（`ringSize` 个 u32 槽位）与 `feedbackCount` 原子计数；
 * 2. cull / finalize 完成后 `feedback`：按 4 桶选中簇（`selectedClusters[base_b + i]`）读取
 *    `clusterPage[clusterId]` → 以 `pageId + 1` 写入 ring 槽位（0 保留为空槽），槽位由
 *    `feedbackCount` 原子递增分配；超过 ring 容量（`params.y`）的条目丢弃（CPU 侧仍有 CPU 参考兜底）。
 *
 * CPU 侧异步回读（`webgpu.readBuffer`）解码 ring → 页池 touched/缺页请求/淘汰。
 */
import { assign, builtin, compute, if_, let_, return_, storageBuffer, struct, uint, uniform, uvec3, uvec4 } from '@feng3d/tsl';
import type { StructMembers, StructType } from '@feng3d/tsl';
import { atomicAddAt, createAtomicUintArray } from './atomic';

export interface VmFeedbackShaderSet
{
    readonly clear: string;
    readonly feedback: string;
}

/** feedback uniform 结构体（32 B）：`bucketBase`（4 桶起始槽）+ `params`（x=totalClusters, y=ringSize）。 */
export function vmFeedbackUniformsStruct(): StructType<StructMembers>
{
    return struct('VmFeedbackUniforms', {
        bucketBase: uvec4,
        params: uvec4,
    });
}

/** clear：清零 ring 与原子计数（workgroups 数 = ceil((ringSize + 1) / workgroupSize)）。 */
export function buildVmFeedbackClearShader(ringSize: number, workgroupSize = 64): string
{
    const size = Math.max(1, Math.floor(ringSize));
    const ring = storageBuffer('feedbackRing', {
        elementType: uint,
        access: 'read_write',
        group: 0,
        binding: 0,
        length: size,
    });
    const feedbackCount = storageBuffer('feedbackCount', {
        elementType: uint,
        access: 'read_write',
        group: 0,
        binding: 1,
        length: 1,
    });
    const grid = uvec3(builtin('global_invocation_id'));

    return compute('main', [workgroupSize], () =>
    {
        const gid = let_('gid', grid.x);

        if_(gid.lessThan(uint(size)), () =>
        {
            assign(ring.index(gid) as never, uint(0));
        });
        if_(gid.equals(uint(size)), () =>
        {
            assign(feedbackCount.index(uint(0)) as never, uint(0));
        });
    }).toWGSL();
}

/** feedback：从 4 桶选中簇写入 pageId+1 到 ring（上限 ringSize 条/帧）。 */
export function buildVmFeedbackShader(ringSize: number, workgroupSize = 64): string
{
    const size = Math.max(1, Math.floor(ringSize));
    const FeedbackUniforms = vmFeedbackUniformsStruct();
    const u = FeedbackUniforms(uniform('vmFeedbackUniforms', 0, 5)) as any;

    const feedbackSelected = storageBuffer('feedbackSelected', {
        elementType: uint,
        access: 'read',
        group: 0,
        binding: 0,
    });
    const feedbackClusterPage = storageBuffer('feedbackClusterPage', {
        elementType: uint,
        access: 'read',
        group: 0,
        binding: 1,
    });
    const feedbackCounters = storageBuffer('feedbackCounters', {
        elementType: uint,
        access: 'read',
        group: 0,
        binding: 2,
        length: 32,
    });
    const feedbackRing = storageBuffer('feedbackRing', {
        elementType: uint,
        access: 'read_write',
        group: 0,
        binding: 3,
        length: size,
    });
    const feedbackCount = createAtomicUintArray('feedbackCount', 4, 1);
    const grid = uvec3(builtin('global_invocation_id'));
    const bases = [u.bucketBase.x, u.bucketBase.y, u.bucketBase.z, u.bucketBase.w];

    return compute('main', [workgroupSize], () =>
    {
        const gid = let_('gid', grid.x);

        if_(gid.lessThan(u.params.x), () =>
        {
            for (let b = 0; b < 4; b++)
            {
                const base = let_(`fbBase${b}`, bases[b] as any);
                const cnt = let_(`fbCount${b}`, feedbackCounters.index(uint(b)) as any);
                const end = let_(`fbEnd${b}`, base.add(cnt) as any);

                if_(gid.lessThan(base).equals(false).and(gid.lessThan(end)), () =>
                {
                    const cid = let_(`fbCid${b}`, feedbackSelected.index(gid) as any);
                    const pid = let_(`fbPid${b}`, feedbackClusterPage.index(cid) as any);
                    const slot = let_(`fbSlot${b}`, atomicAddAt(feedbackCount, 0, 1));

                    if_(slot.lessThan(u.params.y), () =>
                    {
                        assign(feedbackRing.index(slot) as never, pid.add(uint(1)) as never);
                    });
                    return_();
                });
            }
        });
    }).toWGSL();
}

/** 构建 feedback clear + feedback 两个 compute 着色器。 */
export function buildVmFeedbackShaders(ringSize: number, workgroupSize = 64): VmFeedbackShaderSet
{
    return {
        clear: buildVmFeedbackClearShader(ringSize, workgroupSize),
        feedback: buildVmFeedbackShader(ringSize, workgroupSize),
    };
}
