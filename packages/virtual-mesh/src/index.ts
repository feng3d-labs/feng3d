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
export * from './format/vgm-format';
export * from './format/decode-pages';
export * from './format/vgc-format';
export * from './format/vgs1-decoder';
export * from './format/vgc-decode';
export * from './GPU/page-pool';
export * from './logic/VirtualMeshCpuReference';
export * from './logic/StaticBaseline';
export * from './logic/VirtualMeshRuntime';
export * from './shaders/tsl/index';
