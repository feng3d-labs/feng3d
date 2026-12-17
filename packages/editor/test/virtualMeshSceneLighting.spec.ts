/**
 * #1062 Phase C：场景光照/阴影提取与默认共享 PBR 材质单测。
 */
import { describe, expect, it } from 'vitest';
import {
    logicOrThrow,
    mat4GetRotation,
    mat4Identity,
    mat4SetRotation,
    mat4TransformVector3,
    type DirectionalLight,
    type Object3D,
    type Scene,
} from 'feng3d';
import {
    extractVirtualMeshSceneLighting,
    getDefaultEditorVirtualMeshMaterial,
    getDefaultEditorVirtualMeshTextureCount,
    resolveEditorVirtualMeshLighting,
    transformLightDirectionToLocal,
} from '../src/feng3d/virtualMeshSceneLighting';

function createSceneWithLight(shadowType: number | undefined, rotation = { x: 0.7, y: -0.5, z: 0.2 })
{
    const light = {
        __type__: 'DirectionalLight',
        ...(shadowType !== undefined ? { shadowType } : {}),
        color: { r: 1, g: 0.5, b: 0.25 },
        intensity: 2.5,
    } as unknown as DirectionalLight;
    const root: Object3D = {
        __type__: 'Object3D',
        name: 'Root',
        components: [{
            __type__: 'Scene',
            background: { __type__: 'Color4', r: 0.1, g: 0.2, b: 0.3, a: 1 },
            ambientColor: { __type__: 'Color4', r: 0.4, g: 0.5, b: 0.6, a: 1 },
        }],
        children: [{
            __type__: 'Object3D',
            name: 'Sun',
            position: { x: 0, y: 3, z: 0 },
            rotation,
            components: [light],
        }],
    };

    logicOrThrow(root);
    const scene = logicOrThrow(root).getComponent<Scene>('Scene')!;

    return { root, scene, light, sceneRoot: root };
}

function length3(v: readonly [number, number, number]): number
{
    return Math.sqrt(v[0] * v[0] + v[1] * v[1] + v[2] * v[2]);
}

describe('场景光照/阴影统一提取（#1062 Phase C）', () =>
{
    it('空场景回退默认光照；方向光方向取反（表面指向光源）并读取颜色/强度/环境色/阴影', () =>
    {
        const empty = extractVirtualMeshSceneLighting(null);

        expect(empty.hasDirectionalLight).toBe(false);
        expect(empty.lightDirectionWorld).toEqual([0, 1, 0]);
        expect(empty.shadowsEnabled).toBe(false);

        const { scene, light } = createSceneWithLight(1);
        const snap = extractVirtualMeshSceneLighting(scene);
        const emission = logicOrThrow(light).direction;
        const expectedDir = [-emission.x, -emission.y, -emission.z];
        const expectedLen = Math.sqrt(expectedDir[0] ** 2 + expectedDir[1] ** 2 + expectedDir[2] ** 2);

        expect(snap.hasDirectionalLight).toBe(true);
        expect(snap.shadowsEnabled).toBe(true);
        expect(snap.lightColor).toEqual([1, 0.5, 0.25]);
        expect(snap.lightIntensity).toBe(2.5);
        expect(snap.ambientColor).toEqual([0.4, 0.5, 0.6]);
        expect(snap.lightDirectionWorld[0]).toBeCloseTo(expectedDir[0] / expectedLen, 6);
        expect(snap.lightDirectionWorld[1]).toBeCloseTo(expectedDir[1] / expectedLen, 6);
        expect(snap.lightDirectionWorld[2]).toBeCloseTo(expectedDir[2] / expectedLen, 6);
        expect(length3(snap.lightDirectionWorld)).toBeCloseTo(1, 6);
    });

    it('阴影开关随 shadowType 变化（No_Shadows / 缺省关闭 / 硬阴影开启）', () =>
    {
        expect(extractVirtualMeshSceneLighting(createSceneWithLight(0).scene).shadowsEnabled).toBe(false);
        expect(extractVirtualMeshSceneLighting(createSceneWithLight(undefined).scene).shadowsEnabled).toBe(false);
        expect(extractVirtualMeshSceneLighting(createSceneWithLight(2).scene).shadowsEnabled).toBe(true);
    });

    it('世界光方向变换到组件局部空间：长度保持 1 且经组件旋转可还原世界方向；解析键随旋转变化', () =>
    {
        const worldDir: [number, number, number] = [0.2, 0.9, 0.3];
        const norm = length3(worldDir);
        const worldNorm: [number, number, number] = [worldDir[0] / norm, worldDir[1] / norm, worldDir[2] / norm];
        const identity = mat4Identity();
        const local = transformLightDirectionToLocal(worldNorm, identity);

        expect(local[0]).toBeCloseTo(worldNorm[0], 6);
        expect(local[1]).toBeCloseTo(worldNorm[1], 6);
        expect(local[2]).toBeCloseTo(worldNorm[2], 6);

        const component = mat4SetRotation(mat4Identity(), { x: 0.4, y: 1.1, z: -0.3 });
        const localRotated = transformLightDirectionToLocal(worldNorm, component);
        const back = mat4TransformVector3(component, {
            x: localRotated[0],
            y: localRotated[1],
            z: localRotated[2],
        });

        expect(length3(localRotated)).toBeCloseTo(1, 6);
        expect(back.x).toBeCloseTo(worldNorm[0], 5);
        expect(back.y).toBeCloseTo(worldNorm[1], 5);
        expect(back.z).toBeCloseTo(worldNorm[2], 5);

        const snap = extractVirtualMeshSceneLighting(createSceneWithLight(1).scene);
        const a = resolveEditorVirtualMeshLighting(snap, mat4Identity());
        const b = resolveEditorVirtualMeshLighting(snap, component);

        expect(a.key).not.toBe(b.key);
        expect(a.shadowsEnabled).toBe(true);
        expect(a.lighting.lightDirection).toEqual(snap.lightDirectionWorld as never);
        expect(a.lighting.lightIntensity).toBe(snap.lightIntensity);
        expect(a.lighting.ambientSkyColor).toEqual(snap.ambientColor);
        expect(a.lighting.ambientGroundColor[0]).toBeCloseTo(snap.ambientColor[0] * 0.35, 6);
        // 旋转矩阵读取不抛错（组件世界矩阵任意）
        const rot = mat4GetRotation(component);

        expect(Math.abs(rot.y)).toBeGreaterThan(0.1);
    });

    it('默认 PBR 材质单例共享（4 通道 1×1 纯色纹理 + 场景友好参数）', () =>
    {
        const a = getDefaultEditorVirtualMeshMaterial();
        const b = getDefaultEditorVirtualMeshMaterial();

        expect(a).toBe(b);
        expect(getDefaultEditorVirtualMeshTextureCount()).toBe(4);
        expect(Object.keys(a.textures).sort()).toEqual(['baseColor', 'emissive', 'normal', 'orm']);
        expect(a.textures.baseColor.descriptor?.format).toBe('rgba8unorm');
        expect(a.textures.baseColor.descriptor?.size).toEqual([1, 1, 1]);
        expect(a.metallicFactor).toBe(0);
        expect(a.roughnessFactor).toBeGreaterThan(0);
        expect(a.baseColorFactor?.[3]).toBe(1);
    });
});
