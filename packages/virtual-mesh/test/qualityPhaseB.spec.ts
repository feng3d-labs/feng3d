/**
 * #1061 Phase B 单元测试：阴影相机数学、逐三角形剔除 CPU 参考、PBR 材质/贴图数据对象、
 * 移动端画质档位与 Phase B 着色器生成断言。
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { loadVirtualWorldAsset, transformLoadedVirtualMeshAsset } from '../src/world/virtual-world-loader';
import {
    buildDirectionalShadowCamera as shadowCam,
    buildShadowUniformValues,
    computeClusterSphereAabb,
    computeShadowBias,
    worldToShadowCoord,
    VM_SHADOW_BIAS_TEXELS,
    VM_SHADOW_MAP_SIZE,
    VM_SHADOW_NORMAL_BIAS_TEXELS,
} from '../src/quality/shadow';
import {
    buildTriCullUniformValues,
    classifyProjectedTriangle,
    compareTriCullResults,
    computePhaseBMemoryBytes,
    cullTrianglesReference,
    decodeTriRecord,
    encodeTriRecord,
    parseTriCullStats,
    TRI_CULL_DEFAULT_MIN_PIXELS,
    type TriCullGeometry,
} from '../src/quality/tri-cull';
import {
    assessMobileCompatibility,
    recommendQualityProfile,
    selectTextureUploadPath,
    type MobileCompatInput,
} from '../src/quality/mobile-compat';
import {
    buildPbrUniformValues,
    buildPostUniformValues,
    createPbrMaterialFromTextures,
    createPbrTextureChannel,
    createSolidPbrTextureData,
    createVtc1TextureData,
    DEFAULT_VIRTUAL_MESH_LIGHTING,
    PBR_FALLBACK_COLORS,
    resolveVirtualMeshLighting,
    summarizePbrTextureBytes,
} from '../src/logic/VirtualMeshPbr';
import { decodeVtc1, VTC1_COLOR_LINEAR, VTC1_COLOR_SRGB, VTC1_ENC_RAW_RGBA8, VTC1_SEM_BASE_COLOR, VTC1_SEM_NORMAL } from '../src/format/vtc1';
import { encodeVtc1 } from '../../../tools/vgm-offline/vtc1.mjs';
import { createVirtualMeshScene, VIRTUAL_MESH_DEBUG_MODES } from '../src/data/VirtualMeshScene';
import { getVirtualMeshShaders } from '../src/shaders/tsl/index';

function makeDecodedRgba(w: number, h: number, r: number, g: number, b: number, colorSpace: number)
{
    const rgba = new Uint8Array(w * h * 4);

    for (let i = 0; i < w * h; i++)
    {
        rgba[i * 4] = r;
        rgba[i * 4 + 1] = g;
        rgba[i * 4 + 2] = b;
        rgba[i * 4 + 3] = 255;
    }
    const enc = encodeVtc1(rgba, w, h, { encoding: VTC1_ENC_RAW_RGBA8, semantic: VTC1_SEM_BASE_COLOR, colorSpace });

    return decodeVtc1(new Uint8Array(enc.buffer));
}

describe('#1061 Phase B 阴影相机与偏置（quality/shadow）', () =>
{
    it('方向光正交阴影相机把 AABB 8 角点映射到 NDC xy∈[-1,1]、z∈[0,1]', () =>
    {
        const cam = shadowCam([-2, -1, -3], [2, 3, 1], [0, 1, 0]);

        expect(cam.mapSize).toBe(VM_SHADOW_MAP_SIZE);
        expect(cam.lightDir).toEqual([0, 1, 0]);
        expect(cam.texelWorldSize).toBeGreaterThan(0);
        expect(cam.depthRange).toBeGreaterThan(0);
        let minX = Infinity; let maxX = -Infinity;
        let minY = Infinity; let maxY = -Infinity;
        let minZ = Infinity; let maxZ = -Infinity;

        for (const x of [-2, 2])
        {
            for (const y of [-1, 3])
            {
                for (const z of [-3, 1])
                {
                    const p = worldToShadowCoord(cam.viewProj, [x, y, z]);

                    expect(Number.isFinite(p[0]) && Number.isFinite(p[1]) && Number.isFinite(p[2]) && p[3] === 1).toBe(true);
                    minX = Math.min(minX, p[0]); maxX = Math.max(maxX, p[0]);
                    minY = Math.min(minY, p[1]); maxY = Math.max(maxY, p[1]);
                    minZ = Math.min(minZ, p[2]); maxZ = Math.max(maxZ, p[2]);
                }
            }
        }
        // 投影后应落在 [-1,1] 内且覆盖（留 5% 边距）
        expect(minX).toBeGreaterThanOrEqual(-1);
        expect(maxX).toBeLessThanOrEqual(1);
        expect(minY).toBeGreaterThanOrEqual(-1);
        expect(maxY).toBeLessThanOrEqual(1);
        expect(minZ).toBeGreaterThanOrEqual(0);
        expect(maxZ).toBeLessThanOrEqual(1);
        // 中心映射到近 NDC 中心（xy≈0，z 按沿光方向深度）
        const center = worldToShadowCoord(cam.viewProj, [0, 1, -1]);

        expect(Math.abs(center[0])).toBeLessThan(1e-5);
        expect(Math.abs(center[1])).toBeLessThan(1e-5);
        expect(center[2]).toBeGreaterThanOrEqual(0);
        expect(center[2]).toBeLessThanOrEqual(1);
    });

    it('偏置按纹素世界尺寸归一化：0.1×/1×/10× 深度偏置不变（修复 VM #9 世界绝对偏移风险）', () =>
    {
        const base = shadowCam([-1, -1, -1], [1, 1, 1], [0.3, 0.9, 0.2]);

        expect(base.texelWorldSize).toBeCloseTo((Math.max(base.halfExtent[0], base.halfExtent[1]) * 2) / base.mapSize, 12);
        expect(base.depthBias).toBeCloseTo((base.texelWorldSize * VM_SHADOW_BIAS_TEXELS) / base.depthRange, 12);

        for (const scale of [0.1, 10])
        {
            const scaled = shadowCam([-scale, -scale, -scale], [scale, scale, scale], [0.3, 0.9, 0.2]);

            expect(scaled.texelWorldSize).toBeCloseTo(base.texelWorldSize * scale, 8);
            expect(scaled.depthBias).toBeCloseTo(base.depthBias, 8);
        }

        // 法线偏移随纹素尺寸线性放大，且 (1 - N·L) 越大偏移越大（N·L=1 时为 0）
        const bias1 = computeShadowBias(base, 1);
        const bias0 = computeShadowBias(base, 0);

        expect(bias1.depthBias).toBeCloseTo(base.depthBias, 12);
        expect(bias0.normalBiasWorld).toBeCloseTo(base.texelWorldSize * VM_SHADOW_NORMAL_BIAS_TEXELS, 12);
        expect(bias1.normalBiasWorld).toBe(0);
        expect(bias0.normalBiasWorld).toBeGreaterThan(bias1.normalBiasWorld);
        // 非法 NdotL 钳制
        expect(Number.isFinite(computeShadowBias(base, Number.NaN).normalBiasWorld)).toBe(true);
    });

    it('退化输入回退：零/非有限光源方向回退 +Y，退化 AABB 按 1 单位立方体处理', () =>
    {
        for (const dir of [[0, 0, 0], [Number.NaN, 1, 0], [Infinity, 0, 0]] as [number, number, number][])
        {
            const cam = shadowCam([0, 0, 0], [1, 1, 1], dir);

            expect(cam.lightDir).toEqual([0, 1, 0]);
            expect(cam.texelWorldSize).toBeGreaterThan(0);
        }
        const degenerate = shadowCam([5, 5, 5], [5, 5, 5], [0, 1, 0]);

        expect(degenerate.depthRange).toBeGreaterThan(0);
        expect(degenerate.texelWorldSize).toBeGreaterThan(0);
        const inverted = shadowCam([1, 1, 1], [0, 0, 0], [1, 0, 0]);

        expect(inverted.texelWorldSize).toBeGreaterThan(0);
        // 斜向光源：光方向单位化
        const angled = shadowCam([-1, 0, -1], [1, 2, 1], [3, 4, 0]);
        const len = Math.hypot(...angled.lightDir);

        expect(len).toBeCloseTo(1, 12);
        // 非有限 AABB 数值回退
        const nanBox = shadowCam([Number.NaN, 0, 0], [1, 1, 1], [0, 1, 0]);

        expect(nanBox.texelWorldSize).toBeGreaterThan(0);
    });
});

describe('#1061 Phase B 逐三角形剔除 CPU 参考（quality/tri-cull）', () =>
{
    function makeGeometry(triangles: Array<[number, number, number][]>, viewProj: ArrayLike<number> = identity(), width = 1440, height = 840): TriCullGeometry
    {
        const verts: number[] = [];
        const idx: number[] = [];

        for (const tri of triangles)
        {
            for (const p of tri)
            {
                verts.push(p[0], p[1], p[2], 1);
                idx.push((verts.length / 4 - 1) & 0xffff);
            }
        }
        const indices = new Uint32Array(Math.ceil(idx.length / 2));

        for (let k = 0; k < idx.length; k++)
        {
            indices[k >> 1] |= idx[k] << ((k & 1) * 16);
        }
        const clusterWords = new Uint32Array(20);

        clusterWords[12] = 0;
        clusterWords[13] = 0;
        clusterWords[14] = triangles.length;
        clusterWords[15] = triangles.length * 3;

        return {
            clusterWords,
            vertexPos: Float32Array.from(verts),
            indices,
            modelScale: 1,
            viewProj,
            width,
            height,
        };
    }
    function identity(): Float32Array
    {
        const m = new Float32Array(16);

        m[0] = 1; m[5] = 1; m[10] = 1; m[15] = 1;

        return m;
    }

    it('分类：正面/背面/退化/微三角形 与 背面剔除关/阈值 0 的行为', () =>
    {
        const front: [number, number, number][] = [[-0.5, -0.5, 0.5], [0.5, -0.5, 0.5], [0, 0.5, 0.5]];
        const back: [number, number, number][] = [[-0.5, -0.5, 0.5], [0, 0.5, 0.5], [0.5, -0.5, 0.5]];
        const degenerate: [number, number, number][] = [[-0.2, 0, 0.5], [0, 0, 0.5], [0.2, 0, 0.5]];
        const tiny: [number, number, number][] = [[0.3, 0.3, 0.5], [0.3005, 0.3, 0.5], [0.3, 0.3005, 0.5]];
        const geom = makeGeometry([front, back, degenerate, tiny]);
        const selected = new Uint32Array([0x80000000]); // 高 bit 补洞标记应被掩码
        const bases = [0, 1, 2, 3];
        const counts = [1, 0, 0, 0];

        const withCull = cullTrianglesReference(selected, bases, counts, geom, {
            minPixels: TRI_CULL_DEFAULT_MIN_PIXELS,
            backfaceEnabled: true,
        });

        expect(withCull.inputTriangles).toBe(4);
        expect(withCull.culledBackface).toBe(1);
        expect(withCull.culledDegenerate).toBe(1);
        expect(withCull.culledSmall).toBe(1);
        expect(withCull.visibleTriangles).toBe(1);
        expect(withCull.storedTriangles).toBe(1);
        expect(withCull.keptNearClip).toBe(0);
        expect(withCull.cullRate).toBeCloseTo(0.75, 12);
        expect(decodeTriRecord(withCull.visibleRecords[0])).toEqual({ clusterId: 0, triIndex: 0 });

        // 背面剔除关闭：背面通过（微三角形仍按阈值剔除）
        const noBackface = cullTrianglesReference(selected, bases, counts, geom, {
            minPixels: TRI_CULL_DEFAULT_MIN_PIXELS,
            backfaceEnabled: false,
        });

        expect(noBackface.culledBackface).toBe(0);
        expect(noBackface.visibleTriangles).toBe(2);
        expect(noBackface.culledSmall).toBe(1);

        // 阈值 0：微三角形保留，只剔除退化/背面
        const noSmall = cullTrianglesReference(selected, bases, counts, geom, {
            minPixels: 0,
            backfaceEnabled: true,
        });

        expect(noSmall.culledSmall).toBe(0);
        expect(noSmall.visibleTriangles).toBe(2);
        expect(noSmall.culledDegenerate).toBe(1);
    });

    it('近平面/相机后方保守保留（不漏画）与容量上限溢出计数', () =>
    {
        // w = 0.5 - z：z=0.75 的顶点在近平面后方（w=-0.25 ≤ 1e-6）
        const m = identity();

        m[11] = -1;
        m[15] = 0.5;
        const near: [number, number, number][] = [[-0.1, -0.1, 0.75], [0.1, -0.1, 0.75], [-0.1, 0.1, 0.75]];
        const ok: [number, number, number][] = [[-0.2, -0.2, 0.25], [0.2, -0.2, 0.25], [-0.2, 0.2, 0.25]];
        const clsNear = classifyProjectedTriangle(near[0], near[1], near[2], m, 1440, 840, { minPixels: 0, backfaceEnabled: true });

        expect(clsNear.kind).toBe('near-clip');
        const geom = makeGeometry([near, ok, ok], m);
        const res = cullTrianglesReference(new Uint32Array([0]), [0, 0, 0, 0], [1, 0, 0, 0], geom, {
            minPixels: 10,
            backfaceEnabled: true,
        });

        expect(res.keptNearClip).toBe(1);
        expect(res.visibleTriangles).toBe(3);
        expect(res.storedTriangles).toBe(3);

        // maxVisible=1：统计仍为可见 2，但只写 1 条记录
        const capped = cullTrianglesReference(new Uint32Array([0]), [0, 0, 0, 0], [1, 0, 0, 0], geom, {
            minPixels: 0,
            backfaceEnabled: true,
            maxVisible: 1,
        });

        expect(capped.visibleTriangles).toBe(3);
        expect(capped.storedTriangles).toBe(1);
    });

    it('多簇 4 桶顺序、打包记录往返与细节边界（越界三角/非有限投影/NaN 阈值）', () =>
    {
        expect(encodeTriRecord(0x12345, 0x7f)).toBe(decodeTriRecord(encodeTriRecord(0x12345, 0x7f)).clusterId * 128 + 0x7f);
        expect(encodeTriRecord(-1, -1) >>> 0).toBe((0xfffff << 7) | 0x7f);
        expect(decodeTriRecord(encodeTriRecord(-1, -1))).toEqual({ clusterId: 0xfffff, triIndex: 0x7f });
        const geom = makeGeometry([[[-0.5, -0.5, 0.5], [0.5, -0.5, 0.5], [0, 0.5, 0.5]]]);

        // 第二个簇：triCount 大于实际数据 → 越界三角按退化剔除（不崩溃不越界）
        const clusterWords = new Uint32Array(40);

        clusterWords.set(geom.clusterWords, 0);
        clusterWords[14] = 1;
        clusterWords[20 + 12] = 0;
        clusterWords[20 + 13] = 0;
        clusterWords[20 + 14] = 4; // 越界
        clusterWords[20 + 15] = 3;
        const multi: TriCullGeometry = { ...geom, clusterWords };
        const res = cullTrianglesReference(new Uint32Array([0, 1]), [0, 1, 2, 3], [1, 1, 0, 0], multi, {
            minPixels: Number.NaN,
            backfaceEnabled: true,
        });

        expect(res.inputTriangles).toBe(5);
        expect(res.visibleTriangles).toBe(2);
        expect(res.culledDegenerate).toBe(3);

        // 非有限投影矩阵 → 保守保留（near-clip 分支会计入 keptNearClip/visible）
        const nanMatrix = identity();

        nanMatrix[0] = Number.NaN;
        const nanRes = cullTrianglesReference(new Uint32Array([0]), [0, 0, 0, 0], [1, 0, 0, 0], { ...geom, viewProj: nanMatrix }, {
            minPixels: 0.25,
            backfaceEnabled: true,
        });

        expect(nanRes.visibleTriangles).toBe(1);
        expect(nanRes.keptNearClip).toBe(1);
        // 空场景
        const empty = cullTrianglesReference(new Uint32Array(0), [0, 0, 0, 0], [0, 0, 0, 0], geom, {
            minPixels: 0.25,
            backfaceEnabled: true,
        });

        expect(empty.inputTriangles).toBe(0);
        expect(empty.cullRate).toBe(0);
    });
});

describe('#1061 Phase B 移动端兼容与画质档位（quality/mobile-compat）', () =>
{
    const desktopInput: MobileCompatInput = {
        features: ['bgra8unorm-storage', 'timestamp-query', 'texture-compression-bc'],
        limits: { maxStorageBuffersPerShaderStage: 16, maxStorageBufferBindingSize: 512 * 1024 * 1024, maxBufferSize: 512 * 1024 * 1024 },
        sourceTriangles: 196608,
        geometryBytes: 10 * 1024 * 1024,
        pbr: true,
        shadows: true,
        postProcess: true,
        triangleCulling: true,
        textureCount: 4,
        textureRawBytes: 262144,
        textureStoredBytes: 57600,
    };

    it('Phase B 6 项检查：BC 直传/回退、PBR 采样、阴影、后处理、逐三角形剔除、画质档位', () =>
    {
        const desktop = assessMobileCompatibility(desktopInput);

        expect(desktop.checks.length).toBe(20);
        expect(desktop.fail).toBe(0);
        expect(desktop.checks.find((c) => c.id === 'texture-compression-bc')!.status).toBe('pass');
        expect(desktop.checks.find((c) => c.id === 'pbr-texture-pipeline')!.status).toBe('pass');
        expect(desktop.checks.find((c) => c.id === 'shadow-map')!.status).toBe('pass');
        expect(desktop.checks.find((c) => c.id === 'postprocess-hdr')!.status).toBe('pass');
        expect(desktop.checks.find((c) => c.id === 'triangle-culling')!.status).toBe('pass');
        expect(desktop.checks.find((c) => c.id === 'mobile-quality-profile')!.detail).toContain('high');
        // 启用 Phase B 统一后 pipeline-bypass 由 warn 转 pass
        expect(desktop.checks.find((c) => c.id === 'pipeline-bypass')!.status).toBe('pass');
        // android-vm-issue-7 无真机恒为 warn → overall 为 warn（fail=0）
        expect(desktop.overall).toBe('warn');

        // 无 BC 特性 → 回退 warn（功能不阻塞），其余检查仍通过
        const noBc = assessMobileCompatibility({ ...desktopInput, features: ['bgra8unorm-storage'], shadows: false, postProcess: false, triangleCulling: false });

        expect(noBc.checks.find((c) => c.id === 'texture-compression-bc')!.status).toBe('warn');
        expect(noBc.checks.find((c) => c.id === 'shadow-map')!.detail).toContain('未启用');
        expect(noBc.checks.find((c) => c.id === 'postprocess-hdr')!.detail).toContain('未启用');
        expect(noBc.checks.find((c) => c.id === 'triangle-culling')!.detail).toContain('未启用');
        expect(noBc.fail).toBe(0);
    });

    it('recommendQualityProfile：low / medium / high 三档与降级理由', () =>
    {
        const high = recommendQualityProfile(desktopInput);

        expect(high.name).toBe('high');
        expect(high.visibilityBuffer).toBe(false);
        expect(high.shadows).toBe(true);
        expect(high.postProcess).toBe(true);
        expect(high.triangleCulling).toBe(true);
        expect(high.memoryBudgetMB).toBe(48);

        // 移动端默认限制 + 10M+ 非流式 + binding 128 MiB → low
        const low = recommendQualityProfile({
            features: [],
            limits: { maxStorageBuffersPerShaderStage: 8, maxStorageBufferBindingSize: 128 * 1024 * 1024, maxBufferSize: 256 * 1024 * 1024 },
            sourceTriangles: 12_582_912,
            geometryBytes: 500 * 1024 * 1024,
            streaming: false,
        });

        expect(low.name).toBe('low');
        expect(low.occlusionCulling).toBe(true);
        expect(low.visibilityBuffer).toBe(false);
        expect(low.shadows).toBe(false);
        expect(low.shadowMapSize).toBe(512);
        expect(low.postProcess).toBe(false);
        expect(low.generateMipmaps).toBe(false);
        expect(low.triangleCulling).toBe(true);
        expect(low.triCullMinPixels).toBe(0.5);
        expect(low.streaming).toBe(true);
        expect(low.memoryBudgetMB).toBe(16);
        expect(low.reasons.length).toBeGreaterThan(0);

        // 10M+ 已流式、高 storage 上限 → medium（页池 24 MB）
        const medium = recommendQualityProfile({
            features: ['bgra8unorm-storage'],
            limits: { maxStorageBuffersPerShaderStage: 8, maxStorageBufferBindingSize: 256 * 1024 * 1024, maxBufferSize: 512 * 1024 * 1024 },
            sourceTriangles: 12_582_912,
            streaming: true,
        });

        expect(medium.name).toBe('medium');
        expect(medium.shadows).toBe(true);
        expect(medium.postProcess).toBe(true);
        expect(medium.streaming).toBe(true);
        expect(medium.memoryBudgetMB).toBe(24);

        // 每 stage storage < 7 时关闭逐三角形剔除（compute 7 storage 绑定）
        const veryLow = recommendQualityProfile({
            features: [],
            limits: { maxStorageBuffersPerShaderStage: 4, maxStorageBufferBindingSize: 128 * 1024 * 1024, maxBufferSize: 256 * 1024 * 1024 },
            sourceTriangles: 1000,
        });

        expect(veryLow.name).toBe('low');
        expect(veryLow.triangleCulling).toBe(false);
        // 默认输入
        const defaults = recommendQualityProfile({});

        expect(['low', 'medium', 'high']).toContain(defaults.name);
        // 贴图上传路径选择
        expect(selectTextureUploadPath(['texture-compression-bc'], 'bc1')).toBe('bc1-direct');
        expect(selectTextureUploadPath(['texture-compression-bc'], 'bc5')).toBe('rgba8-cpu-decode');
        expect(selectTextureUploadPath([], 'bc1')).toBe('rgba8-cpu-decode');
        expect(selectTextureUploadPath(undefined, 'raw')).toBe('rgba8-cpu-decode');
    });
});

describe('#1061 Phase B PBR 材质/贴图数据对象与场景默认值', () =>
{
    it('createVtc1TextureData：sRGB/线性格式、mipmap 默认开启与可选关闭、数据完整', () =>
    {
        const srgb = makeDecodedRgba(8, 8, 200, 100, 50, VTC1_COLOR_SRGB);
        const linear = makeDecodedRgba(8, 8, 128, 128, 255, VTC1_COLOR_LINEAR);
        const texSrgb = createVtc1TextureData(srgb, 't-srgb');
        // label 省略走默认标签分支
        expect(createVtc1TextureData(srgb).descriptor.label).toBe('Vtc1Texture_8x8');
        const texLinear = createVtc1TextureData(linear, 't-linear', { generateMipmap: false });

        expect(texSrgb.descriptor.format).toBe('rgba8unorm-srgb');
        expect(texSrgb.descriptor.generateMipmap).toBe(true);
        expect(texLinear.descriptor.format).toBe('rgba8unorm');
        expect(texLinear.descriptor.generateMipmap).toBe(false);
        const src = texSrgb.sources![0] as { data: Uint8Array; dataLayout: { width: number; height: number } };

        expect(src.dataLayout).toEqual({ width: 8, height: 8 });
        expect(src.data.byteLength).toBe(8 * 8 * 4);
        expect(src.data[0]).toBe(200);
        expect(src.data[1]).toBe(100);
        expect(src.data[2]).toBe(50);
        expect(src.data[3]).toBe(255);
    });

    it('createSolidPbrTextureData / createPbrTextureChannel：缺省通道 1×1 纯色回退与钳制', () =>
    {
        const solid = createSolidPbrTextureData(300, -5, 128.6, 255.4, 'solid');

        expect(solid.descriptor.size).toEqual([1, 1, 1]);
        expect(solid.descriptor.format).toBe('rgba8unorm');
        expect(solid.descriptor.generateMipmap).toBe(false);
        const src = solid.sources![0] as { data: Uint8Array };

        expect(Array.from(src.data)).toEqual([255, 0, 129, 255]);
        const decoded = makeDecodedRgba(4, 2, 10, 20, 30, VTC1_COLOR_SRGB);
        const channel = createPbrTextureChannel(decoded, PBR_FALLBACK_COLORS.normal, 'normal');

        expect(channel.descriptor.size).toEqual([4, 2, 1]);
        expect(channel.descriptor.format).toBe('rgba8unorm-srgb');
        const fallback = createPbrTextureChannel(null, PBR_FALLBACK_COLORS.orm, 'orm');

        expect(fallback.descriptor.size).toEqual([1, 1, 1]);
        expect(fallback.descriptor.label).toBe('orm_fallback');
        const fallback2 = createPbrTextureChannel(undefined, PBR_FALLBACK_COLORS.normal, 'normal', { generateMipmap: false });

        expect(fallback2.descriptor.size).toEqual([1, 1, 1]);
    });

    it('createPbrMaterialFromTextures：4 通道映射、缺省回退、材质参数/双面 flags', () =>
    {
        const base = makeDecodedRgba(8, 8, 1, 2, 3, VTC1_COLOR_SRGB);
        const normal = makeDecodedRgba(8, 8, 128, 128, 255, VTC1_COLOR_LINEAR);
        const textures = new Map<string, ReturnType<typeof decodeVtc1>>([
            ['pbr_baseColor', base],
            ['pbr_normal', normal],
        ]);
        const mat = createPbrMaterialFromTextures({
            baseColorTexture: 'pbr_baseColor',
            normalTexture: 'pbr_normal',
            ormTexture: null,
            emissiveTexture: 'missing-id',
            baseColorFactor: [0.8, 0.9, 1, 1],
            metallicFactor: 0.5,
            roughnessFactor: 0.7,
            emissiveStrength: 0.4,
            doubleSided: true,
        }, textures);

        expect(mat.textures.baseColor.descriptor.format).toBe('rgba8unorm-srgb');
        expect(mat.textures.normal.descriptor.format).toBe('rgba8unorm');
        // orm/emissive 缺失 → 1×1 纯色回退
        expect(mat.textures.orm.descriptor.size).toEqual([1, 1, 1]);
        expect(mat.textures.emissive.descriptor.size).toEqual([1, 1, 1]);
        expect(mat.baseColorFactor).toEqual([0.8, 0.9, 1, 1]);
        expect(mat.metallicFactor).toBe(0.5);
        expect(mat.roughnessFactor).toBe(0.7);
        expect(mat.emissiveStrength).toBe(0.4);
        expect(mat.normalScale).toBe(1);
        expect(mat.occlusionStrength).toBe(1);
        expect(mat.alphaCutoff).toBe(0);
        expect(mat.doubleSided).toBe(true);
        // 无材质 / 空贴图 → 全回退默认值 + flags 双面
        const empty = createPbrMaterialFromTextures(null, new Map(), { generateMipmap: false });
        const empty2 = createPbrMaterialFromTextures({ flags: 1, ormTexture: 'none' }, new Map());

        expect(empty.textures.baseColor.descriptor.size).toEqual([1, 1, 1]);
        expect(empty.baseColorFactor).toEqual([1, 1, 1, 1]);
        expect(empty.metallicFactor).toBe(1);
        expect(empty.roughnessFactor).toBe(1);
        expect(empty.emissiveStrength).toBe(0.8);
        expect(empty.doubleSided).toBe(false);
        expect(empty2.doubleSided).toBe(true);
        // normal 语义贴图仍按 VTC1 colorSpace 决定 sRGB（此处 raw 编码 normal 使用 linear）
        const normalEnc = encodeVtc1(new Uint8Array([128, 128, 255, 255]), 1, 1, { encoding: VTC1_ENC_RAW_RGBA8, semantic: VTC1_SEM_NORMAL, colorSpace: VTC1_COLOR_LINEAR });
        const normalTex = createVtc1TextureData(decodeVtc1(new Uint8Array(normalEnc.buffer)), 'n');

        expect(normalTex.descriptor.format).toBe('rgba8unorm');
    });

    it('VirtualMeshScene Phase B 字段默认值与创建', () =>
    {
        const scene = createVirtualMeshScene({ assetUrl: 'a.vgm' });

        expect(scene.shadows).toBe(false);
        expect(scene.postProcess).toBe(true);
        expect(scene.preserveBackground).toBe(false);
        expect(scene.triangleCulling).toBe(false);
        expect(scene.triCullMinPixels).toBe(0.25);
        const custom = createVirtualMeshScene({
            assetUrl: 'b.vgm',
            shadows: true,
            postProcess: false,
            preserveBackground: true,
            triangleCulling: true,
            triCullMinPixels: 0.5,
        });

        expect(custom.shadows).toBe(true);
        expect(custom.postProcess).toBe(false);
        expect(custom.preserveBackground).toBe(true);
        expect(custom.triangleCulling).toBe(true);
        expect(custom.triCullMinPixels).toBe(0.5);
        expect(VIRTUAL_MESH_DEBUG_MODES.length).toBe(10);
    });
});

describe('#1061 Phase B uniform/统计纯函数（runtime 与单测共用口径）', () =>
{
    it('resolveVirtualMeshLighting / buildPbrUniformValues / buildPostUniformValues / summarizePbrTextureBytes', () =>
    {
        const defaults = resolveVirtualMeshLighting();

        expect(defaults).toEqual(DEFAULT_VIRTUAL_MESH_LIGHTING);
        expect(resolveVirtualMeshLighting({ exposure: 2, toneMap: 'reinhard', lightIntensity: 5 })).toMatchObject({
            exposure: 2, toneMap: 'reinhard', lightIntensity: 5, lightDirection: [0, 1, 0],
        });
        // 无材质默认 uniform
        const none = buildPbrUniformValues(null, true, true, defaults);

        expect(Array.from(none.baseColorFactor)).toEqual([1, 1, 1, 1]);
        expect(Array.from(none.params)).toEqual([1, 1, 1, 1]);
        expect(Array.from(none.params2)).toEqual([1, 0, 0, 0]);
        // 有材质：默认字段填充 + 自定义字段 + post/shadow 开关
        const textures = {
            baseColor: createSolidPbrTextureData(1, 2, 3, 255),
            normal: createSolidPbrTextureData(128, 128, 255, 255),
            orm: createSolidPbrTextureData(255, 180, 0, 255),
            emissive: createSolidPbrTextureData(0, 0, 0, 255),
        };
        const mat = {
            textures,
            baseColorFactor: [0.5, 0.6, 0.7, 0.8] as const,
            metallicFactor: 0.2,
            roughnessFactor: 0.4,
            emissiveStrength: 0.9,
        };
        const values = buildPbrUniformValues(mat, true, false, defaults);

        [0.5, 0.6, 0.7, 0.8].forEach((v, i) => expect(values.baseColorFactor[i]).toBeCloseTo(v, 5));
        [0.2, 0.4, 0.9, 1].forEach((v, i) => expect(values.params[i]).toBeCloseTo(v, 5));
        expect(Array.from(values.params2)).toEqual([1, 0, 1, 0]);
        expect(values.lightColor[0]).toBe(1);
        expect(values.lightColor[1]).toBe(1);
        expect(values.lightColor[2]).toBe(1);
        expect(values.lightColor[3]).toBeCloseTo(2.6, 5);
        [0.55, 0.60, 0.68, 1].forEach((v, i) => expect(values.ambientSky[i]).toBeCloseTo(v, 5));
        [0.12, 0.13, 0.15, 1].forEach((v, i) => expect(values.ambientGround[i]).toBeCloseTo(v, 5));
        // 材质空字段默认值回退 + shadow/post 标记
        const minMat = buildPbrUniformValues({ textures }, false, true, defaults);

        expect(Array.from(minMat.baseColorFactor)).toEqual([1, 1, 1, 1]);
        expect(Array.from(minMat.params)).toEqual([1, 1, 1, 1]);
        expect(Array.from(minMat.params2)).toEqual([1, 0, 0, 1]);
        // 后处理 uniform：aces/reinhard/linear 模式映射 + 背景
        expect(Array.from(buildPostUniformValues(defaults, [0.03, 0.035, 0.048, 1]).params)).toEqual([1, 2, 1, 0]);
        expect(Array.from(buildPostUniformValues({ ...defaults, toneMap: 'reinhard', exposure: 0.5 }, [0, 0, 0, 1]).params)).toEqual([0.5, 1, 1, 0]);
        expect(Array.from(buildPostUniformValues({ ...defaults, toneMap: 'linear' }, [0, 0, 0, 1]).background)).toEqual([0, 0, 0, 1]);
        // 贴图字节统计
        expect(summarizePbrTextureBytes(null)).toEqual({ textureCount: 0, textureRawBytes: 0 });
        expect(summarizePbrTextureBytes({ textures })).toEqual({ textureCount: 4, textureRawBytes: 4 * 4 });
        const decoded = makeDecodedRgba(4, 8, 1, 1, 1, VTC1_COLOR_LINEAR);
        const stat2 = summarizePbrTextureBytes({ textures: { ...textures, normal: createVtc1TextureData(decoded, 'n') } });

        expect(stat2.textureRawBytes).toBe(3 * 4 + 4 * 8 * 4);
    });

    it('computeClusterSphereAabb / buildShadowUniformValues：簇包围球 AABB、变换与回退', () =>
    {
        // 2 簇：球心 (1,2,3) r=1 与 (-2,0,1) r=0.5
        const clusterU32 = new Uint32Array(40);
        const f32 = new Float32Array(clusterU32.buffer);

        f32.set([1, 2, 3, 1], 0);
        f32.set([-2, 0, 1, 0.5], 20);
        const aabb = computeClusterSphereAabb(clusterU32, 2, 1);

        expect(aabb.min).toEqual([-2.5, -0.5, 0.5]);
        expect(aabb.max).toEqual([2, 3, 4]);
        // modelScale 放大
        const scaled = computeClusterSphereAabb(clusterU32, 2, 10);

        expect(scaled.min[0]).toBeCloseTo(-25, 5);
        expect(scaled.max[1]).toBeCloseTo(30, 5);
        // clusterCount 超界钳制 + NaN 簇跳过 + 全无效回退
        const invalid = new Float32Array(40);

        invalid.fill(Number.NaN);
        const invalidU32 = new Uint32Array(invalid.buffer);
        const fallback = computeClusterSphereAabb(invalidU32, 999, 2, [-1, -1, -1], [1, 1, 1]);

        expect(fallback.min).toEqual([-2, -2, -2]);
        expect(fallback.max).toEqual([2, 2, 2]);
        const zeroScaleFallback = computeClusterSphereAabb(new Uint32Array(0), 0, 0, [1, 2, 3], [4, 5, 6]);

        expect(zeroScaleFallback.min).toEqual([1, 2, 3]);
        expect(zeroScaleFallback.max).toEqual([4, 5, 6]);
        // 部分簇有效（一簇含 NaN）
        const mixed = new Float32Array(40);

        mixed.set([0, 0, 0, 1], 0);
        mixed.set([Number.NaN, 0, 0, 1], 20);
        const mixedAabb = computeClusterSphereAabb(new Uint32Array(mixed.buffer), 2, 1);

        expect(mixedAabb.min).toEqual([-1, -1, -1]);
        expect(mixedAabb.max).toEqual([1, 1, 1]);
        // buildShadowUniformValues：stats/params/enabled/映射
        const bucketBase = new Uint32Array([0, 1, 2, 3]);
        const out = buildShadowUniformValues({
            clusterU32,
            clusterCount: 2,
            modelScale: 1,
            lightDirection: [0, 1, 0],
            shadowStrength: 0.75,
            bucketBase,
            enabled: true,
            mapSize: 512,
        });

        expect(out.stats.enabled).toBe(true);
        expect(out.stats.mapSize).toBe(512);
        expect(out.stats.strength).toBe(0.75);
        expect(out.stats.lightDirection).toEqual([0, 1, 0]);
        expect(out.params[0]).toBeCloseTo(out.stats.depthBias, 6);
        expect(out.params[1]).toBeCloseTo(out.stats.texelWorldSize * VM_SHADOW_NORMAL_BIAS_TEXELS, 6);
        expect(out.params[2]).toBe(0.75);
        expect(out.params[3]).toBe(1);
        expect(Array.from(out.bucketBase)).toEqual([0, 1, 2, 3]);
        expect(out.lightViewProj.length).toBe(16);
        // 默认 mapSize = VM_SHADOW_MAP_SIZE + enabled=false
        const off = buildShadowUniformValues({
            clusterU32, clusterCount: 2, modelScale: 1, lightDirection: [0, 1, 0], shadowStrength: 1, bucketBase, enabled: false,
        });

        expect(off.stats.enabled).toBe(false);
        expect(off.stats.mapSize).toBe(VM_SHADOW_MAP_SIZE);
    });

    it('parseTriCullStats / compareTriCullResults / buildTriCullUniformValues / computePhaseBMemoryBytes', () =>
    {
        const parsed = parseTriCullStats([10, 2, 3, 4, 5, 30, 0, 10], [3, 10, 0, 0], 100);

        expect(parsed).toEqual({
            enabled: true,
            capacity: 100,
            inputTriangles: 30,
            visibleTriangles: 10,
            storedTriangles: 10,
            culledBackface: 2,
            culledDegenerate: 3,
            culledSmall: 4,
            keptNearClip: 5,
            overflow: 0,
            cullRate: 1 - 10 / 30,
            drawArgs: [3, 10, 0, 0],
        });
        // 容量小于 visible → storedTriangles 截断；零输入 cullRate 0；空数组安全
        expect(parseTriCullStats([8, 0, 0, 0, 0, 0, 0, 0], [3, 8, 0, 0], 4).storedTriangles).toBe(4);
        expect(parseTriCullStats([8, 0, 0, 0, 0, 0, 0, 0], [3, 8, 0, 0], 4).cullRate).toBe(0);
        expect(parseTriCullStats([], [], 0)).toMatchObject({ capacity: 0, drawArgs: [0, 0, 0, 0] });
        // compareTriCullResults
        const gpu = parseTriCullStats([3, 1, 1, 1, 0, 6, 0, 3], [3, 3, 0, 0], 10);
        const cpuBase = {
            inputTriangles: 6, visibleTriangles: 3, culledBackface: 1, culledDegenerate: 1, culledSmall: 1, keptNearClip: 0,
            visibleRecords: Uint32Array.from([5, 6, 7]),
        };

        expect(compareTriCullResults(gpu, cpuBase, [7, 5, 6])).toEqual({ pass: true, countsMatch: true, recordsMatch: true, missingCount: 0, extraCount: 0 });
        // 计数不一致 → fail
        const badCount = compareTriCullResults({ ...gpu, overflow: 1 }, cpuBase, [5, 6, 7]);

        expect(badCount.pass).toBe(false);
        expect(badCount.countsMatch).toBe(false);
        // 记录缺失/多余/重复
        const missing = compareTriCullResults(gpu, cpuBase, [5, 5, 6]);

        expect(missing.recordsMatch).toBe(false);
        expect(missing.missingCount).toBe(1);
        expect(missing.extraCount).toBe(1);
        const extra = compareTriCullResults(gpu, cpuBase, [5, 6, 7, 8]);

        expect(extra.recordsMatch).toBe(false);
        expect(extra.extraCount).toBe(1);
        // buildTriCullUniformValues：Float32Array 复用/复制、NaN 阈值、非法尺寸钳制
        const identity = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
        const bucketBase = new Uint32Array([4, 5, 6, 7]);
        const u = buildTriCullUniformValues({
            viewProj: identity, width: 0, height: -5, minPixels: Number.NaN, backfaceEnabled: true, modelScale: 2, capacity: 3.9, bucketBase,
        });

        expect(u.viewProj).toBe(identity);
        expect(Array.from(u.params)).toEqual([0, 1, 2, 3]);
        expect(Array.from(u.viewport)).toEqual([1, 1, 0, 0]);
        expect(u.bucketBase).toBe(bucketBase);
        const u2 = buildTriCullUniformValues({
            viewProj: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1], width: 1440, height: 840, minPixels: 0.25, backfaceEnabled: false, modelScale: 1, capacity: 100, bucketBase,
        });

        expect(u2.viewProj).toBeInstanceOf(Float32Array);
        expect(Array.from(u2.params)).toEqual([0.25, 0, 1, 100]);
        expect(Array.from(u2.viewport)).toEqual([1440, 840, 0, 0]);
        // computePhaseBMemoryBytes
        const mem = computePhaseBMemoryBytes({ pbr: true, shadows: true, postProcess: true, triangleCulling: true, width: 1440, height: 840, visibleTrisBytes: 100, triStatsBytes: 32, triArgsBytes: 16 });

        expect(mem.shadowMap).toBe(1024 * 1024 * 4);
        expect(mem.hdrTarget).toBe(1440 * 840 * 8);
        expect(mem.triCullBuffers).toBe(148);
        expect(mem.total).toBe(mem.shadowMap + mem.hdrTarget + mem.triCullBuffers);
        const mem2 = computePhaseBMemoryBytes({ pbr: false, shadows: true, postProcess: true, triangleCulling: true, width: 1440, height: 840, visibleTrisBytes: 100, triStatsBytes: 32, triArgsBytes: 16 });

        expect(mem2.total).toBe(0);
        const mem3 = computePhaseBMemoryBytes({ pbr: true, shadows: false, postProcess: false, triangleCulling: false, width: 0, height: 0, visibleTrisBytes: 0, triStatsBytes: 0, triArgsBytes: 0 });

        expect(mem3.total).toBe(0);
        expect(computePhaseBMemoryBytes({ pbr: true, shadows: true, postProcess: true, triangleCulling: true, width: 10, height: 10, shadowMapSize: 512, visibleTrisBytes: 1, triStatsBytes: 1, triArgsBytes: 1 }).shadowMap).toBe(512 * 512 * 4);
    });
});

describe('#1061 Phase B 分支补充（不变量与边界默认值）', () =>
{
    it('mobile-compat：BC 特性存在/无、档位 medium/low 触发分支与贴图上传路径', () =>
    {
        // BC 特性存在 → pass 分支（带 PBR 贴图字节详情）
        const withBc = assessMobileCompatibility({
            features: ['bgra8unorm-storage', 'texture-compression-bc'],
            pbr: true, textureCount: 4, textureRawBytes: 262144, textureStoredBytes: 57600,
        });

        expect(withBc.checks.find((c) => c.id === 'texture-compression-bc')!.status).toBe('pass');
        expect(withBc.checks.find((c) => c.id === 'texture-compression-bc')!.detail).toContain('贴图 4 张');
        // 无 PBR 的 BC 详情分支
        const noPbr = assessMobileCompatibility({ features: ['texture-compression-bc'] });

        expect(noPbr.checks.find((c) => c.id === 'texture-compression-bc')!.detail).not.toContain('贴图');
        // 无 BC 且无 PBR 分支
        const noBcNoPbr = assessMobileCompatibility({});

        expect(noBcNoPbr.checks.find((c) => c.id === 'texture-compression-bc')!.status).toBe('warn');

        // recommendQualityProfile 分支：
        // 1) storage buffer < 8（即使有 bgra8unorm-storage）→ low 且 triangleCulling=false（<7 才 false；4<7）
        expect(recommendQualityProfile({ features: ['bgra8unorm-storage'], limits: { maxStorageBuffersPerShaderStage: 7 } }).triangleCulling).toBe(true);
        expect(recommendQualityProfile({ features: ['bgra8unorm-storage'], limits: { maxStorageBuffersPerShaderStage: 6 } }).triangleCulling).toBe(false);
        // 2) 高 limit 但几何 >64 MiB → medium
        const geoMedium = recommendQualityProfile({
            features: ['bgra8unorm-storage'],
            limits: { maxStorageBuffersPerShaderStage: 16, maxStorageBufferBindingSize: 512 * 1024 * 1024, maxBufferSize: 1024 * 1024 * 1024 },
            geometryBytes: 100 * 1024 * 1024,
        });

        expect(geoMedium.name).toBe('medium');
        expect(geoMedium.streaming).toBe(false);
        // 3) binding 128 MiB + 大几何但非 10M+ → low（maxBinding<=128 且 geometry>64）
        const lowByGeo = recommendQualityProfile({
            limits: { maxStorageBuffersPerShaderStage: 8, maxStorageBufferBindingSize: 128 * 1024 * 1024, maxBufferSize: 256 * 1024 * 1024 },
            geometryBytes: 100 * 1024 * 1024,
            streaming: false,
        });

        expect(lowByGeo.name).toBe('low');
        // 4) 高 limit + 小资产 + streaming=true → high 且 streaming=true
        const highStreaming = recommendQualityProfile({
            features: ['bgra8unorm-storage'],
            limits: { maxStorageBuffersPerShaderStage: 16, maxStorageBufferBindingSize: 512 * 1024 * 1024, maxBufferSize: 1024 * 1024 * 1024 },
            sourceTriangles: 1000,
            streaming: true,
        });

        expect(highStreaming.name).toBe('high');
        expect(highStreaming.streaming).toBe(true);
        // 5) 10M+ 未流式但 binding 足够大且 geometry <= maxBinding → medium（isLow 条件全假）
        const bigMedium = recommendQualityProfile({
            features: ['bgra8unorm-storage'],
            limits: { maxStorageBuffersPerShaderStage: 16, maxStorageBufferBindingSize: 512 * 1024 * 1024, maxBufferSize: 1024 * 1024 * 1024 },
            sourceTriangles: 12_582_912,
            geometryBytes: 500 * 1024 * 1024,
            streaming: false,
        });

        expect(bigMedium.name).toBe('medium');
    });

    it('transformLoadedVirtualMeshAsset：实例平移/均匀缩放同步顶点、簇球/误差、基线位置（Phase B WorldDemo 每实例变换/材质）', async () =>
    {
        const worldPath = fileURLToPath(new URL('../../feng3d/examples/resources/virtual-mesh/world/world_demo.vwp1', import.meta.url));
        const bytes = readFileSync(worldPath);
        const ab = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
        const world = await loadVirtualWorldAsset('/virtual-mesh/world/world_demo.vwp1', {
            fetchWorld: async () => ({ arrayBuffer: ab as ArrayBuffer, fetchMs: 1 }),
        });
        const loaded = world.assets.get('cube')!.loaded!;
        const before = {
            vx: loaded.geometry.vertexPos[0],
            vy: loaded.geometry.vertexPos[1],
            vz: loaded.geometry.vertexPos[2],
            sphereR: loaded.parsed.clusters.cullSphere[3],
            ownError: loaded.parsed.clusters.ownError[0],
            parentError: loaded.parsed.clusters.parentError[0],
            baseX: loaded.baseline.positions[0],
            clusterOwnError: new Float32Array(loaded.geometry.clusterU32.buffer, loaded.geometry.clusterU32.byteOffset, loaded.geometry.clusterU32.byteLength / 4)[16],
        };
        const out = transformLoadedVirtualMeshAsset(loaded, { translation: [5, -2, 3], scale: 2 });

        expect(out).toBe(loaded);
        expect(loaded.geometry.vertexPos[0]).toBeCloseTo(before.vx * 2 + 5, 4);
        expect(loaded.geometry.vertexPos[1]).toBeCloseTo(before.vy * 2 - 2, 4);
        expect(loaded.geometry.vertexPos[2]).toBeCloseTo(before.vz * 2 + 3, 4);
        expect(loaded.parsed.clusters.cullSphere[3]).toBeCloseTo(before.sphereR * 2, 4);
        expect(loaded.parsed.clusters.ownError[0]).toBeCloseTo(before.ownError * 2, 4);
        expect(loaded.parsed.clusters.parentError[0]).toBeCloseTo(before.parentError * 2, 4);
        expect(loaded.baseline.positions[0]).toBeCloseTo(before.baseX * 2 + 5, 4);
        const clusterF32 = new Float32Array(loaded.geometry.clusterU32.buffer, loaded.geometry.clusterU32.byteOffset, loaded.geometry.clusterU32.byteLength / 4);

        expect(clusterF32[16]).toBeCloseTo(before.clusterOwnError * 2, 4);
    });

    it('defaultFetchWorld：HTTP 非 200 / 网络失败抛明确错误（世界包加载默认 fetch 分支）', async () =>
    {
        const prevFetch = globalThis.fetch;

        try
        {
            (globalThis as unknown as { fetch: unknown }).fetch = async () => ({ ok: false, status: 503 });

            await expect(loadVirtualWorldAsset('/virtual-mesh/world/missing.vwp1')).rejects.toThrow(/HTTP 503/);
            await expect(loadVirtualWorldAsset('/virtual-mesh/world/missing.vwp1', { fetchWorld: undefined })).rejects.toThrow(/HTTP 503/);
            (globalThis as unknown as { fetch: unknown }).fetch = async () =>
            {
                throw new Error('network down');
            };
            await expect(loadVirtualWorldAsset('/virtual-mesh/world/missing.vwp1')).rejects.toThrow(/network down/);
        }
        finally
        {
            (globalThis as unknown as { fetch: unknown }).fetch = prevFetch;
        }
    });

    it('shadow / tri-cull / PBR 纯函数剩余默认值分支', () =>
    {
        // 负 NdotL 与 >1 钳制
        const cam = shadowCam([-1, -1, -1], [1, 1, 1], [0, 1, 0]);

        expect(computeShadowBias(cam, -5).normalBiasWorld).toBeCloseTo(computeShadowBias(cam, 0).normalBiasWorld, 8);
        expect(computeShadowBias(cam, 5).normalBiasWorld).toBe(0);
        // AABB：clusterCount NaN/负、modelScale 负值回退到 1；0 簇非有限 fallback
        expect(computeClusterSphereAabb(new Uint32Array(20), Number.NaN, 1, [0, 0, 0], [1, 1, 1]).max).toEqual([1, 1, 1]);
        const nanCluster = new Float32Array(20).fill(Number.NaN);

        expect(computeClusterSphereAabb(new Uint32Array(nanCluster.buffer), 1, -2, [1, 2, 3], [4, 5, 6]).min).toEqual([1, 2, 3]);
        // aabbMin y/z 非有限 + aabbMax 非有限 + 光源方向 y/z 非有限 + 正 modelScale 回退缩放
        expect(shadowCam([0, Number.NaN, Infinity], [1, 1, 1], [0, 1, 0]).texelWorldSize).toBeGreaterThan(0);
        // 内层包围球不扩大 AABB（if 分支 false 路径）
        const nested = new Float32Array(40);

        nested.set([0, 0, 0, 5], 0);
        nested.set([0, 0, 0, 1], 20);
        const nestedAabb = computeClusterSphereAabb(new Uint32Array(nested.buffer), 2, 1);

        expect(nestedAabb.min).toEqual([-5, -5, -5]);
        expect(nestedAabb.max).toEqual([5, 5, 5]);
        // aabbMax 非有限 + 光源方向 y/z 非有限 + 正 modelScale 回退缩放
        expect(shadowCam([0, 0, 0], [Number.NaN, Infinity, -Infinity], [0, 1, 0]).texelWorldSize).toBeGreaterThan(0);
        expect(shadowCam([-1, -1, -1], [1, 1, 1], [1, Number.NaN, 0]).lightDir).toEqual([0, 1, 0]);
        expect(shadowCam([-1, -1, -1], [1, 1, 1], [1, 0, Number.NaN]).lightDir).toEqual([0, 1, 0]);
        const invalidClusters = new Uint32Array(new Float32Array(20).fill(Number.NaN).buffer);

        expect(computeClusterSphereAabb(invalidClusters, 1, 2, [1, 1, 1], [2, 2, 2]).max).toEqual([4, 4, 4]);
        // 无 mapSize/fallback 的 buildShadowUniformValues 默认分支
        const out = buildShadowUniformValues({
            clusterU32: new Uint32Array(20), clusterCount: 1, modelScale: 1, lightDirection: [0, 1, 0], shadowStrength: 1,
            bucketBase: new Uint32Array(4), enabled: false,
        });

        expect(out.stats.mapSize).toBe(VM_SHADOW_MAP_SIZE);
        expect(out.params.length).toBe(4);
        // tri-cull 默认分支：负 minPixels 钳制 0、缺失字段安全
        const u = buildTriCullUniformValues({
            viewProj: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1], width: 10, height: 10, minPixels: -3, backfaceEnabled: false, modelScale: 1, capacity: -1, bucketBase: new Uint32Array(4),
        });

        expect(Array.from(u.params)).toEqual([0, 0, 1, 0]);
        // parseTriCullStats 缺字段数组
        expect(parseTriCullStats([1], [3], 4)).toMatchObject({ inputTriangles: 0, culledBackface: 0, drawArgs: [3, 0, 0, 0] });
        // cullTrianglesReference：maxVisible=0 全部不写；minPixels 负值按 0；缺失桶计数默认 0
        const geom: TriCullGeometry = {
            clusterWords: (() => { const w = new Uint32Array(20); w[12] = 0; w[13] = 0; w[14] = 1; w[15] = 3; return w; })(),
            vertexPos: Float32Array.from([-0.5, -0.5, 0.5, 1, 0.5, -0.5, 0.5, 1, 0, 0.5, 0.5, 1]),
            indices: Uint32Array.from([0x00020001, 0]),
            modelScale: 1,
            viewProj: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1],
            width: 100,
            height: 100,
        };
        const res = cullTrianglesReference(new Uint32Array([0]), [0, 0, 0, 0], [1], geom, { minPixels: -5, backfaceEnabled: true, maxVisible: 0 });

        expect(res.visibleTriangles).toBe(1);
        expect(res.storedTriangles).toBe(0);
        expect(res.visibleRecords.length).toBe(0);
        // 单顶点 w<=0 的保守 near-clip 分支
        const m = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, -1, 0, 0, 0, 0.5]);

        expect(classifyProjectedTriangle([0, 0, 0.75], [0.1, 0, 0.25], [0, 0.1, 0.25], m, 100, 100, { minPixels: 1, backfaceEnabled: true }).kind).toBe('near-clip');
        // PBR：完整自定义字段分支 + 无 size 贴图统计 + 通道 decoded/options 分支
        const textures = {
            baseColor: createSolidPbrTextureData(1, 2, 3),
            normal: createSolidPbrTextureData(128, 128, 255),
            orm: createSolidPbrTextureData(255, 180, 0),
            emissive: createSolidPbrTextureData(0, 0, 0),
        };
        const fullMat = {
            textures,
            baseColorFactor: [1, 1, 1, 1] as const,
            metallicFactor: 0.3,
            roughnessFactor: 0.6,
            emissiveStrength: 0.2,
            normalScale: 0.5,
            occlusionStrength: 0.25,
            alphaCutoff: 0.5,
        };
        const full = buildPbrUniformValues(fullMat, false, false, DEFAULT_VIRTUAL_MESH_LIGHTING);

        [0.3, 0.6, 0.2, 0.5].forEach((v, i) => expect(full.params[i]).toBeCloseTo(v, 6));
        [0.25, 0.5, 0, 0].forEach((v, i) => expect(full.params2[i]).toBeCloseTo(v, 6));
        expect(summarizePbrTextureBytes({ textures: { baseColor: {} as never, normal: textures.normal, orm: textures.orm, emissive: textures.emissive } }).textureCount).toBe(4);
        const decodedSmall = makeDecodedRgba(2, 2, 1, 2, 3, VTC1_COLOR_LINEAR);

        expect(createPbrTextureChannel(decodedSmall, PBR_FALLBACK_COLORS.baseColor, 'x', { generateMipmap: false }).descriptor.size).toEqual([2, 2, 1]);
        const withAll = createPbrMaterialFromTextures({
            baseColorTexture: 'b', normalTexture: 'n', ormTexture: 'o', emissiveTexture: 'e',
            baseColorFactor: [1, 1, 1, 1], metallicFactor: 1, roughnessFactor: 1, emissiveStrength: 1, flags: 0,
        }, new Map([
            ['b', makeDecodedRgba(2, 2, 1, 2, 3, VTC1_COLOR_SRGB)],
            ['n', decodedSmall],
            ['o', decodedSmall],
            ['e', makeDecodedRgba(2, 2, 0, 0, 0, VTC1_COLOR_SRGB)],
        ]), { generateMipmap: false });

        expect(withAll.textures.emissive.descriptor.format).toBe('rgba8unorm-srgb');
        expect(withAll.doubleSided).toBe(false);
    });
});

describe('#1061 Phase B 着色器生成断言（TSL → WGSL）', () =>
{
    const shaders = getVirtualMeshShaders();

    it('PBR：Cook-Torrance BRDF + 阴影 PCF 采样 + 环境近似 + 内联/后处理双输出路径', () =>
    {
        const f = shaders.pbr.fragment;

        expect(f).toContain('@fragment');
        expect(f).toContain('vmPbrMaterialUniforms');
        expect(f).toContain('vmShadowUniforms');
        expect(f).toContain('sampler_comparison');
        expect(f).toContain('textureSampleCompare');
        expect(f).toContain('pbrD');
        expect(f).toContain('pbrF');
        expect(f).toContain('pbrFenv');
        expect(f).toContain('pbrEnvSpec');
        expect(f).toContain('pbrTap');
        expect(f).toContain('baseColorTexture_texture');
        expect(f).toContain('normalTexture_texture');
        expect(f).toContain('ormTexture_texture');
        expect(f).toContain('emissiveTexture_texture');
        // params2.z < 0.5 时片元内联 ACES + sRGB 编码
        expect(f).toContain('pbrColor');
        expect(shaders.pbr.vertex).toContain('@vertex');
        // 逐三角形路径顶点读取 visibleTris（DrawIndirect：gl_VertexID=角点，gl_InstanceID=可见三角形槽）
        expect(shaders.pbrTri.vertex).toContain('visibleTris');
        expect(shaders.pbrTri.vertex).toContain('triRecord');
        expect(shaders.pbrTri.fragment).toContain('textureSampleCompare');
    });

    it('阴影深度顶点 / HDR 后处理 / 逐三角形剔除 compute 关键指令均生成', () =>
    {
        expect(shaders.shadowVertex).toContain('@vertex');
        expect(shaders.shadowVertex).not.toContain('@fragment');
        expect(shaders.shadowVertex).toContain('vmShadowUniforms');
        expect(shaders.shadowVertex).toContain('lightViewProj');
        expect(shaders.post.vertex).toContain('@vertex');
        expect(shaders.post.vertex).toContain('vmPostUv');
        expect(shaders.post.fragment).toContain('vmPostUniforms');
        expect(shaders.post.fragment).toContain('postHdr');
        expect(shaders.post.fragment).toContain('hdrTexture_texture');
        expect(shaders.triCull.cull).toContain('atomicAdd(&triStats');
        expect(shaders.triCull.cull).toContain('visibleTris');
        expect(shaders.triCull.cull).toContain('tcArea');
        expect(shaders.triCull.cull).toContain('tcPixelArea');
        expect(shaders.triCull.cull).toContain('vmTriCullUniforms');
        expect(shaders.triCull.reset).toContain('triStats');
        expect(shaders.triCull.finalize).toContain('triArgs');
    });
});
