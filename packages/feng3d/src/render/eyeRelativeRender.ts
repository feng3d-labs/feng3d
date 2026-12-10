import { mat4Copy, Matrix4x4Like, Vector3Like } from '@feng3d/math';
import { logicOrThrow } from '@feng3d/reactivity';
import type { Camera } from '../cameras/Camera';
import type { CameraUniforms } from '../cameras/Camera';
import { makeCameraAtOrigin, makeEyeRelative } from '../core/eyeRelative';
import type { TransformUniforms } from '../core/Object3D';
import type { LightsUniform, ShadowDataUniform } from './renderer/ForwardRenderer';

/**
 * 眼相对（eye-relative / Floating Origin）**渲染链接入层**（issue #99）。
 *
 * 纯变换与量化证据在 `core/eyeRelative.ts`（纯函数层，R13）；本文件负责把它接到
 * **GPU 上传边界**上，并提供一个运行期开关。
 *
 * ## 上传边界在哪
 *
 * 主 Pass 里参与 f32 运算、且携带"世界坐标量级"的数据只有四处：
 *
 * | 上传点 | 原值 | 眼相对后 |
 * |---|---|---|
 * | `bindingResources.transform.u_modelMatrix` | 世界矩阵（平移 ≈ 世界坐标） | `T(-camPos) × M`（平移 ≈ 到相机距离） |
 * | `cameraUniforms.u_viewProjection` | `VP` | `VP × T(camPos)` |
 * | `cameraUniforms.u_viewMatrix` | `view`（雾用） | `view × T(camPos)` |
 * | `cameraUniforms.u_cameraPos` | 相机世界位置 | `(0,0,0)` |
 * | `shadowData.u_shadowVP` | 光源 `VP` | `VP × T(camPos)` |
 * | `lights.u_pointLights[].position` / `u_spotLight.position` | 世界位置 | 减去 `camPos` |
 *
 * 前三者的乘积恒等（`VP' × M' == VP × M`，见 `core/eyeRelative.ts`），肉眼画面本不该变化；
 * 变化的是**参与 f32 运算的量级**——顶点世界坐标从 `1e6` 降到 `10` 后，f32 间隔从 6.25e-2
 * 降到 9.5e-7，顶点抖动随之消失。
 *
 * ## 有意不做 / 边界
 *
 * - **`u_ITModelMatrix` 保持世界矩阵**：法线是方向向量（`w = 0`），平移列不参与运算，
 *   逆转置矩阵的旋转 / 缩放部分与眼相对矩阵完全相同。
 * - **`u_cameraMatrix` 保持世界矩阵**：它只在 CPU 侧被 `Billboard` / `HoldSize` 组件读取
 *   （相机位置与 Y 轴），而这些组件写回的是**世界**模型矩阵，随后由本层统一减去原点；
 *   若把它也改成"相对原点"，组件会读到 `(0,0,0)` 并算出错误朝向。
 * - **阴影贴图本身仍是世界空间**：阴影 Pass 与主 Pass 共享同一个 `transform` BufferBinding，
 *   所以本层在主 Pass 用**独立的** transform binding 上传相对矩阵，阴影 Pass 继续用世界矩阵 +
 *   世界 `shadowVP`；主 Pass 采样时把 `shadowData.u_shadowVP` 右乘 `T(camPos)` 即可对齐。
 * - **自管 pass（UI 等）不做眼相对**：`ForwardRenderer.prepareExtraRenderObjects` 仍注入世界
 *   camera uniform；它们的模型矩阵也由各自的渲染数据写入，本层不覆写。
 * - **自定义着色器**若把 `v_worldPosition` 当绝对世界坐标使用（例如拾取标记、自定义大气散射），
 *   开启后会拿到"相对相机"的坐标，需要自行加上相机位置。内置着色器不受影响。
 * - **远景裁剪**：CPU 侧视锥剔除、包围盒仍然用世界坐标（float64），不受本层影响；真正受影响的
 *   只有"上传到 GPU 的 float32 矩阵"。
 */

/** 眼相对开关（默认关闭：它改变 shader 里 worldPosition 的语义，属 opt-in 能力） */
let _eyeRelativeEnabled = false;

/**
 * 开启 / 关闭眼相对上传（Floating Origin）。
 *
 * 默认**关闭**。开启后主 Pass 的模型矩阵、相机视图投影、阴影投影、点光 / 聚光位置都会
 * 以主相机的世界位置为原点重新表达，使大坐标场景（数字孪生 / GIS）的顶点精度回到近处量级。
 *
 * 与 `setGpuBufferPoolEnabled` 同一条判定：这条能力改变的是上传数据的口径而不是画面语义，
 * 但它会让自定义着色器读到的 `worldPosition` 变成"相对相机"，因此在真机验收前不默认开启。
 *
 * @param enabled 是否开启
 */
export function setEyeRelativeEnabled(enabled: boolean): void
{
    _eyeRelativeEnabled = enabled;
}

/**
 * 当前是否开启眼相对上传。
 *
 * @returns 是否开启
 */
export function getEyeRelativeEnabled(): boolean
{
    return _eyeRelativeEnabled;
}

/**
 * 取当前帧的眼相对原点（主相机世界位置）。
 *
 * 开关关闭、相机未挂到 Object3D、或相机恰好在世界原点时返回 `null`
 * （原点为 0 时两个变换都是恒等，走原路径即可，省掉每个对象一个 transform buffer）。
 *
 * 读取 `worldPosition` 会建立响应式依赖：相机移动时，依赖它的渲染对象 computed 自动重算。
 *
 * @param camera 主相机
 * @returns 眼相对原点；不需要眼相对时返回 `null`
 */
export function getEyeRelativeOrigin(camera: Camera): Vector3Like | null
{
    if (!_eyeRelativeEnabled) return null;

    const entity = logicOrThrow(camera).entity;

    if (!entity) return null;

    const position = logicOrThrow(entity).worldPosition;

    if (position.x === 0 && position.y === 0 && position.z === 0) return null;

    return position;
}

/**
 * 把相机 uniform 改成眼相对口径。
 *
 * 只改 shader 与 GPU 相关的三处（`u_viewProjection` / `u_viewMatrix` / `u_cameraPos`），
 * **保留** `u_projectionMatrix`（纯投影）与 `u_cameraMatrix`（CPU 侧组件读，见文件头边界）。
 *
 * @param uniforms 原相机 uniform
 * @param origin 眼相对原点
 * @returns 新的相机 uniform 对象（原对象不被修改）
 */
export function makeEyeRelativeCameraUniforms(uniforms: CameraUniforms, origin: Vector3Like): CameraUniforms
{
    return {
        ...uniforms,
        u_viewProjection: uniforms.u_viewProjection ? makeCameraAtOrigin(uniforms.u_viewProjection, origin) : uniforms.u_viewProjection,
        u_viewMatrix: uniforms.u_viewMatrix ? makeCameraAtOrigin(uniforms.u_viewMatrix, origin) : uniforms.u_viewMatrix,
        u_cameraPos: { x: 0, y: 0, z: 0 },
    };
}

/**
 * 把阴影 uniform 改成眼相对口径。
 *
 * `u_shadowVP` 右乘 `T(origin)` 后，作用在"相对相机"的顶点坐标上得到的光源空间坐标与
 * 世界空间完全一致；`u_lightPosition` 一并减去原点（顶点 / 片元着色器里都按世界位置声明）。
 *
 * @param data 原阴影 uniform
 * @param origin 眼相对原点
 * @returns 新的阴影 uniform 对象（原对象不被修改）
 */
export function makeEyeRelativeShadowData(data: ShadowDataUniform, origin: Vector3Like): ShadowDataUniform
{
    return {
        ...data,
        u_shadowVP: makeCameraAtOrigin(data.u_shadowVP, origin),
        u_lightPosition: shiftPosition(data.u_lightPosition, origin),
    };
}

/**
 * 把光源 uniform 改成眼相对口径。
 *
 * 方向光只有方向（与原点无关）→ 原样保留；点光 / 聚光的位置是世界坐标 → 减去原点，
 * 这样片元里 `lightPos - worldPosition` 仍然等于世界空间的光向量。
 *
 * @param lights 原光源 uniform
 * @param origin 眼相对原点
 * @returns 新的光源 uniform 对象（原对象不被修改）
 */
export function makeEyeRelativeLights(lights: LightsUniform, origin: Vector3Like): LightsUniform
{
    return {
        ...lights,
        u_pointLights: lights.u_pointLights.map((light) => ({
            ...light,
            position: shiftNumberArray(light.position, origin),
        })),
        u_spotLight: {
            ...lights.u_spotLight,
            position: shiftNumberArray(lights.u_spotLight.position, origin),
        },
    };
}

/**
 * 构造眼相对的 transform uniform 值（供主 Pass 的独立 transform binding 使用）。
 *
 * `u_ITModelMatrix` 保持原值：法线是方向向量（`w = 0`），平移列对它没有影响。
 *
 * @param local2world 世界矩阵
 * @param ITlocal2world 世界逆转置矩阵
 * @param origin 眼相对原点
 * @returns 新的 transform uniform 值（原对象不被修改）
 */
export function makeEyeRelativeTransformUniforms(local2world: Matrix4x4Like, ITlocal2world: Matrix4x4Like, origin: Vector3Like): TransformUniforms
{
    return {
        u_modelMatrix: makeEyeRelative(local2world, origin),
        u_ITModelMatrix: { __type__: 'Matrix4x4', ...mat4Copy(ITlocal2world) },
    };
}

/**
 * 位置减原点（`Vector3Like | number[]` 两种声明都接受，统一返回 `{x,y,z}`）。
 *
 * @param position 原位置
 * @param origin 眼相对原点
 * @returns 相对位置
 */
function shiftPosition(position: Vector3Like | number[], origin: Vector3Like): Vector3Like
{
    if (Array.isArray(position))
    {
        return { x: position[0] - origin.x, y: position[1] - origin.y, z: position[2] - origin.z };
    }

    return { x: position.x - origin.x, y: position.y - origin.y, z: position.z - origin.z };
}

/**
 * `number[]` 形式的光源位置减原点（保持数组形式，与 WGSL 侧 `vec3` 上传约定一致）。
 *
 * @param position 原位置（`[x, y, z]`）
 * @param origin 眼相对原点
 * @returns 相对位置数组
 */
function shiftNumberArray(position: number[], origin: Vector3Like): number[]
{
    return [position[0] - origin.x, position[1] - origin.y, position[2] - origin.z];
}
