import type { Color4, Material, MaterialLogic } from 'feng3d';
import { materialLogic, writeMaterialBase } from 'feng3d';
import { reactive } from '@feng3d/reactivity';
import type { BlendState, RenderPipeline } from '@feng3d/webgpu';
import { getGroundGridShaderWGSL } from './shaders/groundGrid';

declare module 'feng3d'
{
    interface MaterialMap
    {
        GroundGridMaterial: GroundGridMaterial;
    }
}

declare module '@feng3d/reactivity'
{
    interface LogicMap
    {
        GroundGridMaterial: GroundGridMaterialLogic;
    }
}

/** 标准 alpha 混合（与编辑器其它半透明辅助材质一致） */
const ALPHA_BLEND: BlendState = {
    color: { operation: 'add', srcFactor: 'src-alpha', dstFactor: 'one-minus-src-alpha' },
    alpha: { operation: 'add', srcFactor: 'one', dstFactor: 'one-minus-src-alpha' },
};

const DEFAULT_MINOR_COLOR: Color4 = { __type__: 'Color4', r: 0.80, g: 0.86, b: 0.90, a: 0.34 };
const DEFAULT_MAJOR_COLOR: Color4 = { __type__: 'Color4', r: 0.92, g: 0.96, b: 0.98, a: 0.58 };
const DEFAULT_X_AXIS_COLOR: Color4 = { __type__: 'Color4', r: 1, g: 0.18, b: 0.18, a: 0.9 };
const DEFAULT_Z_AXIS_COLOR: Color4 = { __type__: 'Color4', r: 0.18, g: 0.36, b: 1, a: 0.9 };
const DEFAULT_GRID_SIZE = 1;
const DEFAULT_GRID_OPACITY = 0.66;
const DEFAULT_FADE_START = 2600;
const DEFAULT_FADE_END = 4800;
const GRID_DEPTH_BIAS = -16;
const GRID_DEPTH_BIAS_SLOPE_SCALE = -16;

/** 地面网格材质 uniforms */
export interface GroundGridMaterialUniforms
{
    /** Unity 风格的基础网格间距（默认 1；主网格为 10 倍，远景 LOD 为 100 倍） */
    readonly u_gridSize?: number;
    /** 整体不透明度（0~1） */
    readonly u_opacity?: number;
    /** 普通网格线颜色（alpha 是线最大不透明度） */
    readonly u_minorColor?: Color4;
    /** 每 10 格加重的网格线颜色 */
    readonly u_majorColor?: Color4;
    /** X 轴颜色 */
    readonly u_xAxisColor?: Color4;
    /** Z 轴颜色 */
    readonly u_zAxisColor?: Color4;
    /** 距离相机多远开始淡出（世界单位） */
    readonly u_fadeStart?: number;
    /** 距离相机多远完全淡出（世界单位） */
    readonly u_fadeEnd?: number;
}

/**
 * 地面网格材质（纯数据接口）。
 *
 * 屏幕空间抗锯齿和距离淡出都在 TSL 着色器中完成，不依赖光照，
 * 因此网格颜色不会再被 StandardMaterial 的高光推到纯白。
 */
export interface GroundGridMaterial extends Material
{
    readonly __type__: 'GroundGridMaterial';
    readonly uniforms?: GroundGridMaterialUniforms;
}

/** GroundGridMaterial Logic */
export interface GroundGridMaterialLogic extends MaterialLogic
{
}

/**
 * GroundGridMaterial 工厂函数。
 *
 * @param data 材质数据（raw）
 */
export function groundGridMaterialLogic(data: GroundGridMaterial): GroundGridMaterialLogic
{
    const r_material = reactive(data);
    const uniforms = () => ({
        u_gridSize: r_material.uniforms?.u_gridSize ?? DEFAULT_GRID_SIZE,
        u_opacity: r_material.uniforms?.u_opacity ?? DEFAULT_GRID_OPACITY,
        u_minorColor: r_material.uniforms?.u_minorColor ?? DEFAULT_MINOR_COLOR,
        u_majorColor: r_material.uniforms?.u_majorColor ?? DEFAULT_MAJOR_COLOR,
        u_xAxisColor: r_material.uniforms?.u_xAxisColor ?? DEFAULT_X_AXIS_COLOR,
        u_zAxisColor: r_material.uniforms?.u_zAxisColor ?? DEFAULT_Z_AXIS_COLOR,
        u_fadeStart: r_material.uniforms?.u_fadeStart ?? DEFAULT_FADE_START,
        u_fadeEnd: r_material.uniforms?.u_fadeEnd ?? DEFAULT_FADE_END,
    });
    const shader = getGroundGridShaderWGSL();
    const renderPipeline = reactive({
        vertex: { wgsl: shader.vertex },
        fragment: {
            wgsl: shader.fragment,
            targets: [{ blend: ALPHA_BLEND }],
        },
        primitive: { topology: 'triangle-list', cullFace: 'none', frontFace: 'ccw' },
        depthStencil: {
            depthWriteEnabled: false,
            depthCompare: 'less-equal',
            depthBias: GRID_DEPTH_BIAS,
            depthBiasSlopeScale: GRID_DEPTH_BIAS_SLOPE_SCALE,
        },
    }) as RenderPipeline;
    const base = materialLogic(data);

    return {
        get isTransparent() { return true; },
        get isPrimitivesTopology() { return base.isPrimitivesTopology; },
        get isLoaded() { return base.isLoaded; },
        beforeRender(renderObject) { writeMaterialBase(renderObject, renderPipeline, uniforms); },
    };
}
