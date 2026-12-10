import { describe, expect, it } from 'vitest';
import type { RenderObject } from '@feng3d/webgpu';
import { logic } from '@feng3d/reactivity';
import './StandardMaterial';
import { defaultTexture } from '../textures/createTexture';
import { setTextureForTest } from '../textures/TextureResource';
import type { MaterialLogic } from './Material';
import type { StandardMaterial } from './StandardMaterial';

/**
 * StandardMaterial 的 glTF PBR 纹理绑定回归。
 *
 * 采样器属于材质使用点：同一张图片在 A 材质用 repeat、在 B 材质用 clamp，
 * 不能因为 TextureResource 按 url 缓存而被合并。
 */
describe('StandardMaterial PBR 纹理采样器', () =>
{
    it('每个纹理槽位使用自己的 sampler 写入 bindingResources', () =>
    {
        setTextureForTest('pbr-diffuse.png', defaultTexture);
        setTextureForTest('pbr-metal-rough.png', defaultTexture);

        const diffuseSampler = {
            addressModeU: 'repeat' as const,
            addressModeV: 'clamp-to-edge' as const,
            magFilter: 'nearest' as const,
            minFilter: 'nearest' as const,
        };
        const metallicRoughnessSampler = {
            addressModeU: 'mirror-repeat' as const,
            addressModeV: 'mirror-repeat' as const,
            magFilter: 'linear' as const,
            minFilter: 'linear' as const,
        };
        const material: StandardMaterial = {
            __type__: 'StandardMaterial',
            pbr: true,
            s_diffuse: { __type__: 'Texture', url: 'pbr-diffuse.png' },
            s_metallicRoughness: { __type__: 'Texture', url: 'pbr-metal-rough.png' },
            samplers: {
                s_diffuse: diffuseSampler,
                s_metallicRoughness: metallicRoughnessSampler,
            },
        };
        const materialLogic = logic(material) as MaterialLogic;
        const renderObject = {} as RenderObject;

        materialLogic.beforeRender(renderObject);

        expect(renderObject.bindingResources?.s_diffuse).toEqual(diffuseSampler);
        expect(renderObject.bindingResources?.s_metallicRoughness).toEqual(metallicRoughnessSampler);
        expect(renderObject.bindingResources?.s_diffuse_texture).toBeDefined();
        expect(renderObject.bindingResources?.s_metallicRoughness_texture).toBeDefined();
        expect(materialLogic.isLoaded).toBe(true);
    });
});
