/**
 * 逐三角形剔除 + 间接绘制参数（TSL compute；M2 #1061 Phase B）。
 *
 * 与 `quality/tri-cull.ts` 的 CPU 参考同公式：
 * - `reset`：清零 8 个统计字（visible / backface / degenerate / small / nearClip / input / overflow / stored）；
 * - `cull`：每线程处理一个选中簇槽位（`gid < Σ bucketCounts`，由 4 桶计数映射到
 *   `selectedClusters[bucketBase[b] + local]`），遍历簇内三角形（≤128）：
 *   投影像素面积/有符号面积判定 —— 近平面后方保守保留、退化剔除、背面剔除（可选）、
 *   微三角形（可选 `minPixels`）剔除，通过者原子取槽写入 `visibleTris[slot]`；
 * - `finalize`：把可见数写入 `DrawIndirect` 参数 `[vertexCount=3, instanceCount=visible,
 *   firstVertex=0, firstInstance=0]`（GPU-driven 间接绘制参数）。
 *
 * 绑定（group 0）：cull = 0 vmTriCullUniforms / 1 clusters / 2 selectedClusters / 3 vertexPos /
 * 4 counters / 5 indices / 6 visibleTris(read_write) / 7 triStats(atomic array<u32,8>) —— 7 storage ≤ 8。
 */
import {
    abs,
    assign,
    builtin,
    compute,
    float,
    forU32_,
    if_,
    let_,
    mat4,
    max,
    select,
    statement,
    storageBuffer,
    struct,
    uint,
    uniform,
    uvec3,
    uvec4,
    vec4,
} from '@feng3d/tsl';
import type { StructMembers, StructType } from '@feng3d/tsl';
import { atomicAddAt, createAtomicUintArray } from './atomic';
import { TRI_CULL_DEGENERATE_AREA_EPS, TRI_CULL_NEAR_CLIP_W } from '../../quality/tri-cull';

export interface VmTriCullShaderSet
{
    readonly reset: string;
    readonly cull: string;
    readonly finalize: string;
    /** Phase C：按 4 桶选中簇数写 DispatchIndirect 参数 `[ceil(selected/64), 1, 1, 0]` */
    readonly dispatchArgs: string;
}

/** 逐三角形剔除统计下标（与 runtime `triStatsU32` / CPU 参考字段一一对应） */
export const TRI_CULL_STAT = {
    VISIBLE: 0,
    BACKFACE: 1,
    DEGENERATE: 2,
    SMALL: 3,
    NEAR_CLIP: 4,
    INPUT: 5,
    OVERFLOW: 6,
    STORED: 7,
} as const;

/** 逐三角形剔除 uniform 结构体（112 B）：viewProj + params(minPixels, backface, modelScale, capacity) + viewport(w,h,0,0) + bucketBase + instanceTransform(xyz 平移, w 缩放)。 */
export function vmTriCullUniformsStruct(): StructType<StructMembers>
{
    return struct('VmTriCullUniforms', {
        viewProj: mat4,
        params: vec4,
        viewport: vec4,
        bucketBase: uvec4,
        /** #1059 跨变换实例共享：xyz=实例平移，w=实例均匀缩放（缺省 0,0,0,1） */
        instanceTransform: vec4,
    });
}

/** 清零统计（1 线程；dispatch 1 workgroup）。 */
export function buildVmTriCullResetShader(workgroupSize = 64): string
{
    const triStats = storageBuffer('triStats', { elementType: uint, access: 'read_write', group: 0, binding: 0, length: 8 });
    const grid = uvec3(builtin('global_invocation_id'));

    return compute('main', [workgroupSize], () =>
    {
        const gid = let_('tcResetGid', grid.x);

        if_(gid.lessThan(uint(8)), () =>
        {
            assign(triStats.index(gid) as never, uint(0));
        });
    }).toWGSL();
}

/** 逐三角形剔除 compute（工作项 = 选中簇槽位，最多 `Σ bucketCounts`；dispatch = ceil(totalClusters/64)）。 */
export function buildVmTriCullShader(workgroupSize = 64): string
{
    const Uniforms = vmTriCullUniformsStruct();
    const u = Uniforms(uniform('vmTriCullUniforms', 0, 0)) as any;
    const clusters = storageBuffer('clusters', { elementType: uint, access: 'read', group: 0, binding: 1 });
    const selected = storageBuffer('selectedClusters', { elementType: uint, access: 'read', group: 0, binding: 2 });
    const vertexPos = storageBuffer('vertexPos', { elementType: vec4, access: 'read', group: 0, binding: 3 });
    const counters = storageBuffer('counters', { elementType: uint, access: 'read', group: 0, binding: 4, length: 32 });
    const indices = storageBuffer('indices', { elementType: uint, access: 'read', group: 0, binding: 5 });
    const visibleTris = storageBuffer('visibleTris', { elementType: uint, access: 'read_write', group: 0, binding: 6 });
    const triStats = createAtomicUintArray('triStats', 7, 8);
    const grid = uvec3(builtin('global_invocation_id'));

    return compute('main', [workgroupSize], () =>
    {
        const gid = let_('tcGid', grid.x);
        const c0 = let_('tcC0', counters.index(uint(0)) as any);
        const c1 = let_('tcC1', counters.index(uint(1)) as any);
        const c2 = let_('tcC2', counters.index(uint(2)) as any);
        const c3 = let_('tcC3', counters.index(uint(3)) as any);
        const total = let_('tcTotal', c0.add(c1).add(c2).add(c3) as any);

        if_(gid.lessThan(total), () =>
        {
            // 线性槽位 → (桶 bucket, 桶内 local)
            const bucket = let_(
                'tcBucket',
                select(
                    gid.lessThan(c0),
                    uint(0),
                    select(
                        gid.lessThan(c0.add(c1)),
                        uint(1),
                        select(gid.lessThan(c0.add(c1).add(c2)), uint(2), uint(3)),
                    ),
                ),
            );
            const prefix = let_(
                'tcPrefix',
                select(
                    bucket.equals(uint(0)),
                    uint(0),
                    select(
                        bucket.equals(uint(1)),
                        c0,
                        select(bucket.equals(uint(2)), c0.add(c1), c0.add(c1).add(c2)),
                    ),
                ),
            );
            const local = let_('tcLocal', gid.subtract(prefix) as any);
            const base = let_(
                'tcBase',
                select(
                    bucket.equals(uint(0)),
                    u.bucketBase.x,
                    select(
                        bucket.equals(uint(1)),
                        u.bucketBase.y,
                        select(bucket.equals(uint(2)), u.bucketBase.z, u.bucketBase.w),
                    ),
                ),
            );
            const rawEntry = let_('tcRawEntry', selected.index(base.add(local)) as any);
            const clusterId = let_('tcClusterId', rawEntry.bitAnd(uint(0x7fffffff)));
            const clusterBase = let_('tcClusterBase', clusterId.multiply(20) as any);
            const geomVertBase = let_('tcVertBase', clusters.index(clusterBase.add(uint(12))) as any);
            const geomIndexBase = let_('tcIndexBase', clusters.index(clusterBase.add(uint(13))) as any);
            const triCount = let_('tcTriCount', clusters.index(clusterBase.add(uint(14))) as any);
            const modelScale = let_('tcModelScale', u.params.z as any);
            const totalScale = let_('tcTotalScale', modelScale.multiply(u.instanceTransform.w) as any);
            const instTx = let_('tcInstTx', u.instanceTransform.x as any);
            const instTy = let_('tcInstTy', u.instanceTransform.y as any);
            const instTz = let_('tcInstTz', u.instanceTransform.z as any);
            const minPixels = let_('tcMinPixels', u.params.x as any);
            const backfaceEnabled = let_('tcBackface', u.params.y as any);
            const capacity = let_('tcCapacity', uint(u.params.w as any));
            const width = let_('tcWidth', u.viewport.x as any);
            const height = let_('tcHeight', u.viewport.y as any);
            const halfPixels = let_('tcHalfPixels', width.multiply(height).multiply(float(0.25)) as any);

            forU32_('tcTri', 0, triCount, (triIdx) =>
            {
                statement(atomicAddAt(triStats, TRI_CULL_STAT.INPUT, 1));

                // ---- 解码 3 个顶点并投影 ----
                const decodeCorner = (corner: number): { x: any; y: any; w: any } =>
                {
                    const k = let_(`tcK${corner}`, triIdx.multiply(3).add(uint(corner)));
                    const wordIndex = let_(`tcWi${corner}`, geomIndexBase.add(k.shiftRight(1)));
                    const idxWord = let_(`tcIw${corner}`, indices.index(wordIndex) as any);
                    const shift = let_(`tcSh${corner}`, k.bitAnd(uint(1)).shiftLeft(4));
                    const localVert = let_(`tcLv${corner}`, idxWord.shiftRight(shift).bitAnd(uint(0xffff)));
                    const vBase = let_(`tcVb${corner}`, geomVertBase.add(localVert));
                    const p = let_(`tcP${corner}`, vertexPos.index(vBase) as any);
                    const worldPos = let_(
                        `tcWp${corner}`,
                        vec4(
                            p.x.multiply(totalScale).add(instTx),
                            p.y.multiply(totalScale).add(instTy),
                            p.z.multiply(totalScale).add(instTz),
                            float(1.0),
                        ),
                    );
                    const clip = let_(`tcClip${corner}`, u.viewProj.multiply(worldPos) as any);

                    return { x: clip.x, y: clip.y, w: clip.w };
                };
                const p0 = decodeCorner(0);
                const p1 = decodeCorner(1);
                const p2 = decodeCorner(2);
                const nearEps = float(TRI_CULL_NEAR_CLIP_W);
                const nearValid = let_(
                    'tcNearValid',
                    p0.w.greaterThan(nearEps).and(p1.w.greaterThan(nearEps)).and(p2.w.greaterThan(nearEps)) as any,
                );
                const inv0 = let_('tcInv0', select(p0.w.greaterThan(nearEps), float(1.0).divide(max(p0.w, nearEps)), float(0.0)));
                const inv1 = let_('tcInv1', select(p1.w.greaterThan(nearEps), float(1.0).divide(max(p1.w, nearEps)), float(0.0)));
                const inv2 = let_('tcInv2', select(p2.w.greaterThan(nearEps), float(1.0).divide(max(p2.w, nearEps)), float(0.0)));
                const x0 = let_('tcX0', p0.x.multiply(inv0) as any);
                const y0 = let_('tcY0', p0.y.multiply(inv0) as any);
                const x1 = let_('tcX1', p1.x.multiply(inv1) as any);
                const y1 = let_('tcY1', p1.y.multiply(inv1) as any);
                const x2 = let_('tcX2', p2.x.multiply(inv2) as any);
                const y2 = let_('tcY2', p2.y.multiply(inv2) as any);
                const area = let_(
                    'tcArea',
                    x1.subtract(x0).multiply(y2.subtract(y0)).subtract(y1.subtract(y0).multiply(x2.subtract(x0))) as any,
                );
                const absArea = let_('tcAbsArea', abs(area) as any);
                const pixelArea = let_('tcPixelArea', absArea.multiply(halfPixels) as any);
                const emitVisible = (): void =>
                {
                    const slot = let_('tcSlot', atomicAddAt(triStats, TRI_CULL_STAT.VISIBLE, 1));

                    if_(slot.lessThan(capacity), () =>
                    {
                        const record = let_('tcRecord', clusterId.shiftLeft(7).bitOr(triIdx) as any);

                        assign(visibleTris.index(slot) as never, record as never);
                    }).else(() =>
                    {
                        statement(atomicAddAt(triStats, TRI_CULL_STAT.OVERFLOW, 1));
                    });
                };

                if_(nearValid, () =>
                {
                    if_(absArea.lessThan(float(TRI_CULL_DEGENERATE_AREA_EPS)), () =>
                    {
                        statement(atomicAddAt(triStats, TRI_CULL_STAT.DEGENERATE, 1));
                    }).else(() =>
                    {
                        if_(backfaceEnabled.greaterThan(float(0.5)).and(area.lessThan(float(0.0))), () =>
                        {
                            statement(atomicAddAt(triStats, TRI_CULL_STAT.BACKFACE, 1));
                        }).else(() =>
                        {
                            if_(minPixels.greaterThan(float(0.0)).and(pixelArea.lessThan(minPixels)), () =>
                            {
                                statement(atomicAddAt(triStats, TRI_CULL_STAT.SMALL, 1));
                            }).else(() =>
                            {
                                emitVisible();
                            });
                        });
                    });
                }).else(() =>
                {
                    statement(atomicAddAt(triStats, TRI_CULL_STAT.NEAR_CLIP, 1));
                    emitVisible();
                });
            });
        });
    }).toWGSL();
}

/** 写入 DrawIndirect 参数 `[3, min(visible, capacity), 0, 0]`（1 线程；dispatch 1 workgroup）。 */
export function buildVmTriCullFinalizeShader(workgroupSize = 64): string
{
    const grid = uvec3(builtin('global_invocation_id'));
    const triStats = storageBuffer('triStats', { elementType: uint, access: 'read', group: 0, binding: 0, length: 8 });
    const triArgs = storageBuffer('triArgs', { elementType: uint, access: 'read_write', group: 0, binding: 1, length: 4 });
    const Uniforms = vmTriCullUniformsStruct();
    const u = Uniforms(uniform('vmTriCullUniforms', 0, 2)) as any;

    return compute('main', [workgroupSize], () =>
    {
        const gid = let_('tcFinGid', grid.x);

        if_(gid.equals(uint(0)), () =>
        {
            const visible = let_('tcFinVisible', triStats.index(uint(TRI_CULL_STAT.VISIBLE)) as any);
            const capacity = let_('tcFinCapacity', uint(u.params.w as any));
            const count = let_('tcFinCount', select(visible.lessThan(capacity), visible, capacity) as any);

            assign(triArgs.index(uint(0)) as never, uint(3));
            assign(triArgs.index(uint(1)) as never, count as never);
            assign(triArgs.index(uint(2)) as never, uint(0));
            assign(triArgs.index(uint(3)) as never, uint(0));
        });
    }).toWGSL();
}

/**
 * 构建逐三角形剔除的间接分发参数 shader（Phase C；1 workgroup）：
 * 在 `finalize` 之后由 GPU 读 4 桶计数写 `triDispatchArgs = [ceil(selectedClusters/64), 1, 1, 0]`，
 * 随后 `triCull.cull` 通过 `dispatchWorkgroupsIndirect` 读取该缓冲（严格 GPU-driven 分发）。
 * 绑定（group 0）：0 counters（read）/ 1 triDispatchArgs（read_write，4×u32）。
 */
export function buildVmTriCullDispatchArgsShader(workgroupSize = 64): string
{
    const counters = storageBuffer('counters', { elementType: uint, access: 'read', group: 0, binding: 0, length: 32 });
    const dispatch = storageBuffer('triDispatchArgs', {
        elementType: uint,
        access: 'read_write',
        group: 0,
        binding: 1,
        length: 4,
    });
    const grid = uvec3(builtin('global_invocation_id'));

    return compute('main', [workgroupSize], () =>
    {
        if_(grid.x.equals(uint(0)), () =>
        {
            const selected = let_(
                'tcDispSelected',
                (counters.index(uint(0)) as any)
                    .add(counters.index(uint(1)) as any)
                    .add(counters.index(uint(2)) as any)
                    .add(counters.index(uint(3)) as any) as any,
            ) as any;
            const groups = let_('tcDispGroups', selected.add(uint(63)).shiftRight(6) as any) as any;

            assign(dispatch.index(uint(0)) as never, groups as never);
            assign(dispatch.index(uint(1)) as never, uint(1));
            assign(dispatch.index(uint(2)) as never, uint(1));
            assign(dispatch.index(uint(3)) as never, uint(0));
        });
    }).toWGSL();
}

/** 构建全部逐三角形剔除着色器。 */
export function buildVmTriCullShaders(workgroupSize = 64): VmTriCullShaderSet
{
    return {
        reset: buildVmTriCullResetShader(workgroupSize),
        cull: buildVmTriCullShader(workgroupSize),
        finalize: buildVmTriCullFinalizeShader(workgroupSize),
        dispatchArgs: buildVmTriCullDispatchArgsShader(workgroupSize),
    };
}
