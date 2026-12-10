/**
 * WaterMaterial 的 TSL 着色器（issue #47 阶段 1）。
 *
 * ## 阶段 1 能做什么
 *
 * - 程序化波浪法线：三正弦叠加（方向 / 振幅 / 波长 / 速度 + 时间 uniform）；
 * - 菲涅耳：掠射角增强天空反射；
 * - 深浅水色混合：用「到相机距离」近似水深（**没有深度纹理**，见下）；
 * - 简单太阳高光。
 *
 * ## 阶段 1 的限制（阶段 2 再做）
 *
 * - **没有真实反射 / 折射**：天空反射取 `u_skyColor` / `u_horizonColor` 两个颜色常量，
 *   不是环境贴图或屏幕空间反射；
 * - **没有深度纹理**：深浅水色按 `distance(camera, worldPos) / u_fadeDistance` 近似，
 *   近处偏浅、远处偏深；它不等于真实水深，岸边不会自动出现浅滩；
 * - **只扰动法线，不移动顶点**：几何上仍是平面（顶点波浪留给阶段 2）；
 * - 不透明、不写 alpha 混合（水面排序与透明度留给阶段 2）。
 *
 * ## 与 CPU 纯函数的关系
 *
 * 三正弦叠加的公式和层间比例与 `utils/waterWaves.ts` 一致（`WATER_WAVE_LAYER_FACTORS`）。
 * 那里是可离线测试的 CPU 版本，这里是片元内的同一份数学；改动任意一侧都要同步另一侧。
 *
 * 构建结果懒加载并缓存（模块顶层不执行构建，见 AGENTS.md §15 R2）。
 */
import { attribute, clamp, cos, distance, dot, float, fragment, gl_Position, let_, max, mix, normalize, pow, reflect, return_, saturate, struct, uniform, varying, vec2, vec3, vec4, vertex } from '@feng3d/tsl';
import { createCameraUniforms, createTransformUniforms } from './uniforms';

type FloatValue = ReturnType<typeof float>;
type Vec2Value = ReturnType<typeof vec2>;
type Vec3Value = ReturnType<typeof vec3>;
type Vec4Value = ReturnType<typeof vec4>;

/**
 * WaterMaterial 的 uniform 结构形状（与材质数据接口的 `uniforms` 字段一一对应）。
 */
interface WaterUniformsValue
{
    readonly u_shallowColor: Vec4Value;
    readonly u_deepColor: Vec4Value;
    readonly u_horizonColor: Vec4Value;
    readonly u_skyColor: Vec4Value;
    readonly u_sunColor: Vec4Value;
    readonly u_sunDirection: Vec3Value;
    readonly u_waveDirection: Vec2Value;
    readonly u_waveTime: FloatValue;
    readonly u_waveSpeed: FloatValue;
    readonly u_waveAmplitude: FloatValue;
    readonly u_waveLength: FloatValue;
    readonly u_fresnelBias: FloatValue;
    readonly u_fresnelPower: FloatValue;
    readonly u_fadeDistance: FloatValue;
    readonly u_specularPower: FloatValue;
    readonly u_specularIntensity: FloatValue;
}

/** 懒构建缓存 */
let cachedWaterShader: { vertex: string; fragment: string } | null = null;

/**
 * 获取 WaterMaterial 的 vertex / fragment WGSL（首次调用时构建并缓存）。
 *
 * @returns vertex / fragment 的 WGSL 文本
 */
export function getWaterShaderWGSL(): { vertex: string; fragment: string }
{
    if (cachedWaterShader === null)
    {
        cachedWaterShader = buildWaterShader();
    }

    return cachedWaterShader;
}

/**
 * 用 TSL 构建 WaterMaterial 的着色器。
 *
 * @returns vertex / fragment 的 WGSL 文本
 */
function buildWaterShader(): { vertex: string; fragment: string }
{
    const transform = createTransformUniforms();
    const camera = createCameraUniforms();

    const WaterUniforms = struct('WaterUniforms', {
        u_shallowColor: vec4,
        u_deepColor: vec4,
        u_horizonColor: vec4,
        u_skyColor: vec4,
        u_sunColor: vec4,
        u_sunDirection: vec3,
        u_waveDirection: vec2,
        u_waveTime: float,
        u_waveSpeed: float,
        u_waveAmplitude: float,
        u_waveLength: float,
        u_fresnelBias: float,
        u_fresnelPower: float,
        u_fadeDistance: float,
        u_specularPower: float,
        u_specularIntensity: float,
    });
    const material = WaterUniforms(uniform('material_uniforms', 0, 3)) as unknown as WaterUniformsValue;

    // 顶点输入：只需要位置。阶段 1 是水平平面，法线由片元里的波浪梯度给出（不读 a_normal）
    const a_position = vec3(attribute('a_position', 0));

    // varying 的 @location 必须显式给，并与片元保持一致
    const v_worldPosition = vec3(varying('worldPosition', 0));

    const vertexShader = vertex('main', () =>
    {
        const worldPosition = let_('worldPosition', transform.u_modelMatrix.multiply(vec4(a_position, 1.0)));
        gl_Position.assign(camera.u_viewProjection.multiply(worldPosition));
        v_worldPosition.assign(worldPosition.xyz as Vec3Value);
    });

    const fragmentShader = fragment('main', () =>
    {
        // ---- 波浪法线（三正弦叠加；层间比例见 utils/waterWaves.ts）----
        const p = let_('wavePoint', vec2(v_worldPosition.x, v_worldPosition.z) as Vec2Value);
        const baseDir = let_('waveDirection', normalize(material.u_waveDirection) as Vec2Value);
        const wavelength = let_('waveLength', max(material.u_waveLength, 0.001));
        const k1 = let_('waveK1', float(Math.PI * 2).divide(wavelength));
        const k2 = let_('waveK2', k1.multiply(1 / 0.63));
        const k3 = let_('waveK3', k1.multiply(1 / 0.41));

        // 第 2 / 3 层相对主方向旋转 ±固定角度（与 WATER_WAVE_LAYER_FACTORS 一致）
        const dir2 = let_('waveDir2', rotate(baseDir, 0.9));
        const dir3 = let_('waveDir3', rotate(baseDir, -1.3));

        const phase1 = let_('wavePhase1', dot(p, baseDir).multiply(k1).subtract(material.u_waveTime.multiply(material.u_waveSpeed).multiply(k1)));
        const phase2 = let_('wavePhase2', dot(p, dir2).multiply(k2).subtract(material.u_waveTime.multiply(material.u_waveSpeed).multiply(k2).multiply(1.3)));
        const phase3 = let_('wavePhase3', dot(p, dir3).multiply(k3).subtract(material.u_waveTime.multiply(material.u_waveSpeed).multiply(k3).multiply(0.7)));

        // 负振幅按 0 处理（与 utils/waterWaves.ts 的 `Math.max(amplitude, 0)` 一致）
        const amplitude = let_('waveAmplitude', max(material.u_waveAmplitude, 0.0));
        const amp1 = let_('waveAmp1', amplitude);
        const amp2 = let_('waveAmp2', amplitude.multiply(0.45));
        const amp3 = let_('waveAmp3', amplitude.multiply(0.25));

        // 高度场梯度：∂h/∂x、∂h/∂z（余弦项 × k × 振幅 × 方向分量）
        const slope1 = baseDir.multiply(cos(phase1).multiply(k1).multiply(amp1));
        const slope2 = dir2.multiply(cos(phase2).multiply(k2).multiply(amp2));
        const slope3 = dir3.multiply(cos(phase3).multiply(k3).multiply(amp3));
        const slope = let_('waveSlope', slope1.add(slope2).add(slope3) as Vec2Value);

        const normal = let_('waterNormal', normalize(vec3(
            slope.x.multiply(-1.0),
            float(1.0),
            slope.y.multiply(-1.0),
        ) as Vec3Value));

        // ---- 视角相关 ----
        const viewDir = let_('viewDir', normalize(camera.u_cameraPos.subtract(v_worldPosition)));
        const nDotV = saturate(dot(normal, viewDir));

        // 菲涅耳：掠射角反射更强
        const fresnel = let_('fresnel', clamp(
            material.u_fresnelBias.add(
                pow(float(1.0).subtract(nDotV), material.u_fresnelPower)
                    .multiply(float(1.0).subtract(material.u_fresnelBias)),
            ),
            0.0,
            1.0,
        ));

        // ---- 深浅水色：用相机距离近似深度（没有深度纹理，见文件头限制）----
        const depthT = let_('depthT', saturate(distance(camera.u_cameraPos, v_worldPosition).divide(max(material.u_fadeDistance, 0.001))));
        const shallowFactor = let_('shallowFactor', float(1.0).subtract(depthT));
        const bodyColor = let_('bodyColor', mix(material.u_deepColor.xyz as Vec3Value, material.u_shallowColor.xyz as Vec3Value, shallowFactor) as Vec3Value);

        // ---- 天空反射：颜色近似，不是真实反射贴图 ----
        const reflectDir = let_('reflectDir', reflect(viewDir.multiply(-1.0), normal));
        const skyFactor = let_('skyFactor', saturate(reflectDir.y));
        const skyColor = let_('skyColor', mix(material.u_horizonColor.xyz as Vec3Value, material.u_skyColor.xyz as Vec3Value, skyFactor) as Vec3Value);
        const color = let_('waterColor', mix(bodyColor, skyColor, fresnel) as Vec3Value);

        // ---- 太阳高光（Blinn-Phong）----
        const sunDir = let_('sunDir', normalize(material.u_sunDirection) as Vec3Value);
        const halfDir = let_('halfDir', normalize(viewDir.add(sunDir) as Vec3Value));
        const specular = let_('sunSpecular', pow(saturate(dot(normal, halfDir)), material.u_specularPower).multiply(material.u_specularIntensity));
        const litColor = let_('litColor', color.add(material.u_sunColor.xyz.multiply(specular) as Vec3Value) as Vec3Value);

        return_(vec4(litColor, 1.0));
    });

    return { vertex: vertexShader.toWGSL(), fragment: fragmentShader.toWGSL(vertexShader) };
}

/**
 * 把二维向量绕原点旋转 `angle` 弧度（片元里用来从主方向派生另外两层）。
 *
 * TSL 的 `Vec2` 没有 `subtract(Float)` / `multiply(Vec2)` 这类混合重载，所以这里
 * 逐分量用 `Float` 运算再拼回 `vec2`。
 *
 * @param v 输入向量
 * @param angle 旋转角（弧度）
 * @returns 旋转后的向量
 */
function rotate(v: Vec2Value, angle: number): Vec2Value
{
    const c = Math.cos(angle);
    const s = Math.sin(angle);

    return vec2(
        v.x.multiply(c).subtract(v.y.multiply(s)),
        v.x.multiply(s).add(v.y.multiply(c)),
    );
}
