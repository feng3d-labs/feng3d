# 卡通渲染（Toon / Cel shading）

> 状态：**现行**。阶段 1：色阶量化漫反射 + 可关闭/二值化高光 + 反向外壳描边 + 可选边缘光。
> 一致性机制：着色器生成与参数归一化由无 GPU 单测钉住（见文末「测试」）。

## 用法

卡通效果由**两个材质成对使用**：

1. `ToonMaterial`：给 `MeshRenderer` 本体，负责色阶量化、高光与边缘光；
2. `ToonOutlineMaterial`：同一几何体的**子节点**再加一个 `MeshRenderer`，负责描边。

```ts
import type { View } from 'feng3d';

const view: View = {
    __type__: 'View',
    canvas,
    root: {
        __type__: 'Object3D',
        components: [{ __type__: 'Scene' }],
        children: [{
            __type__: 'Object3D',
            name: 'toon-sphere',
            components: [{
                __type__: 'MeshRenderer',
                geometry: { __type__: 'SphereGeometry', radius: 1 },
                material: {
                    __type__: 'ToonMaterial',
                    uniforms: {
                        u_diffuse: { __type__: 'Color4', r: 0.86, g: 0.42, b: 0.2, a: 1 },
                        u_toonBands: 3,
                        u_toonThreshold0: 0.3,
                        u_toonThreshold1: 0.65,
                        u_specularMode: 1,
                        u_rimColor: { __type__: 'Color4', r: 1, g: 0.86, b: 0.62, a: 1 },
                        u_rimStrength: 0.35,
                    },
                },
            }],
            children: [{
                __type__: 'Object3D',
                name: 'toon-sphere-outline',
                components: [{
                    __type__: 'MeshRenderer',
                    geometry: { __type__: 'SphereGeometry', radius: 1 },
                    material: {
                        __type__: 'ToonOutlineMaterial',
                        uniforms: { u_outlineWidth: 0.045 },
                    },
                }],
            }],
        }],
    },
};
```

完整可运行示例：[`packages/feng3d/examples/src/material/ToonMaterialTest.ts`](../packages/feng3d/examples/src/material/ToonMaterialTest.ts)
（左 Toon + 描边，右同参数 StandardMaterial 对照，场景静止便于截图）。

## 参数

`ToonMaterial.uniforms`（全部可选，缺失字段由 `resolveToonUniforms` 补齐）：

| 字段 | 类型 | 默认 | 说明 |
|---|---|---|---|
| `u_diffuse` | `Color4` | 白 | 漫反射颜色，与 `s_diffuse` 纹理相乘 |
| `u_ambient` | `Color4` | 白 | 环境光颜色；`a` 作为强度，再乘场景环境色 |
| `u_specular` | `Color4` | 灰 0.5 | 高光颜色（仅高光开启时生效） |
| `u_glossiness` | `number` | `32` | Phong 高光指数，越大越集中 |
| `u_toonBands` | `number` | `3` | 色阶数量，取整夹到 **2..4** |
| `u_toonThreshold0..2` | `number` | 均分 | 色阶阈值（0..1）；**会被夹紧并升序排序**，只有前 `bands-1` 个有效 |
| `u_specularMode` | `number` | `0` | `0` 关闭高光；`>= 0.5` 二值化高光 |
| `u_specularThreshold` | `number` | `0.5` | 二值化高光阈值（0..1） |
| `u_rimColor` | `Color4` | 白 | 边缘光颜色 |
| `u_rimPower` | `number` | `3` | 边缘光衰减指数 |
| `u_rimStrength` | `number` | `0` | 边缘光强度，`0` 关闭 |

其他字段：

- `s_diffuse`：漫反射纹理（运行时 `Texture` 或 `{ __type__: 'Texture', url }` 声明式引用）；
- `samplers.s_diffuse`：该纹理的采样器（缺省线性 + repeat）；
- `cullFace`：`'back'`（默认）/ `'front'` / `'none'`；
- `depthWrite`：默认 `true`。

`ToonOutlineMaterial.uniforms`：

| 字段 | 类型 | 默认 | 说明 |
|---|---|---|---|
| `u_outlineColor` | `Color4` | 黑 | 描边颜色 |
| `u_outlineWidth` | `number` | `0.03` | 沿法线外扩的宽度（**物体空间**），负值夹到 0 |

## 色阶是怎么算的

对每盏灯计算 `N·L`（Lambert），统计它超过多少个阈值，再除以 `bands - 1`：

```
level = (step(t0, N·L) + step(t1, N·L) + step(t2, N·L)) / (bands - 1)
```

例如 `bands = 3`、阈值 `[0.3, 0.65]` 时，`N·L` 小于 0.3 得 0，0.3~0.65 得 0.5，大于 0.65 得 1。
高光同样用 `step(u_specularThreshold, rawSpecular)` 二值化，因此是硬边高光而不是平滑衰减。

## 限制（阶段 1）

- **描边只适合凸体 / 法线连续的封闭网格**：反向外壳依赖顶点法线外扩，凹面、开口网格、
  硬边（顶点法线分裂）处可能出现断线或穿插；物体空间宽度在非等比缩放下粗细不均。
- **描边不支持蒙皮 / morph**：外扩用原始 `a_normal`，动画形变的网格请等后续阶段。
- **不接收阴影**：Toon 着色器不引用 shadow uniform 与阴影贴图，方向光/点光/聚光均按无阴影计算。
- **不做 PBR / 法线贴图 / 雾 / 环境反射**：需要这些请用 `StandardMaterial`（或等后续阶段）。
- **色彩空间**：与默认 `StandardMaterial` 相同，不做 linear ↔ sRGB 转换。
- **性能**：描边是**多一遍绘制**；用 `ToonOutlineMaterial` 的每个网格都会额外占用一次 draw call
  与顶点处理。大量小物体建议合并几何或仅在近景使用。

## 测试

无 GPU 单测（着色器生成 + 参数边界）：

```bash
npx vitest run \
  packages/feng3d/src/shaders/tsl/toonMaterial.spec.ts \
  packages/feng3d/src/shaders/tsl/toonOutlineMaterial.spec.ts \
  packages/feng3d/src/materials/ToonMaterial.spec.ts \
  packages/feng3d/src/materials/ToonOutlineMaterial.spec.ts
```
