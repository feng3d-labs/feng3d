/**
 * CPU 参考选层/剔除测试的合成簇表与相机参数构造辅助。
 */
import { INVALID_GROUP, type VgmClusterTable } from '../../src/format/vgm-format';
import type { VmCullParams } from '../../src/logic/VirtualMeshCpuReference';

export interface CpuClusterSpec
{
    cullSphere?: readonly [number, number, number, number];
    ownSphere: readonly [number, number, number, number];
    parentSphere: readonly [number, number, number, number];
    ownError: number;
    parentError: number;
    /** snorm8 axis xyz + cutoff；默认 cutoff=127（禁用背面剔除） */
    conePacked?: number;
    pageId?: number;
    childPageId?: number;
    childGroupId?: number;
    clusterDataOff?: number;
    vertCount?: number;
    triCount: number;
    lod: number;
    groupId: number;
}

/** 把规格数组转成与 `parseVgm` 同形的 `VgmClusterTable`。 */
export function makeClusterTable(specs: readonly CpuClusterSpec[]): VgmClusterTable
{
    const N = specs.length;
    const cullSphere = new Float32Array(N * 4);
    const ownSphere = new Float32Array(N * 4);
    const parentSphere = new Float32Array(N * 4);
    const ownError = new Float32Array(N);
    const parentError = new Float32Array(N);
    const conePacked = new Uint32Array(N);
    const pageId = new Uint16Array(N);
    const childPageId = new Uint16Array(N);
    const childGroupId = new Uint32Array(N);
    const clusterDataOff = new Uint32Array(N);
    const vertCount = new Uint16Array(N);
    const triCount = new Uint16Array(N);
    const lod = new Uint8Array(N);
    const groupId = new Uint32Array(N);

    for (let c = 0; c < N; c++)
    {
        const s = specs[c];
        const cs = c * 4;
        const cull = s.cullSphere ?? s.ownSphere;

        for (let k = 0; k < 4; k++)
        {
            cullSphere[cs + k] = cull[k];
            ownSphere[cs + k] = s.ownSphere[k];
            parentSphere[cs + k] = s.parentSphere[k];
        }
        ownError[c] = s.ownError;
        parentError[c] = s.parentError;
        conePacked[c] = s.conePacked ?? 0x7f000000;
        pageId[c] = s.pageId ?? 0;
        childPageId[c] = s.childPageId ?? 0xffff;
        childGroupId[c] = s.childGroupId ?? INVALID_GROUP;
        clusterDataOff[c] = s.clusterDataOff ?? 0;
        vertCount[c] = s.vertCount ?? Math.min(255, Math.max(0, s.triCount + 2));
        triCount[c] = s.triCount;
        lod[c] = s.lod;
        groupId[c] = s.groupId;
    }

    return {
        count: N,
        cullSphere,
        ownSphere,
        parentSphere,
        ownError,
        parentError,
        conePacked,
        pageId,
        childPageId,
        childGroupId,
        clusterDataOff,
        vertCount,
        triCount,
        lod,
        groupId,
    };
}

/** 打包法线锥（snorm8 轴 xyz + cutoff；与 vgm_format.hpp `packNormalCone` 同编码）。 */
export function packCone(axis: readonly [number, number, number], cutoff: number): number
{
    const s8 = (v: number) =>
    {
        const q = Math.max(-127, Math.min(127, Math.round(v * 127)));

        return q & 0xff;
    };
    const len = Math.hypot(axis[0], axis[1], axis[2]) || 1;

    return ((s8(axis[0] / len) | (s8(axis[1] / len) << 8) | (s8(axis[2] / len) << 16) | (s8(cutoff) << 24)) >>> 0);
}

/** 透视相机矩阵组（与 makeCameraParams 同公式；供 Hi-Z / Visibility 参考测试使用）。 */
export interface CpuCameraMatrices
{
    readonly view: Float32Array;
    readonly proj: Float32Array;
    readonly viewProj: Float32Array;
    readonly camPos: [number, number, number];
    readonly near: number;
    readonly far: number;
    readonly aspect: number;
}

/** 构造看向 -Z、位于 +Z distance 的透视相机矩阵（默认 near=0.1/far=100/fov=50°）。 */
export function makeCameraMatrices(distance = 4, options: { near?: number; far?: number; aspect?: number; fovDeg?: number } = {}): CpuCameraMatrices
{
    const fov = (options.fovDeg ?? 50) * Math.PI / 180;
    const aspect = options.aspect ?? 1;
    const near = options.near ?? 0.1;
    const far = options.far ?? 100;
    const f = 1 / Math.tan(fov / 2);
    const nf = 1 / (near - far);
    const proj = new Float32Array([
        f / aspect, 0, 0, 0,
        0, f, 0, 0,
        0, 0, far * nf, -1,
        0, 0, far * near * nf, 0,
    ]);
    const view = new Float32Array([
        1, 0, 0, 0,
        0, 1, 0, 0,
        0, 0, 1, 0,
        0, 0, -distance, 1,
    ]);
    const viewProj = new Float32Array(16);

    for (let col = 0; col < 4; col++)
    {
        for (let row = 0; row < 4; row++)
        {
            let sum = 0;

            for (let k = 0; k < 4; k++) sum += proj[k * 4 + row] * view[col * 4 + k];
            viewProj[col * 4 + row] = sum;
        }
    }

    return { view, proj, viewProj, camPos: [0, 0, distance], near, far, aspect };
}

/** 构造与 cube/单元测试一致的透视相机参数（看向 -Z，相机位于 +Z distance）。 */
export function makeCameraParams(distance = 4, overrides: Partial<VmCullParams> = {}): VmCullParams
{
    const cam = makeCameraMatrices(distance);

    return {
        viewProj: cam.viewProj,
        camPos: cam.camPos,
        projScale: 600,
        errorThresholdPx: 1.0,
        modelScale: 1,
        frustumEnabled: true,
        backfaceEnabled: false,
        ...overrides,
    };
}

/**
 * 构造 3 层单调 DAG 链（root R → mid M → leaf C），字段语义与 `vgm-builder` 相同：
 * - leaf C：lod 0，groupId 0，ownError = -1，parentError = E0，parentSphere = S0；
 * - mid M：lod 1，groupId 1，childGroupId 0，ownError = E0，ownSphere = S0，parentError = E1，parentSphere = S1；
 * - root R：lod 2，groupId 2（rootGroupId），childGroupId 1，ownError = E1，ownSphere = S1，parentError = 1e30，parentSphere = S2。
 * 三簇的 cullSphere 都取 S0（中心在原点、半径 r），便于用投影误差公式预测阈值切换。
 */
export function makeChainTable(options: { radius?: number; e0?: number; e1?: number; leafTris?: number; midTris?: number; rootTris?: number } = {}): VgmClusterTable
{
    const radius = options.radius ?? 0.2;
    const e0 = options.e0 ?? 0.1;
    const e1 = options.e1 ?? 0.5;
    const s0: [number, number, number, number] = [0, 0, 0, radius];
    const s1: [number, number, number, number] = [0, 0, 0, radius * 1.5];
    const s2: [number, number, number, number] = [0, 0, 0, radius * 2];

    return makeClusterTable([
        {
            // leaf C（index 0）
            cullSphere: s0,
            ownSphere: s0,
            parentSphere: s0,
            ownError: -1,
            parentError: e0,
            triCount: options.leafTris ?? 12,
            lod: 0,
            groupId: 0,
            childGroupId: INVALID_GROUP,
        },
        {
            // mid M（index 1）
            cullSphere: s0,
            ownSphere: s0,
            parentSphere: s1,
            ownError: e0,
            parentError: e1,
            triCount: options.midTris ?? 60,
            lod: 1,
            groupId: 1,
            childGroupId: 0,
        },
        {
            // root R（index 2）
            cullSphere: s0,
            ownSphere: s1,
            parentSphere: s2,
            ownError: e1,
            parentError: 1e30,
            triCount: options.rootTris ?? 100,
            lod: 2,
            groupId: 2,
            childGroupId: 1,
        },
    ]);
}
