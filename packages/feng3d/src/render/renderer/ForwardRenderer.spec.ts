import { describe, expect, it } from 'vitest';

import '../../test/webgpu-stub';

import { computed, logicOrThrow, reactive } from '@feng3d/reactivity';
import type { PerspectiveCamera } from '../../cameras/PerspectiveCamera';
import '../../cameras/PerspectiveCamera';
import type { MeshRenderer } from '../../core/MeshRenderer';
import '../../core/MeshRenderer';
import type { Object3D } from '../../core/Object3D';
import '../../core/Object3D';
import type { Scene } from '../../scene/Scene';
import '../../scene/Scene';
import '../../materials/ColorMaterial';
import '../../materials/SegmentMaterial';
import '../../primitives/CubeGeometry';
import '../../geometry/SegmentGeometry';
import { setEyeRelativeEnabled } from '../eyeRelativeRender';
import { FORWARD_BATCH_TRANSFORM_BINDING } from '../batch/ForwardBatch';
import { ForwardRenderer } from './ForwardRenderer';

/**
 * `ForwardRenderer.draw` 的 renderObject 组装（issue #100 的守卫）。
 *
 * `draw(scene, camera, viewport)` 返回按 (scene, camera) 缓存的 computed：
 * - 不透明对象先画、半透明后画（半透明已在 ScenePickCache 里按深度排序）；
 * - **稳态零分配**：computed 未失效时不重算，重复取 `.value` 拿到同一数组；
 * - 重算时不再用 `unblenditems.concat(blenditems)` 拼临时数组（issue #100 消除的分配点）。
 */
describe('ForwardRenderer.renderObjects 组装', () =>
{
    /** 造一棵「Scene 组件在根上 + 2 个不透明 + 1 个半透明（线段）」的树与一台相机 */
    function buildScene()
    {
        const opaqueA: Object3D = {
            __type__: 'Object3D',
            name: 'opaqueA',
            components: [{
                __type__: 'MeshRenderer',
                geometry: { __type__: 'CubeGeometry' },
                material: { __type__: 'ColorMaterial' },
            } as unknown as MeshRenderer],
        };
        const opaqueB: Object3D = {
            __type__: 'Object3D',
            name: 'opaqueB',
            components: [{
                __type__: 'MeshRenderer',
                geometry: { __type__: 'CubeGeometry' },
                material: { __type__: 'ColorMaterial' },
            } as unknown as MeshRenderer],
        };
        const transparent: Object3D = {
            __type__: 'Object3D',
            name: 'transparentLine',
            components: [{
                __type__: 'MeshRenderer',
                geometry: { __type__: 'SegmentGeometry' },
                material: { __type__: 'SegmentMaterial' },
            } as unknown as MeshRenderer],
        };
        const scene: Scene = { __type__: 'Scene' } as Scene;
        const root: Object3D = {
            __type__: 'Object3D',
            name: 'root',
            components: [scene],
            children: [opaqueA, opaqueB, transparent],
        };

        logicOrThrow(root);

        const camera = { __type__: 'PerspectiveCamera', aspect: 1 } as unknown as PerspectiveCamera;

        logicOrThrow({ __type__: 'Object3D', name: 'cam', position: { x: 0, y: 0, z: 10 }, components: [camera] } as Object3D);

        return { scene, camera, opaqueA, opaqueB, transparent, root };
    }

    /** 构造两个同几何对象；材质可传同一对象验证合批，也可传两个对象验证参数隔离。 */
    function buildBatchScene(
        materialA: { readonly __type__: 'ColorMaterial' } = { __type__: 'ColorMaterial' },
        materialB = materialA,
    )
    {
        const geometry = { __type__: 'CubeGeometry' } as const;
        const opaqueA: Object3D = {
            __type__: 'Object3D',
            name: 'opaqueA',
            position: { x: -1, y: 0, z: 0 },
            components: [{
                __type__: 'MeshRenderer',
                geometry,
                material: materialA,
            } as unknown as MeshRenderer],
        };
        const opaqueB: Object3D = {
            __type__: 'Object3D',
            name: 'opaqueB',
            position: { x: 1, y: 0, z: 0 },
            components: [{
                __type__: 'MeshRenderer',
                geometry,
                material: materialB,
            } as unknown as MeshRenderer],
        };
        const scene: Scene = { __type__: 'Scene' } as Scene;
        const root: Object3D = {
            __type__: 'Object3D',
            name: 'root',
            components: [scene],
            children: [opaqueA, opaqueB],
        };
        logicOrThrow(root);

        const camera = { __type__: 'PerspectiveCamera', aspect: 1 } as unknown as PerspectiveCamera;
        logicOrThrow({ __type__: 'Object3D', name: 'cam', position: { x: 0, y: 0, z: 10 }, components: [camera] } as Object3D);

        return { scene, camera, opaqueA, opaqueB };
    }

    /** 取某个可渲染对象的 renderObject 引用（用于判断顺序） */
    function renderObjectOf(object: Object3D)
    {
        return logicOrThrow(object.components![0] as MeshRenderer).renderObject.value;
    }

    it('不透明对象在前、半透明对象在后（顺序即绘制顺序）', () =>
    {
        const { scene, camera, opaqueA, opaqueB, transparent } = buildScene();
        const renderObjects = new ForwardRenderer().draw(scene, camera, computed(() => [800, 600] as const));
        const list = renderObjects.value;

        expect(list).toHaveLength(3);

        const opaqueSet = new Set([renderObjectOf(opaqueA), renderObjectOf(opaqueB)]);

        // 前两个必须是两个不透明对象，最后一个必须是半透明对象
        expect(opaqueSet.has(list[0])).toBe(true);
        expect(opaqueSet.has(list[1])).toBe(true);
        expect(list[2]).toBe(renderObjectOf(transparent));
    });

    it('稳态下重复取值返回同一个数组（computed 缓存，不重算）', () =>
    {
        const { scene, camera } = buildScene();
        const renderObjects = new ForwardRenderer().draw(scene, camera, computed(() => [800, 600] as const));

        const first = renderObjects.value;
        const second = renderObjects.value;

        expect(second).toBe(first);
    });

    it('同一 (scene, camera) 重复 draw 返回同一个 computed（下游依赖稳定）', () =>
    {
        const { scene, camera } = buildScene();
        const renderer = new ForwardRenderer();
        const viewport = computed(() => [800, 600] as const);

        expect(renderer.draw(scene, camera, viewport)).toBe(renderer.draw(scene, camera, viewport));
    });

    it('对象隐藏后重算，隐藏对象不再参与组装', () =>
    {
        const { scene, camera, opaqueA } = buildScene();
        const renderObjects = new ForwardRenderer().draw(scene, camera, computed(() => [800, 600] as const));

        expect(renderObjects.value).toHaveLength(3);

        reactive(opaqueA as { activeSelf: boolean }).activeSelf = false;

        expect(renderObjects.value).toHaveLength(2);
    });

    it('同材质同几何的多个不透明对象物化为一次实例化绘制', () =>
    {
        const { scene, camera } = buildBatchScene();
        const renderer = new ForwardRenderer();
        const renderObjects = renderer.draw(scene, camera, computed(() => [800, 600] as const)).value;

        expect(renderObjects).toHaveLength(1);
        expect(renderObjects[0].draw).toMatchObject({ instanceCount: 2 });
        expect(renderObjects[0].pipeline.vertex.wgsl).toContain('@builtin(instance_index) forwardBatchInstanceIndex');
        expect(renderer.getBatchStats(scene, camera)).toEqual({
            batchingEnabled: true,
            drawCalls: 1,
            instances: 2,
            batchCount: 1,
            instancedObjectCount: 2,
            inputObjects: 2,
            fallbackObjects: 0,
        });
        expect(renderer.getBatchStats(reactive(scene), reactive(camera))).not.toBeNull();

        renderer.clearBatchResources(scene);
        expect(renderer.getBatchStats(scene, camera)).toBeNull();
    });

    it('实例缓冲按对象位置写入模型矩阵，并在对象移动后更新', () =>
    {
        const { scene, camera, opaqueA } = buildBatchScene();
        const renderer = new ForwardRenderer();
        const renderObjects = renderer.draw(scene, camera, computed(() => [800, 600] as const));

        const binding = renderObjects.value[0].bindingResources?.[FORWARD_BATCH_TRANSFORM_BINDING] as {
            readonly bufferView?: Float32Array;
        };
        const data = binding.bufferView!;
        const initialRenderObject = renderObjects.value[0];

        expect([data[12], data[32 + 12]].sort((left, right) => left - right)).toEqual([-1, 1]);

        reactive(opaqueA.position as { x: number }).x = -3;
        const updated = renderObjects.value[0];
        const updatedBinding = updated.bindingResources?.[FORWARD_BATCH_TRANSFORM_BINDING] as {
            readonly bufferView?: Float32Array;
        };

        expect(updated).toBe(initialRenderObject);
        expect([updatedBinding.bufferView![12], updatedBinding.bufferView![32 + 12]].sort((left, right) => left - right))
            .toEqual([-3, 1]);
    });

    it('同一场景的两个相机使用独立实例缓冲，不互相覆盖眼相对矩阵', () =>
    {
        const { scene, camera: firstCamera } = buildBatchScene();
        const secondCamera = { __type__: 'PerspectiveCamera', aspect: 1 } as unknown as PerspectiveCamera;
        logicOrThrow({
            __type__: 'Object3D',
            name: 'secondCam',
            position: { x: 0, y: 0, z: 30 },
            components: [secondCamera],
        } as Object3D);
        const renderer = new ForwardRenderer();

        setEyeRelativeEnabled(true);
        try
        {
            const firstRenderObjects = renderer.draw(scene, firstCamera, computed(() => [800, 600] as const)).value;
            const firstBinding = firstRenderObjects[0].bindingResources?.[FORWARD_BATCH_TRANSFORM_BINDING] as {
                readonly bufferView?: Float32Array;
            };
            const firstData = firstBinding.bufferView!;

            const secondRenderObjects = renderer.draw(scene, secondCamera, computed(() => [800, 600] as const)).value;
            const secondBinding = secondRenderObjects[0].bindingResources?.[FORWARD_BATCH_TRANSFORM_BINDING] as {
                readonly bufferView?: Float32Array;
            };

            expect(firstRenderObjects[0]).not.toBe(secondRenderObjects[0]);
            expect(firstBinding).not.toBe(secondBinding);
            expect([firstData[12], firstData[44]].sort((left, right) => left - right)).toEqual([-1, 1]);
            expect([firstData[14], firstData[46]]).toEqual([-10, -10]);
            expect([secondBinding.bufferView![14], secondBinding.bufferView![46]]).toEqual([-30, -30]);
        }
        finally
        {
            setEyeRelativeEnabled(false);
        }
    });

    it('关闭合批后恢复逐对象绘制，再次开启可重新合批', () =>
    {
        const { scene, camera } = buildBatchScene();
        const renderer = new ForwardRenderer();
        const renderObjects = renderer.draw(scene, camera, computed(() => [800, 600] as const));

        expect(renderObjects.value).toHaveLength(1);

        renderer.batchingEnabled = false;
        expect(renderObjects.value).toHaveLength(2);
        expect(renderer.getBatchStats(scene, camera)).toMatchObject({
            batchingEnabled: false,
            drawCalls: 2,
            instances: 2,
            batchCount: 0,
            fallbackObjects: 2,
        });

        renderer.batchingEnabled = true;
        expect(renderObjects.value).toHaveLength(1);
        expect(renderObjects.value[0].draw).toMatchObject({ instanceCount: 2 });
    });

    it('材质参数使用不同材质对象时不跨对象合批', () =>
    {
        const firstMaterial = {
            __type__: 'ColorMaterial',
            uniforms: { u_diffuseInput: { __type__: 'Color4', r: 1, g: 0, b: 0, a: 1 } },
        } as const;
        const secondMaterial = {
            __type__: 'ColorMaterial',
            uniforms: { u_diffuseInput: { __type__: 'Color4', r: 0, g: 1, b: 0, a: 1 } },
        } as const;
        const { scene, camera } = buildBatchScene(firstMaterial, secondMaterial);
        const renderer = new ForwardRenderer();
        const renderObjects = renderer.draw(scene, camera, computed(() => [800, 600] as const)).value;

        expect(renderObjects).toHaveLength(2);
        expect(renderer.getBatchStats(scene, camera)).toMatchObject({
            drawCalls: 2,
            instances: 2,
            batchCount: 0,
            fallbackObjects: 2,
        });
    });

    it('材质参数差异在容差内跨材质对象合批，收紧容差后回退', () =>
    {
        const firstMaterial = {
            __type__: 'ColorMaterial',
            uniforms: { u_diffuseInput: { __type__: 'Color4', r: 1, g: 0, b: 0, a: 1 } },
        } as const;
        const secondMaterial = {
            __type__: 'ColorMaterial',
            uniforms: { u_diffuseInput: { __type__: 'Color4', r: 0.995, g: 0, b: 0, a: 1 } },
        } as const;
        const { scene, camera } = buildBatchScene(firstMaterial, secondMaterial);
        const renderer = new ForwardRenderer();
        renderer.materialParameterTolerance = 0.01;
        const renderObjects = renderer.draw(scene, camera, computed(() => [800, 600] as const));

        expect(renderObjects.value).toHaveLength(1);
        expect(renderObjects.value[0].draw).toMatchObject({ instanceCount: 2 });
        expect(renderer.getBatchStats(scene, camera)).toMatchObject({
            drawCalls: 1,
            instances: 2,
            batchCount: 1,
            fallbackObjects: 0,
        });

        renderer.materialParameterTolerance = 0;
        expect(renderObjects.value).toHaveLength(2);
        expect(renderer.getBatchStats(scene, camera)).toMatchObject({
            drawCalls: 2,
            instances: 2,
            batchCount: 0,
            fallbackObjects: 2,
        });
    });

    it('同材质但几何身份不同时不跨对象合批', () =>
    {
        const material = { __type__: 'ColorMaterial' } as const;
        const firstGeometry = { __type__: 'CubeGeometry' } as const;
        const secondGeometry = { __type__: 'CubeGeometry', width: 2 } as const;
        const scene: Scene = { __type__: 'Scene' } as Scene;
        logicOrThrow({
            __type__: 'Object3D',
            name: 'root',
            components: [scene],
            children: [{
                __type__: 'Object3D',
                name: 'first',
                position: { x: -1, y: 0, z: 0 },
                components: [{ __type__: 'MeshRenderer', geometry: firstGeometry, material } as unknown as MeshRenderer],
            }, {
                __type__: 'Object3D',
                name: 'second',
                position: { x: 1, y: 0, z: 0 },
                components: [{ __type__: 'MeshRenderer', geometry: secondGeometry, material } as unknown as MeshRenderer],
            }],
        } as Object3D);
        const camera = { __type__: 'PerspectiveCamera', aspect: 1 } as unknown as PerspectiveCamera;
        logicOrThrow({ __type__: 'Object3D', name: 'cam', position: { x: 0, y: 0, z: 10 }, components: [camera] } as Object3D);

        const renderer = new ForwardRenderer();
        const renderObjects = renderer.draw(scene, camera, computed(() => [800, 600] as const)).value;

        expect(renderObjects).toHaveLength(2);
        expect(renderer.getBatchStats(scene, camera)).toMatchObject({
            drawCalls: 2,
            instances: 2,
            batchCount: 0,
            fallbackObjects: 2,
        });
    });

    it('对象数超过初始容量时扩容并保持单次实例化绘制', () =>
    {
        const geometry = { __type__: 'CubeGeometry' } as const;
        const material = { __type__: 'ColorMaterial' } as const;
        const cubes: Object3D[] = [];
        for (let i = 0; i < 65; i++)
        {
            cubes.push({
                __type__: 'Object3D',
                name: `cube${i}`,
                position: { x: i % 9, y: Math.floor(i / 9), z: 0 },
                components: [{
                    __type__: 'MeshRenderer',
                    geometry,
                    material,
                } as unknown as MeshRenderer],
            });
        }
        const scene: Scene = { __type__: 'Scene' } as Scene;
        logicOrThrow({
            __type__: 'Object3D',
            name: 'root',
            components: [scene],
            children: cubes,
        } as Object3D);
        const camera = { __type__: 'PerspectiveCamera', aspect: 1 } as unknown as PerspectiveCamera;
        logicOrThrow({ __type__: 'Object3D', name: 'cam', position: { x: 0, y: 0, z: 20 }, components: [camera] } as Object3D);

        const renderer = new ForwardRenderer();
        const renderObjects = renderer.draw(scene, camera, computed(() => [800, 600] as const)).value;
        const binding = renderObjects[0].bindingResources?.[FORWARD_BATCH_TRANSFORM_BINDING] as {
            readonly bufferView?: Float32Array;
        };

        expect(renderObjects).toHaveLength(1);
        expect(renderObjects[0].draw).toMatchObject({ instanceCount: 65 });
        expect(binding.bufferView).toHaveLength(128 * 32);
        expect(renderer.getBatchStats(scene, camera)).toMatchObject({
            drawCalls: 1,
            instances: 65,
            instancedObjectCount: 65,
        });
    });
});
