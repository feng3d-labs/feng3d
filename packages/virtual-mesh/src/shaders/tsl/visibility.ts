/**
 * Visibility Buffer / 8×8 tile 分类 / 延迟材质解析 / 调试可视化着色器（TSL，M2 #1061 Phase A）。
 *
 * 与 CPU 参考 `quality/visibility.ts` 一一对应：
 * - `vis.vertex` / `vis.fragment`：渲染 r32uint Visibility Buffer（`visId = ((cid+1) << 7) | triIndex`），
 *   并统计 fragment 调用数（overdraw 分子）；`selectedClusters` 高 bit（补洞标记）在此掩码；
 * - `classify`：每线程处理一个 8×8 tile，写 `tileWords[tile]`（空/部分/全覆盖 + 边界位 + covered/valid）；
 * - `resolve`：8×8 工作组分派到每个 tile，逐像素解码 visId → 解析三角形顶点/重心/深度/法线/UV/材质/
 *   腔体等属性写入 `resolvedAttrs`（3×vec4/像素，8×8 对齐 padded 缓冲；空 tile/越界像素写 0）；
 * - `debug.vertex` / `debug.fragment`：全屏调试可视化（1 = Hi-Z 深度热图，2 = Visibility Buffer 簇/三角形色，
 *   3 = 8×8 tile 分类图）。
 */
import {
    abs,
    assign,
    builtin,
    clamp,
    compute,
    cross,
    discard,
    dot,
    float,
    floor,
    forU32_,
    fract,
    fragment,
    gl_Position,
    if_,
    let_,
    mat4,
    max,
    min,
    normalize,
    return_,
    select,
    sin,
    sqrt,
    statement,
    storageBuffer,
    struct,
    texelFetch,
    uint,
    uniform,
    usampler2D,
    uvec2,
    uvec3,
    uvec4,
    var_,
    varying,
    vec3,
    vec4,
    vertex,
} from '@feng3d/tsl';
import type { StructMembers, StructType } from '@feng3d/tsl';
import { atomicAddAt, createAtomicUintArray } from './atomic';
import { HIZ_HEADER_FLOATS } from './hiz';
import { vmRenderUniformsStruct } from './material';

export interface VmVisibilityShaderSet
{
    readonly vertex: string;
    readonly fragment: string;
    readonly depthVertex: string;
    readonly resetStats: string;
    readonly classify: string;
    readonly resolve: string;
    readonly debugVertex: string;
    readonly debugFragment: string;
}

/** 解析 uniform 结构体（160 B：size/params uvec4 + viewProj mat4 + scale vec4 + instanceTransform vec4）。 */
export function vmVisResolveUniformsStruct(): StructType<StructMembers>
{
    return struct('VmVisResolveUniforms', {
        size: uvec4,
        params: uvec4,
        viewProj: mat4,
        scale: vec4,
        /** #1059 跨变换实例共享：xyz=实例平移，w=实例均匀缩放（缺省 0,0,0,1） */
        instanceTransform: vec4,
    });
}

/** 调试可视化 uniform 结构体（32 B）。 */
export function vmVisDebugUniformsStruct(): StructType<StructMembers>
{
    return struct('VmVisDebugUniforms', {
        params: uvec4,
        hiz: uvec4,
    });
}

/** 分类 uniform 结构体（16 B：width/height/tilesX/tilesY）。 */
export function vmVisClassifyUniformsStruct(): StructType<StructMembers>
{
    return struct('VmVisClassifyUniforms', {
        size: uvec4,
    });
}

/** 构建全部 Visibility Buffer 相关着色器 WGSL。 */
export function buildVmVisibilityShaders(): VmVisibilityShaderSet
{
    return {
        vertex: buildVisVertex(),
        fragment: buildVisFragment(),
        depthVertex: buildDepthVertex(),
        resetStats: buildVisStatsReset(),
        classify: buildTileClassify(),
        resolve: buildTileResolve(),
        debugVertex: buildDebugVertex(),
        debugFragment: buildDebugFragment(),
    };
}

/** 深度预通道顶点着色器（只写 gl_Position，无 fragment 阶段；用于 Hi-Z 阶段一可见簇深度）。 */
function buildDepthVertex(): string
{
    const RenderUniforms = vmRenderUniformsStruct();
    const u = RenderUniforms(uniform('vmRenderUniforms', 0, 0)) as any;
    const selected = storageBuffer('selectedClusters', {
        elementType: uint,
        access: 'read',
        group: 0,
        binding: 2,
    });
    const indices = storageBuffer('indices', {
        elementType: uint,
        access: 'read',
        group: 0,
        binding: 5,
    });
    const clusterWords = storageBuffer('clusters', {
        elementType: uint,
        access: 'read',
        group: 0,
        binding: 1,
    });
    const vertexPos = storageBuffer('vertexPos', {
        elementType: vec4,
        access: 'read',
        group: 0,
        binding: 3,
    });
    const vertexIndex = let_('vertexIndex', uint(builtin('gl_VertexID')));
    const instanceIndex = let_('instanceIndex', uint(builtin('gl_InstanceID')));

    return vertex('main', () =>
    {
        const bucket = let_('bucket', vertexIndex.shiftRight(9));
        const local = let_('local', vertexIndex.bitAnd(uint(0x1ff)));
        const triIdx = let_('triIdx', local.divide(3));
        const corner = let_('corner', local.subtract(triIdx.multiply(3)));
        const base = let_(
            'bucketBase',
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
        const rawId = let_('rawClusterId', selected.index(base.add(instanceIndex)) as any);
        const clusterId = let_('clusterId', rawId.bitAnd(uint(0x7fffffff)));
        const clusterBase = let_('clusterBase', clusterId.multiply(20));
        const geomVertBase = let_('geomVertBase', clusterWords.index(clusterBase.add(uint(12))) as any);
        const geomIndexBase = let_('geomIndexBase', clusterWords.index(clusterBase.add(uint(13))) as any);
        const triCount = let_('triCount', clusterWords.index(clusterBase.add(uint(14))) as any);
        const valid = let_('valid', triIdx.lessThan(triCount));

        if_(valid, () =>
        {
            const k = let_('k', triIdx.multiply(3).add(corner));
            const wordIndex = let_('wordIndex', geomIndexBase.add(k.shiftRight(1)));
            const idxWord = let_('idxWord', indices.index(wordIndex) as any);
            const shift = let_('shift', k.bitAnd(1).shiftLeft(4));
            const localVert = let_('localVert', idxWord.shiftRight(shift).bitAnd(uint(0xffff)));
            const vBase = let_('vBase', geomVertBase.add(localVert));
            const p = vertexPos.index(vBase) as any;
            const depthScale = let_('worldScale', u.params.y.multiply(u.instanceTransform.w));
            const worldPos = let_('worldPos', p.xyz.multiply(depthScale).add(u.instanceTransform.xyz));

            gl_Position.assign(u.viewProj.multiply(vec4(worldPos, float(1.0))) as any);
        }).else(() =>
        {
            gl_Position.assign(vec4(float(0.0), float(0.0), float(2.0), float(1.0)));
        });
    }).toWGSL();
}

/** 清零 visStats（4×u32：fragment 计数/保留），在每帧 VisBuffer pass 前运行。 */
function buildVisStatsReset(): string
{
    const visStats = storageBuffer('visStats', {
        elementType: uint,
        access: 'read_write',
        group: 0,
        binding: 0,
        length: 4,
    });
    const grid = uvec3(builtin('global_invocation_id'));

    return compute('main', [64], () =>
    {
        const gid = let_('gid', grid.x);

        if_(gid.lessThan(uint(4)), () =>
        {
            assign(visStats.index(gid) as never, uint(0) as never);
        });
    }).toWGSL();
}

/** Visibility 渲染顶点着色器（与 shade 同解码，额外输出 flat visId；只读 visStats 计数不在顶点用）。 */
function buildVisVertex(): string
{
    const RenderUniforms = vmRenderUniformsStruct();
    const u = RenderUniforms(uniform('vmRenderUniforms', 0, 0)) as any;
    const selected = storageBuffer('selectedClusters', {
        elementType: uint,
        access: 'read',
        group: 0,
        binding: 2,
    });
    const indices = storageBuffer('indices', {
        elementType: uint,
        access: 'read',
        group: 0,
        binding: 5,
    });
    const clusterWords = storageBuffer('clusters', {
        elementType: uint,
        access: 'read',
        group: 0,
        binding: 1,
    });
    const vertexPos = storageBuffer('vertexPos', {
        elementType: vec4,
        access: 'read',
        group: 0,
        binding: 3,
    });
    const debugOff = 0;
    void debugOff;

    const vVisId = uint(varying('vmVisId', { location: 0, interpolation: 'flat' }));
    const vertexIndex = let_('vertexIndex', uint(builtin('gl_VertexID')));
    const instanceIndex = let_('instanceIndex', uint(builtin('gl_InstanceID')));

    const shader = vertex('main', () =>
    {
        const bucket = let_('bucket', vertexIndex.shiftRight(9));
        const local = let_('local', vertexIndex.bitAnd(uint(0x1ff)));
        const triIdx = let_('triIdx', local.divide(3));
        const corner = let_('corner', local.subtract(triIdx.multiply(3)));
        const base = let_(
            'bucketBase',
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
        const rawId = let_('visRawClusterId', selected.index(base.add(instanceIndex)) as any);
        const clusterId = let_('clusterId', rawId.bitAnd(uint(0x7fffffff)));
        const clusterBase = let_('clusterBase', clusterId.multiply(20));
        const geomVertBase = let_('geomVertBase', clusterWords.index(clusterBase.add(uint(12))) as any);
        const geomIndexBase = let_('geomIndexBase', clusterWords.index(clusterBase.add(uint(13))) as any);
        const triCount = let_('triCount', clusterWords.index(clusterBase.add(uint(14))) as any);
        const valid = let_('valid', triIdx.lessThan(triCount));

        if_(valid, () =>
        {
            const k = let_('k', triIdx.multiply(3).add(corner));
            const wordIndex = let_('wordIndex', geomIndexBase.add(k.shiftRight(1)));
            const idxWord = let_('idxWord', indices.index(wordIndex) as any);
            const shift = let_('shift', k.bitAnd(1).shiftLeft(4));
            const localVert = let_('localVert', idxWord.shiftRight(shift).bitAnd(uint(0xffff)));
            const vBase = let_('vBase', geomVertBase.add(localVert));
            const p = vertexPos.index(vBase) as any;
            const modelScale = u.params.y;
            const visScale = let_('visTotalScale', modelScale.multiply(u.instanceTransform.w));
            const worldPos = let_('worldPos', p.xyz.multiply(visScale).add(u.instanceTransform.xyz));

            gl_Position.assign(u.viewProj.multiply(vec4(worldPos, float(1.0))) as any);
            const visId = let_('visId', clusterId.add(uint(1)).shiftLeft(7).bitOr(triIdx));

            assign(vVisId, visId);
        }).else(() =>
        {
            gl_Position.assign(vec4(float(0.0), float(0.0), float(2.0), float(1.0)));
            assign(vVisId, uint(0));
        });
    });

    return shader.toWGSL();
}

/** Visibility 片元着色器：输出 r32uint visId，并 atomicAdd 统计 fragment 调用次数（overdraw 分子）。 */
function buildVisFragment(): string
{
    const vVisId = uint(varying('vmVisId', { location: 0, interpolation: 'flat' }));
    const visStats = createAtomicUintArray('visStats', 6, 4);

    const shader = fragment('main', () =>
    {
        statement(atomicAddAt(visStats, 0, 1));
        return_(vVisId as never);
    }, { outputType: 'u32' });

    return shader.toWGSL();
}

/** 8×8 tile 分类 compute：每线程一个 tile（8×8 像素循环读取 vis 纹理）。 */
function buildTileClassify(): string
{
    const Uniforms = vmVisClassifyUniformsStruct();
    const u = Uniforms(uniform('vmVisClassifyUniforms', 0, 0)) as any;
    const visTex = usampler2D(uniform('visTex', 0, 1), { textureOnly: true });
    const tileWords = storageBuffer('tileWords', {
        elementType: uint,
        access: 'read_write',
        group: 0,
        binding: 2,
    });
    const grid = uvec3(builtin('global_invocation_id'));

    return compute('main', [64], () =>
    {
        const width = let_('clsWidth', u.size.x);
        const height = let_('clsHeight', u.size.y);
        const tilesX = let_('clsTilesX', u.size.z);
        const tilesY = let_('clsTilesY', u.size.w);
        const tileIdx = let_('tileIdx', grid.x);
        const totalTiles = let_('clsTotalTiles', tilesX.multiply(tilesY));

        if_(tileIdx.lessThan(totalTiles), () =>
        {
            const tileX = let_('clsTileX', tileIdx.mod(tilesX));
            const tileY = let_('clsTileY', tileIdx.divide(tilesX));
            const px0 = let_('clsPx0', tileX.multiply(uint(8)));
            const py0 = let_('clsPy0', tileY.multiply(uint(8)));
            const coveredVar = var_('clsCovered', uint(0));
            const validVar = var_('clsValid', uint(0));

            forU32_('clsOy', 0, uint(8), (oy) =>
            {
                forU32_('clsOx', 0, uint(8), (ox) =>
                {
                    const px = let_('clsPx', px0.add(ox));
                    const py = let_('clsPy', py0.add(oy));

                    if_(px.lessThan(width).and(py.lessThan(height)), () =>
                    {
                        assign(validVar, validVar.add(uint(1)));
                        const v = let_('clsVis', texelFetch(visTex, uvec2(px, py)).x);

                        if_(v.equals(uint(0)).equals(false), () =>
                        {
                            assign(coveredVar, coveredVar.add(uint(1)));
                        });
                    });
                });
            });
            const isBoundary = let_(
                'clsBoundary',
                px0.add(uint(8)).greaterThan(width).or(py0.add(uint(8)).greaterThan(height)),
            );
            const isEmpty = let_('clsEmpty', coveredVar.equals(uint(0)));
            const isFull = let_(
                'clsFull',
                coveredVar.equals(validVar).and(validVar.greaterThan(uint(0))).and(isEmpty.equals(false)),
            );
            const classCode = let_('clsClass', select(isEmpty, uint(0), select(isFull, uint(2), uint(1))));
            const boundaryBit = let_('clsBoundaryBit', select(isBoundary, uint(4), uint(0)));
            const word = let_(
                'clsWord',
                classCode
                    .bitOr(boundaryBit)
                    .bitOr(coveredVar.shiftLeft(8))
                    .bitOr(validVar.shiftLeft(16)),
            );

            assign(tileWords.index(tileIdx) as never, word as never);
        });
    }).toWGSL();
}

/** 8×8 tile 延迟材质解析 compute：每 workgroup 一个 tile，逐像素解码 visId 并写 3×vec4 属性。 */
function buildTileResolve(): string
{
    const Uniforms = vmVisResolveUniformsStruct();
    const u = Uniforms(uniform('vmVisResolveUniforms', 0, 0)) as any;
    const visTex = usampler2D(uniform('visTex', 0, 1), { textureOnly: true });
    const tileWords = storageBuffer('tileWords', {
        elementType: uint,
        access: 'read',
        group: 0,
        binding: 2,
    });
    const clusterWords = storageBuffer('clusterWords', {
        elementType: uint,
        access: 'read',
        group: 0,
        binding: 3,
    });
    const vertexPos = storageBuffer('vertexPos', {
        elementType: vec4,
        access: 'read',
        group: 0,
        binding: 4,
    });
    const vertexNormal = storageBuffer('vertexNormal', {
        elementType: uint,
        access: 'read',
        group: 0,
        binding: 5,
    });
    const indices = storageBuffer('indices', {
        elementType: uint,
        access: 'read',
        group: 0,
        binding: 6,
    });
    const resolved = storageBuffer('resolvedAttrs', {
        elementType: vec4,
        access: 'read_write',
        group: 0,
        binding: 7,
    });
    const workgroupId = uvec3(builtin('workgroup_id'));
    const localId = uvec3(builtin('local_invocation_id'));

    return compute('main', [8, 8], () =>
    {
        const tileX = let_('resTileX', workgroupId.x);
        const tileY = let_('resTileY', workgroupId.y);
        const lx = let_('resLx', localId.x);
        const ly = let_('resLy', localId.y);
        const width = let_('resWidth', u.size.x);
        const height = let_('resHeight', u.size.y);
        const tilesX = let_('resTilesX', u.size.z);
        const paddedWidth = let_('resPaddedW', u.params.x);
        const materialCount = let_('resMaterialCount', max(u.params.z, uint(1)));
        const x = let_('resX', tileX.multiply(uint(8)).add(lx));
        const y = let_('resY', tileY.multiply(uint(8)).add(ly));
        const outBase = let_('resOutBase', y.multiply(paddedWidth).add(x).multiply(uint(3)));
        const tileIndex = let_('resTileIndex', tileY.multiply(tilesX).add(tileX));
        const inBounds = let_('resInBounds', x.lessThan(width).and(y.lessThan(height)));
        const word = let_('resTileWord', tileWords.index(tileIndex) as any);
        const tileEmpty = let_('resTileEmpty', word.bitAnd(uint(3)).equals(uint(0)));
        const zero = vec4(float(0.0), float(0.0), float(0.0), float(0.0));

        const writeZero = (): void =>
        {
            assign(resolved.index(outBase) as never, zero);
            assign(resolved.index(outBase.add(uint(1))) as never, zero);
            assign(resolved.index(outBase.add(uint(2))) as never, zero);
        };

        if_(inBounds.and(tileEmpty.equals(false)), () =>
        {
            const visId = let_('resVisId', texelFetch(visTex, uvec2(x, y)).x);
            const visEmpty = let_('resVisEmpty', visId.equals(uint(0)));

            if_(visEmpty, writeZero).else(() =>
            {
                const cid = let_('resClusterId', visId.shiftRight(7).bitAnd(uint(0xfffff)).subtract(uint(1)));
                const triIndex = let_('resTriIndex', visId.bitAnd(uint(0x7f)));
                const clusterBase = let_('resClusterBase', cid.multiply(uint(20)));
                const geomVertBase = let_('resVertBase', clusterWords.index(clusterBase.add(uint(12))) as any);
                const geomIndexBase = let_('resIndexBase', clusterWords.index(clusterBase.add(uint(13))) as any);
                const triCount = let_('resTriCount', clusterWords.index(clusterBase.add(uint(14))) as any);

                if_(triIndex.lessThan(triCount), () =>
                {
                    const modelScale = let_('resScale', u.scale.x);
                    const p0 = var_('resP0', vec3(0.0, 0.0, 0.0));
                    const p1 = var_('resP1', vec3(0.0, 0.0, 0.0));
                    const p2 = var_('resP2', vec3(0.0, 0.0, 0.0));
                    const n0 = var_('resN0', vec3(0.0, 0.0, 1.0));
                    const n1 = var_('resN1', vec3(0.0, 0.0, 1.0));
                    const n2 = var_('resN2', vec3(0.0, 0.0, 1.0));
                    const c0 = var_('resC0', float(0.0));
                    const c1 = var_('resC1', float(0.0));
                    const c2 = var_('resC2', float(0.0));

                    forU32_('resCorner', 0, uint(3), (corner) =>
                    {
                        const k = let_('resK', triIndex.multiply(uint(3)).add(corner));
                        const wordIndex = let_('resWordIndex', geomIndexBase.add(k.shiftRight(uint(1))));
                        const idxWord = let_('resIdxWord', indices.index(wordIndex) as any);
                        const shift = let_('resIdxShift', k.bitAnd(uint(1)).shiftLeft(uint(4)));
                        const localVert = let_('resLocalVert', idxWord.shiftRight(shift).bitAnd(uint(0xffff)));
                        const vBase = let_('resVBase', geomVertBase.add(localVert));
                        const p = vertexPos.index(vBase) as any;
                        const nPacked = let_('resNPacked', vertexNormal.index(vBase) as any);
                        const ox = let_(
                            'resOx',
                            float(nPacked.bitAnd(uint(0xff))).multiply(float(1.0 / 127.0)).subtract(float(128.0 / 127.0)),
                        );
                        const oy = let_(
                            'resOy',
                            float(nPacked.shiftRight(8).bitAnd(uint(0xff))).multiply(float(1.0 / 127.0)).subtract(float(128.0 / 127.0)),
                        );
                        const nz0 = let_('resNz0', float(1.0).subtract(abs(ox)).subtract(abs(oy)));
                        const t = let_('resOctT', max(nz0.negate(), float(0.0)));
                        const nx2 = let_('resNx2', ox.add(select(ox.greaterThanOrEqual(float(0.0)), t.negate(), t)));
                        const ny2 = let_('resNy2', oy.add(select(oy.greaterThanOrEqual(float(0.0)), t.negate(), t)));
                        const nrm = let_('resNormal', normalize(vec3(nx2, ny2, nz0)));
                        const worldP = let_('resWorldP', p.xyz.multiply(modelScale.multiply(u.instanceTransform.w)).add(u.instanceTransform.xyz));

                        if_(corner.equals(uint(0)), () =>
                        {
                            assign(p0, worldP);
                            assign(n0, nrm);
                            assign(c0, p.w);
                        });
                        if_(corner.equals(uint(1)), () =>
                        {
                            assign(p1, worldP);
                            assign(n1, nrm);
                            assign(c1, p.w);
                        });
                        if_(corner.equals(uint(2)), () =>
                        {
                            assign(p2, worldP);
                            assign(n2, nrm);
                            assign(c2, p.w);
                        });
                    });

                    // 投影三顶点（clip → NDC → 屏幕像素）
                    const clip0 = let_('resClip0', u.viewProj.multiply(vec4(p0, float(1.0))) as any);
                    const clip1 = let_('resClip1', u.viewProj.multiply(vec4(p1, float(1.0))) as any);
                    const clip2 = let_('resClip2', u.viewProj.multiply(vec4(p2, float(1.0))) as any);
                    const wMin = let_('resWMin', min(min(clip0.w, clip1.w), clip2.w));
                    const wOk = let_('resWOk', wMin.greaterThan(float(1e-6)));
                    const sx0 = let_('resSx0', clip0.x.divide(clip0.w).multiply(float(0.5)).add(float(0.5)).multiply(float(width)));
                    const sy0 = let_('resSy0', float(0.5).subtract(clip0.y.divide(clip0.w).multiply(float(0.5))).multiply(float(height)));
                    const sz0 = let_('resSz0', clip0.z.divide(clip0.w));
                    const sx1 = let_('resSx1', clip1.x.divide(clip1.w).multiply(float(0.5)).add(float(0.5)).multiply(float(width)));
                    const sy1 = let_('resSy1', float(0.5).subtract(clip1.y.divide(clip1.w).multiply(float(0.5))).multiply(float(height)));
                    const sz1 = let_('resSz1', clip1.z.divide(clip1.w));
                    const sx2 = let_('resSx2', clip2.x.divide(clip2.w).multiply(float(0.5)).add(float(0.5)).multiply(float(width)));
                    const sy2 = let_('resSy2', float(0.5).subtract(clip2.y.divide(clip2.w).multiply(float(0.5))).multiply(float(height)));
                    const sz2 = let_('resSz2', clip2.z.divide(clip2.w));
                    const cx = let_('resCx', float(x).add(float(0.5)));
                    const cy = let_('resCy', float(y).add(float(0.5)));
                    const denom = let_(
                        'resDenom',
                        sy1.subtract(sy2).multiply(sx0.subtract(sx2)).add(sx2.subtract(sx1).multiply(sy0.subtract(sy2))),
                    );
                    const denomOk = let_('resDenomOk', abs(denom).greaterThan(float(1e-12)));

                    if_(wOk.and(denomOk), () =>
                    {
                        const safeDenom = let_('resSafeDenom', select(denomOk, denom, float(1.0)));
                        const b0 = let_(
                            'resB0',
                            sy1.subtract(sy2).multiply(cx.subtract(sx2)).add(sx2.subtract(sx1).multiply(cy.subtract(sy2))).divide(safeDenom),
                        );
                        const b1 = let_(
                            'resB1',
                            sy2.subtract(sy0).multiply(cx.subtract(sx2)).add(sx0.subtract(sx2).multiply(cy.subtract(sy2))).divide(safeDenom),
                        );
                        const b2 = let_('resB2', float(1.0).subtract(b0).subtract(b1));
                        const depth = let_('resDepth', b0.multiply(sz0).add(b1.multiply(sz1)).add(b2.multiply(sz2)));
                        const cavity = let_('resCavity', b0.multiply(c0).add(b1.multiply(c1)).add(b2.multiply(c2)));
                        const nx = let_('resNx', b0.multiply(n0.x).add(b1.multiply(n1.x)).add(b2.multiply(n2.x)));
                        const ny = let_('resNy', b0.multiply(n0.y).add(b1.multiply(n1.y)).add(b2.multiply(n2.y)));
                        const nz = let_('resNz', b0.multiply(n0.z).add(b1.multiply(n1.z)).add(b2.multiply(n2.z)));
                        const nLen = let_('resNLen', max(sqrt(nx.multiply(nx).add(ny.multiply(ny)).add(nz.multiply(nz))), float(1e-12)));
                        const wp = let_('resWorldPos', p0.multiply(b0).add(p1.multiply(b1)).add(p2.multiply(b2)));
                        // 切空间基（与 CPU 参考同公式）
                        const e1Raw = let_('resE1Raw', p1.subtract(p0));
                        const e1Len = let_('resE1Len', max(sqrt(dot(e1Raw, e1Raw)), float(1e-12)));
                        const e1 = let_('resE1', select(sqrt(dot(e1Raw, e1Raw)).greaterThan(float(1e-12)), e1Raw.divide(e1Len), vec3(1.0, 0.0, 0.0)));
                        const e2RawA = let_('resE2RawA', p1.subtract(p0));
                        const e2RawB = let_('resE2RawB', p2.subtract(p0));
                        const gnRaw = let_('resGnRaw', cross(e2RawA, e2RawB));
                        const gnLen = let_('resGnLen', max(sqrt(dot(gnRaw, gnRaw)), float(1e-12)));
                        const gn = let_('resGn', select(sqrt(dot(gnRaw, gnRaw)).greaterThan(float(1e-12)), gnRaw.divide(gnLen), vec3(0.0, 0.0, 1.0)));
                        const e2Raw = let_('resE2Raw', cross(gn, e1));
                        const e2Len = let_('resE2Len', max(sqrt(dot(e2Raw, e2Raw)), float(1e-12)));
                        const e2 = let_('resE2', select(sqrt(dot(e2Raw, e2Raw)).greaterThan(float(1e-12)), e2Raw.divide(e2Len), vec3(0.0, 1.0, 0.0)));
                        const delta = let_('resDelta', wp.subtract(p0));
                        const uvU = let_('resUu', dot(delta, e1));
                        const uvV = let_('resUv', dot(delta, e2));
                        const matIdx = let_('resMat', select(materialCount.greaterThan(uint(1)), float(cid.mod(materialCount)), float(0.0)));

                        assign(resolved.index(outBase) as never, vec4(b0, b1, depth, cavity));
                        assign(resolved.index(outBase.add(uint(1))) as never, vec4(nx.divide(nLen), ny.divide(nLen), nz.divide(nLen), matIdx));
                        assign(resolved.index(outBase.add(uint(2))) as never, vec4(uvU, uvV, float(triIndex), float(cid)));
                    }).else(writeZero);
                }).else(writeZero);
            });
        }).else(writeZero);
    }).toWGSL();
}

/** 全屏调试三角形顶点着色器（gl_VertexID → 覆盖屏幕的大三角形）。 */
function buildDebugVertex(): string
{
    const vid = uint(builtin('gl_VertexID'));

    return vertex('main', () =>
    {
        // 三角形 0: (-1,-1) 1: (3,-1) 2: (-1,3)
        const x = let_('dbgX', select(vid.equals(uint(0)), float(-1.0), select(vid.equals(uint(1)), float(3.0), float(-1.0))));
        const y = let_('dbgY', select(vid.equals(uint(0)), float(-1.0), select(vid.equals(uint(1)), float(-1.0), float(3.0))));

        gl_Position.assign(vec4(x, y, float(0.0), float(1.0)));
    }).toWGSL();
}

/**
 * 全屏调试片元着色器：mode 1 = Hi-Z 深度热图（r32float mip0），
 * mode 2 = Visibility Buffer 簇/三角形伪彩色，mode 3 = 8×8 tile 分类图（空/部分/全覆盖 + 边界 + 网格线）。
 */
function buildDebugFragment(): string
{
    const Uniforms = vmVisDebugUniformsStruct();
    const u = Uniforms(uniform('vmVisDebugUniforms', 0, 0)) as any;
    const visTex = usampler2D(uniform('debugVisTex', 0, 1), { textureOnly: true });
    const tileWords = storageBuffer('tileWords', {
        elementType: uint,
        access: 'read',
        group: 0,
        binding: 2,
    });
    const hizPyramid = storageBuffer('hizPyramid', {
        elementType: float,
        access: 'read',
        group: 0,
        binding: 3,
    });
    const fragCoord = vec4(builtin('gl_FragCoord'));

    const shader = fragment('main', () =>
    {
        const outColor = var_('dbgColor', vec3(0.02, 0.03, 0.05));
        const fx = let_('dbgFx', uint(floor(fragCoord.x)));
        const fy = let_('dbgFy', uint(floor(fragCoord.y)));
        const width = let_('dbgWidth', max(u.params.y, uint(1)));
        const height = let_('dbgHeight', max(u.params.z, uint(1)));
        const cx = let_('dbgCx', min(fx, width.subtract(uint(1))));
        const cy = let_('dbgCy', min(fy, height.subtract(uint(1))));
        const mode = let_('dbgMode', u.params.x);

        if_(mode.equals(uint(1)), () =>
        {
            const hizIdx = let_('dbgHizIdx', uint(HIZ_HEADER_FLOATS).add(cy.multiply(width)).add(cx));
            const d = let_('dbgDepth', hizPyramid.index(hizIdx) as never) as any;
            // 深度对比度增强（标准 [0,1] 深度下几何通常 0.95~0.999；空像素 = 1 → 深色）
            const inv = let_('dbgInvDepth', max(float(1.0).subtract(d), float(0.0)));
            const t = let_('dbgT', clamp(sqrt(inv).multiply(float(18.0)), float(0.0), float(1.0)));
            // 热图：近（遮挡物/近几何）→ 暖色高亮，远（空/1）→ 深蓝
            const r = let_('dbgR', t.multiply(float(0.95)).add(float(0.05)));
            const g = let_('dbgG', t.multiply(t).multiply(float(0.85)).add(float(0.08)));
            const b = let_('dbgB', float(0.22).add(t.multiply(float(0.18))));

            assign(outColor, vec3(r, g, b));
        });

        if_(mode.equals(uint(2)), () =>
        {
            const vis = let_('dbgVis', texelFetch(visTex, uvec2(cx, cy)).x);
            const empty = let_('dbgVisEmpty', vis.equals(uint(0)));

            if_(empty, () =>
            {
                assign(outColor, vec3(0.03, 0.04, 0.07));
            }).else(() =>
            {
                const cid = let_('dbgCid', vis.shiftRight(7).bitAnd(uint(0xfffff)));
                const tri = let_('dbgTri', vis.bitAnd(uint(0x7f)));
                const h1 = let_('dbgH1', fract(sin(float(cid).multiply(float(12.9898))).multiply(float(43758.5453))));
                const h2 = let_('dbgH2', fract(sin(float(cid).multiply(float(39.3468)).add(float(tri).multiply(float(1.7)))).multiply(float(24634.6345))));
                const h3 = let_('dbgH3', fract(sin(float(tri).multiply(float(73.1569)).add(float(cid).multiply(float(0.31)))).multiply(float(56445.2345))));

                assign(outColor, vec3(float(0.2).add(h1.multiply(float(0.8))), float(0.2).add(h2.multiply(float(0.8))), float(0.2).add(h3.multiply(float(0.8)))));
            });
        });

        if_(mode.equals(uint(3)), () =>
        {
            const tileX = let_('dbgTileX', cx.shiftRight(3));
            const tileY = let_('dbgTileY', cy.shiftRight(3));
            const tilesX = let_('dbgTilesX', max(u.hiz.x, uint(1)));
            const word = let_('dbgTileWord', tileWords.index(tileY.multiply(tilesX).add(tileX)) as any);
            const classCode = let_('dbgClass', word.bitAnd(uint(3)));
            const boundary = let_('dbgBoundary', word.bitAnd(uint(4)).equals(uint(4)));
            const covered = let_('dbgCovered', word.shiftRight(8).bitAnd(uint(0xff)));
            const baseColorR: any = var_('dbgCr', float(0.02));
            const baseColorG: any = var_('dbgCg', float(0.04));
            const baseColorB: any = var_('dbgCb', float(0.08));

            if_(classCode.equals(uint(1)), () =>
            {
                assign(baseColorR, float(0.95));
                assign(baseColorG, float(0.72));
                assign(baseColorB, float(0.08));
            });
            if_(classCode.equals(uint(2)), () =>
            {
                assign(baseColorR, float(0.08));
                assign(baseColorG, float(0.82));
                assign(baseColorB, float(0.32));
            });
            // 覆盖度调制 + 8×8 网格线 + 边界 tile 红色描边
            const coverFactor = let_('dbgCoverFactor', float(0.45).add(float(covered).divide(float(64.0)).multiply(float(0.55))));
            const grid = let_('dbgGrid', cx.bitAnd(uint(7)).equals(uint(0)).or(cy.bitAnd(uint(7)).equals(uint(0))));
            const edge = let_('dbgEdge', boundary.and(cx.bitAnd(uint(7)).equals(uint(7)).or(cy.bitAnd(uint(7)).equals(uint(7)))));
            const factor = let_('dbgFactor', select(grid, float(1.25), coverFactor));

            assign(outColor, vec3(
                select(edge, float(0.95), baseColorR.multiply(factor)),
                select(edge, float(0.15), baseColorG.multiply(factor)),
                select(edge, float(0.12), baseColorB.multiply(factor)),
            ));
        });

        if_(outColor.x.lessThan(float(-1000.0)), () =>
        {
            discard();
        });
        return_(vec4(outColor, float(1.0)));
    });

    return shader.toWGSL();
}
