import { mat4Append, mat4Copy, mat4Equals, mat4FromPosition, mat4FromTRS, mat4GetPosition, mat4Invert, mat4SetPerspectiveFromFOV, mat4TransformVector4, Matrix4x4, Matrix4x4Like, Vector3Like, Vector4Like } from '@feng3d/math';
import { describe, expect, it } from 'vitest';
import { eyeRelativeTranslationError, float32Spacing, makeCameraAtOrigin, makeEyeRelative } from './eyeRelative';

/**
 * 眼相对变换的量化证据与恒等性（issue #99）。
 *
 * 这里验证的都是**纯数值**、不依赖 GPU 的部分：f32 精度上限、两个矩阵相乘的恒等性、
 * 相机在原点时的退化。至于"远处物体抖动是否真的消失"，只能在有 GPU 的真机上验收
 * （CI 无 GPU），本文件的职责是把"为什么这么改、改了以后精度变成多少"变成可复核的数字。
 *
 * 阶段 C-e：`Matrix4x4` 的 class 已删除，`new Matrix4x4().xxx()` 的链式写法
 * 全部换成「纯数据字面量 + 纯函数」。本文件只需要只读矩阵形状，所以用 `*Like` 即可。
 */

/** `X = copy(src); append(X, lhs)` ⇒ `X = lhs × src` */
function multiplied(src: Matrix4x4Like, lhs: Matrix4x4Like): Matrix4x4Like
{
    const out = mat4Copy(src);

    mat4Append(out, lhs, out);

    return out;
}
describe('眼相对变换（issue #99）', () =>
{
    /** 相对容差比较（大数上绝对容差会失真） */
    function expectMatrixClose(actual: Matrix4x4Like, expected: Matrix4x4Like, tolerance = 1e-6)
    {
        for (let i = 0; i < 16; i++)
        {
            const a = actual.elements[i];
            const b = expected.elements[i];
            const scale = Math.max(1, Math.abs(a), Math.abs(b));

            expect(Math.abs(a - b) / scale, `elements[${i}]：${a} vs ${b}`).toBeLessThan(tolerance);
        }
    }

    it('f32 间隔随量级翻倍：1e3 ≈ 6e-5、1e6 ≈ 6e-2、1e7 = 1、1e9 = 64', () =>
    {
        expect(float32Spacing(1e3)).toBeCloseTo(6.1035e-5, 8);
        expect(float32Spacing(1e6)).toBeCloseTo(6.25e-2, 6);
        // 1e7 落在 [2^23, 2^24) 区间，间隔正好是 2^0 = 1（比"半米"还大）
        expect(float32Spacing(1e7)).toBeCloseTo(1, 6);
        // 1e9 落在 [2^29, 2^30) 区间，间隔是 2^(29-23) = 64（公里级世界坐标下已不可直接用）
        expect(float32Spacing(1e9)).toBe(64);

        // 间隔的定义性质：加一个间隔必定跳到下一个 f32，加四分之一间隔则不会
        for (const value of [1e3, 1e6, 1e7, 1e9])
        {
            const spacing = float32Spacing(value);

            expect(Math.fround(value + spacing), `${value} 加一个间隔应进位`).not.toBe(Math.fround(value));
            expect(Math.fround(value + spacing / 4), `${value} 加四分之一间隔不应进位`).toBe(Math.fround(value));
        }

        expect(float32Spacing(0)).toBe(0);
    });

    it('相机在原点时两个函数都是恒等（退化路径不能悄悄改矩阵）', () =>
    {
        const model = mat4FromTRS({ x: 1, y: 2, z: 3 }, { x: 0.1, y: 0.2, z: 0.3 }, { x: 1, y: 1, z: 1 });
        const origin = { x: 0, y: 0, z: 0 };

        expect(mat4Equals(makeEyeRelative(model, origin), model)).toBe(true);
        expect(mat4Equals(makeCameraAtOrigin(model, origin), model)).toBe(true);
    });

    it('眼相对后上传的平移量是"物体到相机的距离"，而不是世界坐标', () =>
    {
        const cameraWorld = { x: 1e6, y: 0, z: 0 };
        const model = mat4FromPosition(1e6 + 10, 0, 0);

        const relative = makeEyeRelative(model, cameraWorld);

        // 平移列被降到 ~10：参与 f32 运算的量级从 1e6 掉到 10
        expect(Math.abs(relative.elements[12])).toBeCloseTo(10, 6);
        expect(model.elements[12]).toBeCloseTo(1e6 + 10, 6);
    });

    it('两个矩阵相乘结果与原式恒等：VP′ × M′ == VP × M', () =>
    {
        const cameraWorld = { x: 1.234e6, y: -5.678e5, z: 9.1e5 };
        const model = mat4FromTRS(
            { x: 1.234e6 + 12.5, y: -5.678e5 + 3.25, z: 9.1e5 - 7.75 },
            { x: 0.3, y: -0.4, z: 0.5 },
            { x: 2, y: 2, z: 2 },
        );
        const view = mat4Invert(mat4FromTRS(cameraWorld, { x: -0.2, y: 0.1, z: 0.3 }, { x: 1, y: 1, z: 1 }));
        const viewProjection = mat4Append(mat4SetPerspectiveFromFOV(60, 1.5, 0.1, 1e6), view);

        // append 是左乘：X.copy(M).append(VP) ⇒ X = VP × M
        const original = multiplied(model, viewProjection);
        const eyeRelative = makeEyeRelative(model, cameraWorld);
        const cameraAtOrigin = makeCameraAtOrigin(viewProjection, cameraWorld);
        const combined = multiplied(eyeRelative, cameraAtOrigin);

        expectMatrixClose(combined, original, 1e-6);
    });

    it('精度收益可量化：世界坐标 1e6、距相机 10 时提升约 4 个数量级', () =>
    {
        const cameraWorld = { x: 1e6, y: 0, z: 0 };
        const worldPosition = { x: 1e6 + 10, y: 0, z: 0 };
        const { absoluteSpacing, relativeSpacing, ratio } = eyeRelativeTranslationError(worldPosition, cameraWorld);

        expect(absoluteSpacing).toBeCloseTo(6.25e-2, 6);
        expect(relativeSpacing).toBeCloseTo(9.5367e-7, 10);
        expect(ratio).toBeGreaterThan(1e4);
    });

    it('相机就在物体上时相对间隔为 0（此时误差不来自平移精度）', () =>
    {
        const at = { x: 1e6, y: 1e6, z: 1e6 };
        const { relativeSpacing } = eyeRelativeTranslationError(at, at);

        expect(relativeSpacing).toBe(0);
    });
});

/**
 * 模拟 GPU 上传边界：相机 / 物体都在 1e6~1e7 量级，比较「直接上传世界矩阵」
 * 与「眼相对上传」在 **f32 量化后**的屏幕空间误差（不依赖 GPU，纯算术）。
 *
 * 量化只作用于**上传的矩阵元素**（CPU 侧 f64 → `mat4x4<f32>`），矩阵乘法本身用 f64 计算——
 * 这样误差来源被隔离为「上传精度」本身，正是 Floating Origin 要解决的问题。GPU 内部的
 * 逐运算舍入是另一层误差，但它无法抵消世界坐标量级带来的上传损失。
 */
describe('眼相对上传的 f32 量化模拟（无 GPU，issue #99）', () =>
{
    /** 把矩阵每个元素量化到 f32，模拟 CPU → `mat4x4<f32>` 的上传。 */
    function uploadAsFloat32(matrix: Matrix4x4Like): Matrix4x4
    {
        return {
            __type__: 'Matrix4x4',
            elements: Array.from(matrix.elements, (value) => Math.fround(value)),
        };
    }

    /** 列向量约定：`clip = VP × (M × [x,y,z,1])`。 */
    function project(viewProjection: Matrix4x4Like, model: Matrix4x4Like, p: Vector3Like): Vector4Like
    {
        const world = mat4TransformVector4(model, { x: p.x, y: p.y, z: p.z, w: 1 });

        return mat4TransformVector4(viewProjection, world);
    }

    /** 裁剪坐标 → NDC（透视除法）。 */
    function toNdc(clip: Vector4Like)
    {
        return { x: clip.x / clip.w, y: clip.y / clip.w };
    }

    /** 两个 NDC 点之间的屏幕距离（归一化坐标，1 = 整个屏幕宽度）。 */
    function ndcDistance(a: { x: number; y: number }, b: { x: number; y: number })
    {
        return Math.hypot(a.x - b.x, a.y - b.y);
    }

    /** 构造「相机在 `cameraWorld`、物体在相机前方 10 米、相机看向 -Z」的最小场景。 */
    function buildScene(cameraWorld: Vector3Like)
    {
        const offset = { x: 2, y: 1, z: -10 };
        const objectWorld = {
            x: cameraWorld.x + offset.x,
            y: cameraWorld.y + offset.y,
            z: cameraWorld.z + offset.z,
        };
        const model = mat4FromPosition(objectWorld.x, objectWorld.y, objectWorld.z);
        const view = mat4FromPosition(-cameraWorld.x, -cameraWorld.y, -cameraWorld.z);
        const projection = mat4SetPerspectiveFromFOV(60, 1, 0.1, 1e9);
        // `mat4Append(a, lhs) = lhs × a`；列向量约定下 `VP = P × V`
        const viewProjection = mat4Append(view, projection);
        /** 物体本地顶点（米级，远小于世界坐标） */
        const vertex = { x: 0.5, y: -0.25, z: 0 };

        return { offset, model, viewProjection, vertex };
    }

    // 1e9 是「眼睛看到的坐标量级是否还影响精度」的关键读数：f32 间隔已到 64 米，
    // 但眼相对把上传平移量降到「相机到物体的距离」（~10 米），误差仍应保持在亚像素级。
    for (const scale of [1e6, 1e7, 1e9])
    {
        it(`世界坐标 ${scale.toExponential()} 处：眼相对后屏幕误差 < 1e-5，直接上传则明显抖动`, () =>
        {
            const cameraWorld = { x: scale, y: -scale / 2, z: scale / 3 };
            const { offset, model, viewProjection, vertex } = buildScene(cameraWorld);

            const exactNdc = toNdc(project(viewProjection, model, vertex));

            // 直接上传世界矩阵：平移量是世界坐标量级，f32 量化后误差可达 0.06（1e6）/ 1（1e7）/ 64（1e9）个世界单位
            const absoluteNdc = toNdc(project(
                uploadAsFloat32(viewProjection),
                uploadAsFloat32(model),
                vertex,
            ));

            // 眼相对上传：平移量是「物体到相机的距离」（~10 米）
            const eyeRelativeModel = uploadAsFloat32(makeEyeRelative(model, cameraWorld));
            const cameraAtOrigin = uploadAsFloat32(makeCameraAtOrigin(viewProjection, cameraWorld));
            const eyeRelativeNdc = toNdc(project(cameraAtOrigin, eyeRelativeModel, vertex));

            const absoluteError = ndcDistance(absoluteNdc, exactNdc);
            const eyeRelativeError = ndcDistance(eyeRelativeNdc, exactNdc);

            // 上传的模型平移量：眼相对 = 物体到相机的距离，而不是世界坐标
            const absoluteTranslation = mat4GetPosition(uploadAsFloat32(model));
            const relativeTranslation = mat4GetPosition(eyeRelativeModel);
            const offsetLength = Math.hypot(offset.x, offset.y, offset.z);

            expect(Math.hypot(absoluteTranslation.x, absoluteTranslation.y, absoluteTranslation.z)).toBeGreaterThan(scale * 0.5);
            expect(Math.hypot(relativeTranslation.x, relativeTranslation.y, relativeTranslation.z)).toBeCloseTo(offsetLength, 3);

            // 核心结论：眼相对后屏幕误差进入亚像素（< 1e-5），且比直接上传好 1e4 倍以上
            expect(eyeRelativeError).toBeLessThan(1e-5);
            expect(absoluteError).toBeGreaterThan(eyeRelativeError * 1e4);
        });
    }

    it('1e9 量级下的残余误差只取决于「相机到物体距离」，世界坐标量级不再参与', () =>
    {
        const cameraWorld = { x: 1e9, y: -5e8, z: 3e8 };

        // 同一世界量级、不同相机距离：眼相对后的 f32 间隔 = float32Spacing(距离)。
        // 这正是 §5「已知限制」里那条边界的量化表达：世界坐标多大已不重要，
        // 相机到物体本身多远才决定残余精度（>1e5 米后间隔进入厘米~米级）。
        const near = eyeRelativeTranslationError(
            { x: cameraWorld.x + 10, y: cameraWorld.y, z: cameraWorld.z },
            cameraWorld,
        );
        const far = eyeRelativeTranslationError(
            { x: cameraWorld.x + 1e5, y: cameraWorld.y, z: cameraWorld.z },
            cameraWorld,
        );
        const veryFar = eyeRelativeTranslationError(
            { x: cameraWorld.x + 1e6, y: cameraWorld.y, z: cameraWorld.z },
            cameraWorld,
        );

        // 世界坐标 1e9 处直接上传的 f32 间隔恒为 64 米，与物体在哪无关
        expect(near.absoluteSpacing).toBe(64);
        expect(far.absoluteSpacing).toBe(64);
        expect(veryFar.absoluteSpacing).toBe(64);

        // 眼相对：距离 10 米时 9.5e-7 米，10 万米时 7.8e-3 米，100 万米时 6.25e-2 米
        expect(near.relativeSpacing).toBeCloseTo(9.5367e-7, 10);
        expect(far.relativeSpacing).toBeCloseTo(7.8125e-3, 8);
        expect(veryFar.relativeSpacing).toBeCloseTo(6.25e-2, 6);
    });
});
