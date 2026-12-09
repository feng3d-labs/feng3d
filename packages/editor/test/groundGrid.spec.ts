import { describe, expect, it } from 'vitest';
import { reactive } from '@feng3d/reactivity';
import type { RenderObject } from '@feng3d/webgpu';
import { createGroundGridGeometry } from '../src/feng3d/GroundGrid';
import type { GroundGridMaterial } from '../src/feng3d/GroundGridMaterial';
import { groundGridMaterialLogic } from '../src/feng3d/GroundGridMaterial';
import { getGroundGridShaderWGSL } from '../src/feng3d/shaders/groundGrid';

describe('GroundGrid', () =>
{
    it('用单个覆盖面承载屏幕空间网格，避免上百条亚像素三角形', () =>
    {
        const geometry = createGroundGridGeometry(50);

        // 覆盖面本身仍是一个平面（全部顶点 y=0），只是被细分成了小瓦片（见下一条用例）
        expect(geometry.positions.length).toBeGreaterThan(4 * 3);
        expect(geometry.positions.length % 3).toBe(0);
        for (let i = 1; i < geometry.positions.length; i += 3)
        {
            expect(geometry.positions[i]).toBe(0);
        }
    });

    /**
     * issue #939 的回归判据：覆盖面**必须细分**。
     *
     * 旧实现是单个 4 万单位见方的大四边形。相机进入四边形内部时，它被近裁剪面切成
     * w 跨度极大的三角形，光栅化深度插值误差可达约 1e-3（NDC），比顶点着色器
     * `1e-4` 的深度前移还大——共面的默认 Plane 因此在某些相机距离/姿态下反超网格，
     * 前景网格整片消失。实测（headless Chrome + NVIDIA WebGPU，front 预设，
     * 隐藏 Cube、Plane 染绿后统计平面区域网格像素）：
     *   单块：distance=2.6/2.7/3.0/3.1/3.2/3.5/3.7/4.1/4.2/4.6 时网格像素均 ≈0；
     *   64 块：同一批距离网格像素 1936~3774。
     *
     * 判据用“单三角形最大边长 / 覆盖面对角线”：单块实现为 1（≥ 1/4 即失败），
     * 细分后远小于 1/4。它把“误差来源是三角形尺度”固化成可离线执行的回归。
     */
    it('覆盖面按小瓦片细分，避免大四边形透视深度插值误差（#939）', () =>
    {
        const halfNum = 50;
        const segments = 8;
        const geometry = createGroundGridGeometry(halfNum, segments);

        // 顶点数与索引数对应 segments×segments 个四边形
        expect(geometry.positions).toHaveLength((segments + 1) * (segments + 1) * 3);
        expect(geometry.indices).toHaveLength(segments * segments * 6);

        // 全部三角形（连同默认参数的实现）的单边长度都远小于整个覆盖面
        const coverageDiagonal = Math.hypot(halfNum * 2, halfNum * 2);
        const maxEdge = maxTriangleEdge(geometry.positions, geometry.indices);
        expect(maxEdge).toBeLessThan(coverageDiagonal / 4);

        const halfExtent = 20000;
        const defaultGeometry = createGroundGridGeometry(halfExtent);
        const defaultMaxEdge = maxTriangleEdge(defaultGeometry.positions!, defaultGeometry.indices!);
        // 默认实现必须也是细分后的：单块时这条边就是 4 万（对角线 5.6 万），必然超标
        expect(defaultMaxEdge).toBeLessThan(Math.hypot(halfExtent * 2, halfExtent * 2) / 4);
    });

    it('着色器用屏幕导数保持线宽，并包含 Unity 风格的多级网格 LOD', () =>
    {
        const shader = getGroundGridShaderWGSL();

        expect(shader.fragment).toContain('dpdx(');
        expect(shader.fragment).toContain('dpdy(');
        expect(shader.fragment).toContain('smoothstep(');
        expect(shader.fragment).toContain('u_gridSize');
        expect(shader.fragment).toContain('gridFineScaled');
        expect(shader.fragment).toContain('gridMajorScaled');
        expect(shader.fragment).toContain('gridFineDensity');
        expect(shader.fragment).toContain('gridMajorDensity');
        expect(shader.fragment).not.toContain('gridSuperScaled');
        expect(shader.fragment).toContain('* 1.5 / 1.0');
        expect(shader.fragment).toContain('smoothstep(0.2, 0.42');
        expect(shader.fragment).not.toContain('material_uniforms.u_specular');
        expect(shader.vertex).toContain('gridClipPosition.w * 0.0001');
    });

    it('网格材质在 y=0 与地面共面时用 less-equal、不写深度并启用 alpha 混合', () =>
    {
        const logic = groundGridMaterialLogic({ __type__: 'GroundGridMaterial' });
        const renderObject = {} as RenderObject;

        logic.beforeRender(renderObject);

        const pipeline = renderObject.pipeline as unknown as {
            fragment: { targets: { blend: Record<string, unknown> }[] };
            primitive: Record<string, unknown>;
            depthStencil: Record<string, unknown>;
        };
        expect(logic.isTransparent).toBe(true);
        expect(pipeline.fragment.targets[0]!.blend).toEqual({
            color: { operation: 'add', srcFactor: 'src-alpha', dstFactor: 'one-minus-src-alpha' },
            alpha: { operation: 'add', srcFactor: 'one', dstFactor: 'one-minus-src-alpha' },
        });
        expect(pipeline.primitive.cullFace).toBe('none');
        expect(pipeline.depthStencil.depthWriteEnabled).toBe(false);
        expect(pipeline.depthStencil.depthCompare).toBe('less-equal');
        expect(pipeline.depthStencil.depthBias).toBeUndefined();

        const uniforms = (renderObject.bindingResources as unknown as {
            material_uniforms: { value: { u_gridSize: number, u_opacity: number } };
        }).material_uniforms.value;
        expect(uniforms.u_gridSize).toBe(1);
        expect(uniforms.u_opacity).toBe(0.66);
    });

    it('材质 uniforms 从纯数据对象读取并能响应修改', () =>
    {
        const material: GroundGridMaterial = {
            __type__: 'GroundGridMaterial',
            uniforms: { u_gridSize: 2, u_opacity: 0.4, u_fadeStart: 800, u_fadeEnd: 2400 },
        };
        const logic = groundGridMaterialLogic(material);
        const renderObject = {} as RenderObject;

        logic.beforeRender(renderObject);

        const bindingResources = renderObject.bindingResources as unknown as {
            material_uniforms: {
                value: {
                    u_gridSize: number,
                    u_opacity: number,
                    u_fadeStart: number,
                    u_fadeEnd: number,
                };
            };
        };
        expect(bindingResources.material_uniforms.value.u_gridSize).toBe(2);
        expect(bindingResources.material_uniforms.value.u_opacity).toBe(0.4);
        expect(bindingResources.material_uniforms.value.u_fadeStart).toBe(800);
        expect(bindingResources.material_uniforms.value.u_fadeEnd).toBe(2400);

        reactive(material.uniforms as { u_fadeEnd: number }).u_fadeEnd = 3000;
        logic.beforeRender(renderObject);

        expect(bindingResources.material_uniforms.value.u_fadeEnd).toBe(3000);
    });
});

/**
 * 取几何体中任意三角形三条边的最大长度。
 *
 * 用于把“三角形的世界尺度”写成可断言的回归（issue #939 的深度插值误差随三角形尺度增大）。
 *
 * @param positions 顶点位置（x/y/z 平铺）
 * @param indices 三角形索引
 * @returns 最大边长（世界单位）
 */
function maxTriangleEdge(positions: ArrayLike<number>, indices: ArrayLike<number>): number
{
    let maxEdge = 0;
    for (let i = 0; i + 2 < indices.length; i += 3)
    {
        const a = indices[i] * 3;
        const b = indices[i + 1] * 3;
        const c = indices[i + 2] * 3;
        maxEdge = Math.max(
            maxEdge,
            edgeLength(a, b),
            edgeLength(b, c),
            edgeLength(c, a),
        );
    }

    return maxEdge;

    function edgeLength(p: number, q: number): number
    {
        return Math.hypot(
            positions[p] - positions[q],
            positions[p + 1] - positions[q + 1],
            positions[p + 2] - positions[q + 2],
        );
    }
}
