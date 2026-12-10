/**
 * ToonMaterial 的 TSL 着色器定义（卡通 / Cel shading 阶段 1）。
 *
 * 与标准材质的差异只在**光照量化**这一步：
 * - 漫反射按 `N·L` 落在 `u_toonThreshold0..2` 的哪一档，量化成 `u_toonBands` 个台阶
 *   （`2..4` 档，阈值由数据侧排序后写入）；
 * - 高光可关闭（`u_specularMode = 0`）或按 `u_specularThreshold` 二值化（`= 1`）；
 * - 边缘光（rim）由 `u_rimColor × pow(1 - N·V, u_rimPower) × u_rimStrength` 叠加。
 *
 * 环境光、方向光 / 点光 / 聚光灯的取光方式与 `standardLightingMain` 一致（复用
 * `standardLightingPars` 的 `lights` uniform 与取光辅助函数），因此 ForwardRenderer
 * 注入的光照数据不需要改动。
 *
 * **阶段 1 限制**：不接收阴影（不引用 shadow uniform / 阴影贴图），也不做 PBR、
 * 法线贴图、雾与环境反射；色彩空间与默认 StandardMaterial 相同（不做 linear/sRGB 转换）。
 *
 * 数据流：base = u_diffuse × s_diffuse → ambient → 各光源量化漫反射/高光 → rim → 输出。
 *
 * 构建结果懒加载并缓存（AGENTS.md §15 R2：模块顶层不执行构建）。
 */
import {
    attribute,
    clamp,
    dot,
    float,
    forU32_,
    fragment,
    gl_Position,
    if_,
    let_,
    length,
    max,
    normalize,
    pow,
    return_,
    sampler2D,
    select,
    step,
    struct,
    texture,
    uint,
    uniform,
    var_,
    varying,
    vec2,
    vec3,
    vec4,
    vertex,
} from '@feng3d/tsl';
import { getStandardLightingPars } from './standardLightingPars';
import { createCameraUniforms, createGlobalUniforms, createTransformUniforms } from './uniforms';

type FloatValue = ReturnType<typeof float>;
type Vec3Value = ReturnType<typeof vec3>;
type Vec4Value = ReturnType<typeof vec4>;

/**
 * 材质的 uniform 实例（成员类型由 TSL 的 struct 定义推导，这里显式收窄供内部使用）。
 */
interface ToonMaterialLike
{
    readonly u_diffuse: Vec4Value;
    readonly u_ambient: Vec4Value;
    readonly u_specular: Vec4Value;
    readonly u_glossiness: FloatValue;
    readonly u_toonBands: FloatValue;
    readonly u_toonThreshold0: FloatValue;
    readonly u_toonThreshold1: FloatValue;
    readonly u_toonThreshold2: FloatValue;
    readonly u_specularMode: FloatValue;
    readonly u_specularThreshold: FloatValue;
    readonly u_rimColor: Vec4Value;
    readonly u_rimPower: FloatValue;
    readonly u_rimStrength: FloatValue;
}

/** `lights` uniform 的成员（与 `standardLightingPars` 的 struct 对应） */
interface ToonLightsContext
{
    u_directionalLight: { direction: Vec3Value; intensity: FloatValue; color: Vec3Value };
    u_pointLightCount: FloatValue;
    u_pointLights: {
        index(i: unknown): { position: Vec3Value; range: FloatValue; color: Vec3Value; intensity: FloatValue };
    };
    u_spotLight: {
        position: Vec3Value;
        range: FloatValue;
        color: Vec3Value;
        intensity: FloatValue;
        direction: Vec3Value;
        coneCos: FloatValue;
        penumbraCos: FloatValue;
    };
}

/** 懒构建缓存 */
let cachedToonShader: { vertex: string; fragment: string } | null = null;

/**
 * 获取 ToonMaterial 的 vertex / fragment WGSL（首次调用时构建并缓存）。
 *
 * @returns vertex / fragment 的 WGSL 文本
 */
export function getToonShaderWGSL(): { vertex: string; fragment: string }
{
    if (cachedToonShader === null)
    {
        cachedToonShader = buildToonShader();
    }

    return cachedToonShader;
}

/**
 * 用 TSL 构建 ToonMaterial 的着色器。
 *
 * @returns vertex / fragment 的 WGSL 文本
 */
function buildToonShader(): { vertex: string; fragment: string }
{
    const transform = createTransformUniforms();
    const camera = createCameraUniforms();
    const globalUniforms = createGlobalUniforms();

    // 字段顺序即 uniform 缓冲布局，必须与数据侧 `resolveToonUniforms` 的键顺序一致。
    const ToonUniforms = struct('ToonUniforms', {
        u_diffuse: vec4,
        u_ambient: vec4,
        u_specular: vec4,
        u_glossiness: float,
        u_toonBands: float,
        u_toonThreshold0: float,
        u_toonThreshold1: float,
        u_toonThreshold2: float,
        u_specularMode: float,
        u_specularThreshold: float,
        u_rimColor: vec4,
        u_rimPower: float,
        u_rimStrength: float,
    });
    const material = ToonUniforms(uniform('material_uniforms', 0, 3)) as unknown as ToonMaterialLike;

    // 采样器按 TSL 的展开约定：s_diffuse_texture（纹理）+ s_diffuse（采样器）。
    // 同时它也填满 bind group 1，保证 group 索引连续（相机/光照在 group 0）。
    const s_diffuse = sampler2D(uniform('s_diffuse', 1, 0));

    // ---- 顶点阶段 ----
    // attribute 与 varying 的 location 必须与引擎几何/片元严格对齐：
    // 位置 0、法线 1、uv 3；varying worldPosition 0、worldNormal 1、uv 4。
    const a_position = vec3(attribute('a_position', 0));
    const a_normal = vec3(attribute('a_normal', 1));
    const a_uv = vec2(attribute('a_uv', 3));
    const v_worldPosition = vec3(varying('worldPosition', 0));
    const v_worldNormal = vec3(varying('worldNormal', 1));
    const v_uv = vec2(varying('uv', 4));

    const vertexShader = vertex('main', () =>
    {
        const worldPosition = let_('worldPosition', transform.u_modelMatrix.multiply(vec4(a_position, 1.0)));
        gl_Position.assign(camera.u_viewProjection.multiply(worldPosition));
        v_worldPosition.assign(worldPosition.xyz);

        const normal = let_('normal', normalize(transform.u_ITModelMatrix.multiply(vec4(a_normal, 0.0)).xyz));
        v_worldNormal.assign(normal);
        v_uv.assign(a_uv);
    });

    // ---- 片元阶段 ----
    const pars = getStandardLightingPars();
    const lights = pars.lights as unknown as ToonLightsContext;
    const calculateLightDiffuse = pars.calculateLightDiffuse as unknown as (normal: Vec3Value, lightDir: Vec3Value) => FloatValue;
    const calculateLightSpecular = pars.calculateLightSpecular as unknown as (
        normal: Vec3Value,
        lightDir: Vec3Value,
        viewDir: Vec3Value,
        glossiness: FloatValue,
    ) => FloatValue;
    const computeDistanceLightFalloff = pars.computeDistanceLightFalloff as unknown as (
        lightDistance: FloatValue,
        range: FloatValue,
    ) => FloatValue;

    const fragmentShader = fragment('main', () =>
    {
        const normal = let_('normal', normalize(v_worldNormal));
        const viewDir = let_('viewDir', normalize(camera.u_cameraPos.subtract(v_worldPosition)));

        // base = 材质色 × 漫反射纹理（纹理缺失时数据侧绑定 1×1 白色默认纹理）
        const sampledDiffuse = let_('sampledDiffuse', texture(s_diffuse, v_uv));
        const baseColor = let_('toonBaseColor', material.u_diffuse.xyz.multiply(sampledDiffuse.xyz));
        const alpha = let_('toonAlpha', material.u_diffuse.a.multiply(sampledDiffuse.a));

        // 环境光：与 StandardMaterial 同口径（颜色 × 自身 alpha × 场景环境色 × 其 alpha）
        const ambientColor = let_(
            'toonAmbient',
            material.u_ambient.xyz
                .multiply(material.u_ambient.a)
                .multiply(globalUniforms.u_sceneAmbientColor.xyz)
                .multiply(globalUniforms.u_sceneAmbientColor.a),
        );
        const resultColor = var_('toonResult', ambientColor.multiply(baseColor));

        // 档位分母：(bands - 1)，下限 1 防除零（数据侧已夹到 2..4，这里防直接写 uniform 的调用方）
        const levels = let_('toonLevels', max(material.u_toonBands.subtract(1.0), 1.0));

        // 把 [0,1] 的 N·L 量化到 0..1 的 `bands` 档：统计通过的阈值个数 / (bands-1)。
        const toonLevel = (lambert: FloatValue): FloatValue => step(material.u_toonThreshold0, lambert)
            .add(step(material.u_toonThreshold1, lambert))
            .add(step(material.u_toonThreshold2, lambert))
            .divide(levels);

        // ---- 方向光 ----
        const dirLight = lights.u_directionalLight;
        if_(dirLight.intensity.greaterThan(0.0), () =>
        {
            const lightDir = let_('lightDir', normalize(dirLight.direction.multiply(-1.0)));
            const lambert = let_('lambert', calculateLightDiffuse(normal, lightDir));
            const level = toonLevel(lambert);
            resultColor.assign(resultColor.add(
                baseColor.multiply(dirLight.color).multiply(dirLight.intensity).multiply(level),
            ));

            if_(material.u_specularMode.greaterThan(0.5), () =>
            {
                const rawSpecular = let_('rawSpecular', calculateLightSpecular(normal, lightDir, viewDir, material.u_glossiness));
                const specularMask = let_('specularMask', step(material.u_specularThreshold, rawSpecular));
                resultColor.assign(resultColor.add(
                    material.u_specular.xyz.multiply(dirLight.color).multiply(dirLight.intensity).multiply(specularMask),
                ));
            });
        });

        // ---- 点光源（运行期上界循环，与 StandardMaterial 一致最多 8 盏）----
        const count = let_('count', uint(clamp(lights.u_pointLightCount, 0.0, 8.0)));
        forU32_('i', 0, count, (i) =>
        {
            const light = lights.u_pointLights.index(i);
            const lightOffset = let_('lightOffset', light.position.subtract(v_worldPosition));
            const lightDir = let_('lightDir', normalize(lightOffset));
            const falloff = let_('falloff', computeDistanceLightFalloff(length(lightOffset), light.range));
            const lambert = let_('lambert', calculateLightDiffuse(normal, lightDir));
            const level = toonLevel(lambert);
            resultColor.assign(resultColor.add(
                baseColor.multiply(light.color).multiply(light.intensity).multiply(falloff).multiply(level),
            ));

            if_(material.u_specularMode.greaterThan(0.5), () =>
            {
                const rawSpecular = let_('rawSpecular', calculateLightSpecular(normal, lightDir, viewDir, material.u_glossiness));
                const specularMask = let_('specularMask', step(material.u_specularThreshold, rawSpecular));
                resultColor.assign(resultColor.add(
                    material.u_specular.xyz.multiply(light.color).multiply(light.intensity).multiply(falloff).multiply(specularMask),
                ));
            });
        });

        // ---- 聚光灯 ----
        const spot = lights.u_spotLight;
        const spotOffset = let_('spotOffset', v_worldPosition.subtract(spot.position));
        const spotDist = let_('spotDist', length(spotOffset));
        const spotLightDir = let_('spotLightDir', spotOffset.divide(spotDist));
        const spotFalloff = let_('spotFalloff', computeDistanceLightFalloff(spotDist, spot.range));
        const thetaCos = let_('thetaCos', dot(spotLightDir, normalize(spot.direction)));
        const cosRange = let_('cosRange', spot.penumbraCos.subtract(spot.coneCos));
        const spotAngleAttenuation = var_('spotAngleAttenuation', clamp(
            thetaCos.subtract(spot.coneCos).divide(select(cosRange.lessThan(0.0001), 0.0001, cosRange)),
            0.0,
            1.0,
        ));
        spotAngleAttenuation.assign(spotAngleAttenuation.multiply(spotAngleAttenuation));

        if_(spot.intensity.greaterThan(0.0), () =>
        {
            const lambert = let_('lambert', calculateLightDiffuse(normal, spotLightDir));
            const level = toonLevel(lambert);
            resultColor.assign(resultColor.add(
                baseColor.multiply(spot.color).multiply(spot.intensity)
                    .multiply(spotFalloff).multiply(spotAngleAttenuation).multiply(level),
            ));

            if_(material.u_specularMode.greaterThan(0.5), () =>
            {
                const rawSpecular = let_('rawSpecular', calculateLightSpecular(normal, spotLightDir, viewDir, material.u_glossiness));
                const specularMask = let_('specularMask', step(material.u_specularThreshold, rawSpecular));
                resultColor.assign(resultColor.add(
                    material.u_specular.xyz.multiply(spot.color).multiply(spot.intensity)
                        .multiply(spotFalloff).multiply(spotAngleAttenuation).multiply(specularMask),
                ));
            });
        });

        // ---- 边缘光 ----
        const ndv = let_('ndv', clamp(dot(normal, viewDir), 0.0, 1.0));
        const rim = let_('rim', pow(float(1.0).subtract(ndv), max(material.u_rimPower, 0.0001)).multiply(material.u_rimStrength));
        resultColor.assign(resultColor.add(material.u_rimColor.xyz.multiply(rim)));

        return_(vec4(resultColor, alpha));
    });

    return { vertex: vertexShader.toWGSL(), fragment: fragmentShader.toWGSL(vertexShader) };
}
