/**
 * 虚拟几何方向光阴影贴图着色器（TSL；M2 #1061 Phase B 最小统一）。
 *
 * - `vmShadowUniforms`（group 0 binding 0）：`lightViewProj` + `bucketBase` + `params`
 *   （depthBias / normalBiasWorld / shadowStrength / modelScale；由 CPU `quality/shadow.ts`
 *   按 AABB 与阴影贴图纹素尺寸归一化计算，0.1×/1×/10× 尺度一致）；
 * - 顶点着色器复用与 shade/depth prepass 相同的簇/桶/索引解码，只输出光空间 `gl_Position`；
 * - 阴影贴图默认 2048×2048 `depth32float`（可回退 1024×1024；深度测试写最近片元），由 PBR 片元用
 *   `sampler_comparison` + `textureSampleCompare` 做 3×3 PCF。
 */
import { builtin, float, gl_Position, if_, let_, mat4, select, storageBuffer, struct, uint, uniform, uvec4, vec4, vertex } from '@feng3d/tsl';
import type { StructMembers, StructType } from '@feng3d/tsl';

/** 阴影 uniform 结构体（144 B）：光空间 viewProj + bucketBase + (depthBias, normalBiasWorld, shadowStrength, modelScale) + params2(1/mapW, 1/mapH, mode, 0) + instanceTransform(xyz 平移, w 缩放)。 */
export function vmShadowUniformsStruct(): StructType<StructMembers>
{
    return struct('VmShadowUniforms', {
        lightViewProj: mat4,
        bucketBase: uvec4,
        params: vec4,
        params2: vec4,
        /** #1059 跨变换实例共享：xyz=实例平移，w=实例均匀缩放（缺省 0,0,0,1） */
        instanceTransform: vec4,
    });
}

/** 构建阴影深度通道顶点着色器 WGSL（无 fragment，depth32float 附件写入）。 */
export function buildVmShadowVertexShader(): string
{
    const ShadowUniforms = vmShadowUniformsStruct();
    const s = ShadowUniforms(uniform('vmShadowUniforms', 0, 0)) as any;
    const clusters = storageBuffer('clusters', { elementType: uint, access: 'read', group: 0, binding: 1 });
    const selected = storageBuffer('selectedClusters', { elementType: uint, access: 'read', group: 0, binding: 2 });
    const vertexPos = storageBuffer('vertexPos', { elementType: vec4, access: 'read', group: 0, binding: 3 });
    const indices = storageBuffer('indices', { elementType: uint, access: 'read', group: 0, binding: 5 });

    const vertexIndex = let_('vertexIndex', uint(builtin('gl_VertexID')));
    const instanceIndex = let_('instanceIndex', uint(builtin('gl_InstanceID')));

    return vertex('main', () =>
    {
        const bucket = let_('bucket', vertexIndex.shiftRight(9));
        const local = let_('local', vertexIndex.bitAnd(uint(0x1ff)));
        const triIdx = let_('triIdx', local.divide(3));
        const corner = let_('corner', local.subtract(triIdx.multiply(3)));
        const base = let_(
            'shBucketBase',
            select(
                bucket.equals(uint(0)),
                s.bucketBase.x,
                select(
                    bucket.equals(uint(1)),
                    s.bucketBase.y,
                    select(bucket.equals(uint(2)), s.bucketBase.z, s.bucketBase.w),
                ),
            ),
        );
        const rawEntry = let_('shRawEntry', selected.index(base.add(instanceIndex)) as any);
        const clusterId = let_('shClusterId', rawEntry.bitAnd(uint(0x7fffffff)));
        const clusterBase = let_('shClusterBase', clusterId.multiply(20));
        const geomVertBase = let_('shVertBase', clusters.index(clusterBase.add(uint(12))) as any);
        const geomIndexBase = let_('shIndexBase', clusters.index(clusterBase.add(uint(13))) as any);
        const triCount = let_('shTriCount', clusters.index(clusterBase.add(uint(14))) as any);
        const valid = let_('shValid', triIdx.lessThan(triCount));

        if_(valid, () =>
        {
            const k = let_('shK', triIdx.multiply(3).add(corner));
            const wordIndex = let_('shWordIndex', geomIndexBase.add(k.shiftRight(1)));
            const idxWord = let_('shIdxWord', indices.index(wordIndex) as any);
            const shift = let_('shShift', k.bitAnd(1).shiftLeft(4));
            const localVert = let_('shLocalVert', idxWord.shiftRight(shift).bitAnd(uint(0xffff)));
            const vBase = let_('shVBase', geomVertBase.add(localVert));
            const p = vertexPos.index(vBase) as any;
            const shScale = let_('shTotalScale', s.params.w.multiply(s.instanceTransform.w));
            const worldPos = let_('shWorldPos', p.xyz.multiply(shScale).add(s.instanceTransform.xyz));

            gl_Position.assign(s.lightViewProj.multiply(vec4(worldPos, float(1.0))) as any);
        }).else(() =>
        {
            gl_Position.assign(vec4(float(0.0), float(0.0), float(2.0), float(1.0)));
        });
    }).toWGSL();
}
