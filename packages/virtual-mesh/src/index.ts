/**
 * `@feng3d/virtual-mesh`：虚拟几何（cluster DAG）运行时最小闭环（M1 #1055 原型）。
 *
 * 导出面：
 * - 纯数据：`VirtualMeshScene` / `createVirtualMeshScene` / `VirtualMeshDebugMode`；
 * - 格式与解码：`parseVgm`（`.vgm` v3）、`decodeAllVmz8Pages`（VMZ8 页解码，复用 Apache-2.0 解码器）；
 *   `parseVgc` / `decodeVgcPage` / `decodeVgcSlice` / `decodeAllVgcPages`（VGC1 压缩分片容器，M2 #1060）；
 * - 页池：`buildGeometryBuffers`（CPU 解包为全局顶点/索引/簇结构体）；
 * - 运行时：`createVirtualMeshRuntime`、`loadVirtualMeshAsset`（注册 `VirtualMeshCull` / `VirtualMeshShade` pass 贡献者）；
 * - CPU 参考：`cullReference` / `verifySelection` / `extractFrustumPlanes`（对照与父子互斥不变量验证）；
 * - 静态基线：`buildStaticBaseline` / `createBaselineGeometry` / `registerVirtualMeshBaselineGeometry`；
 * - TSL 着色器：`getVirtualMeshShaders`。
 */
export * from './data/VirtualMeshScene';
export * from './data/VirtualMeshAsset';
export * from './data/VirtualMeshComponent';
export * from './data/VirtualMeshStreaming';
export * from './format/vgm-format';
export * from './format/decode-pages';
export * from './format/vgc-format';
export * from './format/vgs1-decoder';
export * from './format/vmr3-decoder';
export * from './format/vgc-decode';
export * from './format/vtc1';
export * from './format/vtc1-mip';
export * from './format/vtc1-mip-cache';
export * from './format/image-decode';
export * from './GPU/page-pool';
export * from './GPU/page-unpack';
export * from './GPU/texture-upload';
export * from './GPU/texture-worker-pool';
export * from './GPU/texture-worker-runtime';
export * from './world/vwp1-format';
export * from './world/virtual-world-loader';
export * from './GPU/streaming-page-pool';
export * from './GPU/shared-page-arena';
export * from './GPU/shared-page-pool';
export * from './GPU/shared-gpu-page-pool';
export * from './GPU/virtual-page-table';
export * from './GPU/virtual-page-table-lookup';
export * from './GPU/virtual-memory-pool';
export * from './streaming/range-source';
export * from './streaming/range-gap-policy';
export * from './streaming/range-gap-planner';
export * from './streaming/slice-source';
export * from './streaming/page-cache';
export * from './streaming/feedback-ring';
export * from './streaming/feedback-throttle';
export * from './streaming/dag-residency';
export * from './streaming/multi-asset-residency';
export * from './streaming/world-streaming';
export * from './streaming/world-page-scheduler';
export * from './streaming/virtual-memory';
export * from './streaming/worker-protocol';
export * from './streaming/worker-decode-pool';
export * from './streaming/decode-worker-runtime';
export * from './streaming/streaming-loader';
export * from './streaming/streaming-controller';
export * from './logic/VirtualMeshCpuReference';
export * from './logic/StaticBaseline';
export * from './logic/VirtualMeshPbr';
export * from './logic/VirtualMeshTextureLoader';
export * from './logic/shared-asset-cache';
export * from './logic/VirtualMeshRuntime';
export * from './quality/hiz';
export * from './quality/occlusion-culling';
export * from './quality/visibility';
export * from './quality/scale-constants';
export * from './quality/mobile-compat';
export * from './quality/shadow';
export * from './quality/shared-shadow';
export * from './quality/antialiasing';
export * from './quality/ssao';
export * from './quality/gtao';
export * from './quality/environment';
export * from './quality/tri-cull';
export * from './quality/thresholds';
export * from './shaders/tsl/index';
