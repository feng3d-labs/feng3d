/**
 * Visibility Buffer / 8×8 tile 分类 / 延迟材质解析（CPU 参考实现，M2 #1061 Phase A）。
 *
 * 数据契约（与 GPU 管线 `shaders/tsl/visibility.ts` 一一对应）：
 * - Visibility Buffer：`r32uint`，每像素 `visId = (((clusterId + 1) & 0xFFFFF) << 7) | (triIndex & 0x7F)`，
 *   0 表示空像素；`clusterId < 0xFFFFF`、`triIndex < 128`；
 * - Tile 分类：8×8 屏幕 tile，`tileWord = classCode | (boundary ? 4 : 0) | (coveredPixels << 8) | (validPixels << 16)`，
 *   `classCode`: 0 空 / 1 部分 / 2 全覆盖（`coveredPixels == validPixels > 0`）；
 * - 延迟材质解析：每像素 12 个 float（3×vec4）：
 *   `[baryX, baryY, depthNdc, cavity, nx, ny, nz, materialIndex, uvX, uvY, triIndex, clusterId]`；
 *   输出缓冲按 8×8 对齐的 padded 尺寸分配，空 tile / 视口外边界像素一律清零（0）；
 * - Phase A 材质槽占位：`materialIndex = clusterId % materialCount`（完整 PBR/贴图解析留 Phase B）；
 * - Phase A UV 占位：按三角形切空间（`e1 = normalize(p1 - p0)`、`e2 = normalize(cross(n, e1))`）
 *   从世界坐标线性派生（`uv = (dot(p - p0, e1), dot(p - p0, e2))`），无贴图数据依赖。
 */
import { encodeVisId, VIS_ID_CLUSTER_MASK, VIS_ID_TRI_MASK } from './visibility-codec';

export { VIS_EMPTY, VIS_ID_CLUSTER_MASK, VIS_ID_TRI_BITS, VIS_ID_TRI_MASK, decodeVisId, encodeVisId, isValidVisId } from './visibility-codec';

/** 屏幕 tile 边长（8×8） */
export const VIS_TILE_SIZE = 8;

/** tile 分类码：空 */
export const VIS_TILE_CLASS_EMPTY = 0;
/** tile 分类码：部分覆盖 */
export const VIS_TILE_CLASS_PARTIAL = 1;
/** tile 分类码：全覆盖（所有有效像素均非空） */
export const VIS_TILE_CLASS_FULL = 2;
/** tile 边界标志位（tile 越出视口宽/高 → 边界 tile） */
export const VIS_TILE_FLAG_BOUNDARY = 4;

/** 每像素解析属性分量数（3 × vec4） */
export const VIS_RESOLVED_FLOATS_PER_PIXEL = 12;

/** 解析属性通道索引 */
export const VIS_ATTR = {
    BARY_X: 0,
    BARY_Y: 1,
    DEPTH: 2,
    CAVITY: 3,
    NORMAL_X: 4,
    NORMAL_Y: 5,
    NORMAL_Z: 6,
    MATERIAL: 7,
    UV_X: 8,
    UV_Y: 9,
    TRI_INDEX: 10,
    CLUSTER_ID: 11,
} as const;

/** 打包 tile 分类字。 */
export function packTileWord(classCode: number, boundary: boolean, coveredPixels: number, validPixels: number): number
{
    return ((classCode & 0x3) | (boundary ? VIS_TILE_FLAG_BOUNDARY : 0) | ((coveredPixels & 0xff) << 8) | ((validPixels & 0xff) << 16)) >>> 0;
}

/** 取 tile 分类码（0 空 / 1 部分 / 2 全覆盖）。 */
export function tileWordClass(word: number): number
{
    return word & 0x3;
}

/** tile 是否越界（边界 tile）。 */
export function tileWordBoundary(word: number): boolean
{
    return ((word >>> 0) & VIS_TILE_FLAG_BOUNDARY) !== 0;
}

/** tile 内非空像素数（仅视口内）。 */
export function tileWordCovered(word: number): number
{
    return ((word >>> 8) & 0xff);
}

/** tile 内有效像素数（仅视口内）。 */
export function tileWordValid(word: number): number
{
    return ((word >>> 16) & 0xff);
}

/** Tile 分类结果（CPU 参考；GPU 侧为 `tileWords` 缓冲 + HUD 汇总）。 */
export interface VisTileClassification
{
    readonly tileSize: number;
    readonly width: number;
    readonly height: number;
    readonly tilesX: number;
    readonly tilesY: number;
    /** 8×8 对齐后的 padded 尺寸（解析缓冲按此分配） */
    readonly paddedWidth: number;
    readonly paddedHeight: number;
    /** 每 tile 一个打包分类字（行主序 `tileY * tilesX + tileX`） */
    readonly tileWords: Uint32Array;
    /** 非空 tile 索引（升序压缩列表） */
    readonly nonEmptyTileIndices: Uint32Array;
    readonly emptyTiles: number;
    readonly partialTiles: number;
    readonly fullTiles: number;
    readonly boundaryTiles: number;
    readonly nonEmptyTiles: number;
    /** 视口内非空像素数 */
    readonly coveredPixels: number;
    /** 视口内空像素数 */
    readonly emptyPixels: number;
}

/**
 * 8×8 tile 分类（与 GPU `classify_vis_tiles` 同一打包格式）。
 *
 * 边界 tile：`validPixels` 只统计视口内像素；tile 越出视口即置 boundary 标志，
 * 视口外像素不参与 covered 统计，解析阶段显式清零。
 */
export function classifyVisibilityTiles(
    visBuffer: ArrayLike<number>,
    width: number,
    height: number,
    tileSize = VIS_TILE_SIZE,
): VisTileClassification
{
    const w = Math.max(0, Math.floor(width));
    const h = Math.max(0, Math.floor(height));
    const ts = Math.max(1, Math.floor(tileSize));
    const tilesX = Math.max(0, Math.ceil(w / ts));
    const tilesY = Math.max(0, Math.ceil(h / ts));
    const tileCount = tilesX * tilesY;
    const tileWords = new Uint32Array(tileCount);
    const nonEmptyList: number[] = [];
    let emptyTiles = 0;
    let partialTiles = 0;
    let fullTiles = 0;
    let boundaryTiles = 0;
    let coveredPixels = 0;

    for (let ty = 0; ty < tilesY; ty++)
    {
        for (let tx = 0; tx < tilesX; tx++)
        {
            const px0 = tx * ts;
            const py0 = ty * ts;
            const px1 = Math.min(w, px0 + ts);
            const py1 = Math.min(h, py0 + ts);
            const boundary = px0 + ts > w || py0 + ts > h;
            let covered = 0;
            let valid = 0;

            for (let y = py0; y < py1; y++)
            {
                for (let x = px0; x < px1; x++)
                {
                    valid++;
                    if ((visBuffer[y * w + x] >>> 0) !== 0) covered++;
                }
            }
            coveredPixels += covered;
            const classCode = covered === 0
                ? VIS_TILE_CLASS_EMPTY
                : (covered === valid && valid > 0 ? VIS_TILE_CLASS_FULL : VIS_TILE_CLASS_PARTIAL);
            const tileIndex = ty * tilesX + tx;

            tileWords[tileIndex] = packTileWord(classCode, boundary, covered, valid);
            if (classCode === VIS_TILE_CLASS_EMPTY) emptyTiles++;
            else
            {
                nonEmptyList.push(tileIndex);
                if (classCode === VIS_TILE_CLASS_FULL) fullTiles++;
                else partialTiles++;
            }
            if (boundary) boundaryTiles++;
        }
    }

    return {
        tileSize: ts,
        width: w,
        height: h,
        tilesX,
        tilesY,
        paddedWidth: tilesX * ts,
        paddedHeight: tilesY * ts,
        tileWords,
        nonEmptyTileIndices: Uint32Array.from(nonEmptyList),
        emptyTiles,
        partialTiles,
        fullTiles,
        boundaryTiles,
        nonEmptyTiles: nonEmptyList.length,
        coveredPixels,
        emptyPixels: w * h - coveredPixels,
    };
}

/** CPU 延迟材质解析输入几何（与运行时 GPU 缓冲布局相同）。 */
export interface VisResolveGeometry
{
    /** 簇 GPU 结构字（20×u32/簇：12=vertBase, 13=indexBaseWord, 14=triCount, 15=vertCount|lod<<8|groupId<<12） */
    readonly clusterWords: Uint32Array;
    /** 顶点位置 float4（xyz, cavity） */
    readonly vertexPos: Float32Array;
    /** 顶点法线 u32（八面体 8-bit×2） */
    readonly vertexNormal: Uint32Array;
    /** 索引流（每 word 打包 2 个 u16） */
    readonly indices: Uint32Array;
    readonly modelScale: number;
    /** 列主序 4×4 viewProj */
    readonly viewProj: ArrayLike<number>;
    /** 材质槽数量（Phase A：materialIndex = clusterId % materialCount；<=0 视为 1） */
    readonly materialCount?: number;
}

/** 八面体法线解码（与 material.ts / visibility.ts 着色器一致）。 */
export function decodeOctNormal(nPacked: number): [number, number, number]
{
    const ox = ((nPacked & 0xff) / 127) - (128 / 127);
    const oy = (((nPacked >>> 8) & 0xff) / 127) - (128 / 127);
    const nz0 = 1 - Math.abs(ox) - Math.abs(oy);
    const t = Math.max(-nz0, 0);
    const nx2 = ox + (ox >= 0 ? -t : t);
    const ny2 = oy + (oy >= 0 ? -t : t);
    const len = Math.hypot(nx2, ny2, nz0) || 1;

    return [nx2 / len, ny2 / len, nz0 / len];
}

/** 读取簇内三角形顶点数据（位置/法线/腔体）。 */
function readClusterTriangleVertices(
    geometry: VisResolveGeometry,
    clusterId: number,
    triIndex: number,
): {
    p0: [number, number, number]; p1: [number, number, number]; p2: [number, number, number];
    n0: [number, number, number]; n1: [number, number, number]; n2: [number, number, number];
    c0: number; c1: number; c2: number;
    lod: number;
} | null
{
    const base = clusterId * 20;
    const geomVertBase = geometry.clusterWords[base + 12] >>> 0;
    const geomIndexBase = geometry.clusterWords[base + 13] >>> 0;
    const triCount = geometry.clusterWords[base + 14] >>> 0;
    const geomPacked = geometry.clusterWords[base + 15] >>> 0;

    if (triIndex >= triCount) return null;
    const lod = (geomPacked >>> 8) & 0xf;
    const pos: [number, number, number][] = [];
    const nrm: [number, number, number][] = [];
    const cav: number[] = [];

    for (let corner = 0; corner < 3; corner++)
    {
        const k = triIndex * 3 + corner;
        const wordIndex = geomIndexBase + (k >>> 1);
        const idxWord = geometry.indices[wordIndex] >>> 0;
        const shift = (k & 1) * 16;
        const localVert = (idxWord >>> shift) & 0xffff;
        const vBase = geomVertBase + localVert;
        const p = geometry.vertexPos;

        pos.push([p[vBase * 4] * geometry.modelScale, p[vBase * 4 + 1] * geometry.modelScale, p[vBase * 4 + 2] * geometry.modelScale]);
        nrm.push(decodeOctNormal(geometry.vertexNormal[vBase] >>> 0));
        cav.push(p[vBase * 4 + 3]);
    }

    return {
        p0: pos[0], p1: pos[1], p2: pos[2],
        n0: nrm[0], n1: nrm[1], n2: nrm[2],
        c0: cav[0], c1: cav[1], c2: cav[2],
        lod,
    };
}

/** 投影世界点到屏幕像素坐标与 NDC 深度。 */
function projectPoint(viewProj: ArrayLike<number>, p: readonly [number, number, number]): [number, number, number, number] | null
{
    const x = p[0];
    const y = p[1];
    const z = p[2];
    const cx = viewProj[0] * x + viewProj[4] * y + viewProj[8] * z + viewProj[12];
    const cy = viewProj[1] * x + viewProj[5] * y + viewProj[9] * z + viewProj[13];
    const cz = viewProj[2] * x + viewProj[6] * y + viewProj[10] * z + viewProj[14];
    const cw = viewProj[3] * x + viewProj[7] * y + viewProj[11] * z + viewProj[15];

    if (!(cw > 1e-6)) return null;

    return [cx / cw, cy / cw, cz / cw, cw];
}

/**
 * 延迟材质解析（CPU 参考；与 GPU `resolve_vis_tiles` 逐像素同公式）。
 *
 * 输出为 8×8 对齐的 padded 属性缓冲（`paddedWidth * paddedHeight * 12`），
 * 空 tile（`tileWord` 分类为 EMPTY）与视口外像素保持全 0（清零）。
 */
export function resolveVisibilityReference(
    visBuffer: ArrayLike<number>,
    tileWords: ArrayLike<number>,
    classification: Pick<VisTileClassification, 'tilesX' | 'tilesY' | 'paddedWidth' | 'paddedHeight' | 'width' | 'height' | 'tileSize'>,
    geometry: VisResolveGeometry,
): Float32Array
{
    const { tilesX, paddedWidth, paddedHeight, width, height, tileSize } = classification;
    const out = new Float32Array(paddedWidth * paddedHeight * VIS_RESOLVED_FLOATS_PER_PIXEL);
    const materialCount = Math.max(1, Math.floor(geometry.materialCount ?? 1));

    for (let y = 0; y < paddedHeight; y++)
    {
        for (let x = 0; x < paddedWidth; x++)
        {
            if (x >= width || y >= height) continue;
            const tx = Math.floor(x / tileSize);
            const ty = Math.floor(y / tileSize);
            const word = tileWords[ty * tilesX + tx] >>> 0;

            if ((word & 0x3) === VIS_TILE_CLASS_EMPTY) continue;
            const visId = visBuffer[y * width + x] >>> 0;

            if (visId === 0) continue;
            const clusterId = ((visId >>> 7) & VIS_ID_CLUSTER_MASK) - 1;
            const triIndex = visId & VIS_ID_TRI_MASK;
            const tri = readClusterTriangleVertices(geometry, clusterId, triIndex);

            if (!tri) continue;
            const s0 = projectPoint(geometry.viewProj, tri.p0);
            const s1 = projectPoint(geometry.viewProj, tri.p1);
            const s2 = projectPoint(geometry.viewProj, tri.p2);

            if (!s0 || !s1 || !s2) continue;
            const px0 = (s0[0] * 0.5 + 0.5) * width;
            const py0 = (0.5 - s0[1] * 0.5) * height;
            const px1 = (s1[0] * 0.5 + 0.5) * width;
            const py1 = (0.5 - s1[1] * 0.5) * height;
            const px2 = (s2[0] * 0.5 + 0.5) * width;
            const py2 = (0.5 - s2[1] * 0.5) * height;
            const cx = x + 0.5;
            const cy = y + 0.5;
            const denom = (py1 - py2) * (px0 - px2) + (px2 - px1) * (py0 - py2);

            if (Math.abs(denom) < 1e-12) continue;
            const b0 = ((py1 - py2) * (cx - px2) + (px2 - px1) * (cy - py2)) / denom;
            const b1 = ((py2 - py0) * (cx - px2) + (px0 - px2) * (cy - py2)) / denom;
            const b2 = 1 - b0 - b1;
            const depth = b0 * s0[2] + b1 * s1[2] + b2 * s2[2];
            const cavity = b0 * tri.c0 + b1 * tri.c1 + b2 * tri.c2;
            const nx = b0 * tri.n0[0] + b1 * tri.n1[0] + b2 * tri.n2[0];
            const ny = b0 * tri.n0[1] + b1 * tri.n1[1] + b2 * tri.n2[1];
            const nz = b0 * tri.n0[2] + b1 * tri.n1[2] + b2 * tri.n2[2];
            const nLen = Math.hypot(nx, ny, nz) || 1;
            const wx = b0 * tri.p0[0] + b1 * tri.p1[0] + b2 * tri.p2[0];
            const wy = b0 * tri.p0[1] + b1 * tri.p1[1] + b2 * tri.p2[1];
            const wz = b0 * tri.p0[2] + b1 * tri.p1[2] + b2 * tri.p2[2];
            // 切空间基：e1 = normalize(p1 - p0), n = normalize(cross(p1 - p0, p2 - p0)), e2 = normalize(cross(n, e1))
            let e1x = tri.p1[0] - tri.p0[0];
            let e1y = tri.p1[1] - tri.p0[1];
            let e1z = tri.p1[2] - tri.p0[2];
            const e1Len = Math.hypot(e1x, e1y, e1z);

            if (e1Len < 1e-12)
            {
                e1x = 1;
                e1y = 0;
                e1z = 0;
            }
            else
            {
                e1x /= e1Len;
                e1y /= e1Len;
                e1z /= e1Len;
            }
            const ax = tri.p1[0] - tri.p0[0];
            const ay = tri.p1[1] - tri.p0[1];
            const az = tri.p1[2] - tri.p0[2];
            const bx = tri.p2[0] - tri.p0[0];
            const by = tri.p2[1] - tri.p0[1];
            const bz = tri.p2[2] - tri.p0[2];
            let gnx = ay * bz - az * by;
            let gny = az * bx - ax * bz;
            let gnz = ax * by - ay * bx;
            const gLen = Math.hypot(gnx, gny, gnz);

            if (gLen < 1e-12)
            {
                gnx = 0;
                gny = 0;
                gnz = 1;
            }
            else
            {
                gnx /= gLen;
                gny /= gLen;
                gnz /= gLen;
            }
            // e2 = cross(n, e1)
            let e2x = gny * e1z - gnz * e1y;
            let e2y = gnz * e1x - gnx * e1z;
            let e2z = gnx * e1y - gny * e1x;
            const e2Len = Math.hypot(e2x, e2y, e2z);

            if (e2Len < 1e-12)
            {
                e2x = 0;
                e2y = 1;
                e2z = 0;
            }
            else
            {
                e2x /= e2Len;
                e2y /= e2Len;
                e2z /= e2Len;
            }
            const dx = wx - tri.p0[0];
            const dy = wy - tri.p0[1];
            const dz = wz - tri.p0[2];
            const u = dx * e1x + dy * e1y + dz * e1z;
            const v = dx * e2x + dy * e2y + dz * e2z;
            const off = (y * paddedWidth + x) * VIS_RESOLVED_FLOATS_PER_PIXEL;

            out[off + VIS_ATTR.BARY_X] = b0;
            out[off + VIS_ATTR.BARY_Y] = b1;
            out[off + VIS_ATTR.DEPTH] = depth;
            out[off + VIS_ATTR.CAVITY] = cavity;
            out[off + VIS_ATTR.NORMAL_X] = nx / nLen;
            out[off + VIS_ATTR.NORMAL_Y] = ny / nLen;
            out[off + VIS_ATTR.NORMAL_Z] = nz / nLen;
            out[off + VIS_ATTR.MATERIAL] = materialCount > 1 ? clusterId % materialCount : 0;
            out[off + VIS_ATTR.UV_X] = u;
            out[off + VIS_ATTR.UV_Y] = v;
            out[off + VIS_ATTR.TRI_INDEX] = triIndex;
            out[off + VIS_ATTR.CLUSTER_ID] = clusterId;
        }
    }

    return out;
}

/** CPU 软光栅参考场景（用于与解析结果对照；小规模合成测试专用）。 */
export interface VisReferenceScene
{
    /** 世界坐标顶点（3 float/顶点） */
    readonly positions: Float32Array;
    /** 顶点法线（3 float/顶点） */
    readonly normals: Float32Array;
    /** 顶点腔体属性（1 float/顶点） */
    readonly cavities: Float32Array;
    /** 三角形顶点索引（3/三角形） */
    readonly indices: Uint32Array;
    /** 每三角形所属簇 id */
    readonly triangleClusterIds: Uint32Array;
    /** 每三角形在簇内的局部序号（0..127） */
    readonly triangleTriIndices: Uint32Array;
    /** 每三角形材质槽（可选；用于与解析结果对照） */
    readonly triangleMaterialIds?: Uint32Array;
    /** 每三角形顶点 UV（可选：6 float/三角形，按顶点顺序，仅用于对照） */
    readonly triangleUvs?: Float32Array;
}

/** CPU 软光栅：写入 r32uint visibility buffer（深度测试 less；不做背面剔除；w<=eps 的三角形跳过）。 */
export function rasterizeVisibilityReference(
    scene: VisReferenceScene,
    width: number,
    height: number,
    viewProj: ArrayLike<number>,
): Uint32Array
{
    const w = Math.max(1, Math.floor(width));
    const h = Math.max(1, Math.floor(height));
    const vis = new Uint32Array(w * h);
    const depth = new Float32Array(w * h).fill(Infinity);
    const triCount = scene.indices.length / 3;
    const vertCount = scene.positions.length / 3;
    const projected = new Float32Array(vertCount * 3);
    const projectedOk = new Uint8Array(vertCount);

    for (let v = 0; v < vertCount; v++)
    {
        const p = projectPoint(viewProj, [scene.positions[v * 3], scene.positions[v * 3 + 1], scene.positions[v * 3 + 2]]);

        if (p)
        {
            projected[v * 3] = (p[0] * 0.5 + 0.5) * w;
            projected[v * 3 + 1] = (0.5 - p[1] * 0.5) * h;
            projected[v * 3 + 2] = p[2];
            projectedOk[v] = 1;
        }
    }

    for (let t = 0; t < triCount; t++)
    {
        const i0 = scene.indices[t * 3];
        const i1 = scene.indices[t * 3 + 1];
        const i2 = scene.indices[t * 3 + 2];

        if (!projectedOk[i0] || !projectedOk[i1] || !projectedOk[i2]) continue;
        const x0 = projected[i0 * 3];
        const y0 = projected[i0 * 3 + 1];
        const z0 = projected[i0 * 3 + 2];
        const x1 = projected[i1 * 3];
        const y1 = projected[i1 * 3 + 1];
        const z1 = projected[i1 * 3 + 2];
        const x2 = projected[i2 * 3];
        const y2 = projected[i2 * 3 + 1];
        const z2 = projected[i2 * 3 + 2];
        const denom = (y1 - y2) * (x0 - x2) + (x2 - x1) * (y0 - y2);

        if (Math.abs(denom) < 1e-12) continue;
        const minX = Math.max(0, Math.floor(Math.min(x0, x1, x2)));
        const maxX = Math.min(w - 1, Math.ceil(Math.max(x0, x1, x2)));
        const minY = Math.max(0, Math.floor(Math.min(y0, y1, y2)));
        const maxY = Math.min(h - 1, Math.ceil(Math.max(y0, y1, y2)));
        const visId = encodeVisId(scene.triangleClusterIds[t], scene.triangleTriIndices[t]);

        if (visId === 0) continue;
        for (let py = minY; py <= maxY; py++)
        {
            const cy = py + 0.5;

            for (let px = minX; px <= maxX; px++)
            {
                const cx = px + 0.5;
                const b0 = ((y1 - y2) * (cx - x2) + (x2 - x1) * (cy - y2)) / denom;
                const b1 = ((y2 - y0) * (cx - x2) + (x0 - x2) * (cy - y2)) / denom;
                const b2 = 1 - b0 - b1;

                if (b0 < -1e-6 || b1 < -1e-6 || b2 < -1e-6) continue;
                const z = b0 * z0 + b1 * z1 + b2 * z2;

                if (!(z >= 0 && z <= 1)) continue;
                const idx = py * w + px;

                if (z < depth[idx])
                {
                    depth[idx] = z;
                    vis[idx] = visId;
                }
            }
        }
    }

    return vis;
}

/** 解析属性对比结果（CPU 参考 vs GPU 回读）。 */

export interface VisResolvedComparison
{
    readonly pass: boolean;
    readonly comparedPixels: number;
    readonly mismatchPixels: number;
    readonly zeroMismatchPixels: number;
    readonly maxAbsDiff: readonly number[];
    readonly maxAbsDiffOverall: number;
}

/** 逐像素对比解析属性（默认容差 1e-4；0 像素要求精确为 0）。 */
export function compareResolvedAttributes(
    cpu: Float32Array,
    gpu: Float32Array,
    paddedWidth: number,
    paddedHeight: number,
    tolerance = 1e-4,
): VisResolvedComparison
{
    const channels = VIS_RESOLVED_FLOATS_PER_PIXEL;
    const maxAbsDiff = new Array<number>(channels).fill(0);
    let mismatchPixels = 0;
    let zeroMismatchPixels = 0;
    let comparedPixels = 0;

    if (cpu.length !== gpu.length) throw new Error(`解析属性长度不一致：cpu=${cpu.length} gpu=${gpu.length}`);
    const pixelCount = paddedWidth * paddedHeight;

    for (let p = 0; p < pixelCount; p++)
    {
        const off = p * channels;
        let cpuZero = true;
        let diff = 0;

        for (let c = 0; c < channels; c++)
        {
            if (cpu[off + c] !== 0) cpuZero = false;
            const d = Math.abs(cpu[off + c] - gpu[off + c]);

            if (d > maxAbsDiff[c]) maxAbsDiff[c] = d;
            if (d > diff) diff = d;
        }
        if (cpuZero)
        {
            // 空/边界清零像素（CPU 全 0）：GPU 也必须全 0（精确）
            for (let c = 0; c < channels; c++)
            {
                if (gpu[off + c] !== 0)
                {
                    zeroMismatchPixels++;
                    break;
                }
            }
            continue;
        }
        comparedPixels++;
        if (diff > tolerance) mismatchPixels++;
    }

    const maxAbsDiffOverall = Math.max(...maxAbsDiff);

    return {
        pass: mismatchPixels === 0 && zeroMismatchPixels === 0,
        comparedPixels,
        mismatchPixels,
        zeroMismatchPixels,
        maxAbsDiff,
        maxAbsDiffOverall,
    };
}
