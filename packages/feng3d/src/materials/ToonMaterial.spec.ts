import { describe, expect, it } from 'vitest';

// 必须最先：在任何 @feng3d/webgpu 间接导入之前 stub 全局
import '../test/webgpu-stub';

import { logicOrThrow } from '@feng3d/reactivity';
import type { RenderObject } from '@feng3d/webgpu';
import './ToonMaterial';
import type { MaterialLogic } from './Material';
import {
    normalizeToonBands,
    normalizeToonThresholds,
    resolveToonUniforms,
    type ToonMaterial,
} from './ToonMaterial';

/**
 * ToonMaterial 的无 GPU 单测：uniform 归一化（含非法档位 / 阈值排序）、
 * 数据序列化、以及 beforeRender 写入的 pipeline / uniform。
 */
describe('ToonMaterial uniform 归一化', () =>
{
    it('缺省值：3 档、均分阈值、高光关闭、无边缘光', () =>
    {
        const u = resolveToonUniforms();

        expect(u.u_toonBands).toBe(3);
        expect(u.u_toonThreshold0).toBeCloseTo(1 / 3);
        expect(u.u_toonThreshold1).toBeCloseTo(2 / 3);
        expect(u.u_toonThreshold2).toBe(1);
        expect(u.u_specularMode).toBe(0);
        expect(u.u_rimStrength).toBe(0);
        expect(u.u_diffuse).toEqual({ __type__: 'Color4', r: 1, g: 1, b: 1, a: 1 });
    });

    it('档位数取整并夹到 2..4；非法值回落 3', () =>
    {
        expect(normalizeToonBands(undefined)).toBe(3);
        expect(normalizeToonBands(Number.NaN)).toBe(3);
        expect(normalizeToonBands(-1)).toBe(2);
        expect(normalizeToonBands(0)).toBe(2);
        expect(normalizeToonBands(2)).toBe(2);
        expect(normalizeToonBands(2.6)).toBe(3);
        expect(normalizeToonBands(9)).toBe(4);
    });

    it('阈值夹到 0..1 并升序排序；只有前 bands-1 个有效，其余置 1', () =>
    {
        expect(normalizeToonThresholds(4, [0.9, 0.2, 0.5])).toEqual([0.2, 0.5, 0.9]);
        expect(normalizeToonThresholds(4, [-1, 2, 0.5])).toEqual([0, 0.5, 1]);
        expect(normalizeToonThresholds(2, [0.8, 0.2, 0.1])).toEqual([0.8, 1, 1]);
        expect(normalizeToonThresholds(3, [undefined, undefined, undefined])).toEqual([1 / 3, 2 / 3, 1]);
        // NaN / undefined 用均分默认值补齐后仍保持升序
        expect(normalizeToonThresholds(4, [Number.NaN, 0.7, undefined])).toEqual([0.25, 0.7, 0.75]);
    });

    it('高光模式二值化、阈值与强度夹紧、颜色逐分量补默认', () =>
    {
        const u = resolveToonUniforms({
            u_specularMode: 0.7,
            u_specularThreshold: -3,
            u_rimStrength: -2,
            u_glossiness: -5,
            u_rimPower: 0,
            u_diffuse: { __type__: 'Color4', r: 0.2 },
        });

        expect(u.u_specularMode).toBe(1);
        expect(u.u_specularThreshold).toBe(0);
        expect(u.u_rimStrength).toBe(0);
        expect(u.u_glossiness).toBe(0);
        expect(u.u_rimPower).toBe(0.0001);
        expect(u.u_diffuse).toEqual({ __type__: 'Color4', r: 0.2, g: 1, b: 1, a: 1 });
    });

    it('材质是可 JSON 序列化的纯数据（字段原样保留）', () =>
    {
        const material: ToonMaterial = {
            __type__: 'ToonMaterial',
            uniforms: {
                u_toonBands: 4,
                u_toonThreshold0: 0.1,
                u_toonThreshold1: 0.6,
                u_specularMode: 1,
                u_rimStrength: 0.5,
            },
            depthWrite: false,
        };

        expect(JSON.parse(JSON.stringify(material))).toEqual(material);
    });
});

describe('ToonMaterialLogic', () =>
{
    /** 直接造一个 ToonMaterial 并取其 logic */
    function mount(extra?: Record<string, unknown>): MaterialLogic
    {
        return logicOrThrow({ __type__: 'ToonMaterial', ...extra } as unknown as ToonMaterial) as MaterialLogic;
    }

    /** beforeRender 后读 renderObject */
    function renderOf(l: MaterialLogic): RenderObject
    {
        const renderObject = {} as RenderObject;
        l.beforeRender(renderObject);

        return renderObject;
    }

    it('beforeRender 写入 toon 着色器、排序后的 uniform 与默认漫反射纹理绑定', () =>
    {
        const l = mount({ uniforms: { u_toonBands: 3, u_toonThreshold0: 0.9, u_toonThreshold1: 0.2 } });
        const ro = renderOf(l);
        const pipeline = ro.pipeline as unknown as { fragment: { wgsl: string } };
        const bindingResources = ro.bindingResources as unknown as {
            material_uniforms: { value: Record<string, unknown> };
            s_diffuse_texture: unknown;
            s_diffuse: unknown;
        };

        expect(pipeline.fragment.wgsl).toContain('struct ToonUniforms');
        expect(bindingResources.material_uniforms.value.u_toonBands).toBe(3);
        // 用户写了 [0.9, 0.2] → 归一化为升序 [0.2, 0.9]
        expect(bindingResources.material_uniforms.value.u_toonThreshold0).toBe(0.2);
        expect(bindingResources.material_uniforms.value.u_toonThreshold1).toBe(0.9);
        expect(bindingResources.s_diffuse_texture).toBeDefined();
        expect(bindingResources.s_diffuse).toBeDefined();
    });

    it('pipeline 默认为单面渲染并写入深度，可按数据字段关闭深度写入', () =>
    {
        const normal = renderOf(mount());
        const noDepth = renderOf(mount({ depthWrite: false }));

        expect((normal.pipeline?.primitive as { cullFace?: string }).cullFace).toBe('back');
        expect((normal.pipeline?.depthStencil as { depthWriteEnabled?: boolean }).depthWriteEnabled).toBe(true);
        expect((noDepth.pipeline?.depthStencil as { depthWriteEnabled?: boolean }).depthWriteEnabled).toBe(false);
    });

    it('isLoaded 在无声明式纹理时为 true', () =>
    {
        expect(mount().isLoaded).toBe(true);
    });
});
