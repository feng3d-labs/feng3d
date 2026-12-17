import { describe, expect, it } from 'vitest';
import {
    buildGtaoUniformValues,
    computeGtaoDepthPyramidMemoryBytes,
    computeGtaoDepthPyramidSizes,
    computeGtaoHalfResolution,
    computeGtaoMemoryBytes,
    computeGtaoMemoryBytesForMode,
    computeGtaoRadiusPx,
    packGtaoDepth,
    parseGtaoMode,
    unpackGtaoDepth,
    VM_GTAO_DIRECTION_COUNT,
    VM_GTAO_MIN_AO,
    VM_GTAO_STRENGTH_MULTIPLIER,
} from '../src/quality/gtao';
import {
    buildShadowUniformValues,
    resolveShadowMapSize,
    VM_SHADOW_MAP_SIZE,
    VM_SHADOW_MAP_SIZE_FALLBACK,
    VM_SHADOW_MAP_SIZE_MAX,
    VM_SHADOW_MAP_SIZE_MIN,
} from '../src/quality/shadow';
import { normalizeShadowMapSize } from '../src/quality/shared-shadow';
import { computePhaseBMemoryBytes } from '../src/quality/tri-cull';
import { createVirtualMeshScene } from '../src/data/VirtualMeshScene';
import { buildVmGtao2MipShaders, buildVmGtaoShaders, getVirtualMeshShaders } from '../src/shaders/tsl/index';
import { recommendQualityProfile } from '../src/quality/mobile-compat';

function collectLetNames(code: string): string[]
{
    return Array.from(code.matchAll(/\blet\s+([A-Za-z_][A-Za-z0-9_]*)\s*=/g)).map((m) => m[1]);
}

describe('#1061 核心冲刺 A：GTAO 参数/尺度/压缩/着色器', () =>
{
    it('半分辨率目标尺寸与显存字节', () =>
    {
        expect(computeGtaoHalfResolution(1440, 840)).toEqual([720, 420]);
        expect(computeGtaoHalfResolution(1430, 830)).toEqual([715, 415]);
        expect(computeGtaoHalfResolution(1, 1)).toEqual([1, 1]);
        expect(computeGtaoHalfResolution(-5, Number.NaN)).toEqual([1, 1]);
        expect(computeGtaoMemoryBytes(1440, 840)).toBe(720 * 420 * 4 * 2);
        expect(computeGtaoMemoryBytes(0, 0)).toBe(0);
    });

    it('AO 像素半径随 modelScale 0.1×/1×/10× 保持同像素半径（尺度归一化）', () =>
    {
        const proj11 = 2.1;
        const aoH = 420;
        const base = computeGtaoRadiusPx(1.5, 14, proj11, aoH);

        expect(base).toBeGreaterThan(1.5);
        for (const scale of [0.1, 1, 10])
        {
            const px = computeGtaoRadiusPx(1.5 * scale, 14 * scale, proj11, aoH);

            expect(px).toBeCloseTo(base, 6);
        }
        // 上限/下限钳制与非法输入回退
        expect(computeGtaoRadiusPx(1e6, 1, proj11, aoH)).toBeCloseTo(aoH * 0.12, 6);
        expect(computeGtaoRadiusPx(1e-9, 1e6, proj11, aoH)).toBe(1.5);
        expect(computeGtaoRadiusPx(0, 10, proj11, aoH)).toBe(0);
        expect(computeGtaoRadiusPx(Number.NaN, 10, proj11, aoH)).toBe(0);
        expect(computeGtaoRadiusPx(1, Number.NaN, proj11, aoH)).toBe(0);
        expect(computeGtaoRadiusPx(1, 10, 0, aoH)).toBe(0);
        expect(computeGtaoRadiusPx(1, 10, proj11, 0)).toBe(0);
    });

    it('视深 16-bit 压缩/解包往返（含 0/边界/非有限输入）', () =>
    {
        for (const z of [0.1, 0.5, 1, 3.5, 14, 50, 200, 255])
        {
            const [g, b] = packGtaoDepth(z);
            const back = unpackGtaoDepth(g, b);

            expect(Math.abs(back - z) / Math.max(z, 1e-3)).toBeLessThan(0.02);
        }
        expect(packGtaoDepth(Number.NaN)).toEqual([0, 0]);
        expect(unpackGtaoDepth(Number.NaN, Number.NaN)).toBe(0);
        // 单调性（大视深 → 更高 g）
        expect(packGtaoDepth(100)[0]).toBeGreaterThan(packGtaoDepth(1)[0]);
    });

    it('buildGtaoUniformValues：缺省/关闭/非法输入与强度映射', () =>
    {
        const on = buildGtaoUniformValues({
            width: 1440,
            height: 840,
            modelDiagonalWorld: 100,
            near: 0.05,
            far: 2000,
            proj00: 1.3,
            proj11: 1.7,
        });

        expect(on.halfWidth).toBe(720);
        expect(on.halfHeight).toBe(420);
        expect(on.radiusWorld).toBeCloseTo(1.5, 6);
        expect(on.strength).toBeCloseTo(0.75 * VM_GTAO_STRENGTH_MULTIPLIER, 6);
        expect(on.biasWorld).toBeCloseTo(on.radiusWorld * 0.02, 6);
        expect(Array.from(on.ao.size)).toEqual([720, 420, 1440, 840]);
        expect(on.ao.params[0]).toBeCloseTo(1.5, 6);
        expect(on.ao.camera[0]).toBeCloseTo(0.05, 6);
        expect(on.ao.camera[1]).toBeCloseTo(2000, 6);
        expect(on.ao.camera[2]).toBeCloseTo(1.3, 6);
        expect(on.ao.camera[3]).toBeCloseTo(1.7, 6);
        expect(Array.from(on.blur.size)).toEqual([720, 420, 0, 0]);
        expect(on.blur.params[0]).toBe(2);

        // 半径 0（无模型尺寸）→ 强度 0；强度 0 → 强度 0
        const noDiag = buildGtaoUniformValues({
            width: 10, height: 10, modelDiagonalWorld: 0, near: 0.1, far: 100, proj00: 1, proj11: 1,
        });

        expect(noDiag.radiusWorld).toBe(0);
        expect(noDiag.strength).toBe(0);
        const zeroIntensity = buildGtaoUniformValues({
            width: 10, height: 10, modelDiagonalWorld: 100, intensity: 0, near: 0.1, far: 100, proj00: 1, proj11: 1,
        });

        expect(zeroIntensity.strength).toBe(0);
        const clamped = buildGtaoUniformValues({
            width: 0,
            height: -3,
            modelDiagonalWorld: 100,
            intensity: 5,
            radiusFactor: Number.NaN,
            near: Number.NaN,
            far: -1,
            proj00: Number.NaN,
            proj11: 0,
        });

        expect(clamped.halfWidth).toBe(1);
        expect(clamped.strength).toBeCloseTo(1 * VM_GTAO_STRENGTH_MULTIPLIER, 6);
        expect(clamped.radiusWorld).toBeCloseTo(1.5, 6);
        expect(Number.isFinite(clamped.ao.camera[0])).toBe(true);
        expect(clamped.ao.camera[1]).toBeGreaterThan(clamped.ao.camera[0]);
        expect(clamped.ao.camera[2]).toBe(1);
        expect(clamped.ao.camera[3]).toBe(1);
        expect(VM_GTAO_DIRECTION_COUNT).toBe(6);
        expect(VM_GTAO_MIN_AO).toBeGreaterThan(0);
    });

    it('GTAO 着色器：生成成功、变量名无重复、无 storage、关键指令齐全', () =>
    {
        const gtao = buildVmGtaoShaders();

        expect(gtao.vertex).toContain('@vertex');
        expect(gtao.aoFragment).toContain('@fragment');
        expect(gtao.blurFragment).toContain('@fragment');
        expect(gtao.aoFragment).toContain('texture_depth_2d');
        expect(gtao.aoFragment).toContain('textureLoad');
        expect(gtao.aoFragment).toContain('cross(');
        expect(gtao.aoFragment).toContain('sqrt(');
        expect(gtao.blurFragment).toContain('aoSrc_texture');
        // 无 storage buffer（WebGPU 1.0 Core 可移植；storage ≤ 8 约束内）
        expect((gtao.aoFragment.match(/var<storage/g) ?? []).length).toBe(0);
        expect((gtao.blurFragment.match(/var<storage/g) ?? []).length).toBe(0);
        // 变量名唯一（unrolled 采样点/去噪 tap 不得重名，否则 WGSL 编译失败）
        for (const [label, code] of [['ao', gtao.aoFragment], ['blur', gtao.blurFragment]] as const)
        {
            const names = collectLetNames(code);
            const dup = names.filter((name, idx) => names.indexOf(name) !== idx);

            expect(dup, `${label} duplicate let names`).toEqual([]);
        }
        // 缓存复用：同一次 getVirtualMeshShaders 返回缓存对象；post 采样 AO 纹理
        const shaders = getVirtualMeshShaders();

        expect(shaders.gtao.aoFragment).toContain('vmGtaoUniforms');
        expect(shaders.gtao.blurFragment).toContain('vmGtaoBlurUniforms');
        expect(shaders.post.fragment).toContain('aoTexture_texture');
        expect(shaders.post.fragment).toContain('postAoSample');
    });

    it('核心冲刺 C：GTAO 2-Mip 深度金字塔尺寸/显存/回退模式与 LDS compute 着色器', () =>
    {
        expect(computeGtaoDepthPyramidSizes(1440, 840)).toEqual({ mip0: [720, 420], mip1: [360, 210] });
        expect(computeGtaoDepthPyramidMemoryBytes(1440, 840)).toBe((720 * 420 + 360 * 210) * 4);
        expect(computeGtaoMemoryBytesForMode(1440, 840, 'legacy')).toEqual({
            aoTargets: 720 * 420 * 4 * 2,
            depthPyramid: 0,
            total: 720 * 420 * 4 * 2,
        });
        const twoMip = computeGtaoMemoryBytesForMode(1440, 840, '2mip');

        expect(twoMip.total).toBe(twoMip.aoTargets + twoMip.depthPyramid);
        expect(twoMip.depthPyramid).toBeLessThan(twoMip.aoTargets);
        expect(parseGtaoMode(undefined)).toBe('2mip');
        expect(parseGtaoMode('legacy')).toBe('legacy');
        expect(parseGtaoMode('unknown')).toBe('2mip');
        expect(computeGtaoMemoryBytes(0, 0)).toBe(0);

        const s = buildVmGtao2MipShaders();

        expect(s.depthMip0Fragment).toContain('@fragment');
        expect(s.depthMip0Fragment).toContain('texture_depth_2d');
        expect(s.depthMip1Fragment).toContain('depthMip0_texture');
        expect(s.aoFragment).toContain('depthMip0_texture');
        expect(s.aoFragment).toContain('depthMip1_texture');
        expect(s.aoFragment).not.toContain('texture_depth_2d');
        // 2-Mip AO 循环内只做 textureLoad（无深度逆投影除法）：只保留 1 处 near/far 用于深度金字塔
        expect(s.aoFragment).not.toContain('gtaoFat');
        expect(s.blurCompute).toContain('@compute @workgroup_size(8, 8)');
        expect(s.blurCompute).toContain('var<workgroup> g2LdsAo: array<f32, 144>;');
        expect(s.blurCompute).toContain('var<workgroup> g2LdsZ: array<f32, 144>;');
        expect(s.blurCompute).toContain('workgroupBarrier();');
        expect(s.blurCompute).toContain('texture_storage_2d<rgba8unorm, write>');
        expect(s.blurCompute).toContain('textureStore(');
        expect(s.blurCompute).not.toContain('@group(0) @binding(1) var<storage');
        // 变量名唯一（unrolled 采样点/tap 不得重名）
        for (const [label, code] of [
            ['depthMip0', s.depthMip0Fragment],
            ['depthMip1', s.depthMip1Fragment],
            ['ao2mip', s.aoFragment],
            ['blurLds', s.blurCompute],
        ] as const)
        {
            const names = collectLetNames(code);
            const dup = names.filter((name, idx) => names.indexOf(name) !== idx);

            expect(dup, `${label} duplicate let names`).toEqual([]);
        }
        expect(getVirtualMeshShaders().gtao2Mip.blurCompute).toContain('textureStore(');
    });
});

describe('#1061 核心冲刺 A：阴影 2048² 默认与 1024² 回退', () =>
{
    it('默认 2048²（对齐 VM）与回退 1024² 常量/归一化/钳制', () =>
    {
        expect(VM_SHADOW_MAP_SIZE).toBe(2048);
        expect(VM_SHADOW_MAP_SIZE_FALLBACK).toBe(1024);
        expect(resolveShadowMapSize(undefined)).toBe(2048);
        expect(resolveShadowMapSize(Number.NaN)).toBe(2048);
        expect(resolveShadowMapSize(0)).toBe(2048);
        expect(resolveShadowMapSize(1024)).toBe(1024);
        expect(resolveShadowMapSize(2048)).toBe(2048);
        expect(resolveShadowMapSize(1)).toBe(VM_SHADOW_MAP_SIZE_MIN);
        expect(resolveShadowMapSize(99999)).toBe(VM_SHADOW_MAP_SIZE_MAX);
        expect(normalizeShadowMapSize(undefined)).toEqual([2048, 2048]);
        expect(normalizeShadowMapSize(1024, VM_SHADOW_MAP_SIZE_FALLBACK)).toEqual([1024, 1024]);
    });

    it('场景默认 shadowMapSize=2048 与自定义覆盖；阴影 uniform/显存随尺寸变化', () =>
    {
        const scene = createVirtualMeshScene({ assetUrl: 'x.vgm' });

        expect(scene.shadowMapSize).toBe(2048);
        expect(createVirtualMeshScene({ assetUrl: 'x.vgm', shadowMapSize: 1024 }).shadowMapSize).toBe(1024);
        const clusterU32 = new Uint32Array(20);
        const f32 = new Float32Array(clusterU32.buffer);

        f32[0] = 0; f32[1] = 0; f32[2] = 0; f32[3] = 10;
        const def = buildShadowUniformValues({
            clusterU32,
            clusterCount: 1,
            modelScale: 1,
            lightDirection: [0, 1, 0],
            shadowStrength: 1,
            bucketBase: new Uint32Array(4),
            enabled: true,
        });

        expect(def.stats.mapSize).toBe(2048);
        expect(def.params2[0]).toBeCloseTo(1 / 2048, 12);
        const fallback = buildShadowUniformValues({
            clusterU32,
            clusterCount: 1,
            modelScale: 1,
            lightDirection: [0, 1, 0],
            shadowStrength: 1,
            bucketBase: new Uint32Array(4),
            enabled: true,
            mapSize: 1024,
        });

        expect(fallback.stats.mapSize).toBe(1024);
        expect(fallback.params2[0]).toBeCloseTo(1 / 1024, 12);
        // 2048² depth32float = 16 MiB；1024² 回退 = 4 MiB
        const base = { pbr: true, shadows: true, postProcess: false, triangleCulling: false, width: 0, height: 0, visibleTrisBytes: 0, triStatsBytes: 0, triArgsBytes: 0 };

        expect(computePhaseBMemoryBytes({ ...base, shadowMapSize: 2048 }).shadowMap).toBe(2048 * 2048 * 4);
        expect(computePhaseBMemoryBytes({ ...base, shadowMapSize: 1024 }).shadowMap).toBe(1024 * 1024 * 4);
    });

    it('画质档位：high 2048 / medium 1024 / low 512', () =>
    {
        const high = recommendQualityProfile({
            features: ['bgra8unorm-storage', 'texture-compression-bc'],
            limits: { maxStorageBuffersPerShaderStage: 16, maxStorageBufferBindingSize: 512 * 1024 * 1024, maxBufferSize: 512 * 1024 * 1024 },
            sourceTriangles: 196608,
            geometryBytes: 8 * 1024 * 1024,
        });
        const medium = recommendQualityProfile({
            features: [],
            limits: { maxStorageBuffersPerShaderStage: 8, maxStorageBufferBindingSize: 256 * 1024 * 1024, maxBufferSize: 512 * 1024 * 1024 },
            sourceTriangles: 12582912,
            geometryBytes: 500 * 1024 * 1024,
            streaming: true,
        });
        const low = recommendQualityProfile({
            features: [],
            limits: { maxStorageBuffersPerShaderStage: 4, maxStorageBufferBindingSize: 128 * 1024 * 1024, maxBufferSize: 256 * 1024 * 1024 },
            sourceTriangles: 1000,
            geometryBytes: 1024,
        });

        expect(high.name).toBe('high');
        expect(high.shadowMapSize).toBe(2048);
        expect(medium.shadowMapSize).toBe(1024);
        expect(low.shadowMapSize).toBe(512);
    });
});
