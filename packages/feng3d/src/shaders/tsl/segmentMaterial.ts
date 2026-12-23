/**
 * SegmentMaterial 的 TSL 着色器定义。
 *
 * 语义与迁移前的内联 WGSL 一致：顶点部分与 ColorMaterial 相同（position + 顶点色 varying）；
 * 片元用 `u_segmentColor` 与顶点色**逐分量**相乘、alpha 取顶点色（历史规避同 ColorMaterial）。
 *
 * 构建结果懒加载并缓存（模块顶层不执行构建，见 AGENTS.md §15 R2）。
 */
import { attribute, compileTslShaderSet, fragment, gl_Position, let_, return_, struct, type TslCompiledShaderSet, uniform, varying, vec3, vec4, vertex } from '@feng3d/tsl';
import { createCameraUniforms, createTransformUniforms } from './uniforms';
import { SEGMENT_MATERIAL_RENDER_STATE } from './materialGlslPolicy';

/** 懒构建缓存（同一套 TSL 定义的多后端产物） */
let cachedSegmentShader: TslCompiledShaderSet | null = null;

/**
 * 获取 SegmentMaterial 的多目标着色器集合（WGSL / GLSL ES3.00 / GLSL ES1.00 + 统一布局）。
 *
 * @returns 编译结果
 */
export function getSegmentShaderSet(): TslCompiledShaderSet
{
    if (cachedSegmentShader === null)
    {
        cachedSegmentShader = compileTslShaderSet(buildSegmentShader, { includeGlsl1: true, state: SEGMENT_MATERIAL_RENDER_STATE });
    }

    return cachedSegmentShader;
}

/**
 * 获取 SegmentMaterial 的 vertex / fragment WGSL（首次调用时构建并缓存）。
 *
 * @returns vertex / fragment 的 WGSL 文本
 */
export function getSegmentShaderWGSL(): { vertex: string; fragment: string }
{
    return getSegmentShaderSet().wgsl;
}

/**
 * 获取 SegmentMaterial 由 TSL 生成的 GLSL。
 *
 * @param version 1 = GLSL ES 1.00（WebGL1），2 = GLSL ES 3.00（WebGL2）
 * @returns vertex / fragment 的 GLSL 文本（不支持时为 undefined）
 */
export function getSegmentShaderGLSL(version: 1 | 2): { vertex: string; fragment: string } | undefined
{
    const set = getSegmentShaderSet();

    return version === 2 ? set.glsl.es3 : set.glsl.es1;
}

/**
 * 用 TSL 构建 SegmentMaterial 的着色器。
 *
 * @returns TSL vertex / fragment 定义
 */
function buildSegmentShader(): { vertex: ReturnType<typeof vertex>; fragment: ReturnType<typeof fragment> }
{
    const transform = createTransformUniforms();
    const camera = createCameraUniforms();

    const SegmentUniforms = struct('SegmentUniforms', { u_segmentColor: vec4 });
    const material = SegmentUniforms(uniform('material_uniforms', 0, 3));

    const a_position = vec3(attribute('a_position', 0));
    const a_color = vec4(attribute('a_color', 1));
    const v_color = vec4(varying('color'));

    const vertexShader = vertex('main', () =>
    {
        // 用 let_ 生成 WGSL 局部变量（与手写版本同形，避免矩阵乘法结合顺序变化带来浮点差异）
        const worldPosition = let_('worldPosition', transform.u_modelMatrix.multiply(vec4(a_position, 1.0)));
        gl_Position.assign(camera.u_viewProjection.multiply(worldPosition));
        v_color.assign(a_color);
    });

    const fragmentShader = fragment('main', () =>
    {
        // 逐分量相乘，alpha 取顶点色（见文件头注释）
        return_(vec4(
            v_color.r.multiply(material.u_segmentColor.r),
            v_color.g.multiply(material.u_segmentColor.g),
            v_color.b.multiply(material.u_segmentColor.b),
            v_color.a,
        ));
    });

    return { vertex: vertexShader, fragment: fragmentShader };
}
