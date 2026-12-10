import { afterEach, describe, expect, it } from 'vitest';

// 必须最先：@feng3d/webgpu 在模块求值时读 WebGPU 全局
import '../test/webgpu-stub';

import { mat4FromPosition, mat4Identity, Matrix4x4, Ray3 } from '@feng3d/math';
import { logicOrThrow } from '@feng3d/reactivity';

// 触发 registerLogic / registerComponentType（不依赖 GPU，纯数据 + 逻辑）
import '../core/Object3D';
import '../geometry/CustomGeometry';
import '../animators/skeleton/Skeleton';
import '../animators/skeleton/SkinnedMeshRenderer';
import '../cameras/PerspectiveCamera';
import { cpuSkinPositions, pickBoundsByRay, pickPointsByRay, readVertexAttribute } from './gpuVertexPicking';
import { pickGpuVertexObject, registerGpuVertexPickProvider, unregisterGpuVertexPickProvider } from './GpuVertexPick';

import type { CustomGeometry } from '../geometry/CustomGeometry';
import type { Object3D } from '../core/Object3D';
import type { Skeleton } from '../animators/skeleton/Skeleton';
import type { SkinnedMeshRenderer } from '../animators/skeleton/SkinnedMeshRenderer';
import type { PerspectiveCamera, PerspectiveCameraLogic } from '../cameras/PerspectiveCamera';
import type { GpuVertexPickProvider } from './GpuVertexPick';

/**
 * issue #59 阶段 1：GPU 顶点处理对象的拾取（CPU 侧近似）。
 *
 * 全程**不需要 GPU**：蒙皮用 mock 变换矩阵驱动、粒子用 mock 中心点驱动；
 * 需要「真实链路」的地方也只用纯数据 Object3D / CustomGeometry / Skeleton 逻辑。
 */

/** 构造世界空间射线（方向不要求单位长度，内部会归一化） */
function makeRay(origin: [number, number, number], direction: [number, number, number]): Ray3
{
    return {
        __type__: 'Line3',
        origin: { x: origin[0], y: origin[1], z: origin[2] },
        direction: { x: direction[0], y: direction[1], z: direction[2] },
    };
}

/** 平移矩阵（`Matrix4x4` 是纯数据接口，用 `__type__` + 纯函数装配） */
function translationMatrix(x: number, y: number, z: number): Matrix4x4
{
    return { __type__: 'Matrix4x4', ...mat4FromPosition(x, y, z) };
}

/** 单位矩阵 */
function identityMatrix(): Matrix4x4
{
    return { __type__: 'Matrix4x4', ...mat4Identity() };
}

/** 一个在局部 XY 平面上的三角形（z 恒为 0） */
function makeTriangleGeometry(extra: Partial<CustomGeometry> = {}): CustomGeometry
{
    return {
        __type__: 'CustomGeometry',
        positions: [0, 0, 0, 1, 0, 0, 0, 1, 0],
        indices: [0, 1, 2],
        ...extra,
    } as CustomGeometry;
}

/**
 * 造一个挂了 `SkinnedMeshRenderer` 的对象。
 *
 * @param geometry 几何体
 * @param options.position 对象位置
 * @param options.skeleton 是否同对象挂 `Skeleton`（骨骼子对象由 `bonePosition` 指定）
 * @param options.bonePosition 骨骼子对象位置
 * @param options.skin 是否给所有顶点挂骨骼 0 权重 1
 */
function makeSkinnedObject(
    geometry: CustomGeometry | undefined,
    options: {
        position?: { x: number; y: number; z: number };
        skeleton?: boolean;
        bonePosition?: { x: number; y: number; z: number };
        skin?: boolean;
    } = {},
): Object3D
{
    const skinned: SkinnedMeshRenderer = { __type__: 'SkinnedMeshRenderer', geometry } as SkinnedMeshRenderer;
    const components: unknown[] = [skinned];

    if (options.skin && geometry)
    {
        // 把蒙皮属性挂到几何体数据上（`CustomGeometry` 的蒙皮字段由 glTF 加载时写入）
        (geometry as unknown as { a_skinIndices?: readonly number[] }).a_skinIndices = [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0];
        (geometry as unknown as { a_skinWeights?: readonly number[] }).a_skinWeights = [1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0];
    }

    if (options.skeleton)
    {
        const skeleton: Skeleton = {
            __type__: 'Skeleton',
            boneNames: ['bone'],
            boneInverses: [identityMatrix()],
        } as Skeleton;

        components.push(skeleton);
    }

    const object: Object3D = {
        __type__: 'Object3D',
        name: 'skinned',
        position: options.position ?? { x: 0, y: 0, z: 0 },
        components,
        children: options.skeleton
            ? [{ __type__: 'Object3D', name: 'bone', position: options.bonePosition ?? { x: 0, y: 0, z: 0 } }]
            : undefined,
    } as Object3D;

    // 建立 logic 与父子关系（Skeleton.globalMatrices 依赖 bone 的 local2world）
    logicOrThrow(object);
    if (object.children)
    {
        for (const child of object.children) logicOrThrow(child);
    }

    return object;
}

describe('pickBoundsByRay（包围体近似）', () =>
{
    const box = { min: { x: -1, y: -1, z: -1 }, max: { x: 1, y: 1, z: 1 } };

    it('射线穿过包围盒：返回世界距离与入射点', () =>
    {
        const hit = pickBoundsByRay(makeRay([0, 0, -5], [0, 0, 1]), box);

        expect(hit.hit).toBe(true);
        expect(hit.distance).toBeCloseTo(4, 10);
        expect(hit.point).toEqual({ x: 0, y: 0, z: -1 });
    });

    it('射线从旁经过：未命中，distance 为 Infinity', () =>
    {
        const hit = pickBoundsByRay(makeRay([3, 0, -5], [0, 0, 1]), box);

        expect(hit.hit).toBe(false);
        expect(hit.distance).toBe(Infinity);
        expect(hit.point).toBeNull();
    });

    it('射线起点在盒内：距离 0、命中点为起点', () =>
    {
        const hit = pickBoundsByRay(makeRay([0, 0, 0], [0, 0, 1]), box);

        expect(hit.hit).toBe(true);
        expect(hit.distance).toBe(0);
        expect(hit.point).toEqual({ x: 0, y: 0, z: 0 });
    });

    it('方向不归一化时距离仍是世界距离', () =>
    {
        const hit = pickBoundsByRay(makeRay([0, 0, -5], [0, 0, 2]), box);

        expect(hit.hit).toBe(true);
        expect(hit.distance).toBeCloseTo(4, 10);
    });

    it('零厚度包围盒（平面）：沿法线方向也能命中（不依赖 box3RayIntersection 的严格边界判据）', () =>
    {
        // YZ 平面上的零厚度盒：x 方向厚度为 0
        const flat = { min: { x: 0, y: -1, z: -1 }, max: { x: 0, y: 1, z: 1 } };

        const hit = pickBoundsByRay(makeRay([-5, 0, 0], [1, 0, 0]), flat);

        expect(hit.hit).toBe(true);
        expect(hit.distance).toBeCloseTo(5, 10);
        expect(hit.point).toEqual({ x: 0, y: 0, z: 0 });
    });

    it('空盒（min > max）：未命中', () =>
    {
        const invalid = { min: { x: 1, y: 1, z: 1 }, max: { x: -1, y: -1, z: -1 } };

        expect(pickBoundsByRay(makeRay([0, 0, -5], [0, 0, 1]), invalid).hit).toBe(false);
    });

    it('零长度方向直接未命中（不产生 NaN）', () =>
    {
        const hit = pickBoundsByRay(makeRay([0, 0, -5], [0, 0, 0]), box);

        expect(hit.hit).toBe(false);
        expect(hit.distance).toBe(Infinity);
    });
});

describe('cpuSkinPositions（CPU 蒙皮，与 WGSL skinPosition 同语义）', () =>
{
    const triangle = [0, 0, 0, 1, 0, 0, 0, 1, 0];
    const oneBone = [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0];
    const oneBoneWeight = [1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0];

    it('单位矩阵：顶点保持绑定姿态', () =>
    {
        const out = cpuSkinPositions(triangle, oneBone, oneBoneWeight, undefined, undefined, [identityMatrix()]);

        expect(Array.from(out)).toEqual(triangle);
    });

    it('平移矩阵：每个顶点都按骨骼矩阵移动', () =>
    {
        const out = cpuSkinPositions(triangle, oneBone, oneBoneWeight, undefined, undefined, [translationMatrix(0, 0, 10)]);
        const values = Array.from(out);

        // 三个顶点 z 全部 +10
        expect(values[2]).toBeCloseTo(10, 10);
        expect(values[5]).toBeCloseTo(10, 10);
        expect(values[8]).toBeCloseTo(10, 10);
        // 第二个顶点 x 仍为 1（平移不改其他轴）
        expect(values[3]).toBeCloseTo(1, 10);
    });

    it('两根骨骼 50/50 加权：结果取两个变换的加权和（不归一化）', () =>
    {
        const indices = [0, 1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0];
        const weights = [0.5, 0.5, 0, 0, 0.5, 0.5, 0, 0, 0.5, 0.5, 0, 0];
        const matrices = [identityMatrix(), translationMatrix(4, 0, 0)];

        const out = cpuSkinPositions(triangle, indices, weights, undefined, undefined, matrices);

        // 顶点 (1,0,0)：0.5 * identity + 0.5 * translate(4) = (3,0,0)
        expect(out[3]).toBeCloseTo(3, 10);
        // 顶点 (0,1,0)：x = 0.5*0 + 0.5*4 = 2
        expect(out[6]).toBeCloseTo(2, 10);
    });

    it('权重全 0：原样返回绑定姿态（与着色器 weightSum <= 0 分支一致）', () =>
    {
        const weights = new Array(12).fill(0);
        const out = cpuSkinPositions(triangle, oneBone, weights, undefined, undefined, [translationMatrix(0, 0, 10)]);

        expect(Array.from(out)).toEqual(triangle);
    });

    it('完全没有蒙皮属性：原样返回（无骨骼时的回退）', () =>
    {
        const out = cpuSkinPositions(triangle, undefined, undefined, undefined, undefined, [translationMatrix(0, 0, 10)]);

        expect(Array.from(out)).toEqual(triangle);
    });

    it('骨骼下标越界：按单位矩阵兜底（对齐 WGSL 的 150 槽位零填充）', () =>
    {
        const indices = [5, 0, 0, 0, 5, 0, 0, 0, 5, 0, 0, 0];
        const out = cpuSkinPositions(triangle, indices, oneBoneWeight, undefined, undefined, [translationMatrix(0, 0, 10)]);

        expect(Array.from(out)).toEqual(triangle);
    });

    it('只有第二组骨骼（JOINTS_1/WEIGHTS_1）时同样生效', () =>
    {
        const indices1 = [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0];
        const out = cpuSkinPositions(
            triangle,
            undefined,
            undefined,
            indices1,
            oneBoneWeight,
            [translationMatrix(0, 0, 3)],
        );

        expect(out[2]).toBeCloseTo(3, 10);
        expect(out[5]).toBeCloseTo(3, 10);
    });
});

describe('readVertexAttribute（解交错顶点属性）', () =>
{
    it('共享交错缓冲按字节 offset / arrayStride 抽出单个属性', () =>
    {
        // 两个顶点、每顶点 16 个 float：[indices0(4) | weights0(4) | indices1(4) | weights1(4)]
        const interleaved = new Float32Array([
            0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
            2, 0, 0, 0, 0.5, 0.5, 0, 0, 3, 0, 0, 0, 0.25, 0.25, 0.5, 0,
        ]);
        const stride = 64;

        expect(Array.from(readVertexAttribute({ data: interleaved, offset: 0, arrayStride: stride }, 4, 2) ?? []))
            .toEqual([0, 0, 0, 0, 2, 0, 0, 0]);
        expect(Array.from(readVertexAttribute({ data: interleaved, offset: 16, arrayStride: stride }, 4, 2) ?? []))
            .toEqual([1, 0, 0, 0, 0.5, 0.5, 0, 0]);
        expect(Array.from(readVertexAttribute({ data: interleaved, offset: 32, arrayStride: stride }, 4, 2) ?? []))
            .toEqual([0, 0, 0, 0, 3, 0, 0, 0]);
        expect(Array.from(readVertexAttribute({ data: interleaved, offset: 48, arrayStride: stride }, 4, 2) ?? []))
            .toEqual([0, 0, 0, 0, 0.25, 0.25, 0.5, 0]);
    });

    it('紧凑属性（无 offset / stride）按 componentCount 直接切分；缺失属性返回 undefined', () =>
    {
        expect(Array.from(readVertexAttribute({ data: [1, 2, 3, 4, 5, 6] }, 3, 2) ?? []))
            .toEqual([1, 2, 3, 4, 5, 6]);
        expect(readVertexAttribute(undefined, 4, 2)).toBeUndefined();
    });
});

describe('pickPointsByRay（粒子中心/包围盒策略）', () =>
{
    const point = (x: number, y: number, z: number, radius = 0.1) => ({ center: { x, y, z }, radius });

    it('nearest-center：选沿射线最先到达的粒子中心', () =>
    {
        const hit = pickPointsByRay(makeRay([0, 0, 0], [0, 0, 1]), [point(0, 0, 5), point(0, 0, 2)]);

        expect(hit.hit).toBe(true);
        expect(hit.index).toBe(1);
        expect(hit.distance).toBeCloseTo(2, 10);
        expect(hit.point).toEqual({ x: 0, y: 0, z: 2 });
    });

    it('nearest-center：中心到射线距离超过半径时不命中', () =>
    {
        const hit = pickPointsByRay(makeRay([0, 0, 0], [0, 0, 1]), [point(5, 0, 5, 1)]);

        expect(hit.hit).toBe(false);
        expect(hit.index).toBe(-1);
    });

    it('nearest-center：半径足够大时同一粒子可命中（半径是判定依据）', () =>
    {
        const hit = pickPointsByRay(makeRay([0, 0, 0], [0, 0, 1]), [point(5, 0, 5, 6)]);

        expect(hit.hit).toBe(true);
        expect(hit.index).toBe(0);
    });

    it('nearest-center：起点背后的粒子不命中（单向射线）', () =>
    {
        const hit = pickPointsByRay(makeRay([0, 0, 0], [0, 0, 1]), [point(0, 0, -1, 5)]);

        expect(hit.hit).toBe(false);
    });

    it('bounds：粒子中心离射线很远、但粒子团包围盒被穿过时命中（精度更低的证明）', () =>
    {
        const ray = makeRay([0, 0, 0], [0, 0, 1]);
        const points = [point(10, 0, 5, 0.5), point(-10, 0, 5, 0.5)];

        expect(pickPointsByRay(ray, points).hit, 'nearest-center 不应命中').toBe(false);

        const boundsHit = pickPointsByRay(ray, points, 'bounds');

        expect(boundsHit.hit).toBe(true);
        expect(boundsHit.index).toBe(-1);
        expect(boundsHit.point?.z).toBeCloseTo(4.5, 10);
    });

    it('空候选点 / 零方向：未命中', () =>
    {
        expect(pickPointsByRay(makeRay([0, 0, 0], [0, 0, 1]), []).hit).toBe(false);
        expect(pickPointsByRay(makeRay([0, 0, 0], [0, 0, 0]), [point(0, 0, 5)]).hit).toBe(false);
    });

    it('bounds：半径为 0 的单点（退化包围盒）也能命中', () =>
    {
        const hit = pickPointsByRay(makeRay([0, 0, 0], [0, 0, 1]), [point(0, 0, 5, 0)], 'bounds');

        expect(hit.hit).toBe(true);
        expect(hit.distance).toBeCloseTo(5, 10);
    });
});

describe('pickGpuVertexObject（公共 API）', () =>
{
    afterEach(() =>
    {
        unregisterGpuVertexPickProvider('SpecPickable');
        unregisterGpuVertexPickProvider('SpecMiss');
    });

    it('空对象：reason 为 no-object', () =>
    {
        const result = pickGpuVertexObject(makeRay([0, 0, 0], [0, 0, 1]), null);

        expect(result.hit).toBe(false);
        expect(result.distance).toBe(Infinity);
        expect(result.point).toBeNull();
        expect(result.object).toBeNull();
        expect(result.method).toBeNull();
        expect(result.screen).toBeNull();
        expect(result.detail.reason).toBe('no-object');
    });

    it('没有登记 provider 的组件：reason 为 unsupported-component', () =>
    {
        const object = {
            __type__: 'Object3D',
            name: 'plain',
            components: [{ __type__: 'MeshRenderer' }],
        } as unknown as Object3D;

        const result = pickGpuVertexObject(makeRay([0, 0, 0], [0, 0, 1]), object);

        expect(result.hit).toBe(false);
        expect(result.detail.reason).toBe('unsupported-component');
        expect(result.detail.componentType).toBeNull();
    });

    it('provider 报告未命中时，原因透传到结果（区分「没打中」与「没有几何」）', () =>
    {
        const provider: GpuVertexPickProvider = () => ({
            hit: false,
            distance: Infinity,
            point: null,
            method: 'bounds',
            detail: { reason: 'no-geometry' },
        });
        registerGpuVertexPickProvider('SpecMiss', provider);

        const object = {
            __type__: 'Object3D',
            name: 'no-geometry',
            components: [{ __type__: 'SpecMiss' }],
        } as unknown as Object3D;
        const result = pickGpuVertexObject(makeRay([0, 0, 0], [0, 0, 1]), object);

        expect(result.hit).toBe(false);
        expect(result.detail.reason).toBe('no-geometry');
        expect(result.detail.componentType).toBe('SpecMiss');
    });

    it('命中时返回对象 / 世界点 / 距离，并可用相机算出屏幕 NDC 坐标', () =>
    {
        const provider: GpuVertexPickProvider = () => ({
            hit: true,
            distance: 4,
            point: { x: 1, y: 2, z: -5 },
            method: 'bounds',
        });
        registerGpuVertexPickProvider('SpecPickable', provider);

        const object = {
            __type__: 'Object3D',
            name: 'pickable',
            components: [{ __type__: 'SpecPickable' }],
        } as unknown as Object3D;

        // 相机放在原点、fov 60 / aspect 1.5：点 (1,2,-5) 的 NDC 是 (0.23094, 0.69282)
        const camera: PerspectiveCamera = { __type__: 'PerspectiveCamera', fov: 60, aspect: 1.5, near: 0.1, far: 100 } as PerspectiveCamera;
        const cameraObject: Object3D = { __type__: 'Object3D', name: 'camera', components: [camera] } as Object3D;
        logicOrThrow(cameraObject);
        const cameraLogic = logicOrThrow(camera) as PerspectiveCameraLogic;

        const result = pickGpuVertexObject(makeRay([0, 0, 0], [0, 0, -1]), object, { camera: cameraLogic });

        expect(result.hit).toBe(true);
        expect(result.object).toBe(object);
        expect(result.point).toEqual({ x: 1, y: 2, z: -5 });
        expect(result.distance).toBe(4);
        expect(result.method).toBe('bounds');
        expect(result.screen?.x).toBeCloseTo(0.230940, 5);
        expect(result.screen?.y).toBeCloseTo(0.692820, 5);

        // 不传相机 → screen 为 null（命中判定不受相机影响）
        expect(pickGpuVertexObject(makeRay([0, 0, 0], [0, 0, -1]), object).screen).toBeNull();
    });

    it('蒙皮对象没有几何体：reason 为 no-geometry', () =>
    {
        const object = makeSkinnedObject(undefined);
        const result = pickGpuVertexObject(makeRay([0, 0, 0], [0, 0, 1]), object);

        expect(result.hit).toBe(false);
        expect(result.detail.reason).toBe('no-geometry');
        expect(result.detail.componentType).toBe('SkinnedMeshRenderer');
    });

    it('蒙皮对象没有骨骼：回退到绑定姿态（bind-pose）并拾取到对象变换后的位置', () =>
    {
        const object = makeSkinnedObject(makeTriangleGeometry(), { position: { x: 0, y: 0, z: -10 } });

        // 局部 z=0 的三角形经对象平移后在世界 z=-10；射线从 z=-15 出发沿 +Z
        const result = pickGpuVertexObject(makeRay([0.2, 0.2, -15], [0, 0, 1]), object);

        expect(result.hit).toBe(true);
        expect(result.object).toBe(object);
        expect(result.method).toBe('bind-pose');
        expect(result.detail.skinned).toBe(false);
        expect(result.detail.triangleIndex).toBe(0);
        expect(result.point?.x).toBeCloseTo(0.2, 6);
        expect(result.point?.y).toBeCloseTo(0.2, 6);
        expect(result.point?.z).toBeCloseTo(-10, 6);
        expect(result.distance).toBeCloseTo(5, 6);
    });

    it('骨骼变换把三角形移到 z=10：绑定姿态会漏掉的射线在 CPU 蒙皮后命中', () =>
    {
        const object = makeSkinnedObject(makeTriangleGeometry(), {
            skeleton: true,
            bonePosition: { x: 0, y: 0, z: 10 },
            skin: true,
        });

        // 绑定姿态的三角形在 z=0（射线起点 z=5 时在背后）；蒙皮后移到 z=10 → 命中
        const result = pickGpuVertexObject(makeRay([0.2, 0.2, 5], [0, 0, 1]), object);

        expect(result.hit).toBe(true);
        expect(result.method).toBe('cpu-skinning');
        expect(result.detail.skinned).toBe(true);
        expect(result.detail.vertexCount).toBe(3);
        expect(result.point?.z).toBeCloseTo(10, 6);
        expect(result.distance).toBeCloseTo(5, 6);
    });

    it('CPU 蒙皮后仍然没被射线打中：reason 为 miss', () =>
    {
        const object = makeSkinnedObject(makeTriangleGeometry(), {
            skeleton: true,
            bonePosition: { x: 0, y: 0, z: 10 },
            skin: true,
        });

        const result = pickGpuVertexObject(makeRay([5, 5, 5], [0, 0, 1]), object);

        expect(result.hit).toBe(false);
        expect(result.detail.reason).toBe('miss');
    });

    it('无索引几何：回退到包围体拾取（bounds）', () =>
    {
        const object = makeSkinnedObject(makeTriangleGeometry({ indices: undefined }));

        const result = pickGpuVertexObject(makeRay([0.2, 0.2, -5], [0, 0, 1]), object);

        expect(result.hit).toBe(true);
        expect(result.method).toBe('bounds');
        expect(result.point?.z).toBeCloseTo(0, 10);
        expect(result.distance).toBeCloseTo(5, 10);
    });
});
