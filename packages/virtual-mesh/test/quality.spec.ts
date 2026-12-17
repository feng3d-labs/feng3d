import { describe, expect, it } from 'vitest';
import { INVALID_GROUP } from '../src/format/vgm-format';
import {
    buildHizPyramid,
    hizMipCount,
    hizMipSize,
    nearPlaneFromProjection,
    testSphereOccludedByHiz,
    type HizCamera,
    type HizPyramid,
} from '../src/quality/hiz';
import {
    cullReferenceTwoPhase,
    isRescuedClusterEntry,
    maskClusterId,
    RESCUED_CLUSTER_FLAG,
    verifyTwoPhaseSelection,
    type VmOcclusionStage,
} from '../src/quality/occlusion-culling';
import {
    classifyVisibilityTiles,
    compareResolvedAttributes,
    decodeOctNormal,
    decodeVisId,
    encodeVisId,
    isValidVisId,
    packTileWord,
    rasterizeVisibilityReference,
    resolveVisibilityReference,
    tileWordBoundary,
    tileWordClass,
    tileWordCovered,
    tileWordValid,
    VIS_ATTR,
    VIS_RESOLVED_FLOATS_PER_PIXEL,
    VIS_TILE_CLASS_EMPTY,
    VIS_TILE_CLASS_FULL,
    VIS_TILE_CLASS_PARTIAL,
    type VisReferenceScene,
    type VisResolveGeometry,
} from '../src/quality/visibility';
import {
    suggestedModelScaleForRealSize,
    VM_MIN_PROJECT_DISTANCE,
    VM_SCALE_CONSTANT_AUDIT,
    vmMinProjectDistance,
} from '../src/quality/scale-constants';
import { assessMobileCompatibility } from '../src/quality/mobile-compat';
import {
    cullReference,
    extractFrustumPlanes,
    isBackfaceCulled,
    verifySelection,
} from '../src/logic/VirtualMeshCpuReference';
import { makeCameraMatrices, makeCameraParams, makeChainTable, makeClusterTable, packCone } from './helpers/cpuFixtures';

function fillDepth(width: number, height: number, value = 1): Float32Array
{
    return new Float32Array(width * height).fill(value);
}

function fillRectDepth(width: number, height: number, x0: number, y0: number, x1: number, y1: number, value: number, base = 1): Float32Array
{
    const depth = fillDepth(width, height, base);

    for (let y = Math.max(0, y0); y < Math.min(height, y1); y++)
    {
        for (let x = Math.max(0, x0); x < Math.min(width, x1); x++) depth[y * width + x] = value;
    }

    return depth;
}

function hizCamera(distance = 4, options: { near?: number; far?: number } = {}): HizCamera
{
    const cam = makeCameraMatrices(distance, options);

    return { view: cam.view, proj: cam.proj };
}

/** 单簇可见表（无父子关系，parentError=1e30 使基础选层恒通过，仅受视锥/遮挡影响）。 */
function makeSingleClusters(spheres: readonly (readonly [number, number, number, number])[])
{
    return makeClusterTable(spheres.map((s) => ({
        cullSphere: s,
        ownSphere: s,
        parentSphere: s,
        ownError: -1,
        parentError: 1e30,
        triCount: 12,
        lod: 0,
        groupId: 0,
        childGroupId: INVALID_GROUP,
    })));
}

/** 八面体法线编码（与 decodeOctNormal / VMZ8 约定一致）。 */
function packOctNormal(normal: readonly [number, number, number]): number
{
    const l1 = Math.abs(normal[0]) + Math.abs(normal[1]) + Math.abs(normal[2]) || 1;
    let ox = normal[0] / l1;
    let oy = normal[1] / l1;

    if (normal[2] < 0)
    {
        const tx = (1 - Math.abs(oy)) * (ox >= 0 ? 1 : -1);
        const ty = (1 - Math.abs(ox)) * (oy >= 0 ? 1 : -1);

        ox = tx;
        oy = ty;
    }
    const q = (v: number) => Math.max(0, Math.min(255, Math.round(v * 127 + 128)));

    return ((q(ox) & 0xff) | ((q(oy) & 0xff) << 8)) >>> 0;
}

interface TestMesh
{
    readonly positions: readonly (readonly [number, number, number])[];
    readonly normals: readonly (readonly [number, number, number])[];
    readonly cavities: readonly number[];
    readonly triangles: readonly (readonly [number, number, number])[];
    readonly triangleClusters: readonly number[];
    readonly triangleTriIndices: readonly number[];
    readonly clusterTriCounts: readonly number[];
    readonly clusterVertCounts: readonly number[];
    readonly materialCount?: number;
}

/** 把测试网格装配成与运行时 GPU 缓冲同布局的解析输入。 */
function buildResolveGeometry(mesh: TestMesh, viewProj: ArrayLike<number>, modelScale = 1): VisResolveGeometry
{
    const clusterCount = mesh.clusterTriCounts.length;
    const clusterWords = new Uint32Array(clusterCount * 20);
    const vertexPos = new Float32Array(mesh.positions.length * 4);
    const vertexNormal = new Uint32Array(mesh.positions.length);
    // 每个簇的索引流按 ceil(triCount*3/2) 个 word 单独对齐（与运行时页内簇索引布局一致）
    let totalIndexWords = 0;

    for (const triCnt of mesh.clusterTriCounts) totalIndexWords += Math.ceil((triCnt * 3) / 2);
    const indices = new Uint32Array(totalIndexWords);
    let vertBase = 0;
    let indexBase = 0;
    let cursor = 0;

    for (let c = 0; c < clusterCount; c++)
    {
        const base = c * 20;

        clusterWords[base + 12] = vertBase;
        clusterWords[base + 13] = indexBase;
        clusterWords[base + 14] = mesh.clusterTriCounts[c];
        clusterWords[base + 15] = ((mesh.clusterVertCounts[c] & 0xff) | ((0 & 0xf) << 8) | ((c & 0x7fff) << 12)) >>> 0;
        for (let t = 0; t < mesh.clusterTriCounts[c]; t++)
        {
            const triIdx = cursor + t;
            const tri = mesh.triangles[triIdx];

            for (let corner = 0; corner < 3; corner++)
            {
                const k = t * 3 + corner;
                const wordIndex = indexBase + (k >>> 1);
                // GPU 索引用簇内局部顶点索引（相对 geomVertBase）
                const localVert = (tri[corner] - vertBase) & 0xffff;

                if ((k & 1) === 0) indices[wordIndex] = localVert;
                else indices[wordIndex] = (indices[wordIndex] | (localVert << 16)) >>> 0;
            }
        }
        vertBase += mesh.clusterVertCounts[c];
        indexBase += Math.ceil((mesh.clusterTriCounts[c] * 3) / 2);
        cursor += mesh.clusterTriCounts[c];
    }

    for (let v = 0; v < mesh.positions.length; v++)
    {
        vertexPos[v * 4] = mesh.positions[v][0];
        vertexPos[v * 4 + 1] = mesh.positions[v][1];
        vertexPos[v * 4 + 2] = mesh.positions[v][2];
        vertexPos[v * 4 + 3] = mesh.cavities[v];
        vertexNormal[v] = packOctNormal(mesh.normals[v]);
    }

    return {
        clusterWords,
        vertexPos,
        vertexNormal,
        indices,
        modelScale,
        viewProj,
        materialCount: mesh.materialCount ?? 1,
    };
}

function makeReferenceScene(mesh: TestMesh): VisReferenceScene
{
    const positions = new Float32Array(mesh.positions.length * 3);
    const normals = new Float32Array(mesh.positions.length * 3);
    const cavities = new Float32Array(mesh.positions.length);

    mesh.positions.forEach((p, i) =>
    {
        positions[i * 3] = p[0];
        positions[i * 3 + 1] = p[1];
        positions[i * 3 + 2] = p[2];
        normals[i * 3] = mesh.normals[i][0];
        normals[i * 3 + 1] = mesh.normals[i][1];
        normals[i * 3 + 2] = mesh.normals[i][2];
        cavities[i] = mesh.cavities[i];
    });
    const indices = new Uint32Array(mesh.triangles.length * 3);

    mesh.triangles.forEach((t, i) =>
    {
        indices[i * 3] = t[0];
        indices[i * 3 + 1] = t[1];
        indices[i * 3 + 2] = t[2];
    });

    return {
        positions,
        normals,
        cavities,
        indices,
        triangleClusterIds: Uint32Array.from(mesh.triangleClusters),
        triangleTriIndices: Uint32Array.from(mesh.triangleTriIndices),
    };
}

describe('Hi-Z 金字塔与保守遮挡测试（#1061 Phase A）', () =>
{
    it('金字塔维度/mip 级数/保守最大深度（含非 2 次幂与 NaN 空像素）', () =>
    {
        expect(hizMipCount(1, 1)).toBe(1);
        expect(hizMipCount(8, 4)).toBe(4);
        expect(hizMipCount(13, 11)).toBe(5);
        expect(hizMipSize(13, 11, 1)).toEqual({ width: 7, height: 6 });
        expect(hizMipSize(13, 11, 2)).toEqual({ width: 4, height: 3 });
        expect(hizMipSize(13, 11, 3)).toEqual({ width: 2, height: 2 });
        expect(hizMipSize(13, 11, 4)).toEqual({ width: 1, height: 1 });

        const width = 13;
        const height = 11;
        const depth = fillDepth(width, height, 0.25);

        depth[5 * width + 4] = 0.9;
        depth[10 * width + 12] = Number.NaN;
        const hiz = buildHizPyramid(depth, width, height);

        expect(hiz.width).toBe(13);
        expect(hiz.height).toBe(11);
        expect(hiz.levels.length).toBe(hizMipCount(width, height));
        expect(hiz.levels[0].maxDepth[5 * width + 4]).toBeCloseTo(0.9, 6);
        expect(hiz.levels[0].maxDepth[10 * width + 12]).toBe(1);
        // 最高级恒为全图最大深度
        const top = hiz.levels[hiz.levels.length - 1];

        expect(top.width).toBe(1);
        expect(top.height).toBe(1);
        expect(top.maxDepth[0]).toBe(1);
        // 逐级单调不降（max 归约 → 父级 ≥ 子级）
        for (let m = 1; m < hiz.levels.length; m++)
        {
            const prev = hiz.levels[m - 1];
            const cur = hiz.levels[m];

            for (let y = 0; y < cur.height; y++)
            {
                // ceil 半尺寸：每级输出 texel 覆盖 2×2 源 texel（末行/列为 1×1）
                const sy0 = Math.min(y * 2, prev.height - 1);
                const sy1 = Math.min(sy0 + 1, prev.height - 1);

                for (let x = 0; x < cur.width; x++)
                {
                    const sx0 = Math.min(x * 2, prev.width - 1);
                    const sx1 = Math.min(sx0 + 1, prev.width - 1);
                    let maxOver = 0;

                    for (let sy = sy0; sy <= sy1; sy++)
                    {
                        for (let sx = sx0; sx <= sx1; sx++)
                        {
                            maxOver = Math.max(maxOver, prev.maxDepth[sy * prev.width + sx]);
                        }
                    }
                    expect(cur.maxDepth[y * cur.width + x]).toBeCloseTo(maxOver, 6);
                }
            }
        }
    });

    it('near 平面推导与不透明/透明区判定', () =>
    {
        const cam = makeCameraMatrices(4);

        expect(nearPlaneFromProjection(cam.proj)).toBeCloseTo(0.1, 6);

        // 球心在 (0,0,0) 半径 0.2；相机在 (0,0,4) 看 -Z：球最近深度在屏幕中心附近
        const hc = hizCamera(4);
        const sphere: [number, number, number, number] = [0, 0, 0, 0.2];
        const width = 64;
        const height = 64;
        const emptyHiz = buildHizPyramid(fillDepth(width, height, 1), width, height);

        // 全空（远平面 1）→ 不遮挡
        const emptyTest = testSphereOccludedByHiz(sphere, hc, emptyHiz);

        expect(emptyTest.occluded).toBe(false);

        // 先求球体 minDepth 与屏幕矩形
        const probe = testSphereOccludedByHiz(sphere, hc, emptyHiz);
        const cx = Math.floor(((probe.uvMinX + probe.uvMaxX) * 0.5) * width);
        const cy = Math.floor(((probe.uvMinY + probe.uvMaxY) * 0.5) * height);

        // 中心区域放一个在球前方的遮挡物（深度更小）
        const occluderDepth = probe.minDepth - 0.1;
        const occludingHiz = buildHizPyramid(fillRectDepth(width, height, 0, 0, width, height, occluderDepth), width, height);
        const occludedTest = testSphereOccludedByHiz(sphere, hc, occludingHiz);

        expect(occludedTest.occluded).toBe(true);
        expect(occludedTest.reason).toBe('occluded');
        expect(occludedTest.minDepth).toBeGreaterThan(occludedTest.maxDepth);
        expect(cx).toBeGreaterThan(0);
        expect(cy).toBeGreaterThan(0);

        // 遮挡物比球更远（深度更大）→ 不遮挡
        const behindHiz = buildHizPyramid(fillRectDepth(width, height, 0, 0, width, height, probe.minDepth + 0.1), width, height);

        expect(testSphereOccludedByHiz(sphere, hc, behindHiz).occluded).toBe(false);

        // 仅部分区域被近遮挡物覆盖，其余为远平面 1 → 保守不遮挡（不得误判漏画）
        const partialHiz = buildHizPyramid(
            fillRectDepth(width, height, 0, 0, width / 2, height, occluderDepth, 1),
            width,
            height,
        );

        expect(testSphereOccludedByHiz(sphere, hc, partialHiz).occluded).toBe(false);
    });

    it('保守性：近平面相交 / 相机后方 / 偏置保护带 / 尺度不变（0.1×/1×/10× 与 0.25 m 小物体）', () =>
    {
        const width = 32;
        const height = 32;
        const camera = hizCamera(4);

        // 球心在相机位置附近 → 与近平面相交 → 不得剔除
        const nearSphere: [number, number, number, number] = [0, 0, 4, 0.5];
        const fullNearHiz = buildHizPyramid(fillDepth(width, height, 0.0), width, height);

        expect(testSphereOccludedByHiz(nearSphere, camera, fullNearHiz).occluded).toBe(false);
        expect(testSphereOccludedByHiz(nearSphere, camera, fullNearHiz).reason).toBe('near-plane');

        // 相机后方的球 → 屏幕矩形为空 → 不得剔除
        const behindCamera: [number, number, number, number] = [0, 0, 6, 0.2];

        expect(testSphereOccludedByHiz(behindCamera, camera, fullNearHiz).occluded).toBe(false);
        expect(['near-plane', 'offscreen']).toContain(testSphereOccludedByHiz(behindCamera, camera, fullNearHiz).reason);

        // 偏置保护带：球比遮挡物稍远（差 < 偏置）→ 不剔除；差 > 偏置 → 剔除
        const bigSphere: [number, number, number, number] = [0, 0, 0, 1];
        const probe = testSphereOccludedByHiz(bigSphere, camera, buildHizPyramid(fillDepth(width, height, 1), width, height));
        const depthJustFront = probe.minDepth - 1e-6;
        const hizJustFront = buildHizPyramid(fillRectDepth(width, height, 0, 0, width, height, depthJustFront), width, height);

        expect(testSphereOccludedByHiz(bigSphere, camera, hizJustFront).occluded).toBe(false);

        const depthWellFront = probe.minDepth - 0.05;
        const hizWellFront = buildHizPyramid(fillRectDepth(width, height, 0, 0, width, height, depthWellFront), width, height);

        expect(testSphereOccludedByHiz(bigSphere, camera, hizWellFront).occluded).toBe(true);

        // 尺度不变：0.1× / 1× / 10× 的相机/球体/深度按同比例缩放 → 判定一致
        const ratios = [0.1, 1, 10];

        for (const s of ratios)
        {
            const camS = hizCamera(4 * s, { near: 0.1 * s, far: 100 * s });
            const sphereS: [number, number, number, number] = [0, 0, 0, 0.5 * s];
            const widthS = 16;
            const heightS = 16;
            // 用简单均匀深度 0 近似「遮挡物在近平面」；只比较同深度下的结果一致性
            const hizZero = buildHizPyramid(fillDepth(widthS, heightS, 0.0), widthS, heightS);
            const res = testSphereOccludedByHiz(sphereS, camS, hizZero);

            expect(res.occluded, `scale=${s}`).toBe(true);
        }

        // 0.25 m 小物体（按 100 m 世界构建 → modelScale=0.0025）：近距离相机下遮挡判定正确
        const smallScale = suggestedModelScaleForRealSize(0.25, 100);

        expect(smallScale).toBeCloseTo(0.0025, 9);
        const camSmall = hizCamera(4 * smallScale, { near: 0.1 * smallScale, far: 100 * smallScale });
        const smallSphere: [number, number, number, number] = [0, 0, 0, 0.5 * smallScale];
        const probeSmall = testSphereOccludedByHiz(smallSphere, camSmall, buildHizPyramid(fillDepth(width, height, 1), width, height));
        const smallHiz = buildHizPyramid(
            fillRectDepth(width, height, 0, 0, width, height, probeSmall.minDepth - 0.2),
            width,
            height,
        );

        expect(testSphereOccludedByHiz(smallSphere, camSmall, smallHiz).occluded).toBe(true);
    });
});

describe('Hi-Z 两阶段遮挡剔除 + 二次补洞（CPU 参考）', () =>
{
    const cam = makeCameraMatrices(4);
    const hc: HizCamera = { view: cam.view, proj: cam.proj };

    it('阶段一粗测命中 + 阶段二当前帧补洞（相机移动/遮挡物消失不漏画）', () =>
    {
        // 两个球都在基础可见范围内
        const clusters = makeSingleClusters([[0, 0, 0, 0.2], [0.5, 0, 0, 0.2]]);
        const params = makeCameraParams(4, { frustumEnabled: false });
        const base = cullReference(clusters, params);

        expect(base.selectedClusters).toBe(2);
        const width = 64;
        const height = 64;
        // 上一帧 Hi-Z：全屏深度 0（遮挡物覆盖一切）→ 阶段一剔除全部
        const prevHiz: HizPyramid = buildHizPyramid(fillDepth(width, height, 0), width, height);
        // 当前帧 Hi-Z：无遮挡物（空场景深度 1）→ 阶段二必须全部补洞
        const curHiz: HizPyramid = buildHizPyramid(fillDepth(width, height, 1), width, height);
        const phase1: VmOcclusionStage = { camera: hc, hiz: prevHiz, valid: true };
        const phase2: VmOcclusionStage = { camera: hc, hiz: curHiz, valid: true };
        const res = cullReferenceTwoPhase(clusters, params, { phase1, phase2 });

        expect(res.selectedClusters).toBe(2);
        expect(res.phase1Occluded).toBe(2);
        expect(res.phase1Tested).toBe(2);
        expect(res.phase2Occluded).toBe(0);
        expect(res.phase2Rescued).toBe(2);
        expect(res.occlusionCulled).toBe(0);
        expect(res.phase1Occluded).toBeGreaterThan(0);
        expect(res.rescued.length).toBe(2);

        // 补洞条目带高 bit
        const entries = Array.from(res.selected);

        expect(entries.every((e) => (e & RESCUED_CLUSTER_FLAG) !== 0)).toBe(true);
        expect(new Set(entries.map(maskClusterId))).toEqual(new Set([0, 1]));

        // 与无遮挡基线选中的真实簇 id 集合一致（补洞后 0 漏画）
        expect(new Set(entries.map(maskClusterId))).toEqual(new Set(Array.from(base.selected).map(maskClusterId)));
    });

    it('阶段一命中且阶段二仍遮挡 → 最终剔除；阶段一无效 → 与基线一致', () =>
    {
        const clusters = makeSingleClusters([[0, 0, 0, 0.2], [0.5, 0, 0, 0.2]]);
        const params = makeCameraParams(4, { frustumEnabled: false });
        const width = 32;
        const height = 32;
        const solidOccluder = buildHizPyramid(fillDepth(width, height, 0), width, height);
        const phase1: VmOcclusionStage = { camera: hc, hiz: solidOccluder, valid: true };
        const phase2: VmOcclusionStage = { camera: hc, hiz: solidOccluder, valid: true };
        const res = cullReferenceTwoPhase(clusters, params, { phase1, phase2 });

        expect(res.selectedClusters).toBe(0);
        expect(res.phase1Occluded).toBe(2);
        expect(res.phase2Occluded).toBe(2);
        expect(res.phase2Rescued).toBe(0);
        expect(res.occlusionCulled).toBe(2);

        // 阶段一无效（首帧 / 视口变化）→ 全量选中，无遮挡计数
        const invalidPhase1: VmOcclusionStage = { camera: hc, hiz: solidOccluder, valid: false };
        const fallback = cullReferenceTwoPhase(clusters, params, { phase1: invalidPhase1, phase2: { camera: hc, hiz: solidOccluder, valid: true } });
        const base = cullReference(clusters, params);

        expect(fallback.phase1Tested).toBe(0);
        expect(fallback.phase1Occluded).toBe(0);
        expect(Array.from(fallback.selected)).toEqual(Array.from(base.selected));
        expect(fallback.bucketCounts).toEqual(base.bucketCounts);

        // 无阶段二（对照）：阶段一候选直接丢弃 → 出现漏画候选（用于说明二次补洞的必要性）
        const noPhase2 = cullReferenceTwoPhase(clusters, params, { phase1, phase2: null });

        expect(noPhase2.selectedClusters).toBe(0);
        expect(noPhase2.phase2Rescued).toBe(0);
        expect(noPhase2.candidates.length).toBe(2);
    });

    it('随机场景性质：最终选中 = 基础可见 − 当前帧 Hi-Z 遮挡（二次补洞保证 0 漏画）', () =>
    {
        let seed = 0x12345678;
        const rand = () =>
        {
            seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;

            return seed / 0x100000000;
        };
        const width = 48;
        const height = 48;

        for (let trial = 0; trial < 30; trial++)
        {
            const sphereCount = 12;
            const spheres: [number, number, number, number][] = [];

            for (let i = 0; i < sphereCount; i++)
            {
                spheres.push([
                    (rand() - 0.5) * 3,
                    (rand() - 0.5) * 3,
                    (rand() - 0.5) * 3,
                    0.1 + rand() * 0.5,
                ]);
            }
            const clusters = makeSingleClusters(spheres);
            const params = makeCameraParams(4, { frustumEnabled: true });
            const prevDepth = fillDepth(width, height, 1);

            // 随机上一帧遮挡物区域
            for (let y = 0; y < height; y++)
            {
                for (let x = 0; x < width; x++)
                {
                    if (rand() < 0.35) prevDepth[y * width + x] = rand() * 0.8;
                }
            }
            const curDepth = fillDepth(width, height, 1);

            for (let y = 0; y < height; y++)
            {
                for (let x = 0; x < width; x++)
                {
                    if (rand() < 0.25) curDepth[y * width + x] = rand() * 0.8;
                }
            }
            const prevHiz = buildHizPyramid(prevDepth, width, height);
            const curHiz = buildHizPyramid(curDepth, width, height);
            const phase1: VmOcclusionStage = { camera: hc, hiz: prevHiz, valid: true };
            const phase2: VmOcclusionStage = { camera: hc, hiz: curHiz, valid: true };
            const res = cullReferenceTwoPhase(clusters, params, { phase1, phase2 });
            // 独立地按「基础可见 ± 当前帧 Hi-Z 遮挡」计算真值（与阶段一 prev 无关）
            const base = cullReference(clusters, params);
            const expected = new Set<number>();
            let expectedOccluded = 0;

            for (const cid of base.selected)
            {
                const test = testSphereOccludedByHiz(
                    [spheres[cid][0], spheres[cid][1], spheres[cid][2], spheres[cid][3]],
                    hc,
                    curHiz,
                );

                if (test.occluded) expectedOccluded++;
                else expected.add(cid);
            }

            const selectedSet = new Set(Array.from(res.selected).map(maskClusterId));

            expect(selectedSet, `trial=${trial}`).toEqual(expected);
            expect(res.occlusionCulled, `trial=${trial}`).toBe(expectedOccluded);
            expect(res.phase1Occluded - res.phase2Rescued, `trial=${trial}`).toBe(res.phase2Occluded);
        }
    });

    it('verifyTwoPhaseSelection：掩码高 bit 后集合一致；缺失/多余/桶错位/计数不一致可检出', () =>
    {
        const clusters = makeSingleClusters([[0, 0, 0, 0.2], [0.5, 0, 0, 0.2]]);
        const params = makeCameraParams(4, { frustumEnabled: false });
        const width = 16;
        const height = 16;
        const prevHiz = buildHizPyramid(fillDepth(width, height, 0), width, height);
        const curDepth = fillRectDepth(width, height, 0, 0, width / 2, height, 0.0, 1);
        const curHiz = buildHizPyramid(curDepth, width, height);
        const res = cullReferenceTwoPhase(clusters, params, {
            phase1: { camera: hc, hiz: prevHiz, valid: true },
            phase2: { camera: hc, hiz: curHiz, valid: true },
        });
        const gpuSelected = new Uint32Array(clusters.count);
        let cursor = 0;

        for (let b = 0; b < 4; b++)
        {
            for (let i = 0; i < res.bucketCounts[b]; i++) gpuSelected[res.bucketBases[b] + i] = res.selected[cursor++];
        }
        const counters = { phase1Occluded: res.phase1Occluded, phase2Occluded: res.phase2Occluded, phase2Rescued: res.phase2Rescued };
        const ok = verifyTwoPhaseSelection(res.bucketCounts, gpuSelected, res.bucketBases, clusters, res, counters);

        expect(ok.pass).toBe(true);
        expect(ok.missing).toBe(0);
        expect(ok.extra).toBe(0);

        // 缺失一个（GPU 少选）
        const missingBuf = new Uint32Array(gpuSelected);
        let zeroed = false;

        for (let i = 0; i < missingBuf.length; i++)
        {
            if (missingBuf[i] !== 0)
            {
                missingBuf[i] = 0;
                zeroed = true;
                break;
            }
        }
        expect(zeroed).toBe(true);
        const missingRes = verifyTwoPhaseSelection(
            [res.bucketCounts[0] - 1, res.bucketCounts[1], res.bucketCounts[2], res.bucketCounts[3]] as [number, number, number, number],
            missingBuf,
            res.bucketBases,
            clusters,
            res,
            counters,
        );

        expect(missingRes.pass).toBe(false);
        expect(missingRes.missing).toBeGreaterThanOrEqual(1);

        // 计数不一致（阶段二补洞计数不符）
        const badCounter = verifyTwoPhaseSelection(res.bucketCounts, gpuSelected, res.bucketBases, clusters, res, {
            ...counters,
            phase2Rescued: counters.phase2Rescued + 1,
        });

        expect(badCounter.pass).toBe(false);
        expect(badCounter.phase2RescuedMismatch).toBe(1);
    });
});

describe('Visibility Buffer / 8×8 tile 分类 / 延迟材质解析（#1061 Phase A）', () =>
{
    it('visId 编解码往返与边界/非法输入', () =>
    {
        expect(encodeVisId(0, 0)).not.toBe(0);
        expect(decodeVisId(0)).toBeNull();
        expect(decodeVisId(encodeVisId(0, 0))).toEqual({ clusterId: 0, triIndex: 0 });
        expect(decodeVisId(encodeVisId(12345, 127))).toEqual({ clusterId: 12345, triIndex: 127 });
        expect(decodeVisId(encodeVisId(0xffffe, 3))).toEqual({ clusterId: 0xffffe, triIndex: 3 });
        // 越界输入返回 0（空）
        expect(encodeVisId(-1, 0)).toBe(0);
        expect(encodeVisId(0xfffff, 0)).toBe(0);
        expect(encodeVisId(0, 128)).toBe(0);
        expect(decodeVisId(0xffffffff)).toBeNull();
    });

    it('8×8 tile 分类：空/部分/全覆盖/边界 tile 与打包字', () =>
    {
        // 16×12（tilesX=2, tilesY=2；第二行 tile 为边界 tile，padded 16×16）
        const width = 16;
        const height = 12;
        const vis = new Uint32Array(width * height);

        // tile(0,0) 全覆盖（8×8 全部写 visId）
        for (let y = 0; y < 8; y++) for (let x = 0; x < 8; x++) vis[y * width + x] = encodeVisId(0, 0);
        // tile(1,0) 部分覆盖（只填一像素）
        vis[3 * width + 9] = encodeVisId(1, 2);
        // tile(0,1) 空；tile(1,1) 部分覆盖 1 像素
        vis[9 * width + 10] = encodeVisId(5, 4);

        const cls = classifyVisibilityTiles(vis, width, height);

        expect(cls.tileSize).toBe(8);
        expect(cls.tilesX).toBe(2);
        expect(cls.tilesY).toBe(2);
        expect(cls.paddedWidth).toBe(16);
        expect(cls.paddedHeight).toBe(16);
        expect(cls.tileWords.length).toBe(4);
        expect(tileWordClass(cls.tileWords[0])).toBe(VIS_TILE_CLASS_FULL);
        expect(tileWordCovered(cls.tileWords[0])).toBe(64);
        expect(tileWordValid(cls.tileWords[0])).toBe(64);
        expect(tileWordBoundary(cls.tileWords[0])).toBe(false);

        expect(tileWordClass(cls.tileWords[1])).toBe(VIS_TILE_CLASS_PARTIAL);
        expect(tileWordCovered(cls.tileWords[1])).toBe(1);
        expect(tileWordValid(cls.tileWords[1])).toBe(64);

        expect(tileWordClass(cls.tileWords[2])).toBe(VIS_TILE_CLASS_EMPTY);
        expect(tileWordBoundary(cls.tileWords[2])).toBe(true);
        expect(tileWordValid(cls.tileWords[2])).toBe(32);

        expect(tileWordClass(cls.tileWords[3])).toBe(VIS_TILE_CLASS_PARTIAL);
        expect(tileWordBoundary(cls.tileWords[3])).toBe(true);
        expect(tileWordValid(cls.tileWords[3])).toBe(32);

        expect(cls.emptyTiles).toBe(1);
        expect(cls.partialTiles).toBe(2);
        expect(cls.fullTiles).toBe(1);
        expect(cls.boundaryTiles).toBe(2);
        expect(cls.nonEmptyTiles).toBe(3);
        expect(Array.from(cls.nonEmptyTileIndices)).toEqual([0, 1, 3]);
        expect(cls.coveredPixels).toBe(66);
        expect(cls.emptyPixels).toBe(width * height - 66);

        // 边界 tile 内全部有效像素覆盖 → 仍为 FULL + boundary
        const visFull = new Uint32Array(width * height).fill(encodeVisId(0, 0));
        const clsFull = classifyVisibilityTiles(visFull, width, height);

        expect(tileWordClass(clsFull.tileWords[2])).toBe(VIS_TILE_CLASS_FULL);
        expect(tileWordBoundary(clsFull.tileWords[2])).toBe(true);
        expect(tileWordCovered(clsFull.tileWords[2])).toBe(32);
        expect(tileWordValid(clsFull.tileWords[2])).toBe(32);

        // 0 尺寸/空缓冲不崩溃
        const emptyCls = classifyVisibilityTiles(new Uint32Array(0), 0, 0);

        expect(emptyCls.tilesX).toBe(0);
        expect(emptyCls.tilesY).toBe(0);
        expect(emptyCls.nonEmptyTiles).toBe(0);

        expect(tileWordClass(packTileWord(VIS_TILE_CLASS_EMPTY, true, 0, 1))).toBe(VIS_TILE_CLASS_EMPTY);
    });

    it('CPU 软光栅 + 8×8 tile 分类 + 延迟解析（空 tile / 边界 padding 清零、质心/深度/法线/UV/材质/属性）', () =>
    {
        // 两个簇：簇 0（z=0 大四边形，材质 0），簇 1（z=0.5 靠前小四边形，材质 1）
        // 相机 (0,0,4) 看 -Z；world z=0.5 更近
        const mesh: TestMesh = {
            positions: [
                // 簇 0 大四边形 x/y ∈ [-1.2,1.2], z=0
                [-1.2, -1.2, 0], [1.2, -1.2, 0], [1.2, 1.2, 0], [-1.2, 1.2, 0],
                // 簇 1 小四边形 x ∈ [0.2,0.9], y ∈ [-0.5,0.5], z=0.5
                [0.2, -0.5, 0.5], [0.9, -0.5, 0.5], [0.9, 0.5, 0.5], [0.2, 0.5, 0.5],
            ],
            normals: [
                [0, 0, 1], [0, 0, 1], [0, 0, 1], [0, 0, 1],
                [0, 0, 1], [0, 0, 1], [0, 0, 1], [0, 0, 1],
            ],
            cavities: [0.5, 0.5, 0.5, 0.5, 0.25, 0.25, 0.25, 0.25],
            triangles: [
                [0, 1, 2], [0, 2, 3],
                [4, 5, 6], [4, 6, 7],
            ],
            triangleClusters: [0, 0, 1, 1],
            triangleTriIndices: [0, 1, 0, 1],
            clusterTriCounts: [2, 2],
            clusterVertCounts: [4, 4],
            materialCount: 3,
        };
        const width = 16;
        const height = 12; // 非 8 倍数 → 边界 tile/padding
        const cam = makeCameraMatrices(4);
        const scene = makeReferenceScene(mesh);
        const vis = rasterizeVisibilityReference(scene, width, height, cam.viewProj);
        const cls = classifyVisibilityTiles(vis, width, height);

        expect(cls.tilesX).toBe(2);
        expect(cls.tilesY).toBe(2);
        expect(cls.coveredPixels).toBeGreaterThan(0);
        expect(cls.emptyTiles).toBeGreaterThanOrEqual(0);
        // 12 高 → 第二行 tile 为边界 tile
        expect(cls.boundaryTiles).toBe(2);

        const geometry = buildResolveGeometry(mesh, cam.viewProj, 1);
        const resolved = resolveVisibilityReference(vis, cls.tileWords, cls, geometry);

        expect(resolved.length).toBe(cls.paddedWidth * cls.paddedHeight * VIS_RESOLVED_FLOATS_PER_PIXEL);
        // 视口外（y >= height）padding 区必须清零
        for (let y = height; y < cls.paddedHeight; y++)
        {
            for (let x = 0; x < cls.paddedWidth; x++)
            {
                const off = (y * cls.paddedWidth + x) * VIS_RESOLVED_FLOATS_PER_PIXEL;

                for (let c = 0; c < VIS_RESOLVED_FLOATS_PER_PIXEL; c++) expect(resolved[off + c]).toBe(0);
            }
        }
        // 空区域像素（visId=0）解析属性为 0
        let coveredPixels = 0;
        let cluster0Pixels = 0;
        let cluster1Pixels = 0;

        for (let y = 0; y < height; y++)
        {
            for (let x = 0; x < width; x++)
            {
                const off = (y * cls.paddedWidth + x) * VIS_RESOLVED_FLOATS_PER_PIXEL;
                const visId = vis[y * width + x];

                if (visId === 0)
                {
                    for (let c = 0; c < VIS_RESOLVED_FLOATS_PER_PIXEL; c++) expect(resolved[off + c]).toBe(0);
                    continue;
                }
                coveredPixels++;
                const decoded = decodeVisId(visId);

                expect(decoded).not.toBeNull();
                expect(resolved[off + VIS_ATTR.CLUSTER_ID]).toBe(decoded!.clusterId);
                expect(resolved[off + VIS_ATTR.TRI_INDEX]).toBe(decoded!.triIndex);
                const b0 = resolved[off + VIS_ATTR.BARY_X];
                const b1 = resolved[off + VIS_ATTR.BARY_Y];
                const b2 = 1 - b0 - b1;

                expect(b0).toBeGreaterThanOrEqual(-1e-4);
                expect(b1).toBeGreaterThanOrEqual(-1e-4);
                expect(b2).toBeGreaterThanOrEqual(-1e-4);
                expect(b0 + b1 + b2).toBeCloseTo(1, 5);
                const depth = resolved[off + VIS_ATTR.DEPTH];

                expect(depth).toBeGreaterThan(0);
                expect(depth).toBeLessThan(1);
                const nx = resolved[off + VIS_ATTR.NORMAL_X];
                const ny = resolved[off + VIS_ATTR.NORMAL_Y];
                const nz = resolved[off + VIS_ATTR.NORMAL_Z];

                expect(Math.hypot(nx, ny, nz)).toBeCloseTo(1, 3);
                expect(nz).toBeGreaterThan(0.95);
                expect(Number.isFinite(resolved[off + VIS_ATTR.UV_X])).toBe(true);
                expect(Number.isFinite(resolved[off + VIS_ATTR.UV_Y])).toBe(true);
                if (decoded!.clusterId === 0)
                {
                    cluster0Pixels++;
                    expect(resolved[off + VIS_ATTR.MATERIAL]).toBe(0);
                    expect(resolved[off + VIS_ATTR.CAVITY]).toBeCloseTo(0.5, 4);
                }
                else
                {
                    cluster1Pixels++;
                    expect(resolved[off + VIS_ATTR.MATERIAL]).toBe(1);
                    expect(resolved[off + VIS_ATTR.CAVITY]).toBeCloseTo(0.25, 4);
                }
            }
        }
        expect(coveredPixels).toBeGreaterThan(0);
        expect(cluster0Pixels).toBeGreaterThan(0);
        expect(cluster1Pixels).toBeGreaterThan(0);
        // 靠前的簇 1 深度更小（NDC 深度随距离增大）
        const sampleClusterDepths = (clusterId: number) =>
        {
            let minDepth = Infinity;

            for (let y = 0; y < height; y++)
            {
                for (let x = 0; x < width; x++)
                {
                    const off = (y * cls.paddedWidth + x) * VIS_RESOLVED_FLOATS_PER_PIXEL;

                    if (resolved[off + VIS_ATTR.CLUSTER_ID] === clusterId && resolved[off + VIS_ATTR.DEPTH] > 0)
                    {
                        minDepth = Math.min(minDepth, resolved[off + VIS_ATTR.DEPTH]);
                    }
                }
            }

            return minDepth;
        };

        expect(sampleClusterDepths(1)).toBeGreaterThan(0);
        expect(sampleClusterDepths(1)).toBeLessThan(sampleClusterDepths(0));

        // 解析属性对比：完全相同通过；改动非零像素/清零像素分别检出
        const same = compareResolvedAttributes(resolved, new Float32Array(resolved), cls.paddedWidth, cls.paddedHeight);

        expect(same.pass).toBe(true);
        expect(same.mismatchPixels).toBe(0);
        expect(same.zeroMismatchPixels).toBe(0);
        expect(same.comparedPixels).toBe(coveredPixels);

        const perturbed = new Float32Array(resolved);
        let coveredOff = -1;

        for (let p = 0; p < cls.paddedWidth * cls.paddedHeight; p++)
        {
            if (resolved[p * VIS_RESOLVED_FLOATS_PER_PIXEL + VIS_ATTR.CLUSTER_ID] !== 0)
            {
                coveredOff = p;
                break;
            }
        }
        expect(coveredOff).toBeGreaterThanOrEqual(0);
        perturbed[coveredOff * VIS_RESOLVED_FLOATS_PER_PIXEL + VIS_ATTR.DEPTH] += 0.1;
        const bad = compareResolvedAttributes(resolved, perturbed, cls.paddedWidth, cls.paddedHeight);

        expect(bad.pass).toBe(false);
        expect(bad.mismatchPixels).toBe(1);
        expect(bad.maxAbsDiffOverall).toBeCloseTo(0.1, 6);

        const zeroPerturbed = new Float32Array(resolved);

        // 找一个 padding 像素（y=height）并写入非 0
        const padOff = (height * cls.paddedWidth) * VIS_RESOLVED_FLOATS_PER_PIXEL;

        zeroPerturbed[padOff + VIS_ATTR.CAVITY] = 0.5;
        const zeroBad = compareResolvedAttributes(resolved, zeroPerturbed, cls.paddedWidth, cls.paddedHeight);

        expect(zeroBad.pass).toBe(false);
        expect(zeroBad.zeroMismatchPixels).toBeGreaterThanOrEqual(1);
        expect(() => compareResolvedAttributes(resolved, new Float32Array(4), cls.paddedWidth, cls.paddedHeight)).toThrow();
    });

    it('空场景：所有 tile 为 EMPTY，解析缓冲全 0', () =>
    {
        const width = 9;
        const height = 7;
        const cls = classifyVisibilityTiles(new Uint32Array(width * height), width, height);

        expect(cls.tilesX).toBe(2);
        expect(cls.tilesY).toBe(1);
        expect(cls.emptyTiles).toBe(2);
        expect(cls.nonEmptyTiles).toBe(0);
        const mesh: TestMesh = {
            positions: [[0, 0, 0], [1, 0, 0], [0, 1, 0]],
            normals: [[0, 0, 1], [0, 0, 1], [0, 0, 1]],
            cavities: [0, 0, 0],
            triangles: [[0, 1, 2]],
            triangleClusters: [0],
            triangleTriIndices: [0],
            clusterTriCounts: [1],
            clusterVertCounts: [3],
        };
        const geometry = buildResolveGeometry(mesh, makeCameraMatrices(4).viewProj);
        const resolved = resolveVisibilityReference(new Uint32Array(width * height), cls.tileWords, cls, geometry);

        expect(resolved.every((v) => v === 0)).toBe(true);
        expect(resolved.length).toBe(cls.paddedWidth * cls.paddedHeight * VIS_RESOLVED_FLOATS_PER_PIXEL);
    });

    it('八面体法线解码与打包往返', () =>
    {
        for (const n of [[0, 0, 1], [0, 0, -1], [1, 0, 0], [0, 1, 0], [0.6, 0.8, 0]] as const)
        {
            const len = Math.hypot(n[0], n[1], n[2]);
            const norm = [n[0] / len, n[1] / len, n[2] / len] as const;
            const decoded = decodeOctNormal(packOctNormal(norm));

            expect(Math.hypot(decoded[0] - norm[0], decoded[1] - norm[1], decoded[2] - norm[2])).toBeLessThan(0.02);
        }
    });
});

describe('小物体尺度常量与移动端兼容评估（#1061 Phase A）', () =>
{
    it('投影最小距离相对模型尺度（0.1×/1×/10× 与 1e-4 极小尺度不变量）', () =>
    {
        expect(VM_SCALE_CONSTANT_AUDIT.length).toBeGreaterThanOrEqual(5);
        for (const s of [0.1, 1, 10, 1e-4])
        {
            expect(vmMinProjectDistance(s)).toBeCloseTo(VM_MIN_PROJECT_DISTANCE * s, 12);
        }
        expect(vmMinProjectDistance(0)).toBeCloseTo(VM_MIN_PROJECT_DISTANCE * 1e-9, 15);
        expect(vmMinProjectDistance(-1)).toBeCloseTo(VM_MIN_PROJECT_DISTANCE * 1e-9, 15);

        // 链式 DAG：距离/投影/球体同比例缩放，所选层完全一致
        const table = makeChainTable();
        const reference = cullReference(table, makeCameraParams(5, { errorThresholdPx: 1, frustumEnabled: false }));

        for (const scale of [0.1, 1, 10, 1e-4])
        {
            const res = cullReference(table, makeCameraParams(5 * scale, { modelScale: scale, errorThresholdPx: 1, frustumEnabled: false }));

            expect(res.selectedClusters, `scale=${scale}`).toBe(reference.selectedClusters);
            expect(Array.from(res.selected), `scale=${scale}`).toEqual(Array.from(reference.selected));
            expect(res.bucketCounts, `scale=${scale}`).toEqual(reference.bucketCounts);
        }

        // 极小尺度下触发最小距离钳制：scale=1 与 scale=1e-4 的钳制相对比例一致
        const nearTable = makeChainTable({ radius: 0.2 });
        const closeOne = cullReference(nearTable, makeCameraParams(0.20002, { modelScale: 1, errorThresholdPx: 1, frustumEnabled: false }));
        const closeTiny = cullReference(nearTable, makeCameraParams(0.20002 * 1e-4, { modelScale: 1e-4, errorThresholdPx: 1, frustumEnabled: false }));

        expect(closeTiny.selectedClusters).toBe(closeOne.selectedClusters);
        expect(Array.from(closeTiny.selected)).toEqual(Array.from(closeOne.selected));
        expect(closeTiny.bucketCounts).toEqual(closeOne.bucketCounts);
    });

    it('移动端兼容评估：feature/limit/规模/流式与旁路边界结论', () =>
    {
        // 桌面完整能力
        const desktop = assessMobileCompatibility({
            features: ['bgra8unorm-storage', 'timestamp-query'],
            limits: { maxStorageBuffersPerShaderStage: 16, maxStorageBufferBindingSize: 512 * 1024 * 1024, maxBufferSize: 512 * 1024 * 1024 },
            sourceTriangles: 196608,
            geometryBytes: 10 * 1024 * 1024,
            visibilityBuffer: true,
        });

        expect(desktop.checks.find((c) => c.id === 'canvas-bgra8unorm-storage')!.status).toBe('pass');
        expect(desktop.checks.find((c) => c.id === 'storage-buffers-per-stage')!.status).toBe('pass');
        expect(desktop.checks.find((c) => c.id === 'storage-binding-size')!.status).toBe('pass');
        expect(desktop.checks.find((c) => c.id === 'android-vm-issue-7')!.status).toBe('warn');
        expect(desktop.checks.find((c) => c.id === 'pipeline-bypass')!.status).toBe('warn');
        expect(desktop.fail).toBe(0);
        expect(desktop.overall).toBe('warn');

        // 移动端默认限制：无 bgra8unorm-storage、storage buffer 绑定 128 MiB、无 timestamp
        const mobile = assessMobileCompatibility({
            features: [],
            limits: { maxStorageBuffersPerShaderStage: 8, maxStorageBufferBindingSize: 128 * 1024 * 1024, maxBufferSize: 256 * 1024 * 1024 },
            sourceTriangles: 12_582_912,
            geometryBytes: 500 * 1024 * 1024,
            streaming: false,
        });

        // #1061 Phase C：画布 usage 条件生成不再依赖 bgra8unorm-storage（该检查恒 pass；仍保留 storage 绑定/内存风险项）
        expect(mobile.checks.find((c) => c.id === 'canvas-bgra8unorm-storage')!.status).toBe('pass');
        expect(mobile.checks.find((c) => c.id === 'canvas-usage-conditional')!.status).toBe('pass');
        expect(mobile.checks.find((c) => c.id === 'timestamp-query-optional')!.status).toBe('warn');
        expect(mobile.checks.find((c) => c.id === 'storage-binding-size')!.status).toBe('fail');
        expect(mobile.checks.find((c) => c.id === 'cpu-decode-memory')!.status).toBe('warn');
        expect(mobile.overall).toBe('fail');

        // 启用流式后 storage 绑定检查降级为 warn（不再硬阻塞，但真机需验证）
        const mobileStreaming = assessMobileCompatibility({
            features: [],
            limits: { maxStorageBuffersPerShaderStage: 8, maxStorageBufferBindingSize: 128 * 1024 * 1024, maxBufferSize: 256 * 1024 * 1024 },
            sourceTriangles: 12_582_912,
            geometryBytes: 500 * 1024 * 1024,
            streaming: true,
        });

        expect(mobileStreaming.checks.find((c) => c.id === 'storage-binding-size')!.status).toBe('warn');
        expect(mobileStreaming.checks.find((c) => c.id === 'cpu-decode-memory')!.status).toBe('pass');

        // 每 stage storage 上限低于本仓峰值 → fail
        const lowStorage = assessMobileCompatibility({
            features: ['bgra8unorm-storage'],
            limits: { maxStorageBuffersPerShaderStage: 4, maxStorageBufferBindingSize: 512 * 1024 * 1024, maxBufferSize: 512 * 1024 * 1024 },
            sourceTriangles: 1000,
            geometryBytes: 1024,
        });

        expect(lowStorage.checks.find((c) => c.id === 'storage-buffers-per-stage')!.status).toBe('fail');
        expect(lowStorage.overall).toBe('fail');

        // 默认输入（未提供 features/limits/资产规模）：按保守默认给出完整 20 项评估（Phase A 9 + Phase B 6 + Phase C 5），不崩溃
        const defaults = assessMobileCompatibility({});

        expect(defaults.checks.length).toBe(20);
        expect(defaults.fail).toBe(0);
        expect(defaults.warn).toBeGreaterThan(0);
        expect(defaults.overall).toBe('warn');

        // 几何缓冲介于 maxBufferSize 与 maxStorageBufferBindingSize 之间：可绑定但超过单缓冲上限 → warn
        const overBuffer = assessMobileCompatibility({
            features: ['bgra8unorm-storage'],
            limits: { maxStorageBuffersPerShaderStage: 8, maxStorageBufferBindingSize: 512 * 1024 * 1024, maxBufferSize: 256 * 1024 * 1024 },
            geometryBytes: 300 * 1024 * 1024,
        });

        expect(overBuffer.checks.find((c) => c.id === 'storage-binding-size')!.status).toBe('warn');
    });

    it('尺度建议与 visId 非法/边界输入', () =>
    {
        expect(suggestedModelScaleForRealSize(0)).toBe(1);
        expect(suggestedModelScaleForRealSize(-1)).toBe(1);
        expect(suggestedModelScaleForRealSize(0.25, 0)).toBe(1);
        expect(suggestedModelScaleForRealSize(0.25, 100)).toBeCloseTo(0.0025, 12);
        // 非零但簇 id 位全 0（decode 后 -1）→ 非法
        expect(decodeVisId(5)).toBeNull();
        expect(isValidVisId(5)).toBe(false);
        expect(isValidVisId(encodeVisId(0, 0))).toBe(true);
    });
});

describe('边界分支补充（#1061 Phase A）', () =>
{
    it('Hi-Z 边界：非有限投影 / 无效金字塔 / 侧向切线负 Z / 离屏 / 远平面外 / 深度未超 Hi-Z', () =>
    {
        expect(nearPlaneFromProjection(new Float32Array(16))).toBe(1e-4);
        const nanProj = new Float32Array(16);

        nanProj[10] = Number.NaN;
        nanProj[14] = 1;
        expect(nearPlaneFromProjection(nanProj)).toBe(1e-4);

        const cam = hizCamera(10, { near: 1e-4, far: 100 });
        const none = { width: 0, height: 0, levels: [] } as unknown as HizPyramid;
        const hiz = buildHizPyramid(fillDepth(8, 8, 1), 8, 8);

        expect(testSphereOccludedByHiz([0, 0, 0, 0.2], cam, null).reason).toBe('invalid-hiz');
        expect(testSphereOccludedByHiz([0, 0, 0, 0.2], cam, none).reason).toBe('invalid-hiz');

        // 大球偏向一侧：切线方向 leftZ/rightZ <= 1e-4 分支（x 与 y 各两侧）
        for (const sphere of [
            [-100, 0, 0, 9.99],
            [100, 0, 0, 9.99],
            [0, -100, 0, 9.99],
            [0, 100, 0, 9.99],
        ] as const)
        {
            const res = testSphereOccludedByHiz(sphere, cam, hiz);

            expect(res.occluded).toBe(false);
        }

        // 完全离屏（clamp 后矩形为空）
        const off = testSphereOccludedByHiz([1000, 0, 0, 1], cam, hiz);

        expect(off.reason).toBe('offscreen');

        // 远平面之外（minDepth > 1）
        const camFar = hizCamera(10, { near: 1e-4, far: 5 });
        const tooFar = testSphereOccludedByHiz([0, 0, 0, 1], camFar, hiz);

        expect(tooFar.reason).toBe('too-near');

        // 空场景 Hi-Z（深度 1）：球体在近处但不被遮挡
        const notOccluded = testSphereOccludedByHiz([0, 0, 0, 0.2], cam, hiz);

        expect(notOccluded.occluded).toBe(false);
        expect(notOccluded.reason).toBe('depth-before-hiz');
    });

    it('Visibility 边界：负 Z 八面体法线 / 材质槽 >1 / 越界三角 / 相机后方 / 退化三角 / 零 visId / 深度越界 / 遮挡顺序', () =>
    {
        // 负 Z 半球的八面体折叠路径（ox/oy 同负与异号）
        for (const packed of [0, 0xffff, 0x00ff, 0xff00])
        {
            const n = decodeOctNormal(packed);

            expect(Math.hypot(n[0], n[1], n[2])).toBeCloseTo(1, 5);
            expect(n[2]).toBeLessThan(0);
        }

        const cam = makeCameraMatrices(4);
        const quad: TestMesh = {
            positions: [
                [-1, -1, 0], [1, -1, 0], [1, 1, 0],
                [-2, -2, -1], [2, -2, -1], [2, 2, -1],
            ],
            normals: [[0, 0, 1], [0, 0, 1], [0, 0, 1], [0, 0, 1], [0, 0, 1], [0, 0, 1]],
            cavities: [0.2, 0.2, 0.2, 0.6, 0.6, 0.6],
            triangles: [[0, 1, 2], [3, 4, 5]],
            triangleClusters: [0, 1],
            triangleTriIndices: [0, 0],
            clusterTriCounts: [1, 1],
            clusterVertCounts: [3, 3],
            materialCount: 1,
        };
        const geo = buildResolveGeometry(quad, cam.viewProj, 1);
        const scene = makeReferenceScene(quad);
        const vis = rasterizeVisibilityReference(scene, 16, 16, cam.viewProj);
        const cls = classifyVisibilityTiles(vis, 16, 16);
        // materialCount=3：材质槽 = clusterId % 3（0/1）
        const geo3 = { ...geo, materialCount: 3 };
        const resolved3 = resolveVisibilityReference(vis, cls.tileWords, cls, geo3);
        const seenMaterials = new Set<number>();
        const seenClusters = new Set<number>();

        for (let p = 0; p < 16 * 16; p++)
        {
            const off = p * VIS_RESOLVED_FLOATS_PER_PIXEL;

            if (resolved3[off + VIS_ATTR.CLUSTER_ID] >= 0 && resolved3[off + VIS_ATTR.TRI_INDEX] >= 0)
            {
                const cid = resolved3[off + VIS_ATTR.CLUSTER_ID];

                if (resolved3[off + VIS_ATTR.MATERIAL] !== 0 || resolved3[off + VIS_ATTR.DEPTH] > 0)
                {
                    seenClusters.add(cid);
                    seenMaterials.add(resolved3[off + VIS_ATTR.MATERIAL]);
                }
            }
        }
        // 至少有一个 cluster=1 的像素材质为 1（1 % 3 = 1）
        expect(seenMaterials.has(1)).toBe(true);
        // materialCount=0 → 按 1 处理，材质恒 0
        const zeroMat = resolveVisibilityReference(vis, cls.tileWords, cls, { ...geo, materialCount: 0 });

        for (let p = 0; p < 16 * 16; p++)
        {
            expect(zeroMat[p * VIS_RESOLVED_FLOATS_PER_PIXEL + VIS_ATTR.MATERIAL]).toBe(0);
        }

        // 越界 triIndex（簇 triCount=1，visId tri=5）→ 解析跳过，像素保持全 0
        const badTriVis = new Uint32Array(16 * 16);

        badTriVis[0] = encodeVisId(0, 5);
        const badTriCls = classifyVisibilityTiles(badTriVis, 16, 16);
        const badTriRes = resolveVisibilityReference(badTriVis, badTriCls.tileWords, badTriCls, geo);

        expect(badTriRes[VIS_ATTR.DEPTH]).toBe(0);

        // 相机后方 / 共线退化三角形：解析与软光栅均跳过
        const behind: TestMesh = {
            positions: [[-1, -1, 5], [1, -1, 5], [1, 1, 5]],
            normals: [[0, 0, 1], [0, 0, 1], [0, 0, 1]],
            cavities: [0, 0, 0],
            triangles: [[0, 1, 2]],
            triangleClusters: [0],
            triangleTriIndices: [0],
            clusterTriCounts: [1],
            clusterVertCounts: [3],
        };
        const behindVis = rasterizeVisibilityReference(makeReferenceScene(behind), 16, 16, cam.viewProj);

        expect(behindVis.every((v) => v === 0)).toBe(true);
        const behindVisId = new Uint32Array(16 * 16);

        behindVisId[0] = encodeVisId(0, 0);
        const behindCls = classifyVisibilityTiles(behindVisId, 16, 16);
        const behindGeo = buildResolveGeometry(behind, cam.viewProj, 1);
        const behindRes = resolveVisibilityReference(behindVisId, behindCls.tileWords, behindCls, behindGeo);

        expect(behindRes[VIS_ATTR.DEPTH]).toBe(0);

        const collinear: TestMesh = {
            positions: [[-1, 0, 0], [0, 0, 0], [1, 0, 0]],
            normals: [[0, 0, 1], [0, 0, 1], [0, 0, 1]],
            cavities: [0, 0, 0],
            triangles: [[0, 1, 2]],
            triangleClusters: [0],
            triangleTriIndices: [0],
            clusterTriCounts: [1],
            clusterVertCounts: [3],
        };
        expect(rasterizeVisibilityReference(makeReferenceScene(collinear), 16, 16, cam.viewProj).every((v) => v === 0)).toBe(true);
        const collinearVis = new Uint32Array(16 * 16);

        collinearVis[0] = encodeVisId(0, 0);
        const collinearCls = classifyVisibilityTiles(collinearVis, 16, 16);
        const collinearGeo = buildResolveGeometry(collinear, cam.viewProj, 1);
        const collinearRes = resolveVisibilityReference(collinearVis, collinearCls.tileWords, collinearCls, collinearGeo);

        expect(collinearRes[VIS_ATTR.DEPTH]).toBe(0);

        // 极端退化基（e1/gN 长度 < 1e-12）走兜底基向量，不产生 NaN
        const tinyEdge: TestMesh = {
            positions: [[0, 0, 0.5], [1e-13, 0, 0.5], [0, 1, 0.5]],
            normals: [[0, 0, 1], [0, 0, 1], [0, 0, 1]],
            cavities: [0.1, 0.2, 0.3],
            triangles: [[0, 1, 2]],
            triangleClusters: [0],
            triangleTriIndices: [0],
            clusterTriCounts: [1],
            clusterVertCounts: [3],
        };
        const tinyVis = new Uint32Array(16 * 16);

        tinyVis[0] = encodeVisId(0, 0);
        const tinyCls = classifyVisibilityTiles(tinyVis, 16, 16);
        const tinyGeo = buildResolveGeometry(tinyEdge, new Float32Array([50, 0, 0, 0, 0, 50, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]), 1);
        const tinyRes = resolveVisibilityReference(tinyVis, tinyCls.tileWords, tinyCls, tinyGeo);

        expect(Number.isFinite(tinyRes[VIS_ATTR.UV_X])).toBe(true);
        expect(Number.isFinite(tinyRes[VIS_ATTR.UV_Y])).toBe(true);
        expect(tinyRes[VIS_ATTR.DEPTH]).toBeCloseTo(0.5, 5);

        // 未提供 materialCount（undefined）→ 按 1 处理，材质恒 0
        const noMat = resolveVisibilityReference(vis, cls.tileWords, cls, { ...geo, materialCount: undefined });

        for (let p = 0; p < 16 * 16; p++)
        {
            expect(noMat[p * VIS_RESOLVED_FLOATS_PER_PIXEL + VIS_ATTR.MATERIAL]).toBe(0);
        }

        // visId 编码回绕为 0（clusterId=0xFFFFF）→ 软光栅跳过该三角形
        const zeroIdScene: VisReferenceScene = {
            positions: new Float32Array([-1, -1, 0, 1, -1, 0, 1, 1, 0]),
            normals: new Float32Array(9),
            cavities: new Float32Array(3),
            indices: new Uint32Array([0, 1, 2]),
            triangleClusterIds: new Uint32Array([0xfffff]),
            triangleTriIndices: new Uint32Array([0]),
        };

        expect(encodeVisId(0xfffff, 0)).toBe(0);
        expect(rasterizeVisibilityReference(zeroIdScene, 16, 16, cam.viewProj).every((v) => v === 0)).toBe(true);

        // 自定义 viewProj（w=1）使 NDC z=2 超出 [0,1] → 软光栅跳过
        const outOfRangeScene: VisReferenceScene = {
            positions: new Float32Array([-1, -1, 2, 1, -1, 2, 1, 1, 2]),
            normals: new Float32Array(9),
            cavities: new Float32Array(3),
            indices: new Uint32Array([0, 1, 2]),
            triangleClusterIds: new Uint32Array([0]),
            triangleTriIndices: new Uint32Array([0]),
        };
        const identity = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);

        expect(rasterizeVisibilityReference(outOfRangeScene, 16, 16, identity).every((v) => v === 0)).toBe(true);

        // 遮挡顺序：远三角形在后写入，不应覆盖近三角形
        const overlap: TestMesh = {
            positions: [[-1, -1, 0], [1, -1, 0], [1, 1, 0], [-2, -2, -1], [2, -2, -1], [2, 2, -1]],
            normals: [[0, 0, 1], [0, 0, 1], [0, 0, 1], [0, 0, 1], [0, 0, 1], [0, 0, 1]],
            cavities: [0, 0, 0, 0, 0, 0],
            triangles: [[3, 4, 5], [0, 1, 2]],
            triangleClusters: [1, 0],
            triangleTriIndices: [0, 0],
            clusterTriCounts: [1, 1],
            clusterVertCounts: [3, 3],
        };
        const overlapVis = rasterizeVisibilityReference(makeReferenceScene(overlap), 16, 16, cam.viewProj);
        const expectNear = encodeVisId(0, 0);
        const expectFar = encodeVisId(1, 0);
        let nearPixels = 0;
        let farPixels = 0;

        for (const v of overlapVis)
        {
            if (v === expectNear) nearPixels++;
            else if (v === expectFar) farPixels++;
        }
        // 三角形顺序为远→近，近者最终覆盖（两个都至少命中像素）
        expect(nearPixels).toBeGreaterThan(0);
        expect(farPixels).toBeGreaterThan(0);
    });

    it('两阶段基础剔除各分支（父门/自身细分/视锥/背面）与阶段二 hiz 无效全补洞', () =>
    {
        const cam = makeCameraMatrices(4);
        const hc: HizCamera = { view: cam.view, proj: cam.proj };
        const table = makeClusterTable([
            {
                ownSphere: [0, 0, 0, 0.2], parentSphere: [0, 0, 0, 0.2],
                ownError: -1, parentError: 0, triCount: 12, lod: 0, groupId: 0,
            },
            {
                ownSphere: [0, 0, 0, 0.2], parentSphere: [0, 0, 0, 0.2],
                ownError: 1e30, parentError: 1e30, triCount: 12, lod: 0, groupId: 1, childGroupId: 5,
            },
            {
                cullSphere: [100, 0, 0, 0.2], ownSphere: [100, 0, 0, 0.2], parentSphere: [100, 0, 0, 0.2],
                ownError: -1, parentError: 1e30, triCount: 12, lod: 0, groupId: 2,
            },
            {
                ownSphere: [0, 0, 0, 0.2], parentSphere: [0, 0, 0, 0.2],
                ownError: -1, parentError: 1e30, triCount: 12, lod: 0, groupId: 3,
                conePacked: packCone([0, 0, -1], 0.9),
            },
            {
                ownSphere: [0, 0, 0, 0.2], parentSphere: [0, 0, 0, 0.2],
                ownError: -1, parentError: 1e30, triCount: 12, lod: 0, groupId: 4,
            },
            {
                // lod=20 超出直方图 16 槽 → 不计入直方图但簇仍被选中
                ownSphere: [0, 0, 0, 0.2], parentSphere: [0, 0, 0, 0.2],
                ownError: -1, parentError: 1e30, triCount: 12, lod: 20, groupId: 5,
            },
        ]);
        const res = cullReferenceTwoPhase(table, makeCameraParams(4, { frustumEnabled: true, backfaceEnabled: true }), {
            phase1: { camera: hc, hiz: null, valid: false },
            phase2: null,
        });

        expect(res.parentGateCulled).toBe(1);
        expect(res.ownFinerCulled).toBe(1);
        expect(res.frustumCulled).toBe(1);
        expect(res.backfaceCulled).toBe(1);
        expect(res.selectedClusters).toBe(2);
        expect(Array.from(res.selected)).toEqual([4, 5]);
        expect(res.lodHistogram.reduce((a, b) => a + b, 0)).toBe(1);

        // 阶段一全遮挡 + 阶段二存在但 hiz 无效 → 全部补洞回选并带高 bit
        const clusters = makeSingleClusters([[0, 0, 0, 0.2], [0.5, 0, 0, 0.2]]);
        const solid = buildHizPyramid(fillDepth(16, 16, 0), 16, 16);
        const rescuedAll = cullReferenceTwoPhase(clusters, makeCameraParams(4, { frustumEnabled: false }), {
            phase1: { camera: hc, hiz: solid, valid: true },
            phase2: { camera: hc, hiz: null, valid: true },
        });

        expect(rescuedAll.phase2Rescued).toBe(2);
        expect(rescuedAll.phase2Occluded).toBe(0);
        expect(rescuedAll.selectedClusters).toBe(2);
        expect(isRescuedClusterEntry(rescuedAll.selected[0])).toBe(true);
        expect(isRescuedClusterEntry(0)).toBe(false);
        expect(maskClusterId(rescuedAll.selected[0])).toBe(0);
    });

    it('verify 边界：多余/父子冲突/阶段计数；verifySelection 冲突样本上限；背面/零矩阵兜底', () =>
    {
        // verifyTwoPhaseSelection：GPU 多选（extra）+ 阶段计数不一致
        const clusters = makeSingleClusters([[0, 0, 0, 0.2], [0.5, 0, 0, 0.2]]);
        const params = makeCameraParams(4, { frustumEnabled: false });
        const res = cullReferenceTwoPhase(clusters, params, { phase1: null, phase2: null });
        const gpuSelected = new Uint32Array(clusters.count + 1);
        const bases = res.bucketBases;

        gpuSelected[bases[0]] = 0;
        gpuSelected[bases[0] + 1] = 1;
        const counters = { phase1Occluded: 0, phase2Occluded: 0, phase2Rescued: 0 };
        const extraRes = verifyTwoPhaseSelection([2, 0, 0, 0], gpuSelected, bases, clusters, res, counters);

        expect(extraRes.pass).toBe(true);
        expect(extraRes.extra).toBe(0); // 真实 id 均在 CPU 集合内
        const extraBuf = gpuSelected.slice();

        extraBuf[bases[0] + 1] = 7;
        const extraRes2 = verifyTwoPhaseSelection([2, 0, 0, 0], extraBuf, bases, clusters, res, counters);

        expect(extraRes2.extra).toBe(1);
        expect(extraRes2.extraSamples.length).toBe(1);
        const mismatchRes = verifyTwoPhaseSelection([2, 0, 0, 0], gpuSelected, bases, clusters, res, {
            ...counters,
            phase1Occluded: 3,
        });

        expect(mismatchRes.phase1OccludedMismatch).toBe(3);

        // 父子冲突：c0(group 1)->childGroup 2，c1(group 2) 同时选中
        const chain = makeClusterTable([
            { ownSphere: [0, 0, 0, 0.2], parentSphere: [0, 0, 0, 0.2], ownError: -1, parentError: 1e30, triCount: 12, lod: 0, groupId: 1, childGroupId: 2 },
            { ownSphere: [0, 0, 0, 0.2], parentSphere: [0, 0, 0, 0.2], ownError: -1, parentError: 1e30, triCount: 12, lod: 0, groupId: 2 },
        ]);
        const chainRes = cullReferenceTwoPhase(chain, params, { phase1: null, phase2: null });
        const chainGpu = new Uint32Array(chain.count);

        chainGpu[chainRes.bucketBases[0]] = 0;
        chainGpu[chainRes.bucketBases[0] + 1] = 1;
        const conflict = verifyTwoPhaseSelection([2, 0, 0, 0], chainGpu, chainRes.bucketBases, chain, chainRes, counters);

        expect(conflict.parentChildConflicts).toBe(1);
        expect(conflict.pass).toBe(false);

        // verifySelection：7 簇环形父子冲突 → conflictSamples 上限 5
        const many = makeClusterTable(Array.from({ length: 7 }, (_, i) => ({
            ownSphere: [0, 0, 0, 0.2] as const,
            parentSphere: [0, 0, 0, 0.2] as const,
            ownError: -1,
            parentError: 1e30,
            triCount: 12,
            lod: 0,
            groupId: i + 1,
            childGroupId: ((i + 1) % 7) + 1,
        })));
        const manyCpu = cullReference(many, params);
        const manyGpu = new Uint32Array(many.count + 2);

        for (let i = 0; i < manyCpu.selectedClusters; i++) manyGpu[manyCpu.bucketBases[0] + i] = manyCpu.selected[i];
        const manyRes = verifySelection([manyCpu.selectedClusters, 0, 0, 0], manyGpu, manyCpu.bucketBases, many, manyCpu);

        expect(manyRes.parentChildConflicts).toBe(7);
        expect(manyRes.conflictSamples.length).toBe(5);
        expect(manyRes.extra).toBe(0);

        // 同组多簇（selectedGroups 已有 list 的 push 分支）+ 有效 childGroupId 但对应组未选中（不冲突）
        const sameGroup = makeClusterTable([
            { ownSphere: [0, 0, 0, 0.2], parentSphere: [0, 0, 0, 0.2], ownError: -1, parentError: 1e30, triCount: 12, lod: 0, groupId: 0, childGroupId: 5 },
            { ownSphere: [0.5, 0, 0, 0.2], parentSphere: [0.5, 0, 0, 0.2], ownError: -1, parentError: 1e30, triCount: 12, lod: 0, groupId: 0 },
        ]);
        const sameCpu = cullReference(sameGroup, params);
        const sameGpu = new Uint32Array(sameGroup.count);

        sameGpu[sameCpu.bucketBases[0]] = 0;
        sameGpu[sameCpu.bucketBases[0] + 1] = 1;
        const sameRes = verifySelection([2, 0, 0, 0], sameGpu, sameCpu.bucketBases, sameGroup, sameCpu);

        expect(sameRes.parentChildConflicts).toBe(0);
        const sameTwoPhase = cullReferenceTwoPhase(sameGroup, params, { phase1: null, phase2: null });
        const sameTwoRes = verifyTwoPhaseSelection([2, 0, 0, 0], sameGpu, sameTwoPhase.bucketBases, sameGroup, sameTwoPhase, counters);

        expect(sameTwoRes.pass).toBe(true);
        expect(sameTwoRes.parentChildConflicts).toBe(0);

        // missing/extra 样本上限（>8 只保留前 8 个）
        const dozens = makeSingleClusters(Array.from({ length: 12 }, (_, i) => [i * 0.05, 0, 0, 0.05] as const));
        const dozensRes = cullReferenceTwoPhase(dozens, params, { phase1: null, phase2: null });
        const emptyGpu = new Uint32Array(dozens.count);
        const missingMany = verifyTwoPhaseSelection([0, 0, 0, 0], emptyGpu, dozensRes.bucketBases, dozens, dozensRes, {
            ...counters,
            phase1Occluded: dozensRes.phase1Occluded,
        });

        expect(missingMany.missing).toBe(12);
        expect(missingMany.missingSamples.length).toBe(8);
        expect(missingMany.pass).toBe(false);
        const fakeGpu = new Uint32Array(dozens.count);

        for (let i = 0; i < 12; i++) fakeGpu[dozensRes.bucketBases[0] + i] = 100 + i;
        const extraManyRes = verifyTwoPhaseSelection([12, 0, 0, 0], fakeGpu, dozensRes.bucketBases, dozens, dozensRes, counters);

        expect(extraManyRes.extra).toBe(12);
        expect(extraManyRes.extraSamples.length).toBe(8);
        expect(extraManyRes.missing).toBe(12);

        // GPU 多选一个不存在的簇 id → extra 检出
        const withExtra = manyGpu.slice();

        withExtra[manyCpu.bucketBases[0] + manyCpu.selectedClusters] = 99;
        const extraMany = verifySelection([manyCpu.selectedClusters + 1, 0, 0, 0], withExtra, manyCpu.bucketBases, many, manyCpu);

        expect(extraMany.extra).toBe(1);

        // 零矩阵兜底（平面长度 || 1）与背面剔除提前返回分支
        const zeroPlanes = extractFrustumPlanes(new Float32Array(16));

        expect(zeroPlanes.length).toBe(24);
        expect(Number.isFinite(zeroPlanes[0])).toBe(true);
        expect(isBackfaceCulled(0, 0, 0, 0.2, packCone([0, 0, -1], 1.0), [0, 0, 4])).toBe(false);
        expect(isBackfaceCulled(0, 0, 0, 0.2, packCone([0, 0, 1], 0.5), [0, 0, 4])).toBe(false);
    });
});
