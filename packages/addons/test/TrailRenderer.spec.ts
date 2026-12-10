import { describe, expect, it } from 'vitest';

// 必须最先：feng3d barrel 会拉起 @feng3d/webgpu，先 stub 全局（与其它 addons spec 同模式）
import './browser-stub';

import { logicOrThrow, reactive, UnReadonly } from 'feng3d';
import type { CustomGeometry, Object3D } from 'feng3d';
// 副作用导入以触发 registerLogic('TrailRenderer', ...)：
// 只用 `import type` / 未在值位置使用的绑定会被 esbuild 整条擦除。
import '../src/trail/TrailRenderer';
import type { TrailRenderer, TrailRendererLogic } from '../src/trail/TrailRenderer';

/**
 * TrailRenderer logic 的最小集成测试（无 GPU）。
 *
 * 覆盖「记录目标世界位置 → 重建条带几何 → 清空 / 释放」这条数据通路；
 * 纯几何规则本身由 `trail.spec.ts` 覆盖。本文件的价值是让 addons 的
 * **按包覆盖率**不因新增组件而跌破地板。
 */

/** 造一个带默认位置的移动对象 */
function createMover(): Object3D
{
    return { __type__: 'Object3D', name: 'Mover', position: { x: 0, y: 0, z: 0 } };
}

/** 造拖尾组件数据（小容量便于断言） */
function createTrail(target: Object3D): TrailRenderer
{
    return {
        __type__: 'TrailRenderer',
        target,
        maxPoints: 8,
        minDistance: 0.1,
        startWidth: 0.5,
        endWidth: 0,
        startColor: { __type__: 'Color4', r: 1, g: 1, b: 1, a: 1 },
        endColor: { __type__: 'Color4', r: 0, g: 0, b: 1, a: 0 },
        facing: 'up',
    };
}

describe('TrailRenderer logic', () =>
{
    it('记录目标世界位置并按历史重建条带几何', () =>
    {
        const host: Object3D = { __type__: 'Object3D', name: 'TrailHost' };
        const mover = createMover();
        const trail = createTrail(mover);

        const trailLogic = logicOrThrow(trail) as TrailRendererLogic;
        trailLogic.init(host);

        expect(trailLogic.trailPointCount).toBe(0);
        // 首次 update 记录一个点，单点不生成几何
        trailLogic.update(16);
        expect(trailLogic.trailPointCount).toBe(1);
        expect((trail.geometry as CustomGeometry).positions).toEqual([]);

        // 目标移动超过 minDistance 后才接受第二个点
        (reactive(mover) as UnReadonly<Object3D>).position = { x: 1, y: 0, z: 0 };
        trailLogic.update(16);
        expect(trailLogic.trailPointCount).toBe(2);

        const geometryData = trail.geometry as CustomGeometry;
        // 2 个历史点 → 4 个顶点 / 6 个索引
        expect(geometryData.positions).toHaveLength(12);
        expect(geometryData.indices).toEqual([0, 1, 2, 1, 3, 2]);

        trailLogic.dispose();
    });

    it('clearTrail 清空历史并清空网格；minInterval 节流生效', () =>
    {
        const host: Object3D = { __type__: 'Object3D', name: 'TrailHost' };
        const mover = createMover();
        const trail = createTrail(mover);
        (reactive(trail) as UnReadonly<TrailRenderer>).minInterval = 100;

        const trailLogic = logicOrThrow(trail) as TrailRendererLogic;
        trailLogic.init(host);

        // 间隔不足 100ms：不记录
        trailLogic.update(16);
        expect(trailLogic.trailPointCount).toBe(0);

        // 累计足够后记录一次
        trailLogic.update(100);
        expect(trailLogic.trailPointCount).toBe(1);

        trailLogic.clearTrail();
        expect(trailLogic.trailPointCount).toBe(0);
        expect((trail.geometry as CustomGeometry).positions).toEqual([]);

        trailLogic.dispose();
    });

    it('geometry 与默认材质由组件自行补齐', () =>
    {
        const trail = createTrail(createMover());

        const trailLogic = logicOrThrow(trail) as TrailRendererLogic;
        expect(trail.geometry?.__type__).toBe('CustomGeometry');
        expect(trail.material?.__type__).toBe('ColorMaterial');
        expect(trailLogic.entity).toBeNull();

        trailLogic.dispose();
    });
});
