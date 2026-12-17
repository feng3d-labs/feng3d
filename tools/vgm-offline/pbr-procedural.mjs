/**
 * 小型确定性程序化 PBR 贴图生成器（feng3d 原创，MIT）。
 *
 * 生成 baseColor / normal / orm / emissive 四个通道的 RGBA8 像素（size×size），
 * 无外部素材、无随机数依赖（hash/value-noise 确定性），用于离线 VTC1 打包、世界包示例与测试。
 */

function clamp01(v)
{
    return v < 0 ? 0 : v > 1 ? 1 : v;
}

function smoothstep(a, b, x)
{
    const t = clamp01((x - a) / (b - a));

    return t * t * (3 - 2 * t);
}

function hash2(x, y)
{
    let h = (x * 374761393 + y * 668265263) | 0;

    h = Math.imul(h ^ (h >>> 13), 1274126177);

    return ((h ^ (h >>> 16)) >>> 0) / 4294967295;
}

function valueNoise(x, y)
{
    const xi = Math.floor(x);
    const yi = Math.floor(y);
    const fx = x - xi;
    const fy = y - yi;
    const sx = fx * fx * (3 - 2 * fx);
    const sy = fy * fy * (3 - 2 * fy);
    const a = hash2(xi, yi);
    const b = hash2(xi + 1, yi);
    const c = hash2(xi, yi + 1);
    const d = hash2(xi + 1, yi + 1);

    return a + (b - a) * sx + (c - a) * sy + (a - b - c + d) * sx * sy;
}

/** 程序化墙面高度场（4x4 错缝砖 + 噪声）；返回 0..1。 */
export function heightAt(u, v)
{
    const rows = 4;
    const cols = 4;
    const row = Math.floor(v * rows);
    const vv = v * rows - row;
    let uu = u * cols + (row % 2 ? 0.5 : 0);
    const tileCol = Math.floor(uu);

    uu -= tileCol;
    const edge = Math.min(uu, 1 - uu, vv, 1 - vv);
    const bevel = smoothstep(0.02, 0.16, edge);
    const tileVar = hash2(tileCol, row);
    const grain = valueNoise(u * 24 + tileCol * 3.1, v * 24 + row * 5.7) * 0.12;

    return clamp01(bevel * (0.72 + 0.16 * tileVar) + grain * bevel + 0.04);
}

/**
 * 分辨率自适应的额外细节倍频（1K/2K 程序化贴图专用；size≤128 时为 0，与 Phase B 输出逐字节一致）。
 * @param {number} size
 * @returns {number}
 */
function detailOctaves(size)
{
    if (!(size > 128)) return 0;

    return Math.max(0, Math.min(4, Math.floor(Math.log2(size / 128) + 0.0001)));
}

function heightAtSize(u, v, detail)
{
    let h = heightAt(u, v);

    if (detail <= 0) return h;
    // 细颗粒/微凹凸：每倍频频率 ×2，振幅 ×0.55（只作用于 >128 分辨率）
    for (let o = 0; o < detail; o++)
    {
        const freq = 48 * Math.pow(2, o);
        const amp = 0.045 * Math.pow(0.55, o);

        h += (valueNoise(u * freq + o * 7.3, v * freq + o * 11.7) - 0.5) * amp;
    }

    return clamp01(h);
}

function grainDetail(u, v, detail)
{
    if (detail <= 0) return valueNoise(u * 24, v * 24);
    let g = valueNoise(u * 24, v * 24);
    let total = 1;

    for (let o = 0; o < detail; o++)
    {
        const freq = 48 * Math.pow(2, o);
        const f = 0.55 * Math.pow(0.55, o);

        g += valueNoise(u * freq + o * 3.7, v * freq + o * 9.1) * f;
        total += f;
    }

    return g / total;
}

/**
 * 生成 PBR 贴图集（RGBA8）。
 * @param {number} size
 * @returns {{ baseColor: Uint8Array, normal: Uint8Array, orm: Uint8Array, emissive: Uint8Array }}
 */
export function generatePbrSet(size)
{
    const count = size * size;
    const baseColor = new Uint8Array(count * 4);
    const normal = new Uint8Array(count * 4);
    const orm = new Uint8Array(count * 4);
    const emissive = new Uint8Array(count * 4);
    const rows = 4;
    const cols = 4;
    const detail = detailOctaves(size);

    for (let y = 0; y < size; y++)
    {
        for (let x = 0; x < size; x++)
        {
            const u = (x + 0.5) / size;
            const v = (y + 0.5) / size;
            const idx = (y * size + x) * 4;
            const row = Math.floor(v * rows);
            const vv = v * rows - row;
            let uu = u * cols + (row % 2 ? 0.5 : 0);
            const tileCol = Math.floor(uu);

            uu -= tileCol;
            const edge = Math.min(uu, 1 - uu, vv, 1 - vv);
            const bevel = smoothstep(0.02, 0.16, edge);
            const tileVar = hash2(tileCol + 11, row + 7);
            const grain = grainDetail(u, v, detail);

            // baseColor（sRGB）：砖面色调变化 + 砂浆灰 + 颗粒
            const tileR = 0.52 + 0.28 * tileVar;
            const tileG = 0.28 + 0.18 * tileVar;
            const tileB = 0.18 + 0.10 * (1 - tileVar);
            const mortar = 0.22 + 0.08 * grain;
            const mixB = smoothstep(0.25, 0.65, bevel);

            baseColor[idx] = Math.round(clamp01(mortar * (1 - mixB) + (tileR + (grain - 0.5) * 0.10) * mixB) * 255);
            baseColor[idx + 1] = Math.round(clamp01(mortar * (1 - mixB) + (tileG + (grain - 0.5) * 0.08) * mixB) * 255);
            baseColor[idx + 2] = Math.round(clamp01(mortar * (1 - mixB) + (tileB + (grain - 0.5) * 0.06) * mixB) * 255);
            baseColor[idx + 3] = 255;

            // normal（切线空间）：由高度场差分得到（+x 右，+y 下）
            const hx0 = heightAtSize((x - 1 + 0.5) / size, v, detail);
            const hx1 = heightAtSize((x + 1 + 0.5) / size, v, detail);
            const hy0 = heightAtSize(u, (y - 1 + 0.5) / size, detail);
            const hy1 = heightAtSize(u, (y + 1 + 0.5) / size, detail);
            const strength = 4.2;
            let nx = -(hx1 - hx0) * strength;
            let ny = -(hy1 - hy0) * strength;
            let nz = 1;
            const nl = Math.hypot(nx, ny, nz);

            nx /= nl;
            ny /= nl;
            nz /= nl;
            normal[idx] = Math.round((nx * 0.5 + 0.5) * 255);
            normal[idx + 1] = Math.round((ny * 0.5 + 0.5) * 255);
            normal[idx + 2] = Math.round((nz * 0.5 + 0.5) * 255);
            normal[idx + 3] = 255;

            // orm：R=AO，G=roughness，B=metallic（嵌条/金属带）
            const ao = clamp01(0.45 + 0.55 * bevel * (0.8 + 0.2 * grain));
            const rough = clamp01(0.32 + 0.55 * (1 - bevel) + (grain - 0.5) * 0.12);
            const metalBand = Math.abs(vv - 0.5) < 0.07 && uu > 0.08 && uu < 0.92 ? 1 : 0;
            const metal = metalBand ? 0.85 : 0.02;

            orm[idx] = Math.round(ao * 255);
            orm[idx + 1] = Math.round(rough * 255);
            orm[idx + 2] = Math.round(metal * 255);
            orm[idx + 3] = 255;

            // emissive：沿砖缝的暖色微光 + 金属带高光
            const seamGlow = Math.pow(1 - bevel, 2.2) * 0.75;
            const pulse = 0.5 + 0.5 * Math.sin((u * 3 + v * 2) * Math.PI * 2);
            const glow = clamp01(seamGlow * (0.5 + 0.5 * pulse) + metalBand * 0.35);

            emissive[idx] = Math.round(glow * 255);
            emissive[idx + 1] = Math.round(glow * 0.62 * 255);
            emissive[idx + 2] = Math.round(glow * 0.22 * 255);
            emissive[idx + 3] = 255;
        }
    }

    return { baseColor, normal, orm, emissive };
}

export default { generatePbrSet, heightAt };
