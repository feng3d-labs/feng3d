# 水面效果（issue #47）

> 现状：🔶 **阶段 1 已落地，阶段 2 未开始**（证据：[WaterMaterial.ts](../packages/feng3d/src/materials/WaterMaterial.ts)、[waterMaterial.ts](../packages/feng3d/src/shaders/tsl/waterMaterial.ts)、示例 [WaterMaterialTest.ts](../packages/feng3d/examples/src/material/WaterMaterialTest.ts)）。
> 起点：issue #595 确认「水体」是旧 `src/` 里真正没有等价物、需要重新实现的能力之一。

## 1. 这是什么

`WaterMaterial` 是一个**纯数据材质**（`__type__: 'WaterMaterial'`），由 TSL 着色器渲染一个水平水面。
阶段 1 的目标是「可独立验收的水面着色核心」，不依赖深度纹理、环境贴图或屏幕空间后处理：

- **程序化波浪法线**：三层正弦波叠加，时间 uniform 驱动；
- **菲涅耳**：掠射角增强天空反射；
- **深浅水色混合**：用「到相机距离」近似水深（见 §4 限制）；
- **太阳高光**：Blinn-Phong 高光，跟随 `u_sunDirection`。

## 2. 用法

场景仍按仓库的纯数据声明式风格（`__type__` 字面量，不 `new`）：

```ts
const water = {
    __type__: 'WaterMaterial',
    uniforms: {
        u_shallowColor: { __type__: 'Color4', r: 0.18, g: 0.52, b: 0.56, a: 1 },
        u_deepColor: { __type__: 'Color4', r: 0.015, g: 0.075, b: 0.16, a: 1 },
        u_waveDirection: { __type__: 'Vector2', x: 1, y: 0.25 },
        u_waveSpeed: 1.4,
        u_waveAmplitude: 0.35,
        u_waveLength: 7,
        u_waveTime: 0,
    },
};

const scene = {
    __type__: 'Object3D',
    children: [{
        __type__: 'Object3D',
        components: [{
            __type__: 'MeshRenderer',
            geometry: { __type__: 'PlaneGeometry', width: 260, height: 260, segmentsW: 64, segmentsH: 64, yUp: true },
            material: water,
        }],
    }],
};
```

时间动画由**调用方**驱动（材质本身不读时钟，便于回放与单测）：

```ts
let elapsed = 0;
ticker.onframe((interval) =>
{
    elapsed += interval / 1000;
    reactive(water.uniforms).u_waveTime = elapsed;
    webgpu.submit(viewLogic.submit);
});
```

> 所有 `uniforms` 字段都可省略；缺失项由材质逻辑补齐默认值（见 `WaterMaterial.ts` 的 `createDefaultWaterUniforms`）。
> 不要依赖「缺字段时 GPU 侧为 0」——那会让水面变黑且没有报错。

## 3. 参数

| 字段 | 类型 | 默认值 | 含义 |
|---|---|---|---|
| `u_shallowColor` | Color4 | `(0.18, 0.52, 0.56)` | 浅水色（近处） |
| `u_deepColor` | Color4 | `(0.015, 0.075, 0.16)` | 深水色（远处） |
| `u_horizonColor` | Color4 | `(0.62, 0.76, 0.9)` | 地平线附近的天色 |
| `u_skyColor` | Color4 | `(0.2, 0.42, 0.8)` | 天顶色 |
| `u_sunColor` | Color4 | `(1, 0.96, 0.84)` | 太阳高光颜色（只取 rgb） |
| `u_sunDirection` | Vector3 | `(0.35, 0.82, 0.3)` | 指向太阳的方向（着色器内归一化） |
| `u_waveDirection` | Vector2 | `(1, 0.25)` | 主波浪方向（世界 XZ 平面，归一化） |
| `u_waveTime` | number | `0` | 时间（秒），由调用方每帧写入 |
| `u_waveSpeed` | number | `1.4` | 波速（负值表示反向传播） |
| `u_waveAmplitude` | number | `0.35` | 法线扰动强度（<= 0 时水面平静） |
| `u_waveLength` | number | `7` | 主波长（<= 0 时按 `0.001` 处理，避免除零） |
| `u_fresnelBias` | number | `0.06` | 菲涅耳底值（0..1） |
| `u_fresnelPower` | number | `4` | 菲涅耳指数（越大反射越集中在掠射角） |
| `u_fadeDistance` | number | `180` | 深浅水色的近似距离 |
| `u_specularPower` | number | `96` | 太阳高光指数 |
| `u_specularIntensity` | number | `0.9` | 太阳高光强度 |
| `depthWrite` | boolean | `true` | 是否写深度（创建时读取一次） |

材质默认**不透明**、面片拓扑、`cullFace: 'back'`——从水面上方观察。

## 4. 波浪模型与 CPU 纯函数

高度场是三层正弦叠加：

```
h(x, z, t) = Σ Aᵢ · sin(kᵢ · (dᵢ · p) − ωᵢ · t)
kᵢ = 2π / λᵢ,  ωᵢ = kᵢ · speedᵢ
```

另外两层由主参数派生（旋转 ±固定角度、缩放波长 / 振幅 / 速度），比例固定在
[waterWaves.ts](../packages/feng3d/src/utils/waterWaves.ts) 的 `WATER_WAVE_LAYER_FACTORS`，
着色器 [waterMaterial.ts](../packages/feng3d/src/shaders/tsl/waterMaterial.ts) 里有同样的字面量。
法线取解析梯度：`normalize(-∂h/∂x, 1, -∂h/∂z)`。

`waterWaves.ts` 是 CPU 侧纯函数（R13 登记、零响应式依赖），提供：

- `waterWaveLayers(params)`：由主参数生成三层；
- `waterWavePhase(layer, x, z, t)`；
- `waterWaveHeight(layers, x, z, t)`；
- `waterWaveNormal(layers, x, z, t)`。

它是着色器公式的**离线对照**：相同输入结果确定，便于单元测试（见 `waterWaves.spec.ts`）。
**修改任意一侧都要同步另一侧。**

## 5. 阶段 1 的限制（阶段 2 再做）

| 限制 | 阶段 1 的做法 | 阶段 2 计划 |
|---|---|---|
| **没有真实反射 / 折射** | 天空反射取 `u_skyColor` / `u_horizonColor` 两个颜色常量；没有环境贴图 / SSR | 环境贴图或屏幕空间反射、折射 |
| **没有深度纹理** | 「深度」用 `distance(camera, worldPos) / u_fadeDistance` 近似：近处偏浅、远处偏深；**岸边不会自动变浅** | 读场景深度纹理，按真实水深混合 |
| **只扰动法线，不移动顶点** | 几何上仍是平面 | GPU 顶点波浪（Gerstner 或高度图） |
| **不透明** | 不写 alpha 混合，水面不参与透明排序 | 透明度 / 沿岸泡沫 / 水下物体 |
| **水平平面假设** | 波浪梯度在**世界 XZ** 平面计算；平面需要保持水平（`PlaneGeometry` 的 `yUp: true`） | 切空间法线扰动，支持任意朝向 |

## 6. 示例与验收

- 源码：[WaterMaterialTest.html](../packages/feng3d/examples/src/material/WaterMaterialTest.html)
- 合并后公开地址：<https://feng3d-labs.github.io/feng3d/preview/engine/src/material/WaterMaterialTest.html>
- PR 预览（按需触发，合并前可用：给 PR 加 `preview` 标签或手动 dispatch；见 `docs/CI.md` §8）：`https://feng3d-labs.github.io/feng3d-previews/preview/pr-<PR 号>/engine/src/material/WaterMaterialTest.html`

示例包含一个 260×260 的水面平面、纯色天空背景和 lil-gui 参数面板（波速 / 振幅 / 波长 / 方向 /
菲涅耳指数 / 深浅渐隐距离 / 三种颜色 / 暂停）。验收时调整面板应看到波浪与高光实时变化。

离线验收（无需 GPU）：

```bash
npx vitest run packages/feng3d/src/utils/waterWaves.spec.ts \
  packages/feng3d/src/shaders/tsl/waterMaterial.spec.ts \
  packages/feng3d/src/materials/WaterMaterial.spec.ts
```

## 7. 相关 issue

- issue #47：制作水效果（本阶段）
- issue #595：确认「水体」是旧 `src/` 没有等价物、需要重新实现的能力之一
