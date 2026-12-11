import { mat4Equals, mat4FromPosition, mat4FromTRS, mat4Invert, mat4SetPerspectiveFromFOV, Matrix4x4, Matrix4x4Like, Vector3Like } from '@feng3d/math';
import { computed, reactive, ref } from '@feng3d/reactivity';
import { describe, expect, it } from 'vitest';
import type { CameraUniforms } from '../cameras/Camera';
import { makeCameraAtOrigin, makeEyeRelative } from '../core/eyeRelative';
import {
    getEyeRelativeEnabled,
    makeEyeRelativeCameraUniforms,
    makeEyeRelativeLights,
    makeEyeRelativeShadowData,
    makeEyeRelativeTransformUniforms,
    setEyeRelativeEnabled,
} from './eyeRelativeRender';
import type { LightsUniform, ShadowDataUniform } from './renderer/ForwardRenderer';

/**
 * 眼相对渲染接入层的纯数据映射单测（issue #99）。
 *
 * `eyeRelativeRender.ts` 的职责是「把原 uniform 改成相机相对口径」，全部是纯函数、
 * 不碰 GPU；这里逐个固定四类上传边界（相机 / 阴影 / 光源 / 模型矩阵）的映射契约，
 * 并验证**原对象不被修改**（调用方仍要拿世界坐标做别的计算）。
 *
 * 屏幕空间的量化收益在 `core/eyeRelative.spec.ts` 的「f32 量化模拟」里验证。
 */

/** 纯函数层返回 `WritableMatrix4x4Like`，这里补上纯数据接口的 `__type__`。 */
function asMatrix4x4(matrix: Matrix4x4Like): Matrix4x4
{
    return { __type__: 'Matrix4x4', elements: Array.from(matrix.elements) };
}

/** 把 `Vector3Like | number[]` 统一成可比较的 `{x,y,z}`。 */
function xyz(value: Vector3Like | number[])
{
    return Array.isArray(value)
        ? { x: value[0], y: value[1], z: value[2] }
        : { x: value.x, y: value.y, z: value.z };
}

describe('眼相对渲染接入层（issue #99）', () =>
{
    const origin = { x: 1000, y: 2000, z: 3000 };

    it('相机 uniform：视图投影 / 视图矩阵右乘 T(origin)，相机位置归零，投影与 cameraMatrix 原样保留', () =>
    {
        const viewProjection = asMatrix4x4(mat4SetPerspectiveFromFOV(60, 1, 0.1, 1e6));
        const viewMatrix = asMatrix4x4(mat4FromTRS({ x: 1, y: 2, z: 3 }, { x: 0, y: 0, z: 0 }, { x: 1, y: 1, z: 1 }));
        const projection = asMatrix4x4(mat4SetPerspectiveFromFOV(45, 1, 0.1, 100));
        const cameraMatrix = asMatrix4x4(mat4FromPosition(origin.x, origin.y, origin.z));
        const cameraPos = { x: origin.x, y: origin.y, z: origin.z };
        const uniforms: CameraUniforms = {
            u_projectionMatrix: projection,
            u_viewProjection: viewProjection,
            u_viewMatrix: viewMatrix,
            u_cameraMatrix: cameraMatrix,
            u_cameraPos: cameraPos,
            u_skyBoxSize: 512,
        };

        const result = makeEyeRelativeCameraUniforms(uniforms, origin);

        expect(mat4Equals(result.u_viewProjection!, makeCameraAtOrigin(viewProjection, origin))).toBe(true);
        expect(mat4Equals(result.u_viewMatrix!, makeCameraAtOrigin(viewMatrix, origin))).toBe(true);
        expect(result.u_cameraPos).toEqual({ x: 0, y: 0, z: 0 });
        // 纯投影与 cameraMatrix 不参与眼相对（后者的消费方是 CPU 侧组件）
        expect(result.u_projectionMatrix).toBe(projection);
        expect(result.u_cameraMatrix).toBe(cameraMatrix);
        expect(result.u_skyBoxSize).toBe(512);
        // 原对象不被修改
        expect(uniforms.u_cameraPos).toEqual(cameraPos);
    });

    it('相机 uniform：缺省的视图矩阵保持 undefined（不能凭空造矩阵）', () =>
    {
        const uniforms: CameraUniforms = { u_cameraPos: { x: 1, y: 2, z: 3 } };
        const result = makeEyeRelativeCameraUniforms(uniforms, origin);

        expect(result.u_viewProjection).toBeUndefined();
        expect(result.u_viewMatrix).toBeUndefined();
        expect(result.u_cameraPos).toEqual({ x: 0, y: 0, z: 0 });
    });

    it('阴影 uniform：阴影 VP 右乘 T(origin)，光源位置减去原点，其余字段不变', () =>
    {
        const shadowVP = asMatrix4x4(mat4SetPerspectiveFromFOV(60, 1, 0.1, 100));
        const data: ShadowDataUniform = {
            u_shadowVP: shadowVP,
            u_lightPosition: [10, 20, 30],
            u_shadowCameraNear: 0.1,
            u_shadowCameraFar: 100,
            u_shadowBias: 0.001,
            u_shadowEnabled: 1,
            u_shadowType: 1,
            u_shadowMapSize: { x: 1024, y: 1024 },
            u_shadowRadius: 2,
        };

        const result = makeEyeRelativeShadowData(data, origin);

        expect(mat4Equals(result.u_shadowVP, makeCameraAtOrigin(shadowVP, origin))).toBe(true);
        expect(xyz(result.u_lightPosition)).toEqual({ x: 10 - origin.x, y: 20 - origin.y, z: 30 - origin.z });
        expect(result.u_shadowMapSize).toEqual({ x: 1024, y: 1024 });
        expect(result.u_shadowRadius).toBe(2);
        // 原对象不被修改
        expect(data.u_lightPosition).toEqual([10, 20, 30]);
    });

    it('光源 uniform：点光 / 聚光位置减去原点，方向光原样保留', () =>
    {
        const lights: LightsUniform = {
            u_directionalLight: { direction: [0, -1, 0], intensity: 1, color: [1, 1, 1], _pad0: 0 },
            u_pointLightCount: 1,
            _pad0: 0,
            _pad1: 0,
            _pad2: 0,
            u_pointLights: [{ position: [100, 0, 0], range: 10, color: [1, 1, 1], intensity: 1 }],
            u_spotLight: {
                position: [-5, 0, 0],
                range: 10,
                color: [1, 1, 1],
                intensity: 1,
                direction: [0, 0, -1],
                coneCos: 0.9,
                penumbraCos: 0.8,
                _pad1: 0,
            },
        };

        const result = makeEyeRelativeLights(lights, origin);

        expect(result.u_directionalLight).toEqual(lights.u_directionalLight);
        expect(xyz(result.u_pointLights[0].position)).toEqual({ x: 100 - origin.x, y: -origin.y, z: -origin.z });
        expect(xyz(result.u_spotLight.position)).toEqual({ x: -5 - origin.x, y: -origin.y, z: -origin.z });
        // 原数组不被就地修改
        expect(lights.u_pointLights[0].position).toEqual([100, 0, 0]);
        expect(lights.u_spotLight.position).toEqual([-5, 0, 0]);
    });

    it('模型矩阵：u_modelMatrix 眼相对化，u_ITModelMatrix 保持原值且为副本', () =>
    {
        const local2world = asMatrix4x4(mat4FromTRS(
            { x: 1200, y: 2100, z: 2900 },
            { x: 0.1, y: 0.2, z: 0.3 },
            { x: 2, y: 2, z: 2 },
        ));
        const ITlocal2world = asMatrix4x4(mat4Invert(local2world));

        const result = makeEyeRelativeTransformUniforms(local2world, ITlocal2world, origin);

        expect(mat4Equals(result.u_modelMatrix!, makeEyeRelative(local2world, origin))).toBe(true);
        expect(mat4Equals(result.u_ITModelMatrix!, ITlocal2world)).toBe(true);
        // 法线矩阵不参与眼相对，但也必须是副本而不是共享引用
        expect(result.u_ITModelMatrix).not.toBe(ITlocal2world);
        // 原对象不被修改
        expect(local2world.elements[12]).toBe(1200);
    });

    it('运行期开关默认关闭，可显式开启 / 关闭', () =>
    {
        setEyeRelativeEnabled(false);

        try
        {
            expect(getEyeRelativeEnabled()).toBe(false);

            setEyeRelativeEnabled(true);
            expect(getEyeRelativeEnabled()).toBe(true);
        }
        finally
        {
            setEyeRelativeEnabled(false);
        }
    });

    it('共享光源 wrapper 从 computed 切到眼相对对象时不得写回只读 computed（运行期开关回归）', () =>
    {
        // ForwardRenderer 在关闭时把 lightsUniform（computed）直接存进共享 wrapper；
        // 开启时产出的却是普通对象。响应式 set 对「旧值是 ref、新值不是 ref」会走
        // `oldValue.value = value`，写到只读的 Computed 上抛 TypeError——这正是示例页
        // 运行期由「关闭」切到「开启」时崩溃的根因。这里固定住修复所依赖的两种写法差异。
        const lights: LightsUniform = {
            u_directionalLight: { direction: [0, -1, 0], intensity: 1, color: [1, 1, 1], _pad0: 0 },
            u_pointLightCount: 0,
            _pad0: 0,
            _pad1: 0,
            _pad2: 0,
            u_pointLights: [],
            u_spotLight: {
                position: [0, 0, 0], range: 0, color: [0, 0, 0], intensity: 0,
                direction: [0, 0, 0], coneCos: 0, penumbraCos: 0, _pad1: 0,
            },
        };
        const lightsUniform = computed(() => lights);
        const wrapper = reactive<{ value: unknown }>({ value: lightsUniform as unknown });
        const relativeLights = makeEyeRelativeLights(lights, { x: 1, y: 0, z: 0 });

        // 直接存普通对象：会写回 computed.value，抛错
        expect(() => { wrapper.value = relativeLights; }).toThrow();
        // 修复后的写法：用 ref 包裹，两侧都是 ref，set 直接替换 wrapper 的值
        expect(() => { wrapper.value = ref(relativeLights); }).not.toThrow();
        expect(wrapper.value).toEqual(relativeLights);
        // 再切回关闭模式（ref → computed）也不应抛错，且读回的是原始数据
        expect(() => { wrapper.value = lightsUniform; }).not.toThrow();
        expect(wrapper.value).toBe(lights);
    });
});
