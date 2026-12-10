import { logicOrThrow, reactive, toRaw } from '@feng3d/reactivity';
import { describe, expect, it, vi } from 'vitest';
import './Object3D';
import type { Object3D } from './Object3D';
import './TransformLayout';
import type { TransformLayout } from './TransformLayout';
import { ticker } from '../utils/Ticker';

/** 造一份最小布局数据；测试按需覆盖字段。 */
function createLayout(overrides: Partial<TransformLayout> = {}): TransformLayout
{
    return {
        __type__: 'TransformLayout',
        position: { x: 0, y: 0, z: 0 },
        size: { x: 1, y: 1, z: 1 },
        leftTop: { x: 0, y: 0, z: 0 },
        rightBottom: { x: 0, y: 0, z: 0 },
        anchorMin: { x: 0.5, y: 0.5, z: 0.5 },
        anchorMax: { x: 1, y: 1, z: 0.5 },
        pivot: { x: 0.5, y: 0.5, z: 0.5 },
        ...overrides,
    };
}

describe('TransformLayout', () =>
{
    it('dispose 后不再响应布局失效（issue #642）', async () =>
    {
        const child: Object3D = {
            __type__: 'Object3D',
            components: [{
                __type__: 'TransformLayout',
                position: { x: 0, y: 0, z: 0 },
                size: { x: 1, y: 1, z: 1 },
                leftTop: { x: 0, y: 0, z: 0 },
                rightBottom: { x: 0, y: 0, z: 0 },
                anchorMin: { x: 0.5, y: 0.5, z: 0.5 },
                anchorMax: { x: 1, y: 1, z: 0.5 },
                pivot: { x: 0.5, y: 0.5, z: 0.5 },
            } as TransformLayout],
        };
        const parent: Object3D = {
            __type__: 'Object3D',
            components: [{
                ...createLayout({ size: { x: 200, y: 100, z: 1 }, anchorMax: { x: 0.5, y: 0.5, z: 0.5 } }),
            }],
            children: [child],
        };

        logicOrThrow(parent);

        const childLogic = logicOrThrow(child);
        const layout = child.components![0] as TransformLayout;
        const layoutLogic = logicOrThrow(layout);

        await vi.waitFor(() =>
        {
            expect(childLogic.position).toEqual({ x: 50, y: 25, z: 0 });
        });

        layoutLogic.dispose();
        reactive(layout).leftTop = { x: 5, y: 5, z: 0 };
        layoutLogic.invalidateLayout();
        await new Promise((resolve) => setTimeout(resolve, 50));

        expect(childLogic.position).toEqual({ x: 50, y: 25, z: 0 });
        logicOrThrow(parent).dispose();
    });

    it('重复失效只安排下一帧一次', () =>
    {
        const nextframe = vi.spyOn(ticker, 'nextframe').mockImplementation(() => ticker);
        const layout = createLayout();
        const object3D: Object3D = { __type__: 'Object3D', components: [layout] };

        try
        {
            logicOrThrow(object3D);
            const layoutLogic = logicOrThrow(layout);
            expect(nextframe).toHaveBeenCalledTimes(1);

            layoutLogic.invalidateLayout();
            layoutLogic.invalidateLayout();
            layoutLogic.invalidateLayout();

            expect(nextframe).toHaveBeenCalledTimes(1);
            layoutLogic.dispose();
            logicOrThrow(object3D).dispose();
        }
        finally
        {
            nextframe.mockRestore();
        }
    });

    it('父级缺失时重试，挂上父级后完成布局', () =>
    {
        const parent: Object3D = {
            __type__: 'Object3D',
            components: [createLayout({ size: { x: 200, y: 100, z: 1 }, anchorMax: { x: 0.5, y: 0.5, z: 0.5 } })],
            children: [],
        };
        const parentLogic = logicOrThrow(parent);
        void parentLogic.children.length;
        const child: Object3D = {
            __type__: 'Object3D',
            components: [createLayout()],
        };
        const callbacks: ((interval: number) => void)[] = [];
        const nextframe = vi.spyOn(ticker, 'nextframe').mockImplementation((callback) =>
        {
            callbacks.push(callback);

            return ticker;
        });

        try
        {
            const childLogic = logicOrThrow(child);
            const layoutLogic = logicOrThrow(child.components![0] as TransformLayout);

            expect(callbacks).toHaveLength(1);
            callbacks.shift()!(0);
            expect(callbacks).toHaveLength(1);

            reactive(parent).children!.push(child);
            expect(toRaw(childLogic.parent)).toBe(parent);

            callbacks.shift()!(0);
            expect(childLogic.position).toEqual({ x: 50, y: 25, z: 0 });
            layoutLogic.dispose();
        }
        finally
        {
            nextframe.mockRestore();
            parentLogic.dispose();
        }
    });

    it('父级持续缺失时有限重试，不会永久逐帧调度', () =>
    {
        const callbacks: ((interval: number) => void)[] = [];
        const nextframe = vi.spyOn(ticker, 'nextframe').mockImplementation((callback) =>
        {
            callbacks.push(callback);

            return ticker;
        });
        const layout = createLayout();
        const object3D: Object3D = { __type__: 'Object3D', components: [layout] };

        try
        {
            logicOrThrow(object3D);
            const layoutLogic = logicOrThrow(layout);

            callbacks.shift()!(0);
            callbacks.shift()!(0);
            callbacks.shift()!(0);
            callbacks.shift()!(0);
            expect(callbacks).toHaveLength(0);

            layoutLogic.invalidateLayout();
            expect(callbacks).toHaveLength(1);
            layoutLogic.dispose();
            logicOrThrow(object3D).dispose();
        }
        finally
        {
            nextframe.mockRestore();
        }
    });

    it('dispose 用稳定回调引用摘除 ticker，并拒绝后续失效', () =>
    {
        const callbacks: ((interval: number) => void)[] = [];
        const nextframe = vi.spyOn(ticker, 'nextframe').mockImplementation((callback) =>
        {
            callbacks.push(callback);

            return ticker;
        });
        const layout = createLayout();
        const object3D: Object3D = { __type__: 'Object3D', components: [layout] };

        try
        {
            logicOrThrow(object3D);
            const layoutLogic = logicOrThrow(layout);
            const scheduledCallback = callbacks[0];
            const offframe = vi.spyOn(ticker, 'offframe').mockImplementation(() => ticker);

            try
            {
                layoutLogic.dispose();

                expect(offframe).toHaveBeenCalledWith(scheduledCallback, undefined);
                layoutLogic.invalidateLayout();
                expect(nextframe).toHaveBeenCalledTimes(1);
            }
            finally
            {
                offframe.mockRestore();
            }
            logicOrThrow(object3D).dispose();
        }
        finally
        {
            nextframe.mockRestore();
        }
    });
});
