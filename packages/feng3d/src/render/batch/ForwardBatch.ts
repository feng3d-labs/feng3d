import type { Matrix4x4Like } from '@feng3d/math';
import type { RenderPipeline } from '@feng3d/webgpu';

/** 前向渲染批处理实例数据在 bindingResources 中的名称。 */
export const FORWARD_BATCH_TRANSFORM_BINDING = 'forwardBatchTransformStorage';

/** 每条实例数据包含模型矩阵与逆转置矩阵，共 32 个 float。 */
export const FORWARD_BATCH_TRANSFORM_STRIDE = 32;

/** 实例缓冲区初始容量。 */
const FORWARD_BATCH_INITIAL_CAPACITY = 64;

/** 单条实例的模型矩阵数据。 */
export interface ForwardBatchTransform
{
    /** 世界（或眼相对）模型矩阵。 */
    readonly modelMatrix: Matrix4x4Like;

    /** 模型矩阵的逆转置，用于法线。 */
    readonly inverseTransposeModelMatrix: Matrix4x4Like;
}

/**
 * 计算实例缓冲区容量。
 *
 * 不足时按 64、128、256… 翻倍增长；容量足够时保持不变。容量只增不减，避免对象数量
 * 小幅波动时反复换 GPU buffer。
 *
 * @param required 当前需要的实例数
 * @param current 当前容量
 * @returns 不小于 `required` 的容量
 */
export function getForwardBatchBufferCapacity(required: number, current = 0): number
{
    if (required <= current) return current;

    let capacity = Math.max(FORWARD_BATCH_INITIAL_CAPACITY, current);
    while (capacity < required)
    {
        capacity *= 2;
    }

    return capacity;
}

/**
 * 把模型矩阵写入实例数据。
 *
 * 每个实例占 32 个 float：前 16 个为模型矩阵，后 16 个为逆转置矩阵。矩阵按 WebGPU/WGSL
 * 的列主序直接写入。
 *
 * @param target 实例数据数组
 * @param instances 本批实例
 * @param offset 起始实例下标
 * @returns 写入的实例数量
 */
export function writeForwardBatchTransforms(
    target: Float32Array,
    instances: readonly ForwardBatchTransform[],
    offset = 0,
): number
{
    const requiredLength = (offset + instances.length) * FORWARD_BATCH_TRANSFORM_STRIDE;
    if (target.length < requiredLength)
    {
        throw new Error(`[ForwardBatch] 实例缓冲区容量不足：需要 ${requiredLength} 个 float，实际 ${target.length}`);
    }

    for (let i = 0; i < instances.length; i++)
    {
        const instance = instances[i];
        const matrixOffset = (offset + i) * FORWARD_BATCH_TRANSFORM_STRIDE;
        const model = instance.modelMatrix.elements;
        const inverseTranspose = instance.inverseTransposeModelMatrix.elements;

        for (let element = 0; element < 16; element++)
        {
            target[matrixOffset + element] = model[element];
            target[matrixOffset + 16 + element] = inverseTranspose[element];
        }
    }

    return instances.length;
}

/**
 * 选出不会与现有 group 0 binding 冲突的 storage buffer 槽位。
 *
 * @param vertexWGSL 顶点着色器
 * @param fragmentWGSL 可选的片段着色器
 * @returns 可用槽位；解析不到时从 0 开始
 */
export function findForwardBatchBindingSlot(vertexWGSL: string, fragmentWGSL?: string): number
{
    let maxBinding = -1;
    const pattern = /@group\s*\(\s*0\s*\)\s*@binding\s*\(\s*(\d+)\s*\)/g;

    for (const code of [vertexWGSL, fragmentWGSL])
    {
        if (!code) continue;

        for (const match of code.matchAll(pattern))
        {
            maxBinding = Math.max(maxBinding, Number(match[1]));
        }
    }

    return maxBinding + 1;
}

/**
 * 从普通顶点着色器派生实例化变体。
 *
 * 变体保留原 uniform、纹理与片元阶段，只把 `transform.u_modelMatrix` /
 * `transform.u_ITModelMatrix` 的读取替换为按 `instance_index` 索引的只读 storage buffer。
 * 派生失败时返回 `null`，调用方应回退到逐对象绘制。
 *
 * @param sourceWGSL 原顶点着色器
 * @param bindingSlot storage buffer 的 group 0 binding 槽位
 * @returns 实例化顶点着色器；无法安全派生时返回 `null`
 */
export function createForwardBatchVertexWGSL(sourceWGSL: string, bindingSlot: number): string | null
{
    if (!/@builtin\s*\(\s*instance_index\s*\)/.test(sourceWGSL)) return derive(sourceWGSL, bindingSlot);

    return null;
}

function derive(sourceWGSL: string, bindingSlot: number): string | null
{
    const modelPattern = /\btransform\s*\.\s*u_modelMatrix\b/g;
    const inverseTransposePattern = /\btransform\s*\.\s*u_ITModelMatrix\b/g;
    if (!modelPattern.test(sourceWGSL)) return null;

    modelPattern.lastIndex = 0;
    inverseTransposePattern.lastIndex = 0;

    const vertexPattern = /@vertex\s+fn\s+([A-Za-z_]\w*)\s*\(([\s\S]*?)\)\s*->/;
    const vertexMatch = vertexPattern.exec(sourceWGSL);
    if (!vertexMatch) return null;

    const instanceIndexName = 'forwardBatchInstanceIndex';
    const storageName = FORWARD_BATCH_TRANSFORM_BINDING;
    const parameters = vertexMatch[2].trim();
    const instanceParameter = `@builtin(instance_index) ${instanceIndexName}: u32`;
    const nextParameters = parameters.length === 0
        ? instanceParameter
        : parameters.endsWith(',')
            ? `${parameters} ${instanceParameter}`
            : `${parameters}, ${instanceParameter}`;
    const openParenthesisOffset = vertexMatch[0].indexOf('(');
    const signatureStart = vertexMatch.index + openParenthesisOffset + 1;
    const signatureEnd = signatureStart + vertexMatch[2].length;

    let result = sourceWGSL.slice(0, signatureStart)
        + nextParameters
        + sourceWGSL.slice(signatureEnd);

    result = result.replace(
        modelPattern,
        `${storageName}[${instanceIndexName}].u_modelMatrix`,
    );
    result = result.replace(
        inverseTransposePattern,
        `${storageName}[${instanceIndexName}].u_ITModelMatrix`,
    );

    const declarations = [
        'struct ForwardBatchTransformData',
        '{',
        '    u_modelMatrix: mat4x4<f32>,',
        '    u_ITModelMatrix: mat4x4<f32>,',
        '}',
        `@group(0) @binding(${bindingSlot}) var<storage, read> ${storageName}: array<ForwardBatchTransformData>;`,
        '',
        '',
    ].join('\n');

    const vertexEntryIndex = result.search(/@vertex\s+fn\s+/);
    if (vertexEntryIndex < 0) return null;

    return result.slice(0, vertexEntryIndex) + declarations + result.slice(vertexEntryIndex);
}

/**
 * 为批次生成实例化渲染管线。
 *
 * @param source 原材质渲染管线
 * @param bindingSlot storage buffer 槽位
 * @returns 派生管线；原顶点着色器不支持实例变换时返回 `null`
 */
export function createForwardBatchPipeline(source: RenderPipeline, bindingSlot: number): RenderPipeline | null
{
    const sourceWGSL = source.vertex.wgsl ?? source.vertex.code;
    if (!sourceWGSL) return null;

    const vertexWGSL = createForwardBatchVertexWGSL(sourceWGSL, bindingSlot);
    if (!vertexWGSL) return null;

    return {
        label: `${source.label ?? 'RenderPipeline'} [ForwardBatch]`,
        vertex: {
            wgsl: vertexWGSL,
            entryPoint: source.vertex.entryPoint,
            constants: source.vertex.constants,
        },
        fragment: source.fragment,
        primitive: source.primitive,
        depthStencil: source.depthStencil,
        multisample: source.multisample,
        _version: source._version,
    };
}
