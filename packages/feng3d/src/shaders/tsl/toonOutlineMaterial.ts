/**
 * ToonOutlineMaterial 的 TSL 着色器定义（反向外壳描边）。
 *
 * 原理（inverted hull）：把同一几何体再画一遍，顶点沿**法线方向外扩** `u_outlineWidth`，
 * 并用 `cullFace: 'front'` 只保留背面。外扩后的背面在轮廓处露出，内部被原物体遮挡，
 * 于是形成一圈描边。
 *
 * 限制：
 * - 只对**凸体 / 法线连续**的封闭网格效果稳定；凹面、开口网格、硬边（顶点法线分裂）
 *   处可能出现断线或穿插。
 * - 仅支持静态网格：不处理蒙皮 / morph 形变（外扩用的是原始 `a_normal`）。
 * - 外扩宽度在**物体空间**，所以非等比缩放会让描边粗细不均。
 *
 * 构建结果懒加载并缓存（AGENTS.md §15 R2）。
 */
import { attribute, float, fragment, gl_Position, let_, normalize, return_, struct, uniform, vec3, vec4, vertex } from '@feng3d/tsl';
import { createCameraUniforms, createTransformUniforms } from './uniforms';

/** 描边材质 uniform 实例 */
interface ToonOutlineMaterialLike
{
    readonly u_outlineColor: ReturnType<typeof vec4>;
    readonly u_outlineWidth: ReturnType<typeof float>;
}

/** 懒构建缓存 */
let cachedOutlineShader: { vertex: string; fragment: string } | null = null;

/**
 * 获取 ToonOutlineMaterial 的 vertex / fragment WGSL（首次调用时构建并缓存）。
 *
 * @returns vertex / fragment 的 WGSL 文本
 */
export function getToonOutlineShaderWGSL(): { vertex: string; fragment: string }
{
    if (cachedOutlineShader === null)
    {
        cachedOutlineShader = buildToonOutlineShader();
    }

    return cachedOutlineShader;
}

/**
 * 用 TSL 构建描边着色器。
 *
 * @returns vertex / fragment 的 WGSL 文本
 */
function buildToonOutlineShader(): { vertex: string; fragment: string }
{
    const transform = createTransformUniforms();
    const camera = createCameraUniforms();

    // 字段顺序即 uniform 缓冲布局，与数据侧默认 uniforms 一致。
    const ToonOutlineUniforms = struct('ToonOutlineUniforms', {
        u_outlineColor: vec4,
        u_outlineWidth: float,
    });
    const material = ToonOutlineUniforms(uniform('material_uniforms', 0, 3)) as unknown as ToonOutlineMaterialLike;

    const a_position = vec3(attribute('a_position', 0));
    const a_normal = vec3(attribute('a_normal', 1));

    const vertexShader = vertex('main', () =>
    {
        const position = vec4(a_position, 1.0);
        const normal = normalize(a_normal);
        // 物体空间外扩：position.xyz + normalize(normal) * width；宽度为 0 时退化为原几何。
        const expandedPosition = let_(
            'expandedPosition',
            position.xyz.add(normal.multiply(material.u_outlineWidth)),
        );
        const worldPosition = let_('worldPosition', transform.u_modelMatrix.multiply(vec4(expandedPosition, 1.0)));
        gl_Position.assign(camera.u_viewProjection.multiply(worldPosition));
    });

    const fragmentShader = fragment('main', () =>
    {
        return_(material.u_outlineColor);
    });

    return { vertex: vertexShader.toWGSL(), fragment: fragmentShader.toWGSL(vertexShader) };
}
