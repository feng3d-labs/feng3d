import {
    mat4Append,
    mat4Copy,
    mat4Identity,
    mat4Invert,
    mat4ToTRS,
    Matrix4x4,
    Vector3Like,
} from '@feng3d/math';
import { logic as getLogic, reactive, toRaw } from '@feng3d/reactivity';
import type { Object3D, Object3DLogic } from '../../core/Object3D';
import { findSkeletonBone, type Skeleton, type SkeletonLogic } from './Skeleton';

/**
 * 骨骼挂点（阶段 1，issue #6）：把一个 {@link Object3D} 挂到某个蒙皮网格的骨骼上，
 * 让它的世界变换随骨骼动画移动（典型用法：把武器挂到角色手部骨骼）。
 *
 * ## 用法
 *
 * ```ts
 * // 1. 场景已初始化（`logic()` 触达过骨骼层级与蒙皮网格）
 * // 2. 把武器挂到角色右手的骨骼上（按骨骼名或骨骼索引）
 * const attachment = attachToBone(weapon, characterMesh, 'hand_R');
 * if (!attachment) {
 *     // 骨骼名 / 索引不存在、网格上找不到 Skeleton 组件、或会构成父子环
 * }
 *
 * // 3. 每帧渲染前同步一次（`View` 的每帧准备已自动调用，无需手动）；也可手动：
 * updateBoneAttachments();
 *
 * // 4. 卸下：之后不再同步，武器保持最后一次的变换
 * detachFromBone(weapon);
 * ```
 *
 * ## 语义
 *
 * - 挂载后，每次同步把 `object` 的世界变换**重写为** `骨骼世界矩阵 × offset`；
 *   为此会把目标世界矩阵换算成 `object` 当前父级下的本地矩阵，再分解成
 *   `position` / `rotation` / `scale` 写回数据（父级链、其余组件、渲染链路都无需改动）。
 * - `offset` 是**骨骼本地坐标系**下的局部偏移矩阵（缺省单位矩阵），可用
 *   `mat4FromTRS(...)` 构造；例如让武器在手掌坐标系里再平移 / 旋转一点。
 * - 目标变换与当前值一致时不写回，避免静态挂载每帧触发多余的响应式失效。
 * - `detachFromBone` 只删除挂点记录，**不修改** `object` 的变换——它保持最后同步到的位置。
 * - 重复 `attachToBone` 同一对象会替换旧挂点（同一时刻一个对象只有一个骨骼挂点）；
 *   重复 `detachFromBone` 返回 `false`，不产生副作用。
 *
 * ## 生命周期
 *
 * - 每次同步都**重新解析**骨骼：网格上的 `Skeleton` 组件被移除、或骨骼节点已从对象树中
 *   移除时，本次同步返回 `false` 且不抛错、不修改 `object`（保持最后一次变换）。
 * - 挂点持有 `object` / `skinnedMesh` 的强引用，直到显式 `detachFromBone`——阶段 1 不做
 *   GC 级自动清理，及时 detach 即可释放。
 * - 同一对象不能挂到它自己的子孙骨骼上（会形成「自身世界矩阵依赖自身」的反馈环），
 *   这种 attach 直接返回 `null`。
 *
 * ## 阶段 1 不做
 *
 * - **不做 GPU 蒙皮绑定**：挂点只同步世界变换，不改顶点着色器 / 骨骼 uniform；
 *   `object` 自身是否被渲染、用哪个材质与几何，仍由它自己的组件决定。
 * - 不做动画事件、不做 IK / 约束、不做多骨骼混合权重。
 * - 不做骨骼插槽（socket）资源格式：挂点名 / 偏移由调用方在运行时给出。
 */

/**
 * 骨骼定位方式：骨骼名（对 `Skeleton.boneNames` 里的名字做对象树搜索）或骨骼索引
 * （`boneNames` 的下标）。
 */
export type BoneNameOrIndex = string | number;

/**
 * 骨骼挂点句柄。
 *
 * 由 {@link attachToBone} 创建；同一对象重复 attach 会得到新句柄（旧句柄随即失效）。
 */
export interface BoneAttachment
{
    /** 被挂载的对象（raw） */
    readonly object: Object3D;

    /** 提供 `Skeleton` 组件的蒙皮网格（raw） */
    readonly skinnedMesh: Object3D;

    /** 解析到的骨骼名 */
    readonly boneName: string;

    /**
     * 骨骼在 `Skeleton.boneNames` 里的下标。
     *
     * 按名字挂载且该名字不在 `boneNames` 里（只存在于对象树）时为 `-1`。
     */
    readonly boneIndex: number;

    /** 骨骼本地坐标系下的局部偏移矩阵（创建时复制，外部修改原对象不影响挂点） */
    readonly offset: Matrix4x4;

    /**
     * 手动同步一次。
     *
     * @returns 同步成功为 `true`；骨骼 / 网格已失效时为 `false`（不抛错、不修改对象）
     */
    update(): boolean;
}

/**
 * 挂点内部记录。
 *
 * `handle` 是暴露给外部的只读句柄；两者一一对应，句柄的 `update` 闭包到本记录。
 */
interface BoneAttachmentRecord
{
    readonly object: Object3D;
    readonly skinnedMesh: Object3D;
    readonly boneName: string;
    readonly boneIndex: number;
    readonly offset: Matrix4x4;
    readonly handle: BoneAttachment;
    /** 是否仍处于挂载状态（detach / 被新挂点替换后置 false，旧句柄随即失效） */
    active: boolean;
}

/**
 * 对象 → 挂点记录（一个对象同一时刻最多一个挂点）。
 *
 * 缓存一律 lazy-init（R2：模块级 `new WeakMap()` 会在 import 期执行，被门禁拦下）。
 */
let _records: WeakMap<Object3D, BoneAttachmentRecord> | null = null;

/** 取对象 → 挂点记录表（首次使用时创建） */
function getRecords(): WeakMap<Object3D, BoneAttachmentRecord>
{
    if (!_records) _records = new WeakMap();

    return _records;
}

/**
 * 当前活跃的挂点（供 {@link updateBoneAttachments} 遍历）。
 *
 * WeakMap 不可枚举，所以这里另存一份强引用数组；`detachFromBone` 时同步移除。
 * 强引用的生命周期语义见模块注释（阶段 1 限制）。
 */
const _active: BoneAttachmentRecord[] = [];

/** 数值比较的容差（骨骼姿态不变时避免每帧写回同值、触发多余失效） */
const EPSILON = 1e-6;

/**
 * 按名字或索引解析骨骼名。
 *
 * 索引必须是 `Skeleton.boneNames` 的合法下标；名字必须是非空字符串。
 * 名字不在 `boneNames` 里时仍然返回它——对象树里可能存在同名节点（`boneIndex` 记为 -1）。
 *
 * @param skinnedMesh 蒙皮网格（raw）
 * @param boneNameOrIndex 骨骼名或索引
 * @returns 解析出的骨骼名；索引越界 / 名字非法 / 网格没有 `Skeleton` 时为 `null`
 */
function resolveBoneName(skinnedMesh: Object3D, boneNameOrIndex: BoneNameOrIndex): string | null
{
    const skeleton = getSkeleton(skinnedMesh);
    if (!skeleton) return null;

    const boneNames = skeleton.boneNames ?? [];

    if (typeof boneNameOrIndex === 'number')
    {
        if (!Number.isInteger(boneNameOrIndex) || boneNameOrIndex < 0 || boneNameOrIndex >= boneNames.length) return null;

        return boneNames[boneNameOrIndex];
    }

    if (typeof boneNameOrIndex !== 'string' || boneNameOrIndex.length === 0) return null;

    return boneNameOrIndex;
}

/**
 * 解析蒙皮网格上的 `Skeleton` 组件（含自身与祖先）。
 *
 * `logic` 正在构造中时注册表里是占位对象（读 getter 全是 undefined），这里按「没有骨架」
 * 处理而不是抛错——与 `Object3D.getParentLogic` 同一口径。
 *
 * @param skinnedMesh 蒙皮网格（raw）
 * @returns `Skeleton` 组件数据；取不到时为 `null`
 */
function getSkeleton(skinnedMesh: Object3D): Skeleton | null
{
    const meshLogic = getLogic(skinnedMesh) as Object3DLogic | null | undefined;
    if (!meshLogic || typeof meshLogic.getComponentInParent !== 'function') return null;

    return meshLogic.getComponentInParent<Skeleton>('Skeleton') ?? null;
}

/**
 * 解析骨骼对象。
 *
 * 搜索起点用 `Skeleton` 所在实体（与 `SkeletonLogic.globalMatrices` 同一口径：
 * 先搜实体子树，搜不到再上溯到对象树根做全树搜索，兼容 glTF 里骨骼与蒙皮网格同层的布局）。
 *
 * @param skinnedMesh 蒙皮网格（raw）
 * @param boneName 骨骼名
 * @returns 骨骼对象；骨架 / 骨骼已失效时为 `null`
 */
function resolveBone(skinnedMesh: Object3D, boneName: string): Object3D | null
{
    const skeleton = getSkeleton(skinnedMesh);
    if (!skeleton) return null;

    const skeletonLogic = getLogic(skeleton) as SkeletonLogic | null | undefined;
    const entity = skeletonLogic?.entity ?? skinnedMesh;

    return findSkeletonBone(entity as Object3D, boneName);
}

/**
 * `ancestor` 是否是 `node` 自身或它的祖先（沿 parent 链上溯）。
 *
 * 用于拒绝「把对象挂到自己的子孙骨骼上」——那会让对象的世界矩阵依赖自己。
 *
 * @param ancestor 候选祖先
 * @param node 起点
 */
function isAncestorOrSelf(ancestor: Object3D, node: Object3D): boolean
{
    // `parent` getter 返回的是响应式代理，身份比较必须还原成 raw
    const rawAncestor = toRaw(ancestor);
    let current: Object3D | null = node;

    while (current)
    {
        if (toRaw(current) === rawAncestor) return true;

        const currentLogic = getLogic(current) as Object3DLogic | null | undefined;
        current = (currentLogic?.parent as Object3D | null | undefined) ?? null;
    }

    return false;
}

/** 复制矩阵（`offset` 对外只读：创建时复制，避免调用方后续改原对象影响挂点） */
function cloneMatrix(matrix: Matrix4x4): Matrix4x4
{
    return { __type__: 'Matrix4x4', ...mat4Copy(matrix) };
}

/** 单位矩阵（纯数据装配形态） */
function identityMatrix(): Matrix4x4
{
    return { __type__: 'Matrix4x4', ...mat4Identity() };
}

/** 两个向量是否在容差内相等 */
function isSameVector(a: Vector3Like | undefined, b: Vector3Like): boolean
{
    if (!a) return Math.abs(b.x) <= EPSILON && Math.abs(b.y) <= EPSILON && Math.abs(b.z) <= EPSILON;

    return Math.abs(a.x - b.x) <= EPSILON && Math.abs(a.y - b.y) <= EPSILON && Math.abs(a.z - b.z) <= EPSILON;
}

/**
 * 把本地矩阵写回对象的 `position` / `rotation` / `scale`（纯数据接口的写入口）。
 *
 * 三个分量各自整体赋值而不是逐字段改：raw 字段可能整个缺失，逐字段写会在
 * `undefined.x` 上崩。值没变化时跳过，避免静态挂载每帧触发响应式失效。
 *
 * @param object 目标对象（raw）
 * @param local 目标对象的本地矩阵（相对其当前父级）
 */
function writeLocalMatrix(object: Object3D, local: Matrix4x4): void
{
    const position: Vector3Like = { x: 0, y: 0, z: 0 };
    const rotation: Vector3Like = { x: 0, y: 0, z: 0 };
    const scale: Vector3Like = { x: 0, y: 0, z: 0 };

    mat4ToTRS(local, position, rotation, scale);

    const raw = object as {
        readonly position?: Vector3Like;
        readonly rotation?: Vector3Like;
        readonly scale?: Vector3Like;
    };
    const r_object = reactive(object);

    if (!isSameVector(raw.position, position)) r_object.position = { x: position.x, y: position.y, z: position.z };
    if (!isSameVector(raw.rotation, rotation)) r_object.rotation = { x: rotation.x, y: rotation.y, z: rotation.z };
    if (!isSameVector(raw.scale, scale)) r_object.scale = { x: scale.x, y: scale.y, z: scale.z };
}

/**
 * 同步单个挂点（内部实现，句柄的 `update` 与 {@link updateBoneAttachments} 共用）。
 *
 * @param record 挂点记录
 * @returns 同步成功为 `true`；骨骼 / 网格失效时为 `false`（不修改对象）
 */
function syncRecord(record: BoneAttachmentRecord): boolean
{
    if (!record.active) return false;

    const bone = resolveBone(record.skinnedMesh, record.boneName);
    if (!bone) return false;

    // 防反馈环：骨骼不能是对象自己或它的子孙（attach 时已拦一次；对象树可能在运行期变化）
    if (isAncestorOrSelf(record.object, bone)) return false;

    const boneLogic = getLogic(bone) as Object3DLogic | null | undefined;
    const objectLogic = getLogic(record.object) as Object3DLogic | null | undefined;

    // logic 正在构造中时 getter 全是 undefined：本次跳过，等下一帧
    if (!boneLogic || !objectLogic || !boneLogic.local2world || !objectLogic.local2world) return false;

    // target = 骨骼世界矩阵 × 局部偏移（mat4Append(a, b) 在本仓是 b × a）
    const target = cloneMatrix(boneLogic.local2world);
    mat4Append(record.offset, target, target);

    // 目标世界矩阵 → 对象当前父级下的本地矩阵
    let local: Matrix4x4;
    // `parent` getter 返回响应式代理：换算前先还原 raw（logic 查找按 raw 作 key）
    const parentProxy = objectLogic.parent as Object3D | null;
    const parent = parentProxy ? toRaw(parentProxy) : null;

    if (parent)
    {
        const parentLogic = getLogic(parent) as Object3DLogic | null | undefined;
        if (!parentLogic || !parentLogic.local2world) return false;

        const parentWorld2Local = cloneMatrix(parentLogic.local2world);
        mat4Invert(parentWorld2Local, parentWorld2Local);
        local = { __type__: 'Matrix4x4', ...mat4Copy(target) };
        // local = parentWorld⁻¹ × target
        mat4Append(target, parentWorld2Local, local);
    }
    else
    {
        local = target;
    }

    writeLocalMatrix(record.object, local);

    return true;
}

/**
 * 把对象挂到骨骼上。
 *
 * 按骨骼名或索引解析骨骼；解析不到（骨架缺失、名字不存在、索引越界）时返回 `null`，
 * **不修改**对象、也不影响它已有的挂点。挂到自己的子孙骨骼上同样返回 `null`
 * （会构成世界矩阵反馈环）。
 *
 * @param object 要挂载的对象（raw）
 * @param skinnedMesh 提供 `Skeleton` 组件的蒙皮网格（raw；`Skeleton` 可在其自身或祖先上）
 * @param boneNameOrIndex 骨骼名或 `Skeleton.boneNames` 的下标
 * @param offset 骨骼本地坐标系下的局部偏移矩阵；缺省为单位矩阵
 * @returns 挂点句柄；解析失败时为 `null`
 */
export function attachToBone(
    object: Object3D,
    skinnedMesh: Object3D,
    boneNameOrIndex: BoneNameOrIndex,
    offset: Matrix4x4 = identityMatrix(),
): BoneAttachment | null
{
    const boneName = resolveBoneName(skinnedMesh, boneNameOrIndex);
    if (boneName === null) return null;

    const bone = resolveBone(skinnedMesh, boneName);
    if (!bone) return null;

    // 防反馈环：骨骼是对象自己或它的子孙时，对象的世界矩阵会依赖自己
    if (isAncestorOrSelf(object, bone)) return null;

    // 同一对象只保留一个挂点：替换旧记录（先解析成功再替换，失败时不动旧挂点）
    detachFromBone(object);

    const skeleton = getSkeleton(skinnedMesh);
    const boneIndex = skeleton ? (skeleton.boneNames ?? []).indexOf(boneName) : -1;
    const offsetCopy = cloneMatrix(offset);

    const record: BoneAttachmentRecord = {
        object,
        skinnedMesh,
        boneName,
        boneIndex,
        offset: offsetCopy,
        active: true,
        handle: {
            object,
            skinnedMesh,
            boneName,
            boneIndex,
            offset: offsetCopy,
            update: () => syncRecord(record),
        },
    };

    getRecords().set(object, record);
    _active.push(record);

    return record.handle;
}

/**
 * 卸下对象的骨骼挂点。
 *
 * 只删除挂点记录，**不修改**对象变换（保持最后一次同步到的位置）；之后
 * {@link updateBoneAttachments} 不再同步它。重复调用返回 `false`。
 *
 * @param object 要卸下的对象（raw）
 * @returns 确实卸下了为 `true`；本来就没有挂点时为 `false`
 */
export function detachFromBone(object: Object3D): boolean
{
    const record = getRecords().get(object);
    if (!record) return false;

    record.active = false;
    getRecords().delete(object);

    const index = _active.indexOf(record);
    if (index >= 0) _active.splice(index, 1);

    return true;
}

/**
 * 查询对象的骨骼挂点。
 *
 * @param object 目标对象（raw）
 * @returns 挂点句柄；没有挂点时为 `null`
 */
export function getBoneAttachment(object: Object3D): BoneAttachment | null
{
    return getRecords().get(object)?.handle ?? null;
}

/**
 * 同步全部骨骼挂点。
 *
 * 由 `View` 的每帧准备（渲染链求值之前）自动调用；不使用 `View` 的宿主（例如只跑逻辑的
 * 工具）可自行在每帧渲染前调用。同步失败的挂点（骨骼 / 网格已释放）安静跳过。
 *
 * @returns 本次同步成功的挂点数
 */
export function updateBoneAttachments(): number
{
    let count = 0;

    for (let i = 0; i < _active.length; i++)
    {
        if (syncRecord(_active[i])) count++;
    }

    return count;
}
