import { assert, describe, it } from 'vitest';
import type { Line3Like } from '../../src/geom/line3';
import {
    voxelGridCreate,
    voxelGridGetCell,
    voxelGridIndex,
    voxelGridRaycast,
    voxelGridSetCell,
} from '../../src/geom/voxelGrid';

/** 单个体素占用的默认网格：3×3×3、单位体素、原点在 (0,0,0)。 */
const grid3 = () => voxelGridCreate({ x: 3, y: 3, z: 3 });

/** 构造射线字面量（`Line3Like` 不带 `__type__`，纯函数可直接消费）。 */
const ray = (origin: [number, number, number], direction: [number, number, number]): Line3Like => ({
    origin: { x: origin[0], y: origin[1], z: origin[2] },
    direction: { x: direction[0], y: direction[1], z: direction[2] },
});

const near = (a: number, b: number, msg?: string) => assert.ok(Math.abs(a - b) < 1e-9, `${msg ?? ''} 期望 ${b} 实际 ${a}`);

/**
 * `voxelGrid` 纯函数层的契约测试（issue #121 预研）。
 *
 * 期望值全部手算硬编码：网格为 3×3×3、单位体素、原点 (0,0,0) 时，
 * 体素 `(1,1,1)` 占据世界区间 `[1,2]³`。
 *
 * 覆盖 issue #121 要求的口径：空网格 / 单块 / 多块 / 边界 / 精度；
 * 另有一条「沿射线细采样」的参考实现交叉验证 DDA 不隧穿。
 */
describe('voxelGrid 纯函数层（issue #121）', () =>
{
    it('空网格：任何射线都未命中', () =>
    {
        const grid = grid3();

        assert.equal(voxelGridRaycast(grid, ray([-1, 1.5, 1.5], [1, 0, 0])), null);
        assert.equal(voxelGridRaycast(grid, ray([1.5, 1.5, 1.5], [0, 1, 0])), null);
    });

    it('空网格（任一轴为 0）与退化射线：返回 null', () =>
    {
        const empty = voxelGridCreate({ x: 0, y: 3, z: 3 });

        assert.equal(empty.data.length, 0);
        assert.equal(voxelGridRaycast(empty, ray([-1, 1, 1], [1, 0, 0])), null);

        const grid = grid3();
        voxelGridSetCell(grid, 1, 1, 1);

        // 零方向：退化射线
        assert.equal(voxelGridRaycast(grid, ray([0.5, 0.5, 0.5], [0, 0, 0])), null);
        // 负的 maxDistance：合法输入但不可能命中
        assert.equal(voxelGridRaycast(grid, ray([-1, 1.5, 1.5], [1, 0, 0]), -1), null);
    });

    it('索引换算与读写越界：索引 -1、写入 false、读取 false', () =>
    {
        const grid = voxelGridCreate({ x: 2, y: 3, z: 4 });
        const nz = 4;

        assert.equal(grid.data.length, 2 * 3 * 4);
        // 行优先：index = (x * ny + y) * nz + z
        assert.equal(voxelGridIndex(grid, 0, 0, 0), 0);
        assert.equal(voxelGridIndex(grid, 1, 2, 3), (1 * 3 + 2) * nz + 3);

        assert.equal(voxelGridIndex(grid, -1, 0, 0), -1);
        assert.equal(voxelGridIndex(grid, 2, 0, 0), -1);
        assert.equal(voxelGridIndex(grid, 0.5, 0, 0), -1);

        assert.equal(voxelGridGetCell(grid, 0, 0, 0), false);
        assert.equal(voxelGridSetCell(grid, 1, 2, 3), true);
        assert.equal(voxelGridGetCell(grid, 1, 2, 3), true);
        assert.equal(voxelGridGetCell(grid, 1, 2, 2), false);

        assert.equal(voxelGridSetCell(grid, 0, 0, 4), false);
        assert.equal(voxelGridGetCell(grid, 0, 0, 4), false);

        // 清除
        assert.equal(voxelGridSetCell(grid, 1, 2, 3, false), true);
        assert.equal(voxelGridGetCell(grid, 1, 2, 3), false);
    });

    it('单块：轴对齐射线命中入射面，距离与法线可手算', () =>
    {
        const grid = grid3();

        voxelGridSetCell(grid, 1, 1, 1);

        const hit = voxelGridRaycast(grid, ray([-1, 1.5, 1.5], [1, 0, 0]));

        assert.ok(hit);
        assert.equal(hit.x, 1);
        assert.equal(hit.y, 1);
        assert.equal(hit.z, 1);
        near(hit.distance, 2);
        near(hit.position.x, 1);
        near(hit.position.y, 1.5);
        near(hit.position.z, 1.5);
        assert.deepEqual(hit.normal, { x: -1, y: 0, z: 0 });
    });

    it('单块：从 +z / +x 方向命中，法线朝向射线来源', () =>
    {
        const grid = grid3();

        voxelGridSetCell(grid, 1, 1, 1);

        const fromZ = voxelGridRaycast(grid, ray([1.5, 1.5, 4], [0, 0, -1]));

        assert.ok(fromZ);
        near(fromZ.distance, 2);
        assert.deepEqual(fromZ.normal, { x: 0, y: 0, z: 1 });

        const fromX = voxelGridRaycast(grid, ray([4, 1.5, 1.5], [-1, 0, 0]));

        assert.ok(fromX);
        near(fromX.distance, 2);
        assert.deepEqual(fromX.normal, { x: 1, y: 0, z: 0 });
    });

    it('多块：返回沿射线最近的实心体素', () =>
    {
        const grid = grid3();

        voxelGridSetCell(grid, 0, 0, 0);
        voxelGridSetCell(grid, 1, 0, 0);
        voxelGridSetCell(grid, 2, 0, 0);

        const hit = voxelGridRaycast(grid, ray([-1, 0.5, 0.5], [1, 0, 0]));

        assert.ok(hit);
        assert.equal(hit.x, 0);
        near(hit.distance, 1);
    });

    it('多块：跳过空格子，命中后方体素', () =>
    {
        const grid = grid3();

        voxelGridSetCell(grid, 2, 2, 2);

        const hit = voxelGridRaycast(grid, ray([-1, 2.5, 2.5], [1, 0, 0]));

        assert.ok(hit);
        assert.equal(hit.x, 2);
        near(hit.distance, 3);
        near(hit.position.x, 2);
    });

    it('多块：斜向射线命中对角体素（距离按归一化方向）', () =>
    {
        const grid = grid3();

        voxelGridSetCell(grid, 0, 0, 0);
        voxelGridSetCell(grid, 2, 2, 2);

        const hit = voxelGridRaycast(grid, ray([-1, -1, -1], [1, 1, 1]));

        assert.ok(hit);
        assert.equal(hit.x, 0);
        near(hit.distance, Math.sqrt(3));
        near(hit.position.x, 0);
        near(hit.position.y, 0);
        near(hit.position.z, 0);

        // 反向：从 (4,4,4) 出发，命中最远的 (2,2,2)
        const back = voxelGridRaycast(grid, ray([4, 4, 4], [-1, -1, -1]));

        assert.ok(back);
        assert.equal(back.x, 2);
        assert.equal(back.y, 2);
        assert.equal(back.z, 2);
        near(back.distance, Math.sqrt(3));
    });

    it('多块：maxDistance 用于遮挡查询（够不到则未命中）', () =>
    {
        const grid = grid3();

        voxelGridSetCell(grid, 0, 0, 0);

        // 入射距离 √3 ≈ 1.732
        assert.equal(voxelGridRaycast(grid, ray([-1, -1, -1], [1, 1, 1]), 1), null);
        assert.ok(voxelGridRaycast(grid, ray([-1, -1, -1], [1, 1, 1]), 2));
    });

    it('边界：起点在实心体内立即命中（距离 0、法线为零向量）', () =>
    {
        const grid = grid3();

        voxelGridSetCell(grid, 1, 1, 1);

        const hit = voxelGridRaycast(grid, ray([1.5, 1.5, 1.5], [1, 0, 0]));

        assert.ok(hit);
        near(hit.distance, 0);
        assert.deepEqual(hit.normal, { x: 0, y: 0, z: 0 });
    });

    it('边界：起点在体素面上，向内命中 / 向外未命中', () =>
    {
        const grid = grid3();

        voxelGridSetCell(grid, 1, 1, 1);

        // 面 x=1 上，向内
        const hit = voxelGridRaycast(grid, ray([1, 1.5, 1.5], [1, 0, 0]));

        assert.ok(hit);
        near(hit.distance, 0);

        // 面 x=2 上，向外（体素 (2,1,1) 为空）
        assert.equal(voxelGridRaycast(grid, ray([2, 1.5, 1.5], [1, 0, 0])), null);
    });

    it('边界：贴网格最大面（平行于该面）不算命中', () =>
    {
        const grid = grid3();

        voxelGridSetCell(grid, 2, 2, 2);

        // y = 3 恰好是网格最大面；射线在该面上平行于 x 轴，不应命中 y=2 层的体素
        assert.equal(voxelGridRaycast(grid, ray([-1, 3, 2.5], [1, 0, 0])), null);
        // 稍微进入网格内部即命中
        assert.ok(voxelGridRaycast(grid, ray([-1, 2.5, 2.5], [1, 0, 0])));
    });

    it('边界：起点在网格最小面上按距离 0 处理', () =>
    {
        const grid = grid3();

        voxelGridSetCell(grid, 0, 0, 0);

        const hit = voxelGridRaycast(grid, ray([0, 0.5, 0.5], [1, 0, 0]));

        assert.ok(hit);
        assert.equal(hit.x, 0);
        near(hit.distance, 0);
        assert.deepEqual(hit.normal, { x: -1, y: 0, z: 0 });
    });

    it('精度：方向不必归一化，distance 恒为世界单位', () =>
    {
        const grid = grid3();

        voxelGridSetCell(grid, 1, 1, 1);

        const hit = voxelGridRaycast(grid, ray([-1, 1.5, 1.5], [2, 0, 0]));

        assert.ok(hit);
        near(hit.distance, 2);
    });

    it('精度：非均匀体素尺寸 + 偏移原点，入射面距离可手算', () =>
    {
        // 体素 (3,2,1) 覆盖 x∈[11.5,12]、y∈[-1,1]、z∈[5.5,8.5]
        const grid = voxelGridCreate(
            { x: 4, y: 4, z: 4 },
            { x: 0.5, y: 2, z: 3 },
            { x: 10, y: -5, z: 2.5 },
        );

        voxelGridSetCell(grid, 3, 2, 1);

        const hit = voxelGridRaycast(grid, ray([11, 0, 7], [1, 0, 0]));

        assert.ok(hit);
        assert.equal(hit.x, 3);
        assert.equal(hit.y, 2);
        assert.equal(hit.z, 1);
        near(hit.distance, 0.5);
        near(hit.position.x, 11.5);
        near(hit.position.y, 0);
        near(hit.position.z, 7);
        assert.deepEqual(hit.normal, { x: -1, y: 0, z: 0 });
    });

    it('精度：紧贴体素边界的射线不隧穿', () =>
    {
        const grid = grid3();

        voxelGridSetCell(grid, 1, 1, 1);

        // y 在体素 y=1 内（边界 2 之内）
        const inside = voxelGridRaycast(grid, ray([-1, 1.9999999999, 1.5], [1, 0, 0]));

        assert.ok(inside);
        near(inside.distance, 2);

        // y 刚越过边界 2，体素 y=1 不应命中
        assert.equal(voxelGridRaycast(grid, ray([-1, 2.0000000001, 1.5], [1, 0, 0])), null);
    });

    it('精度：大空网格的斜向射线正常终止（步进有上界）', () =>
    {
        const grid = voxelGridCreate({ x: 16, y: 16, z: 16 });
        const hit = voxelGridRaycast(grid, ray([-1, -1, -1], [1, 1, 1]));

        assert.equal(hit, null);
    });

    it('与沿射线细采样的参考实现交叉验证（确定性伪随机 60 条射线）', () =>
    {
        // 8×8×8 网格，随机占用 ~1/3；固定种子，结果可重放
        const grid = voxelGridCreate({ x: 8, y: 8, z: 8 });
        let seed = 0x121;

        const rand = () =>
        {
            seed = (seed * 1664525 + 1013904223) >>> 0;

            return seed / 0x100000000;
        };

        for (let i = 0; i < 8 * 8 * 8; i++)
        {
            if (rand() < 1 / 3) grid.data[i] = 1;
        }

        const step = 0.001;
        const maxT = 30;

        for (let i = 0; i < 60; i++)
        {
            const origin: [number, number, number] = [
                -0.5 - rand() * 2,
                -0.5 - rand() * 2,
                -0.5 - rand() * 2,
            ];
            const direction: [number, number, number] = [
                rand() * 2 - 1,
                rand() * 2 - 1,
                rand() * 2 - 1,
            ];
            const r = ray(origin, direction);
            const hit = voxelGridRaycast(grid, r);

            // 参考实现：归一化后每 step 采一点，找第一个实心体素
            const length = Math.sqrt(
                direction[0] * direction[0] + direction[1] * direction[1] + direction[2] * direction[2],
            );

            if (length === 0) continue;

            const dx = direction[0] / length;
            const dy = direction[1] / length;
            const dz = direction[2] / length;
            let refT = -1;
            let refCell: [number, number, number] | null = null;

            for (let t = 0; t <= maxT; t += step)
            {
                const px = origin[0] + dx * t;
                const py = origin[1] + dy * t;
                const pz = origin[2] + dz * t;

                if (px < 0 || py < 0 || pz < 0 || px >= 8 || py >= 8 || pz >= 8) continue;

                const cx = Math.floor(px);
                const cy = Math.floor(py);
                const cz = Math.floor(pz);

                if (voxelGridGetCell(grid, cx, cy, cz))
                {
                    refT = t;
                    refCell = [cx, cy, cz];
                    break;
                }
            }

            if (refCell === null)
            {
                assert.equal(hit, null, `第 ${i} 条射线：参考实现未命中，DDA 却命中`);
                continue;
            }

            assert.ok(hit, `第 ${i} 条射线：参考实现命中 ${refCell.join(',')}，DDA 未命中`);
            assert.deepEqual([hit.x, hit.y, hit.z], refCell, `第 ${i} 条射线：命中体素不一致`);
            // 细采样最多晚 step 才看到实心体素（外加浮点误差余量）
            assert.ok(hit.distance <= refT + 1e-9, `第 ${i} 条射线：DDA 距离 ${hit.distance} 晚于参考 ${refT}`);
            assert.ok(refT - hit.distance <= step * 2, `第 ${i} 条射线：DDA 距离 ${hit.distance} 早于参考 ${refT}`);
        }
    });
});
