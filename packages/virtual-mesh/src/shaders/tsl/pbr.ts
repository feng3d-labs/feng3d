/**
 * 虚拟几何 PBR 贴图光照着色（M2 #1061 Phase B 完整整合；feng3d 原创 MIT）。
 *
 * 相对 #1060 Phase B 最小演示的补全：
 * - 材质参数：baseColorFactor / metallicFactor / roughnessFactor / emissiveStrength /
 *   normalScale / occlusionStrength / alphaCutoff + 光照/环境色/阴影强度；
 * - 贴图通道：VTC1 baseColor（sRGB 硬件解码）/ normal（切线空间 XY+重建 Z，triplanar 白化混合）/
 *   orm（R=AO, G=roughness, B=metallic）/ emissive；linear + mipmap + 各向异性 4 采样器；
 * - 金属度-粗糙度 BRDF：GGX NDF + Smith-Schlick G + Schlick Fresnel（能量守恒近似）；
 * - 阴影：方向光 2048²（可回退 1024²）depth32float 阴影贴图 + sampler_comparison 3×3 PCF，
 *   偏置按纹素世界尺寸归一化（`quality/shadow.ts`，修复 VM #9 世界绝对偏移尺度风险）；
 * - 环境光/最小 IBL：天空/地面半球环境漫反射 + 反射方向环境高光近似（Fresnel 粗糙度）；
 * - 输出：`postProcess` 开启时输出线性 HDR 到 rgba16float 目标（由后处理全屏 pass 做 ACES + sRGB）；
 *   关闭时片元内联同一 ACES + sRGB 编码直写画布（两条路径画面一致）；
 * - 支持两种顶点路径：簇间接绘制（`DrawIndexedIndirect` 4 桶）与逐三角形剔除后的
 *   可见三角形表间接绘制（`DrawIndirect`：3 顶点 × 可见三角形数）；片元完全相同。
 */
import {
    abs,
    builtin,
    clamp,
    discard,
    dot,
    float,
    fract,
    fragment,
    gl_Position,
    if_,
    let_,
    max,
    mix,
    normalize,
    pow,
    reflect,
    return_,
    sampler2D,
    samplerCube,
    samplerComparison,
    select,
    sqrt,
    storageBuffer,
    struct,
    texture,
    textureSampleCompare,
    uint,
    uniform,
    var_,
    varying,
    vec2,
    vec3,
    vec4,
    vertex,
} from '@feng3d/tsl';
import type { StructMembers, StructType } from '@feng3d/tsl';
import { vmRenderUniformsStruct, type VmRenderShaderSet } from './material';
import { vmShadowUniformsStruct } from './shadow';
import { acesToneMapVec3, srgbEncodeVec3 } from './tonemap';

/** 阴影贴图尺寸（与 `quality/shadow.ts` `VM_SHADOW_MAP_SIZE` 一致：默认 2048²，可回退 1024²） */
export const VM_PBR_SHADOW_MAP_SIZE = 2048;

/** PBR 材质 uniform 结构体（160 B）：材质参数 + 光照/环境色 + 输出/阴影开关 + Phase C 材质变换/IBL。 */
export function vmPbrMaterialUniformsStruct(): StructType<StructMembers>
{
    return struct('VmPbrMaterialUniforms', {
        baseColorFactor: vec4,
        /** x=metallicFactor, y=roughnessFactor, z=emissiveStrength, w=normalScale */
        params: vec4,
        /** x=occlusionStrength, y=alphaCutoff, z=postProcessEnabled(1=输出线性 HDR), w=shadowEnabled */
        params2: vec4,
        /** rgb=方向光颜色, w=intensity */
        lightColor: vec4,
        /** rgb=天空半球色, w=intensity */
        ambientSky: vec4,
        /** rgb=地面半球色, w=intensity */
        ambientGround: vec4,
        /** x=uvScale(triplanar 重复尺度), y=uvOffsetX, z=uvOffsetY, w=iblEnabled(1=采样 cubemap) */
        params3: vec4,
        /** x=environmentIntensity, y=envMaxLod(0=无 mip), z=reserved, w=reserved */
        params4: vec4,
    });
}

/** 八面体法线解码 + 世界空间位置/法线（与 material.ts / shadow.ts 同一公式）。 */
export function buildVmPbrVertexMain(mode: 'cluster' | 'triangle')
{
    const RenderUniforms = vmRenderUniformsStruct();
    const u = RenderUniforms(uniform('vmRenderUniforms', 0, 0)) as any;
    const clusters = storageBuffer('clusters', { elementType: uint, access: 'read', group: 0, binding: 1 });
    const selected = storageBuffer('selectedClusters', { elementType: uint, access: 'read', group: 0, binding: 2 });
    const vertexPos = storageBuffer('vertexPos', { elementType: vec4, access: 'read', group: 0, binding: 3 });
    const vertexNormal = storageBuffer('vertexNormal', { elementType: uint, access: 'read', group: 0, binding: 4 });
    const indices = storageBuffer('indices', { elementType: uint, access: 'read', group: 0, binding: 5 });
    // 逐三角形剔除路径：可见三角形记录表（打包 clusterId<<7 | triIndex）
    const visibleTris = mode === 'triangle'
        ? storageBuffer('visibleTris', { elementType: uint, access: 'read', group: 0, binding: 18 })
        : null;
    const vWorldPos = vec3(varying('vmWorldPos', 0));
    const vWorldNormal = vec3(varying('vmWorldNormal', 1));
    const vDebug = vec4(varying('vmDebug', 2));
    const vBary = vec3(varying('vmBary', 3));
    const vPhase = float(varying('vmPhase', 4));
    const vertexIndex = let_('vertexIndex', uint(builtin('gl_VertexID')));
    const instanceIndex = let_('instanceIndex', uint(builtin('gl_InstanceID')));

    return () =>
    {
        // ---- 簇/三角形/角点解析 ----
        let clusterId: any;
        let triIdx: any;
        let corner: any;
        let valid: any;
        let phase: any;

        if (mode === 'cluster')
        {
            const bucket = let_('bucket', vertexIndex.shiftRight(9));
            const local = let_('local', vertexIndex.bitAnd(uint(0x1ff)));

            triIdx = let_('triIdx', local.divide(3));
            corner = let_('corner', local.subtract(triIdx.multiply(3)));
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
            const rawEntry = let_('rawEntry', selected.index(base.add(instanceIndex)) as any);

            clusterId = let_('clusterId', rawEntry.bitAnd(uint(0x7fffffff)));
            phase = let_('phaseFlag', rawEntry.shiftRight(31));
            const clusterBaseForCount = let_('clusterBaseCount', clusterId.multiply(20));
            const triCount = let_('triCount', clusters.index(clusterBaseForCount.add(uint(14))) as any);

            valid = let_('valid', triIdx.lessThan(triCount));
        }
        else
        {
            const record = let_('triRecord', visibleTris!.index(instanceIndex) as any);

            clusterId = let_('triClusterId', record.shiftRight(uint(7)));
            triIdx = let_('triTriIdx', record.bitAnd(uint(0x7f)));
            corner = let_('triCorner', vertexIndex);
            valid = let_('triValid', vertexIndex.lessThan(uint(3)));
            phase = let_('triPhase', uint(0));
        }

        if_(valid, () =>
        {
            const clusterBase = let_('clusterBase', clusterId.multiply(20));
            const geomVertBase = let_('geomVertBase', clusters.index(clusterBase.add(uint(12))) as any);
            const geomIndexBase = let_('geomIndexBase', clusters.index(clusterBase.add(uint(13))) as any);
            const geomPacked = let_('geomPacked', clusters.index(clusterBase.add(uint(15))) as any);
            const k = let_('k', triIdx.multiply(3).add(corner));
            const wordIndex = let_('wordIndex', geomIndexBase.add(k.shiftRight(1)));
            const idxWord = let_('idxWord', indices.index(wordIndex) as any);
            const shift = let_('shift', k.bitAnd(1).shiftLeft(4));
            const localVert = let_('localVert', idxWord.shiftRight(shift).bitAnd(uint(0xffff)));
            const vBase = let_('vBase', geomVertBase.add(localVert));
            const p = vertexPos.index(vBase) as any;
            const nPacked = let_('nPacked', vertexNormal.index(vBase) as any);

            const ox = let_(
                'ox',
                float(nPacked.bitAnd(uint(0xff)))
                    .multiply(float(1.0 / 127.0))
                    .subtract(float(128.0 / 127.0)),
            );
            const oy = let_(
                'oy',
                float(nPacked.shiftRight(8).bitAnd(uint(0xff)))
                    .multiply(float(1.0 / 127.0))
                    .subtract(float(128.0 / 127.0)),
            );
            const nz0 = let_('nz0', float(1.0).subtract(abs(ox)).subtract(abs(oy)));
            const t = let_('octT', max(nz0.negate(), float(0.0)));
            const nx2 = let_('nx2', ox.add(select(ox.greaterThanOrEqual(float(0.0)), t.negate(), t)));
            const ny2 = let_('ny2', oy.add(select(oy.greaterThanOrEqual(float(0.0)), t.negate(), t)));
            const normal = let_('normal', normalize(vec3(nx2, ny2, nz0)));

            // #1059 跨变换实例共享：顶点流保存资产局部坐标，实例平移+均匀缩放在此与世界 modelScale 一起施加
            const modelScale = u.params.y;
            const totalScale = let_('totalScale', modelScale.multiply(u.instanceTransform.w));
            const worldPos = let_('worldPos', p.xyz.multiply(totalScale).add(u.instanceTransform.xyz));

            gl_Position.assign(u.viewProj.multiply(vec4(worldPos, float(1.0))) as any);
            vWorldPos.assign(worldPos);
            vWorldNormal.assign(normal);

            const lod = let_('lod', geomPacked.shiftRight(uint(8)).bitAnd(uint(0xf)));

            vDebug.assign(vec4(float(clusterId), float(lod), p.w, float(corner)));
            vBary.assign(vec3(
                select(corner.equals(uint(0)), float(1.0), float(0.0)),
                select(corner.equals(uint(1)), float(1.0), float(0.0)),
                select(corner.equals(uint(2)), float(1.0), float(0.0)),
            ));
            vPhase.assign(float(phase));
        }).else(() =>
        {
            gl_Position.assign(vec4(float(0.0), float(0.0), float(2.0), float(1.0)));
            vWorldPos.assign(vec3(float(0.0), float(0.0), float(0.0)));
            vWorldNormal.assign(vec3(float(0.0), float(0.0), float(1.0)));
            vDebug.assign(vec4(float(0.0), float(0.0), float(0.0), float(0.0)));
            vBary.assign(vec3(float(1.0), float(0.0), float(0.0)));
            vPhase.assign(float(0.0));
        });
    };
}

/** 构建 PBR 片元着色器（cluster/triangle 两条顶点路径共用）。 */
function buildPbrFragmentShader(vertexShader: any): string
{
    const RenderUniforms = vmRenderUniformsStruct();
    const u = RenderUniforms(uniform('vmRenderUniforms', 0, 0)) as any;
    const PbrMaterialUniforms = vmPbrMaterialUniformsStruct();
    const m = PbrMaterialUniforms(uniform('vmPbrMaterialUniforms', 0, 6)) as any;
    const ShadowUniforms = vmShadowUniformsStruct();
    const s = ShadowUniforms(uniform('vmShadowUniforms', 0, 15)) as any;
    const shadowMap = samplerComparison(uniform('shadowMap', 0, 16));
    const baseColorTex = sampler2D(uniform('baseColorTexture', 0, 7));
    const normalTex = sampler2D(uniform('normalTexture', 0, 9));
    const ormTex = sampler2D(uniform('ormTexture', 0, 11));
    const emissiveTex = sampler2D(uniform('emissiveTexture', 0, 13));
    // Phase C：环境 cubemap（IBL；绑定程序化/外部 cubemap，纹理槽 20 + 采样器 21；避开 vertex 的 visibleTris@18）
    const envCube = samplerCube(uniform('environmentCube', 0, 20));
    // 核心冲刺 C：BC4x3 ORM 直传拆分的 G/B 通道（纹理槽 22-25；未拆分时绑定 1×1 白色且 params4.w=0 走单纹理分支）
    const ormGTex = sampler2D(uniform('ormGTexture', 0, 22));
    const ormBTex = sampler2D(uniform('ormBTexture', 0, 24));
    const vWorldPos = vec3(varying('vmWorldPos', 0));
    const vWorldNormal = vec3(varying('vmWorldNormal', 1));
    const vDebug = vec4(varying('vmDebug', 2));
    const vBary = vec3(varying('vmBary', 3));
    const vPhase = float(varying('vmPhase', 4));

    void vDebug;
    void vBary;
    void vPhase;

    const fragmentShader = fragment('main', () =>
    {
        const N = let_('pbrN', normalize(vWorldNormal) as any) as any;
        const aw = let_('pbrAw', abs(N) as any) as any;
        const w4 = let_('pbrW4', aw.multiply(aw).multiply(aw).multiply(aw) as any) as any;
        const wsum = let_('pbrWSum', w4.x.add(w4.y).add(w4.z).add(float(1e-4)) as any) as any;
        const wx = let_('pbrWx', w4.x.divide(wsum) as any) as any;
        const wy = let_('pbrWy', w4.y.divide(wsum) as any) as any;
        const wz = let_('pbrWz', w4.z.divide(wsum) as any) as any;

        // 世界空间 triplanar 重复尺度/偏移（Phase C：材质 uvScale/uvOffset 参数；缺省 0.85 约每 1.18 世界单位重复一次）
        const ps = let_('pbrPs', vWorldPos.multiply(m.params3.x) as any) as any;
        const uvShift = let_('pbrUvShift', vec2(m.params3.z, m.params3.y) as any) as any;
        const uvX = let_('pbrUvX', fract(vec2(ps.z, ps.y).add(uvShift)) as any) as any;
        const uvY = let_('pbrUvY', fract(vec2(ps.x, ps.z).add(uvShift)) as any) as any;
        const uvZ = let_('pbrUvZ', fract(vec2(ps.x, ps.y).add(uvShift)) as any) as any;

        // ---- baseColor（sRGB 贴图硬件解码；alpha + alphaCutoff） ----
        const bcX = let_('pbrBcX', texture(baseColorTex, uvX) as any) as any;
        const bcY = let_('pbrBcY', texture(baseColorTex, uvY) as any) as any;
        const bcZ = let_('pbrBcZ', texture(baseColorTex, uvZ) as any) as any;
        const baseR = let_('pbrBaseR', bcX.x.multiply(wx).add(bcY.x.multiply(wy)).add(bcZ.x.multiply(wz)) as any) as any;
        const baseG = let_('pbrBaseG', bcX.y.multiply(wx).add(bcY.y.multiply(wy)).add(bcZ.y.multiply(wz)) as any) as any;
        const baseB = let_('pbrBaseB', bcX.z.multiply(wx).add(bcY.z.multiply(wy)).add(bcZ.z.multiply(wz)) as any) as any;
        const baseA = let_('pbrBaseA', bcX.w.multiply(wx).add(bcY.w.multiply(wy)).add(bcZ.w.multiply(wz)) as any) as any;
        const baseColor = let_(
            'pbrBaseColor',
            vec3(
                baseR.multiply(m.baseColorFactor.x),
                baseG.multiply(m.baseColorFactor.y),
                baseB.multiply(m.baseColorFactor.z),
            ) as any,
        ) as any;
        const alpha = let_('pbrAlpha', baseA.multiply(m.baseColorFactor.w) as any) as any;

        // ---- ORM（R=AO, G=roughness, B=metallic） ----
        const ormX = let_('pbrOrmX', texture(ormTex, uvX) as any) as any;
        const ormY = let_('pbrOrmY', texture(ormTex, uvY) as any) as any;
        const ormZ = let_('pbrOrmZ', texture(ormTex, uvZ) as any) as any;
        const aoRaw = let_('pbrAoRaw', ormX.x.multiply(wx).add(ormY.x.multiply(wy)).add(ormZ.x.multiply(wz)) as any) as any;
        const roughRaw = var_(
            'pbrRoughRaw',
            ormX.y.multiply(wx).add(ormY.y.multiply(wy)).add(ormZ.y.multiply(wz)) as any,
        ) as any;
        const metalRaw = var_(
            'pbrMetalRaw',
            ormX.z.multiply(wx).add(ormY.z.multiply(wy)).add(ormZ.z.multiply(wz)) as any,
        ) as any;
        // BC4x3 直传：R=AO（ormTex.r）、G=roughness（ormGTex.r）、B=metalness（ormBTex.r）
        // 采样统一在 if 外（WGSL 要求 textureSample 位于均匀控制流；未拆分时绑定 1×1 白色，结果由开关丢弃）
        const gX = let_('pbrOrmGX', texture(ormGTex, uvX) as any) as any;
        const gY = let_('pbrOrmGY', texture(ormGTex, uvY) as any) as any;
        const gZ = let_('pbrOrmGZ', texture(ormGTex, uvZ) as any) as any;
        const bX = let_('pbrOrmBX', texture(ormBTex, uvX) as any) as any;
        const bY = let_('pbrOrmBY', texture(ormBTex, uvY) as any) as any;
        const bZ = let_('pbrOrmBZ', texture(ormBTex, uvZ) as any) as any;

        if_(m.params4.w.greaterThan(float(0.5)), () =>
        {
            const gRaw = let_(
                'pbrOrmGRaw',
                gX.x.multiply(wx).add(gY.x.multiply(wy)).add(gZ.x.multiply(wz)) as any,
            ) as any;
            const bRaw = let_(
                'pbrOrmBRaw',
                bX.x.multiply(wx).add(bY.x.multiply(wy)).add(bZ.x.multiply(wz)) as any,
            ) as any;

            roughRaw.assign(gRaw);
            metalRaw.assign(bRaw);
        });
        // #212 ORM Cb-null 固定金属度：2 通道 ORM（BC5_RG：R=AO/G=roughness）无逐像素 metalness；
        // 令 metalRaw=1 使下方 `metalRaw * metallicFactor` 直接得到材质 scalar（默认 0，可每材质覆盖）。
        if_(m.params4.z.greaterThan(float(0.5)), () =>
        {
            metalRaw.assign(float(1.0));
        });
        const ao = let_(
            'pbrAo',
            clamp(float(1.0).subtract(float(1.0).subtract(aoRaw).multiply(m.params2.x)), float(0.0), float(1.0)) as any,
        ) as any;
        const roughness = let_('pbrRough', clamp(roughRaw.multiply(m.params.y), float(0.045), float(1.0)) as any) as any;
        const metallic = let_('pbrMetal', clamp(metalRaw.multiply(m.params.x), float(0.0), float(1.0)) as any) as any;

        // ---- 法线贴图（triplanar 切线空间 → 世界空间白化混合） ----
        const normalScale = m.params.w;
        const nX = let_('pbrNX', texture(normalTex, uvX) as any) as any;
        const nY = let_('pbrNY', texture(normalTex, uvY) as any) as any;
        const nZ = let_('pbrNZ', texture(normalTex, uvZ) as any) as any;
        const txX = let_('pbrTxX', nX.x.multiply(float(2.0)).subtract(float(1.0)).multiply(normalScale) as any) as any;
        const tyX = let_('pbrTyX', nX.y.multiply(float(2.0)).subtract(float(1.0)).multiply(normalScale) as any) as any;
        const txY = let_('pbrTxY', nY.x.multiply(float(2.0)).subtract(float(1.0)).multiply(normalScale) as any) as any;
        const tyY = let_('pbrTyY', nY.y.multiply(float(2.0)).subtract(float(1.0)).multiply(normalScale) as any) as any;
        const txZ = let_('pbrTxZ', nZ.x.multiply(float(2.0)).subtract(float(1.0)).multiply(normalScale) as any) as any;
        const tyZ = let_('pbrTyZ', nZ.y.multiply(float(2.0)).subtract(float(1.0)).multiply(normalScale) as any) as any;
        // 核心冲刺 C：法线 Z 统一由 XY 重建（兼容 BC5 直传、BT.709 Cb-null AVIF 2 通道与普通 3 通道法线图）
        const tzX = let_(
            'pbrTzX',
            sqrt(
                max(
                    float(1.0).subtract((txX as any).multiply(txX as any) as any).subtract((tyX as any).multiply(tyX as any) as any) as any,
                    float(0.0),
                ) as any,
            ) as any,
        ) as any;
        const tzY = let_(
            'pbrTzY',
            sqrt(
                max(
                    float(1.0).subtract((txY as any).multiply(txY as any) as any).subtract((tyY as any).multiply(tyY as any) as any) as any,
                    float(0.0),
                ) as any,
            ) as any,
        ) as any;
        const tzZ = let_(
            'pbrTzZ',
            sqrt(
                max(
                    float(1.0).subtract((txZ as any).multiply(txZ as any) as any).subtract((tyZ as any).multiply(tyZ as any) as any) as any,
                    float(0.0),
                ) as any,
            ) as any,
        ) as any;
        const pX = let_('pbrPx', vec3(tzX.multiply(wx), tyX.multiply(wx), txX.multiply(wx)) as any) as any;
        const pY = let_('pbrPy', vec3(txY.multiply(wy), tzY.multiply(wy), tyY.multiply(wy)) as any) as any;
        const pZ = let_('pbrPz', vec3(txZ.multiply(wz), tyZ.multiply(wz), tzZ.multiply(wz)) as any) as any;
        const Np = let_('pbrNp', normalize(pX.add(pY).add(pZ)) as any) as any;

        // ---- emissive ----
        const emX = let_('pbrEmX', texture(emissiveTex, uvX) as any) as any;
        const emY = let_('pbrEmY', texture(emissiveTex, uvY) as any) as any;
        const emZ = let_('pbrEmZ', texture(emissiveTex, uvZ) as any) as any;
        const emR = let_('pbrEmR', emX.x.multiply(wx).add(emY.x.multiply(wy)).add(emZ.x.multiply(wz)) as any) as any;
        const emG = let_('pbrEmG', emX.y.multiply(wx).add(emY.y.multiply(wy)).add(emZ.y.multiply(wz)) as any) as any;
        const emB = let_('pbrEmB', emX.z.multiply(wx).add(emY.z.multiply(wy)).add(emZ.z.multiply(wz)) as any) as any;
        const emissive = let_('pbrEmissive', vec3(emR, emG, emB).multiply(m.params.z) as any) as any;

        // ---- 几何项 ----
        const V = let_('pbrV', normalize(u.camPos.xyz.subtract(vWorldPos)) as any) as any;
        const L = let_('pbrL', normalize(u.lightDir.xyz) as any) as any;
        const H = let_('pbrH', normalize(L.add(V)) as any) as any;
        const NdotL = let_('pbrNdotL', max(dot(Np, L) as any, float(0.0)) as any) as any;
        const NdotV = let_('pbrNdotV', max(dot(Np, V) as any, float(1e-4)) as any) as any;
        const NdotH = let_('pbrNdotH', max(dot(Np, H) as any, float(0.0)) as any) as any;
        const VdotH = let_('pbrVdotH', max(dot(V, H) as any, float(0.0)) as any) as any;

        // ---- 阴影贴图（PCF 3×3；uniform 控制流内采样以满足 textureSampleCompare 要求） ----
        const shadow = var_('pbrShadow', float(1.0)) as any;

        if_(m.params2.w.greaterThan(float(0.5)), () =>
        {
            const depthBias = s.params.x;
            const normalBiasBase = s.params.y;
            const shadowStrength = s.params.z;
            // 法线偏移：按 (1 - N·L) 放大，再经光空间投影（纹素世界尺寸归一化，与模型尺度无关）
            const oneMinusNdotL = let_('pbrOneMinusNdotL', float(1.0).subtract(NdotL) as any) as any;
            const normalOffset = let_('pbrNormalOffset', normalBiasBase.multiply(oneMinusNdotL) as any) as any;
            const shadowWorld = let_('pbrShadowWorld', vWorldPos.add(Np.multiply(normalOffset)) as any) as any;
            const shadowPos = let_('pbrShadowPos', s.lightViewProj.multiply(vec4(shadowWorld, float(1.0))) as any) as any;
            const uv = let_(
                'pbrShadowUv',
                vec2(shadowPos.x.multiply(float(0.5)).add(float(0.5)), shadowPos.y.multiply(float(0.5)).add(float(0.5))) as any,
            ) as any;
            const depthRef = let_('pbrShadowDepth', shadowPos.z.subtract(depthBias) as any) as any;
            const inFrustum = let_(
                'pbrShadowIn',
                uv.x.greaterThanOrEqual(float(0.0))
                    .and(uv.x.lessThanOrEqual(float(1.0)))
                    .and(uv.y.greaterThanOrEqual(float(0.0)))
                    .and(uv.y.lessThanOrEqual(float(1.0)))
                    .and(depthRef.greaterThanOrEqual(float(0.0)))
                    .and(depthRef.lessThanOrEqual(float(1.0))) as any,
            ) as any;
            // Phase C：纹素尺寸由 uniform 提供（支持共享主场景阴影图的任意尺寸，不再硬编码 1024）
            const texel = let_('pbrShadowTexel', vec2(s.params2.x, s.params2.y) as any) as any;
            const pcfSum = var_('pbrPcfSum', float(0.0)) as any;

            for (let dy = -1; dy <= 1; dy++)
            {
                for (let dx = -1; dx <= 1; dx++)
                {
                    const tapUv = let_(
                        `pbrTapUv${dx + 1}_${dy + 1}`,
                        vec2(
                            uv.x.add(texel.x.multiply(float(dx))),
                            uv.y.add(texel.y.multiply(float(dy))),
                        ) as any,
                    ) as any;
                    const tap = let_(`pbrTap${dx + 1}_${dy + 1}`, textureSampleCompare(shadowMap, tapUv, depthRef) as any) as any;

                    pcfSum.assign(pcfSum.add(tap));
                }
            }
            const pcf = let_('pbrPcf', pcfSum.divide(float(9.0)) as any) as any;
            const shaped = let_(
                'pbrShadowShaped',
                float(1.0).subtract(float(1.0).subtract(pcf).multiply(shadowStrength)) as any,
            ) as any;

            shadow.assign(select(inFrustum, shaped, float(1.0)));
        });

        // ---- Cook-Torrance 金属度-粗糙度 BRDF ----
        const oneMinusMetal = let_('pbrOneMinusMetal', float(1.0).subtract(metallic) as any) as any;
        const f0 = let_('pbrF0', mix(vec3(float(0.04), float(0.04), float(0.04)), baseColor, metallic) as any) as any;
        const pi = let_('pbrPi', float(Math.PI) as any) as any;
        const rough2 = let_('pbrRough2', max(roughness.multiply(roughness), float(0.002)) as any) as any;
        const a2 = let_('pbrA2', rough2.multiply(rough2) as any) as any;
        const nDotH2 = let_('pbrNdotH2', NdotH.multiply(NdotH) as any) as any;
        const dDen = let_('pbrDDen', nDotH2.multiply(a2.subtract(float(1.0))).add(float(1.0)) as any) as any;
        const dDenSafe = let_('pbrDDenSafe', max(dDen, float(1e-4)) as any) as any;
        const D = let_('pbrD', a2.divide(pi.multiply(dDenSafe).multiply(dDenSafe)) as any) as any;
        const kRough = let_('pbrKRough', pow(roughness.add(float(1.0)), float(2.0)).divide(float(8.0)) as any) as any;
        const gLDen = let_('pbrGLDen', max(NdotL.multiply(float(1.0).subtract(kRough)).add(kRough), float(1e-4)) as any) as any;
        const gVDen = let_('pbrGVDen', max(NdotV.multiply(float(1.0).subtract(kRough)).add(kRough), float(1e-4)) as any) as any;
        const G = let_('pbrG', NdotL.divide(gLDen).multiply(NdotV.divide(gVDen)) as any) as any;
        const oneMinusVdotH = let_('pbrOneMinusVdotH', float(1.0).subtract(VdotH) as any) as any;
        const fresnelPow = let_('pbrFresnelPow', pow(oneMinusVdotH, float(5.0)) as any) as any;
        const F = let_(
            'pbrF',
            f0.add(vec3(float(1.0), float(1.0), float(1.0)).subtract(f0).multiply(fresnelPow) as any) as any,
        ) as any;
        const specDen = let_(
            'pbrSpecDen',
            max(NdotL.multiply(NdotV).multiply(float(4.0)), float(1e-4)) as any,
        ) as any;
        const specTerm = let_(
            'pbrSpec',
            F.multiply(D.multiply(G).divide(specDen) as any) as any,
        ) as any;
        const invPi = let_('pbrInvPi', float(1 / Math.PI) as any) as any;
        const diffuseTerm = let_(
            'pbrDiffuse',
            baseColor
                .multiply(vec3(float(1.0), float(1.0), float(1.0)).subtract(F))
                .multiply(oneMinusMetal)
                .multiply(invPi) as any,
        ) as any;
        const radiance = let_(
            'pbrRadiance',
            m.lightColor.xyz.multiply(m.lightColor.w).multiply(shadow) as any,
        ) as any;
        const direct = let_(
            'pbrDirect',
            specTerm.add(diffuseTerm).multiply(radiance).multiply(NdotL) as any,
        ) as any;

        // ---- 半球环境光 + 解析环境高光（最小 IBL 近似） ----
        const sky = let_('pbrSky', m.ambientSky.xyz.multiply(m.ambientSky.w) as any) as any;
        const ground = let_('pbrGround', m.ambientGround.xyz.multiply(m.ambientGround.w) as any) as any;
        const hemiT = let_('pbrHemiT', clamp(N.y.multiply(float(0.5)).add(float(0.5)), float(0.0), float(1.0)) as any) as any;
        const hemi = let_('pbrHemi', mix(ground, sky, hemiT) as any) as any;
        const ambientDiffuseAnalytic = let_(
            'pbrAmbientDiffuse',
            hemi.multiply(baseColor).multiply(oneMinusMetal).multiply(ao) as any,
        ) as any;
        const R = let_('pbrReflect', reflect(V.negate(), Np) as any) as any;
        const envT = let_('pbrEnvT', clamp(R.y.multiply(float(0.5)).add(float(0.5)), float(0.0), float(1.0)) as any) as any;
        const envColor = let_('pbrEnvColor', mix(ground, sky, envT) as any) as any;
        const fresnelEnvScalar = let_(
            'pbrFresnelEnvScalar',
            float(1.0).subtract(roughness).multiply(fresnelPow) as any,
        ) as any;
        const fresnelEnvVec = let_(
            'pbrFresnelEnvVec',
            vec3(fresnelEnvScalar, fresnelEnvScalar, fresnelEnvScalar) as any,
        ) as any;
        const Fenv = let_(
            'pbrFenv',
            f0.add(vec3(float(1.0), float(1.0), float(1.0)).subtract(f0).multiply(fresnelEnvVec) as any) as any,
        ) as any;
        const envRoughAtten = let_(
            'pbrEnvRoughAtten',
            float(1.0).subtract(roughness.multiply(float(0.7))) as any,
        ) as any;
        const envSpecAnalytic = let_(
            'pbrEnvSpec',
            envColor.multiply(Fenv).multiply(ao).multiply(envRoughAtten) as any,
        ) as any;

        // ---- Phase C：真实 cubemap 环境映射（采样环境 cubemap；与解析半球按 iblEnabled 混合） ----
        const envDiffCube = let_('pbrEnvDiffCube', texture(envCube, Np) as any) as any;
        const envSpecCube = let_('pbrEnvSpecCube', texture(envCube, R) as any) as any;
        const iblMix = let_('pbrIblMix', clamp(m.params3.w, float(0.0), float(1.0)) as any) as any;
        const envIntensity = let_('pbrEnvIntensity', m.params4.x as any) as any;
        const iblDiffuse = let_(
            'pbrIblDiffuse',
            envDiffCube.xyz.multiply(baseColor).multiply(oneMinusMetal).multiply(ao).multiply(envIntensity) as any,
        ) as any;
        const iblSpec = let_(
            'pbrIblSpec',
            envSpecCube.xyz.multiply(Fenv).multiply(ao).multiply(envRoughAtten).multiply(envIntensity) as any,
        ) as any;
        const ambientDiffuse = let_('pbrAmbientMixed', mix(ambientDiffuseAnalytic, iblDiffuse, iblMix) as any) as any;
        const envSpec = let_('pbrEnvSpecMixed', mix(envSpecAnalytic, iblSpec, iblMix) as any) as any;

        const color = var_('pbrColor', direct.add(ambientDiffuse).add(envSpec).add(emissive) as any) as any;

        // 透明测试（所有 texture() 采样之后再分支，保持 WGSL 纹理采样均匀控制流要求）
        if_(m.params2.y.greaterThan(float(0.0)).and(alpha.lessThan(m.params2.y)), () =>
        {
            discard();
        });

        // ---- 输出：后处理开启 = 输出线性 HDR（post pass 缩放/ACES/sRGB）；关闭 = 片元内联同一公式 ----
        if_(m.params2.z.lessThan(float(0.5)), () =>
        {
            color.assign(srgbEncodeVec3(acesToneMapVec3(color, float(1.0))));
        });
        // HDR/直写都避免负值/NaN（rgba16float 可表示 >1）
        color.assign(clamp(color, 0, 64));

        return_(vec4(color, float(1.0)));
    });

    return fragmentShader.toWGSL(vertexShader);
}

/** 构建簇间接绘制路径的 PBR 着色器（DrawIndexedIndirect 4 桶）。 */
export function buildVmPbrShaders(): VmRenderShaderSet
{
    const vertexShader = vertex('main', buildVmPbrVertexMain('cluster'));

    return {
        vertex: vertexShader.toWGSL(),
        fragment: buildPbrFragmentShader(vertexShader),
    };
}

/** 构建逐三角形剔除路径的 PBR 着色器（DrawIndirect：3 顶点 × 可见三角形数）。 */
export function buildVmPbrTriangleShaders(): VmRenderShaderSet
{
    const vertexShader = vertex('main', buildVmPbrVertexMain('triangle'));

    return {
        vertex: vertexShader.toWGSL(),
        fragment: buildPbrFragmentShader(vertexShader),
    };
}
