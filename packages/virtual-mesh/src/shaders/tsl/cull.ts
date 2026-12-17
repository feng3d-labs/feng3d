import { BUCKET_MAX_INDICES, BUCKET_VERTEX_BASE } from '../../format/vgm-format';
/**
 * 虚拟几何 compute 着色器（TSL）：reset（清零计数器）→ cull（选层/剔除 + Hi-Z 阶段一遮挡粗测
 * + 4 桶压缩）→ finalize（写 DrawIndexedIndirect 参数 + 统计）。
 *
 * 选层/剔除公式参考 webgpu-virtual-mesh 的 cull_select.wgsl（Apache-2.0；
 * 仅借鉴算法思路与阈值语义，未复制其 WGSL 代码；TSL 实现为 feng3d 原创）。
 * 关键差异：
 * - 全部组常驻（单资产一次性上传页池），无流式/驻留判定，因此 `isGroupReady` 恒真；
 * - M2 #1061 Phase A：Hi-Z 两阶段遮挡剔除（`flags.w` 开关）：
 *   phase1（本文件 `cull`）用「上一帧相机矩阵 + 上一帧 Hi-Z」粗测，未通过者写 `occludedCandidates`；
 *   `phase2`（`finalizeP1` 之后深度预通道 + 当前帧 Hi-Z 构建后运行）用当前帧相机 + 当前帧 Hi-Z
 *   复测候选，未遮挡者补洞回选并置高 bit `0x80000000`；
 * - 4 桶间接参数由 finalize 写入 `drawIndexedIndirect` 使用的 5×u32 结构：
 *   `[indexCount, instanceCount, firstIndex, baseVertex=b*512, firstInstance=0]`；
 * - 尺度常量相对化：投影最小有效距离 `0.0001 * max(modelScale, 1e-9)`（无 100 m 世界假设，
 *   对应 VM issue #9 / AC-5 / `quality/scale-constants.ts`）。
 *
 * 父子簇不同时被选中的保证（全部组常驻时由阈值规则数学保证，见 docs/virtual-mesh-runtime.md）：
 * - 父组 G 的误差 e_G、球 s_G。若簇 C（子组）被选中，则其 `parentErrPx > τ`；
 *   同组父级簇 P 的 `ownErrPx` 使用同一 (e_G, s_G) → `ownErrPx > τ` → P 因 `wantsFiner` 被剔除；
 * - 若父级簇 P 被选中，则 `ownErrPx(P) <= τ`，而子簇 C 的 `parentErrPx = projectError(e_G, s_G) <= τ`
 *   → C 被 parent gate 剔除。因此任意根→叶路径上恰有一层被选中；运行时由 CPU 参考校验
 *   （`VirtualMeshCpuReference.ts`）对 GPU 回读集合逐簇验证（冲突数必须为 0）。
 */
import { array, assign, builtin, compute, dot, float, if_, let_, length, mat4, max, return_, select, sqrt, statement, storageBuffer, struct, uint, uniform, uvec3, uvec4, vec3, vec4 } from '@feng3d/tsl';
import type { StructMembers, StructType } from '@feng3d/tsl';
import { atomicAddAt, atomicLoadAt, createAtomicUintArray } from './atomic';
import { emitHizSphereOcclusion } from './hiz';

/** 计数器布局（`counters: array<atomic<u32>, 32>`） */
export const COUNTER = {
    BUCKET0: 0,
    BUCKET1: 1,
    BUCKET2: 2,
    BUCKET3: 3,
    VISIBLE_TRIANGLES: 4,
    FRUSTUM_CULLED: 5,
    BACKFACE_CULLED: 6,
    VISIBLE_CLUSTERS: 7,
    LOD_HIST_BASE: 8, // 8..23：16 个 LOD 桶
    PARENT_GATE_CULLED: 24,
    OWN_FINER_CULLED: 25,
    /** 阶段一被 Hi-Z 遮挡写入候选列表的簇数 */
    OCCLUDED_CANDIDATES: 26,
    /** 阶段二复测仍被遮挡（最终遮挡剔除）的簇数 */
    PHASE2_OCCLUDED: 27,
    /** 阶段二补洞回选的簇数 */
    PHASE2_RESCUED: 28,
    /** 本帧阶段一是否应用了 Hi-Z（1=是） */
    HIZ_APPLIED: 29,
    COUNTER_COUNT: 32,
} as const;

export const INVALID_GROUP_ID = 0xffffffff;
/** 选中簇条目的阶段二补洞高 bit（所有消费者需掩码 `& 0x7fffffff`） */
export const RESCUED_CLUSTER_BIT = 0x80000000;


export interface VmCullShaderSet
{
    readonly reset: string;
    readonly cull: string;
    readonly finalize: string;
    /** 阶段一间接参数（深度预通道使用，不含 stats 复制） */
    readonly finalizeP1: string;
    /** 阶段二 Hi-Z 复测 + 二次补洞 */
    readonly phase2: string;
    /** 更新遮挡状态（上一帧 Hi-Z 是否可用 + 尺寸） */
    readonly updateOcclusionState: string;
}

/** 簇 GPU 结构体（与 GPU/page-pool.ts 的 80 B 布局一一对应）。 */
export function vmClusterStruct(): StructType<StructMembers>
{
    return struct('VmCluster', {
        cullSphere: vec4,
        ownSphere: vec4,
        parentSphere: vec4,
        geom: uvec4,
        ownError: float,
        parentError: float,
        conePacked: uint,
        childGroupId: uint,
    });
}

/** cull uniform 结构体（432 B）：保留 M1 前缀布局，追加 Hi-Z 两阶段所需矩阵/参数。 */
export function vmCullUniformsStruct(): StructType<StructMembers>
{
    return struct('VmCullUniforms', {
        viewProj: mat4,
        frustumPlanes: array(vec4, 6),
        camPosAndProjScale: vec4,
        params0: vec4,
        bucketBase: uvec4,
        bucketCaps: uvec4,
        flags: uvec4,
        viewMat: mat4,
        projMat: mat4,
        hizParams: uvec4,
    });
}

/**
 * 构建 reset / cull / finalize / finalizeP1 / phase2 / updateOcclusionState 六个 compute 着色器 WGSL。
 *
 * @param workgroupSize cull/phase2 的 workgroup 大小（默认 64）
 */
export function buildVmCullShaders(workgroupSize = 64): VmCullShaderSet
{
    return {
        reset: buildReset(),
        cull: buildCull(workgroupSize),
        finalize: buildFinalize(),
        finalizeP1: buildFinalizePhase1(),
        phase2: buildPhase2(workgroupSize),
        updateOcclusionState: buildUpdateOcclusionState(),
    };
}

/** reset：清零全部 32 个计数器（按非原子 `array<u32>` 声明，独立 pass 中静态写 0）。 */
function buildReset(): string
{
    const counters = storageBuffer('counters', {
        elementType: uint,
        access: 'read_write',
        group: 0,
        binding: 0,
        length: COUNTER.COUNTER_COUNT,
    });
    const grid = uvec3(builtin('global_invocation_id'));

    return compute('main', [64], () =>
    {
        const gid = let_('gid', grid.x);

        if_(gid.lessThan(uint(COUNTER.COUNTER_COUNT)), () =>
        {
            assign(counters.index(gid) as never, uint(0));
        });
    }).toWGSL();
}

/** cull：每线程处理 1 个簇。 */
function buildCull(workgroupSize: number): string
{
    const Cluster = vmClusterStruct();
    const CullUniforms = vmCullUniformsStruct();
    const u = CullUniforms(uniform('vmCullUniforms', 0, 0)) as any;

    const clusters = storageBuffer('clusters', {
        elementType: Cluster,
        access: 'read',
        group: 0,
        binding: 1,
    });
    const selected = storageBuffer('selectedClusters', {
        elementType: uint,
        access: 'read_write',
        group: 0,
        binding: 2,
    });
    const counters = createAtomicUintArray('counters', 3, COUNTER.COUNTER_COUNT);
    const occludedCandidates = storageBuffer('occludedCandidates', {
        elementType: uint,
        access: 'read_write',
        group: 0,
        binding: 4,
    });
    const prevHiz = storageBuffer('hizPyramid', {
        elementType: float,
        access: 'read',
        group: 0,
        binding: 5,
    });
    const occlusionState = storageBuffer('occlusionState', {
        elementType: uint,
        access: 'read',
        group: 0,
        binding: 6,
        length: 4,
    });
    const cameraHistory = storageBuffer('cameraHistory', {
        elementType: vec4,
        access: 'read',
        group: 0,
        binding: 7,
        length: 8,
    });
    const grid = uvec3(builtin('global_invocation_id'));

    const unpackSnorm8 = (byteValue: any, name: string) =>
    {
        const f = let_(`${name}_q`, float(byteValue.bitAnd(uint(0xff))));
        const sf = let_(
            `${name}_s`,
            select(f.greaterThan(float(127.0)), f.subtract(float(256.0)), f),
        );

        return let_(`${name}_n`, sf.divide(float(127.0)));
    };

    const projectErrorPx = (prefix: string, worldErr: any, sphere: any, scale: any, camPos: any, projScale: any) =>
    {
        const err = let_(`${prefix}_err`, max(worldErr.multiply(scale), float(0.0)));
        const centerScaled = sphere.xyz.multiply(scale);
        const radiusScaled = sphere.w.multiply(scale);
        // 尺度相对最小有效距离：0.0001 * max(modelScale, 1e-9)（对应 quality/scale-constants.ts）
        const minDist = let_(`${prefix}_minDist`, float(0.0001).multiply(max(scale, float(1.0e-9))));
        const dist = let_(
            `${prefix}_dist`,
            max(length(centerScaled.subtract(camPos)).subtract(radiusScaled), minDist),
        );

        return let_(`${prefix}_px`, err.multiply(projScale).divide(dist));
    };

    return compute('main', [workgroupSize], () =>
    {
        const cid = let_('cid', grid.x);

        if_(cid.lessThan(u.flags.z), () =>
        {
            const cl = clusters.index(cid) as any;
            const scale = u.params0.y;
            const threshold = u.params0.x;
            const camPos = u.camPosAndProjScale.xyz;
            const projScale = u.camPosAndProjScale.w;

            // 1) parent gate：父组误差投影 ≤ 阈值 → 该层不需要，交给更粗的父层
            const parentPx = projectErrorPx('parent', cl.parentError, cl.parentSphere, scale, camPos, projScale);

            if_(parentPx.lessThanOrEqual(threshold), () =>
            {
                statement(atomicAddAt(counters, COUNTER.PARENT_GATE_CULLED, 1));
                return_();
            });

            // 2) own error：自身误差仍大于阈值且存在更细子组 → 交给子层（全组常驻）
            const ownPx = projectErrorPx('own', cl.ownError, cl.ownSphere, scale, camPos, projScale);
            const hasChild = let_('hasChild', cl.childGroupId.equals(uint(INVALID_GROUP_ID)).equals(false));

            if_(ownPx.greaterThan(threshold).and(hasChild), () =>
            {
                statement(atomicAddAt(counters, COUNTER.OWN_FINER_CULLED, 1));
                return_();
            });

            // 3) 视锥剔除（6 平面，法线朝内：dot(n, c) + d < -r 即在球外）
            if_(u.flags.x.equals(uint(1)), () =>
            {
                const cullCenter = cl.cullSphere.xyz.multiply(scale);
                const negRadius = cl.cullSphere.w.multiply(scale).negate();

                for (let i = 0; i < 6; i++)
                {
                    const plane = u.frustumPlanes.index(i) as any;
                    const d = let_(`frustum_d${i}`, dot(plane.xyz, cullCenter).add(plane.w));

                    if_(d.lessThan(negRadius), () =>
                    {
                        statement(atomicAddAt(counters, COUNTER.FRUSTUM_CULLED, 1));
                        return_();
                    });
                }
            });

            // 4) 法线锥背面剔除（精确球锥测试，cutoff >= 0.99 视为全向不剔除）
            if_(u.flags.y.equals(uint(1)), () =>
            {
                const cone = cl.conePacked as any;
                const cutoff = unpackSnorm8(cone.shiftRight(24), 'cutoff');

                if_(cutoff.lessThan(float(0.99)), () =>
                {
                    const ax = unpackSnorm8(cone, 'axis_x');
                    const ay = unpackSnorm8(cone.shiftRight(8), 'axis_y');
                    const az = unpackSnorm8(cone.shiftRight(16), 'axis_z');
                    const rawAxis = let_('rawAxis', vec3(ax, ay, az));
                    const toCenter = let_('toCenter', cl.cullSphere.xyz.multiply(scale).subtract(camPos));
                    const cRaw = let_('cRaw', dot(toCenter, rawAxis));

                    if_(cRaw.greaterThan(float(0.0)), () =>
                    {
                        const axisLen = let_('axisLen', length(rawAxis));
                        const c = let_('coneC', cRaw.divide(axisLen));
                        const s2 = let_(
                            'coneS2',
                            max(dot(toCenter, toCenter).subtract(c.multiply(c)), float(0.0)),
                        );
                        const s = let_('coneS', sqrt(s2));
                        const cosT = let_(
                            'coneCosT',
                            sqrt(max(float(1.0).subtract(cutoff.multiply(cutoff)), float(0.0))),
                        );
                        const d = let_('coneDot', c.multiply(cosT).subtract(s.multiply(cutoff)));

                        if_(d.greaterThan(cl.cullSphere.w.multiply(scale)), () =>
                        {
                            statement(atomicAddAt(counters, COUNTER.BACKFACE_CULLED, 1));
                            return_();
                        });
                    });
                });
            });

            // 5) Hi-Z 阶段一遮挡粗测（上一帧相机 + 上一帧 Hi-Z；仅在开关打开且上一帧 Hi-Z 有效/尺寸一致时）
            if_(u.flags.w.equals(uint(1)), () =>
            {
                const stateValid = let_('hizStateValid', (occlusionState.index(uint(0)) as any).equals(uint(1)));
                const stateDimOk = let_(
                    'hizStateDimOk',
                    (occlusionState.index(uint(1)) as any).equals(u.hizParams.x)
                        .and((occlusionState.index(uint(2)) as any).equals(u.hizParams.y)),
                );

                if_(stateValid.and(stateDimOk), () =>
                {
                    const center = let_('hizCenter', cl.cullSphere.xyz.multiply(scale));
                    const radius = let_('hizRadius', cl.cullSphere.w.multiply(scale));
                    const prevViewMat = mat4(
                        cameraHistory.index(uint(0)) as any,
                        cameraHistory.index(uint(1)) as any,
                        cameraHistory.index(uint(2)) as any,
                        cameraHistory.index(uint(3)) as any,
                    );
                    const prevProjMat = mat4(
                        cameraHistory.index(uint(4)) as any,
                        cameraHistory.index(uint(5)) as any,
                        cameraHistory.index(uint(6)) as any,
                        cameraHistory.index(uint(7)) as any,
                    );

                    emitHizSphereOcclusion({
                        hizPyramid: prevHiz,
                        viewMat: prevViewMat,
                        projMat: prevProjMat,
                        center,
                        radius,
                        hizW: u.hizParams.x,
                        hizH: u.hizParams.y,
                        maxMip: u.hizParams.z,
                        onOccluded: () =>
                        {
                            const occIdx = let_('occIdx', atomicAddAt(counters, COUNTER.OCCLUDED_CANDIDATES, 1));

                            if_(occIdx.lessThan(u.flags.z), () =>
                            {
                                assign(occludedCandidates.index(occIdx) as never, cid as never);
                            });
                            return_();
                        },
                    });
                });
            });

            // 6) 4 桶压缩入选（桶 0..3：≤48 / ≤84 / ≤112 / ≤128 三角形）
            const triCnt = let_('triCnt', cl.geom.z);
            const bucket = let_(
                'bucket',
                select(
                    triCnt.lessThan(uint(49)),
                    uint(0),
                    select(
                        triCnt.lessThan(uint(85)),
                        uint(1),
                        select(triCnt.lessThan(uint(113)), uint(2), uint(3)),
                    ),
                ),
            );

            const pickBucket4 = (vec4Val: any, name: string) => let_(
                name,
                select(
                    bucket.equals(uint(0)),
                    vec4Val.x,
                    select(
                        bucket.equals(uint(1)),
                        vec4Val.y,
                        select(bucket.equals(uint(2)), vec4Val.z, vec4Val.w),
                    ),
                ),
            );

            const base = pickBucket4(u.bucketBase, 'bucketBase');
            const cap = pickBucket4(u.bucketCaps, 'bucketCap');
            const localIdx = let_('localIdx', atomicAddAt(counters, bucket, 1));

            if_(localIdx.lessThan(cap), () =>
            {
                const slot = let_('slot', base.add(localIdx));

                assign(selected.index(slot) as never, cid as never);
                statement(atomicAddAt(counters, COUNTER.VISIBLE_TRIANGLES, triCnt));
                statement(atomicAddAt(counters, COUNTER.VISIBLE_CLUSTERS, 1));

                const lod = let_('lod', cl.geom.w.shiftRight(8).bitAnd(uint(0xf)));

                statement(atomicAddAt(counters, uint(COUNTER.LOD_HIST_BASE).add(lod), 1));
            });
        });
    }).toWGSL();
}

/**
 * finalize：把计数器写为 4 桶 `drawIndexedIndirect` 参数，并把统计快照写入 stats。
 *
 * - `indirect`（read_write array<u32>, 20）：桶 b = [indexCount, instanceCount, firstIndex=0,
 *   baseVertex=b*512, firstInstance=0]；
 * - `stats`（read_write array<u32>, 64）：0..31 = 计数器快照（含 4 桶 instanceCount、可见三角形、
 *   视锥/背面/父门/自身门剔除、LOD 直方图）；32..51 = 间接参数副本；52 = 帧号（占位）。
 */
function buildFinalize(): string
{
    const counters = storageBuffer('counters', {
        elementType: uint,
        access: 'read',
        group: 0,
        binding: 0,
        length: COUNTER.COUNTER_COUNT,
    });
    const indirect = storageBuffer('indirect', {
        elementType: uint,
        access: 'read_write',
        group: 0,
        binding: 1,
        length: 20,
    });
    const stats = storageBuffer('stats', {
        elementType: uint,
        access: 'read_write',
        group: 0,
        binding: 2,
        length: 64,
    });

    return compute('main', [1], () =>
    {
        // 4 桶间接参数
        for (let b = 0; b < 4; b++)
        {
            const base = b * 5;

            assign(indirect.index(base + 0) as never, uint(BUCKET_MAX_INDICES[b]));
            assign(indirect.index(base + 1) as never, counters.index(b) as never);
            assign(indirect.index(base + 2) as never, uint(0));
            assign(indirect.index(base + 3) as never, uint(BUCKET_VERTEX_BASE[b]));
            assign(indirect.index(base + 4) as never, uint(0));
        }

        // 统计快照：计数器原样拷贝
        for (let i = 0; i < COUNTER.COUNTER_COUNT; i++)
        {
            assign(stats.index(i) as never, counters.index(i) as never);
        }

        // 间接参数副本（供一次回读）
        for (let i = 0; i < 20; i++)
        {
            assign(stats.index(32 + i) as never, indirect.index(i) as never);
        }

        assign(stats.index(52) as never, uint(0));
    }).toWGSL();
}

/** finalizeP1：仅把阶段一 4 桶计数写为深度预通道的间接绘制参数（20×u32）。 */
function buildFinalizePhase1(): string
{
    const counters = storageBuffer('counters', {
        elementType: uint,
        access: 'read',
        group: 0,
        binding: 0,
        length: COUNTER.COUNTER_COUNT,
    });
    const indirect = storageBuffer('indirect', {
        elementType: uint,
        access: 'read_write',
        group: 0,
        binding: 1,
        length: 20,
    });

    return compute('main', [1], () =>
    {
        for (let b = 0; b < 4; b++)
        {
            const base = b * 5;

            assign(indirect.index(base + 0) as never, uint(BUCKET_MAX_INDICES[b]));
            assign(indirect.index(base + 1) as never, counters.index(b) as never);
            assign(indirect.index(base + 2) as never, uint(0));
            assign(indirect.index(base + 3) as never, uint(BUCKET_VERTEX_BASE[b]));
            assign(indirect.index(base + 4) as never, uint(0));
        }
    }).toWGSL();
}

/**
 * phase2：对阶段一候选做当前帧 Hi-Z 复测；仍被遮挡 → 计入最终遮挡剔除；
 * 否则（相机移动/遮挡物移开/阶段一误判）补洞回选：追加到同一 4 桶选中列表并置高 bit `0x80000000`。
 */
function buildPhase2(workgroupSize: number): string
{
    const Cluster = vmClusterStruct();
    const CullUniforms = vmCullUniformsStruct();
    const u = CullUniforms(uniform('vmCullUniforms', 0, 0)) as any;
    const clusters = storageBuffer('clusters', {
        elementType: Cluster,
        access: 'read',
        group: 0,
        binding: 1,
    });
    const selected = storageBuffer('selectedClusters', {
        elementType: uint,
        access: 'read_write',
        group: 0,
        binding: 2,
    });
    const counters = createAtomicUintArray('counters', 3, COUNTER.COUNTER_COUNT);
    const occludedCandidates = storageBuffer('occludedCandidates', {
        elementType: uint,
        access: 'read',
        group: 0,
        binding: 4,
    });
    const curHiz = storageBuffer('hizPyramid', {
        elementType: float,
        access: 'read',
        group: 0,
        binding: 5,
    });
    const grid = uvec3(builtin('global_invocation_id'));

    return compute('main', [workgroupSize], () =>
    {
        const gid = let_('gid', grid.x);

        if_(gid.lessThan(u.flags.z), () =>
        {
            const candCount = let_('p2CandCount', atomicLoadAt(counters, COUNTER.OCCLUDED_CANDIDATES));

            if_(gid.lessThan(candCount), () =>
            {
                const cid = let_('p2Cid', occludedCandidates.index(gid) as any);
                const cl = clusters.index(cid) as any;
                const scale = u.params0.y;
                const center = let_('p2Center', cl.cullSphere.xyz.multiply(scale));
                const radius = let_('p2Radius', cl.cullSphere.w.multiply(scale));

                emitHizSphereOcclusion({
                    hizPyramid: curHiz,
                    viewMat: u.viewMat,
                    projMat: u.projMat,
                    center,
                    radius,
                    hizW: u.hizParams.x,
                    hizH: u.hizParams.y,
                    maxMip: u.hizParams.z,
                    onOccluded: () =>
                    {
                        statement(atomicAddAt(counters, COUNTER.PHASE2_OCCLUDED, 1));
                        return_();
                    },
                });

                // 补洞回选：与阶段一相同的 4 桶压缩，但条目带高 bit（调试着色用）
                const triCnt = let_('p2TriCnt', cl.geom.z);
                const bucket = let_(
                    'p2Bucket',
                    select(
                        triCnt.lessThan(uint(49)),
                        uint(0),
                        select(
                            triCnt.lessThan(uint(85)),
                            uint(1),
                            select(triCnt.lessThan(uint(113)), uint(2), uint(3)),
                        ),
                    ),
                );
                const pickBucket4 = (vec4Val: any, name: string) => let_(
                    name,
                    select(
                        bucket.equals(uint(0)),
                        vec4Val.x,
                        select(
                            bucket.equals(uint(1)),
                            vec4Val.y,
                            select(bucket.equals(uint(2)), vec4Val.z, vec4Val.w),
                        ),
                    ),
                );
                const base = pickBucket4(u.bucketBase, 'p2BucketBase');
                const cap = pickBucket4(u.bucketCaps, 'p2BucketCap');
                const localIdx = let_('p2LocalIdx', atomicAddAt(counters, bucket, 1));

                if_(localIdx.lessThan(cap), () =>
                {
                    const slot = let_('p2Slot', base.add(localIdx));
                    const flagged = let_('p2Flagged', cid.bitOr(uint(RESCUED_CLUSTER_BIT)));

                    assign(selected.index(slot) as never, flagged as never);
                    statement(atomicAddAt(counters, COUNTER.VISIBLE_TRIANGLES, triCnt));
                    statement(atomicAddAt(counters, COUNTER.VISIBLE_CLUSTERS, 1));
                    const lod = let_('p2Lod', cl.geom.w.shiftRight(8).bitAnd(uint(0xf)));

                    statement(atomicAddAt(counters, uint(COUNTER.LOD_HIST_BASE).add(lod), 1));
                });
                statement(atomicAddAt(counters, COUNTER.PHASE2_RESCUED, 1));
            });
        });
    }).toWGSL();
}

/** updateOcclusionState：记录本帧 Hi-Z 是否已为下一帧阶段一准备好（valid + 尺寸），并标记 HIZ_APPLIED。 */
function buildUpdateOcclusionState(): string
{
    const CullUniforms = vmCullUniformsStruct();
    const u = CullUniforms(uniform('vmCullUniforms', 0, 0)) as any;
    const state = storageBuffer('occlusionState', {
        elementType: uint,
        access: 'read_write',
        group: 0,
        binding: 1,
        length: 4,
    });
    const counters = createAtomicUintArray('counters', 2, COUNTER.COUNTER_COUNT);
    const cameraHistory = storageBuffer('cameraHistory', {
        elementType: vec4,
        access: 'read_write',
        group: 0,
        binding: 3,
        length: 8,
    });

    return compute('main', [1], () =>
    {
        if_(u.flags.w.equals(uint(1)), () =>
        {
            const prevValid = let_('updPrevValid', (state.index(uint(0)) as any).equals(uint(1)));
            const dimOk = let_(
                'updDimOk',
                (state.index(uint(1)) as any).equals(u.hizParams.x)
                    .and((state.index(uint(2)) as any).equals(u.hizParams.y)),
            );

            if_(prevValid.and(dimOk), () =>
            {
                statement(atomicAddAt(counters, COUNTER.HIZ_APPLIED, 1));
            });
            assign(state.index(uint(0)) as never, uint(1));
            assign(state.index(uint(1)) as never, u.hizParams.x as never);
            assign(state.index(uint(2)) as never, u.hizParams.y as never);
            const prevFrame = let_('updFrame', state.index(uint(3)) as any);

            assign(state.index(uint(3)) as never, prevFrame.add(uint(1)) as never);
        }).else(() =>
        {
            assign(state.index(uint(0)) as never, uint(0));
        });
        // 每帧记录当前相机矩阵（view/proj 列）供下一帧阶段一粗测/校验使用（关闭遮挡时也保持连续）
        for (let c = 0; c < 4; c++)
        {
            assign(cameraHistory.index(uint(c)) as never, u.viewMat.index(c) as never);
            assign(cameraHistory.index(uint(4 + c)) as never, u.projMat.index(c) as never);
        }
    }).toWGSL();
}

/**
 * 构建簇 cull 的间接分发参数 shader（M2 #1061 Phase C；1 线程）：
 * 由 uniform `flags.z`（totalClusters）在 GPU 侧写 `cullDispatch = [ceil(totalClusters/64), 1, 1, 0]`，
 * 供 `cull` compute 以 `dispatchWorkgroupsIndirect` 使用（严格 GPU-driven，不再由 CPU 固定 workgroups）。
 * 绑定（group 0）：0 vmCullUniforms / 1 cullDispatch（read_write storage，4×u32）。
 */
export function buildVmClusterDispatchArgsShader(): string
{
    const CullUniforms = vmCullUniformsStruct();
    const u = CullUniforms(uniform('vmCullUniforms', 0, 0)) as any;
    const args = storageBuffer('cullDispatch', {
        elementType: uint,
        access: 'read_write',
        group: 0,
        binding: 1,
        length: 4,
    });

    return compute('main', [1], () =>
    {
        const total = let_('cdTotal', u.flags.z as any) as any;
        const groups = let_('cdGroups', total.add(uint(63)).shiftRight(6) as any) as any;

        assign(args.index(uint(0)) as never, groups as never);
        assign(args.index(uint(1)) as never, uint(1));
        assign(args.index(uint(2)) as never, uint(1));
        assign(args.index(uint(3)) as never, uint(0));
    }).toWGSL();
}
