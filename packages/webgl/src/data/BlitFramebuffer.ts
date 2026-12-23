import { RenderPassDescriptor } from '@feng3d/render-api';

declare module '@feng3d/render-api'
{
    export interface PassEncoderMap
    {
        BlitFramebuffer: BlitFramebuffer,
    }
}

/**
 * 拷贝渲染缓冲与纹理直接拷贝数据。
 */
export interface BlitFramebuffer
{
    /**
     * 数据类型。
     */
    readonly __type__: 'BlitFramebuffer';

    readonly read: RenderPassDescriptor;
    readonly draw: RenderPassDescriptor;
    readonly blitFramebuffers: readonly BlitFramebufferItem[];
}

export type BlitFramebufferItem = [
    srcX0: number, srcY0: number, srcX1: number, srcY1: number,
    dstX0: number, dstY0: number, dstX1: number, dstY1: number,
    mask: 'COLOR_BUFFER_BIT' | 'DEPTH_BUFFER_BIT' | 'STENCIL_BUFFER_BIT', filter: 'NEAREST' | 'LINEAR'];