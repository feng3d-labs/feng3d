/// <reference types="@webgpu/types" />

// 主入口
export * from './WebGPU';

// 常量
export * from './consts/vertexFormatMap';

// 核心数据类型 - 从 render-api 迁移
export * from './data/BindingResources';
export * from './data/BlendComponent';
export * from './data/BlendState';
export * from './data/Buffer';
export * from './data/BufferBinding';
export * from './data/CanvasContext';
export * from './data/CanvasTexture';
export * from './data/ColorTargetState';
export * from './data/CommandEncoder';
export * from './data/CopyBufferToBuffer';
export * from './data/CopyTextureToTexture';
export * from './data/DepthStencilState';
export * from './data/DispatchIndirect';
export * from './data/DrawIndexed';
export * from './data/DrawIndexedIndirect';
export * from './data/DrawIndirect';
export * from './data/DrawVertex';
export * from './data/FragmentState';
export * from './data/ImageCopyTexture';
export * from './data/MultisampleState';
export * from './data/OcclusionQuery';
export * from './data/PrimitiveState';
export * from './data/ReadPixels';
export * from './data/RenderBundle';
export * from './data/RenderObject';
export * from './data/RenderPass';
export * from './data/RenderPassColorAttachment';
export * from './data/RenderPassDepthStencilAttachment';
export * from './data/RenderPassDescriptor';
export * from './data/RenderPipeline';
export * from './data/Sampler';
export * from './data/ScissorRect';
export * from './data/StencilFaceState';
export * from './data/Submit';
export * from './data/Texture';
export * from './data/TextureDataSource';
export * from './data/TextureImageSource';
export * from './data/TextureView';
export * from './data/TransformFeedbackPass';
export * from './data/VertexAttributes';
export * from './data/VertexState';
export * from './data/Viewport';
export * from './data/WriteBuffer';

// 计算相关
export * from './data/ComputeObject';
export * from './data/ComputePass';
export * from './data/ComputePipeline';

// 时间戳查询
export * from './data/TimestampQuery';

// 内部类型
export * from './internal/BufferBindingInfo';

// 类型
export * from './types/TypedArray';
export * from './types/VertexFormat';

// 工具
export * from './utils/ChainMap';
export * from './utils/canvasUsage';
export * from './utils/unreadonly';
export * from './utils/GPUDeviceStats';
export * from './utils/GpuResourceReleaser';
export * from './utils/GpuResourceRef';
export * from './utils/ResourcePool';
export * from './utils/benchmarkStats';

// 缓存类（benchmark 统计等）
export { WGPURenderBundle } from './caches/WGPURenderBundle';

// GPU 缓冲区 / 纹理缓存类（issue #98 阶段 2 基准页直接驱动 churn，复用引擎创建路径）
export { WGPUBuffer } from './caches/WGPUBuffer';
export { WGPUTexture } from './caches/WGPUTexture';

// 顶点缓冲布局缓存管理器（issue #337）：导出后可用于离线验证"顶点缓冲按属性数据对象分组"的
// 归并结果（4 个蒙皮属性交错共享 data → 1 个缓冲），从而在无 GPU 环境断言 maxVertexBuffers 约束。
export { WGPUVertexBufferLayout } from './caches/WGPUVertexBufferLayout';

// 渲染状态
export { renderState } from './utils/renderState';

// GPU 缓冲区池化（issue #98）：默认关闭，开启后换装 churn 复用同规格 GPUBuffer
export {
    setGpuBufferPoolEnabled,
    isGpuBufferPoolEnabled,
    getGpuBufferPoolStats,
    advanceGpuBufferPoolFrame,
    clearGpuBufferPool,
} from './caches/WGPUBuffer';

// GPU 纹理池化（issue #98 阶段 2）：同上，默认关闭；只复用「sources 完整覆盖」的纹理
export {
    setGpuTexturePoolEnabled,
    isGpuTexturePoolEnabled,
    getGpuTexturePoolStats,
    advanceGpuTexturePoolFrame,
    clearGpuTexturePool,
} from './caches/WGPUTexture';
