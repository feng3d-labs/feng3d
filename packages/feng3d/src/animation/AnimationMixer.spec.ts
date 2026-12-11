import { describe, expect, it } from 'vitest';
import { quatFromAxisAngle } from '@feng3d/math';
import { AnimationClip } from './AnimationClip';
import { AnimationMixerMask, createAnimationMixer, getAnimationChannelKey } from './AnimationMixer';
import { PropertyClip, PropertyClipPathItemType } from './PropertyClip';

/**
 * 动画混合（issue #96 阶段 4）：多 clip 按权重混合的纯逻辑层。
 *
 * 全部用例不依赖 GPU / 场景：`createAnimationMixer()` 只吃 `AnimationClipData`，
 * `update(dt)` 返回采样值，断言直接对着这些值做。
 */

/** 造一个 Vector3 属性片段：从 `from` 线性到 `to`（时间 0 → length 毫秒） */
function makeVectorClip(name: string, propertyName: string, from: [number, number, number], to: [number, number, number], length = 1000): PropertyClip
{
    const propertyClip = new PropertyClip();
    propertyClip.path = [[PropertyClipPathItemType.Object3D, name]];
    propertyClip.propertyName = propertyName;
    propertyClip.type = 'Vector3';
    propertyClip.times = [0, length];
    propertyClip.values = [...from, ...to];

    return propertyClip;
}

/** 造一个片段（名称 + 属性片段列表） */
function makeClip(name: string, propertyClips: PropertyClip[], length = 1000, loop = true): AnimationClip
{
    const clip = new AnimationClip();
    clip.name = name;
    clip.length = length;
    clip.loop = loop;
    clip.propertyClips = propertyClips;

    return clip;
}

/** 双 clip：bone0.rotation 从 (0,0,0) 到 (10,0,0) / 从 (100,0,0) 到 (200,0,0) */
function makePairableClips(): { a: AnimationClip; b: AnimationClip }
{
    return {
        a: makeClip('a', [makeVectorClip('bone0', 'rotation', [0, 0, 0], [10, 0, 0])]),
        b: makeClip('b', [makeVectorClip('bone0', 'rotation', [100, 0, 0], [200, 0, 0])]),
    };
}

/** 取某个通道的 x 分量（只适用于本文件的 Vector3 用例） */
function getSampleX(mixer: ReturnType<typeof createAnimationMixer>, deltaTime: number, channel = 'o:bone0#rotation'): number
{
    const sample = mixer.update(deltaTime).find((item) => item.channel === channel);

    return (sample!.value as { x: number }).x;
}

describe('animation/mixer 基本语义', () =>
{
    it('单 clip 恒等：update 等价于直接采样 PropertyClip.getValue', () =>
    {
        const { a } = makePairableClips();
        const mixer = createAnimationMixer();
        mixer.add(a);

        const samples = mixer.update(500);
        expect(samples).toHaveLength(1);
        expect(samples[0].channel).toBe('o:bone0#rotation');
        // 与既有单 clip 播放逐位相同（同一时间点同一采样函数）
        expect(samples[0].value).toEqual(a.propertyClips[0].getValue(500));
        expect((samples[0].value as { x: number }).x).toBeCloseTo(5, 10);
    });

    it('双 clip 权重 0 / 0.5 / 1（另一半权重互补）', () =>
    {
        const { a, b } = makePairableClips();

        // 权重 (0, 1)：只有 b 生效
        {
            const mixer = createAnimationMixer();
            const layerA = mixer.add(a, { weight: 0 });
            mixer.add(b, { weight: 1 });
            mixer.setWeight(layerA, 0);
            expect(getSampleX(mixer, 500)).toBeCloseTo(150, 10);
        }

        // 权重 (0.5, 0.5)：两者中点
        {
            const mixer = createAnimationMixer();
            mixer.add(a, { weight: 0.5 });
            mixer.add(b, { weight: 0.5 });
            expect(getSampleX(mixer, 500)).toBeCloseTo((5 + 150) / 2, 10);
        }

        // 权重 (1, 0)：只有 a 生效
        {
            const mixer = createAnimationMixer();
            mixer.add(a, { weight: 1 });
            mixer.add(b, { weight: 0 });
            expect(getSampleX(mixer, 500)).toBeCloseTo(5, 10);
        }
    });

    it('权重和不为 1 时按占比归一化（[1,3] 与 [0.25,0.75] 等价）', () =>
    {
        const { a, b } = makePairableClips();

        const mixerSum = createAnimationMixer();
        mixerSum.add(a, { weight: 1 });
        mixerSum.add(b, { weight: 3 });

        const mixerNormalized = createAnimationMixer();
        mixerNormalized.add(a, { weight: 0.25 });
        mixerNormalized.add(b, { weight: 0.75 });

        const expectValue = (5 * 0.25) + (150 * 0.75);
        expect(getSampleX(mixerSum, 500)).toBeCloseTo(expectValue, 10);
        expect(getSampleX(mixerNormalized, 500)).toBeCloseTo(expectValue, 10);
    });

    it('权重全为 0 的通道不产出采样（不是产出 0）', () =>
    {
        const { a, b } = makePairableClips();

        const mixer = createAnimationMixer();
        mixer.add(a, { weight: 0 });
        mixer.add(b, { weight: 0 });

        expect(mixer.update(500)).toEqual([]);
    });

    it('timeScale = 0 时时间冻结（采样值不变）；timeScale = 2 时时间翻倍', () =>
    {
        const { a } = makePairableClips();

        const mixerFrozen = createAnimationMixer();
        mixerFrozen.add(a, { timeScale: 0 });
        expect(getSampleX(mixerFrozen, 500)).toBeCloseTo(0, 10);
        // 第二帧仍然冻结在 t=0
        expect(getSampleX(mixerFrozen, 500)).toBeCloseTo(0, 10);

        const mixerDouble = createAnimationMixer();
        mixerDouble.add(a, { timeScale: 2 });
        // 一帧 400ms × 2 = 800ms → x = 8（注意：恰好到 length=1000 会被循环回绕到 0）
        expect(getSampleX(mixerDouble, 400)).toBeCloseTo(8, 10);
    });

    it('循环回绕与非循环钳制', () =>
    {
        const { a } = makePairableClips();

        const mixerLoop = createAnimationMixer();
        mixerLoop.add(a);
        // 1250ms → 回绕到 250ms → x = 2.5（与 Animation 组件同一套回绕公式）
        expect(getSampleX(mixerLoop, 1250)).toBeCloseTo(2.5, 10);

        const mixerOnce = createAnimationMixer();
        mixerOnce.add(a, { loop: false });
        // 非循环：钳制到末端
        expect(getSampleX(mixerOnce, 5000)).toBeCloseTo(10, 10);
    });
});

describe('animation/mixer 遮罩', () =>
{
    /** 双通道双 clip：a 与 b 都覆盖 bone0.rotation / bone1.rotation，数值不同 */
    function makeTwoBoneClips(): { a: AnimationClip; b: AnimationClip }
    {
        const clipA = makeClip('a', [
            makeVectorClip('bone0', 'rotation', [0, 0, 0], [10, 0, 0]),
            makeVectorClip('bone1', 'rotation', [0, 0, 0], [20, 0, 0]),
        ]);
        const clipB = makeClip('b', [
            makeVectorClip('bone0', 'rotation', [100, 0, 0], [200, 0, 0]),
            makeVectorClip('bone1', 'rotation', [100, 0, 0], [200, 0, 0]),
        ]);

        return { a: clipA, b: clipB };
    }

    it('bones 遮罩：被排除的骨骼通道只由另一个 clip 决定', () =>
    {
        const { a, b } = makeTwoBoneClips();
        const mixer = createAnimationMixer();
        // a 只放行 bone1；bone0 通道上 a 不贡献 → bone0 完全由 b 决定（权重归一化后即 b 的值）
        mixer.add(a, { weight: 0.5, mask: { bones: ['bone1'] } });
        mixer.add(b, { weight: 0.5 });

        const samples = mixer.update(500);
        const bone0 = samples.find((item) => item.channel === 'o:bone0#rotation')!;
        const bone1 = samples.find((item) => item.channel === 'o:bone1#rotation')!;

        expect((bone0.value as { x: number }).x).toBeCloseTo(150, 10);
        expect((bone1.value as { x: number }).x).toBeCloseTo((10 + 150) / 2, 10);
    });

    it('channels 遮罩：按通道键精确放行', () =>
    {
        const { a, b } = makeTwoBoneClips();
        const mixer = createAnimationMixer();
        mixer.add(a, { weight: 0.5, mask: { channels: ['o:bone0#rotation'] } });
        mixer.add(b, { weight: 0.5 });

        const samples = mixer.update(500);
        const bone0 = samples.find((item) => item.channel === 'o:bone0#rotation')!;
        const bone1 = samples.find((item) => item.channel === 'o:bone1#rotation')!;

        expect((bone0.value as { x: number }).x).toBeCloseTo((5 + 150) / 2, 10);
        expect((bone1.value as { x: number }).x).toBeCloseTo(150, 10);
    });

    it('bones 只匹配 Object3D 段：组件段名字不参与骨骼遮罩', () =>
    {
        /** 对象段 bone0 + 组件段 MeshRenderer 的通道 */
        const makeComponentChannelClip = (name: string, x: number): AnimationClip =>
        {
            const propertyClip = new PropertyClip();
            propertyClip.path = [
                [PropertyClipPathItemType.Object3D, 'bone0'],
                [PropertyClipPathItemType.Component, 'MeshRenderer'],
            ];
            propertyClip.propertyName = 'colorR';
            propertyClip.type = 'Number';
            propertyClip.times = [0, 1000];
            propertyClip.values = [x, x];

            return makeClip(name, [propertyClip]);
        };

        const mixer = createAnimationMixer();
        // 遮罩写的是组件名「MeshRenderer」——它不是骨骼名，不该放行
        mixer.add(makeComponentChannelClip('a', 1), { weight: 0.5, mask: { bones: ['MeshRenderer'] } });
        mixer.add(makeComponentChannelClip('b', 3), { weight: 0.5 });

        const samples = mixer.update(0);
        expect(samples).toHaveLength(1);
        expect(samples[0].value).toBeCloseTo(3, 10);
    });

    it('遮罩为空对象时不遮罩；bones + channels 是并集', () =>
    {
        const { a, b } = makeTwoBoneClips();

        const mixerEmptyMask = createAnimationMixer();
        mixerEmptyMask.add(a, { weight: 0.5, mask: {} });
        mixerEmptyMask.add(b, { weight: 0.5 });
        const samplesEmpty = mixerEmptyMask.update(500);
        expect((samplesEmpty.find((item) => item.channel === 'o:bone1#rotation')!.value as { x: number }).x).toBeCloseTo((10 + 150) / 2, 10);

        const mixerUnion = createAnimationMixer();
        const mask: AnimationMixerMask = { bones: ['bone1'], channels: ['o:bone0#rotation'] };
        mixerUnion.add(a, { weight: 0.5, mask });
        mixerUnion.add(b, { weight: 0.5 });
        const samplesUnion = mixerUnion.update(500);
        // 两个通道都被遮罩放行 → 都是混合值
        expect((samplesUnion.find((item) => item.channel === 'o:bone0#rotation')!.value as { x: number }).x).toBeCloseTo((5 + 150) / 2, 10);
        expect((samplesUnion.find((item) => item.channel === 'o:bone1#rotation')!.value as { x: number }).x).toBeCloseTo((10 + 150) / 2, 10);
    });
});

describe('animation/mixer 图层管理', () =>
{
    it('remove 后剩下一层权重归一化为 1（重分配）', () =>
    {
        const { a, b } = makePairableClips();
        const mixer = createAnimationMixer();
        const layerA = mixer.add(a, { weight: 1 });
        const layerB = mixer.add(b, { weight: 1 });

        expect(getSampleX(mixer, 500)).toBeCloseTo((5 + 150) / 2, 10);
        expect(mixer.remove(layerA)).toBe(true);
        expect(mixer.count).toBe(1);
        // b 独占：归一化后权重 1，值回到 b 的原值
        expect(getSampleX(mixer, 0)).toBeCloseTo(150, 10);

        expect(mixer.remove(layerB)).toBe(true);
        expect(mixer.count).toBe(0);
        expect(mixer.update(500)).toEqual([]);
    });

    it('不属于该 mixer 的图层：remove 返回 false，setWeight 抛错', () =>
    {
        const { a } = makePairableClips();
        const mixer = createAnimationMixer();
        const other = createAnimationMixer();
        mixer.add(a);
        const foreign = other.add(a);

        expect(mixer.remove(foreign)).toBe(false);
        expect(() => mixer.setWeight(foreign, 1)).toThrow(/不属于该 AnimationMixer/);
    });

    it('clear 清空全部图层', () =>
    {
        const { a, b } = makePairableClips();
        const mixer = createAnimationMixer();
        mixer.add(a);
        mixer.add(b);
        mixer.clear();

        expect(mixer.count).toBe(0);
        expect(mixer.update(500)).toEqual([]);
    });

    it('setTime 直接定位时间（循环回绕）', () =>
    {
        const { a } = makePairableClips();
        const mixer = createAnimationMixer();
        const layer = mixer.add(a);

        mixer.setTime(layer, 2500);
        expect(layer.time).toBeCloseTo(500, 10);
        expect(getSampleX(mixer, 0)).toBeCloseTo(5, 10);
    });
});

describe('animation/mixer 非法参数', () =>
{
    it('非法权重（负数 / NaN / Infinity）一律 RangeError', () =>
    {
        const { a } = makePairableClips();
        const mixer = createAnimationMixer();
        const layer = mixer.add(a);

        expect(() => mixer.setWeight(layer, -0.1)).toThrow(RangeError);
        expect(() => mixer.setWeight(layer, Number.NaN)).toThrow(RangeError);
        expect(() => mixer.setWeight(layer, Number.POSITIVE_INFINITY)).toThrow(RangeError);
        expect(() => mixer.add(a, { weight: -1 })).toThrow(RangeError);
    });

    it('非法 timeScale / time / deltaTime 一律 RangeError', () =>
    {
        const { a } = makePairableClips();
        const mixer = createAnimationMixer();
        const layer = mixer.add(a);

        expect(() => mixer.setTimeScale(layer, Number.NaN)).toThrow(RangeError);
        expect(() => mixer.setTime(layer, Number.POSITIVE_INFINITY)).toThrow(RangeError);
        expect(() => mixer.add(a, { timeScale: Number.NaN })).toThrow(RangeError);
        expect(() => mixer.update(Number.NaN)).toThrow(RangeError);
    });
});

describe('animation/mixer 四元数与 morph 权重', () =>
{
    /** 造一个 Quaternion 属性片段（两帧：from → to） */
    function makeQuaternionClip(name: string, propertyName: string, from: [number, number, number, number], to: [number, number, number, number]): PropertyClip
    {
        const propertyClip = new PropertyClip();
        propertyClip.path = [[PropertyClipPathItemType.Object3D, name]];
        propertyClip.propertyName = propertyName;
        propertyClip.type = 'Quaternion';
        propertyClip.times = [0, 1000];
        propertyClip.values = [...from, ...to];

        return propertyClip;
    }

    it('四元数用 nlerp 混合并在半球对齐（取反的四元数与本身结果相同）', () =>
    {
        const identity: [number, number, number, number] = [0, 0, 0, 1];
        const quarter = quatFromAxisAngle({ x: 0, y: 0, z: 1 }, Math.PI / 2);
        const a = makeClip('a', [makeQuaternionClip('bone0', 'rotation', identity, identity)]);
        const b = makeClip('b', [makeQuaternionClip('bone0', 'rotation', [quarter.x, quarter.y, quarter.z, quarter.w], [quarter.x, quarter.y, quarter.z, quarter.w])]);

        const mixer = createAnimationMixer();
        mixer.add(a, { weight: 0.5 });
        mixer.add(b, { weight: 0.5 });
        const value = mixer.update(0)[0].value as { x: number; y: number; z: number; w: number };

        // 单位四元数向 90° 走一半 → 约 45°
        const expected = quatFromAxisAngle({ x: 0, y: 0, z: 1 }, Math.PI / 4);
        expect(value.x).toBeCloseTo(expected.x, 10);
        expect(value.y).toBeCloseTo(expected.y, 10);
        expect(value.z).toBeCloseTo(expected.z, 10);
        expect(value.w).toBeCloseTo(expected.w, 10);

        // 取反的同一朝向（q 与 -q 等价）必须混出同样结果，而不是绕远路
        const negated = makeClip('b-neg', [makeQuaternionClip('bone0', 'rotation', [-quarter.x, -quarter.y, -quarter.z, -quarter.w], [-quarter.x, -quarter.y, -quarter.z, -quarter.w])]);
        const mixerNegated = createAnimationMixer();
        mixerNegated.add(a, { weight: 0.5 });
        mixerNegated.add(negated, { weight: 0.5 });
        const negatedValue = mixerNegated.update(0)[0].value as { x: number; y: number; z: number; w: number };
        expect(negatedValue.z).toBeCloseTo(value.z, 10);
        expect(negatedValue.w).toBeCloseTo(value.w, 10);
    });

    it('morph 权重（Numbers）逐分量混合', () =>
    {
        const makeWeightsClip = (from: number[], to: number[]): PropertyClip =>
        {
            const propertyClip = new PropertyClip();
            propertyClip.path = [];
            propertyClip.propertyName = 'morphWeights';
            propertyClip.type = 'Numbers';
            propertyClip.times = [0, 1000];
            propertyClip.values = [...from, ...to];

            return propertyClip;
        };

        const mixer = createAnimationMixer();
        // 非循环：让 t = 1000 落在末端关键帧（循环会把 1000 回绕到 0）
        mixer.add(makeClip('a', [makeWeightsClip([0, 0], [1, 1])]), { weight: 0.25, loop: false });
        mixer.add(makeClip('b', [makeWeightsClip([2, 4], [2, 4])]), { weight: 0.75, loop: false });

        const value = mixer.update(1000)[0].value as number[];
        expect(value).toHaveLength(2);
        expect(value[0]).toBeCloseTo((1 * 0.25) + (2 * 0.75), 10);
        expect(value[1]).toBeCloseTo((1 * 0.25) + (4 * 0.75), 10);
    });
});

describe('animation/mixer 通道键', () =>
{
    it('路径段带类型前缀，对象与组件同名不会撞键', () =>
    {
        const objectClip = new PropertyClip();
        objectClip.path = [[PropertyClipPathItemType.Object3D, 'Mesh']];
        objectClip.propertyName = 'position';

        const componentClip = new PropertyClip();
        componentClip.path = [[PropertyClipPathItemType.Component, 'Mesh']];
        componentClip.propertyName = 'position';

        expect(getAnimationChannelKey(objectClip)).toBe('o:Mesh#position');
        expect(getAnimationChannelKey(componentClip)).toBe('c:Mesh#position');
        expect(getAnimationChannelKey(objectClip)).not.toBe(getAnimationChannelKey(componentClip));
    });

    it('空路径（挂在属性宿主自身）只留属性名', () =>
    {
        const propertyClip = new PropertyClip();
        propertyClip.path = [];
        propertyClip.propertyName = 'position';

        expect(getAnimationChannelKey(propertyClip)).toBe('#position');
    });
});
