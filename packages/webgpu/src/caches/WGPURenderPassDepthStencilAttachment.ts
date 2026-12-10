import { computed, Computed, reactive } from '@feng3d/reactivity';
import { CanvasContext } from '../data/CanvasContext';
import { ChainMap } from '../utils/ChainMap';
import { RenderPassDescriptor } from '../data/RenderPassDescriptor';
import { Texture } from '../data/Texture';
import { ReactiveObject } from '../ReactiveObject';
import { WGPUTexture } from './WGPUTexture';
import { WGPUTextureView } from './WGPUTextureView';

import '../data/RenderPassDepthStencilAttachment';

/**
 * 判断深度模板纹理格式是否包含模板（stencil）aspect。
 *
 * WebGPU 规范要求：当纹理格式不包含 stencil aspect 时，不得设置
 * `stencilLoadOp` / `stencilStoreOp`，否则 `BeginRenderPass` 校验失败。
 * 仅有名称中包含 "stencil" 的格式（如 `stencil8`、`depth24plus-stencil8`、
 * `depth32float-stencil8`）才具有 stencil aspect。
 *
 * @param format 深度模板纹理格式
 * @returns 是否包含 stencil aspect
 */
function formatHasStencilAspect(format: string | undefined): boolean
{
    return !!format && format.includes('stencil');
}

/**
 * WebGPU渲染通道深度模板附件缓存管理器
 *
 * 负责管理WebGPU渲染通道深度模板附件的完整生命周期，包括：
 * - 深度模板附件的创建和配置
 * - 响应式监听深度模板附件参数变化
 * - 自动重新创建深度模板附件当依赖变化时
 * - 自动生成深度纹理的管理
 * - 深度模板附件实例的缓存和复用
 * - 资源清理和内存管理
 *
 * 主要功能：
 * 1. **深度模板附件管理** - 自动创建和配置GPU深度模板附件
 * 2. **自动深度纹理生成** - 当未提供深度纹理时自动生成
 * 3. **响应式更新** - 监听深度模板附件参数变化，自动重新创建
 * 4. **实例缓存** - 使用WeakMap缓存深度模板附件实例，避免重复创建
 * 5. **资源管理** - 自动处理深度模板附件和自动生成纹理的清理
 * 6. **尺寸同步** - 自动同步纹理尺寸到渲染通道描述符
 * 7. **生命周期管理** - 统一管理自动生成深度纹理的创建和销毁
 *
 * 使用场景：
 * - 渲染管线中的深度测试
 * - 模板测试和模板写入
 * - 深度预渲染和深度缓冲
 * - 阴影映射和深度图生成
 * - 渲染通道的深度配置管理
 */
export class WGPURenderPassDepthStencilAttachment extends ReactiveObject
{
    /**
     * WebGPU渲染通道深度模板附件对象
     *
     * 这是实际的GPU深度模板附件实例，用于在渲染通道中指定深度和模板测试目标。
     * 当深度模板附件配置发生变化时，此对象会自动重新创建。
     */
    get gpuRenderPassDepthStencilAttachment()
    {
        return this._computedGpuRenderPassDepthStencilAttachment.value;
    }

    /**
     * 深度模板附件计算结果。
     *
     * 渲染通道未配置深度模板附件时结果为 `null`（见下方 computed 的空值分支），
     * 调用方（WGPURenderPassDescriptor）用真值判断决定是否写入渲染通道描述符。
     */
    private _computedGpuRenderPassDepthStencilAttachment!: Computed<GPURenderPassDepthStencilAttachment | null>;

    /**
     * 构造函数
     *
     * 创建深度模板附件管理器实例，并设置响应式监听。
     *
     * @param device GPU设备实例，用于创建深度模板附件
     * @param depthStencilAttachment 深度模板附件配置对象，包含视图和操作参数
     * @param descriptor 渲染通道描述符，用于获取附件尺寸等参数
     * @param canvasContext 画布上下文，用于监听画布切换
     */
    constructor(device: GPUDevice, descriptor: RenderPassDescriptor, canvasContext?: CanvasContext)
    {
        super();

        // 设置深度模板附件创建和更新逻辑
        this._onCreate(device, descriptor, canvasContext);
        //
        WGPURenderPassDepthStencilAttachment.map.set([device, descriptor, canvasContext], this);
        this.destroyCall(() =>
        {
            WGPURenderPassDepthStencilAttachment.map.delete([device, descriptor, canvasContext]);
        });
    }

    /**
     * 设置深度模板附件创建和更新逻辑
     *
     * 使用响应式系统监听深度模板附件配置变化，自动重新创建深度模板附件。
     * 当深度模板附件参数或渲染通道描述符发生变化时，会触发深度模板附件的重新创建。
     * 支持自动生成深度纹理，当未提供深度纹理时自动创建。
     * 直接管理自动生成深度纹理的生命周期，确保资源正确清理。
     *
     * @param device GPU设备实例
     * @param depthStencilAttachment 深度模板附件配置对象
     * @param descriptor 渲染通道描述符
     * @param canvasContext 画布上下文，用于监听画布切换
     */
    private _onCreate(device: GPUDevice, descriptor: RenderPassDescriptor, canvasContext?: CanvasContext)
    {
        const r_descriptor = reactive(descriptor);

        // 自动生成的深度纹理实例，用于管理深度纹理的生命周期
        let autoCreateDepthTexture: WGPUTexture;

        // 监听深度模板附件配置变化，自动重新创建深度模板附件
        this._computedGpuRenderPassDepthStencilAttachment = computed(() =>
        {
            //
            const r_depthStencilAttachment = r_descriptor.depthStencilAttachment;
            // 响应式代理与原始对象指向同一字段：代理非空必然意味着原始字段非空。
            // 再取一次原始对象用于类型收窄（raw 读取不建立依赖，响应式依赖由上面的代理读取建立）。
            const depthStencilAttachment = descriptor.depthStencilAttachment;

            if (!r_depthStencilAttachment || !depthStencilAttachment)
            {
                return null;
            }

            let textureView: GPUTextureView;

            // 深度模板纹理的实际格式，用于判断是否包含 stencil aspect。
            // 自动生成纹理使用 'depth24plus'（无 stencil），外部纹理取自其 descriptor.format。
            let depthStencilFormat: string | undefined;

            // 如果提供了深度纹理视图，使用现有的纹理视图
            // （同时读取代理与非空原始字段：前者建立响应式依赖，后者用于类型收窄）
            if (r_depthStencilAttachment.view && depthStencilAttachment.view)
            {
                // 获取深度纹理视图实例；getInstance 仅在 view 为空时返回 undefined，
                // 该分支已保证 view 存在，故实例必然存在。
                const wGPUTextureView = WGPUTextureView.getInstance(device, depthStencilAttachment.view);

                textureView = wGPUTextureView!.textureView;

                // 记录外部纹理的格式，用于判断是否支持 stencil 操作。
                // TextureLike 是 Texture | CanvasTexture 联合类型，仅 Texture 拥有 descriptor；
                // 深度附件不会是 CanvasTexture，这里安全取用。
                const viewTexture = depthStencilAttachment.view.texture as Texture | undefined;

                depthStencilFormat = viewTexture?.descriptor?.format;
            }
            // 如果没有提供深度纹理视图，自动生成一个
            else
            {
                // 附件尺寸由 WGPURenderPassDescriptor 的 computedAttachmentSize 从附件纹理回填；
                // 该值缺省时原实现会在读取 width 处抛 TypeError，断言不改变该运行时语义。
                const r_attachmentSize = r_descriptor.attachmentSize!;

                // 监听渲染通道描述符的附件尺寸变化
                r_attachmentSize.width;
                r_attachmentSize.height;
                r_descriptor.sampleCount;

                // 监听 canvasId 变化以触发深度纹理重建
                if (canvasContext)
                {
                    (reactive(canvasContext) as CanvasContext).canvasId;
                }

                // 自动生成纹理使用 depth24plus 格式（仅深度，无 stencil aspect）
                depthStencilFormat = 'depth24plus';

                // 创建自动生成的深度纹理配置
                const autoDepthTexture: Texture = {
                    descriptor: {
                        label: '自动生成的深度纹理',
                        size: [r_attachmentSize.width, r_attachmentSize.height],
                        format: 'depth24plus',
                        sampleCount: descriptor.sampleCount,
                    },
                };

                // 删除旧的深度纹理
                autoCreateDepthTexture?.destroy();
                // 创建自动生成的深度纹理实例，直接管理其生命周期
                autoCreateDepthTexture = WGPUTexture.getInstance(device, autoDepthTexture);
                // 直接从GPU纹理创建视图，避免额外的纹理视图缓存
                textureView = autoCreateDepthTexture.gpuTexture.createView();
            }

            // 创建深度模板附件配置
            const gpuRenderPassDepthStencilAttachment: GPURenderPassDepthStencilAttachment = {
                view: textureView,
            };

            gpuRenderPassDepthStencilAttachment.depthClearValue = r_depthStencilAttachment.depthClearValue ?? 1;
            gpuRenderPassDepthStencilAttachment.depthLoadOp = r_depthStencilAttachment.depthLoadOp ?? 'clear';
            gpuRenderPassDepthStencilAttachment.depthStoreOp = r_depthStencilAttachment.depthStoreOp ?? 'store';
            gpuRenderPassDepthStencilAttachment.depthReadOnly = r_depthStencilAttachment.depthReadOnly ?? false;

            // 仅当纹理格式包含 stencil aspect 时才设置 stencil 操作。
            // WebGPU 规范要求：不包含 stencil aspect 的纹理（如 depth24plus、depth32float）
            // 不得设置 stencilLoadOp/stencilStoreOp，否则 BeginRenderPass 校验失败。
            if (formatHasStencilAspect(depthStencilFormat))
            {
                if (r_depthStencilAttachment.stencilClearValue)
                {
                    gpuRenderPassDepthStencilAttachment.stencilClearValue = depthStencilAttachment.stencilClearValue;
                }

                if (r_depthStencilAttachment.stencilLoadOp)
                {
                    gpuRenderPassDepthStencilAttachment.stencilLoadOp = depthStencilAttachment.stencilLoadOp;
                }

                if (r_depthStencilAttachment.stencilStoreOp)
                {
                    gpuRenderPassDepthStencilAttachment.stencilStoreOp = depthStencilAttachment.stencilStoreOp;
                }

                if (r_depthStencilAttachment.stencilReadOnly)
                {
                    gpuRenderPassDepthStencilAttachment.stencilReadOnly = depthStencilAttachment.stencilReadOnly;
                }
            }

            // 更新深度模板附件引用
            return gpuRenderPassDepthStencilAttachment;
        });

        // 注册销毁回调，确保在对象销毁时清理自动生成的深度纹理
        this.destroyCall(() =>
        {
            // 销毁自动生成的深度纹理
            autoCreateDepthTexture?.destroy();
        });
    }

    /**
     * 获取或创建深度模板附件实例
     *
     * 使用单例模式管理深度模板附件实例，避免重复创建相同的深度模板附件。
     * 如果缓存中已存在对应的实例，则直接返回；否则创建新实例并缓存。
     *
     * @param device GPU设备实例
     * @param depthStencilAttachment 深度模板附件配置对象
     * @param descriptor 渲染通道描述符
     * @param canvasContext 画布上下文
     * @returns 深度模板附件实例
     */
    static getInstance(device: GPUDevice, descriptor: RenderPassDescriptor, canvasContext?: CanvasContext)
    {
        // 尝试从缓存中获取现有实例，如果不存在则创建新实例
        return this.map.get([device, descriptor, canvasContext]) || new WGPURenderPassDepthStencilAttachment(device, descriptor, canvasContext);
    }

    // 缓存键中的 canvasContext 与构造参数/ getInstance 参数一致，均可缺省，故键元组如实包含 undefined

    /**
     * 实例缓存的存储（R2，issue #614：缓存一律 lazy-init，不在 import 时分配）。
     */
    private static _map: ChainMap<[GPUDevice, RenderPassDescriptor, CanvasContext | undefined], WGPURenderPassDepthStencilAttachment> | null = null;

    /** 实例缓存（首次访问时创建） */
    private static get map(): ChainMap<[GPUDevice, RenderPassDescriptor, CanvasContext | undefined], WGPURenderPassDepthStencilAttachment>
    {
        if (!WGPURenderPassDepthStencilAttachment._map) WGPURenderPassDepthStencilAttachment._map = new ChainMap();

        return WGPURenderPassDepthStencilAttachment._map;
    }
}
