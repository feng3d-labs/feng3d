import { afterEach, describe, expect, it } from 'vitest';
import { mat4FromPosition, mat4FromTRS, mat4Identity, Matrix4x4 } from '@feng3d/math';
import { logicOrThrow, reactive, toRaw } from '@feng3d/reactivity';

// 触发 registerLogic 注册（否则 logic() 返回 null）
import '../../core/Object3D';
import './Skeleton';

import type { Components } from '../../component/Component';
import type { Object3D } from '../../core/Object3D';
import type { Skeleton } from './Skeleton';
import {
    attachToBone,
    detachFromBone,
    getBoneAttachment,
    updateBoneAttachments,
    type BoneAttachment,
} from './BoneAttachment';

/**
 * 骨骼挂点（issue #6 阶段 1）的单元测试。
 *
 * **不需要 GPU**：只构造纯数据对象树 + `Skeleton` 组件 + 矩阵，断言同步后的世界变换。
 * 覆盖：骨骼世界矩阵传递（含父级与旋转）、offset 在骨骼本地坐标系生效、按名 / 按索引解析、
 * 找不到骨骼返回 null、detach 后不再同步、重复 attach / detach 幂等、骨骼或网格释放后不崩、
 * 以及「挂到自己的子孙骨骼上」被拒绝（世界矩阵反馈环）。
 */

/** 本次用例中成功挂载的对象（afterEach 统一卸下，避免全局挂点表跨用例串味） */
const attachedObjects: Object3D[] = [];

afterEach(() =>
{
    for (const object of attachedObjects.splice(0)) detachFromBone(object);

    // 清理干净后全局挂点表应为空，防止用例间互相影响
    expect(updateBoneAttachments()).toBe(0);
});

function makeObject3D(name: string, extra: Record<string, unknown> = {}): Object3D
{
    return { __type__: 'Object3D', name, ...extra } as Object3D;
}

/**
 * 把 child 挂到 parent 下。
 *
 * 必须先在 parent 上建立 logic（其 children→parent 同步 effect 才存在），
 * 再 push 到响应式 children 数组——与 `Object3D.spec.ts` 的约定一致。
 */
function addChild(parent: Object3D, child: Object3D): void
{
    const parentLogic = logicOrThrow(parent);
    void parentLogic.children.length;
    (reactive(parent).children as Object3D[]).push(child);
}

function makeSkeleton(boneNames: string[], boneInverses?: Matrix4x4[]): Skeleton
{
    const inverses = boneInverses ?? boneNames.map(() => identityMatrix());

    return { __type__: 'Skeleton', boneNames, boneInverses: inverses } as Skeleton;
}

/** 给 mesh 挂上 Skeleton 组件（mesh 的 logic 需已创建，components effect 才会初始化组件） */
function addSkeleton(mesh: Object3D, boneNames: string[]): Skeleton
{
    logicOrThrow(mesh);
    const skeleton = makeSkeleton(boneNames);
    (reactive(mesh).components as Components[]).push(skeleton);

    return skeleton;
}

/**
 * 基础场景：root → [mesh(挂 Skeleton), hand(10,0,0), foot(0,5,0)]。
 *
 * 骨骼与网格是**兄弟**（glTF 的常见布局，Skeleton 的搜索必须能跨分支找到）。
 */
function makeScene(): { root: Object3D; mesh: Object3D; hand: Object3D; foot: Object3D }
{
    const root = makeObject3D('root');
    logicOrThrow(root);

    const mesh = makeObject3D('mesh');
    logicOrThrow(mesh);
    addChild(root, mesh);

    const hand = makeObject3D('hand', { position: { x: 10, y: 0, z: 0 } });
    logicOrThrow(hand);
    addChild(root, hand);

    const foot = makeObject3D('foot', { position: { x: 0, y: 5, z: 0 } });
    logicOrThrow(foot);
    addChild(root, foot);

    addSkeleton(mesh, ['hand', 'foot']);

    return { root, mesh, hand, foot };
}

function identityMatrix(): Matrix4x4
{
    return { __type__: 'Matrix4x4', ...mat4Identity() };
}

function positionMatrix(x: number, y: number, z: number): Matrix4x4
{
    return { __type__: 'Matrix4x4', ...mat4FromPosition(x, y, z) };
}

/** 消掉浮点尾差，便于精确比较 */
function rounded(values: number[]): number[]
{
    return values.map((v) => Math.round(v * 1e6) / 1e6);
}

function worldPositionOf(object: Object3D): number[]
{
    const position = logicOrThrow(object).worldPosition;

    return rounded([position.x, position.y, position.z]);
}

/** attach 并登记到清理列表；返回挂点句柄 */
function mustAttach(object: Object3D, mesh: Object3D, boneNameOrIndex: string | number, offset?: Matrix4x4): BoneAttachment
{
    const attachment = attachToBone(object, mesh, boneNameOrIndex, offset);
    if (!attachment) throw new Error('attachToBone 意外返回 null');
    attachedObjects.push(object);

    return attachment;
}

/** 造一个未挂到场景树上的独立对象 */
function makeWeapon(name = 'weapon'): Object3D
{
    const weapon = makeObject3D(name, { position: { x: 1, y: 1, z: 1 } });
    logicOrThrow(weapon);

    return weapon;
}

describe('attachToBone / updateBoneAttachments（issue #6 阶段 1）', () =>
{
    it('按骨骼名挂载：对象世界矩阵等于骨骼世界矩阵（含父级链）', () =>
    {
        const { mesh } = makeScene();
        const weapon = makeWeapon();

        const attachment = mustAttach(weapon, mesh, 'hand');

        expect(attachment.boneName).toBe('hand');
        expect(attachment.boneIndex).toBe(0);
        expect(updateBoneAttachments()).toBe(1);

        // hand 在 (10,0,0)，weapon 的初始 (1,1,1) 被覆盖
        expect(worldPositionOf(weapon)).toEqual([10, 0, 0]);
        // 世界变换由 logic 重新推导（写的是 position/rotation/scale，不是 local2world 缓存）
        expect(rounded(logicOrThrow(weapon).local2world.elements.slice(12, 15))).toEqual([10, 0, 0]);
    });

    it('骨骼带旋转时世界矩阵正确传递（不是只拷贝平移）', () =>
    {
        const { mesh, hand } = makeScene();
        reactive(hand).rotation = { x: 0, y: 0, z: Math.PI / 2 };
        const weapon = makeWeapon();

        mustAttach(weapon, mesh, 'hand');
        updateBoneAttachments();

        // 世界矩阵的旋转分量应与骨骼一致（绕 Z 90°）
        const e = logicOrThrow(weapon).local2world.elements;

        expect(e[0]).toBeCloseTo(0, 6);
        expect(e[1]).toBeCloseTo(1, 6);
        expect(e[4]).toBeCloseTo(-1, 6);
        expect(e[5]).toBeCloseTo(0, 6);
    });

    it('offset 在骨骼本地坐标系生效（先 offset 再叠加骨骼变换）', () =>
    {
        const { mesh, hand } = makeScene();
        reactive(hand).rotation = { x: 0, y: 0, z: Math.PI / 2 };
        const weapon = makeWeapon();

        // 骨骼本地 Y 方向偏移 (0,2,0)；骨骼绕 Z 转 90° 后应指向世界 X 负方向
        mustAttach(weapon, mesh, 'hand', positionMatrix(0, 2, 0));
        updateBoneAttachments();

        expect(worldPositionOf(weapon)).toEqual([8, 0, 0]);
    });

    it('按骨骼索引挂载；索引越界返回 null', () =>
    {
        const { mesh } = makeScene();
        const weapon = makeWeapon();

        const attachment = mustAttach(weapon, mesh, 1);

        expect(attachment.boneName).toBe('foot');
        expect(attachment.boneIndex).toBe(1);
        updateBoneAttachments();
        expect(worldPositionOf(weapon)).toEqual([0, 5, 0]);

        // 越界 / 负数 / 非整数都解析失败
        expect(attachToBone(makeWeapon('w2'), mesh, 2)).toBeNull();
        expect(attachToBone(makeWeapon('w3'), mesh, -1)).toBeNull();
        expect(attachToBone(makeWeapon('w4'), mesh, 0.5)).toBeNull();
    });

    it('找不到骨骼 / 网格没有 Skeleton 时返回 null 且不修改对象', () =>
    {
        const { mesh } = makeScene();
        const weapon = makeWeapon();

        expect(attachToBone(weapon, mesh, 'no-such-bone')).toBeNull();
        expect(worldPositionOf(weapon)).toEqual([1, 1, 1]);
        expect(getBoneAttachment(weapon)).toBeNull();

        // 网格没有 Skeleton 组件：即使对象树里有同名骨骼也不能凭空挂载
        const root = makeObject3D('root2');
        logicOrThrow(root);
        const plainMesh = makeObject3D('plainMesh');
        logicOrThrow(plainMesh);
        addChild(root, plainMesh);
        const bone = makeObject3D('hand', { position: { x: 3, y: 0, z: 0 } });
        logicOrThrow(bone);
        addChild(root, bone);

        expect(attachToBone(makeWeapon('w2'), plainMesh, 'hand')).toBeNull();
    });

    it('对象有父级时先把目标世界矩阵换算成本地矩阵', () =>
    {
        const { root, mesh } = makeScene();
        // root 自身平移 (5,0,0)：骨骼 hand 的世界坐标随之变成 (15,0,0)
        reactive(root).position = { x: 5, y: 0, z: 0 };

        const weapon = makeWeapon();
        addChild(root, weapon);

        mustAttach(weapon, mesh, 'hand');
        updateBoneAttachments();

        // 最终世界位置仍应等于骨骼世界位置（而不是在父级平移之上再叠一次）
        expect(worldPositionOf(weapon)).toEqual([15, 0, 0]);
        // 相对父级 (5,0,0) 的本地位置因此是 (10,0,0)
        expect(rounded([logicOrThrow(weapon).position.x, logicOrThrow(weapon).position.y, logicOrThrow(weapon).position.z]))
            .toEqual([10, 0, 0]);
    });

    it('骨骼动画移动后同步跟随；detach 后不再同步并保持最后变换', () =>
    {
        const { mesh, hand } = makeScene();
        const weapon = makeWeapon();
        const attachment = mustAttach(weapon, mesh, 'hand');

        updateBoneAttachments();
        expect(worldPositionOf(weapon)).toEqual([10, 0, 0]);

        // 模拟骨骼动画：手部移动到 (20,0,0)
        reactive(hand).position = { x: 20, y: 0, z: 0 };
        expect(updateBoneAttachments()).toBe(1);
        expect(worldPositionOf(weapon)).toEqual([20, 0, 0]);

        expect(detachFromBone(weapon)).toBe(true);

        // detach 后再动骨骼：不再同步，对象保持最后变换
        reactive(hand).position = { x: 30, y: 0, z: 0 };
        expect(updateBoneAttachments()).toBe(0);
        expect(worldPositionOf(weapon)).toEqual([20, 0, 0]);

        // 旧句柄同步失效（不再返回成功、也不再写对象）
        expect(attachment.update()).toBe(false);
        expect(worldPositionOf(weapon)).toEqual([20, 0, 0]);
    });

    it('重复 attach 幂等：只保留一个挂点、offset 不叠加、旧句柄失效', () =>
    {
        const { mesh } = makeScene();
        const weapon = makeWeapon();

        const first = mustAttach(weapon, mesh, 'hand', positionMatrix(0, 2, 0));
        const second = mustAttach(weapon, mesh, 'hand', positionMatrix(0, 3, 0));

        expect(first).not.toBe(second);
        expect(updateBoneAttachments()).toBe(1);

        // 若 offset 被叠加两次会得到 (10,5,0)；正确结果是 (10,3,0)
        expect(worldPositionOf(weapon)).toEqual([10, 3, 0]);
        expect(getBoneAttachment(weapon)).toBe(second);
        expect(first.update()).toBe(false);
    });

    it('detach 幂等：重复 detach 返回 false；未挂载对象直接 detach 也返回 false', () =>
    {
        const { mesh } = makeScene();
        const weapon = makeWeapon();

        mustAttach(weapon, mesh, 'hand');

        expect(detachFromBone(weapon)).toBe(true);
        expect(detachFromBone(weapon)).toBe(false);
        expect(detachFromBone(makeWeapon('never-attached'))).toBe(false);
        expect(getBoneAttachment(weapon)).toBeNull();
    });

    it('拒绝把对象挂到自己的子孙骨骼上（世界矩阵反馈环）', () =>
    {
        const root = makeObject3D('root');
        logicOrThrow(root);

        const mesh = makeObject3D('mesh');
        logicOrThrow(mesh);
        addChild(root, mesh);

        // holder → hand：holder 是 hand 的祖先，把 holder 挂到 hand 上会形成反馈环
        const holder = makeObject3D('holder');
        logicOrThrow(holder);
        addChild(root, holder);

        const hand = makeObject3D('hand');
        logicOrThrow(hand);
        addChild(holder, hand);

        addSkeleton(mesh, ['hand']);

        expect(attachToBone(holder, mesh, 'hand')).toBeNull();
        expect(getBoneAttachment(holder)).toBeNull();
    });

    it('骨骼被移出对象树后不崩溃：同步失败、保持最后变换', () =>
    {
        const { root, mesh, hand } = makeScene();
        const weapon = makeWeapon();
        const attachment = mustAttach(weapon, mesh, 'hand');

        updateBoneAttachments();
        expect(worldPositionOf(weapon)).toEqual([10, 0, 0]);

        // 模拟骨骼被释放：从父级 children 移除（children 里是响应式代理，按 raw 身份查找）
        const children = reactive(root).children as Object3D[];
        const boneIndex = children.findIndex((child) => toRaw(child) === hand);
        expect(boneIndex).toBeGreaterThanOrEqual(0);
        children.splice(boneIndex, 1);

        expect(() => updateBoneAttachments()).not.toThrow();
        expect(updateBoneAttachments()).toBe(0);
        expect(worldPositionOf(weapon)).toEqual([10, 0, 0]);
        expect(attachment.update()).toBe(false);

        // 显式 detach 仍然可用
        expect(detachFromBone(weapon)).toBe(true);
    });

    it('网格的 Skeleton 组件被移除 / 网格被 dispose 后不崩溃', () =>
    {
        const { mesh } = makeScene();
        const weapon = makeWeapon();
        mustAttach(weapon, mesh, 'hand');

        // 移除 Skeleton 组件（骨骼节点仍在树里）
        const components = reactive(mesh).components as Components[];
        const skeletonIndex = components.findIndex((component) => (component as { __type__?: string }).__type__ === 'Skeleton');
        expect(skeletonIndex).toBeGreaterThanOrEqual(0);
        components.splice(skeletonIndex, 1);

        expect(() => updateBoneAttachments()).not.toThrow();
        expect(updateBoneAttachments()).toBe(0);
        expect(worldPositionOf(weapon)).toEqual([1, 1, 1]); // 从未同步过，保持初始值

        // 网格整体释放：之后同步同样静默失败
        logicOrThrow(mesh).dispose();
        expect(() => updateBoneAttachments()).not.toThrow();
        expect(updateBoneAttachments()).toBe(0);
    });

    it('offset 创建时被复制：外部修改原矩阵不影响已挂载的挂点', () =>
    {
        const { mesh } = makeScene();
        const weapon = makeWeapon();
        const offset = positionMatrix(0, 2, 0);

        const attachment = mustAttach(weapon, mesh, 'hand', offset);

        // 外部继续改原矩阵（挂点内部应保存副本）
        offset.elements[13] = 99;

        expect(attachment.offset.elements[13]).toBe(2);
        updateBoneAttachments();
        expect(worldPositionOf(weapon)).toEqual([10, 2, 0]);
    });

    it('attach 失败时保留已有挂点（不破坏原挂载）', () =>
    {
        const { mesh, hand } = makeScene();
        const weapon = makeWeapon();
        mustAttach(weapon, mesh, 'hand', positionMatrix(0, 2, 0));
        updateBoneAttachments();
        expect(worldPositionOf(weapon)).toEqual([10, 2, 0]);

        // 目标骨骼不存在：返回 null，但原挂点仍在、仍继续同步
        expect(attachToBone(weapon, mesh, 'no-such-bone')).toBeNull();
        expect(getBoneAttachment(weapon)).not.toBeNull();

        reactive(hand).position = { x: 20, y: 0, z: 0 };
        expect(updateBoneAttachments()).toBe(1);
        expect(worldPositionOf(weapon)).toEqual([20, 2, 0]);
    });

    it('名字不在 Skeleton.boneNames 但树里有同名节点：仍按名挂载，boneIndex 记为 -1', () =>
    {
        const { root, mesh } = makeScene();
        // Skeleton 的 boneNames 只有 hand/foot；tail 只存在于对象树里
        const tail = makeObject3D('tail', { position: { x: 0, y: 0, z: 7 } });
        logicOrThrow(tail);
        addChild(root, tail);

        const weapon = makeWeapon();
        const attachment = mustAttach(weapon, mesh, 'tail');

        expect(attachment.boneName).toBe('tail');
        expect(attachment.boneIndex).toBe(-1);
        updateBoneAttachments();
        expect(worldPositionOf(weapon)).toEqual([0, 0, 7]);
    });

    it('无挂点时 updateBoneAttachments 返回 0（空表遍历安全）', () =>
    {
        expect(updateBoneAttachments()).toBe(0);
    });
});

/**
 * 顺带钉住「世界矩阵 = 骨骼世界矩阵 × offset」的矩阵乘法顺序：
 * `mat4FromTRS` 造出的 offset（旋转 + 平移）与 positionMatrix 情形互补，
 * 防止有人后续把 mat4Append 的参数顺序改反而测试仍绿。
 */
describe('offset 的乘法顺序（mat4Append 语义守卫）', () =>
{
    it('offset 同时含旋转与平移时按「骨骼世界 × offset」合成', () =>
    {
        const { mesh } = makeScene();
        const weapon = makeWeapon();

        // offset：先绕 Z 转 90°，再平移 (1,0,0)（TRS 语义：M = T × R）
        const offset: Matrix4x4 = {
            __type__: 'Matrix4x4',
            ...mat4FromTRS({ x: 1, y: 0, z: 0 }, { x: 0, y: 0, z: Math.PI / 2 }, { x: 1, y: 1, z: 1 }),
        };

        mustAttach(weapon, mesh, 'hand', offset);
        updateBoneAttachments();

        // 骨骼在 (10,0,0)、无旋转：世界原点 = (10,0,0) + T(1,0,0) = (11,0,0)
        expect(worldPositionOf(weapon)).toEqual([11, 0, 0]);
        // 旋转分量来自 offset 本身（绕 Z 90°）
        const e = logicOrThrow(weapon).local2world.elements;

        expect(e[0]).toBeCloseTo(0, 6);
        expect(e[1]).toBeCloseTo(1, 6);
        expect(e[4]).toBeCloseTo(-1, 6);
        expect(e[5]).toBeCloseTo(0, 6);
    });
});
