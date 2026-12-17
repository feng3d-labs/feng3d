/**
 * #1061 Phase C 单元测试：共享阴影源、环境 cubemap、抗锯齿（FXAA/MSAA）、深度屏幕空间 AO、
 * 材质参数归一化、GPU 写 DispatchIndirect 参数校验、Phase C 显存分项与移动端降档。
 */
import { describe, expect, it } from 'vitest';
import {
    antiAliasingToNumber,
    fxaaLuma,
    isFxaaAntiAliasing,
    isMsaaAntiAliasing,
    parseAntiAliasing,
    VIRTUAL_MESH_ANTIALIASING_MODES,
    VM_FXAA_SEARCH_STEPS,
} from '../src/quality/antialiasing';
import {
    createProceduralEnvironmentCube,
    environmentFaceDirection,
    resolveEnvironmentCubeSize,
    sampleProceduralEnvironment,
    VM_ENV_CUBE_DEFAULT_SIZE,
    VM_ENV_CUBE_MAX_SIZE,
} from '../src/quality/environment';
import {
    computeModelDiagonalWorld,
    computeDepthSsaoReference,
    computeSsaoRadiusWorld,
    buildSsaoUniformParams,
    extractPerspectiveNearFar,
    linearizeViewDepth,
    VM_SSAO_DEFAULT_INTENSITY,
    VM_SSAO_SAMPLE_COUNT,
} from '../src/quality/ssao';
import {
    buildSharedShadowUniformValues,
    createSharedShadowSourceFromLight,
    extractShadowViewProj,
    normalizeShadowMapSize,
    resolveSharedShadowSource,
    VM_SHARED_SHADOW_DEPTH_BIAS,
} from '../src/quality/shared-shadow';
import {
    evaluatePhaseCBigThresholds,
    evaluatePhaseCStandardThresholds,
    validatePhaseCSummary,
    validatePhaseCThresholds,
    type PhaseCThresholdsFile,
} from '../src/quality/thresholds';
import {
    computeClusterCullDispatchArgs,
    computeDispatchWorkgroupCount,
    computePhaseCMemoryBytes,
    computeTriCullDispatchArgs,
    verifyIndirectDispatchArgs,
} from '../src/quality/tri-cull';
import {
    buildPbrUniformValues,
    buildPostUniformValues,
    DEFAULT_VIRTUAL_MESH_LIGHTING,
    resolveVirtualMeshLighting,
    VM_PBR_DEFAULT_UV_SCALE,
} from '../src/logic/VirtualMeshPbr';
import {
    assessMobileCompatibility,
    recommendQualityProfile,
} from '../src/quality/mobile-compat';
import { createVirtualMeshScene } from '../src/data/VirtualMeshScene';
import { getVirtualMeshShaders } from '../src/shaders/tsl/index';
import { buildVmPostShaders } from '../src/shaders/tsl/postprocess';

const identity16 = new Float32Array([
    1, 0, 0, 0,
    0, 1, 0, 0,
    0, 0, 1, 0,
    0, 0, 0, 1,
]);

const fakeTexture = { descriptor: { size: [1024, 1024, 1], format: 'depth24plus' } } as never;

describe('#1061 Phase C 共享阴影源（quality/shared-shadow）', () =>
{
    it('extractShadowViewProj：数组 / {elements} / 非法输入', () =>
    {
        expect(Array.from(extractShadowViewProj(identity16) ?? [])).toEqual(Array.from(identity16));
        expect(Array.from(extractShadowViewProj({ elements: identity16 }) ?? [])).toEqual(Array.from(identity16));
        expect(extractShadowViewProj(null)).toBeNull();
        expect(extractShadowViewProj(new Float32Array(8))).toBeNull();
        const bad = identity16.slice();

        bad[3] = Number.NaN;
        expect(extractShadowViewProj(bad)).toBeNull();
        expect(extractShadowViewProj(new Float32Array(16))).toBeNull();
    });

    it('normalizeShadowMapSize：数字 / 元组 / {x,y} / 非法回退 1024', () =>
    {
        expect(normalizeShadowMapSize(512)).toEqual([512, 512]);
        expect(normalizeShadowMapSize([2048, 1024])).toEqual([2048, 1024]);
        expect(normalizeShadowMapSize({ x: 256, y: 128 })).toEqual([256, 128]);
        expect(normalizeShadowMapSize(undefined)).toEqual([2048, 2048]);
        expect(normalizeShadowMapSize({ x: 0, y: -1 })).toEqual([2048, 2048]);
        expect(normalizeShadowMapSize(12.9)).toEqual([12, 12]);
    });

    it('resolveSharedShadowSource：合法源解析 + 缺纹理/矩阵返回 null + 默认偏置/强度', () =>
    {
        const res = resolveSharedShadowSource({
            texture: fakeTexture,
            viewProj: identity16,
            mapSize: [2048, 1024],
            writeIntoSharedMap: true,
        }, { fallbackStrength: 0.6 });

        expect(res).not.toBeNull();
        expect(res!.mapSizeX).toBe(2048);
        expect(res!.mapSizeY).toBe(1024);
        expect(res!.depthBias).toBe(VM_SHARED_SHADOW_DEPTH_BIAS);
        expect(res!.normalBiasWorld).toBe(0);
        expect(res!.strength).toBeCloseTo(0.6, 6);
        expect(res!.writeIntoSharedMap).toBe(true);
        expect(resolveSharedShadowSource(null)).toBeNull();
        expect(resolveSharedShadowSource({ texture: null as never, viewProj: identity16, mapSize: 1024 })).toBeNull();
        expect(resolveSharedShadowSource({ texture: fakeTexture, viewProj: new Float32Array(3), mapSize: 1024 })).toBeNull();
        const custom = resolveSharedShadowSource({
            texture: fakeTexture,
            viewProj: identity16,
            mapSize: 512,
            depthBias: 0.004,
            normalBiasWorld: 0.02,
            strength: 2,
        });

        expect(custom!.depthBias).toBe(0.004);
        expect(custom!.normalBiasWorld).toBe(0.02);
        expect(custom!.strength).toBe(1);
    });

    it('createSharedShadowSourceFromLight：从方向光提取 texture/viewProj/mapSize 与覆盖项', () =>
    {
        const light = {
            shadowDepthTexture: fakeTexture,
            shadowViewProjection: { elements: identity16 },
            shadowMapSize: { x: 1024, y: 1024 },
        };

        const source = createSharedShadowSourceFromLight(light, { writeIntoSharedMap: true, depthBias: 0.002 });

        expect(source).not.toBeNull();
        expect(source!.texture).toBe(fakeTexture);
        expect(source!.mapSize).toEqual([1024, 1024]);
        expect(source!.writeIntoSharedMap).toBe(true);
        expect(source!.depthBias).toBe(0.002);
        expect(createSharedShadowSourceFromLight(null)).toBeNull();
        expect(createSharedShadowSourceFromLight({ shadowDepthTexture: fakeTexture })).toBeNull();
        expect(createSharedShadowSourceFromLight({ shadowViewProjection: identity16 })).toBeNull();
    });

    it('buildSharedShadowUniformValues：params2 为 1/mapW,1/mapH,1(shared),0 与共享统计', () =>
    {
        const source = resolveSharedShadowSource({
            texture: fakeTexture,
            viewProj: identity16,
            mapSize: [2048, 1024],
            strength: 0.8,
            depthBias: 0.003,
            normalBiasWorld: 0.01,
        })!;
        const values = buildSharedShadowUniformValues({
            source,
            bucketBase: new Uint32Array([0, 1, 2, 3]),
            modelScale: 2,
            enabled: true,
        });

        [0.003, 0.01, 0.8, 2].forEach((v, i) => expect(values.params[i]).toBeCloseTo(v, 6));
        expect(values.params2[0]).toBeCloseTo(1 / 2048, 12);
        expect(values.params2[1]).toBeCloseTo(1 / 1024, 12);
        expect(values.params2[2]).toBe(1);
        expect(values.stats.mode).toBe('shared');
        expect(values.stats.enabled).toBe(true);
        expect(values.stats.mapSize).toBe(2048);
        expect(values.lightViewProj.length).toBe(16);
    });
});

describe('#1061 Phase C 环境 cubemap（quality/environment）', () =>
{
    it('面方向约定：+X/-X/+Y/-Y/+Z/-Z 面中心方向正确且单位化', () =>
    {
        const centers = [0, 1, 2, 3, 4, 5].map((f) => environmentFaceDirection(f, 0.5, 0.5));

        expect(centers[0][0]).toBeGreaterThan(0.99);
        expect(centers[1][0]).toBeLessThan(-0.99);
        expect(centers[2][1]).toBeGreaterThan(0.99);
        expect(centers[3][1]).toBeLessThan(-0.99);
        expect(centers[4][2]).toBeGreaterThan(0.99);
        expect(centers[5][2]).toBeLessThan(-0.99);
        for (const c of centers) expect(Math.hypot(c[0], c[1], c[2])).toBeCloseTo(1, 6);
        // 越界面索引按模 6 归一；非法零方向回退 +Y
        expect(environmentFaceDirection(6, 0.5, 0.5)[0]).toBeGreaterThan(0.99);
        expect(environmentFaceDirection(0, 0.5, 0.5)).not.toBe(environmentFaceDirection(1, 0.5, 0.5));
    });

    it('sampleProceduralEnvironment：天空/地面/太阳亮度关系与非法方向兜底', () =>
    {
        const sky = sampleProceduralEnvironment([0.7071, 0.7071, 0], { sunIntensity: 0 });
        const ground = sampleProceduralEnvironment([0, -1, 0], { sunIntensity: 0 });
        const sun = sampleProceduralEnvironment([0, 1, 0], { sunIntensity: 2, sunSharpness: 8 });

        expect(sky[2]).toBeGreaterThan(ground[2]);
        expect(sun[0] + sun[1] + sun[2]).toBeGreaterThan(sky[0] + sky[1] + sky[2]);
        // 关闭太阳后仅剩天/地渐变
        const noSun = sampleProceduralEnvironment([0, 1, 0], { sunIntensity: 0 });

        expect(noSun[0]).toBeCloseTo(0.42, 6);
        const zero = sampleProceduralEnvironment([0, 0, 0]);

        expect(zero.every((v) => Number.isFinite(v) && v >= 0 && v <= 1)).toBe(true);
        // 自定义颜色 clamp 到 [0,1]
        const clamped = sampleProceduralEnvironment([0, 1, 0], { skyColor: [2, 2, 2], sunIntensity: 0 });

        expect(clamped.every((v) => v === 1)).toBe(true);
    });

    it('createProceduralEnvironmentCube：6 面 cubemap 描述符/字节/sRGB 编码/确定性/尺寸钳制', () =>
    {
        const cube = createProceduralEnvironmentCube({ size: 8 });
        const desc = cube.descriptor;

        expect(desc.dimension).toBe('cube');
        expect(desc.format).toBe('rgba8unorm-srgb');
        expect(desc.generateMipmap).toBe(false);
        expect(Array.from(desc.size as number[])).toEqual([8, 8, 6]);
        const src = cube.sources![0] as unknown as { data: Uint8Array; size: number[]; dataLayout: { width: number; height: number } };

        expect(src.size).toEqual([8, 8, 6]);
        expect(src.dataLayout).toEqual({ width: 8, height: 8 });
        expect(src.data.length).toBe(8 * 8 * 6 * 4);
        // 面中心像素：+Y 面为天空（较亮），-Y 面为地面（较暗）
        const faceCenter = (face: number) =>
        {
            const x = 4;
            const y = 4;
            const idx = ((face * 8 + y) * 8 + x) * 4;

            return src.data[idx] + src.data[idx + 1] + src.data[idx + 2];
        };

        expect(faceCenter(2)).toBeGreaterThan(faceCenter(3));
        // 确定性
        const cube2 = createProceduralEnvironmentCube({ size: 8 });

        expect(Array.from((cube2.sources![0] as unknown as { data: Uint8Array }).data)).toEqual(Array.from(src.data));
        // 缺省/越界尺寸
        expect(resolveEnvironmentCubeSize(undefined)).toBe(VM_ENV_CUBE_DEFAULT_SIZE);
        expect(resolveEnvironmentCubeSize(9999)).toBe(VM_ENV_CUBE_MAX_SIZE);
        expect(resolveEnvironmentCubeSize(-5)).toBe(1);
        expect(resolveEnvironmentCubeSize(Number.NaN)).toBe(VM_ENV_CUBE_DEFAULT_SIZE);
        const huge = createProceduralEnvironmentCube({ size: 9999 });

        expect(Array.from(huge.descriptor.size as number[])).toEqual([VM_ENV_CUBE_MAX_SIZE, VM_ENV_CUBE_MAX_SIZE, 6]);
    });
});

describe('#1061 Phase C 抗锯齿（quality/antialiasing）', () =>
{
    it('parseAntiAliasing：别名/布尔/大小写/未知值回退 none', () =>
    {
        expect(VIRTUAL_MESH_ANTIALIASING_MODES).toEqual(['none', 'fxaa', 'msaa4']);
        expect(parseAntiAliasing('fxaa')).toBe('fxaa');
        expect(parseAntiAliasing(' MSAA4 ')).toBe('msaa4');
        expect(parseAntiAliasing('2')).toBe('msaa4');
        expect(parseAntiAliasing('4x')).toBe('msaa4');
        expect(parseAntiAliasing(true)).toBe('fxaa');
        expect(parseAntiAliasing(false)).toBe('none');
        expect(parseAntiAliasing('off')).toBe('none');
        expect(parseAntiAliasing('weird')).toBe('none');
        expect(antiAliasingToNumber('none')).toBe(0);
        expect(antiAliasingToNumber('fxaa')).toBe(1);
        expect(antiAliasingToNumber('msaa4')).toBe(2);
        expect(isFxaaAntiAliasing('fxaa')).toBe(true);
        expect(isFxaaAntiAliasing('msaa4')).toBe(false);
        expect(isMsaaAntiAliasing('msaa4')).toBe(true);
        expect(VM_FXAA_SEARCH_STEPS).toBe(8);
        expect(fxaaLuma(1, 0, 0)).toBeCloseTo(0.299, 6);
        expect(fxaaLuma(0, 1, 0)).toBeCloseTo(0.587, 6);
        expect(fxaaLuma(0, 0, 1)).toBeCloseTo(0.114, 6);
    });
});

describe('#1061 Phase C 深度屏幕空间 AO（quality/ssao）', () =>
{
    it('模型对角与 AO 半径随 modelScale 归一化（0.1×/1×/10× 像素半径一致）', () =>
    {
        const min: [number, number, number] = [-10, 0, -10];
        const max: [number, number, number] = [10, 20, 10];
        const diag1 = computeModelDiagonalWorld(min, max, 1);

        expect(diag1).toBeCloseTo(Math.hypot(20, 20, 20), 6);
        for (const scale of [0.1, 1, 10])
        {
            const diag = computeModelDiagonalWorld(min, max, scale);
            const radius = computeSsaoRadiusWorld(diag);
            const near = 0.05 * scale;
            const far = 2000 * scale;
            // 归一化视角：相机距离与模型尺寸同比缩放（viewZ = 14 × scale）
            const depthNdc = (far - (near * far) / (14 * scale)) / (far - near);
            const viewZ = linearizeViewDepth(depthNdc, near, far);
            const projScale = 420 * 1.5; // 840 高 × 0.5 × f
            const radiusPx = radius * projScale / viewZ;

            expect(radiusPx, `scale=${scale}`).toBeCloseTo(computeSsaoRadiusWorld(diag1) * projScale / 14, 3);
        }
        expect(computeModelDiagonalWorld([0, 0, 0], [0, 0, 0], 1)).toBe(0);
        expect(computeModelDiagonalWorld(min, max, Number.NaN)).toBeCloseTo(diag1, 6);
        expect(computeSsaoRadiusWorld(0)).toBe(0);
        expect(computeSsaoRadiusWorld(Number.NaN)).toBe(0);
    });

    it('buildSsaoUniformParams：开关/强度/半径/偏置与默认值', () =>
    {
        const off = buildSsaoUniformParams({ enabled: false, modelDiagonalWorld: 100 });
        const on = buildSsaoUniformParams({ enabled: true, modelDiagonalWorld: 100, intensity: 0.5, biasWorld: 0.01 });

        expect(off.params[0]).toBe(0);
        expect(off.params[1]).toBeCloseTo(VM_SSAO_DEFAULT_INTENSITY, 6);
        expect(off.params[2]).toBe(0);
        expect(off.params[3]).toBeCloseTo(0.0025, 6);
        expect(on.params[0]).toBe(1);
        expect(on.params[1]).toBeCloseTo(0.5, 6);
        expect(on.params[2]).toBeCloseTo(1.5, 6);
        expect(on.params[3]).toBeCloseTo(0.01, 6);
        expect(on.radiusWorld).toBeCloseTo(1.5, 6);
        // 对角为 0/非法 → 自动关闭
        expect(buildSsaoUniformParams({ enabled: true, modelDiagonalWorld: 0 }).params[0]).toBe(0);
        expect(buildSsaoUniformParams({ enabled: true, modelDiagonalWorld: 100, intensity: 5 }).params[1]).toBe(1);
        expect(VM_SSAO_SAMPLE_COUNT).toBe(12);
    });

    it('linearizeViewDepth / extractPerspectiveNearFar 与投影矩阵互逆', () =>
    {
        const near = 0.05;
        const far = 2000;
        // 列主序 WebGPU [0,1] 透视投影：m[10] = far/(near-far)，m[14] = far*near/(near-far)
        const proj = new Float32Array(16);

        proj[0] = 1.2; proj[5] = 2.2;
        proj[10] = far / (near - far);
        proj[11] = -1; // 列 3 行 2? 实际 feng3d 列主序 [11] 为 -1? 这里只验证 m[10]/m[14] 口径
        proj[14] = (far * near) / (near - far);
        proj[15] = 0;
        const nf = extractPerspectiveNearFar(proj);

        expect(nf[0]).toBeCloseTo(near, 6);
        expect(Math.abs(nf[1] - far) / far).toBeLessThan(0.01);
        expect(linearizeViewDepth(0, near, far)).toBeCloseTo(near, 6);
        expect(Math.abs(linearizeViewDepth(1, near, far) - far) / far).toBeLessThan(0.01);
        // 非有限深度按远平面（背景）处理
        expect(Math.abs(linearizeViewDepth(Number.NaN, near, far) - far) / far).toBeLessThan(0.01);
        // 非法矩阵回退
        expect(extractPerspectiveNearFar(new Float32Array(4))).toEqual([0.1, 1000]);
        expect(extractPerspectiveNearFar(new Float32Array(16))).toEqual([0.1, 1000]);
        const bad = proj.slice();

        bad[10] = -1;
        expect(extractPerspectiveNearFar(bad)).toEqual([0.1, 1000]);
    });

    it('computeDepthSsaoReference：遮挡增强/无遮挡保持 1/背景/非法输入', () =>
    {
        const base = {
            centerViewZ: 10,
            neighborViewZ: [10, 10, 10, 10, 10, 10, 10, 10, 10, 10, 10, 10],
            radiusWorld: 1.5,
            biasWorld: 0.0025,
            intensity: 0.75,
        };

        expect(computeDepthSsaoReference(base)).toBe(1);
        const occluded = computeDepthSsaoReference({ ...base, neighborViewZ: [8.6, 8.6, 8.6, 8.6, 10, 10, 10, 10, 10, 10, 10, 10] });

        expect(occluded).toBeLessThan(1);
        expect(occluded).toBeGreaterThanOrEqual(0);
        // 邻域更远不产生遮挡
        expect(computeDepthSsaoReference({ ...base, neighborViewZ: [12, 12, 12, 12, 12, 12, 12, 12, 12, 12, 12, 12] })).toBe(1);
        // 深度差在偏置内不产生遮挡
        expect(computeDepthSsaoReference({ ...base, neighborViewZ: [9.9999, 10, 10, 10, 10, 10, 10, 10, 10, 10, 10, 10] })).toBe(1);
        // 关闭/空邻域/非法深度安全
        expect(computeDepthSsaoReference({ ...base, intensity: 0 })).toBe(1);
        expect(computeDepthSsaoReference({ ...base, neighborViewZ: [] })).toBe(1);
        expect(computeDepthSsaoReference({ ...base, centerViewZ: Number.NaN })).toBe(1);
        expect(computeDepthSsaoReference({ ...base, neighborViewZ: [Number.NaN, 10] })).toBe(1);
    });
});

describe('#1061 Phase C 材质参数/后处理 uniform 归一化（VirtualMeshPbr）', () =>
{
    const textures = {
        baseColor: { descriptor: { size: [1, 1, 1] } },
        normal: { descriptor: { size: [1, 1, 1] } },
        orm: { descriptor: { size: [1, 1, 1] } },
        emissive: { descriptor: { size: [1, 1, 1] } },
    } as never;

    it('buildPbrUniformValues：uvScale/uvOffset/ibl 参数（params3/params4）与缺省值', () =>
    {
        const lighting = resolveVirtualMeshLighting();

        const defaultParams3 = buildPbrUniformValues(null, true, false, lighting).params3;

        expect(defaultParams3[0]).toBeCloseTo(VM_PBR_DEFAULT_UV_SCALE, 6);
        expect(defaultParams3[1]).toBe(0);
        expect(defaultParams3[2]).toBe(0);
        expect(defaultParams3[3]).toBe(0);
        expect(Array.from(buildPbrUniformValues(null, true, false, lighting, { iblEnabled: true, environmentIntensity: 2 }).params4)).toEqual([2, 0, 0, 0]);
        const mat = {
            textures,
            metallicFactor: 0.5,
            roughnessFactor: 0.6,
            normalScale: 0.8,
            uvScale: 1.7,
            uvOffset: [0.25, 0.5] as const,
        };
        const v = buildPbrUniformValues(mat, true, true, lighting, { iblEnabled: true, environmentIntensity: 1.5, envMaxLod: 4 });

        [0.5, 0.6, 1, 0.8].forEach((x, i) => expect(v.params[i]).toBeCloseTo(x, 6));
        [1.7, 0.25, 0.5, 1].forEach((x, i) => expect(v.params3[i]).toBeCloseTo(x, 6));
        [1.5, 4, 0, 0].forEach((x, i) => expect(v.params4[i]).toBeCloseTo(x, 6));
        const defaults = buildPbrUniformValues({ textures }, false, false, lighting);

        expect(defaults.params3[0]).toBeCloseTo(VM_PBR_DEFAULT_UV_SCALE, 6);
        expect(defaults.params3[3]).toBe(0);
    });

    it('buildPostUniformValues：FXAA/SSAO/相机参数与 MSAA 互斥', () =>
    {
        const lighting = DEFAULT_VIRTUAL_MESH_LIGHTING;
        const base = buildPostUniformValues(lighting, [0.03, 0.035, 0.048, 1], {
            width: 1440,
            height: 840,
            antiAliasing: 'fxaa',
            ssao: true,
            modelDiagonalWorld: 100,
            cameraNear: 0.05,
            cameraFar: 2000,
            projScale: 420 * 1.5,
        });

        expect(base.params2[0]).toBe(1);
        expect(base.params2[1]).toBeCloseTo(1 / 1440, 8);
        expect(base.params2[2]).toBeCloseTo(1 / 840, 8);
        expect(base.params3[0]).toBe(1);
        expect(base.params3[2]).toBeCloseTo(1.5, 6);
        expect(base.params4[0]).toBeCloseTo(0.05, 6);
        expect(base.params4[1]).toBeCloseTo(2000, 6);
        expect(base.params4[2]).toBeCloseTo(630, 6);
        // 默认（不传选项）：与 Phase B 基线一致（无 FXAA/无 AO）
        const off = buildPostUniformValues(lighting, [0, 0, 0, 1]);

        expect(off.params2[0]).toBe(0);
        expect(off.params3[0]).toBe(0);
        expect(off.params4[0]).toBeCloseTo(0.05, 6);
        // MSAA 4× 自动关闭 AO（多次采样深度不参与后处理 depth 采样）
        const msaa = buildPostUniformValues(lighting, [0, 0, 0, 1], {
            width: 100,
            height: 50,
            antiAliasing: 'msaa4',
            ssao: true,
            modelDiagonalWorld: 100,
        });

        expect(msaa.params2[0]).toBe(0);
        expect(msaa.params3[0]).toBe(0);
        // 非有限相机参数回退
        const finite = buildPostUniformValues(lighting, [0, 0, 0, 1], { width: 0, height: -1, cameraNear: Number.NaN, cameraFar: -5, projScale: Number.NaN });

        expect(finite.params2[1]).toBe(1);
        expect(finite.params2[2]).toBe(1);
        expect(finite.params4[0]).toBeCloseTo(0.05, 6);
        expect(finite.params4[1]).toBeCloseTo(2000, 6);
        expect(Number.isFinite(finite.params4[2])).toBe(true);
    });
});

describe('#1061 Phase C GPU 写 DispatchIndirect 与显存分项（quality/tri-cull）', () =>
{
    it('computeDispatchWorkgroupCount / cluster & tri dispatch args', () =>
    {
        expect(computeDispatchWorkgroupCount(0)).toBe(0);
        expect(computeDispatchWorkgroupCount(1)).toBe(1);
        expect(computeDispatchWorkgroupCount(64)).toBe(1);
        expect(computeDispatchWorkgroupCount(65)).toBe(2);
        expect(computeDispatchWorkgroupCount(3520, 64)).toBe(55);
        expect(computeDispatchWorkgroupCount(-10)).toBe(0);
        expect(computeDispatchWorkgroupCount(Number.NaN)).toBe(0);
        expect(computeDispatchWorkgroupCount(10, 4)).toBe(3);
        expect(computeClusterCullDispatchArgs(3520)).toEqual([55, 1, 1]);
        expect(computeClusterCullDispatchArgs(226443)).toEqual([3539, 1, 1]);
        expect(computeTriCullDispatchArgs(695)).toEqual([11, 1, 1]);
        expect(computeTriCullDispatchArgs(0)).toEqual([0, 1, 1]);
    });

    it('verifyIndirectDispatchArgs：GPU 回读 xyz 与 CPU 期望逐项比较（忽略第 4 padding 字）', () =>
    {
        expect(verifyIndirectDispatchArgs([55, 1, 1, 99], [55, 1, 1]).pass).toBe(true);
        expect(verifyIndirectDispatchArgs([55, 1, 1], [56, 1, 1]).pass).toBe(false);
        expect(verifyIndirectDispatchArgs([55, 0, 1], [55, 1, 1]).pass).toBe(false);
        expect(verifyIndirectDispatchArgs([55, 1, 2], [55, 1, 1]).pass).toBe(false);
        const missing = verifyIndirectDispatchArgs(null, [1, 1, 1]);

        expect(missing.pass).toBe(false);
        expect(missing.actual).toEqual([0, 0, 0]);
        expect(verifyIndirectDispatchArgs([1], [1, 1, 1]).pass).toBe(false);
    });

    it('computePhaseCMemoryBytes：MSAA/环境 cubemap/间接分发参数分项', () =>
    {
        const msaa = computePhaseCMemoryBytes({
            msaa4: true,
            width: 1440,
            height: 840,
            environmentCubeFaceSize: 32,
            environmentCubeEnabled: true,
            indirectDispatchBytes: 32,
        });

        expect(msaa.msaaColor).toBe(1440 * 840 * 8 * 4);
        expect(msaa.msaaDepth).toBe(1440 * 840 * 4 * 4);
        expect(msaa.environmentCube).toBe(32 * 32 * 6 * 4);
        expect(msaa.indirectDispatch).toBe(32);
        expect(msaa.total).toBe(msaa.msaaColor + msaa.msaaDepth + msaa.environmentCube + msaa.indirectDispatch);
        const off = computePhaseCMemoryBytes({
            msaa4: false,
            width: 0,
            height: 0,
            environmentCubeEnabled: false,
            indirectDispatchBytes: 16,
        });

        expect(off.msaaColor).toBe(0);
        expect(off.msaaDepth).toBe(0);
        expect(off.environmentCube).toBe(0);
        expect(off.indirectDispatch).toBe(16);
        expect(off.total).toBe(16);
    });
});

describe('#1061 Phase C 着色器生成（FXAA / SSAO / cubemap IBL / 共享阴影 / 间接分发）', () =>
{
    const shaders = getVirtualMeshShaders();

    it('PBR 片元：环境 cubemap 采样 + 动态阴影纹素 + UV 变换参数', () =>
    {
        const frag = shaders.pbr.fragment;

        expect(frag).toContain('texture_cube<f32>');
        expect(frag).toContain('environmentCube_texture');
        expect(frag).toContain('environmentCube');
        expect(frag).toContain('vmShadowUniforms.params2.x');
        expect(frag).toContain('vmPbrMaterialUniforms.params3.x');
        expect(frag).toContain('pbrIblDiffuse');
        expect(shaders.pbrTri.fragment).toContain('environmentCube_texture');
    });

    it('后处理片元：FXAA 边缘检测 + 深度 SSAO 12 采样 + depth textureLoad + 色调映射', () =>
    {
        const frag = shaders.post.fragment;

        expect(frag).toContain('aoTexture_texture');
        expect(frag).toContain('postLumaRange');
        expect(frag).toContain('postFxaaRgb');
        expect(frag).toContain('postAoSample');
        expect(frag).toContain('vmPostUniforms.params3.x');
        expect(frag).toContain('pow(clamp(postColor');
        // 核心冲刺 A：GTAO 两 pass（AO 读 depth32float textureLoad + 双边去噪读 AO 纹理）
        const gtao = shaders.gtao;

        expect(gtao.aoFragment).toContain('texture_depth_2d');
        expect(gtao.aoFragment).toContain('depthTexture_texture');
        expect(gtao.aoFragment).toContain('textureLoad');
        expect(gtao.aoFragment).toContain('gtaoOccSum');
        expect(gtao.aoFragment).toContain('gtaoN');
        expect(gtao.blurFragment).toContain('aoSrc_texture');
        expect(gtao.blurFragment).toContain('gtaoBAccAo');
    });

    it('簇/逐三角形间接分发参数 shader：GPU 写 [ceil(count/64),1,1,0]', () =>
    {
        expect(shaders.clusterDispatchArgs).toContain('cullDispatch');
        expect(shaders.clusterDispatchArgs).toContain('>> 6u');
        expect(shaders.clusterDispatchArgs).toContain('cdGroups');
        expect(shaders.triCull.dispatchArgs).toContain('triDispatchArgs');
        expect(shaders.triCull.dispatchArgs).toContain('>> 6u');
        expect(shaders.triCull.dispatchArgs).toContain('tcDispGroups');
        // 共享单个构建入口不回归
        const fresh = buildVmPostShaders();

        expect(fresh.fragment).toBe(shaders.post.fragment);
    });
});

describe('#1061 Phase C 场景默认值、移动端评估与画质档位', () =>
{
    it('createVirtualMeshScene Phase C 默认值与覆盖', () =>
    {
        const scene = createVirtualMeshScene({ assetUrl: 'x.vgm' });

        expect(scene.antiAliasing).toBe('none');
        expect(scene.ibl).toBe(false);
        expect(scene.ssao).toBe(false);
        expect(scene.ssaoIntensity).toBe(0.75);
        expect(scene.ssaoRadius).toBe(0.015);
        const custom = createVirtualMeshScene({
            assetUrl: 'x.vgm',
            antiAliasing: 'msaa4',
            ibl: true,
            ssao: true,
            ssaoIntensity: 0.4,
            ssaoRadius: 0.03,
        });

        expect(custom.antiAliasing).toBe('msaa4');
        expect(custom.ibl).toBe(true);
        expect(custom.ssao).toBe(true);
        expect(custom.ssaoIntensity).toBe(0.4);
        expect(custom.ssaoRadius).toBe(0.03);
    });

    it('assessMobileCompatibility：Phase C 5 项检查与无 bgra8unorm-storage 不再强制低档', () =>
    {
        const report = assessMobileCompatibility({
            features: [],
            limits: { maxStorageBuffersPerShaderStage: 8, maxStorageBufferBindingSize: 512 * 1024 * 1024, maxBufferSize: 512 * 1024 * 1024 },
            pbr: true,
            shadows: true,
            postProcess: true,
            triangleCulling: true,
            antiAliasing: 'fxaa',
            ibl: true,
            ssao: true,
            sharedShadow: true,
            indirectDispatch: true,
        });

        expect(report.checks.length).toBe(20);
        for (const id of ['canvas-usage-conditional', 'phase-c-antialiasing', 'phase-c-ssao', 'phase-c-shared-shadow-ibl', 'indirect-dispatch'])
        {
            expect(report.checks.find((c) => c.id === id)!.status).toBe('pass');
        }
        expect(report.checks.find((c) => c.id === 'canvas-bgra8unorm-storage')!.status).toBe('pass');
        expect(report.fail).toBe(0);
        expect(report.overall).toBe('warn'); // android-vm-issue-7 无真机恒为 warn
        const msaa = assessMobileCompatibility({ antiAliasing: 'msaa4', ssao: true });

        expect(msaa.checks.find((c) => c.id === 'phase-c-antialiasing')!.detail).toContain('MSAA 4×');
        expect(msaa.checks.find((c) => c.id === 'phase-c-ssao')!.detail).toContain('自动关闭');
        // 缺少 bgra8unorm-storage 但能力/规模足够 → medium/high（不再仅因该特性判 low）
        const noBgra = recommendQualityProfile({
            features: [],
            limits: { maxStorageBuffersPerShaderStage: 8, maxStorageBufferBindingSize: 512 * 1024 * 1024, maxBufferSize: 512 * 1024 * 1024 },
            sourceTriangles: 1000,
        });

        expect(noBgra.name).toBe('high');
        expect(noBgra.antiAliasing).toBe('fxaa');
        expect(noBgra.ssao).toBe(true);
        expect(noBgra.ibl).toBe(true);
        const low = recommendQualityProfile({
            features: [],
            limits: { maxStorageBuffersPerShaderStage: 8, maxStorageBufferBindingSize: 128 * 1024 * 1024, maxBufferSize: 256 * 1024 * 1024 },
            sourceTriangles: 12_582_912,
            geometryBytes: 500 * 1024 * 1024,
            streaming: false,
        });

        expect(low.name).toBe('low');
        expect(low.antiAliasing).toBe('none');
        expect(low.ssao).toBe(false);
        expect(low.ibl).toBe(false);
    });
});

describe('#1061 Phase C 边界分支补充（阈值校验/共享源/环境/SSAO/移动端）', () =>
{
    it('共享阴影源：getter 函数（有效/抛错/返回 null）+ 部分 mapSize 字段 + 可选覆盖项', () =>
    {
        expect(Array.from(extractShadowViewProj(() => identity16) ?? [])).toEqual(Array.from(identity16));
        expect(extractShadowViewProj(() => { throw new Error('boom'); })).toBeNull();
        expect(extractShadowViewProj(() => null as never)).toBeNull();
        expect(extractShadowViewProj({ elements: new Float32Array(2) })).toBeNull();
        // mapSize 仅给 x 或仅给 y / 非数组对象 / 负值
        expect(normalizeShadowMapSize([512])).toEqual([512, 512]);
        expect(normalizeShadowMapSize({ x: 256 } as never)).toEqual([256, 256]);
        expect(normalizeShadowMapSize({ y: 128 } as never)).toEqual([128, 128]);
        expect(normalizeShadowMapSize({} as never)).toEqual([2048, 2048]);
        expect(normalizeShadowMapSize([Number.NaN, Number.NaN])).toEqual([2048, 2048]);
        // 缺省 fallbackStrength / 显式 strength / 非有限偏置走默认
        const res = resolveSharedShadowSource({ texture: fakeTexture, viewProj: identity16, mapSize: 1024, strength: Number.NaN });

        expect(res!.strength).toBe(1);
        expect(res!).toMatchObject({ depthBias: VM_SHARED_SHADOW_DEPTH_BIAS, normalBiasWorld: 0 });
        expect(resolveSharedShadowSource({ texture: fakeTexture, viewProj: identity16, mapSize: 1024 }, { fallbackStrength: 0.3 })!.strength).toBeCloseTo(0.3, 6);
        // createSharedShadowSourceFromLight：无 shadowMapSize 走默认；可选覆盖项（strength/depthBias/normalBiasWorld）与 viewProj getter
        const minLight = { shadowDepthTexture: fakeTexture, shadowViewProjection: identity16 };
        const s1 = createSharedShadowSourceFromLight(minLight);
        const s2 = createSharedShadowSourceFromLight(minLight, {
            strength: 0.7,
            depthBias: 0.002,
            normalBiasWorld: 0.05,
            viewProj: () => identity16,
            writeIntoSharedMap: false,
        });
        const s3 = createSharedShadowSourceFromLight({ shadowDepthTexture: fakeTexture, shadowMapSize: { x: 512, y: 256 } }, { viewProj: identity16 });

        expect(s1!.mapSize).toEqual([2048, 2048]);
        expect(s1!.writeIntoSharedMap).toBeUndefined();
        expect(s2).toMatchObject({ strength: 0.7, depthBias: 0.002, normalBiasWorld: 0.05, writeIntoSharedMap: false });
        expect(s3!.mapSize).toEqual([512, 256]);
        expect(s3!.viewProj).toBe(identity16);
    });

    it('环境 cubemap：极暗颜色走 sRGB 线性段 + 面方向非法输入回退', () =>
    {
        const dark = createProceduralEnvironmentCube({
            size: 2,
            skyColor: [0, 0, 0],
            horizonColor: [0, 0, 0],
            groundColor: [0, 0, 0],
            sunColor: [0, 0, 0],
            sunIntensity: 0,
        });
        const data = (dark.sources![0] as unknown as { data: Uint8Array }).data;

        expect(data[0]).toBe(0);
        expect(data[1]).toBe(0);
        expect(data[2]).toBe(0);
        expect(data[3]).toBe(255);
        const dir = environmentFaceDirection(Number.NaN, 0.5, 0.5);

        expect(dir.every((v) => Number.isFinite(v))).toBe(true);
        // 自定义 sunDirection 非法零向量回退 +Y；锐度/强度非有限安全
        const col = sampleProceduralEnvironment([0, 1, 0], {
            sunDirection: [0, 0, 0],
            sunSharpness: 0,
            sunIntensity: Number.NaN,
        });

        expect(col.every((v) => Number.isFinite(v) && v >= 0 && v <= 1)).toBe(true);
    });

    it('SSAO 边界：非法 radiusFactor/near/far、投影矩阵退化、AO 参数非法值', () =>
    {
        expect(computeSsaoRadiusWorld(100, Number.NaN)).toBeCloseTo(1.5, 6);
        expect(computeSsaoRadiusWorld(100, Number.POSITIVE_INFINITY)).toBeCloseTo(1.5, 6);
        expect(linearizeViewDepth(0.5, Number.NaN, Number.NaN)).toBeGreaterThan(0);
        expect(linearizeViewDepth(0.5, 10, 5)).toBeGreaterThan(0);
        expect(linearizeViewDepth(2, 0.05, 2000)).toBeGreaterThan(0);
        const proj = new Float32Array(16);

        proj[10] = 1;
        proj[14] = 5;
        expect(extractPerspectiveNearFar(proj)).toEqual([0.1, 1000]);
        const badA = new Float32Array(16);

        badA[10] = Number.NaN;
        badA[14] = 1;
        expect(extractPerspectiveNearFar(badA)).toEqual([0.1, 1000]);
        const aPlusOne = new Float32Array(16);

        aPlusOne[10] = -1;
        aPlusOne[14] = -5;
        expect(extractPerspectiveNearFar(aPlusOne)).toEqual([0.1, 1000]);
        const ssao = buildSsaoUniformParams({ enabled: true, modelDiagonalWorld: 100, intensity: Number.NaN, biasWorld: Number.NaN });

        expect(ssao.params[1]).toBeCloseTo(VM_SSAO_DEFAULT_INTENSITY, 6);
        expect(ssao.params[3]).toBeCloseTo(0.0025, 6);
        expect(computeDepthSsaoReference({
            centerViewZ: 10,
            neighborViewZ: [8.6],
            radiusWorld: 1.5,
            biasWorld: 0.0025,
            intensity: 1,
        })).toBeLessThan(1);
    });

    it('阈值文件/摘要校验错误分支：缺字段、非法 format/issue/phase/commit/时间/verify/metrics', () =>
    {
        expect(validatePhaseCThresholds(null).ok).toBe(false);
        expect(validatePhaseCThresholds({}).ok).toBe(false);
        const t0 = validatePhaseCThresholds({ format: 'f3d-vm-1061c-quality-thresholds/1', standard: {}, big: {} });

        expect(t0.ok).toBe(false);
        expect(t0.errors.length).toBeGreaterThan(10);
        expect(validatePhaseCSummary(null).ok).toBe(false);
        expect(validatePhaseCSummary({}).ok).toBe(false);
        const bad = {
            format: 'x',
            issue: '#1',
            phase: 'A',
            commit: 'zzz',
            measuredAt: 'not-a-date',
            verify: { passed: 0, failed: 1, total: 1, zeroErrors: false },
            environment: null,
            assets: null,
            metrics: { standard: {}, big: {} },
        };
        const res = validatePhaseCSummary(bad);

        expect(res.ok).toBe(false);
        expect(res.errors.length).toBeGreaterThan(15);
        // 摘要 verify 字段存在但缺 environment/assets/metrics 等分支
        const partial = validatePhaseCSummary({
            format: 'f3d-vm-1061c-quality-summary/1',
            issue: '#1061',
            phase: 'C',
            commit: '0097343c2',
            measuredAt: new Date().toISOString(),
            verify: { passed: 1, failed: 0, total: 1, zeroErrors: false },
            environment: {},
            assets: {},
            metrics: null,
        });

        expect(partial.ok).toBe(false);
        expect(partial.errors.some((e) => e.includes('verify'))).toBe(true);
        expect(partial.errors.some((e) => e.includes('metrics.standard'))).toBe(true);
        expect(partial.errors.some((e) => e.includes('metrics.big'))).toBe(true);
        // 非法 viewport 与非法 indirect args 数组
        const shape = validatePhaseCSummary({
            format: 'f3d-vm-1061c-quality-summary/1',
            issue: '#1061',
            phase: 'C',
            commit: '0097343c2',
            measuredAt: new Date().toISOString(),
            verify: { passed: 1, failed: 0, total: 1, zeroErrors: true },
            environment: {},
            assets: {},
            metrics: {
                standard: {
                    viewport: [1], indirectCullArgs: [1, 2], indirectTriArgs: null,
                    sourceTriangles: 196608, totalClusters: 3520, selectedClusters: 763, baseNonBgPixels: 1,
                    fxaaDiffStrongRatio: 0.01, fxaaDiffRatio: 0.01, fxaaEdgeBaseMean: 1, fxaaEdgeStrongMean: 1,
                    msaaStrongDiffRatio: 0.01, msaaDiffRatio: 0.01, msaaEdgeStrongMean: 1, msaaMemoryBytes: 1,
                    iblStrongDiffRatio: 0.01, iblMeanAbsDiff: 1, ssaoMeanAbsDiff: 1, ssaoDarkenedPixels: 1,
                    ssaoRadiusWorld1x: 1, ssaoRadiusPxRatio: 1, sharedShadowDiffPixels: 1, sharedShadowStrongDiffRatio: 0.01,
                    triCullInput: 1, triCullVisible: 1, triCullBackface: 1, triCullSmall: 1,
                    triCullOverflow: 0, triGpuCpuMissing: 0, triGpuCpuExtra: 0, submitP95Base: 1, submitP95AllOn: 1,
                    mobileChecks: 20, mobileFail: 0,
                },
                big: {
                    sourceTriangles: 1, totalClusters: 1, totalPages: 1, firstFrameMs: 1, deviceTotalMB: 1,
                    qualityTotalBytes: 1, selectedClusters: 1, triCullInput: 1, triCullVisible: 1, triCullOverflow: 0,
                    indirectCullArgs: [1, 1], indirectTriArgs: 'bad', gpuCpuVisibleDelta: 0, gpuCpuMissingPlusExtra: 0,
                    phaseCFxaa: true, phaseCIbl: true, phaseCSsao: true, shadowMode: 'shared',
                },
            },
        });

        expect(shape.ok).toBe(false);
        expect(shape.errors.some((e) => e.includes('viewport'))).toBe(true);
        expect(shape.errors.some((e) => e.includes('indirectCullArgs'))).toBe(true);
        expect(shape.errors.some((e) => e.includes('triCullOverflow'))).toBe(false);
    });

    it('阈值评测：缺省阈值回退（?? 右侧）+ 失败分支（边缘/IBL/MSAA 显存/SSAO/间接分发/移动端）', () =>
    {
        const minimal = {
            format: 'f3d-vm-1061c-quality-thresholds/1',
            standard: { assetSourceTriangles: 196608 },
            big: { sourceTriangles: 12582912, totalClusters: 226443 },
        } as PhaseCThresholdsFile;
        const std = {
            viewport: [1440, 840] as [number, number],
            sourceTriangles: 196608,
            totalClusters: 3520,
            selectedClusters: 763,
            baseNonBgPixels: 166337,
            fxaaDiffStrongRatio: 0.01,
            fxaaDiffRatio: 0.05,
            fxaaEdgeBaseMean: 45,
            fxaaEdgeStrongMean: 40,
            msaaStrongDiffRatio: 0.01,
            msaaDiffRatio: 0.05,
            msaaEdgeStrongMean: 44,
            msaaMemoryBytes: 1440 * 840 * 12 * 4,
            iblStrongDiffRatio: 0.05,
            iblMeanAbsDiff: 2,
            ssaoMeanAbsDiff: 0.5,
            ssaoDarkenedPixels: 1000,
            ssaoRadiusWorld1x: 0.2,
            ssaoRadiusPxRatio: 0.01,
            sharedShadowDiffPixels: 500,
            sharedShadowStrongDiffRatio: 0.02,
            triCullInput: 88727,
            triCullVisible: 49371,
            triCullBackface: 37530,
            triCullSmall: 1826,
            triCullOverflow: 0,
            indirectCullArgs: [55, 1, 1] as [number, number, number],
            indirectTriArgs: [12, 1, 1] as [number, number, number],
            triGpuCpuMissing: 0,
            triGpuCpuExtra: 0,
            submitP95Base: 1,
            submitP95AllOn: 2,
            mobileChecks: 20,
            mobileFail: 0,
        };
        const ok = evaluatePhaseCStandardThresholds(minimal, std);

        expect(ok.ok, JSON.stringify(ok.checks.filter((c) => !c.pass))).toBe(true);
        // 各失败分支
        expect(evaluatePhaseCStandardThresholds(minimal, { ...std, fxaaEdgeStrongMean: 45 }).ok).toBe(false);
        expect(evaluatePhaseCStandardThresholds(minimal, { ...std, msaaEdgeStrongMean: 46 }).ok).toBe(false);
        expect(evaluatePhaseCStandardThresholds(minimal, { ...std, msaaMemoryBytes: 1 }).ok).toBe(false);
        expect(evaluatePhaseCStandardThresholds(minimal, { ...std, iblStrongDiffRatio: 0 }).ok).toBe(false);
        expect(evaluatePhaseCStandardThresholds(minimal, { ...std, ssaoDarkenedPixels: 0 }).ok).toBe(false);
        expect(evaluatePhaseCStandardThresholds(minimal, { ...std, sharedShadowDiffPixels: 0 }).ok).toBe(false);
        expect(evaluatePhaseCStandardThresholds(minimal, { ...std, indirectTriArgs: [99, 1, 1] }).ok).toBe(false);
        expect(evaluatePhaseCStandardThresholds(minimal, { ...std, submitP95AllOn: 999 }).ok).toBe(false);
        expect(evaluatePhaseCStandardThresholds(minimal, { ...std, mobileChecks: 15 }).ok).toBe(false);
        const big = {
            sourceTriangles: 12582912,
            totalClusters: 226443,
            totalPages: 11708,
            firstFrameMs: 1000,
            deviceTotalMB: 500,
            qualityTotalBytes: 1024,
            selectedClusters: 9785,
            triCullInput: 1,
            triCullVisible: 1,
            triCullOverflow: 0,
            indirectCullArgs: [3539, 1, 1] as [number, number, number],
            indirectTriArgs: [153, 1, 1] as [number, number, number],
            gpuCpuVisibleDelta: 2,
            gpuCpuMissingPlusExtra: 4,
            phaseCFxaa: true,
            phaseCIbl: true,
            phaseCSsao: true,
            shadowMode: 'shared',
        };

        expect(evaluatePhaseCBigThresholds(minimal, big).ok).toBe(true);
        expect(evaluatePhaseCBigThresholds(minimal, { ...big, sourceTriangles: 1 }).ok).toBe(false);
        expect(evaluatePhaseCBigThresholds(minimal, { ...big, totalClusters: 1 }).ok).toBe(false);
        expect(evaluatePhaseCBigThresholds(minimal, { ...big, deviceTotalMB: 99999 }).ok).toBe(false);
        expect(evaluatePhaseCBigThresholds(minimal, { ...big, qualityTotalBytes: 999999999 }).ok).toBe(false);
        expect(evaluatePhaseCBigThresholds(minimal, { ...big, triCullOverflow: 1 }).ok).toBe(false);
        expect(evaluatePhaseCBigThresholds(minimal, { ...big, shadowMode: 'self' }).ok).toBe(false);
        expect(evaluatePhaseCBigThresholds(minimal, { ...big, indirectTriArgs: [1, 1, 1] }).ok).toBe(false);
    });

    it('移动端 medium 档位 streaming=false 分支', () =>
    {
        const medium = recommendQualityProfile({
            features: ['bgra8unorm-storage'],
            limits: { maxStorageBuffersPerShaderStage: 8, maxStorageBufferBindingSize: 256 * 1024 * 1024, maxBufferSize: 512 * 1024 * 1024 },
            sourceTriangles: 1000,
            streaming: false,
        });

        expect(medium.name).toBe('medium');
        expect(medium.streaming).toBe(false);
        expect(medium.antiAliasing).toBe('fxaa');
    });
});
