/**
 * 柏林噪声的纯数据 + 模块级函数实现（issue #603 批 E）。
 *
 * @see http://staffwww.itn.liu.se/~stegu/simplexnoise/simplexnoise.pdf
 * @see https://mrl.nyu.edu/~perlin/noise/
 */

/** 柏林噪声的只读数据（`p` 是种子展开后的 512 项排列表）。 */
export interface NoiseLike
{
    readonly __type__: 'Noise';
    readonly seed: number;
    readonly p: readonly number[];
}

/** 柏林噪声种子的可写侧形状。 */
export interface WritableNoiseLike
{
    __type__: 'Noise';
    seed: number;
    p: number[];
}

/** 柏林噪声对外的方法面（兼容原 `Noise` class）。 */
export interface NoiseApi
{
    perlin1(x: number): number;
    perlin2(x: number, y: number): number;
    perlin3(x: number, y: number, z: number): number;
    perlinN(...ps: number[]): number;
}

/** 柏林噪声兼容视图。`seed` 保留原 setter，写入时重建排列表。 */
export type Noise = NoiseLike & NoiseApi & { seed: number };

/**
 * 设置噪声种子并重建排列表。
 *
 * @param noise 可写噪声数据
 * @param seed 新种子
 */
export function noiseSetSeed(noise: WritableNoiseLike, seed: number): void
{
    noise.seed = seed;
    let value = seed;

    if (value > 0 && value < 1)
    {
        value *= 65536;
    }

    value = Math.floor(value);
    if (value < 256)
    {
        value |= value << 8;
    }

    for (let i = 0; i < 256; i++)
    {
        const v0 = i & 1
            ? permutation[i] ^ (value & 255)
            : permutation[i] ^ ((value >> 8) & 255);

        noise.p[i] = noise.p[i + 256] = v0;
    }
}

/**
 * 1D 经典柏林噪声。
 *
 * @param noise 噪声数据
 * @param x X 轴数值
 */
export function noisePerlin1(noise: NoiseLike, x: number): number
{
    const perm = noise.p;
    let X = Math.floor(x);

    x = x - X;
    X = X & 255;
    const gi00 = perm[X] % 2;
    const gi10 = perm[X + 1] % 2;
    const n00 = dot1(grad1[gi00], x);
    const n10 = dot1(grad1[gi10], x - 1);
    const u = fade(x);

    return mix(n00, n10, u);
}

/**
 * 2D 经典柏林噪声。
 *
 * @param noise 噪声数据
 * @param x X 轴数值
 * @param y Y 轴数值
 */
export function noisePerlin2(noise: NoiseLike, x: number, y: number): number
{
    const perm = noise.p;
    let X = Math.floor(x);
    let Y = Math.floor(y);

    x = x - X;
    y = y - Y;
    X = X & 255;
    Y = Y & 255;
    const gi00 = perm[X + perm[Y]] % 4;
    const gi10 = perm[X + 1 + perm[Y]] % 4;
    const gi01 = perm[X + perm[Y + 1]] % 4;
    const gi11 = perm[X + 1 + perm[Y + 1]] % 4;
    const n00 = dot2(grad2[gi00], x, y);
    const n10 = dot2(grad2[gi10], x - 1, y);
    const n01 = dot2(grad2[gi01], x, y - 1);
    const n11 = dot2(grad2[gi11], x - 1, y - 1);
    const u = fade(x);
    const v = fade(y);
    const nx0 = mix(n00, n10, u);
    const nx1 = mix(n01, n11, u);

    return mix(nx0, nx1, v);
}

/**
 * 3D 经典柏林噪声。
 *
 * @param noise 噪声数据
 * @param x X 轴数值
 * @param y Y 轴数值
 * @param z Z 轴数值
 */
export function noisePerlin3(noise: NoiseLike, x: number, y: number, z: number): number
{
    const perm = noise.p;
    let X = Math.floor(x);
    let Y = Math.floor(y);
    let Z = Math.floor(z);

    x = x - X;
    y = y - Y;
    z = z - Z;
    X = X & 255;
    Y = Y & 255;
    Z = Z & 255;
    const gi000 = perm[X + perm[Y + perm[Z]]] % 12;
    const gi100 = perm[X + 1 + perm[Y + perm[Z]]] % 12;
    const gi010 = perm[X + perm[Y + 1 + perm[Z]]] % 12;
    const gi110 = perm[X + 1 + perm[Y + 1 + perm[Z]]] % 12;
    const gi001 = perm[X + perm[Y + perm[Z + 1]]] % 12;
    const gi101 = perm[X + 1 + perm[Y + perm[Z + 1]]] % 12;
    const gi011 = perm[X + perm[Y + 1 + perm[Z + 1]]] % 12;
    const gi111 = perm[X + 1 + perm[Y + 1 + perm[Z + 1]]] % 12;
    const n000 = dot(grad3[gi000], x, y, z);
    const n100 = dot(grad3[gi100], x - 1, y, z);
    const n010 = dot(grad3[gi010], x, y - 1, z);
    const n110 = dot(grad3[gi110], x - 1, y - 1, z);
    const n001 = dot(grad3[gi001], x, y, z - 1);
    const n101 = dot(grad3[gi101], x - 1, y, z - 1);
    const n011 = dot(grad3[gi011], x, y - 1, z - 1);
    const n111 = dot(grad3[gi111], x - 1, y - 1, z - 1);
    const u = fade(x);
    const v = fade(y);
    const w = fade(z);
    const nx00 = mix(n000, n100, u);
    const nx01 = mix(n001, n101, u);
    const nx10 = mix(n010, n110, u);
    const nx11 = mix(n011, n111, u);
    const nxy0 = mix(nx00, nx10, v);
    const nxy1 = mix(nx01, nx11, v);

    return mix(nxy0, nxy1, w);
}

/**
 * N 维经典柏林噪声。
 *
 * @param noise 噪声数据
 * @param ps 每个轴的数值
 */
export function noisePerlinN(noise: NoiseLike, ...ps: number[]): number
{
    const perm = noise.p;
    const n = ps.length;
    const pp: number[] = [];
    const PS: number[] = [];
    const PF: number[] = [];

    for (let i = 0; i < n; i++)
    {
        let p = ps[i];
        let P = Math.floor(p);

        p = p - P;
        P = P & 255;
        pp[i] = p;
        PS[i] = P;
        PF[i] = fade(p);
    }

    const gradN = createGrad(n);
    const numEdge = gradN.length;
    const bits = getBits(n);
    const dns: number[] = [];

    for (let i = 0, len = bits.length; i < len; i++)
    {
        const bit = bits[i];
        let bitn = bit.length;
        let gi = 0;

        while (bitn > 0)
        {
            bitn--;
            gi = perm[PS[bitn] + bit[bitn] + gi];
        }
        const grad = gradN[gi % numEdge];

        bitn = bit.length;
        let dn = 0;

        while (bitn > 0)
        {
            bitn--;
            dn += grad[bitn] * (pp[bitn] - bit[bitn]);
        }
        dns[i] = dn;
    }

    for (let i = 0; i < n; i++)
    {
        for (let j = 0, len = dns.length; j < len; j += 2)
        {
            dns[j / 2] = mix(dns[j], dns[j + 1], PF[i]);
        }
        dns.length = dns.length >> 1;
    }

    return dns[0];
}

/**
 * 创建柏林噪声兼容对象。
 *
 * @param seed 随机种子
 */
export function noiseDefault(seed = 0): Noise
{
    const state: WritableNoiseLike = {
        __type__: 'Noise',
        seed: 0,
        p: new Array(512).fill(0),
    };
    noiseSetSeed(state, seed);

    const instance = {
        get __type__() { return state.__type__; },
        get seed() { return state.seed; },
        set seed(value: number) { noiseSetSeed(state, value); },
        get p() { return state.p; },
        perlin1(x: number) { return noisePerlin1(state, x); },
        perlin2(x: number, y: number) { return noisePerlin2(state, x, y); },
        perlin3(x: number, y: number, z: number) { return noisePerlin3(state, x, y, z); },
        perlinN(...ps: number[]) { return noisePerlinN(state, ...ps); },
    };

    return instance as Noise;
}

/**
 * 创建 N 维梯度表。
 *
 * @param n 维数
 */
export function createGrad(n: number): number[][]
{
    if (createGradCache[n]) return createGradCache[n];

    const gradBase = createGradBase(n - 1);
    let grad: number[][] = [];

    if (n > 1)
    {
        for (let i = n - 1; i >= 0; i--)
        {
            for (let j = 0; j < gradBase.length; j++)
            {
                const item = gradBase[j].concat();

                item.splice(i, 0, 0);
                grad.push(item);
            }
        }
    }
    else
    {
        grad = gradBase;
    }
    createGradCache[n] = grad;

    return grad;
}

const createGradCache: { [n: number]: number[][] } = {};

function createGradBase(n: number): number[][]
{
    if (n < 2)
    {
        return [
            [1], [-1],
        ];
    }
    const grad = createGradBase(n - 1);

    for (let i = 0, len = grad.length; i < len; i++)
    {
        const item = grad[i];

        grad[i] = item.concat(1);
        grad[i + len] = item.concat(-1);
    }

    return grad;
}

/**
 * 创建 N 维格子位向量表。
 *
 * @param n 维数
 */
export function getBits(n: number): number[][]
{
    if (getBitsCache[n]) return getBitsCache[n];

    if (n < 2)
    {
        return [
            [0], [1],
        ];
    }
    const bits = getBits(n - 1);

    for (let i = 0, len = bits.length; i < len; i++)
    {
        const item = bits[i];

        bits[i] = item.concat(0);
        bits[i + len] = item.concat(1);
    }
    getBitsCache[n] = bits;

    return bits;
}

const getBitsCache: { [n: number]: number[][] } = {};

const grad1 = [
    [1], [-1],
];
const grad2 = [
    [1, 0], [-1, 0],
    [0, 1], [0, -1],
];
const grad3 = [
    [1, 1, 0], [-1, 1, 0], [1, -1, 0], [-1, -1, 0],
    [1, 0, 1], [-1, 0, 1], [1, 0, -1], [-1, 0, -1],
    [0, 1, 1], [0, -1, 1], [0, 1, -1], [0, -1, -1]
];
const permutation = [
    151, 160, 137, 91, 90, 15,
    131, 13, 201, 95, 96, 53, 194, 233, 7, 225, 140, 36, 103, 30, 69, 142, 8, 99, 37, 240, 21, 10, 23,
    190, 6, 148, 247, 120, 234, 75, 0, 26, 197, 62, 94, 252, 219, 203, 117, 35, 11, 32, 57, 177, 33,
    88, 237, 149, 56, 87, 174, 20, 125, 136, 171, 168, 68, 175, 74, 165, 71, 134, 139, 48, 27, 166,
    77, 146, 158, 231, 83, 111, 229, 122, 60, 211, 133, 230, 220, 105, 92, 41, 55, 46, 245, 40, 244,
    102, 143, 54, 65, 25, 63, 161, 1, 216, 80, 73, 209, 76, 132, 187, 208, 89, 18, 169, 200, 196,
    135, 130, 116, 188, 159, 86, 164, 100, 109, 198, 173, 186, 3, 64, 52, 217, 226, 250, 124, 123,
    5, 202, 38, 147, 118, 126, 255, 82, 85, 212, 207, 206, 59, 227, 47, 16, 58, 17, 182, 189, 28, 42,
    223, 183, 170, 213, 119, 248, 152, 2, 44, 154, 163, 70, 221, 153, 101, 155, 167, 43, 172, 9,
    129, 22, 39, 253, 19, 98, 108, 110, 79, 113, 224, 232, 178, 185, 112, 104, 218, 246, 97, 228,
    251, 34, 242, 193, 238, 210, 144, 12, 191, 179, 162, 241, 81, 51, 145, 235, 249, 14, 239, 107,
    49, 192, 214, 31, 181, 199, 106, 157, 184, 84, 204, 176, 115, 121, 50, 45, 127, 4, 150, 254,
    138, 236, 205, 93, 222, 114, 67, 29, 24, 72, 243, 141, 128, 195, 78, 66, 215, 61, 156, 180
];

function dot(g: number[], x: number, y: number, z: number): number
{
    return g[0] * x + g[1] * y + g[2] * z;
}

function dot2(g: number[], x: number, y: number): number
{
    return g[0] * x + g[1] * y;
}

function dot1(g: number[], x: number): number
{
    return g[0] * x;
}

function mix(a: number, b: number, t: number): number
{
    return (1 - t) * a + t * b;
}

function fade(t: number): number
{
    return t * t * t * (t * (t * 6 - 15) + 10);
}

/** 默认噪声实例。 */
export const noise = noiseDefault();
