import { getBuildParam } from '../core/buildShader';
import { IElement, ShaderValue } from '../core/IElement';

/**
 * 插值类型
 * - 'perspective': 透视校正插值（默认）
 * - 'linear': 线性插值（无透视校正）
 * - 'flat': 平面插值（不插值，使用第一个顶点的值）
 */
export type InterpolationType = 'perspective' | 'linear' | 'flat';

/**
 * 插值采样方式
 * - 'center': 在像素中心采样（默认）
 * - 'centroid': 在图元覆盖区域的质心采样，避免边缘外推
 * - 'sample': 每个采样点独立采样
 */
export type InterpolationSampling = 'center' | 'centroid' | 'sample';

/**
 * Varying 选项
 */
export interface VaryingOptions
{
    /** WGSL location（可选，不指定则自动分配） */
    location?: number;
    /** 插值类型（默认 'perspective'） */
    interpolation?: InterpolationType;
    /** 插值采样方式（默认 'center'） */
    sampling?: InterpolationSampling;
}

/**
 * Varying 类，表示在 vertex 和 fragment shader 之间传递的变量
 *
 * 使用方式：`const v_uv = varying('v_uv', vec2())`
 *
 * 使用 centroid 插值：`const v_attr = varying('v_attr', float(), { sampling: 'centroid' })`
 *
 * @internal 库外部不应直接使用 `new Varying()`，应使用 `varying()` 函数
 */
export class Varying implements IElement
{
    dependencies: IElement[] = [];

    /** 变量名称 */
    name: string;

    /** 值类型（由 vec2/vec3/vec4 等函数设置） */
    value?: ShaderValue;

    /** 显式指定的 location */
    readonly location?: number;

    /** 插值类型 */
    readonly interpolation: InterpolationType;

    /** 插值采样方式 */
    readonly sampling: InterpolationSampling;

    /** 自动分配的 location */
    private _autoLocation?: number;

    constructor(name: string, options?: VaryingOptions | number)
    {
        this.name = name;
        // 兼容旧 API：如果第二个参数是数字，视为 location
        if (typeof options === 'number')
        {
            this.location = options;
            this.interpolation = 'perspective';
            this.sampling = 'center';
        }
        else
        {
            this.location = options?.location;
            this.interpolation = options?.interpolation ?? 'perspective';
            this.sampling = options?.sampling ?? 'center';
        }
    }

    /**
     * 按当前着色器阶段给出引用文本（{@link VariableHost.getStageReference} 的约定）。
     *
     * vertex 侧是 `output.<name>`、fragment 侧是 `input.<name>`。
     *
     * 存在的理由：`float(varying('x', 0))` 这类调用创建的是**独立的新值**，
     * 它只经 `bindToVariableHost` 拿到裸名——原先会丢掉阶段前缀
     * （实测生成裸 `mipLevel` 而非 `input.mipLevel`）。实现本方法后，
     * 这条路径也能拿到正确前缀。
     *
     * @param stage 当前阶段（'vertex' / 'fragment'）
     * @returns 引用文本
     */
    getStageReference(stage: string): string
    {
        return stage === 'fragment' ? `input.${this.name}` : `output.${this.name}`;
    }

    /**
     * GLSL 中的变量名。
     *
     * GLSL 的 varying 是文件级扁平命名空间，直接使用裸名会与局部变量（如标准顶点着色器的
     * `worldPosition`）或 uniform 冲突；统一加 `v_` 前缀避免碰撞（顶点/片元声明与引用一致）。
     *
     * @returns GLSL 变量名
     */
    getGLSLName(): string
    {
        return `v_${this.name}`;
    }

    /**
     * GLSL 中的引用文本（{@link VariableHost.getGLSLReference} 的约定）。
     *
     * @returns GLSL 变量名
     */
    getGLSLReference(): string
    {
        return this.getGLSLName();
    }

    /**
     * 设置自动分配的 location（内部使用）
     */
    setAutoLocation(location: number): void
    {
        this._autoLocation = location;
    }

    /**
     * 获取实际使用的 location（优先使用显式指定的，否则使用自动分配的）
     */
    getEffectiveLocation(): number
    {
        return this.location !== undefined ? this.location : (this._autoLocation ?? 0);
    }

    /**
     * 获取 GLSL 插值限定符
     */
    private getGLSLInterpolationQualifier(): string
    {
        const qualifiers: string[] = [];

        // flat 插值
        if (this.interpolation === 'flat')
        {
            qualifiers.push('flat');
        }
        // noperspective（线性插值）
        else if (this.interpolation === 'linear')
        {
            qualifiers.push('noperspective');
        }
        // perspective 是默认的，不需要限定符

        // centroid 采样
        if (this.sampling === 'centroid')
        {
            qualifiers.push('centroid');
        }
        // sample 采样
        else if (this.sampling === 'sample')
        {
            qualifiers.push('sample');
        }
        // center 是默认的，不需要限定符

        return qualifiers.length > 0 ? qualifiers.join(' ') + ' ' : '';
    }

    /**
     * 转换为 GLSL 代码（用于声明）
     */
    toGLSL(): string
    {
        if (!this.value)
        {
            throw new Error(`Varying '${this.name}' 没有设置 value，无法生成 GLSL。`);
        }
        const glslType = this.value.glslType;
        const buildParam = getBuildParam();
        const version = buildParam.version ?? 1;
        const stage = buildParam.stage;
        const glslName = this.getGLSLName();

        if (version === 2)
        {
            // WebGL 2.0 中，varyings（顶点到片段的变量）不需要 layout(location)
            // 只需要使用 out（vertex shader）或 in（fragment shader）
            const inOut = stage === 'vertex' ? 'out' : 'in';
            const interpolation = this.getGLSLInterpolationQualifier();

            return `${interpolation}${inOut} ${glslType} ${glslName};`;
        }
        else
        {
            // WebGL 1.0 不支持插值限定符
            return `varying ${glslType} ${glslName};`;
        }
    }

    /**
     * 获取 WGSL @interpolate 属性
     */
    private getWGSLInterpolateAttribute(): string
    {
        // flat 插值不需要 sampling
        if (this.interpolation === 'flat')
        {
            return '@interpolate(flat)';
        }

        // 如果使用默认设置，不需要 @interpolate 属性
        if (this.interpolation === 'perspective' && this.sampling === 'center')
        {
            return '';
        }

        // 构建 @interpolate 属性
        return `@interpolate(${this.interpolation}, ${this.sampling})`;
    }

    /**
     * 转换为 WGSL 代码（用于结构体字段定义）
     */
    toWGSL(): string
    {
        if (!this.value)
        {
            throw new Error(`Varying '${this.name}' 没有设置 value，无法生成 WGSL。`);
        }
        const wgslType = this.value.wgslType;
        const effectiveLocation = this.getEffectiveLocation();
        const location = `@location(${effectiveLocation})`;
        const interpolate = this.getWGSLInterpolateAttribute();

        if (interpolate)
        {
            return `${location} ${interpolate} ${this.name}: ${wgslType}`;
        }

        return `${location} ${this.name}: ${wgslType}`;
    }

    /**
     * 获取变量名（用于在着色器代码中引用）
     */
    getVarName(): string
    {
        return this.name;
    }
}

/**
 * 定义 varying 变量
 *
 * 使用方式：
 * - `const vColorVar = varying('vColor')` - 创建 varying 宿主，location 自动分配
 * - `const vColorVar = varying('vColor', 0)` - 指定 location
 * - `const vColor = vec4(varying('vColor'))` - 创建 vec4 类型的值并关联到 varying
 * - `const vId = int(varying('v_id', { interpolation: 'flat' }))` - 使用 flat 插值
 *
 * varying 的类型在用 `vec2/vec3/vec4/float/int` 等类型构造函数包装时确定，
 * 此时构造函数会将自身设置为 varying 的 `value`。
 *
 * @param name varying 名称
 * @param options 可选的 location 数字或 VaryingOptions
 * @returns Varying 宿主实例
 */
export function varying(name: string): Varying;
export function varying(name: string, location: number): Varying;
export function varying(name: string, options: VaryingOptions): Varying;
export function varying(name: string, options?: VaryingOptions | number): Varying
{
    // 创建 Varying 宿主实例，类型由后续的 vecN(varying) 等调用确定
    return new Varying(name, options);
}

