import { isRef, UnReadonly } from '@feng3d/reactivity';
import { BindingResources, Buffer, BufferBinding, RenderPipeline, Sampler, Texture, TextureView, TypedArray } from '@feng3d/render-api';
import { getGLBuffer } from '../../caches/getGLBuffer';
import { getGLProgram } from '../../caches/getGLProgram';
import { GLUniformBufferType } from '../../const/GLUniformType';
import { isWebGL2Context } from '../../data/Capabilities';
import { SamplerTexture } from '../../data/SamplerTexture';
import { updateBufferBinding } from '../../utils/updateBufferBinding';
import { runSamplerTexture } from '../runSamplerTexture';
import { runUniform } from '../runUniform';

/**
 * 解包 Ref / Computed / BufferBinding 等包装，得到原始 uniform 值。
 *
 * @param value 原始或包装值
 * @returns 解包后的值
 */
function unwrapUniformValue(value: unknown): unknown
{
    let current = value;
    let guard = 0;
    while (current && typeof current === 'object' && guard++ < 8)
    {
        if (isRef(current))
        {
            current = (current as { value: unknown }).value;
            continue;
        }
        const obj = current as Record<string, unknown>;
        if ('value' in obj && !Array.isArray(current) && !ArrayBuffer.isView(current)
            && !('x' in obj) && !('r' in obj) && !('elements' in obj) && !('texture' in obj))
        {
            current = obj.value;
            continue;
        }
        break;
    }

    return current;
}

/**
 * 按 uniform 路径（如 `material_uniforms.u_diffuseInput`）解出绑定值。
 *
 * WebGL2 的 struct uniform 走 UBO，不进入此路径；WebGL1 的普通 struct uniform
 * 由 gl.getActiveUniform 返回 `instance.member` 形式，这里按路径解包。
 *
 * @param bindingResources 绑定资源
 * @param paths uniform 路径
 * @returns 绑定值（未找到时 undefined）
 */
function resolveUniformValue(bindingResources: BindingResources, paths: string[]): unknown
{
    if (!paths.length) return undefined;
    let value: unknown = bindingResources[paths[0]];
    if (value === undefined) return undefined;
    if (paths.length === 1)
    {
        return value;
    }
    value = unwrapUniformValue(value);
    for (let i = 1; i < paths.length; i++)
    {
        if (value === undefined || value === null) return undefined;
        value = (value as Record<string, unknown>)[paths[i]];
    }

    return value;
}

/**
 * 检查是否是 TextureView 格式（包含 texture 属性）
 */
function isTextureView(value: any): value is TextureView
{
    return value && typeof value === 'object' && 'texture' in value;
}

/**
 * 检查是否是 Sampler 对象
 */
function isSampler(value: any): value is Sampler
{
    return value && typeof value === 'object' && !('texture' in value) && !('value' in value) && !('buffer' in value);
}

/**
 * 检查是否是 Texture 类型（不是 CanvasTexture）
 */
function isTexture(value: any): value is Texture
{
    return value && typeof value === 'object' && 'descriptor' in value;
}

/**
 * 尝试从展开的格式中获取 SamplerTexture
 * 如果找到 name_texture 和 name，且它们分别是 TextureView 和 Sampler，则合并为 SamplerTexture
 */
function getSamplerTextureFromExpanded(bindingResources: BindingResources, name: string): SamplerTexture | undefined
{
    const textureKey = `${name}_texture`;
    const samplerKey = name;

    const textureValue = bindingResources[textureKey];
    const samplerValue = bindingResources[samplerKey];

    if (textureValue && samplerValue && isTextureView(textureValue) && isSampler(samplerValue))
    {
        // 确保 texture 是 Texture 类型（不是 CanvasTexture）
        if (isTexture(textureValue.texture))
        {
            return {
                texture: textureValue.texture,
                sampler: samplerValue,
            };
        }
    }

    return undefined;
}

/**
 * 激活常量
 */
export function runUniforms(gl: WebGLRenderingContext, pipeline: RenderPipeline, bindingResources: BindingResources)
{
    const webGLProgram = getGLProgram(gl, pipeline);

    webGLProgram.uniforms.forEach((uniformInfo) =>
    {
        const { name, type, items, isTexture, inBlock } = uniformInfo;

        if (inBlock) return;

        items.forEach((v) =>
        {
            const { paths } = v;

            if (isTexture)
            {
                let uniformData = bindingResources[paths[0]] as unknown;

                for (let i = 1; i < paths.length; i++)
                {
                    uniformData = (uniformData as Record<string, unknown>)?.[paths[i]];
                }

                // 如果是纹理，检查 uniformData 是否是有效的 SamplerTexture
                // 如果不是（undefined 或只是 Sampler），尝试从展开的格式中获取
                const isSamplerTexture = uniformData && typeof uniformData === 'object' && 'texture' in uniformData;

                if (!isSamplerTexture)
                {
                    // 尝试从展开的格式中获取
                    const expandedData = getSamplerTextureFromExpanded(bindingResources, paths[0]);

                    if (expandedData)
                    {
                        uniformData = expandedData;
                    }
                }

                if (!uniformData)
                {
                    console.error(`沒有找到Texture Uniform ${name} 數據！`);

                    return;
                }

                runSamplerTexture(gl, v, uniformData as SamplerTexture);
            }
            else
            {
                const uniformValue = resolveUniformValue(bindingResources, paths);

                if (uniformValue === undefined)
                {
                    console.error(`沒有找到Uniform ${name} 數據！`);

                    return;
                }

                runUniform(gl, type as GLUniformBufferType, v, { value: uniformValue } as BufferBinding);
            }
        });
    });

    if (isWebGL2Context(gl))
    {
        const gl2 = gl as WebGL2RenderingContext;
        webGLProgram.uniformBlocks?.forEach((uniformBlock) =>
        {
            const { name, instanceName, index } = uniformBlock;
            // 依次尝试：块名 / uniform 实例名（TSL）/ 块名首字母小写（历史手写约定）
            const lowerName = name.charAt(0).toLowerCase() + name.slice(1);
            let uniformData = (bindingResources[name]
                ?? (instanceName ? bindingResources[instanceName] : undefined)
                ?? bindingResources[lowerName]) as TypedArray | BufferBinding;

            if (uniformData === undefined)
            {
                throw new Error(`没有找到 UniformBlock "${name}"（实例 ${instanceName ?? lowerName}）的数据，请检查 bindingResources 中是否包含 "${name}"、${instanceName ? `"${instanceName}" 或 ` : ''}"${lowerName}" 键。`);
            }

            //
            let typedArray = uniformData as TypedArray;

            if (!(typedArray.buffer && typedArray.BYTES_PER_ELEMENT))
            {
                const bufferBinding = uniformData as BufferBinding;

                typedArray = updateBufferBinding(gl, uniformBlock.bufferBindingInfo, bufferBinding) as unknown as TypedArray;
            }
            const buffer = Buffer.getBuffer(typedArray.buffer);

            (buffer as UnReadonly<Buffer>).label = buffer.label || (`UniformBuffer ${name}`);

            const offset = typedArray.byteOffset;
            const size = uniformBlock.bufferBindingInfo.size;

            //
            const webGLBuffer = getGLBuffer(gl, buffer, 'UNIFORM_BUFFER', 'DYNAMIC_DRAW');

            gl2.bindBufferRange(gl2.UNIFORM_BUFFER, index, webGLBuffer, offset, size);
        });
    }
}

