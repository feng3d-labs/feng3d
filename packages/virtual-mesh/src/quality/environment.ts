/**
 * SkyBox 环境 cubemap / IBL 数据（M2 #1061 Phase C）。
 *
 * 提供：
 * - `createProceduralEnvironmentCube()`：由天空/地面/太阳参数确定性生成 6 面 cubemap（`rgba8unorm-srgb`，
 *   32×32×6，约 24 KiB），供 PBR 着色器以 `samplerCube` 做真实环境镜面反射/环境漫反射近似采样
 *   （替代 Phase B 仅按 R.y 混合半球色的解析近似）；
 * - 外部真实 cubemap（如 feng3d `SkyBox.s_skyboxTexture` 同源采集结果）可由运行时选项
 *   `environmentCube` 传入，与 `scene.ibl = true` 一起启用；
 * - `sampleEnvironmentDirection()` 纯函数给出与 GPU cubemap 约定（WebGPU/D3D 面顺序 +X,-X,+Y,-Y,+Z,-Z）
 *   一致的方向→颜色，供单测/离线预览使用。
 */
import type { Texture } from '@feng3d/webgpu';

/** 程序化 cubemap 缺省面尺寸 */
export const VM_ENV_CUBE_DEFAULT_SIZE = 32;

/** 程序化 cubemap 面尺寸上限（避免静态生成过大） */
export const VM_ENV_CUBE_MAX_SIZE = 256;

/** 程序化环境 cubemap 生成参数（缺省为柔和天光 + 地面 + 顶部太阳光斑） */
export interface ProceduralEnvironmentOptions
{
    /** 每面边长（像素，1..VM_ENV_CUBE_MAX_SIZE；缺省 32） */
    readonly size?: number;
    /** 天顶/天空颜色（线性 0..1；缺省 [0.42, 0.56, 0.78]） */
    readonly skyColor?: readonly [number, number, number];
    /** 地平线颜色（缺省 [0.72, 0.78, 0.86]） */
    readonly horizonColor?: readonly [number, number, number];
    /** 地面颜色（缺省 [0.10, 0.11, 0.13]） */
    readonly groundColor?: readonly [number, number, number];
    /** 太阳光斑颜色（缺省 [1.0, 0.92, 0.78]） */
    readonly sunColor?: readonly [number, number, number];
    /** 太阳方向（世界空间，表面指向太阳；缺省 [0, 1, 0]） */
    readonly sunDirection?: readonly [number, number, number];
    /** 太阳光斑锐度（cos 幂次；缺省 24） */
    readonly sunSharpness?: number;
    /** 太阳光斑强度（0 关闭；缺省 1.4） */
    readonly sunIntensity?: number;
}

const DEFAULT_ENV_SKY: readonly [number, number, number] = [0.42, 0.56, 0.78];
const DEFAULT_ENV_HORIZON: readonly [number, number, number] = [0.72, 0.78, 0.86];
const DEFAULT_ENV_GROUND: readonly [number, number, number] = [0.10, 0.11, 0.13];
const DEFAULT_ENV_SUN: readonly [number, number, number] = [1.0, 0.92, 0.78];

function normalizeDir(x: number, y: number, z: number): readonly [number, number, number]
{
    const len = Math.hypot(x, y, z);

    if (!(len > 1e-9)) return [0, 1, 0];

    return [x / len, y / len, z / len];
}

/**
 * 面索引 + UV → cubemap 方向（与 WebGPU cube map 约定一致：面顺序 +X,-X,+Y,-Y,+Z,-Z；
 * 纹理 v=0 在顶部）。
 */
export function environmentFaceDirection(face: number, u: number, v: number): readonly [number, number, number]
{
    const sc = u * 2 - 1;
    const tc = v * 2 - 1;
    const f = ((Math.floor(face) % 6) + 6) % 6;
    let x = 0;
    let y = 0;
    let z = 0;

    switch (f)
    {
        case 0: x = 1; y = -tc; z = -sc; break; // +X
        case 1: x = -1; y = -tc; z = sc; break; // -X
        case 2: x = sc; y = 1; z = tc; break; // +Y
        case 3: x = sc; y = -1; z = -tc; break; // -Y
        case 4: x = sc; y = -tc; z = 1; break; // +Z
        default: x = -sc; y = -tc; z = -1; break; // -Z
    }

    return normalizeDir(x, y, z);
}

/** 给定世界方向与生成参数，求程序化环境颜色（线性 0..1；CPU 参考与 GPU 生成共用） */
export function sampleProceduralEnvironment(
    direction: readonly [number, number, number],
    options: ProceduralEnvironmentOptions = {},
): readonly [number, number, number]
{
    const dir = normalizeDir(direction[0], direction[1], direction[2]);
    const sky = options.skyColor ?? DEFAULT_ENV_SKY;
    const horizon = options.horizonColor ?? DEFAULT_ENV_HORIZON;
    const ground = options.groundColor ?? DEFAULT_ENV_GROUND;
    const sunColor = options.sunColor ?? DEFAULT_ENV_SUN;
    const sunDir = normalizeDir(...(options.sunDirection ?? [0, 1, 0]));
    const sharpness = Number.isFinite(options.sunSharpness) ? Math.max(1, options.sunSharpness as number) : 24;
    const sunIntensity = Number.isFinite(options.sunIntensity) ? Math.max(0, options.sunIntensity as number) : 1.4;
    // 上半球：地平线→天顶渐变；下半球：地平线→地面渐变
    const up = Math.max(0, dir[1]);
    const down = Math.max(0, -dir[1]);
    const upT = Math.pow(up, 0.55);
    const downT = Math.min(1, Math.pow(down, 0.45));
    const base = [0, 0, 0] as [number, number, number];

    for (let i = 0; i < 3; i++)
    {
        const upper = horizon[i] * (1 - upT) + sky[i] * upT;

        base[i] = upper * (1 - downT) + ground[i] * downT;
    }
    const cosSun = Math.max(0, dir[0] * sunDir[0] + dir[1] * sunDir[1] + dir[2] * sunDir[2]);
    const sun = Math.pow(cosSun, sharpness) * sunIntensity + Math.pow(cosSun, 4) * sunIntensity * 0.15;

    return [
        Math.min(1, base[0] + sunColor[0] * sun),
        Math.min(1, base[1] + sunColor[1] * sun),
        Math.min(1, base[2] + sunColor[2] * sun),
    ];
}

/** 解析 cubemap 面尺寸（合法 1..MAX，非法回退缺省 32） */
export function resolveEnvironmentCubeSize(size: number | undefined): number
{
    if (size === undefined || !Number.isFinite(size)) return VM_ENV_CUBE_DEFAULT_SIZE;

    return Math.max(1, Math.min(VM_ENV_CUBE_MAX_SIZE, Math.floor(size)));
}

/**
 * 生成程序化环境 cubemap 纹理数据对象（6 面，`rgba8unorm-srgb`，无 mipmap）。
 *
 * 与 feng3d `SkyBox.s_skyboxTexture` 相同的数据形状（`Texture` + `dimension:'cube'`，view 绑定需
 * `dimension:'cube', arrayLayerCount:6`），可直接用于 PBR IBL 采样与主 pass 天空盒。
 */
export function createProceduralEnvironmentCube(options: ProceduralEnvironmentOptions = {}): Texture
{
    const size = resolveEnvironmentCubeSize(options.size);
    const rgba = new Uint8Array(size * size * 6 * 4);
    let cursor = 0;

    for (let face = 0; face < 6; face++)
    {
        for (let y = 0; y < size; y++)
        {
            const v = (y + 0.5) / size;

            for (let x = 0; x < size; x++)
            {
                const u = (x + 0.5) / size;
                const dir = environmentFaceDirection(face, u, v);
                const lin = sampleProceduralEnvironment(dir, options);
                // 线性色写入 srgb 纹理存储：按 sRGB OETF 编码（硬件采样时自动解码回线性）
                for (let c = 0; c < 3; c++)
                {
                    const v01 = Math.max(0, Math.min(1, lin[c]));
                    const srgb = v01 <= 0.0031308 ? v01 * 12.92 : 1.055 * Math.pow(v01, 1 / 2.4) - 0.055;

                    rgba[cursor++] = Math.max(0, Math.min(255, Math.round(srgb * 255)));
                }
                rgba[cursor++] = 255;
            }
        }
    }

    return {
        descriptor: {
            label: `VirtualMeshEnvironmentCube_${size}`,
            size: [size, size, 6],
            dimension: 'cube',
            format: 'rgba8unorm-srgb',
            generateMipmap: false,
        },
        sources: [{
            __type__: 'TextureDataSource',
            data: rgba,
            dataLayout: { width: size, height: size },
            size: [size, size, 6],
        }],
    };
}
