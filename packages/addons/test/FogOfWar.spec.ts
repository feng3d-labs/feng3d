import { describe, expect, it } from 'vitest';

import { createFogOfWar, DEFAULT_FOG_COLORS, FogState, hasLineOfSight } from '../src/gameplay/FogOfWar';
import type { FogOfWar } from '../src/gameplay/FogOfWar';

/** 收集某个阵营当前可见的格子坐标。 */
function visibleCells(fog: FogOfWar, teamId = 0): Array<[number, number]>
{
    const cells: Array<[number, number]> = [];
    for (let y = 0; y < fog.height; y++)
    {
        for (let x = 0; x < fog.width; x++)
        {
            if (fog.isVisible(x, y, teamId)) cells.push([x, y]);
        }
    }

    return cells;
}

/** 断言坐标集合与期望集合完全一致（顺序无关）。 */
function expectCells(actual: Array<[number, number]>, expected: Array<[number, number]>)
{
    const norm = (cells: Array<[number, number]>) => cells.map(([x, y]) => `${x},${y}`).sort();
    expect(norm(actual)).toEqual(norm(expected));
}

describe('hasLineOfSight 网格射线', () =>
{
    const open = () => false;

    it('无障碍时任意两点通视', () =>
    {
        expect(hasLineOfSight(0, 0, 4, 4, open)).toBe(true);
        expect(hasLineOfSight(2, 3, 2, 0, open)).toBe(true);
        expect(hasLineOfSight(1, 1, 1, 1, open)).toBe(true);
    });

    it('途中不透明格挡住视线', () =>
    {
        const wall = (x: number, y: number) => x === 2 && y === 0;
        expect(hasLineOfSight(0, 0, 4, 0, wall)).toBe(false);
    });

    it('目标本身是不透明格时仍可见（能看到墙面）', () =>
    {
        const wall = (x: number, y: number) => x === 4 && y === 0;
        expect(hasLineOfSight(0, 0, 4, 0, wall)).toBe(true);
    });
});

describe('FogOfWar 可见性计算', () =>
{
    it('初始全部未探索；半径 0 只点亮观察者自身', () =>
    {
        const fog = createFogOfWar({ width: 5, height: 5 });
        expect(fog.getState(2, 2)).toBe(FogState.Unexplored);

        fog.addObserver({ x: 2, y: 2, radius: 0 });
        fog.update();

        expectCells(visibleCells(fog), [[2, 2]]);
        expect(fog.getState(2, 2)).toBe(FogState.Visible);
        expect(fog.isExplored(2, 2)).toBe(true);
        expect(fog.getState(2, 1)).toBe(FogState.Unexplored);
    });

    it('半径 1 点亮 3×3，半径外仍是未探索', () =>
    {
        const fog = createFogOfWar({ width: 7, height: 7, observers: [{ x: 3, y: 3, radius: 1 }] });
        fog.update();

        const cells = visibleCells(fog);
        expect(cells.length).toBe(9);
        expect(cells).toContainEqual([2, 2]);
        expect(cells).toContainEqual([4, 4]);
        expect(fog.getState(1, 1)).toBe(FogState.Unexplored);
    });

    it('墙壁可见但挡住其后的格子', () =>
    {
        const fog = createFogOfWar({
            width: 8,
            height: 3,
            opaque: [[4, 1]],
            observers: [{ x: 1, y: 1, radius: 6 }],
        });
        fog.update();

        expect(fog.getState(4, 1)).toBe(FogState.Visible); // 墙面本身
        expect(fog.getState(5, 1)).toBe(FogState.Unexplored); // 墙后
        expect(fog.isExplored(5, 1)).toBe(false);
        expect(fog.getState(7, 1)).toBe(FogState.Unexplored);
    });

    it('墙角遮挡：两侧正交格都挡时，对角格不可见', () =>
    {
        const fog = createFogOfWar({
            width: 5,
            height: 5,
            opaque: [[1, 0], [0, 1]],
            observers: [{ x: 0, y: 0, radius: 3 }],
        });
        fog.update();

        expect(fog.getState(1, 0)).toBe(FogState.Visible);
        expect(fog.getState(0, 1)).toBe(FogState.Visible);
        expect(fog.getState(1, 1)).toBe(FogState.Unexplored);
    });

    it('墙角遮挡：只挡一侧时可以擦着墙角看到对角格', () =>
    {
        const fog = createFogOfWar({
            width: 5,
            height: 5,
            opaque: [[1, 0]],
            observers: [{ x: 0, y: 0, radius: 3 }],
        });
        fog.update();

        expect(fog.getState(1, 1)).toBe(FogState.Visible);
    });

    it('边界地图：观察者贴边时只遍历地图内格子且不越界', () =>
    {
        const fog = createFogOfWar({ width: 3, height: 3, observers: [{ x: 0, y: 0, radius: 2 }] });
        fog.update();

        // reach = 2.5 → 除对角 (2,2)（距离² = 8 > 6.25）外全部可见。
        expectCells(visibleCells(fog), [
            [0, 0], [1, 0], [2, 0],
            [0, 1], [1, 1], [2, 1],
            [0, 2], [1, 2],
        ]);
        expect(fog.getVisibleMask().length).toBe(9);

        const corner = createFogOfWar({ width: 3, height: 3, observers: [{ x: 2, y: 2, radius: 2 }] });
        corner.update();
        expect(visibleCells(corner).length).toBe(8);
        expect(corner.getState(0, 0)).toBe(FogState.Unexplored);
    });
});

describe('FogOfWar 探索记忆与多观察者', () =>
{
    it('离开视野后由「可见」转为「已探索」，历史不丢失', () =>
    {
        const fog = createFogOfWar({ width: 5, height: 1 });
        const id = fog.addObserver({ x: 0, y: 0, radius: 1 });
        fog.update();
        expect(fog.getState(0, 0)).toBe(FogState.Visible);

        fog.updateObserver(id, { x: 4, y: 0 });
        fog.update();

        expect(fog.getState(0, 0)).toBe(FogState.Explored);
        expect(fog.isVisible(0, 0)).toBe(false);
        expect(fog.isExplored(0, 0)).toBe(true);
        expect(fog.getState(2, 0)).toBe(FogState.Unexplored);
        expect(fog.getState(4, 0)).toBe(FogState.Visible);
    });

    it('同阵营多观察者取并集，不同阵营互相隔离', () =>
    {
        const fog = createFogOfWar({ width: 9, height: 1 });
        fog.addObserver({ teamId: 0, x: 0, y: 0, radius: 1 });
        fog.addObserver({ teamId: 0, x: 8, y: 0, radius: 1 });
        fog.addObserver({ teamId: 1, x: 4, y: 0, radius: 0 });
        fog.update();

        expectCells(visibleCells(fog, 0), [[0, 0], [1, 0], [7, 0], [8, 0]]);
        expect(fog.getState(4, 0, 0)).toBe(FogState.Unexplored);
        expectCells(visibleCells(fog, 1), [[4, 0]]);
        expect(fog.getState(0, 0, 1)).toBe(FogState.Unexplored);
    });

    it('update(teamId) 只更新指定阵营', () =>
    {
        const fog = createFogOfWar({ width: 5, height: 1 });
        const a = fog.addObserver({ teamId: 0, x: 0, y: 0, radius: 0 });
        fog.addObserver({ teamId: 1, x: 4, y: 0, radius: 0 });
        fog.update();

        fog.updateObserver(a, { x: 2, y: 0 });
        fog.update(1); // 只刷新阵营 1

        expect(fog.getState(0, 0, 0)).toBe(FogState.Visible); // 阵营 0 仍是上一帧结果
        expect(fog.getState(2, 0, 0)).toBe(FogState.Unexplored);
        expect(fog.getState(4, 0, 1)).toBe(FogState.Visible);
    });
});

describe('FogOfWar 查询接口', () =>
{
    it('颜色数据按三态输出指定 RGBA，长度 = 宽×高×4', () =>
    {
        const fog = createFogOfWar({
            width: 4,
            height: 1,
            colors: {
                unexplored: { r: 1, g: 2, b: 3, a: 4 },
                explored: { r: 5, g: 6, b: 7, a: 8 },
                visible: { r: 9, g: 10, b: 11, a: 12 },
            },
        });
        const id = fog.addObserver({ x: 0, y: 0, radius: 0 });
        fog.update();
        fog.updateObserver(id, { x: 3, y: 0 });
        fog.update();

        const data = fog.getColorData();
        expect(data.length).toBe(4 * 1 * 4);
        expect([...data.slice(0, 4)]).toEqual([5, 6, 7, 8]); // (0,0) 已探索
        expect([...data.slice(4, 8)]).toEqual([1, 2, 3, 4]); // (1,0) 未探索
        expect([...data.slice(12, 16)]).toEqual([9, 10, 11, 12]); // (3,0) 当前可见
    });

    it('默认颜色三态互不相同', () =>
    {
        const { unexplored, explored, visible } = DEFAULT_FOG_COLORS;
        expect(unexplored).not.toEqual(explored);
        expect(explored).not.toEqual(visible);
        expect(unexplored).not.toEqual(visible);
    });

    it('位图是活引用，update 后能读到最新可见状态', () =>
    {
        const fog = createFogOfWar({ width: 5, height: 1 });
        const mask = fog.getVisibleMask();
        expect(mask.length).toBe(5);
        expect([...mask]).toEqual([0, 0, 0, 0, 0]);

        fog.addObserver({ x: 2, y: 0, radius: 0 });
        fog.update();
        expect(mask[2]).toBe(1);
        expect(fog.getExploredMask()[2]).toBe(1);
    });

    it('reset 清空三态；观察者与阻挡保留', () =>
    {
        const fog = createFogOfWar({ width: 5, height: 1, opaque: [[2, 0]] });
        fog.addObserver({ x: 0, y: 0, radius: 4 });
        fog.update();
        expect(fog.isExplored(0, 0)).toBe(true);

        fog.reset();
        expect(fog.getState(0, 0)).toBe(FogState.Unexplored);
        expect(fog.isExplored(0, 0)).toBe(false);
        expect(fog.isOpaque(2, 0)).toBe(true);
        expect(fog.getObservers().length).toBe(1);
    });

    it('观察者增删查与参数校验', () =>
    {
        const fog = createFogOfWar({ width: 5, height: 5 });
        const id = fog.addObserver({ teamId: 2, x: 1, y: 1, radius: 2 });
        expect(fog.getObserver(id)).toEqual({ id, teamId: 2, x: 1, y: 1, radius: 2 });
        expect(fog.getObservers(2).length).toBe(1);
        expect(fog.getObservers(0).length).toBe(0);

        expect(fog.removeObserver(id)).toBe(true);
        expect(fog.removeObserver(id)).toBe(false);
        expect(fog.getObserver(id)).toBeUndefined();

        expect(() => fog.addObserver({ x: 5, y: 0, radius: 1 })).toThrow(RangeError);
        expect(() => fog.addObserver({ x: 0, y: 0, radius: -1 })).toThrow(RangeError);
        expect(() => fog.addObserver({ x: 0.5, y: 0, radius: 1 })).toThrow(RangeError);
        expect(() => fog.updateObserver(999, { x: 0 })).toThrow(Error);
    });

    it('阻挡格支持坐标数组与回调两种初始化方式', () =>
    {
        const fromArray = createFogOfWar({ width: 3, height: 1, opaque: [[1, 0]] });
        expect(fromArray.isOpaque(1, 0)).toBe(true);
        expect(fromArray.isOpaque(0, 0)).toBe(false);

        const fromCallback = createFogOfWar({ width: 3, height: 1, opaque: (x) => x === 2 });
        expect(fromCallback.isOpaque(2, 0)).toBe(true);

        fromCallback.setOpaque(2, 0, false);
        expect(fromCallback.isOpaque(2, 0)).toBe(false);
        fromCallback.setOpaque(99, 0, true); // 越界忽略
        expect(fromCallback.isOpaque(99, 0)).toBe(false);
    });
});
