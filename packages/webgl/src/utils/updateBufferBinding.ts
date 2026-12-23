import { effect, isRef, reactive } from '@feng3d/reactivity';
import { Buffer, BufferBinding, BufferBindingInfo } from '@feng3d/render-api';

/**
 *
 * @param uniformBlock
 * @param uniformData
 *
 * @see https://learnopengl-cn.readthedocs.io/zh/latest/04%20Advanced%20OpenGL/08%20Advanced%20GLSL/#uniform_1
 */
// 按 WebGL 上下文隔离的 UniformBlock 绑定状态：每个上下文独立持有 effect，
// 销毁上下文时停止 effect 并释放，避免 WebGL↔WebGPU 反复切换时累积监听与内存泄漏。
interface GLBindingState
{
    info: BufferBindingInfo;
    effects: { stop: () => void }[];
    /** 仅属于当前 WebGL 上下文的统一块字节缓冲（不写入共享 BufferBinding.bufferView，避免污染 WebGPU 后端）。 */
    bufferView: Uint8Array;
}

/** lazy-init（R2：模块顶层不创建缓存容器）。 */
let glBindingStateMaps: WeakMap<WebGLRenderingContext, WeakMap<BufferBinding, Map<BufferBindingInfo, GLBindingState>>> | null = null;

function getBindingStateMap(gl: WebGLRenderingContext)
{
    if (!glBindingStateMaps)
    {
        glBindingStateMaps = new WeakMap();
    }
    let map = glBindingStateMaps.get(gl);
    if (!map)
    {
        map = new WeakMap<BufferBinding, Map<BufferBindingInfo, GLBindingState>>();
        glBindingStateMaps.set(gl, map);
    }
    return map;
}

/**
 * 释放某个 WebGL 上下文上创建的全部 UniformBlock effect（WebGL 销毁/切换时调用）。
 */
export function disposeGLBindings(gl: WebGLRenderingContext)
{
    glBindingStateMaps?.delete(gl);
    const effects = (gl as unknown as { _bufferBindingEffects?: { stop: () => void }[] })._bufferBindingEffects;
    if (effects)
    {
        effects.forEach((e) => { try { e.stop(); } catch { /* ignore */ } });
        (gl as unknown as { _bufferBindingEffects?: { stop: () => void }[] })._bufferBindingEffects = [];
    }
}

export function updateBufferBinding(gl: WebGLRenderingContext, bufferBindingInfo: BufferBindingInfo, uniformData: BufferBinding): Uint8Array
{
    const stateMap = getBindingStateMap(gl);
    let layoutMap = stateMap.get(uniformData);
    if (!layoutMap)
    {
        layoutMap = new Map<BufferBindingInfo, GLBindingState>();
        stateMap.set(uniformData, layoutMap);
    }
    const existing = layoutMap.get(bufferBindingInfo);

    if (existing)
    {
        return existing.bufferView;
    }

    const state: GLBindingState = { info: bufferBindingInfo, effects: [], bufferView: new Uint8Array(bufferBindingInfo.size) };
    layoutMap.set(bufferBindingInfo, state);
    const effectsList = (gl as unknown as { _bufferBindingEffects?: { stop: () => void }[] })._bufferBindingEffects || [];
    (gl as unknown as { _bufferBindingEffects?: { stop: () => void }[] })._bufferBindingEffects = effectsList;

    //
    const buffer = Buffer.getBuffer(state.bufferView.buffer);
    const offset = state.bufferView.byteOffset;

    const r_uniformData = reactive(uniformData);

    //
    bufferBindingInfo.items.forEach((v) =>
    {
        const { paths, offset: itemInfoOffset, size: itemInfoSize, Cls } = v;

        // 使用 effect 替代 watcher，与 WebGPU 保持一致
        // @边界 effect：外部系统同步（响应式 uniform 数据 → WebGL uniform buffer 字节写入）
        const eff = effect(() =>
        {
            let value: any = uniformData.value;
            let r_value: any = r_uniformData.value; // 监听

            // 解包 Ref/Computed：lights / cameraUniforms / globalUniforms 等 value 可能是响应式 Computed
            if (isRef(value))
            {
                value = value.value;
                // reactive 代理可能已经自动解包，只有仍是 ref 时才取 .value
                if (isRef(r_value)) r_value = r_value.value;
            }

            if (value === undefined) return;

            for (let i = 0; i < paths.length; i++)
            {
                value = value[paths[i]];
                r_value = r_value[paths[i]]; // 监听
                if (value === undefined)
                {
                    return;
                }
            }

            let data: Int16Array | Int32Array | Uint32Array | Float32Array;

            data = toTypedData(value, Cls);

            const writeBuffers = buffer.writeBuffers ?? [];

            writeBuffers.push({ data: data, bufferOffset: offset + itemInfoOffset, size: Math.min(itemInfoSize, data.byteLength) / data.BYTES_PER_ELEMENT });
            reactive(buffer).writeBuffers = writeBuffers;
        });
        state.effects.push(eff);
        effectsList.push(eff);
    });

    return state.bufferView;
}

/**
 * 把 feng3d 纯数据 uniform 值（Color4/Vector3/Matrix4x4/数组/数字）转换为 GL UniformBlock 字节数组。
 */
function toTypedData(value: any, Cls: Float32ArrayConstructor | Int32ArrayConstructor | Uint32ArrayConstructor | Int16ArrayConstructor): Float32Array | Int32Array | Uint32Array | Int16Array
{
    if (typeof value === 'number')
    {
        return new Cls([value]);
    }
    if (value === null || value === undefined)
    {
        return new Cls([0]);
    }
    if (value.constructor && value.constructor.name === Cls.name)
    {
        return value;
    }
    if (Array.isArray(value) || ArrayBuffer.isView(value))
    {
        return new Cls(value as ArrayLike<number>);
    }
    if (typeof value === 'object')
    {
        if (value.elements !== undefined)
        {
            return new Cls(value.elements as ArrayLike<number>);
        }
        if (typeof value.toArray === 'function')
        {
            return new Cls(value.toArray() as ArrayLike<number>);
        }
        if (typeof value.x === 'number')
        {
            return new Cls([value.x, value.y ?? 0, value.z ?? 0, value.w ?? 0]);
        }
        if (typeof value.r === 'number')
        {
            return new Cls([value.r, value.g ?? 0, value.b ?? 0, value.a ?? 1]);
        }
    }
    return new Cls(value);
}
