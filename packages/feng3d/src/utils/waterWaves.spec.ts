import { describe, expect, it } from 'vitest';
import {
    WATER_MIN_WAVELENGTH,
    WaterWaveLayer,
    waterWaveHeight,
    waterWaveLayers,
    waterWaveNormal,
    waterWavePhase,
} from './waterWaves';

/**
 * 水面波浪 CPU 纯函数（issue #47）。
 *
 * 这些函数是着色器里三正弦叠加的离线对照：只依赖输入、不含随机数 / 时钟，
 * 因此可以逐值钉住。着色器与这里的公式一致性由两侧注释 + WGSL 字符串断言共同守着。
 */
describe('waterWaves', () =>
{
    it('空波浪层：高度 0，法线朝上', () =>
    {
        expect(waterWaveHeight([], 1.2, -3.4, 5)).toBe(0);

        const normal = waterWaveNormal([], 1.2, -3.4, 5);

        // 空层时导数为 -0，`toEqual` 会区分 -0 与 +0，所以按数值比较
        expect(normal.x).toBeCloseTo(0, 12);
        expect(normal.y).toBeCloseTo(1, 12);
        expect(normal.z).toBeCloseTo(0, 12);
    });

    it('单层正弦：高度与解析法线在特征点上的取值（k=1、A=1、speed=0）', () =>
    {
        const layer: WaterWaveLayer = {
            dirX: 1,
            dirY: 0,
            amplitude: 1,
            wavelength: Math.PI * 2,
            speed: 0,
        };

        expect(waterWavePhase(layer, 0, 0, 0)).toBe(0);
        expect(waterWaveHeight([layer], 0, 0, 0)).toBeCloseTo(0, 12);

        // 相位 π/2：高度最大，斜率为 0 → 法线朝上
        expect(waterWaveHeight([layer], Math.PI / 2, 0, 0)).toBeCloseTo(1, 12);
        const crestNormal = waterWaveNormal([layer], Math.PI / 2, 0, 0);

        expect(crestNormal.x).toBeCloseTo(0, 12);
        expect(crestNormal.y).toBeCloseTo(1, 12);
        expect(crestNormal.z).toBeCloseTo(0, 12);

        // 相位 π：高度 0，斜率 -1 → 法线 (1/√2, 1/√2, 0)
        const zeroCrossing = waterWaveNormal([layer], Math.PI, 0, 0);

        expect(zeroCrossing.x).toBeCloseTo(Math.SQRT1_2, 12);
        expect(zeroCrossing.y).toBeCloseTo(Math.SQRT1_2, 12);
        expect(zeroCrossing.z).toBeCloseTo(0, 12);
    });

    it('确定性：相同输入多次调用结果完全相同', () =>
    {
        const layers = waterWaveLayers({
            directionX: 0.7,
            directionY: -1.3,
            amplitude: 0.4,
            wavelength: 5,
            speed: 1.2,
        });

        const first = waterWaveNormal(layers, 3.1, -2.7, 4.5);
        const second = waterWaveNormal(layers, 3.1, -2.7, 4.5);

        expect(second).toEqual(first);
        expect(waterWaveHeight(layers, 3.1, -2.7, 4.5)).toBe(waterWaveHeight(layers, 3.1, -2.7, 4.5));
    });

    it('waterWaveLayers 归一化方向、生成三层、并缩放波长 / 振幅', () =>
    {
        const layers = waterWaveLayers({
            directionX: 3,
            directionY: 4,
            amplitude: 1,
            wavelength: 10,
            speed: 2,
        });

        expect(layers).toHaveLength(3);

        // 主方向归一化到 (0.6, 0.8)
        expect(layers[0].dirX).toBeCloseTo(0.6, 12);
        expect(layers[0].dirY).toBeCloseTo(0.8, 12);
        expect(layers[0].amplitude).toBeCloseTo(1, 12);
        expect(layers[0].wavelength).toBeCloseTo(10, 12);
        expect(layers[0].speed).toBeCloseTo(2, 12);

        // 第 2 / 3 层按固定比例缩放（与着色器字面量一致）
        expect(layers[1].amplitude).toBeCloseTo(0.45, 12);
        expect(layers[1].wavelength).toBeCloseTo(6.3, 12);
        expect(layers[1].speed).toBeCloseTo(2.6, 12);
        expect(layers[2].amplitude).toBeCloseTo(0.25, 12);
        expect(layers[2].wavelength).toBeCloseTo(4.1, 12);
        expect(layers[2].speed).toBeCloseTo(1.4, 12);
    });

    it('边界：零方向退化为 +X；负振幅按 0；零 / 负波长夹到最小波长', () =>
    {
        const zeroDirection = waterWaveLayers({
            directionX: 0,
            directionY: 0,
            amplitude: -2,
            wavelength: 0,
            speed: 0,
        });

        expect(zeroDirection[0].dirX).toBe(1);
        expect(zeroDirection[0].dirY).toBe(0);
        expect(zeroDirection.every((layer) => layer.amplitude === 0)).toBe(true);
        expect(zeroDirection.every((layer) => layer.wavelength >= WATER_MIN_WAVELENGTH)).toBe(true);
    });

    it('负波速 = 时间反演：speed<0 在 t 的高度等于 speed>0 在 -t 的高度', () =>
    {
        const forward: WaterWaveLayer = { dirX: 1, dirY: 0, amplitude: 0.5, wavelength: 4, speed: 3 };
        const backward: WaterWaveLayer = { ...forward, speed: -3 };
        const x = 0.3;
        const z = -0.7;
        const t = 1.5;

        expect(waterWaveHeight([backward], x, z, t)).toBeCloseTo(waterWaveHeight([forward], x, z, -t), 12);
    });

    it('法线恒为单位向量（随机取点）', () =>
    {
        const layers = waterWaveLayers({
            directionX: 1,
            directionY: 0.25,
            amplitude: 0.6,
            wavelength: 3,
            speed: 1.1,
        });

        for (let i = 0; i < 20; i++)
        {
            const normal = waterWaveNormal(layers, i * 0.7 - 5, i * -1.3 + 2, i * 0.37);
            const length = Math.hypot(normal.x, normal.y, normal.z);

            expect(length).toBeCloseTo(1, 12);
        }
    });
});
