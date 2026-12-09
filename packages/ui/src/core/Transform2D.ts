import { Component3D, Component3DLogic, createComponentLogicBase, Object3D, registerComponentType, TransformLayout } from 'feng3d';
import type { Components } from 'feng3d';
import { computed, effect, reactive, ref, registerLogic, logic as getLogic, logicOrThrow as getLogicOrThrow } from '@feng3d/reactivity';
import type { Reactive } from '@feng3d/reactivity';
import { Vector2Like, Vector4, Vector4Like } from '@feng3d/math';
import { uiUniforms } from './UIMaterial';

declare module 'feng3d'
{
    export interface ComponentMap
    {
        Transform2D: Transform2D;
    }
}

declare module '@feng3d/reactivity'
{
    interface LogicMap
    {
        Transform2D: Transform2DLogic;
    }
}

/**
 * 2D变换（纯数据接口）。
 *
 * 提供比 TransformLayout 更贴近 2D 元素语义的一组字段（位置/尺寸/锚点/中心点/边距/旋转/缩放），
 * 行为全部由 {@link Transform2DLogic} 提供：
 *
 * - 字段与同对象的 {@link TransformLayout} 组件**双向镜像**（复刻迁移前 `watcher.bind` 的
 *   变化驱动语义）：改 Transform2D 的字段会写进布局组件，布局组件的字段被外部改动时也会回写；
 * - **首帧对齐**（issue #729）：init 时布局组件不存在、由本组件新建的场合，Transform2D 上
 *   初始化时就已声明的字段会一次性对齐进布局组件（新建的布局组件只是占位默认值）。
 *   若布局组件由场景显式声明，则它是权威来源，首帧不做覆盖——冲突时布局侧赢；
 * - `rotation` / `scale` 与宿主 Object3D 的 `rotation.z` / `scale.x` / `scale.y` 双向镜像
 *   （迁移前绑的是已删除的 `Transform` 组件，主仓的变换数据直接挂在 Object3D 上）；
 * - 只读派生值 `rect` 由布局组件的 `pivot` / `size` 算出，渲染前写入 `u_rect` uniform。
 *
 * 字段一律 `readonly`（根规范 §8.5）：修改经 `reactive(transform2D).field = value` 写入。
 */
export interface Transform2D extends Component3D
{
    readonly __type__: 'Transform2D';

    /**
     * 位移（缺失时按 `{ x: 0, y: 0 }` 处理）。
     *
     * 当 `anchorMin.x == anchorMax.x` 时对 `position.x` 赋值生效，`y` 同理，否则赋值无效、自动被覆盖。
     */
    readonly position?: Vector2Like;

    /**
     * 尺寸，宽高（缺失时按 `{ x: 1, y: 1 }` 处理）。
     *
     * 宽度不会影响到缩放值。当 `anchorMin.x == anchorMax.x` 时对 `size.x` 赋值生效，`y` 同理。
     */
    readonly size?: Vector2Like;

    /**
     * 与最小最大锚点形成的边框的 left、right、top、bottom 距离（缺失时按全 0 处理）。
     *
     * `x` = left、`y` = right、`z` = top、`w` = bottom——分别镜像到布局组件的
     * `leftTop.x` / `rightBottom.x` / `leftTop.y` / `rightBottom.y`（与迁移前的绑定一一对应）。
     */
    readonly layout?: Vector4Like;

    /**
     * 最小锚点，父 Transform2D 中左上角锚定的规范化位置（缺失时按 `{ x: 0.5, y: 0.5 }` 处理）。
     */
    readonly anchorMin?: Vector2Like;

    /**
     * 最大锚点，父 Transform2D 中右下角锚定的规范化位置（缺失时按 `{ x: 0.5, y: 0.5 }` 处理）。
     */
    readonly anchorMax?: Vector2Like;

    /**
     * 旋转中心（规范化位置，缺失时按 `{ x: 0.5, y: 0.5 }` 处理）。
     */
    readonly pivot?: Vector2Like;

    /**
     * 旋转（弧度，缺失时按 0 处理）。镜像到宿主 Object3D 的 `rotation.z`。
     */
    readonly rotation?: number;

    /**
     * 缩放（缺失时按 `{ x: 1, y: 1 }` 处理）。`x` / `y` 镜像到宿主 Object3D 的 `scale.x` / `scale.y`。
     */
    readonly scale?: Vector2Like;
}

/**
 * Transform2D 逻辑接口。
 *
 * 与 {@link TransformLayoutLogic} 的分工：本逻辑只负责 2D 字段的语义与镜像，
 * 「锚点 → 宿主对象 position」的布局计算仍由 TransformLayoutLogic 承担。
 */
export interface Transform2DLogic extends Component3DLogic
{
    /** 布局组件（与 Transform2D 字段互相镜像；未 init 时为 null） */
    readonly transformLayout: TransformLayout | null;

    /** 2D 描述区域（`x` = left、`y` = top、`z` = width、`w` = height） */
    readonly rect: Vector4;
}

/**
 * 工厂函数：Transform2DLogic 的唯一创建入口（registerLogic 注册它）。
 *
 * 原构造函数体：装配布局 ref / rect computed / 两个镜像 effect。
 *
 * @param data 2D 变换组件数据（raw）
 */
export function transform2DLogic(data: Transform2D): Transform2DLogic
{
    const { state, members } = createComponentLogicBase(data);

    /** init 去重标志 */
    let inited = false;

    /**
     * 依赖组件：布局（init 时解析，缺失则创建）。
     *
     * 用 `ref` 持有而不是普通字段：`rect` 的 computed 与两个镜像 effect 都要读它，
     * 普通字段的变化不会让 computed 失效——若在 init 之前读过 `rect`，
     * 缓存里就会留下「没有布局组件」的结果（init 之后也不会重算）。
     */
    const layoutRef = ref<TransformLayout | null>(null);

    /**
     * 2D 描述区域：`x` = left、`y` = top、`z` = width、`w` = height。
     *
     * 由布局组件的 `pivot` / `size` 派生（迁移前同样是实时读布局组件算出来的，
     * 区别只是不再复用可变实例，改为 computed 缓存）。
     */
    const rectComputed = computed<Vector4>(() =>
    {
        const layout = layoutRef.value;
        const size = layout?.size ?? { x: 1, y: 1, z: 1 };
        const pivot = layout?.pivot ?? { x: 0.5, y: 0.5, z: 0.5 };
        // 读各分量建立响应式依赖（布局组件字段变化时本 computed 失效重算）
        // 用 `0 - x` 而不是 `-x`：前者在 x 为 0 时得正零，后者得 -0，
        // 而 -0 与 0 在 `Object.is` / 深比较里并不相等（首帧对齐后 pivot 常为 0）。
        const x = 0 - pivot.x * size.x;
        const y = 0 - pivot.y * size.y;
        const width = size.x;
        const height = size.y;

        return { __type__: 'Vector4', x, y, z: width, w: height };
    });

    const logic: Transform2DLogic = {
        get component() { return members.component; },
        get entity() { return state.entity as Object3D | null; },
        /** 布局组件（与 Transform2D 字段互相镜像；未 init 时为 null） */
        get transformLayout() { return layoutRef.value; },
        /** 2D 描述区域（`x` = left、`y` = top、`z` = width、`w` = height） */
        get rect() { return rectComputed.value; },
        init(object3D)
        {
            members.init(object3D);
            if (inited) return;
            inited = true;

            const entity = logic.entity;
            if (!entity) return;

            // 处理依赖组件：布局组件（缺失时就地创建并挂到宿主对象上，与原实现一致）。
            //
            // ⚠️ 这里**直接查数据**而不是 `logic(entity).getComponent(...)`：本方法由宿主 logic
            // 的组件初始化 effect 调用，此刻宿主 Object3DLogic 仍在构造中，`logic(entity)` 拿到的是
            // 「构造中」占位对象（没有 getComponent）。数据层查找与 `TransformLayoutLogic` 内部一致。
            const r_entity = reactive(entity);
            // strictNullChecks：`Object3D.components` 是可选的。先把缺失的列表建立并**挂回宿主**
            // （原先只写了 `?? []` 到局部变量，随后却 push 到 `r_entity.components` —— 一旦真的缺失，
            // 局部数组会挂不上、`push` 还会以 TypeError 炸开）。EntityLogic 构造已 pre-fill，
            // 这里兜住「未经 logic 构造就被 init」的路径。
            if (!r_entity.components) r_entity.components = [];
            const components = r_entity.components;
            let transformLayout = components.find(
                (component) => (component as { __type__?: string }).__type__ === 'TransformLayout',
            ) as TransformLayout | undefined;
            /** 布局组件是否由本组件新建（决定首帧是否用 Transform2D 的声明值对齐，见 #729） */
            const createdLayout = !transformLayout;
            if (!transformLayout)
            {
                transformLayout = {
                    __type__: 'TransformLayout',
                    position: { x: 0, y: 0, z: 0 },
                    size: { x: 1, y: 1, z: 1 },
                    leftTop: { x: 0, y: 0, z: 0 },
                    rightBottom: { x: 0, y: 0, z: 0 },
                    anchorMin: { x: 0.5, y: 0.5, z: 0.5 },
                    anchorMax: { x: 0.5, y: 0.5, z: 0.5 },
                    pivot: { x: 0.5, y: 0.5, z: 0.5 },
                };
                // 写侧断言：读侧 components 是 readonly（§11.6），这里挂新建的 TransformLayout
                (components as Components[]).push(transformLayout);
            }
            layoutRef.value = transformLayout;

            installLayoutMirror();
            // 布局组件是本次新建的占位对象时，用 Transform2D 初始化时已声明的字段对齐一次（issue #729）。
            // 布局组件已存在则不对齐：它是权威来源，维持变化驱动语义。
            if (createdLayout) alignDeclaredFieldsToLayout();
            installTransformMirror();
        },
        beforeRender(renderObject)
        {
            // uniform 容器由 UI 组件各自按需创建（见 uiUniforms），不依赖宿主组件的排列顺序。
            // 写入必须经响应式代理：容器同时是 UIMaterial 的 uniform 数据源
            // （material_uniforms.value 就是它），WGPUBufferBinding 的字段级 computed 依赖这些字段，
            // 直接写原始对象不会触发重传。
            const r_uniforms = reactive(uiUniforms(renderObject));
            r_uniforms.u_rect = logic.rect;
        },
        get isLoaded() { return members.isLoaded; },
        dispose() { members.dispose(); },
    };

    /** 响应式代理（字段镜像用；不对外暴露，字段只读——规范 §8.1 / §8.5） */
    const r_data: Reactive<Transform2D> = reactive(data);

    /**
     * 各字段「上次已同步的值」（JSON 文本）。
     *
     * 复刻迁移前 `watcher.bind` 的**变化驱动**语义：只在某一侧字段**真的变化**时才写另一侧，
     * 首次读到字段只登记不写。这样两侧各自的初始值不会被对方覆盖，
     * 也不会出现「A 写 B、B 写 A」的自激循环（写入使两侧相等后即自止）。
     */
    const synced = new Map<string, string>();

    /**
     * 安装 Transform2D ↔ TransformLayout 的字段镜像。
     *
     * 两个 effect 各管一个方向，都遵循「变化驱动」（见 {@link #takeChange}）：
     * 数据侧没变时不覆盖布局侧，反之亦然。
     */
    function installLayoutMirror(): void
    {
        // @过渡 effect：数据 → 数据同步（与 Entity/Container 的同类 effect 同批处理，可 computed 化）
        effect(() =>
        {
            const layout = layoutRef.value;
            if (!layout) return;
            const r_layout = reactive(layout);

            const position = r_data.position;
            const positionChanged = takeChange('data.position', position ? [position.x, position.y] : null);
            if (position && positionChanged)
            {
                const target = r_layout.position ?? { x: 0, y: 0, z: 0 };
                if (target.x !== position.x || target.y !== position.y)
                {
                    r_layout.position = { x: position.x, y: position.y, z: target.z };
                }
            }

            const size = r_data.size;
            const sizeChanged = takeChange('data.size', size ? [size.x, size.y] : null);
            if (size && sizeChanged)
            {
                const target = r_layout.size ?? { x: 1, y: 1, z: 1 };
                if (target.x !== size.x || target.y !== size.y)
                {
                    r_layout.size = { x: size.x, y: size.y, z: target.z };
                }
            }

            const anchorMin = r_data.anchorMin;
            const anchorMinChanged = takeChange('data.anchorMin', anchorMin ? [anchorMin.x, anchorMin.y] : null);
            if (anchorMin && anchorMinChanged)
            {
                const target = r_layout.anchorMin ?? { x: 0.5, y: 0.5, z: 0.5 };
                if (target.x !== anchorMin.x || target.y !== anchorMin.y)
                {
                    r_layout.anchorMin = { x: anchorMin.x, y: anchorMin.y, z: target.z };
                }
            }

            const anchorMax = r_data.anchorMax;
            const anchorMaxChanged = takeChange('data.anchorMax', anchorMax ? [anchorMax.x, anchorMax.y] : null);
            if (anchorMax && anchorMaxChanged)
            {
                const target = r_layout.anchorMax ?? { x: 0.5, y: 0.5, z: 0.5 };
                if (target.x !== anchorMax.x || target.y !== anchorMax.y)
                {
                    r_layout.anchorMax = { x: anchorMax.x, y: anchorMax.y, z: target.z };
                }
            }

            const pivot = r_data.pivot;
            const pivotChanged = takeChange('data.pivot', pivot ? [pivot.x, pivot.y] : null);
            if (pivot && pivotChanged)
            {
                const target = r_layout.pivot ?? { x: 0.5, y: 0.5, z: 0.5 };
                if (target.x !== pivot.x || target.y !== pivot.y)
                {
                    r_layout.pivot = { x: pivot.x, y: pivot.y, z: target.z };
                }
            }

            // 边距四元组 ↔ leftTop.x / rightBottom.x / leftTop.y / rightBottom.y
            // （与迁移前的四条绑定逐一对应，不要重排顺序）
            const layoutValue = r_data.layout;
            const layoutChanged = takeChange(
                'data.layout',
                layoutValue ? [layoutValue.x, layoutValue.y, layoutValue.z, layoutValue.w] : null,
            );
            if (layoutValue && layoutChanged)
            {
                const leftTop = r_layout.leftTop ?? { x: 0, y: 0, z: 0 };
                const rightBottom = r_layout.rightBottom ?? { x: 0, y: 0, z: 0 };
                if (leftTop.x !== layoutValue.x || rightBottom.x !== layoutValue.y
                    || leftTop.y !== layoutValue.z || rightBottom.y !== layoutValue.w)
                {
                    r_layout.leftTop = { x: layoutValue.x, y: layoutValue.z, z: leftTop.z };
                    r_layout.rightBottom = { x: layoutValue.y, y: layoutValue.w, z: rightBottom.z };
                }
            }
        });

        // @过渡 effect：数据 → 数据同步（方向与上一个 effect 相反，见 #takeChange 的防自激说明）
        effect(() =>
        {
            const layout = layoutRef.value;
            if (!layout) return;
            const r_layout = reactive(layout);

            const position = r_layout.position;
            const positionChanged = takeChange('layout.position', position ? [position.x, position.y] : null);
            if (position && positionChanged)
            {
                const target = r_data.position ?? { x: 0, y: 0 };
                if (target.x !== position.x || target.y !== position.y)
                {
                    r_data.position = { x: position.x, y: position.y };
                }
            }

            const size = r_layout.size;
            const sizeChanged = takeChange('layout.size', size ? [size.x, size.y] : null);
            if (size && sizeChanged)
            {
                const target = r_data.size ?? { x: 1, y: 1 };
                if (target.x !== size.x || target.y !== size.y)
                {
                    r_data.size = { x: size.x, y: size.y };
                }
            }

            const anchorMin = r_layout.anchorMin;
            const anchorMinChanged = takeChange('layout.anchorMin', anchorMin ? [anchorMin.x, anchorMin.y] : null);
            if (anchorMin && anchorMinChanged)
            {
                const target = r_data.anchorMin ?? { x: 0.5, y: 0.5 };
                if (target.x !== anchorMin.x || target.y !== anchorMin.y)
                {
                    r_data.anchorMin = { x: anchorMin.x, y: anchorMin.y };
                }
            }

            const anchorMax = r_layout.anchorMax;
            const anchorMaxChanged = takeChange('layout.anchorMax', anchorMax ? [anchorMax.x, anchorMax.y] : null);
            if (anchorMax && anchorMaxChanged)
            {
                const target = r_data.anchorMax ?? { x: 0.5, y: 0.5 };
                if (target.x !== anchorMax.x || target.y !== anchorMax.y)
                {
                    r_data.anchorMax = { x: anchorMax.x, y: anchorMax.y };
                }
            }

            const pivot = r_layout.pivot;
            const pivotChanged = takeChange('layout.pivot', pivot ? [pivot.x, pivot.y] : null);
            if (pivot && pivotChanged)
            {
                const target = r_data.pivot ?? { x: 0.5, y: 0.5 };
                if (target.x !== pivot.x || target.y !== pivot.y)
                {
                    r_data.pivot = { x: pivot.x, y: pivot.y };
                }
            }

            const leftTop = r_layout.leftTop;
            const rightBottom = r_layout.rightBottom;
            const layoutChanged = takeChange(
                'layout.layout',
                leftTop && rightBottom ? [leftTop.x, rightBottom.x, leftTop.y, rightBottom.y] : null,
            );
            if (leftTop && rightBottom && layoutChanged)
            {
                const target = r_data.layout ?? { x: 0, y: 0, z: 0, w: 0 };
                if (target.x !== leftTop.x || target.y !== rightBottom.x
                    || target.z !== leftTop.y || target.w !== rightBottom.y)
                {
                    r_data.layout = { x: leftTop.x, y: rightBottom.x, z: leftTop.y, w: rightBottom.y };
                }
            }
        });
    }

    /**
     * 首帧对齐：把 Transform2D 上**初始化时已声明**的字段一次性写进新建的布局组件。
     *
     * 为什么需要：{@link installLayoutMirror} 复刻迁移前 `watcher.bind` 的**变化驱动**语义，
     * 两个 effect 首次运行只登记依赖、不写回（见 {@link takeChange}）。若不补这一次对齐，
     * 「初始化时就已经声明」的字段永远不会镜像到布局组件（issue #729）。
     *
     * 冲突优先级（issue #729 要求明确）：
     * - 布局组件**由本组件新建**（此前不存在，字段全是占位默认值）→ Transform2D 的声明值赢；
     * - 布局组件**由场景显式声明**（已存在）→ 它是权威来源，不做对齐，维持变化驱动语义：
     *   此后改 Transform2D 字段仍会同步过去，但首帧不覆盖布局侧已声明的值。
     *
     * 写入前先登记 `layout.*` 的「已同步值」，避免写入触发的反向 effect 把这次对齐
     * 误判成「布局侧被外部改动」而回写。
     */
    function alignDeclaredFieldsToLayout(): void
    {
        const layout = layoutRef.value;
        if (!layout) return;
        const r_layout = reactive(layout);

        // 二维字段：写入后布局组件的 z 分量保持原值（与正向镜像的写入口径一致）
        const vectorFields = [
            { key: 'position', fallbackZ: 0, value: r_data.position },
            { key: 'size', fallbackZ: 1, value: r_data.size },
            { key: 'anchorMin', fallbackZ: 0.5, value: r_data.anchorMin },
            { key: 'anchorMax', fallbackZ: 0.5, value: r_data.anchorMax },
            { key: 'pivot', fallbackZ: 0.5, value: r_data.pivot },
        ] as const;
        for (const { key, fallbackZ, value } of vectorFields)
        {
            if (!value) continue;
            const target = r_layout[key] ?? { x: 0, y: 0, z: fallbackZ };
            // 先登记「布局侧已同步」，写入触发的反向 effect 会读到与登记一致 → 不回写
            synced.set(`layout.${key}`, JSON.stringify([value.x, value.y]));
            if (target.x !== value.x || target.y !== value.y)
            {
                r_layout[key] = { x: value.x, y: value.y, z: target.z };
            }
        }

        // 边距四元组：与正向镜像的 leftTop / rightBottom 写入口径一一对应
        const layoutValue = r_data.layout;
        if (!layoutValue) return;
        const leftTop = r_layout.leftTop ?? { x: 0, y: 0, z: 0 };
        const rightBottom = r_layout.rightBottom ?? { x: 0, y: 0, z: 0 };
        synced.set('layout.layout', JSON.stringify([layoutValue.x, layoutValue.y, layoutValue.z, layoutValue.w]));
        if (leftTop.x !== layoutValue.x || rightBottom.x !== layoutValue.y
            || leftTop.y !== layoutValue.z || rightBottom.y !== layoutValue.w)
        {
            r_layout.leftTop = { x: layoutValue.x, y: layoutValue.z, z: leftTop.z };
            r_layout.rightBottom = { x: layoutValue.y, y: layoutValue.w, z: rightBottom.z };
        }
    }

    /**
     * 安装 Transform2D ↔ 宿主 Object3D 变换的镜像。
     *
     * 迁移前绑的是 `Transform` 组件的 `rotation.z` 与 `scale.x` / `scale.y`
     * （主仓已无独立 Transform 对象，这些数据直接挂在 Object3D 上）。
     */
    function installTransformMirror(): void
    {
        // @过渡 effect：数据 → 数据同步（Transform 组件已并入 Object3D，语义不变）
        effect(() =>
        {
            const entity = logic.entity;
            const rotation = r_data.rotation;
            const rotationChanged = takeChange('data.rotation', rotation ?? null);
            if (!entity || rotation === undefined || !rotationChanged) return;

            // 直接读写宿主对象的数据（与 Object3DLogic.rotation 同一数据源）：
            // 不用 `logic(entity)`——组件初始化 effect 期间宿主 logic 仍在构造中。
            const r_entity = reactive(entity);
            const transformRotation = r_entity.rotation ?? { x: 0, y: 0, z: 0 };
            if (transformRotation.z !== rotation)
            {
                r_entity.rotation = { x: transformRotation.x, y: transformRotation.y, z: rotation };
            }
        });

        // @过渡 effect：数据 → 数据同步（方向相反）
        effect(() =>
        {
            const entity = logic.entity;
            if (!entity) return;

            const transformRotation = reactive(entity).rotation ?? { x: 0, y: 0, z: 0 };
            if (!takeChange('entity.rotation', transformRotation.z)) return;

            if ((r_data.rotation ?? 0) !== transformRotation.z)
            {
                r_data.rotation = transformRotation.z;
            }
        });

        // @过渡 effect：数据 → 数据同步（只镜像 x / y，z 保持宿主对象原值，与迁移前一致）
        effect(() =>
        {
            const entity = logic.entity;
            const scale = r_data.scale;
            const scaleChanged = takeChange('data.scale', scale ? [scale.x, scale.y] : null);
            if (!entity || !scale || !scaleChanged) return;

            const r_entity = reactive(entity);
            const transformScale = r_entity.scale ?? { x: 1, y: 1, z: 1 };
            if (transformScale.x !== scale.x || transformScale.y !== scale.y)
            {
                r_entity.scale = { x: scale.x, y: scale.y, z: transformScale.z };
            }
        });

        // @过渡 effect：数据 → 数据同步（方向相反）
        effect(() =>
        {
            const entity = logic.entity;
            if (!entity) return;

            const transformScale = reactive(entity).scale ?? { x: 1, y: 1, z: 1 };
            if (!takeChange('entity.scale', [transformScale.x, transformScale.y])) return;

            const scale = r_data.scale ?? { x: 1, y: 1 };
            if (scale.x !== transformScale.x || scale.y !== transformScale.y)
            {
                r_data.scale = { x: transformScale.x, y: transformScale.y };
            }
        });
    }

    /**
     * 变化驱动的一次同步判定（复刻迁移前 `watcher.bind` 的语义）。
     *
     * @param key 字段标识（数据侧与布局侧用不同前缀，各记一份）
     * @param value 当前值（数值或数值数组，可 JSON 序列化）
     * @returns 相对上次记录**发生变化**时为 `true`；首次见到该 key 时只登记并返回 `false`
     */
    function takeChange(key: string, value: unknown): boolean
    {
        const text = JSON.stringify(value);
        const previous = synced.get(key);
        synced.set(key, text);

        return previous !== undefined && previous !== text;
    }

    return logic;
}

// 注册到统一 logic 分发表
registerLogic('Transform2D', transform2DLogic);

// 登记组件类型（理由见 core/CanvasRenderer.ts）：Transform2D 是 Component3D（进而 Component）的子类型。
registerComponentType('Transform2D', { baseTypes: ['Component3D'] });

/**
 * 取对象（或其所属 Object3D）上的 Transform2D 组件数据。
 *
 * 迁移前 `transform2D` 是挂在 `Object3D.prototype` / `Component.prototype` 上的 getter；
 * 纯数据对象没有原型可挂，运行时给数据对象加属性也不符合主仓范式，故改为独立函数
 * （与 `findObject3DChild` 同形态）。
 *
 * @param target Object3D，或任意挂在 Object3D 上的组件
 * @returns Transform2D 数据；对象上没有该组件时返回 `null`
 */
export function getTransform2D(target: Object3D | Component3D): Transform2D | null
{
    const data = target as unknown as { __type__: string };
    const owner = data.__type__ === 'Object3D'
        ? target as Object3D
        // `logic()` 声明为非空，但未注册的类型运行时会返回 null / 构造中占位对象，故按可能取不到处理
        : getLogic(data)?.entity as Object3D | null;

    if (!owner) return null;

    return getLogicOrThrow(owner).getComponent<Transform2D>('Transform2D') ?? null;
}