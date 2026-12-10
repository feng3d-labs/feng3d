import { describe, expect, it } from 'vitest';

import '../test/webgpu-stub';

import { logicOrThrow, reactive } from '@feng3d/reactivity';
import type { RenderObject } from '@feng3d/webgpu';
import './WaterMaterial';
import type { MaterialLogic } from './Material';
import type { WaterMaterial, WaterUniforms } from './WaterMaterial';

/**
 * WaterMaterialLogic 的 uniform 解析 / 序列化 / 响应式行为（离线，不需要 GPU）。
 *
 * 覆盖三件最容易静默出错的事：
 * 1. **缺字段**会让 GPU 侧读到 0（黑水面），所以默认值必须逐字段补齐；
 * 2. 示例面板会直接改 `uniforms` 里的波速 / 振幅 / 时间，写入后必须被 beforeRender 看到；
 * 3. 水面参数是纯数据，必须能 JSON 往返（场景保存 / 恢复）。
 */
describe('WaterMaterialLogic', () =>
{
    function mount(material: Record<string, unknown>): MaterialLogic
    {
        const mat = { __type__: 'WaterMaterial', ...material } as unknown as WaterMaterial;

        return logicOrThrow(mat) as MaterialLogic;
    }

    function uniformsOf(l: MaterialLogic): Required<WaterUniforms>
    {
        const renderObject = {} as RenderObject;

        l.beforeRender(renderObject);

        const bindingResources = renderObject.bindingResources as unknown as Record<string, { value: Required<WaterUniforms> }>;

        return bindingResources.material_uniforms.value;
    }

    it('未声明 uniforms 时逐字段补齐默认值（缺字段会让 GPU 侧恒为 0）', () =>
    {
        const uniforms = uniformsOf(mount({}));

        expect(uniforms.u_shallowColor).toEqual({ __type__: 'Color4', r: 0.18, g: 0.52, b: 0.56, a: 1 });
        expect(uniforms.u_deepColor).toEqual({ __type__: 'Color4', r: 0.015, g: 0.075, b: 0.16, a: 1 });
        expect(uniforms.u_skyColor).toEqual({ __type__: 'Color4', r: 0.2, g: 0.42, b: 0.8, a: 1 });
        expect(uniforms.u_waveDirection).toEqual({ __type__: 'Vector2', x: 1, y: 0.25 });
        expect(uniforms.u_waveTime).toBe(0);
        expect(uniforms.u_waveSpeed).toBe(1.4);
        expect(uniforms.u_waveAmplitude).toBe(0.35);
    });

    it('只声明部分字段时，缺失项仍补默认值（不能整块覆盖）', () =>
    {
        const uniforms = uniformsOf(mount({
            uniforms: {
                u_waveSpeed: 3,
                u_shallowColor: { __type__: 'Color4', r: 0.1, g: 0.2, b: 0.3, a: 1 },
            },
        }));

        expect(uniforms.u_waveSpeed).toBe(3);
        expect(uniforms.u_shallowColor).toEqual({ __type__: 'Color4', r: 0.1, g: 0.2, b: 0.3, a: 1 });
        // 未声明的项仍取默认
        expect(uniforms.u_waveAmplitude).toBe(0.35);
        expect(uniforms.u_waveLength).toBe(7);
    });

    it('修改波速 / 振幅 / 时间后 beforeRender 反映新值（示例面板的写入路径）', () =>
    {
        const material = {
            __type__: 'WaterMaterial',
            uniforms: { u_waveTime: 0, u_waveSpeed: 1, u_waveAmplitude: 0.2 },
        } as unknown as WaterMaterial;
        const l = logicOrThrow(material) as MaterialLogic;
        const userUniforms = (material as unknown as { uniforms: { u_waveTime: number; u_waveSpeed: number; u_waveAmplitude: number } }).uniforms;

        expect(uniformsOf(l).u_waveTime).toBe(0);

        reactive(userUniforms).u_waveTime = 2.5;
        reactive(userUniforms).u_waveSpeed = 4;
        reactive(userUniforms).u_waveAmplitude = 0.9;

        const updated = uniformsOf(l);

        expect(updated.u_waveTime).toBe(2.5);
        expect(updated.u_waveSpeed).toBe(4);
        expect(updated.u_waveAmplitude).toBe(0.9);
    });

    it('修改颜色分量（嵌套纯数据）后 beforeRender 反映新值', () =>
    {
        const color = { __type__: 'Color4' as const, r: 0.1, g: 0.2, b: 0.3, a: 1 };
        const material = {
            __type__: 'WaterMaterial',
            uniforms: { u_shallowColor: color },
        } as unknown as WaterMaterial;
        const l = logicOrThrow(material) as MaterialLogic;

        expect(uniformsOf(l).u_shallowColor.r).toBe(0.1);

        reactive(color).r = 0.8;

        expect(uniformsOf(l).u_shallowColor.r).toBe(0.8);
    });

    it('数据未变化时返回同一 uniforms 对象（computed 缓存，避免每帧无谓重算）', () =>
    {
        const l = mount({ uniforms: { u_waveTime: 1 } });
        const renderObject = {} as RenderObject;

        l.beforeRender(renderObject);
        const binding = renderObject.bindingResources?.material_uniforms as unknown as { value: unknown };
        const first = binding.value;

        l.beforeRender(renderObject);

        expect(binding.value).toBe(first);
    });

    it('序列化：材质字面量可 JSON 往返且恢复后仍按原值渲染', () =>
    {
        const material = {
            __type__: 'WaterMaterial',
            name: 'lake',
            depthWrite: true,
            uniforms: {
                u_shallowColor: { __type__: 'Color4', r: 0.11, g: 0.22, b: 0.33, a: 1 },
                u_waveDirection: { __type__: 'Vector2', x: 0, y: 1 },
                u_waveSpeed: 2.25,
                u_waveAmplitude: 0.75,
                u_waveLength: 12,
                u_sunDirection: { __type__: 'Vector3', x: 0, y: 1, z: 0 },
            },
        };
        const restored = JSON.parse(JSON.stringify(material)) as WaterMaterial;
        const uniforms = uniformsOf(logicOrThrow(restored) as MaterialLogic);

        expect(uniforms.u_shallowColor).toEqual({ __type__: 'Color4', r: 0.11, g: 0.22, b: 0.33, a: 1 });
        expect(uniforms.u_waveDirection).toEqual({ __type__: 'Vector2', x: 0, y: 1 });
        expect(uniforms.u_waveSpeed).toBe(2.25);
        expect(uniforms.u_waveAmplitude).toBe(0.75);
        expect(uniforms.u_waveLength).toBe(12);
        expect(uniforms.u_sunDirection).toEqual({ __type__: 'Vector3', x: 0, y: 1, z: 0 });
    });

    it('beforeRender 写入水面管线（顶点读 transform / 相机，片元读材质 uniform）', () =>
    {
        const l = mount({});
        const renderObject = {} as RenderObject;

        l.beforeRender(renderObject);

        const pipeline = renderObject.pipeline as unknown as { vertex: { wgsl: string }; fragment: { wgsl: string } };

        expect(pipeline.vertex.wgsl).toContain('transform.u_modelMatrix');
        expect(pipeline.vertex.wgsl).toContain('cameraUniforms.u_viewProjection');
        expect(pipeline.fragment.wgsl).toContain('struct WaterUniforms');
        expect(renderObject.bindingResources?.material_uniforms).toBeDefined();
    });

    it('默认不透明、面片拓扑（与基类一致）', () =>
    {
        const l = mount({});

        expect(l.isTransparent).toBe(false);
        expect(l.isPrimitivesTopology).toBe(true);
        expect(l.isLoaded).toBe(true);
    });
});
