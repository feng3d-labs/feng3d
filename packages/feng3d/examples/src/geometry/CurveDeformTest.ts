import { WebGPU } from '@feng3d/webgpu';
import { logic, ticker, type CustomGeometry, type Segment, type View } from 'feng3d';
import { curveDeformPositions } from '@feng3d/addons';

/**
 * 曲线形变示例：一段网格条带沿四分之一圆弧弯曲（bend 模式）。
 *
 * - 上方蓝色：用 {@link curveDeformPositions} 把沿 x 轴平铺的条带映射到 xy 平面内的圆弧上；
 * - 下方灰色：未形变的同一条带，作为对照；
 * - 黄色折线：形变曲线本身（四分之一圆弧，弧长等于条带长度）。
 *
 * 形变是纯函数：输入条带的顶点坐标不被修改，返回新的坐标数组。
 */

const STRIP_LENGTH = 4;
const STRIP_WIDTH = 0.9;
const LENGTH_SEGMENTS = 48;
const WIDTH_SEGMENTS = 3;

/** 构造沿 x 轴平铺、宽度沿 z 的网格条带（y 恒为 0）。 */
function buildStrip()
{
    const positions: number[] = [];
    const colors: number[] = [];
    const indices: number[] = [];
    const stride = WIDTH_SEGMENTS + 1;

    for (let ix = 0; ix <= LENGTH_SEGMENTS; ix++)
    {
        for (let iz = 0; iz <= WIDTH_SEGMENTS; iz++)
        {
            const x = STRIP_LENGTH * (ix / LENGTH_SEGMENTS);
            const z = -STRIP_WIDTH / 2 + STRIP_WIDTH * (iz / WIDTH_SEGMENTS);
            positions.push(x, 0, z);
            colors.push(1, 1, 1, 1);
        }
    }

    for (let ix = 0; ix < LENGTH_SEGMENTS; ix++)
    {
        for (let iz = 0; iz < WIDTH_SEGMENTS; iz++)
        {
            const a = ix * stride + iz;
            const b = a + 1;
            const c = a + stride;
            const d = c + 1;
            // 正反两套绕序：ColorMaterial 开启背面剔除，弯曲后条带会从背面朝向相机，
            // 补一套反向绕序实现双面渲染，避免远半段被剔除
            indices.push(a, b, c, b, d, c);
            indices.push(a, c, b, b, c, d);
        }
    }

    return { positions, colors, indices };
}

/** 构造 xy 平面内的四分之一圆弧折线：起点在原点、起始切向 +x、向 +y 弯曲。 */
function buildQuarterArc()
{
    const bendAngle = Math.PI / 2;
    // 弧长 = 条带长度 → 半径 = 长度 / 角度
    const radius = STRIP_LENGTH / bendAngle;
    const points: { x: number; y: number; z: number }[] = [];

    for (let i = 0; i <= LENGTH_SEGMENTS; i++)
    {
        const theta = bendAngle * (i / LENGTH_SEGMENTS);
        points.push({
            x: radius * Math.sin(theta),
            y: radius * (1 - Math.cos(theta)),
            z: 0,
        });
    }

    return points;
}

const strip = buildStrip();
const arc = buildQuarterArc();

// 纯函数形变：条带沿 x 轴映射到圆弧上
const deformed = curveDeformPositions(strip.positions, { axis: 'x', curve: arc });

const deformedGeometry: CustomGeometry = {
    __type__: 'CustomGeometry',
    positions: deformed.positions,
    colors: strip.colors,
    indices: strip.indices,
};
const flatGeometry: CustomGeometry = {
    __type__: 'CustomGeometry',
    positions: strip.positions,
    colors: strip.colors,
    indices: strip.indices,
};

// 曲线可视化：把圆弧折线转成线段列表
const curveColor = { __type__: 'Color4' as const, r: 1, g: 0.85, b: 0.2, a: 1 };
const curveSegments: Segment[] = [];
for (let i = 0; i < arc.length - 1; i++)
{
    curveSegments.push({
        start: arc[i],
        end: arc[i + 1],
        startColor: curveColor,
        endColor: curveColor,
    });
}

const webgpuCanvas = document.getElementById('webgpu') as HTMLCanvasElement;
const webgpu = await new WebGPU().init();

const view: View = {
    __type__: 'View',
    canvas: webgpuCanvas,
    root: {
        __type__: 'Object3D',
        name: 'Untitled',
        components: [{
            __type__: 'Scene',
            background: { __type__: 'Color4', r: 0.08, g: 0.09, b: 0.12, a: 1 },
        }],
        children: [{
            __type__: 'Object3D',
            name: 'Main Camera',
            // 位置会被 OrbitControls 按 target + 球坐标重算，这里与下面的角度保持一致以便阅读
            position: { x: 5.8, y: 4.6, z: 7 },
            components: [{
                __type__: 'PerspectiveCamera',
                fov: 45,
                near: 0.1,
                far: 200,
            }, {
                __type__: 'OrbitControls',
                target: { x: 2, y: 0.5, z: 0 },
                // 显式给出球坐标：仅给 position 时 initFromPosition 可能拿不到 position 而回落默认值
                distance: 9,
                panAngle: 0.5,
                tiltAngle: 1.1,
                autoRotate: false,
            }],
        }, {
            // 形变后的条带（蓝色）
            __type__: 'Object3D',
            name: 'deformed',
            components: [{
                __type__: 'MeshRenderer',
                geometry: deformedGeometry,
                material: {
                    __type__: 'ColorMaterial',
                    uniforms: { u_diffuseInput: { __type__: 'Color4', r: 0.25, g: 0.6, b: 1, a: 1 } },
                },
            }],
        }, {
            // 未形变的对照条带（灰色），沿 y 平移到下方
            __type__: 'Object3D',
            name: 'undeformed',
            position: { x: 0, y: -1.4, z: 0 },
            components: [{
                __type__: 'MeshRenderer',
                geometry: flatGeometry,
                material: {
                    __type__: 'ColorMaterial',
                    uniforms: { u_diffuseInput: { __type__: 'Color4', r: 0.62, g: 0.64, b: 0.7, a: 1 } },
                },
            }],
        }, {
            // 形变曲线（黄色）
            __type__: 'Object3D',
            name: 'curve',
            components: [{
                __type__: 'MeshRenderer',
                geometry: { __type__: 'SegmentGeometry', segments: curveSegments },
                material: {
                    __type__: 'SegmentMaterial',
                    uniforms: { u_segmentColor: { __type__: 'Color4', r: 1, g: 1, b: 1, a: 1 } },
                },
            }],
        }],
    },
};
const viewLogic = logic(view);

ticker.onframe(() => { webgpu.submit(viewLogic.submit); });
