import GUI from 'lil-gui';
import { WebGPU } from '@feng3d/webgpu';
import type { AnimationClipData, CustomGeometry, Matrix4x4, Object3D, Skeleton, SkinnedMeshRenderer, View } from 'feng3d';
import { AssetType, createAnimationMixer, findByName, logic, PropertyClip, PropertyClipPathItemType, reactive, ticker } from 'feng3d';

/**
 * 动画混合（issue #96 阶段 4）示例：同一副骨骼上同时播 `idle` 与 `walk`，用权重滑块实时混合。
 *
 * 场景是两根骨骼驱动的竖直蒙皮条带（与 `SkinningTest` 同一套骨骼结构）：
 * `bone0` 绕 z 摆动、`bone1` 在关节处再摆一次，于是在关节处能看出「折弯」而不是刚性平移。
 *
 * - **idle**：小幅度、慢周期（`2π / 2000ms`），关节反相、几乎不折；
 * - **walk**：大幅度、快周期（`2π / 800ms`），根部前倾 + 关节同向再折，形态与 idle 明显不同。
 *
 * 两个 clip 都写 `bone0.rotation` / `bone1.rotation` 两个通道，权重按 `idle = 1 - w`、
 * `walk = w` 设置；`AnimationMixer.update(ms)` 吐出的采样值由本页写回骨骼（引擎侧的
 * 「sample → 属性宿主」解析还没有公共 API，所以这里按路径首段名查骨骼）。
 *
 * 页面暴露 `window.__animationBlendingTest`，供 headless 截图用确定姿态：
 * `freeze(weight, timeMs)` 会定格两个 clip 的时间并暂停自动推进。
 */

const SEGMENTS = 4;
const HALF_WIDTH = 0.25;
const SEGMENT_HEIGHT = 0.5;
/** bone1 相对 bone0 的高度（关节位置） */
const BONE_HEIGHT = 1;
/** idle 的摆动幅度（弧度）：根部轻摆、关节反相（几乎不折） */
const IDLE_ROOT_AMPLITUDE = 0.1;
const IDLE_JOINT_AMPLITUDE = -0.08;
/** walk 的摆动幅度（弧度）：根部前倾 + 关节同向再折 → 形态差异一眼可见 */
const WALK_ROOT_AMPLITUDE = 0.5;
const WALK_JOINT_AMPLITUDE = 0.45;
const IDLE_LENGTH = 2000;
const WALK_LENGTH = 800;

/** 竖直条带几何 + 两根骨骼的蒙皮索引/权重（与 SkinningTest 同构） */
function buildSkinGeometry(): CustomGeometry
{
    const positions: number[] = [];
    const uvs: number[] = [];
    const colors: number[] = [];
    const skinIndices: number[] = [];
    const skinWeights: number[] = [];
    const indices: number[] = [];

    for (let i = 0; i <= SEGMENTS; i++)
    {
        const y = i * SEGMENT_HEIGHT;
        for (const x of [-HALF_WIDTH, HALF_WIDTH])
        {
            positions.push(x, y, 0);
            uvs.push(x < 0 ? 0 : 1, i / SEGMENTS);
            colors.push(0.95, 0.8, 0.45, 1);
            // 阶跃权重：关节下方跟 bone0，上方跟 bone1（关节处折弯最明显）
            skinIndices.push(y < BONE_HEIGHT ? 0 : 1, 0, 0, 0);
            skinWeights.push(1, 0, 0, 0);
        }
    }

    for (let i = 0; i < SEGMENTS; i++)
    {
        const a = i * 2;
        const b = a + 1;
        const c = a + 2;
        const d = a + 3;
        indices.push(a, b, c, b, d, c);
    }

    const geometry: CustomGeometry = { __type__: 'CustomGeometry' };
    const r_geometry = reactive(geometry);
    r_geometry.positions = positions;
    r_geometry.uvs = uvs;
    r_geometry.colors = colors;
    r_geometry.indices = indices;
    r_geometry.a_skinIndices = skinIndices;
    r_geometry.a_skinWeights = skinWeights;

    return geometry;
}

/**
 * 造一个「绕 z 摆动」的 clip：`bone0.rotation.z = A0·sin(2πt/length)`、
 * `bone1.rotation.z = A1·sin(2πt/length)`（两段各自带符号，便于「整体倾」与「关节折」两种形态）。
 *
 * 关键帧按 `step` 毫秒逐个采样正弦，`PropertyClip` 的 LINEAR 插值把折线还原成近似正弦。
 */
function makeSwayClip(name: string, length: number, bone0Amplitude: number, bone1Amplitude: number, step: number): AnimationClipData
{
    const times: number[] = [];
    const bone0Values: number[] = [];
    const bone1Values: number[] = [];

    for (let time = 0; time <= length; time += step)
    {
        const wave = Math.sin((2 * Math.PI * time) / length);
        times.push(time);
        // 绕 z 轴（屏幕平面内）摆动：Vector3 分量为 (x, y, z)，所以角度写在 z 上
        bone0Values.push(0, 0, bone0Amplitude * wave);
        bone1Values.push(0, 0, bone1Amplitude * wave);
    }

    const bone0PropertyClip = new PropertyClip();
    bone0PropertyClip.path = [[PropertyClipPathItemType.Object3D, 'bone0']];
    bone0PropertyClip.propertyName = 'rotation';
    bone0PropertyClip.type = 'Vector3';
    bone0PropertyClip.times = times;
    bone0PropertyClip.values = bone0Values;

    const bone1PropertyClip = new PropertyClip();
    bone1PropertyClip.path = [[PropertyClipPathItemType.Object3D, 'bone1']];
    bone1PropertyClip.propertyName = 'rotation';
    bone1PropertyClip.type = 'Vector3';
    bone1PropertyClip.times = times;
    bone1PropertyClip.values = bone1Values;

    // 纯数据形态（与 AnimationClip class 结构相同，混合器只要求这个形状）
    return {
        assetType: AssetType.anim,
        name,
        length,
        loop: true,
        propertyClips: [bone0PropertyClip, bone1PropertyClip],
    };
}

const webgpuCanvas = document.getElementById('webgpu') as HTMLCanvasElement;
const webgpu = await new WebGPU().init();

const identity: Matrix4x4 = { __type__: 'Matrix4x4', elements: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1] };
/** bone1 绑定姿态世界矩阵 T(0, 1, 0) 的逆 */
const boneInverse1: Matrix4x4 = { __type__: 'Matrix4x4', elements: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, -BONE_HEIGHT, 0, 1] };

const view: View = {
    __type__: 'View',
    canvas: webgpuCanvas,
    root: {
        __type__: 'Object3D',
        name: 'Untitled',
        components: [{
            __type__: 'Scene',
            background: { __type__: 'Color4', r: 0.1, g: 0.12, b: 0.16, a: 1.0 },
        }],
        children: [{
            __type__: 'Object3D',
            name: 'Main Camera',
            position: { x: 0, y: 1, z: 3.4 },
            components: [{ __type__: 'PerspectiveCamera' }],
        }, {
            __type__: 'Object3D',
            name: 'SkinnedStrip',
            components: [
                {
                    __type__: 'SkinnedMeshRenderer',
                    geometry: buildSkinGeometry(),
                    material: {
                        __type__: 'StandardMaterial',
                        uniforms: { u_diffuse: { __type__: 'Color4', r: 1, g: 0.85, b: 0.55, a: 1 } },
                        cullFace: 'none',
                    },
                } as SkinnedMeshRenderer,
                {
                    __type__: 'Skeleton',
                    boneNames: ['bone0', 'bone1'],
                    boneInverses: [identity, boneInverse1],
                } as Skeleton,
            ],
            // 骨骼放在蒙皮节点子树里：SkeletonLogic 按名字从 Skeleton 所在实体向下查找
            children: [{
                __type__: 'Object3D',
                name: 'bone0',
                children: [{
                    __type__: 'Object3D',
                    name: 'bone1',
                    position: { x: 0, y: BONE_HEIGHT, z: 0 },
                }],
            }],
        }],
    },
};
const viewLogic = logic(view);

const bone0 = findByName(view.root, 'bone0') as Object3D;
const bone1 = findByName(view.root, 'bone1') as Object3D;
const bones: Object3D[] = [bone0, bone1];

/** 混合器：idle 与 walk 各一层，同一副骨骼、权重互补 */
const mixer = createAnimationMixer();
const idleLayer = mixer.add(makeSwayClip('idle', IDLE_LENGTH, IDLE_ROOT_AMPLITUDE, IDLE_JOINT_AMPLITUDE, 250), { weight: 1 });
const walkLayer = mixer.add(makeSwayClip('walk', WALK_LENGTH, WALK_ROOT_AMPLITUDE, WALK_JOINT_AMPLITUDE, 50), { weight: 0 });

/** 把一帧的采样值写回骨骼（经响应式代理，变更驱动渲染链自动更新） */
function applySamples(samples: ReturnType<typeof mixer.update>): void
{
    for (const sample of samples)
    {
        // 本页的路径只有一段对象名（骨骼名）；引擎的通用解析属另一件事（见 docs/ANIMATION_BLENDING.md §六）
        const boneName = sample.path[0]?.[1];
        const bone = bones.find((item) => (item as { name?: string }).name === boneName);
        if (!bone) continue;
        (reactive(bone) as unknown as Record<string, unknown>)[sample.propertyName] = sample.value;
    }
}

/** 当前行走权重（0 = 纯 idle，1 = 纯 walk） */
let weight = 0;

function setWeight(value: number): void
{
    weight = Math.min(Math.max(value, 0), 1);
    mixer.setWeight(idleLayer, 1 - weight);
    mixer.setWeight(walkLayer, weight);
    // 暂停时也要立刻反映新权重：推进 0 毫秒只重新采样，不改时间
    applySamples(mixer.update(0));
    // 用代码改权重时（含 headless 的 freeze）同步刷新面板读数
    refreshGui();
}

/** 手动模式：headless 截图接管后不再自动推进时间 */
let manual = false;
/** 自动播放是否暂停（只停时间，不停重采样） */
let paused = false;

/**
 * 定格：设权重与时间（毫秒），暂停自动推进。
 *
 * 两个 clip 的时间都设为 `timeMs`——同一个时间点、不同相位，混合结果的形态差异才可复现。
 */
function freeze(value: number, timeMs: number): void
{
    manual = true;
    mixer.setTime(idleLayer, timeMs);
    mixer.setTime(walkLayer, timeMs);
    setWeight(value);
}

/** 恢复自动播放（截图之后用） */
function resume(): void
{
    manual = false;
    paused = false;
}

(window as unknown as {
    __animationBlendingTest?: {
        setWeight: typeof setWeight;
        freeze: typeof freeze;
        resume: typeof resume;
        getState: () => {
            weight: number;
            idleTime: number;
            walkTime: number;
            paused: boolean;
            manual: boolean;
            /** 当前骨骼角度（弧度），截图证据用 */
            boneAngles: { bone0: number; bone1: number };
        };
    };
}).__animationBlendingTest = {
    setWeight,
    freeze,
    resume,
    getState: () => ({
        weight,
        idleTime: idleLayer.time,
        walkTime: walkLayer.time,
        paused,
        manual,
        boneAngles: {
            bone0: (bone0.rotation as { z: number }).z,
            bone1: (bone1.rotation as { z: number }).z,
        },
    }),
};

const gui = new GUI({ title: 'AnimationMixer' });
const settings = {
    get weight() { return weight; },
    set weight(value: number) { setWeight(value); },
    get paused() { return paused; },
    set paused(value: boolean) { paused = value; },
};
gui.add(settings, 'weight', 0, 1, 0.01).name('行走权重（0=idle / 1=walk）');
gui.add(settings, 'paused').name('暂停时间推进');

/** 刷新面板读数（`setWeight` 会用代码改权重，含 headless 的 freeze） */
function refreshGui(): void
{
    for (const controller of gui.controllersRecursive()) controller.updateDisplay();
}

// 初始姿态：先按权重 0 采样一次，避免第一帧前骨骼停在绑定姿态
applySamples(mixer.update(0));

let last = performance.now();
ticker.onframe(() =>
{
    const now = performance.now();
    // 切标签页回来时 deltaTime 会很大，钳一下避免时间跳变
    const deltaTime = Math.min(now - last, 100);
    last = now;

    if (!manual)
    {
        applySamples(mixer.update(paused ? 0 : deltaTime));
    }

    webgpu.submit(viewLogic.submit);
});
