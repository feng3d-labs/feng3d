/**
 * 静态网格基线（AC-2 对照用）：从解码后的 LOD0 叶簇重建同模型的普通索引网格
 * （positions / normals / colors / indices typed array，无 per-cluster 结构），
 * 并注册为 feng3d 可渲染几何（`VirtualMeshBaselineGeometry`），交给现有 ForwardRenderer
 * + MeshRenderer + StandardMaterial 渲染（不改 feng3d 核心渲染链）。
 *
 * 说明：顶点来自与虚拟几何相同的 VMZ8 解码结果（14-bit 量化位置 + 8-bit 八面体法线），
 * 因此与虚拟几何画面逐顶点一致（只差 LOD / 量化），适合做同视角几何正确性对照。
 */
import { registerLogic } from '@feng3d/reactivity';
import type { VmGeometryBuffers } from '../GPU/page-pool';
import { INVALID_GROUP, type VgmParsed } from '../format/vgm-format';

export interface VirtualMeshBaselineGeometry
{
    readonly __type__: 'VirtualMeshBaselineGeometry';
    readonly positions: Float32Array;
    readonly normals: Float32Array;
    readonly colors: Float32Array;
    readonly indices: Uint32Array;
    readonly boundsMin: readonly [number, number, number];
    readonly boundsMax: readonly [number, number, number];
}

export interface BaselineBuildResult
{
    readonly positions: Float32Array;
    readonly normals: Float32Array;
    readonly colors: Float32Array;
    readonly indices: Uint32Array;
    readonly vertexCount: number;
    readonly triangleCount: number;
    readonly buildMs: number;
}

function decodeOctNormalOct(nxQ: number, nyQ: number, out: Float32Array, offset: number): void
{
    const ox = nxQ * (1 / 127) - 128 / 127;
    const oy = nyQ * (1 / 127) - 128 / 127;
    const nz0 = 1 - Math.abs(ox) - Math.abs(oy);
    const t = Math.max(-nz0, 0);
    const nx = ox + (ox >= 0 ? -t : t);
    const ny = oy + (oy >= 0 ? -t : t);
    const len = Math.sqrt(nx * nx + ny * ny + nz0 * nz0) || 1;

    out[offset] = nx / len;
    out[offset + 1] = ny / len;
    out[offset + 2] = nz0 / len;
}

/**
 * 从解码后的 GPU 页池几何重建 LOD0 叶簇静态网格（positions/normals/colors/indices）。
 * colors 全 1（StandardMaterial 的片元乘以顶点色，缺省零填充会变黑）。
 */
export function buildStaticBaseline(parsed: VgmParsed, geometry: VmGeometryBuffers): BaselineBuildResult
{
    const t0 = performance.now();
    const ct = parsed.clusters;
    const N = ct.count;
    const clusterU32 = geometry.clusterU32;

    let leafVertexCount = 0;
    let leafTriangleCount = 0;

    for (let c = 0; c < N; c++)
    {
        if (ct.lod[c] !== 0) continue;
        const g = c * 20;

        leafVertexCount += clusterU32[g + 15] & 0xff;
        leafTriangleCount += clusterU32[g + 14];
    }

    const positions = new Float32Array(leafVertexCount * 3);
    const normals = new Float32Array(leafVertexCount * 3);
    // 顶点色：把与虚拟几何片元着色器相同的 Lambert + 腔体调制烘焙进颜色（ColorMaterial 无光照，
    // 这样静态基线与虚拟几何在相同相机/光照下亮度与几何边界可比，同时省去法线/切线/UV 等顶点缓冲）。
    const colors = new Float32Array(leafVertexCount * 4);
    const indices = new Uint32Array(leafTriangleCount * 3);
    let vertexCursor = 0;
    let indexCursor = 0;

    for (let c = 0; c < N; c++)
    {
        if (ct.lod[c] !== 0) continue;
        const g = c * 20;
        const vertBase = clusterU32[g + 12];
        const indexBaseWord = clusterU32[g + 13];
        const triCount = clusterU32[g + 14];
        const vertCount = clusterU32[g + 15] & 0xff;
        const baseVertex = vertexCursor;

        for (let i = 0; i < vertCount; i++)
        {
            const src = (vertBase + i) * 4;
            const dst = (vertexCursor + i) * 3;

            positions[dst] = geometry.vertexPos[src];
            positions[dst + 1] = geometry.vertexPos[src + 1];
            positions[dst + 2] = geometry.vertexPos[src + 2];
            const n = geometry.vertexNormal[vertBase + i];

            decodeOctNormalOct(n & 0xff, (n >>> 8) & 0xff, normals, dst);

            const ndl = Math.max(normals[dst + 1], 0);
            const cavity = geometry.vertexPos[src + 3];
            const shade = (0.22 + 0.88 * ndl) * (0.55 + 0.45 * cavity);
            const cdst = (vertexCursor + i) * 4;

            colors[cdst] = 0.76 * shade;
            colors[cdst + 1] = 0.70 * shade;
            colors[cdst + 2] = 0.60 * shade;
            colors[cdst + 3] = 1;
        }

        // 簇内 u16 索引（每 u32 word 打包 2 个：低 16 位在前）
        const idxStart = indexBaseWord * 2;

        for (let t = 0; t < triCount; t++)
        {
            const k = idxStart + t * 3;

            for (let corner = 0; corner < 3; corner++)
            {
                const u16Index = k + corner;
                const word = geometry.indices[u16Index >>> 1];
                const localVert = (u16Index & 1) === 0 ? (word & 0xffff) : ((word >>> 16) & 0xffff);

                indices[indexCursor++] = baseVertex + localVert;
            }
        }
        vertexCursor += vertCount;
    }

    void INVALID_GROUP;

    return {
        positions,
        normals,
        colors,
        indices,
        vertexCount: leafVertexCount,
        triangleCount: leafTriangleCount,
        buildMs: performance.now() - t0,
    };
}

/** 把基线静态网格包装为纯数据几何对象（`VirtualMeshBaselineGeometry`）。 */
export function createBaselineGeometry(baseline: BaselineBuildResult, boundsMin: readonly [number, number, number], boundsMax: readonly [number, number, number]): VirtualMeshBaselineGeometry
{
    return {
        __type__: 'VirtualMeshBaselineGeometry',
        positions: baseline.positions,
        normals: baseline.normals,
        colors: baseline.colors,
        indices: baseline.indices,
        boundsMin,
        boundsMax,
    };
}

/** 基线几何 logic 所需的数据形状（`__type__` 判别字段 + 几何数据）。 */
export type VirtualMeshBaselineGeometryLogicData = VirtualMeshBaselineGeometry & { readonly __type__: 'VirtualMeshBaselineGeometry' };

/**
 * 基线几何的 logic 工厂（`VirtualMeshBaselineGeometry`）。
 *
 * 提供 GeometryLogic 的最小面：vertices / vertexIndices / indices / draw / bounding / beforeRender / raycast。
 * 基线材质使用 ColorMaterial（顶点着色器仅 a_position / a_color），光照已烘焙进顶点色；
 * 仅提供这两个顶点缓冲（避免为 8.34M 叶簇顶点零填充 tangent/uv 等 167MB 额外显存）。
 */
export function virtualMeshBaselineGeometryLogic(data: VirtualMeshBaselineGeometryLogicData)
{
    const vertices = {
        a_position: { data: data.positions, format: 'float32x3' },
        a_color: { data: data.colors, format: 'float32x4' },
    };
    const draw = {
        __type__: 'DrawIndexed',
        indexCount: data.indices.length,
        firstIndex: 0,
        instanceCount: 1,
    };
    const bounding = {
        __type__: 'Box3',
        min: { x: data.boundsMin[0], y: data.boundsMin[1], z: data.boundsMin[2] },
        max: { x: data.boundsMax[0], y: data.boundsMax[1], z: data.boundsMax[2] },
    };

    return {
        get vertices() { return vertices; },
        get vertexIndices() { return data.indices as unknown as number[]; },
        get indices() { return data.indices; },
        get draw() { return draw; },
        get bounding() { return bounding; },
        raycast() { return 0; },
        beforeRender(renderObject: { vertices?: unknown; indices?: unknown; draw?: unknown })
        {
            renderObject.vertices = vertices;
            renderObject.indices = data.indices;
            renderObject.draw = draw;
        },
    };
}

/**
 * 注册基线几何的 logic（`VirtualMeshBaselineGeometry`）。
 *
 * 由示例入口在创建 View 之前显式调用（模块 import 期零副作用）。
 */
export function registerVirtualMeshBaselineGeometry(): void
{
    registerLogic('VirtualMeshBaselineGeometry', virtualMeshBaselineGeometryLogic);
}
