# 动画混合（Animation Blending）

> 状态：**现行**。issue #96 阶段 4：多 clip 加权混合的**纯逻辑层**（`AnimationMixer`）。
> 本文件记录 API、可测语义、混合方式与**明确的欠账**（状态机 / 过渡留阶段 5）。

## 一、它是什么、不是什么

`AnimationMixer`（`packages/feng3d/src/animation/AnimationMixer.ts`）同时播放多个
`AnimationClipData`，按权重把**同一个通道**的采样值混合成一个值，并交给调用方写回属性宿主。

- **是**纯逻辑：不依赖渲染、不依赖场景树，只吃 clip、吐采样值（`update(deltaTime)` 的返回值）。
- **不是**组件：它没有 `__type__`、不进 `componentMap`，也不自动接 `ticker` / `View`。
  驱动节奏由调用方决定（示例页在 `ticker.onframe` 里调 `update`）。
- **不是**状态机：没有过渡曲线、没有条件跳转、没有层级（layer）混合树——见 §五。

与既有单 clip 播放的关系：`Animation` 组件一次播一个 clip、并把采样值直接写进属性宿主
（`AnimationLogic`）；`AnimationMixer` 是它的「多 clip 加权」替代路径，两者可以并存，
但一个属性通道不要同时被两边写（后写者覆盖前者）。

## 二、API

```ts
import { createAnimationMixer } from 'feng3d';

const mixer = createAnimationMixer();
const idle = mixer.add(idleClip, { weight: 0.7 });
const walk = mixer.add(walkClip, { weight: 0.3, timeScale: 1.5, mask: { bones: ['bone1'] } });

mixer.setWeight(idle, 0.5);
mixer.remove(walk);

// 每帧：先推进时间（毫秒），拿到各通道的混合值
for (const sample of mixer.update(interval))
{
    // sample.channel  -> 'o:bone0/o:bone1#rotation'
    // sample.path     -> PropertyClipPath（与 PropertyClip.path 同形状）
    // sample.propertyName -> 'rotation'
    // sample.value    -> number | number[] | Vector3 | Quaternion
}
```

| 成员 | 说明 |
|---|---|
| `add(clip, options?)` | 挂一个 clip（同一 clip 可挂多次，各自独立时间与权重），返回只读图层句柄 |
| `remove(layer)` | 摘掉图层，返回是否真的移除（不属于本 mixer 返回 `false`） |
| `clear()` | 清空全部图层 |
| `setWeight(layer, weight)` | 权重，**非负有限数**（负数 / `NaN` / `Infinity` 抛 `RangeError`） |
| `setTimeScale(layer, timeScale)` | 时间缩放，有限数；负数 = 倒放 |
| `setTime(layer, time)` | 直接定位时间（毫秒），按循环 / 钳制规则收敛 |
| `setMask(layer, mask)` | 替换遮罩（`undefined` = 不遮罩） |
| `update(deltaTime)` | **先推进时间、再采样**，返回本帧每个通道的混合值（单位毫秒，与 `Animation.update(interval)` 一致） |
| `layers` / `count` | 当前图层（只读视图） / 数量 |

`AnimationMixerClipOptions`：`weight`（缺省 1）、`timeScale`（缺省 1）、`loop`（缺省跟随
`clip.loop`）、`startTime`（缺省 0）、`mask`（缺省不遮罩）。

## 三、可测语义（都是约定，不是实现细节）

1. **每个通道各自归一化**：同一通道上所有「权重 > 0 且未被遮罩排除」的 clip 贡献先求和，
   再按各自占比加权。所以 `[1, 3]` 与 `[0.25, 0.75]` 等价，**权重和不必凑成 1**；
   权重设 0 等价于对该通道不贡献（时间仍照常推进）。
2. **单 clip 恒等**：某通道只有一个贡献者时**直接返回该 clip 的采样值**，不做归一化乘法。
   于是「单 clip、权重 1」与既有 `PropertyClip.getValue` 逐位相同（回归用例守着这条）。
3. **权重全 0 的通道不产出采样**（不是产出 0）——调用方因此可以「没有样本就不写属性」。
4. **遮罩是放行名单**（见 §四）。
5. **时间各自独立**：每个 clip 有自己的 `time` / `timeScale` / `loop`。
   `loop` 为真按 `clip.length` 取模回绕（与 `Animation` 组件同一套公式，**恰好等于 length 时回绕到 0**）；
   为假时钳制到 `[0, length]`。`timeScale = 0` 即「时间冻结」，采样值恒定。

## 四、遮罩（mask）

```ts
interface AnimationMixerMask
{
    readonly bones?: readonly string[];     // PropertyClip.path 里任一 Object3D 段名命中即放行
    readonly channels?: readonly string[];  // 通道键命中即放行
}
```

- 两项都是**放行**名单、取**并集**；两项都不给（或给空对象 `{}`）表示不遮罩。
  **给了但名单为空**（如 `{ bones: [] }`）表示**什么都不放行**（空集合不是「不遮罩」）。
- **通道键**由 `getAnimationChannelKey(propertyClip)` 生成：路径段带类型前缀（`o:` 对象 / `c:` 组件）
  后用 `/` 连接，末尾 `#` 加属性名，例如 `o:bone0/o:bone1#rotation`；
  根节点空路径是 `#position`。前缀的存在是为了让「对象名与组件名同名」时不会撞键。
- 被遮罩排除的通道只是**这个 clip 不贡献**，不影响其他 clip 在该通道上的归一化——
  即「另一个 clip 独占该通道时，权重归一化为 1」。
- 遮罩是**平铺名字匹配**，不做层级继承：要「只动某根骨骼及其子骨骼」，得把子骨骼名字也列进去。

## 五、混合方式与已知近似

| 值形状 | 通道示例 | 混合方式 |
|---|---|---|
| `number` | 材质的标量 uniform | 线性加权 |
| `number[]`（`Numbers`） | glTF morph `weights` | 逐分量线性加权（按首个贡献者的分量数，短的一侧补 0） |
| `Vector3` | `position` / `scale` / 欧拉 `rotation` | 逐分量线性加权 |
| `Quaternion` | glTF 的 `rotation` 四元数通道 | 加权 **nlerp**：先按最短半球（相对贡献最大的 clip）对齐符号，再线性加权并归一化 |

**四元数用 nlerp，不是 slerp**，这是本阶段的明确近似：

- 两个朝向相差很大（接近 180°）时，nlerp 的角速度不匀（中途偏快），
  但**朝向轨迹仍在最短弧上**、且在两个端点与 slerp 完全一致；
- 三个及以上 clip 不做迭代 slerp / 双四元数（DQS），大夹角叠加时偏差会累积；
- 需要严格等角速度或精确蒙皮体积保持时，用单 clip 播放或等后续阶段的实现。

## 六、欠账（留给后续阶段）

- **状态机 / 过渡**（阶段 5）：cross-fade 曲线（线性 / 自定义）、状态与条件跳转、过渡中断与
  重入策略、同步组（`syncGroup` 让多个 clip 共享归一化时间）——`AnimationMixer` 只提供
  「同时按权重播放」这一层，刻意不预设状态语义。
- **组件化接入**：目前没有 `AnimationMixer` 组件，也没有让它接管 `Animation` 组件的通道；
  示例页是直接调 API 的形态。要做成组件需要先定「谁负责把 sample 写回哪个宿主」
  （`AnimationLogic` 的路径解析目前是它的闭包私有实现，抽公共解析是本项的前置）。
- **层级遮罩 / 骨骼子树**：当前只有平铺名字白名单（见 §四）。
- **CUBICSPLINE / slerp 采样**：属阶段 3 的 PR，不在本层；本层只消费
  `PropertyClip.getValue` 给出的线性 / STEP 结果。

## 七、验收

- 单测（不依赖 GPU）：`packages/feng3d/src/animation/AnimationMixer.spec.ts`
  ——单 clip 恒等、双 clip 权重 0 / 0.5 / 1、权重和不为 1 归一化、权重全 0 不产出、
  `timeScale = 0` 与 `= 2`、循环回绕与非循环钳制、`bones` / `channels` 遮罩与并集、
  `remove` 后权重重分配、`clear`、`setTime`、非法权重 / `timeScale` / `time` / `deltaTime`、
  四元数 nlerp 与半球对齐、morph 权重逐分量、通道键（对象 / 组件同名不撞键）。
- 示例页：`packages/feng3d/examples/src/animator/AnimationBlendingTest.ts`
  ——同一副两根骨骼的蒙皮条带，`idle` 与 `walk` 两个 clip 用权重滑块实时混合。
- 本地命令：`npx vitest run packages/feng3d/src/animation/`。
