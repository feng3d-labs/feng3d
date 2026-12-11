import { Quaternion, quatNormalize } from '@feng3d/math';
import type { AnimationClipData } from './AnimationClip';
import type { ClipPropertyType, PropertyClip, PropertyClipPath } from './PropertyClip';
import { PropertyClipPathItemType } from './PropertyClip';

/**
 * 动画混合（issue #96 阶段 4）：多 clip 按权重线性混合的**纯逻辑层**。
 *
 * ## 它是什么
 *
 * `AnimationMixer` 同时播放多个 `AnimationClipData`，按权重把同名通道的采样值混合成一个值。
 * 它**只算数、不碰渲染、不碰场景**：`update(deltaTime)` 返回一组 {@link AnimationMixerSample}，
 * 由调用方写回属性宿主（`Animation` 组件是「单 clip 直接写」的参照实现，混合层不依赖它）。
 *
 * ## 核心语义（都是可测的约定）
 *
 * 1. **每个通道各自归一化**：同一通道所有「有权重、且未被遮罩排除」的 clip 贡献求和后，再按
 *    各自权重占比加权。所以 `[1, 3]` 与 `[0.25, 0.75]` 等价，权重和不必凑成 1；
 *    某个 clip 权重设 0 等价于它对该通道不贡献。
 * 2. **单 clip 恒等**：某通道只有一个贡献者时**直接返回该 clip 的采样值**（不做归一化乘法），
 *    因此 `权重 1 的单 clip` 与既有 `PropertyClip.getValue` 逐位相同。
 * 3. **遮罩按通道放行**：`mask.bones` 命中 `path` 里任一 `Object3D` 段名（骨骼 / 节点名），
 *    `mask.channels` 命中通道键（{@link getAnimationChannelKey}），两者是**并集**；
 *    两者都不给表示不遮罩。被排除的通道只是「这个 clip 不贡献」，不影响其他 clip 的归一化。
 * 4. **时间各自独立**：每个 clip 有自己的 `time` / `timeScale` / `loop`，互不影响。
 *    `loop` 为真时按 `clip.length` 取模回绕（与 `Animation` 组件同一套回绕公式），
 *    为假时钳制到 `[0, length]` 两端。
 *
 * ## 混合方式与已知近似
 *
 * - `number` / `number[]`（glTF morph `weights`）/ `Vector3`：逐分量线性加权。
 * - `Quaternion`（`rotation` 通道）：加权 **nlerp**——先按最短半球（相对贡献最大的那个 clip）
 *   对齐符号，再线性加权后归一化。它**不是**球面插值（slerp），两个朝向相差很大时角速度会略微不匀；
 *   clip 数量更多时也不做迭代 slerp / 双四元数。需要严格等角速度时请用单 clip 或后续阶段的实现。
 *
 * 状态机 / 过渡（cross-fade 曲线、条件跳转、层级掩码）**不在本阶段**，见 `docs/ANIMATION_BLENDING.md`。
 *
 * @example
 * ```ts
 * const mixer = createAnimationMixer();
 * const idle = mixer.add(idleClip, { weight: 0.7 });
 * const walk = mixer.add(walkClip, { weight: 0.3, mask: { bones: ['bone1'] } });
 *
 * ticker.onframe((interval) =>
 * {
 *     for (const sample of mixer.update(interval))
 *     {
 *         reactive(findBone(sample.path))[sample.propertyName] = sample.value;
 *     }
 * });
 * ```
 */

/**
 * 通道键：把一个 `PropertyClipPath` + `propertyName` 压成稳定字符串，用于混合分组与遮罩匹配。
 *
 * 路径段带类型前缀（`o:` 对象 / `c:` 组件），避免「对象名与组件名同名」时两个不同通道撞键；
 * 末尾 `#` 之后是属性名。根节点的空路径返回 `#position` 这种形态。
 *
 * @param propertyClip 待取键的属性片段
 * @returns 通道键，例如 `o:bone0/o:bone1#rotation`
 */
export function getAnimationChannelKey(propertyClip: PropertyClip): string
{
    const segments = propertyClip.path.map(([itemType, name]) => (itemType === PropertyClipPathItemType.Component ? `c:${name}` : `o:${name}`));
    const prefix = segments.length > 0 ? `${segments.join('/')}#` : '#';

    return `${prefix}${propertyClip.propertyName}`;
}

/**
 * 遮罩：**放行名单**（不是排除名单）。两项是并集；两项都不给表示不遮罩。
 *
 * 注意「不给」与「给空名单」是两回事：`{}` 不遮罩，`{ bones: [] }` 则什么都不放行。
 */
export interface AnimationMixerMask
{
    /**
     * 骨骼 / 节点名列表：`PropertyClip.path` 里任一 `Object3D` 段的名字命中即放行该通道。
     */
    readonly bones?: readonly string[];

    /**
     * 通道键列表（见 {@link getAnimationChannelKey}）命中即放行该通道。
     */
    readonly channels?: readonly string[];
}

/**
 * 挂进 mixer 时的可选参数（缺省值见各字段说明）。
 */
export interface AnimationMixerClipOptions
{
    /** 初始权重，**必须是非负有限数**，缺省 1。 */
    readonly weight?: number;

    /** 时间缩放，必须是有限数（可为负 = 倒放），缺省 1。 */
    readonly timeScale?: number;

    /** 是否循环，缺省跟随 `clip.loop`。 */
    readonly loop?: boolean;

    /** 初始时间（毫秒），缺省 0。 */
    readonly startTime?: number;

    /** 通道遮罩，缺省不遮罩。 */
    readonly mask?: AnimationMixerMask;
}

/**
 * 已挂进 mixer 的一个 clip（对外只读视图，修改走 `setWeight` / `setTimeScale` / `setTime`）。
 */
export interface AnimationMixerLayer
{
    /** 被播放的动画片段 */
    readonly clip: AnimationClipData;

    /** 当前权重（非负有限数） */
    readonly weight: number;

    /** 当前时间缩放（负数为倒放） */
    readonly timeScale: number;

    /** 是否循环 */
    readonly loop: boolean;

    /** 当前时间，单位毫秒（循环时已回绕到 `[0, length)`，非循环时钳制在两端） */
    readonly time: number;

    /** 当前遮罩（`undefined` 表示不遮罩） */
    readonly mask: AnimationMixerMask | undefined;
}

/**
 * 一次 `update` 产出的一个通道采样结果。
 */
export interface AnimationMixerSample
{
    /** 通道键（见 {@link getAnimationChannelKey}） */
    readonly channel: string;

    /** 通道路径（取自首个贡献 clip 的 `PropertyClip.path`） */
    readonly path: PropertyClipPath;

    /** 属性名（如 `position` / `rotation` / `weights`） */
    readonly propertyName: string;

    /** 混合后的值；形状与 `PropertyClip.getValue` 一致 */
    readonly value: ClipPropertyType;
}

/**
 * 多 clip 加权混合器（纯逻辑，无渲染 / 无场景依赖）。
 */
export interface AnimationMixer
{
    /** 当前所有图层，按 `add` 顺序 */
    readonly layers: readonly AnimationMixerLayer[];

    /** 图层数量 */
    readonly count: number;

    /**
     * 挂一个 clip（同一 clip 可以挂多次，各自有独立的时间与权重）。
     *
     * @param clip 动画片段（`AnimationClip` 实例或同形状的纯数据）
     * @param options 权重 / 时间缩放 / 循环 / 初始时间 / 遮罩
     * @returns 该图层的只读句柄，用于 `setWeight` / `remove` 等
     */
    add(clip: AnimationClipData, options?: AnimationMixerClipOptions): AnimationMixerLayer;

    /**
     * 摘掉一个图层。
     *
     * @returns 是否真的移除了（不属于本 mixer 时返回 `false`）
     */
    remove(layer: AnimationMixerLayer): boolean;

    /** 摘掉全部图层 */
    clear(): void;

    /**
     * 设置权重（非负有限数）。
     *
     * @throws RangeError 权重为负数 / `NaN` / `Infinity` 时
     * @throws Error 图层不属于本 mixer 时
     */
    setWeight(layer: AnimationMixerLayer, weight: number): void;

    /**
     * 设置时间缩放（有限数，可为负表示倒放）。
     *
     * @throws RangeError 非有限数时
     * @throws Error 图层不属于本 mixer 时
     */
    setTimeScale(layer: AnimationMixerLayer, timeScale: number): void;

    /**
     * 直接设置图层时间（毫秒，落盘时按循环 / 钳制规则收敛到有效区间）。
     *
     * @throws RangeError 非有限数时
     * @throws Error 图层不属于本 mixer 时
     */
    setTime(layer: AnimationMixerLayer, time: number): void;

    /**
     * 替换遮罩（`undefined` = 不遮罩）。
     *
     * @throws Error 图层不属于本 mixer 时
     */
    setMask(layer: AnimationMixerLayer, mask: AnimationMixerMask | undefined): void;

    /**
     * 推进时间并算出本帧全部通道的混合值。
     *
     * @param deltaTime 距上一帧的毫秒数（与 `Animation.update(interval)` 同一单位）
     * @returns 每个至少有一个贡献者的通道一项；权重全为 0 的通道不产出
     * @throws RangeError `deltaTime` 非有限数时
     */
    update(deltaTime: number): AnimationMixerSample[];
}

/** 内部可变图层（对外只以 {@link AnimationMixerLayer} 只读视图暴露） */
interface MixerLayerRecord
{
    clip: AnimationClipData;
    weight: number;
    timeScale: number;
    loop: boolean;
    time: number;
    mask: AnimationMixerMask | undefined;
}

/** 单个通道的累加结果 */
interface ChannelAccumulator
{
    /** 首个贡献者的属性片段（提供 `path` / `propertyName` / 值形状） */
    propertyClip: PropertyClip;
    /** 各 clip 的采样值与权重（权重未归一化） */
    contributions: { value: ClipPropertyType; weight: number }[];
}

/** 断言权重合法：非负有限数 */
function assertWeight(weight: number, action: string): void
{
    if (!Number.isFinite(weight) || weight < 0)
    {
        throw new RangeError(`AnimationMixer.${action} 的权重必须是非负有限数，收到 ${weight}`);
    }
}

/** 断言时间类参数合法：有限数（允许负数，用于倒放 / 负向 scrub） */
function assertFiniteNumber(value: number, action: string, name: string): void
{
    if (!Number.isFinite(value))
    {
        throw new RangeError(`AnimationMixer.${action} 的 ${name} 必须是有限数，收到 ${value}`);
    }
}

/** 循环 / 钳制到有效时间区间，并写回图层 */
function normalizeLayerTime(layer: MixerLayerRecord): void
{
    const length = layer.clip.length;

    if (!(length > 0))
    {
        // 长度非正（0 / NaN）：没有可回绕的区间，直接保持 0，避免除零与无穷回绕
        layer.time = 0;

        return;
    }

    if (layer.loop)
    {
        layer.time = ((layer.time % length) + length) % length;

        return;
    }

    layer.time = Math.min(Math.max(layer.time, 0), length);
}

/**
 * 遮罩是否放行该通道。
 *
 * 两项都是放行名单、取并集；两项都没给 = 不遮罩（全部放行）；
 * 给空名单 = 空集合，什么都不放行。
 */
function isChannelAllowed(mask: AnimationMixerMask | undefined, propertyClip: PropertyClip, channel: string): boolean
{
    if (!mask) return true;

    const bones = mask.bones;
    const channels = mask.channels;
    if (!bones && !channels) return true;

    if (channels && channels.includes(channel)) return true;

    if (bones && bones.length > 0)
    {
        for (const [itemType, name] of propertyClip.path)
        {
            // 骨骼 / 节点名只可能出现在 `Object3D` 段；`Component` 段的名字不参与骨骼匹配
            if (itemType === PropertyClipPathItemType.Object3D && bones.includes(name)) return true;
        }
    }

    return false;
}

/** 取四元数分量判别（`PropertyClip` 的采样值形状判别同款：有 `w` 即四元数） */
function isQuaternion(value: ClipPropertyType): value is Quaternion
{
    return typeof value === 'object' && !Array.isArray(value) && 'w' in value;
}

/**
 * 取三维向量判别（有 `x` 且没有 `w`）。
 *
 * 用普通 `boolean` 而不是类型谓词：`ClipPropertyType` 里的 `Vector3` 带判别字段 `__type__`，
 * 谓词目标 `{ x, y, z }` 反而不能赋给入参类型（TS2677），所以形状判别交给调用处断言。
 */
function isVector3(value: ClipPropertyType): boolean
{
    return typeof value === 'object' && !Array.isArray(value) && 'x' in value && !('w' in value);
}

/**
 * 单通道混合：按贡献者形状分派。
 *
 * 只有一个贡献者时**直接返回原值**（单 clip 恒等，也是「权重 1 等价于原播放」的实现保证）。
 */
function blendChannel(accumulator: ChannelAccumulator, totalWeight: number): ClipPropertyType
{
    const contributions = accumulator.contributions;

    if (contributions.length === 1) return contributions[0].value;

    // 归一化权重（就地算，不改贡献者）
    const weights = contributions.map((contribution) => contribution.weight / totalWeight);
    const first = contributions[0].value;

    if (typeof first === 'number')
    {
        let sum = 0;
        for (let i = 0; i < contributions.length; i++)
        {
            sum += (contributions[i].value as number) * weights[i];
        }

        return sum;
    }

    if (Array.isArray(first))
    {
        // morph target 权重：按首个贡献者的分量数混合，短的一侧补 0（同一模型的分量数应当一致）
        const count = first.length;
        const out: number[] = new Array(count).fill(0);
        for (let c = 0; c < count; c++)
        {
            let sum = 0;
            for (let i = 0; i < contributions.length; i++)
            {
                const value = contributions[i].value as number[];
                sum += (value[c] ?? 0) * weights[i];
            }
            out[c] = sum;
        }

        return out;
    }

    if (isQuaternion(first))
    {
        // 参考朝向取贡献最大的那个 clip：其余按它的半球对齐符号（避免 nlerp 走长弧）
        let reference = contributions[0].value as Quaternion;
        let referenceWeight = weights[0];
        for (let i = 1; i < contributions.length; i++)
        {
            if (weights[i] > referenceWeight)
            {
                reference = contributions[i].value as Quaternion;
                referenceWeight = weights[i];
            }
        }

        let x = 0;
        let y = 0;
        let z = 0;
        let w = 0;
        for (let i = 0; i < contributions.length; i++)
        {
            const value = contributions[i].value as Quaternion;
            const dot = (reference.x * value.x) + (reference.y * value.y) + (reference.z * value.z) + (reference.w * value.w);
            const sign = dot < 0 ? -1 : 1;
            const weight = weights[i] * sign;
            x += value.x * weight;
            y += value.y * weight;
            z += value.z * weight;
            w += value.w * weight;
        }

        // 装配点显式补判别字段（纯函数层不产 `__type__`）
        return { __type__: 'Quaternion', ...quatNormalize({ x, y, z, w }) } as Quaternion;
    }

    if (isVector3(first))
    {
        let x = 0;
        let y = 0;
        let z = 0;
        for (let i = 0; i < contributions.length; i++)
        {
            const value = contributions[i].value as { x: number; y: number; z: number };
            x += value.x * weights[i];
            y += value.y * weights[i];
            z += value.z * weights[i];
        }

        // 装配点显式补判别字段（与 `PropertyClip.interpolation` 一致）
        return { __type__: 'Vector3', x, y, z } as ClipPropertyType;
    }

    // 理论不可达（`ClipPropertyType` 只有上面四种），兜底按数字相加
    let sum = 0;
    for (let i = 0; i < contributions.length; i++)
    {
        sum += (contributions[i].value as number) * weights[i];
    }

    return sum;
}

/**
 * 创建多 clip 加权混合器。
 *
 * 每个 mixer 自带独立的图层表与时间；闭包持有状态（本仓非 Logic 状态工具的既有形态，
 * 同类先例见 `createTaskScheduler` / `createBehaviorTree`）。
 *
 * @returns 新混合器
 */
export function createAnimationMixer(): AnimationMixer
{
    const layers: MixerLayerRecord[] = [];

    /** 找图层下标；不属于本 mixer 时抛错（静默无操作会让调用方以为生效了） */
    function indexOfLayer(layer: AnimationMixerLayer, action: string): number
    {
        const index = layers.indexOf(layer as MixerLayerRecord);
        if (index < 0)
        {
            throw new Error(`AnimationMixer.${action} 的图层不属于该 AnimationMixer`);
        }

        return index;
    }

    const mixer: AnimationMixer = {
        get layers() { return layers; },
        get count() { return layers.length; },
        add(clip, options = {})
        {
            const weight = options.weight ?? 1;
            const timeScale = options.timeScale ?? 1;
            const startTime = options.startTime ?? 0;

            assertWeight(weight, 'add');
            assertFiniteNumber(timeScale, 'add', 'timeScale');
            assertFiniteNumber(startTime, 'add', 'startTime');

            const layer: MixerLayerRecord = {
                clip,
                weight,
                timeScale,
                loop: options.loop ?? clip.loop,
                time: startTime,
                mask: options.mask,
            };
            normalizeLayerTime(layer);
            layers.push(layer);

            return layer;
        },
        remove(layer)
        {
            const index = layers.indexOf(layer as MixerLayerRecord);
            if (index < 0) return false;
            layers.splice(index, 1);

            return true;
        },
        clear()
        {
            layers.length = 0;
        },
        setWeight(layer, weight)
        {
            assertWeight(weight, 'setWeight');
            layers[indexOfLayer(layer, 'setWeight')].weight = weight;
        },
        setTimeScale(layer, timeScale)
        {
            assertFiniteNumber(timeScale, 'setTimeScale', 'timeScale');
            layers[indexOfLayer(layer, 'setTimeScale')].timeScale = timeScale;
        },
        setTime(layer, time)
        {
            assertFiniteNumber(time, 'setTime', 'time');
            const record = layers[indexOfLayer(layer, 'setTime')];
            record.time = time;
            normalizeLayerTime(record);
        },
        setMask(layer, mask)
        {
            layers[indexOfLayer(layer, 'setMask')].mask = mask;
        },
        update(deltaTime)
        {
            assertFiniteNumber(deltaTime, 'update', 'deltaTime');

            // 1. 推进各图层时间（互不影响）
            for (const layer of layers)
            {
                layer.time += deltaTime * layer.timeScale;
                normalizeLayerTime(layer);
            }

            // 2. 按通道收集贡献（同一图层对同一通道只记一次：重复的属性片段取首个）
            const channelTable = new Map<string, ChannelAccumulator>();
            for (const layer of layers)
            {
                // 权重 0 的图层仍在走时间（与 three.js 一致：权重是混合量，不是开关），只是不贡献
                if (!(layer.weight > 0)) continue;

                const contributed = new Set<string>();
                for (const propertyClip of layer.clip.propertyClips)
                {
                    if (propertyClip.times.length === 0) continue;

                    const channel = getAnimationChannelKey(propertyClip);
                    if (contributed.has(channel)) continue;
                    if (!isChannelAllowed(layer.mask, propertyClip, channel)) continue;

                    // 采样值为 undefined 时（`getValue` 的显式兜底分支）跳过：不该把 undefined 混进结果
                    const value = propertyClip.getValue(layer.time);
                    if (value === undefined) continue;

                    contributed.add(channel);

                    let accumulator = channelTable.get(channel);
                    if (!accumulator)
                    {
                        accumulator = { propertyClip, contributions: [] };
                        channelTable.set(channel, accumulator);
                    }
                    accumulator.contributions.push({ value, weight: layer.weight });
                }
            }

            // 3. 逐通道归一化并混合
            const samples: AnimationMixerSample[] = [];
            for (const [channel, accumulator] of channelTable)
            {
                const totalWeight = accumulator.contributions.reduce((sum, contribution) => sum + contribution.weight, 0);
                if (!(totalWeight > 0)) continue;

                samples.push({
                    channel,
                    path: accumulator.propertyClip.path,
                    propertyName: accumulator.propertyClip.propertyName,
                    value: blendChannel(accumulator, totalWeight),
                });
            }

            return samples;
        },
    };

    return mixer;
}
