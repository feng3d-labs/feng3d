import { computed, Computed, reactive } from '@feng3d/reactivity';
import { CanvasContext } from '../data/CanvasContext';
import { ChainMap } from '../utils/ChainMap';
import { RenderPassColorAttachment } from '../data/RenderPassColorAttachment';
import { RenderPassDescriptor } from '../data/RenderPassDescriptor';
import { RenderPassFormat } from '../internal/RenderPassFormat';
import { ReactiveObject } from '../ReactiveObject';
import { WGPURenderPassColorAttachment } from './WGPURenderPassColorAttachment';
import { WGPURenderPassDepthStencilAttachment } from './WGPURenderPassDepthStencilAttachment';
import { WGPUTextureLike } from './WGPUTextureLike';
import { WGPUTimestampQuery } from './WGPUTimestampQuery';

export class WGPURenderPassDescriptor extends ReactiveObject
{
    get gpuRenderPassDescriptor()
    {
        return this._computedGpuRenderPassDescriptor.value;
    }

    private _computedGpuRenderPassDescriptor!: Computed<GPURenderPassDescriptor>;

    get renderPassFormat()
    {
        return this._computedRenderPassFormat.value;
    }

    private _computedRenderPassFormat!: Computed<RenderPassFormat>;

    constructor(device: GPUDevice, descriptor: RenderPassDescriptor, canvasContext?: CanvasContext)
    {
        super();

        this._onCreate(device, descriptor, canvasContext);
        //
        WGPURenderPassDescriptor.map.set([device, descriptor, canvasContext], this);
        this.destroyCall(() =>
        {
            WGPURenderPassDescriptor.map.delete([device, descriptor, canvasContext]);
        });
    }

    private _onCreate(device: GPUDevice, descriptor: RenderPassDescriptor, canvasContext?: CanvasContext)
    {
        const r_descriptor = reactive(descriptor);

        // 动态计算附件尺寸的 computed，监听 canvasContext 变化
        const computedAttachmentSize = computed(() =>
        {
            // 监听 canvasContext 变化
            if (canvasContext)
            {
                (reactive(canvasContext) as CanvasContext).canvasId;
            }

            // 颜色附件数组：仓库内所有 RenderPassDescriptor 构造点均提供该字段（含空数组，
            // 见 View.ts / ShadowRenderer.ts）；原实现无条件迭代它，缺省时即抛 TypeError，
            // 故此处按“必然提供”处理。
            const colorAttachments = descriptor.colorAttachments!;

            // 从第一个颜色附件的纹理获取尺寸
            for (const colorAttachment of colorAttachments)
            {
                const view = colorAttachment.view || (canvasContext && colorAttachments[0] === colorAttachment ? { texture: { context: canvasContext } } : undefined);

                if (view?.texture)
                {
                    const gpuTextureLike = WGPUTextureLike.getInstance(device, view.texture);
                    const gpuTexture = gpuTextureLike.gpuTexture;

                    // 每次都创建新对象，确保变化时触发更新
                    const size = { width: gpuTexture.width, height: gpuTexture.height };

                    r_descriptor.attachmentSize = size;

                    return size;
                }
            }

            // 从深度模板附件的纹理获取尺寸
            if (descriptor.depthStencilAttachment?.view?.texture)
            {
                const gpuTextureLike = WGPUTextureLike.getInstance(device, descriptor.depthStencilAttachment.view.texture);
                const gpuTexture = gpuTextureLike.gpuTexture;

                const size = { width: gpuTexture.width, height: gpuTexture.height };

                r_descriptor.attachmentSize = size;

                return size;
            }

            // 如果已手动设置 attachmentSize，使用它
            if (descriptor.attachmentSize)
            {
                r_descriptor.attachmentSize;

                return descriptor.attachmentSize;
            }

            return descriptor.attachmentSize;
        });

        this._computedGpuRenderPassDescriptor = computed(() =>
        {
            // 触发 attachmentSize 计算
            computedAttachmentSize.value;

            //
            const label = r_descriptor.label;

            //
            r_descriptor.colorAttachments?.concat();
            // 同上：颜色附件数组为必填，原实现无条件 reduce
            const gpuColorAttachments = descriptor.colorAttachments!.reduce((pre: GPURenderPassColorAttachment[], v, index) =>
            {
                if (!v) return pre;

                // 如果第一个颜色附件的view缺省，使用canvasContext
                const isFirstAttachment = index === 0;
                const attachmentCanvasContext = (isFirstAttachment && !v.view && canvasContext) ? canvasContext : undefined;
                const wgpuRenderPassColorAttachment = WGPURenderPassColorAttachment.getInstance(device, v, descriptor, attachmentCanvasContext);
                const attachment = wgpuRenderPassColorAttachment.gpuRenderPassColorAttachment;

                pre.push(attachment);

                return pre;
            }, []);

            //
            const gpuRenderPassDescriptor: GPURenderPassDescriptor = {
                label: label,
                colorAttachments: gpuColorAttachments,
            };

            r_descriptor.timestampQuery;
            if (descriptor.timestampQuery)
            {
                const wGPUTimestampQuery = WGPUTimestampQuery.getInstance(device, descriptor.timestampQuery);

                gpuRenderPassDescriptor.timestampWrites = wGPUTimestampQuery?.gpuPassTimestampWrites;
            }

            //
            const wGPURenderPassDepthStencilAttachment = WGPURenderPassDepthStencilAttachment.getInstance(device, descriptor, canvasContext);

            if (wGPURenderPassDepthStencilAttachment.gpuRenderPassDepthStencilAttachment)
            {
                gpuRenderPassDescriptor.depthStencilAttachment = wGPURenderPassDepthStencilAttachment.gpuRenderPassDepthStencilAttachment;
            }

            //
            r_descriptor.maxDrawCount;
            if (r_descriptor.maxDrawCount !== undefined)
            {
                gpuRenderPassDescriptor.maxDrawCount = descriptor.maxDrawCount;
            }

            //
            return gpuRenderPassDescriptor;
        });

        const getAttachmentFormat = (attachment: RenderPassColorAttachment, index: number) =>
        {
            const r_attachment = reactive(attachment);

            return computed(() =>
            {
                r_attachment.view;
                // 如果第一个颜色附件的view缺省，使用canvasContext
                const view = attachment.view || (index === 0 && canvasContext ? { texture: { context: canvasContext } } : undefined);

                if (!view?.texture) return undefined;

                const texture = view.texture;

                const wGPUTextureLike = WGPUTextureLike.getInstance(device, texture);
                const gpuTexture = wGPUTextureLike.gpuTexture;

                return gpuTexture.format;
            }).value;
        };

        this._computedRenderPassFormat = computed(() =>
        {
            // RenderPassDescriptor.sampleCount 声明为可选，这里如实放宽为 number | undefined；
            // 原实现也没有默认值（undefined 直接参与下面的缓存键拼接与 as 4 断言）。
            let sampleCount: number | undefined = r_descriptor.sampleCount;

            const colorFormats: GPUTextureFormat[] = [];

            r_descriptor.colorAttachments?.concat();
            // 同上：颜色附件数组为必填，原实现无条件按长度遍历
            const colorAttachments = descriptor.colorAttachments!;

            for (let i = 0; i < colorAttachments.length; i++)
            {
                const format = getAttachmentFormat(colorAttachments[i], i);

                if (format) colorFormats.push(format);
            }

            // 获取深度模板格式
            let depthStencilFormat: GPUTextureFormat | undefined;

            if (descriptor.depthStencilAttachment)
            {
                if (descriptor.depthStencilAttachment.view)
                {
                    const texture = descriptor.depthStencilAttachment.view.texture;

                    if (texture)
                    {
                        const wGPUTextureLike = WGPUTextureLike.getInstance(device, texture);

                        depthStencilFormat = wGPUTextureLike.gpuTexture.format;
                    }
                }
                else
                {
                    // 如果没有 view，使用默认深度格式 'depth24plus'
                    depthStencilFormat = 'depth24plus';
                }
            }

            // 构建渲染通道格式对象
            let renderPassFormat: RenderPassFormat;

            const renderPassFormatKey = [...colorFormats, depthStencilFormat ?? '', sampleCount].join(',');

            if (renderPassFormatCache[renderPassFormatKey])
            {
                renderPassFormat = renderPassFormatCache[renderPassFormatKey];
            }
            else
            {
                renderPassFormat = {
                    colorFormats: colorFormats,
                    ...(depthStencilFormat && { depthStencilFormat }),
                    sampleCount: sampleCount as 4,
                };
                renderPassFormatCache[renderPassFormatKey] = renderPassFormat;
            }

            return renderPassFormat;
        });
    }

    static getInstance(device: GPUDevice, descriptor: RenderPassDescriptor, canvasContext?: CanvasContext)
    {
        return this.map.get([device, descriptor, canvasContext]) || new WGPURenderPassDescriptor(device, descriptor, canvasContext);
    }

    // 缓存键中的 canvasContext 与构造参数/ getInstance 参数一致，均可缺省，故键元组如实包含 undefined

    /**
     * 实例缓存的存储（R2，issue #614：缓存一律 lazy-init，不在 import 时分配）。
     */
    private static _map: ChainMap<[GPUDevice, RenderPassDescriptor, CanvasContext | undefined], WGPURenderPassDescriptor> | null = null;

    /** 实例缓存（首次访问时创建） */
    private static get map(): ChainMap<[GPUDevice, RenderPassDescriptor, CanvasContext | undefined], WGPURenderPassDescriptor>
    {
        if (!WGPURenderPassDescriptor._map) WGPURenderPassDescriptor._map = new ChainMap();

        return WGPURenderPassDescriptor._map;
    }
}

const renderPassFormatCache: { [key: string]: RenderPassFormat } = {};
