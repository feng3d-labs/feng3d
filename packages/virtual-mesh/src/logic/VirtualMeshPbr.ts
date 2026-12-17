/**
 * 虚拟几何最小 PBR 材质贴图数据（#1060 Phase B 示例用；feng3d 原创 MIT）。
 *
 * 将解码后的 VTC1 贴图（`Vtc1DecodedTexture`）包装为 @feng3d/webgpu 的 `Texture` 数据对象，
 * 供 `createVirtualMeshRuntime({ pbrMaterial })` 的 triplanar PBR 着色器绑定（sampler2D）。
 */
import type { Texture } from '@feng3d/webgpu';
import { VTC1_COLOR_SRGB, type Vtc1DecodedTexture } from '../format/vtc1';

/** PBR 材质四通道贴图（数据对象，按 VTC1 解码结果生成；缺省通道由调用方提供 1x1 回退） */
export interface VirtualMeshPbrTextures
{
    readonly baseColor: Texture;
    readonly normal: Texture;
    readonly orm: Texture;
    readonly emissive: Texture;
}

/** 最小 PBR 材质描述（与 `shaders/tsl/pbr.ts` 绑定布局对应） */
export interface VirtualMeshPbrMaterial
{
    readonly textures: VirtualMeshPbrTextures;
    readonly baseColorFactor?: readonly [number, number, number, number];
    readonly metallicFactor?: number;
    readonly roughnessFactor?: number;
    readonly emissiveStrength?: number;
}

/**
 * 将 VTC1 解码结果包装为 @feng3d/webgpu `Texture` 数据对象（rgba8unorm / rgba8unorm-srgb）。
 *
 * @param decoded `decodeVtc1` 输出
 * @param label 可选纹理标签
 */
export function createVtc1TextureData(decoded: Vtc1DecodedTexture, label?: string): Texture
{
    const width = decoded.width;
    const height = decoded.height;
    const format = decoded.colorSpace === VTC1_COLOR_SRGB ? 'rgba8unorm-srgb' : 'rgba8unorm';
    const data = new Uint8Array(decoded.rgba.byteLength);

    data.set(decoded.rgba);

    return {
        descriptor: {
            label: label ?? `Vtc1Texture_${width}x${height}`,
            size: [width, height, 1],
            format,
        },
        sources: [{
            __type__: 'TextureDataSource',
            data,
            dataLayout: { width, height },
            size: [width, height, 1],
        }],
    };
}
