import { IElement } from '../../core/IElement';
import { Uniform } from '../../variables/uniform';
import { GLSLVersion, requireGlslSupport } from '../glslCapabilities';

/**
 * Sampler 抽象基类，表示纹理采样器
 * @internal 库外部不应直接使用，应使用具体子类 Sampler2D、Sampler2DArray 或 DepthSampler
 */
export abstract class Sampler implements IElement
{
    dependencies: IElement[] = [];

    readonly uniform: Uniform;

    /**
     * 是否**只声明纹理**（不生成配套的 sampler）。
     *
     * 手写的 WGSL 里有一类"裸纹理"：\`var tex: texture_2d<f32>;\`——
     * 它只被 \`textureLoad\` 之类读取，不需要 sampler。默认 false（texture + sampler 各一个绑定）。
     */
    readonly textureOnly: boolean;

    constructor(uniform: Uniform, textureOnly = false)
    {
        this.uniform = uniform;
        this.textureOnly = textureOnly;
    }

    /**
     * 检查是否是深度纹理
     */
    isDepthTexture(): boolean
    {
        return false;
    }

    /**
     * 获取 GLSL 中的 sampler 类型名称
     */
    protected abstract getGLSLSamplerType(): string;

    /**
     * 获取 WGSL 中的 texture 类型名称
     */
    protected abstract getWGSLTextureType(): string;

    /**
     * 获取 WGSL 中的 sampler 类型名称。
     *
     * 默认是 `sampler`；比较采样器（`textureSampleCompare` 用）需要 `sampler_comparison`。
     *
     * @returns WGSL sampler 类型名
     */
    protected getWGSLSamplerType(): string
    {
        return 'sampler';
    }

    /**
     * 该采样器在 GLSL 中所需的最低版本（缺省 1）。
     *
     * 纹理数组 / 3D 纹理 / 整数采样器 / 阴影比较采样器在 WebGL1（ES1.00）不可用。
     *
     * @returns 最低 GLSL 版本
     */
    protected getMinGlslVersion(): GLSLVersion
    {
        return 1;
    }

    /**
     * 转换为 GLSL 代码
     */
    toGLSL(): string
    {
        requireGlslSupport(this.getGLSLSamplerType(), this.getMinGlslVersion());
        return `uniform ${this.getGLSLSamplerType()} ${this.uniform.name};`;
    }

    /**
     * 获取采样器统一描述（供统一渲染数据 / 能力矩阵使用）。
     *
     * @returns GLSL / WGSL 采样器类型与绑定信息
     */
    describe(): {
        name: string;
        glslSamplerType: string;
        wgslTextureType: string;
        wgslSamplerType: string;
        textureOnly: boolean;
        isDepth: boolean;
        group: number;
        binding?: number;
    }
    {
        return {
            name: this.uniform.name,
            glslSamplerType: this.getGLSLSamplerType(),
            wgslTextureType: this.getWGSLTextureType(),
            wgslSamplerType: this.getWGSLSamplerType(),
            textureOnly: this.textureOnly,
            isDepth: this.isDepthTexture(),
            group: this.uniform.getEffectiveGroup(),
            binding: this.uniform.getEffectiveBinding(),
        };
    }

    /**
     * 转换为 WGSL 代码
     * 在 WGSL 中，texture 和 sampler 是分离的，需要分别声明
     */
    toWGSL(): string
    {
        const effectiveBinding = this.uniform.getEffectiveBinding() ?? 0;
        const effectiveGroup = this.uniform.getEffectiveGroup();
        // 在 WGSL 中，texture 和 sampler 需要分别声明
        // texture 在 binding，sampler 在 binding+1
        const textureBinding = `@binding(${effectiveBinding}) @group(${effectiveGroup})`;

        // 只声明纹理：不生成配套 sampler（手写的"裸纹理"就是这种形态）
        if (this.textureOnly)
        {
            return `${textureBinding} var ${this.uniform.name}_texture: ${this.getWGSLTextureType()};`;
        }

        const samplerBinding = `@binding(${effectiveBinding + 1}) @group(${effectiveGroup})`;

        return `${textureBinding} var ${this.uniform.name}_texture: ${this.getWGSLTextureType()};\n${samplerBinding} var ${this.uniform.name}: ${this.getWGSLSamplerType()};`;
    }
}
