/**
 * Hi-Z 金字塔生成着色器（TSL）与保守球体遮挡测试片段（cull phase1 / phase2 复用）。
 *
 * 与 CPU 参考 `quality/hiz.ts` 同一契约：
 * - 深度为 WebGPU 标准 NDC `[0,1]`（空/清屏 = 1），每级存覆盖区域最大深度；
 * - 非 2 次幂尺寸：最后一行/列的 reduce 覆盖余下所有源 texel（保守，不丢边缘像素）；
 * - 金字塔存于**单个 storage buffer**（`array<f32>`）：
 *   - 头部 64 个 float：`[0]=mipCount`，第 m 级元数据位于 `1+m*3 .. 3+m*3`（width, height, offset）；
 *   - 数据区从 offset 64 开始，按 mip 顺序连续存放各级 `maxDepth`；
 *   - 这样可避免同一纹理不同 mip 视图在读写同 dispatch 的别名/子资源校验问题（WebGPU 1.0 Core），
 *     且 GPU 回读只需一次 `readBuffer`，与 CPU 参考天然同口径。
 */
import {
    assign,
    builtin,
    clamp,
    compute,
    depthSampler,
    float,
    floor,
    forU32_,
    let_,
    log2,
    max,
    min,
    select,
    sqrt,
    storageBuffer,
    struct,
    texelFetch,
    uniform,
    uint,
    uvec2,
    uvec3,
    var_,
    vec4,
    if_,
} from '@feng3d/tsl';

export interface VmHizShaderSet
{
    readonly mip0: string;
    readonly reduce: string;
}

/** 金字塔 storage buffer 头部保留的 float 数量（1 + 16 mip × 3 + 余量）。 */
export const HIZ_HEADER_FLOATS = 64;

/** Hi-Z 参数 uniform 结构体（32 B）。 */
export function buildHizUniformStruct()
{
    return struct('VmHizUniforms', {
        srcW: uint,
        srcH: uint,
        dstW: uint,
        dstH: uint,
        srcOffset: uint,
        dstOffset: uint,
        mip: uint,
        mipCount: uint,
    });
}

interface HizUniformValues
{
    readonly srcW: ReturnType<typeof uint>;
    readonly srcH: ReturnType<typeof uint>;
    readonly dstW: ReturnType<typeof uint>;
    readonly dstH: ReturnType<typeof uint>;
    readonly srcOffset: ReturnType<typeof uint>;
    readonly dstOffset: ReturnType<typeof uint>;
    readonly mip: ReturnType<typeof uint>;
    readonly mipCount: ReturnType<typeof uint>;
}

function readHizUniforms(): HizUniformValues
{
    const Uniforms = buildHizUniformStruct();

    return Uniforms(uniform('vmHizUniforms', 0, 0)) as unknown as HizUniformValues;
}

/** 生成 Hi-Z mip0 与 reduce 两个 compute WGSL（workgroup 8×8）。 */
export function buildVmHizShaders(): VmHizShaderSet
{
    return {
        mip0: buildHizMip0(),
        reduce: buildHizReduce(),
    };
}

/** mip0：从 depth32float 深度附件读取全分辨率深度写入金字塔 mip0 区段。 */
function buildHizMip0(): string
{
    const params = readHizUniforms();
    const depth = depthSampler(uniform('hizDepth', 0, 1));
    const hizPyramid = storageBuffer('hizPyramid', {
        elementType: float,
        access: 'read_write',
        group: 0,
        binding: 2,
    });
    const gid = uvec3(builtin('global_invocation_id'));

    return compute('main', [8, 8], () =>
    {
        if_(gid.x.lessThan(params.dstW).and(gid.y.lessThan(params.dstH)), () =>
        {
            const sx = let_('sx', min(gid.x, params.srcW.subtract(uint(1))));
            const sy = let_('sy', min(gid.y, params.srcH.subtract(uint(1))));
            const d = let_('hizSrcDepth', texelFetch(depth, uvec2(sx, sy), 0));
            const dstIdx = let_(
                'hizDstIdx',
                params.dstOffset.add(gid.y.multiply(params.dstW)).add(gid.x),
            );

            assign(hizPyramid.index(dstIdx) as never, d as never);
        });
    }).toWGSL();
}

/** reduce：从金字塔上一级 2×2（末 texel 吸收余量）取最大写下一级。 */
function buildHizReduce(): string
{
    const params = readHizUniforms();
    const hizPyramid = storageBuffer('hizPyramid', {
        elementType: float,
        access: 'read_write',
        group: 0,
        binding: 1,
    });
    const gid = uvec3(builtin('global_invocation_id'));

    return compute('main', [8, 8], () =>
    {
        if_(gid.x.lessThan(params.dstW).and(gid.y.lessThan(params.dstH)), () =>
        {
            const maxX = let_('hizMaxX', params.srcW.subtract(uint(1)));
            const maxY = let_('hizMaxY', params.srcH.subtract(uint(1)));
            // 源尺寸按 ceil 半缩（每级 width = ceil(prev/2)），因此每个输出 texel 恰好覆盖 2×2（末行/列可为 1×1）
            const sx0 = let_('hizSX0', min(gid.x.multiply(uint(2)), maxX));
            const sy0 = let_('hizSY0', min(gid.y.multiply(uint(2)), maxY));
            const sx1 = let_('hizSX1', min(sx0.add(uint(1)), maxX));
            const sy1 = let_('hizSY1', min(sy0.add(uint(1)), maxY));
            const srcRow0 = let_('hizSrcRow0', params.srcOffset.add(sy0.multiply(params.srcW)));
            const srcRow1 = let_('hizSrcRow1', params.srcOffset.add(sy1.multiply(params.srcW)));
            const d00 = let_('hizD00', hizPyramid.index(srcRow0.add(sx0)) as never);
            const d10 = let_('hizD10', hizPyramid.index(srcRow0.add(sx1)) as never);
            const d01 = let_('hizD01', hizPyramid.index(srcRow1.add(sx0)) as never);
            const d11 = let_('hizD11', hizPyramid.index(srcRow1.add(sx1)) as never);
            const d = let_('hizD', max(max(d00, d10), max(d01, d11)));
            const dstIdx = let_(
                'hizDstIdx',
                params.dstOffset.add(gid.y.multiply(params.dstW)).add(gid.x),
            );

            assign(hizPyramid.index(dstIdx) as never, d as never);
        });
    }).toWGSL();
}

/** 供 cull/phase2 复用的遮挡测试参数。 */
export interface EmitHizOcclusionInput
{
    /** 只读 Hi-Z 金字塔 storage buffer（`array<f32>`，头部 64 float 元数据） */
    readonly hizPyramid: unknown;
    /** 列主序 view 矩阵表达式 */
    readonly viewMat: unknown;
    /** 列主序 proj 矩阵表达式 */
    readonly projMat: unknown;
    /** 世界空间球心（已乘 modelScale） */
    readonly center: unknown;
    /** 世界空间球半径（已乘 modelScale） */
    readonly radius: unknown;
    /** Hi-Z mip0 宽/高与最大 mip（u32 表达式） */
    readonly hizW: unknown;
    readonly hizH: unknown;
    readonly maxMip: unknown;
    /** 球体被完全遮挡时执行的语句（在当前嵌套 if 作用域内） */
    readonly onOccluded: () => void;
}

function varFloat(name: string, init: number): any
{
    return var_(name, float(init)) as any;
}

function assignFloat(target: any, value: any): void
{
    assign(target, value);
}

interface TangentRange
{
    readonly minNdc: any;
    readonly maxNdc: any;
}

/** 计算球体在单轴（x/z 或 y/z 平面）的保守切线投影 NDC 范围。 */
function computeTangentRange(prefix: string, coord: any, z: any, r: any, p: any): TangentRange
{
    const l2 = let_(`${prefix}L2`, coord.multiply(coord).add(z.multiply(z)));
    const minNdcVar = varFloat(`${prefix}MinNdc`, -1.0);
    const maxNdcVar = varFloat(`${prefix}MaxNdc`, 1.0);

    if_(l2.greaterThan(r.multiply(r)).and(l2.greaterThan(float(1e-12))), () =>
    {
        const invL = let_(`${prefix}InvL`, float(1.0).divide(sqrt(l2)));
        const u = let_(`${prefix}U`, coord.multiply(invL));
        const uz = let_(`${prefix}Uz`, z.multiply(invL));
        const sinA = let_(`${prefix}SinA`, min(r.multiply(invL), float(1.0)));
        const cosA = let_(`${prefix}CosA`, sqrt(max(float(1.0).subtract(sinA.multiply(sinA)), float(0.0))));
        const left = let_(`${prefix}Left`, u.multiply(cosA).subtract(uz.multiply(sinA)));
        const leftZ = let_(`${prefix}LeftZ`, uz.multiply(cosA).add(u.multiply(sinA)));
        const right = let_(`${prefix}Right`, u.multiply(cosA).add(uz.multiply(sinA)));
        const rightZ = let_(`${prefix}RightZ`, uz.multiply(cosA).subtract(u.multiply(sinA)));

        if_(leftZ.greaterThan(float(1e-4)), () =>
        {
            assignFloat(minNdcVar, p.multiply(left.divide(leftZ)));
        });
        if_(rightZ.greaterThan(float(1e-4)), () =>
        {
            assignFloat(maxNdcVar, p.multiply(right.divide(rightZ)));
        });
    });

    return { minNdc: minNdcVar, maxNdc: maxNdcVar };
}

/**
 * 生成保守球体 Hi-Z 遮挡测试（与 CPU `testSphereOccludedByHiz` 同公式）。
 *
 * 仅在「球体不与近平面相交 + 屏幕矩形非空 + 球体最近深度 > 矩形内最大深度 + 相对偏置」时
 * 调用 `onOccluded`；所有中间量用 `let_` 限定作用域，不产生无条件语句。
 */
export function emitHizSphereOcclusion(input: EmitHizOcclusionInput): void
{
    const hizPyramid = input.hizPyramid as any;
    const viewMat = input.viewMat as any;
    const projMat = input.projMat as any;
    const center = input.center as any;
    const radius = input.radius as any;
    const hizW = input.hizW as any;
    const hizH = input.hizH as any;

    const viewC = let_('hizViewC', viewMat.multiply(vec4(center, float(1.0)))) as any;
    const vx = let_('hizVx', viewC.x);
    const vy = let_('hizVy', viewC.y);
    const z = let_('hizZ', viewC.z.negate());
    const r = let_('hizR', radius);
    const p22 = let_('hizP22', projMat.index(2).z);
    const p32 = let_('hizP32', projMat.index(3).z);
    const near = let_('hizNear', p32.divide(p22));

    if_(z.subtract(r).greaterThan(near.multiply(float(1.0001))), () =>
    {
        const p00 = let_('hizP00', projMat.index(0).x);
        const p11 = let_('hizP11', projMat.index(1).y);
        const xRange = computeTangentRange('hizX', vx, z, r, p00);
        const yRange = computeTangentRange('hizY', vy, z, r, p11);
        const uvMinX0 = let_('hizUvMinX0', clamp(xRange.minNdc.multiply(float(0.5)).add(float(0.5)), float(0.0), float(1.0)));
        const uvMaxX0 = let_('hizUvMaxX0', clamp(xRange.maxNdc.multiply(float(0.5)).add(float(0.5)), float(0.0), float(1.0)));
        const uvMinY0 = let_('hizUvMinY0', clamp(float(0.5).subtract(yRange.maxNdc.multiply(float(0.5))), float(0.0), float(1.0)));
        const uvMaxY0 = let_('hizUvMaxY0', clamp(float(0.5).subtract(yRange.minNdc.multiply(float(0.5))), float(0.0), float(1.0)));
        const wF = let_('hizWF', float(hizW));
        const hF = let_('hizHF', float(hizH));
        const guard = float(0.5);
        const uvMinX = let_('hizUvMinX', max(uvMinX0.subtract(guard.divide(wF)), float(0.0)));
        const uvMaxX = let_('hizUvMaxX', min(uvMaxX0.add(guard.divide(wF)), float(1.0)));
        const uvMinY = let_('hizUvMinY', max(uvMinY0.subtract(guard.divide(hF)), float(0.0)));
        const uvMaxY = let_('hizUvMaxY', min(uvMaxY0.add(guard.divide(hF)), float(1.0)));

        if_(uvMaxX.greaterThan(uvMinX).and(uvMaxY.greaterThan(uvMinY)), () =>
        {
            const zNearSphere = let_('hizZNearSphere', z.subtract(r));
            const minDepth = let_('hizMinDepth', p22.multiply(zNearSphere.negate()).add(p32).divide(zNearSphere));
            const rectW = let_('hizRectW', uvMaxX.subtract(uvMinX).multiply(wF));
            const rectH = let_('hizRectH', uvMaxY.subtract(uvMinY).multiply(hF));
            const maxRect = let_('hizMaxRect', max(rectW, rectH));
            const mipF = let_(
                'hizMipF',
                select(
                    maxRect.greaterThan(float(3.0)),
                    min(float(input.maxMip as any), max(float(1.0), floor(log2(maxRect.divide(float(3.0)))))),
                    float(0.0),
                ),
            );
            const mip = let_('hizMip', uint(mipF));
            // 头部元数据：1 + mip*3 → width, height, offset；数据区 offset 以 float 为单位
            const hdrBase = let_('hizHdrBase', uint(1).add(mip.multiply(uint(3))));
            const hdrW = let_('hizHdrW', uint(hizPyramid.index(hdrBase) as never));
            const hdrH = let_('hizHdrH', uint(hizPyramid.index(hdrBase.add(uint(1))) as never));
            const hdrOff = let_('hizHdrOff', uint(hizPyramid.index(hdrBase.add(uint(2))) as never));
            const mipWF = let_('hizMipWF', float(hdrW));
            const mipHF = let_('hizMipHF', float(hdrH));
            const x0 = let_('hizX0', min(uint(floor(uvMinX.multiply(mipWF))), hdrW.subtract(uint(1))));
            const x1 = let_('hizX1', min(uint(floor(uvMaxX.multiply(mipWF))), hdrW.subtract(uint(1))));
            const y0 = let_('hizY0', min(uint(floor(uvMinY.multiply(mipHF))), hdrH.subtract(uint(1))));
            const y1 = let_('hizY1', min(uint(floor(uvMaxY.multiply(mipHF))), hdrH.subtract(uint(1))));
            const spanX = let_('hizSpanX', x1.subtract(x0).add(uint(1)));
            const spanY = let_('hizSpanY', y1.subtract(y0).add(uint(1)));
            const maxDVar = varFloat('hizMaxD', 0.0);

            forU32_('hizGy', 0, spanY, (hy) =>
            {
                forU32_('hizGx', 0, spanX, (hx) =>
                {
                    const px = let_('hizPx', x0.add(hx));
                    const py = let_('hizPy', y0.add(hy));
                    const safePx = let_('hizSafePx', min(px, hdrW.subtract(uint(1))));
                    const safePy = let_('hizSafePy', min(py, hdrH.subtract(uint(1))));
                    const dataIdx = let_('hizDataIdx', hdrOff.add(safePy.multiply(hdrW)).add(safePx));
                    const d = let_('hizD', hizPyramid.index(dataIdx) as never);

                    assignFloat(maxDVar, max(maxDVar, d));
                });
            });
            const bias = let_('hizBias', float(0.00001).add(float(0.0005).multiply(max(float(1.0).subtract(maxDVar), float(0.0)))));
            const biasTotal = let_('hizBiasTotal', maxDVar.add(bias));

            if_(minDepth.greaterThan(biasTotal), () =>
            {
                input.onOccluded();
            });
        });
    });
}
