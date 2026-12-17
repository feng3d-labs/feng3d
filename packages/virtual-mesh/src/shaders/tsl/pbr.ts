/**
 * 虚拟几何 PBR 贴图光照着色（#1060 Phase B 最小带纹理 PBR 示例；feng3d 原创 MIT）。
 *
 * - 与 `material.ts` 相同的顶点解码（桶位/簇/索引/八面体法线）与世界位置/法线 varying；
 * - 片元采用世界空间 triplanar 采样（不依赖资产 UV；UV 位仍由 VMZ8 保留）：
 *   baseColor（sRGB）/ normal（切线空间 XY+重建 Z）/ orm（R=AO,G=roughness,B=metallic）/
 *   emissive；绑定布局见 `vmPbrMaterialUniformsStruct` 与 sampler2D 绑定 7..14；
 * - 简化金属度-粗糙度光照：Lambert 漫反射 + Blinn-Phong 高光 + 环境/自发光，用于最小可验证演示；
 *   完整 PBR/阴影/Visibility Buffer 材质解析仍属 #1061。
 */
import { abs, builtin, clamp, discard, dot, float, fract, fragment, gl_Position, if_, let_, max, normalize, pow, return_, sampler2D, select, storageBuffer, struct, texture, uint, uniform, var_, varying, vec2, vec3, vec4, vertex } from '@feng3d/tsl';
import type { StructMembers, StructType } from '@feng3d/tsl';
import { vmRenderUniformsStruct, type VmRenderShaderSet } from './material';

/** PBR 材质 uniform 结构体（32 B）：baseColorFactor + (metallicFactor, roughnessFactor, emissiveStrength, 保留)。 */
export function vmPbrMaterialUniformsStruct(): StructType<StructMembers>
{
    return struct('VmPbrMaterialUniforms', {
        baseColorFactor: vec4,
        params: vec4,
    });
}

export function buildVmPbrShaders(): VmRenderShaderSet
{
    const RenderUniforms = vmRenderUniformsStruct();
    const u = RenderUniforms(uniform('vmRenderUniforms', 0, 0)) as any;
    const PbrMaterialUniforms = vmPbrMaterialUniformsStruct();
    const m = PbrMaterialUniforms(uniform('vmPbrMaterialUniforms', 0, 6)) as any;

    const selected = storageBuffer('selectedClusters', { elementType: uint, access: 'read', group: 0, binding: 2 });
    const vertexPos = storageBuffer('vertexPos', { elementType: vec4, access: 'read', group: 0, binding: 3 });
    const vertexNormal = storageBuffer('vertexNormal', { elementType: uint, access: 'read', group: 0, binding: 4 });
    const indices = storageBuffer('indices', { elementType: uint, access: 'read', group: 0, binding: 5 });
    const clusterWords = storageBuffer('clusters', { elementType: uint, access: 'read', group: 0, binding: 1 });

    // TSL 采样器展开：`<name>_texture`（binding）+ `<name>`（sampler，binding+1）
    const baseColorTex = sampler2D(uniform('baseColorTexture', 0, 7));
    const normalTex = sampler2D(uniform('normalTexture', 0, 9));
    const ormTex = sampler2D(uniform('ormTexture', 0, 11));
    const emissiveTex = sampler2D(uniform('emissiveTexture', 0, 13));

    const vWorldPos = vec3(varying('vmWorldPos', 0));
    const vWorldNormal = vec3(varying('vmWorldNormal', 1));
    const vDebug = vec4(varying('vmDebug', 2));
    const vBary = vec3(varying('vmBary', 3));
    const vPhase = float(varying('vmPhase', 4));

    const vertexIndex = let_('vertexIndex', uint(builtin('gl_VertexID')));
    const instanceIndex = let_('instanceIndex', uint(builtin('gl_InstanceID')));

    const vertexShader = vertex('main', () =>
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
        const rawEntry = let_('rawEntry', selected.index(base.add(instanceIndex)) as any);
        const clusterId = let_('clusterId', rawEntry.bitAnd(uint(0x7fffffff)));
        const phase = let_('phaseFlag', rawEntry.shiftRight(31));
        const clusterBase = let_('clusterBase', clusterId.multiply(20));
        const geomVertBase = let_('geomVertBase', clusterWords.index(clusterBase.add(uint(12))) as any);
        const geomIndexBase = let_('geomIndexBase', clusterWords.index(clusterBase.add(uint(13))) as any);
        const triCount = let_('triCount', clusterWords.index(clusterBase.add(uint(14))) as any);
        const geomPacked = let_('geomPacked', clusterWords.index(clusterBase.add(uint(15))) as any);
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

            const modelScale = u.params.y;
            const worldPos = let_('worldPos', p.xyz.multiply(modelScale));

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
    });

    const fragmentShader = fragment('main', () =>
    {
        const N = let_('pbrN', normalize(vWorldNormal) as any) as any;
        const aw = let_('pbrAw', abs(N) as any) as any;
        const w4 = let_('pbrW4', aw.multiply(aw).multiply(aw).multiply(aw) as any) as any;
        const wsum = let_('pbrWSum', w4.x.add(w4.y).add(w4.z).add(float(1e-4)) as any) as any;
        const wx = let_('pbrWx', w4.x.divide(wsum) as any) as any;
        const wy = let_('pbrWy', w4.y.divide(wsum) as any) as any;
        const wz = let_('pbrWz', w4.z.divide(wsum) as any) as any;

        // 纹理重复尺度（世界坐标已乘 modelScale）：约每 1.2 世界单位重复一次
        const ps = let_('pbrPs', vWorldPos.multiply(float(0.85)) as any) as any;
        const uvX = let_('pbrUvX', fract(vec2(ps.z, ps.y)) as any) as any;
        const uvY = let_('pbrUvY', fract(vec2(ps.x, ps.z)) as any) as any;
        const uvZ = let_('pbrUvZ', fract(vec2(ps.x, ps.y)) as any) as any;

        const bcX = let_('pbrBcX', texture(baseColorTex, uvX) as any) as any;
        const bcY = let_('pbrBcY', texture(baseColorTex, uvY) as any) as any;
        const bcZ = let_('pbrBcZ', texture(baseColorTex, uvZ) as any) as any;
        const baseR = let_('pbrBaseR', bcX.x.multiply(wx).add(bcY.x.multiply(wy)).add(bcZ.x.multiply(wz)) as any) as any;
        const baseG = let_('pbrBaseG', bcX.y.multiply(wx).add(bcY.y.multiply(wy)).add(bcZ.y.multiply(wz)) as any) as any;
        const baseB = let_('pbrBaseB', bcX.z.multiply(wx).add(bcY.z.multiply(wy)).add(bcZ.z.multiply(wz)) as any) as any;
        const baseColor = let_(
            'pbrBaseColor',
            vec3(baseR.multiply(m.baseColorFactor.x), baseG.multiply(m.baseColorFactor.y), baseB.multiply(m.baseColorFactor.z)) as any,
        ) as any;

        const ormX = let_('pbrOrmX', texture(ormTex, uvX) as any) as any;
        const ormY = let_('pbrOrmY', texture(ormTex, uvY) as any) as any;
        const ormZ = let_('pbrOrmZ', texture(ormTex, uvZ) as any) as any;
        const ao = let_('pbrAo', ormX.x.multiply(wx).add(ormY.x.multiply(wy)).add(ormZ.x.multiply(wz)) as any) as any;
        const roughRaw = let_('pbrRoughRaw', ormX.y.multiply(wx).add(ormY.y.multiply(wy)).add(ormZ.y.multiply(wz)) as any) as any;
        const metalRaw = let_('pbrMetalRaw', ormX.z.multiply(wx).add(ormY.z.multiply(wy)).add(ormZ.z.multiply(wz)) as any) as any;
        const roughness = let_('pbrRough', clamp(roughRaw.multiply(m.params.y), float(0.05), float(1.0)) as any) as any;
        const metallic = let_('pbrMetal', clamp(metalRaw.multiply(m.params.x), float(0.0), float(1.0)) as any) as any;

        // triplanar 法线：三投影切线空间法线映射回世界空间（平均法线 → 轴基向量）
        const nX = let_('pbrNX', texture(normalTex, uvX) as any) as any;
        const nY = let_('pbrNY', texture(normalTex, uvY) as any) as any;
        const nZ = let_('pbrNZ', texture(normalTex, uvZ) as any) as any;
        const txX = let_('pbrTxX', nX.x.multiply(float(2.0)).subtract(float(1.0)) as any) as any;
        const tyX = let_('pbrTyX', nX.y.multiply(float(2.0)).subtract(float(1.0)) as any) as any;
        const tzX = let_('pbrTzX', nX.z.multiply(float(2.0)).subtract(float(1.0)) as any) as any;
        const txY = let_('pbrTxY', nY.x.multiply(float(2.0)).subtract(float(1.0)) as any) as any;
        const tyY = let_('pbrTyY', nY.y.multiply(float(2.0)).subtract(float(1.0)) as any) as any;
        const tzY = let_('pbrTzY', nY.z.multiply(float(2.0)).subtract(float(1.0)) as any) as any;
        const txZ = let_('pbrTxZ', nZ.x.multiply(float(2.0)).subtract(float(1.0)) as any) as any;
        const tyZ = let_('pbrTyZ', nZ.y.multiply(float(2.0)).subtract(float(1.0)) as any) as any;
        const tzZ = let_('pbrTzZ', nZ.z.multiply(float(2.0)).subtract(float(1.0)) as any) as any;
        const pX = let_('pbrPx', vec3(tzX.multiply(wx), tyX.multiply(wx), txX.multiply(wx)) as any) as any;
        const pY = let_('pbrPy', vec3(txY.multiply(wy), tzY.multiply(wy), tyY.multiply(wy)) as any) as any;
        const pZ = let_('pbrPz', vec3(txZ.multiply(wz), tyZ.multiply(wz), tzZ.multiply(wz)) as any) as any;
        const Np = let_('pbrNp', normalize(pX.add(pY).add(pZ)) as any) as any;

        const emX = let_('pbrEmX', texture(emissiveTex, uvX) as any) as any;
        const emY = let_('pbrEmY', texture(emissiveTex, uvY) as any) as any;
        const emZ = let_('pbrEmZ', texture(emissiveTex, uvZ) as any) as any;
        const emR = let_('pbrEmR', emX.x.multiply(wx).add(emY.x.multiply(wy)).add(emZ.x.multiply(wz)) as any) as any;
        const emG = let_('pbrEmG', emX.y.multiply(wx).add(emY.y.multiply(wy)).add(emZ.y.multiply(wz)) as any) as any;
        const emB = let_('pbrEmB', emX.z.multiply(wx).add(emY.z.multiply(wy)).add(emZ.z.multiply(wz)) as any) as any;
        const emissive = let_('pbrEmissive', vec3(emR, emG, emB).multiply(m.params.z) as any) as any;

        const V = let_('pbrV', normalize(u.camPos.xyz.subtract(vWorldPos)) as any) as any;
        const L = let_('pbrL', normalize(u.lightDir.xyz) as any) as any;
        const H = let_('pbrH', normalize(L.add(V)) as any) as any;
        const NdotL = let_('pbrNdotL', max(dot(Np, L) as any, float(0.0)) as any) as any;
        const NdotV = let_('pbrNdotV', max(dot(Np, V) as any, float(0.001)) as any) as any;
        const NdotH = let_('pbrNdotH', max(dot(Np, H) as any, float(0.0)) as any) as any;

        const oneMinusMetal = let_('pbrOneMinusMetal', float(1.0).subtract(metallic) as any) as any;
        const diffuse = let_(
            'pbrDiffuse',
            baseColor.multiply(oneMinusMetal).multiply(NdotL).multiply(float(0.85)) as any,
        ) as any;
        const ambient = let_('pbrAmbient', baseColor.multiply(ao).multiply(float(0.22)) as any) as any;

        const f0 = let_(
            'pbrF0',
            vec3(
                float(0.04).add(baseColor.x.subtract(float(0.04)).multiply(metallic)),
                float(0.04).add(baseColor.y.subtract(float(0.04)).multiply(metallic)),
                float(0.04).add(baseColor.z.subtract(float(0.04)).multiply(metallic)),
            ) as any,
        ) as any;
        const rough2 = let_('pbrRough2', max(roughness.multiply(roughness), float(0.02)) as any) as any;
        const shininess = let_('pbrShininess', max(float(2.0).divide(rough2).subtract(float(2.0)), float(1.0)) as any) as any;
        const specPow = let_('pbrSpecPow', pow(NdotH, shininess) as any) as any;
        const specTerm = let_(
            'pbrSpec',
            f0.multiply(vec3(specPow, specPow, specPow)).multiply(NdotL).multiply(float(0.75)) as any,
        ) as any;
        const rim = let_(
            'pbrRim',
            vec3(float(0.03), float(0.035), float(0.045)).multiply(float(1.0).subtract(NdotV)) as any,
        ) as any;

        const color = var_('pbrColor', diffuse.add(ambient).add(specTerm).add(emissive).add(rim) as any) as any;

        if_(color.x.lessThan(float(-1000.0)), () =>
        {
            discard();
        });

        return_(vec4(color, float(1.0)));
    });

    return {
        vertex: vertexShader.toWGSL(),
        fragment: fragmentShader.toWGSL(vertexShader),
    };
}
