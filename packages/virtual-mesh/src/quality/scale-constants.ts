/**
 * 尺度相关常量集中表（M2 #1061 Phase A，对应 VM issue #9「Five constants tuned for 100 m worlds」口径）。
 *
 * 背景：VM issue #9 记录了 5 个按 ~100 m 世界调参的常量（shadow lookup offset `N*0.14 + sunDir*0.10`、
 * GTAO radius、normal guard、1024 px 贴图上限、1/2048 UV 网格），在 0.25 m 真实尺寸头模（≈1/400 尺度）下失效。
 *
 * 本仓虚拟几何运行时 Phase A 的尺度相关常量审计结论（详见 `docs/virtual-mesh-quality.md` §5）：
 * - 投影误差公式：球心/半径/误差统一乘 `modelScale`；最小有效距离由**绝对值 1e-4** 改为
 *   `VM_MIN_PROJECT_DISTANCE * max(modelScale, VM_SCALE_MIN_DIVISOR)`（**本 PR 的最小修复**），
 *   使用于 `0.1× / 1× / 10×` 与极小尺度时投影误差保持尺度不变；
 * - Hi-Z 深度偏置按 NDC 深度相对量（`HIZ_DEPTH_BIAS_BASE + HIZ_DEPTH_BIAS_REL * (1 - maxDepth)`），
 *   屏幕保护带按像素（`HIZ_SCREEN_GUARD_PX`），均不依赖世界尺寸；
 * - 移动端/阴影/后处理/贴图常量目前不在本包（Phase A 不做完整统一，见 docs 旁路边界）；
 *   需要 feng3d 侧后续按模型包围盒尺度归一化的 5 个常量在文档中逐项给出建议。
 */

/** 投影误差最小有效距离（归一化模型空间单位；对应 scale=1 时为 1e-4） */
export const VM_MIN_PROJECT_DISTANCE = 1e-4;

/** 计算最小有效距离时 `modelScale` 的下限（避免 0/负尺度除零；保持原 NaN/0 退化语义） */
export const VM_SCALE_MIN_DIVISOR = 1e-9;

/** 0.25 m 真实尺寸参考物体建议使用的统一缩放（若模型以 100 m 世界预设构建） */
export const VM_REFERENCE_SMALL_OBJECT_METERS = 0.25;

/** feng3d 阴影/后处理常量审计（VM issue #9 列出的 5 个常量；Phase A 仅登记与建议，未改 feng3d 核心） */
export interface VmScaleConstantAuditEntry
{
    /** 常量/位置 */
    readonly constant: string;
    /** VM 记录的原值（100 m 世界口径） */
    readonly vmValue: string;
    /** 尺度风险 */
    readonly risk: string;
    /** 建议归一化口径 / Phase A 状态 */
    readonly recommendation: string;
    readonly status: 'fixed-in-phase-a' | 'fixed-in-phase-b' | 'fixed-in-phase-c' | 'documented-phase-b' | 'documented-phase-c';
}

/** 尺度常量审计表（与 docs/virtual-mesh-quality.md §5 同步） */
export const VM_SCALE_CONSTANT_AUDIT: readonly VmScaleConstantAuditEntry[] = [
    {
        constant: 'virtual-mesh cull projectErrorPx 最小有效距离（`cull.ts` / `VirtualMeshCpuReference.ts`）',
        vmValue: '0.02（VM cull_select.wgsl）；本仓 M1 原值 1e-4 绝对值',
        risk: '极小模型（0.1× 或厘米级）近距观察时固定下限相对模型尺寸过大，投影误差被压小 → 选中过粗 LOD',
        recommendation: '`VM_MIN_PROJECT_DISTANCE * max(modelScale, 1e-9)`（相对模型尺度；本 PR 已改 GPU/CPU 参考并加单测）',
        status: 'fixed-in-phase-a',
    },
    {
        constant: 'Hi-Z 深度偏置 / 屏幕保护带（本 PR 新增）',
        vmValue: '0.00003 绝对 NDC 偏置（VM cull_select.wgsl）',
        risk: '固定 NDC 偏置在近平面深度精度变化下可能过松（过绘）或过紧（漏画）',
        recommendation: '`1e-5 + 5e-4 * (1 - maxDepth)` 相对偏置 + 0.5 px 屏幕保护带，NDC 深度空间与模型尺度无关（已实现+保守性单测）',
        status: 'fixed-in-phase-a',
    },
    {
        constant: '阴影 lookup offset（VM #9: `N*0.14 + sunDir*0.10`）',
        vmValue: '世界单位偏移（100 m 世界设计）',
        risk: '0.25 m 模型下 0.10 m 偏移远大于模型尺寸 → 阴影脱离/漏光',
        recommendation: '虚拟几何阴影改为按阴影贴图纹素世界尺寸归一化：`depthBias = texelWorldSize * 1.5 / depthRange`，法线偏移 `texelWorldSize * 2.5 * (1 - N·L)`（`quality/shadow.ts` + `shaders/tsl/pbr.ts`，0.1×/1×/10× 一致；Phase B 已实现）；Phase C 新增共享主场景阴影源 API（`quality/shared-shadow.ts` + `setSharedShadowSource`），纹素偏移由 uniform `params2` 按外部 mapSize 提供、缺省 NDC 偏置 0.0015 可覆盖',
        status: 'fixed-in-phase-c',
    },
    {
        constant: 'GTAO radius / normal guard（VM #9）',
        vmValue: '世界空间半径/法线阈值',
        risk: '小物体半径过大导致屏幕空间 AO 吃掉细节；normal guard 过强丢失轮廓',
        recommendation: 'Phase C 深度屏幕空间 AO 最小实现（`quality/ssao.ts` + 后处理 12 方向采样）：世界半径 = 模型世界对角 × 0.015（随 `modelScale` 等比；0.1×/1×/10× 投影半径恒定，实测 0.01981/0.19814/1.98139）；未做完整 GTAO（法线 G-Buffer/horizon 积分/normal guard）留后续',
        status: 'fixed-in-phase-c',
    },
    {
        constant: 'triplanar UV 变换 / 材质参数（Phase C 归一化）',
        vmValue: 'Phase B 硬编码 triplanar 0.85 重复尺度与 1/1024 阴影纹素',
        risk: '小物体/大场景无法按世界尺度调节贴图频率；共享不同尺寸阴影图时 PCF 偏移错误',
        recommendation: '`VirtualMeshPbrMaterial.uvScale/uvOffset` + `vmPbrMaterialUniforms.params3/params4` 由 uniform 传入；阴影纹素改由 `vmShadowUniforms.params2`（1/mapSize）提供；金属度/粗糙度/法线强度/AO 强度/alphaCutoff 等材质参数统一在 `buildPbrUniformValues` 归一化（缺省与原 Phase B 基线一致）',
        status: 'fixed-in-phase-c',
    },
    {
        constant: '贴图上限 1024 px / UV 网格 1/2048（VM #9）',
        vmValue: '1024 px texture cap、1/2048 UV grid',
        risk: '小物体近看贴图分辨率不足、UV 量化误差可见',
        recommendation: 'Phase B 采用世界空间 triplanar 采样（无 UV 量化网格；纹理重复尺度随世界尺寸/模型缩放），贴图 mipmap（线性过滤）按屏幕投影自动选级；超大贴图仍受设备 `maxTextureDimension2D` 限制（Core 默认 8192）',
        status: 'fixed-in-phase-b',
    },
];

/** 计算投影误差最小有效距离（相对 `modelScale`；保持 0.1×/1×/10× 投影误差尺度不变）。 */
export function vmMinProjectDistance(modelScale: number): number
{
    return VM_MIN_PROJECT_DISTANCE * Math.max(modelScale, VM_SCALE_MIN_DIVISOR);
}

/** 给定真实尺寸（米）与“按 100 m 世界调参”的模型尺寸，给出建议 `modelScale`。 */
export function suggestedModelScaleForRealSize(realSizeMeters: number, authoredSizeMeters = 100): number
{
    if (!(realSizeMeters > 0) || !(authoredSizeMeters > 0)) return 1;

    return realSizeMeters / authoredSizeMeters;
}

/** #1059 跨变换实例共享：平移 + 均匀缩放（与 `VirtualMeshStreamingOptions.instanceTransform` 同形） */
export interface VmInstanceTransformLike
{
    readonly translation?: readonly [number, number, number];
    readonly scale?: number;
}

/**
 * 归一化实例变换为 uniform vec4 `[tx, ty, tz, scale]`（缺省/非有限值回退 `[0, 0, 0, 1]`）。
 * 顶点流保存资产局部坐标，着色器按 `worldPos = localPos * (modelScale * scale) + translation` 还原。
 */
export function resolveInstanceTransformVec4(transform?: VmInstanceTransformLike | null): [number, number, number, number]
{
    const t = transform?.translation;
    const tx = Number.isFinite(t?.[0]) ? t![0] : 0;
    const ty = Number.isFinite(t?.[1]) ? t![1] : 0;
    const tz = Number.isFinite(t?.[2]) ? t![2] : 0;
    const s = Number.isFinite(transform?.scale) ? transform!.scale! : 1;

    return [tx, ty, tz, s];
}
