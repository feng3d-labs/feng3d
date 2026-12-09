// 副作用导入：Object3D / TransformLayout 都是纯数据类型，只用作标注的 import 会被转译器擦除，
// 那样 feng3d 的 registerLogic 注册就不会执行（logic() 会返回 null）。
import 'feng3d';
import { Components, Object3D, TransformLayout } from 'feng3d';
import { logicOrThrow, reactive } from '@feng3d/reactivity';
import { describe, expect, it, vi } from 'vitest';
// 副作用导入：Transform2D 是纯数据类型，只用作标注的 import 会被转译器擦除，
// 那样本包 src 里的 registerLogic('Transform2D') 就不会执行。
import '../src/core/Transform2D';
import { Transform2D } from '../src/core/Transform2D';

/**
 * 挂载一个带 Transform2D 的 Object3D（触发组件 init）。
 *
 * @param data Transform2D 的额外初始字段
 */
function mountTransform2D(data: Partial<Transform2D> = {})
{
    const object3D: Object3D = {
        __type__: 'Object3D',
        components: [{ __type__: 'Transform2D', ...data } as Transform2D],
    };
    logicOrThrow(object3D);

    return { object3D, transform2D: object3D.components![0] as Transform2D };
}

describe('Transform2D（新架构迁移）', () =>
{
    it('init 会补上缺失的 TransformLayout 依赖组件', () =>
    {
        const { object3D } = mountTransform2D();
        const transformLayout = logicOrThrow(object3D).getComponent<TransformLayout>('TransformLayout');

        expect(transformLayout).toBeTruthy();
        expect(transformLayout!.position).toEqual({ x: 0, y: 0, z: 0 });
    });

    it('rect 由布局组件的 pivot / size 派生（默认 pivot=0.5、size=1）', () =>
    {
        const { transform2D } = mountTransform2D();

        expect(logicOrThrow(transform2D).rect).toEqual({ __type__: 'Vector4', x: -0.5, y: -0.5, z: 1, w: 1 });
    });

    it('只声明 Transform2D.size（没有显式声明布局组件）时，init 即镜像到布局组件', () =>
    {
        const { object3D, transform2D } = mountTransform2D({ size: { x: 100, y: 50 } });

        const transformLayout = logicOrThrow(object3D).getComponent<TransformLayout>('TransformLayout')!;
        expect(transformLayout.size).toEqual({ x: 100, y: 50, z: 1 });
        expect(logicOrThrow(transform2D).rect).toEqual({ __type__: 'Vector4', x: -50, y: -25, z: 100, w: 50 });
    });

    it('只声明 Transform2D 的其它二维字段时，init 也一次性对齐进新建的布局组件', () =>
    {
        const { object3D, transform2D } = mountTransform2D({
            position: { x: 10, y: 20 },
            anchorMin: { x: 0, y: 0 },
            anchorMax: { x: 1, y: 1 },
            pivot: { x: 0, y: 0 },
            layout: { x: 1, y: 2, z: 3, w: 4 },
        });
        const layout = logicOrThrow(object3D).getComponent<TransformLayout>('TransformLayout')!;

        // 二维字段对齐，z 分量保持新建布局组件的占位值
        expect(layout.position).toEqual({ x: 10, y: 20, z: 0 });
        expect(layout.anchorMin).toEqual({ x: 0, y: 0, z: 0.5 });
        expect(layout.anchorMax).toEqual({ x: 1, y: 1, z: 0.5 });
        expect(layout.pivot).toEqual({ x: 0, y: 0, z: 0.5 });
        // layout 四元组 → leftTop.x / rightBottom.x / leftTop.y / rightBottom.y
        expect(layout.leftTop).toEqual({ x: 1, y: 3, z: 0 });
        expect(layout.rightBottom).toEqual({ x: 2, y: 4, z: 0 });
        // rect 随之更新（pivot 0,0 → 左上角 0,0）
        expect(logicOrThrow(transform2D).rect).toEqual({ __type__: 'Vector4', x: 0, y: 0, z: 1, w: 1 });
    });

    it('布局组件由场景显式声明时它是权威：首帧不用 Transform2D 的值覆盖，之后仍可变化驱动同步', () =>
    {
        const transform2DData = { __type__: 'Transform2D', size: { x: 100, y: 50 } } as Transform2D;
        const object3D: Object3D = {
            __type__: 'Object3D',
            components: [
                transform2DData,
                {
                    __type__: 'TransformLayout',
                    position: { x: 0, y: 0, z: 0 },
                    size: { x: 7, y: 8, z: 1 },
                    leftTop: { x: 0, y: 0, z: 0 },
                    rightBottom: { x: 0, y: 0, z: 0 },
                    anchorMin: { x: 0.5, y: 0.5, z: 0.5 },
                    anchorMax: { x: 0.5, y: 0.5, z: 0.5 },
                    pivot: { x: 0.5, y: 0.5, z: 0.5 },
                },
            ],
        };
        logicOrThrow(object3D);

        const layout = logicOrThrow(object3D).getComponent<TransformLayout>('TransformLayout')!;
        expect(layout.size).toEqual({ x: 7, y: 8, z: 1 });
        expect(transform2DData.size).toEqual({ x: 100, y: 50 });

        // 之后 Transform2D.size 发生变化，仍按变化驱动语义同步过去
        reactive(transform2DData).size = { x: 200, y: 100 };
        expect(layout.size).toEqual({ x: 200, y: 100, z: 1 });
    });

    it('写 Transform2D.size 会镜像到布局组件，并更新 rect', () =>
    {
        const { object3D, transform2D } = mountTransform2D();

        reactive(transform2D).size = { x: 100, y: 50 };

        const transformLayout = logicOrThrow(object3D).getComponent<TransformLayout>('TransformLayout')!;
        expect(transformLayout.size).toEqual({ x: 100, y: 50, z: 1 });
        expect(logicOrThrow(transform2D).rect).toEqual({ __type__: 'Vector4', x: -50, y: -25, z: 100, w: 50 });
    });

    it('写布局组件的 pivot 会回写到 Transform2D（反向镜像）', () =>
    {
        const { object3D, transform2D } = mountTransform2D();
        const transformLayout = logicOrThrow(object3D).getComponent<TransformLayout>('TransformLayout')!;

        reactive(transformLayout).pivot = { x: 0, y: 0, z: 0.5 };

        expect(transform2D.pivot).toEqual({ x: 0, y: 0 });
    });

    it('Transform2D.rotation 与宿主 Object3D 的 rotation.z 双向镜像', () =>
    {
        const { object3D, transform2D } = mountTransform2D();

        reactive(transform2D).rotation = 0.5;
        expect(logicOrThrow(object3D).rotation.z).toBe(0.5);

        reactive(object3D).rotation = { x: 0, y: 0, z: 1.5 };
        expect(transform2D.rotation).toBe(1.5);
    });

    it('Transform2D.scale.x/y 与宿主 Object3D 的 scale 双向镜像（z 保持原值）', () =>
    {
        const { object3D, transform2D } = mountTransform2D();

        reactive(transform2D).scale = { x: 2, y: 3 };
        expect(logicOrThrow(object3D).scale).toEqual({ x: 2, y: 3, z: 1 });

        reactive(object3D).scale = { x: 4, y: 5, z: 6 };
        expect(transform2D.scale).toEqual({ x: 4, y: 5 });
        expect(logicOrThrow(object3D).scale.z).toBe(6);
    });

    it('只声明 Transform2D.size 的父元素，子元素布局结果与显式声明布局组件一致', async () =>
    {
        /** 子元素：anchor 从 0.5 拉伸到 1 —— 布局结果依赖父元素的 size */
        function stretchedChild(): Object3D
        {
            return {
                __type__: 'Object3D',
                components: [{
                    __type__: 'Transform2D',
                    anchorMin: { x: 0.5, y: 0.5 },
                    anchorMax: { x: 1, y: 1 },
                    pivot: { x: 0.5, y: 0.5 },
                } as unknown as Components],
            };
        }

        // A：父元素只声明 Transform2D.size（issue #729 的写法）
        const onlyTransform2D: Object3D = {
            __type__: 'Object3D',
            components: [{ __type__: 'Transform2D', size: { x: 200, y: 100 } } as unknown as Components],
            children: [stretchedChild()],
        };
        // B：同样数据，父元素显式声明布局组件（对照系）
        const explicitLayout: Object3D = {
            __type__: 'Object3D',
            components: [{
                __type__: 'TransformLayout',
                position: { x: 0, y: 0, z: 0 },
                size: { x: 200, y: 100, z: 1 },
                leftTop: { x: 0, y: 0, z: 0 },
                rightBottom: { x: 0, y: 0, z: 0 },
                anchorMin: { x: 0.5, y: 0.5, z: 0.5 },
                anchorMax: { x: 0.5, y: 0.5, z: 0.5 },
                pivot: { x: 0.5, y: 0.5, z: 0.5 },
            } as Components],
            children: [stretchedChild()],
        };

        logicOrThrow(onlyTransform2D);
        logicOrThrow(explicitLayout);

        await vi.waitFor(() =>
        {
            const a = logicOrThrow(onlyTransform2D.children![0]).position;
            const b = logicOrThrow(explicitLayout.children![0]).position;
            // 修复前 A 的父布局 size 停在 1×1，子元素会被算成 0.25 / 0.125（issue #729）；
            // 首帧对齐后与 B 一致：0.5 锚点拉伸到 1，尺寸 200×100 → 中心 (50, 25)。
            expect(a).toEqual(b);
            expect(a.x).toBe(50);
            expect(a.y).toBe(25);
        });
    });
});
