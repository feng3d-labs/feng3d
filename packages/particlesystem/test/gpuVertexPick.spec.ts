import { describe, expect, it } from 'vitest';
import { minMaxCurveDefault } from '@feng3d/math';
import { logicOrThrow } from '@feng3d/reactivity';
import { pickGpuVertexObject } from 'feng3d';
import type { Object3D, Ray3 } from 'feng3d';
import { ParticleSystemSimulationSpace } from '../src/enums/ParticleSystemSimulationSpace';
import { particleSystemDefault } from '../src/ParticleSystem';
import type { ParticleSystemLogic } from '../src/ParticleSystem';
import type { WritableParticleMainModuleLike } from '../src/modules/ParticleMainModule';
import type { WritableParticleShapeModuleLike } from '../src/modules/ParticleShapeModule';

// 触发 provider 登记（模块顶层 `registerGpuVertexPickProvider('ParticleSystem', ...)`）
import '../src/GpuVertexPick';

/**
 * issue #59 阶段 1：粒子系统的 CPU 近似拾取。
 *
 * 不需要 GPU：粒子模拟本来就在 CPU 侧，测试直接 `play()` + `emitParticles()` 造出
 * 位置可控的粒子，再断言 `pickGpuVertexObject` 的两套策略。
 */

/** 构造世界空间射线 */
function makeRay(origin: [number, number, number], direction: [number, number, number]): Ray3
{
    return {
        __type__: 'Line3',
        origin: { x: origin[0], y: origin[1], z: origin[2] },
        direction: { x: direction[0], y: direction[1], z: direction[2] },
    };
}

/**
 * 造一个粒子系统 + 宿主对象，并把粒子发射到指定位置。
 *
 * `startSpeed` 置 0、形状模块关闭，粒子因此停在发射位置（位置可控）；
 * `startSize3D` 默认 1，所以每个粒子的拾取半径是 0.5。
 *
 * @param positions 每个粒子的发射位置（按发射顺序）
 * @param options.hostPosition 宿主位置（模拟空间为 Local 时参与世界坐标换算）
 * @param options.worldSpace 是否用 World 模拟空间（粒子位置已是世界坐标）
 */
function makeParticleSystem(
    positions: [number, number, number][],
    options: { hostPosition?: [number, number, number]; worldSpace?: boolean } = {},
)
{
    const particleSystem = particleSystemDefault();
    const hostPosition = options.hostPosition ?? [0, 0, 0];
    const object3D: Object3D = {
        __type__: 'Object3D',
        name: 'particle-system',
        position: { x: hostPosition[0], y: hostPosition[1], z: hostPosition[2] },
        components: [particleSystem],
    } as Object3D;

    logicOrThrow(object3D);
    const logic = logicOrThrow(particleSystem) as unknown as ParticleSystemLogic;

    // 工厂会把 `main` / `shape` 深合并成**新对象**并强制启用 main / emission / shape
    // （见 `particleSystemLogic` 尾部），所以这些覆盖必须**在创建 logic 之后**做。
    const main = particleSystem.main as WritableParticleMainModuleLike;

    main.maxParticles = 16;
    if (options.worldSpace) main.simulationSpace = ParticleSystemSimulationSpace.World;
    (particleSystem.shape as WritableParticleShapeModuleLike).enabled = false;
    main.startSpeed = {
        __type__: 'MinMaxCurve',
        ...minMaxCurveDefault(),
        constant: 0,
        constantMin: 0,
        constantMax: 0,
    };
    logic.play();

    for (const [x, y, z] of positions)
    {
        logic.emitParticles({ time: 0, num: 1, position: { x, y, z }, emitInfo: logic.emitInfo });
    }

    return { particleSystem, object3D, logic };
}

describe('ParticleSystemLogic.particlePickPoints（拾取代理快照）', () =>
{
    it('没有活跃粒子时是空数组', () =>
    {
        const { logic } = makeParticleSystem([]);

        expect(logic.particlePickPoints).toEqual([]);
    });

    it('每个粒子给一个世界中心 + 半尺寸半径', () =>
    {
        const { logic } = makeParticleSystem([[0, 0, 5], [0, 0, 10]]);
        const points = logic.particlePickPoints;

        expect(points).toHaveLength(2);
        expect(points[0]).toEqual({ center: { x: 0, y: 0, z: 5 }, radius: 0.5 });
        expect(points[1]).toEqual({ center: { x: 0, y: 0, z: 10 }, radius: 0.5 });
    });

    it('Local 模拟空间下乘宿主 local2world；World 模拟空间下不乘（粒子位置已是世界坐标）', () =>
    {
        const local = makeParticleSystem([[0, 0, 5]], { hostPosition: [0, 0, -20] });
        expect(local.logic.particlePickPoints[0].center).toEqual({ x: 0, y: 0, z: -15 });

        // World 模拟空间下形状模块会把「发射偏移」先变换到世界（宿主 -20），
        // 再叠加 emission 位置；因此发在局部 25 的粒子其世界位置正是 5。
        // `particlePickPoints` 对 World 空间不再乘 local2world（否则会二次变换成 -15）。
        const world = makeParticleSystem([[0, 0, 25]], { hostPosition: [0, 0, -20], worldSpace: true });
        expect(world.logic.particlePickPoints[0].center).toEqual({ x: 0, y: 0, z: 5 });
    });
});

describe('pickGpuVertexObject 对 ParticleSystem（issue #59 阶段 1）', () =>
{
    it('nearest-center：多个粒子时选最近的那个中心', () =>
    {
        const { object3D } = makeParticleSystem([[0, 0, 5], [0, 0, 10]]);

        const result = pickGpuVertexObject(makeRay([0, 0, 0], [0, 0, 1]), object3D);

        expect(result.hit).toBe(true);
        expect(result.object).toBe(object3D);
        expect(result.method).toBe('nearest-particle');
        expect(result.detail.componentType).toBe('ParticleSystem');
        expect(result.detail.particleIndex).toBe(0);
        expect(result.detail.particleStrategy).toBe('nearest-center');
        expect(result.point).toEqual({ x: 0, y: 0, z: 5 });
        expect(result.distance).toBeCloseTo(5, 10);
    });

    it('nearest-center：命中与粒子在数组里的顺序无关（先到达的胜出）', () =>
    {
        // 反序发射：z=10 先、z=5 后；射线仍应先命中 z=5（数组下标 1）
        const { object3D } = makeParticleSystem([[0, 0, 10], [0, 0, 5]]);

        const result = pickGpuVertexObject(makeRay([0, 0, 0], [0, 0, 1]), object3D);

        expect(result.hit).toBe(true);
        expect(result.detail.particleIndex).toBe(1);
        expect(result.point).toEqual({ x: 0, y: 0, z: 5 });
    });

    it('bounds：整个粒子团包围盒与射线求交，不落到具体粒子', () =>
    {
        const { object3D } = makeParticleSystem([[0, 0, 5], [0, 0, 10]]);

        const result = pickGpuVertexObject(makeRay([0, 0, 0], [0, 0, 1]), object3D, { particleStrategy: 'bounds' });

        expect(result.hit).toBe(true);
        expect(result.method).toBe('bounds');
        expect(result.detail.particleIndex).toBe(-1);
        expect(result.detail.particleStrategy).toBe('bounds');
        // 包围盒从 z=5-0.5=4.5 开始
        expect(result.point?.z).toBeCloseTo(4.5, 10);
        expect(result.distance).toBeCloseTo(4.5, 10);
    });

    it('射线没穿过任何粒子：两种策略都未命中', () =>
    {
        const { object3D } = makeParticleSystem([[0, 0, 5], [0, 0, 10]]);

        for (const strategy of ['nearest-center', 'bounds'] as const)
        {
            const result = pickGpuVertexObject(makeRay([10, 0, 0], [0, 0, 1]), object3D, { particleStrategy: strategy });

            expect(result.hit, strategy).toBe(false);
            expect(result.detail.reason, strategy).toBe('miss');
        }
    });

    it('没有活跃粒子：reason 为 empty-particles（区分「没打中」）', () =>
    {
        const { object3D } = makeParticleSystem([]);

        const result = pickGpuVertexObject(makeRay([0, 0, 0], [0, 0, 1]), object3D);

        expect(result.hit).toBe(false);
        expect(result.detail.reason).toBe('empty-particles');
        expect(result.detail.particleStrategy).toBe('nearest-center');
    });

    it('Local 模拟空间：宿主变换参与世界坐标（世界点 = 宿主位置 + 粒子局部位置）', () =>
    {
        const { object3D } = makeParticleSystem([[0, 0, 5]], { hostPosition: [0, 0, -20] });

        const result = pickGpuVertexObject(makeRay([0, 0, -30], [0, 0, 1]), object3D);

        expect(result.hit).toBe(true);
        expect(result.point).toEqual({ x: 0, y: 0, z: -15 });
        expect(result.distance).toBeCloseTo(15, 10);
    });

    it('World 模拟空间：粒子位置已是世界坐标，宿主变换不重复叠加', () =>
    {
        // 见上方说明：World 空间下发在局部 25（宿主 -20）的粒子，世界位置是 5
        const { object3D } = makeParticleSystem([[0, 0, 25]], { hostPosition: [0, 0, -20], worldSpace: true });

        const result = pickGpuVertexObject(makeRay([0, 0, 0], [0, 0, 1]), object3D);

        expect(result.hit).toBe(true);
        expect(result.point).toEqual({ x: 0, y: 0, z: 5 });
    });
});
