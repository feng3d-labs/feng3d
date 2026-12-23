/**
 * StandardMaterial 的统一 TSL 着色器定义。
 *
 * 同一套 TSL 定义（标准顶点 + 标准片段）编译为：
 * - WGSL：WebGPU（@feng3d/webgpu）
 * - GLSL ES 3.00：WebGL2（完整光照 / 阴影 / 点聚光 / 环境贴图 / PBR）
 * - GLSL ES 1.00：WebGL1 能力子集（方向光 + 环境光 + 自发光 + 雾 + 2D 纹理，省略阴影/点聚光/环境贴图）
 *
 * 结果懒加载缓存（模块顶层不构建）。
 */
import { compileTslShaderSet, type TslCompiledShaderSet } from '@feng3d/tsl';
import { buildStandardFragmentShader } from './standardFragment';
import { buildStandardVertexShader } from './standardVertex';
import { STANDARD_MATERIAL_RENDER_STATE } from './materialGlslPolicy';

/** 懒构建缓存：key = `${linearLighting ? 1 : 0}|${pbr ? 1 : 0}` */
let cachedSets: Record<string, TslCompiledShaderSet> | null = null;

/**
 * 获取标准材质的统一着色器集合（WGSL / GLSL ES3.00 / GLSL ES1.00 + 布局）。
 *
 * @param linearLighting 是否线性光照变体
 * @param pbr 是否 PBR 金属-粗糙度变体
 * @returns 多目标着色器集合
 */
export function getStandardMaterialShaderSet(linearLighting = false, pbr = false): TslCompiledShaderSet
{
    if (cachedSets === null)
    {
        cachedSets = {};
    }
    const key = `${linearLighting ? 1 : 0}|${pbr ? 1 : 0}`;
    if (!cachedSets[key])
    {
        cachedSets[key] = compileTslShaderSet(
            () => ({
                vertex: buildStandardVertexShader(false, false),
                fragment: buildStandardFragmentShader({ linearLighting, pbr }),
            }),
            {
                includeGlsl1: true,
                buildGlsl3: () => ({
                    vertex: buildStandardVertexShader(false, false, true),
                    fragment: buildStandardFragmentShader({ linearLighting, pbr }),
                }),
                buildGlsl1: () => ({
                    vertex: buildStandardVertexShader(false, false, true),
                    fragment: buildStandardFragmentShader({ linearLighting, pbr, webgl1: true }),
                }),
                webgl1Degradations: ['shadowMap', 'pointLights', 'spotLights', 'envMap'],
                state: STANDARD_MATERIAL_RENDER_STATE,
            },
        );
    }

    return cachedSets[key];
}
