import { logicOrThrow, reactive } from '@feng3d/reactivity';
import { describe, expect, it, vi } from 'vitest';
import './Object3D';
import type { Object3D } from './Object3D';
import './TransformLayout';
import type { TransformLayout } from './TransformLayout';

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
                __type__: 'TransformLayout',
                position: { x: 0, y: 0, z: 0 },
                size: { x: 200, y: 100, z: 1 },
                leftTop: { x: 0, y: 0, z: 0 },
                rightBottom: { x: 0, y: 0, z: 0 },
                anchorMin: { x: 0.5, y: 0.5, z: 0.5 },
                anchorMax: { x: 0.5, y: 0.5, z: 0.5 },
                pivot: { x: 0.5, y: 0.5, z: 0.5 },
            } as TransformLayout],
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
    });
});
