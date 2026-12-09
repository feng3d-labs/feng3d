import {
    abs,
    attribute,
    clamp,
    dFdx,
    dFdy,
    float,
    fract,
    fragment,
    gl_Position,
    if_,
    length,
    let_,
    max,
    min,
    return_,
    smoothstep,
    struct,
    uniform,
    var_,
    varying,
    vec2,
    vec3,
    vec4,
    vertex,
} from '@feng3d/tsl';
import { createCameraUniforms, createTransformUniforms } from 'feng3d';

type FloatValue = ReturnType<typeof float>;
type Vec2Value = ReturnType<typeof vec2>;

/** 单个网格层级的覆盖率与屏幕密度淡出 */
interface GridCoverage
{
    readonly coverage: FloatValue;
    readonly lod: FloatValue;
}

/** 网格着色器（懒构建并缓存；不在模块顶层执行构建，符合 R2） */
let cachedShader: { vertex: string; fragment: string } | null = null;

/**
 * 获取地面网格的 vertex / fragment WGSL。
 *
 * 网格完全在片元着色器中解析：以世界坐标 x/z 到最近网格线的距离为输入，
 * 用屏幕空间导数把线宽稳定在约 1 像素。这样远处细线不会退化成随机命中的散点，
 * 也不需要每帧重建上百条极细三角形。
 *
 * @returns vertex / fragment WGSL
 */
export function getGroundGridShaderWGSL(): { vertex: string; fragment: string }
{
    if (cachedShader === null)
    {
        cachedShader = buildGroundGridShader();
    }

    return cachedShader;
}

/** 构建地面网格着色器 */
function buildGroundGridShader(): { vertex: string; fragment: string }
{
    const transform = createTransformUniforms();
    const camera = createCameraUniforms();
    const GroundGridUniforms = struct('GroundGridUniforms', {
        u_gridSize: float,
        u_opacity: float,
        u_minorColor: vec4,
        u_majorColor: vec4,
        u_xAxisColor: vec4,
        u_zAxisColor: vec4,
        u_fadeStart: float,
        u_fadeEnd: float,
    });
    const material = GroundGridUniforms(uniform('material_uniforms', 0, 3));

    const a_position = vec3(attribute('a_position', 0));
    const v_worldPosition = vec3(varying('worldPosition'));

    const vertexShader = vertex('main', () =>
    {
        const worldPosition = let_('worldPosition', transform.u_modelMatrix.multiply(vec4(a_position, 1.0)));
        const clipPosition = let_('gridClipPosition', camera.u_viewProjection.multiply(worldPosition));
        // 世界高度保持 y=0；只在裁剪空间做极小的稳定前移，避免共面深度随视角抖动。
        gl_Position.assign(vec4(
            clipPosition.x,
            clipPosition.y,
            clipPosition.z.subtract(clipPosition.w.multiply(0.00001)),
            clipPosition.w,
        ));
        v_worldPosition.assign(worldPosition.xyz);
    });

    const fragmentShader = fragment('main', () =>
    {
        const world = v_worldPosition;
        const worldXZ = let_('gridWorldXZ', vec2(world.x, world.z));
        const gridSize = let_('gridSize', max(material.u_gridSize, 0.0001));
        const minor = gridCoverage(worldXZ, gridSize, 'gridFine');
        const major = gridCoverage(worldXZ, gridSize.multiply(10.0), 'gridMajor');
        const xAxis = let_('gridXAxis', lineCoverage(abs(world.z), screenDerivative(world.z)));
        const zAxis = let_('gridZAxis', lineCoverage(abs(world.x), screenDerivative(world.x)));

        const minorAlpha = let_('gridMinorAlpha', minor.coverage.multiply(minor.lod).multiply(material.u_minorColor.a));
        const majorAlpha = let_('gridMajorAlpha', major.coverage.multiply(major.lod).multiply(material.u_majorColor.a));
        const xAxisAlpha = let_('gridXAxisAlpha', xAxis.multiply(material.u_xAxisColor.a));
        const zAxisAlpha = let_('gridZAxisAlpha', zAxis.multiply(material.u_zAxisColor.a));

        const color = var_('gridColor', material.u_minorColor.xyz);
        const alpha = var_('gridAlpha', minorAlpha);

        if_(minorAlpha.greaterThan(alpha), () =>
        {
            color.assign(material.u_minorColor.xyz);
            alpha.assign(minorAlpha);
        });
        if_(majorAlpha.greaterThan(alpha), () =>
        {
            color.assign(material.u_majorColor.xyz);
            alpha.assign(majorAlpha);
        });
        if_(xAxisAlpha.greaterThan(alpha), () =>
        {
            color.assign(material.u_xAxisColor.xyz);
            alpha.assign(xAxisAlpha);
        });
        if_(zAxisAlpha.greaterThan(alpha), () =>
        {
            color.assign(material.u_zAxisColor.xyz);
            alpha.assign(zAxisAlpha);
        });

        const distanceToCamera = let_('gridDistanceToCamera', length(world.subtract(camera.u_cameraPos)));
        const fade = let_('gridFade', float(1.0).subtract(
            smoothstep(material.u_fadeStart, material.u_fadeEnd, distanceToCamera),
        ));
        const opacity = let_('gridOpacity', clamp(material.u_opacity, 0.0, 1.0));

        return_(vec4(color, alpha.multiply(fade).multiply(opacity)));
    });

    return {
        vertex: vertexShader.toWGSL(),
        fragment: fragmentShader.toWGSL(vertexShader),
    };
}

/**
 * 计算世界坐标到规则网格线的覆盖度。
 *
 * @param position 平面坐标（x/z）
 * @param spacing 网格间距
 * @param prefix WGSL 局部变量前缀（TSL 的局部变量名不做作用域去重）
 */
function gridCoverage(position: Vec2Value, spacing: FloatValue, prefix: string): GridCoverage
{
    const scaled = let_(`${prefix}Scaled`, position.divide(spacing));
    const distanceToLine = let_(`${prefix}DistanceToLine`, abs(
        fract(scaled.subtract(vec2(0.5, 0.5))).subtract(vec2(0.5, 0.5)),
    ));
    const rawDerivative = let_(`${prefix}DerivativeRaw`, abs(dFdx(scaled)).add(abs(dFdy(scaled))));
    const derivative = let_(
        `${prefix}Derivative`,
        vec2(max(rawDerivative.x, 0.0001), max(rawDerivative.y, 0.0001)),
    );
    const density = let_(`${prefix}Density`, max(derivative.x, derivative.y));

    return {
        coverage: lineCoverage(
            min(distanceToLine.x.divide(derivative.x), distanceToLine.y.divide(derivative.y)),
            float(1.0),
        ),
        lod: float(1.0).subtract(smoothstep(float(0.2), float(0.42), density)),
    };
}

/** 把一个方向上的屏幕导数转成稳定的正数线宽 */
function screenDerivative(value: FloatValue): FloatValue
{
    return max(abs(dFdx(value)).add(abs(dFdy(value))), float(0.0001));
}

/** 距离 0 处为整线，距离超过一个屏幕像素后完全透明 */
function lineCoverage(distanceToLine: FloatValue, derivative: FloatValue): FloatValue
{
    // 半宽 0.5 像素：最终可见线宽约 1 像素，避免远景层叠成亮带
    return float(1.0).subtract(clamp(distanceToLine.multiply(1.5).divide(derivative), 0.0, 1.0));
}
