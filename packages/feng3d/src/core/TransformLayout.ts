import { Vector3Like } from '@feng3d/math';
import { Component3D, Component3DLogic, createComponentLogicBase } from '../component/Component';
import { registerLogic, logicOrThrow as getLogicOrThrow, batchRun, effect, reactive, type Effect } from '@feng3d/reactivity';
import { ticker } from '../utils/Ticker';
import { Object3D } from './Object3D';

/** 父级暂缺时最多补排的帧数；超过后等待下一次显式失效，避免永久逐帧调度。 */
const MAX_LAYOUT_RETRIES = 3;

declare module '../component/Component'
{
    export interface ComponentMap
    {
        TransformLayout: TransformLayout;
    }
}

/**
 * TransformLayout（纯数据接口）。
 *
 * 七个布局字段声明为 {@link Vector3Like}（只需 `x/y/z` 的纯数据形状），
 * 字面量 `{ x, y, z }` 可直接声明，Vector3 实例同样满足。
 */
export interface TransformLayout extends Component3D
{
    readonly __type__: 'TransformLayout';
    readonly position: Vector3Like;
    readonly size: Vector3Like;
    readonly leftTop: Vector3Like;
    readonly rightBottom: Vector3Like;
    readonly anchorMin: Vector3Like;
    readonly anchorMax: Vector3Like;
    readonly pivot: Vector3Like;
}

declare module '@feng3d/reactivity'
{
    interface LogicMap
    {
        TransformLayout: TransformLayoutLogic;
    }
}

/**
 * TransformLayout 逻辑处理接口。
 *
 * 通过 effect 监听 position/size/anchor/pivot/leftTop/rightBottom 变化，
 * 失效布局并在下一帧重新计算（updateLayout），将结果写入 object3D.position。
 */
export interface TransformLayoutLogic extends Component3DLogic
{
    /** 触发布局重算 */
    invalidateLayout(): void;
}

/**
 * 工厂函数：TransformLayoutLogic 的唯一创建入口（registerLogic 注册它）。
 *
 * 自身状态（布局代理 / 失效标志 / init 去重标志）全部为闭包内变量；
 * 重算逻辑是闭包内的 `updateLayout`，覆写 init / beforeRender / dispose 并新增 invalidateLayout。
 *
 * @param data 组件数据（raw）
 */
export function transformLayoutLogic(data: TransformLayout): TransformLayoutLogic
{
    const { state, members } = createComponentLogicBase(data);

    /** 布局数据（响应式代理，字段缺失时由访问器提供默认值） */
    const r_layout = reactive(data);
    /**
     * 布局是否需要重算。
     *
     * 初始为 false；`init()` 会显式调用一次 `invalidateLayout()`，三个布局 effect 的首跑
     * 也会把失效合并到同一帧。初始化路径不能依赖 effect 首跑来启动布局。
     */
    let layoutInvalid = false;
    /** 是否已安排下一帧重算（避免每次失效都注册一个新的包装闭包） */
    let layoutScheduled = false;
    /** 父级暂缺时的已重试帧数 */
    let layoutRetries = 0;
    /** init 去重标志 */
    let inited = false;
    /** 是否已释放；释放后不再注册帧回调或响应 effect */
    let disposed = false;
    /** 布局 effect，释放时统一停止 */
    const layoutEffects: Effect[] = [];

    const logic: TransformLayoutLogic = {
        get component() { return members.component; },
        get entity() { return state.entity as Object3D | null; },
        /** 触发布局重算 */
        invalidateLayout()
        {
            if (disposed) return;
            layoutRetries = 0;
            layoutInvalid = true;
            scheduleLayout();
        },
        init(object3D)
        {
            members.init(object3D);
            if (inited) return;
            inited = true;
            logic.invalidateLayout();

            // @过渡 effect：布局结果可 computed 化（随 TransformLayout 重构迁移）
            // effect 监听 position/anchor 变化
            layoutEffects.push(effect(() =>
            {
                const p = r_layout.position ?? { x: 0, y: 0, z: 0 }; p.x; p.y; p.z;
                const am = r_layout.anchorMin ?? { x: 0.5, y: 0.5, z: 0.5 }; am.x; am.y; am.z;
                const ax = r_layout.anchorMax ?? { x: 0.5, y: 0.5, z: 0.5 }; ax.x; ax.y; ax.z;
                logic.invalidateLayout();
            }));

            // @过渡 effect：布局结果可 computed 化（随 TransformLayout 重构迁移）
            // effect 监听 leftTop/rightBottom/size 变化
            layoutEffects.push(effect(() =>
            {
                const lt = r_layout.leftTop ?? { x: 0, y: 0, z: 0 }; lt.x; lt.y; lt.z;
                const rb = r_layout.rightBottom ?? { x: 0, y: 0, z: 0 }; rb.x; rb.y; rb.z;
                const s = r_layout.size ?? { x: 1, y: 1, z: 1 }; s.x; s.y; s.z;
                logic.invalidateLayout();
            }));

            // @过渡 effect：布局结果可 computed 化（随 TransformLayout 重构迁移）
            // effect 监听 pivot 变化
            layoutEffects.push(effect(() =>
            {
                const pv = r_layout.pivot ?? { x: 0.5, y: 0.5, z: 0.5 }; pv.x; pv.y; pv.z;
                logic.invalidateLayout();
            }));
        },
        beforeRender(_renderObject) { /* u_rect uniform 待通过 bindingResources 注入 */ },
        get isLoaded() { return members.isLoaded; },
        dispose()
        {
            if (disposed) return;
            disposed = true;
            layoutInvalid = false;
            layoutScheduled = false;
            ticker.offframe(updateLayout, undefined);
            layoutEffects.forEach((layoutEffect) => layoutEffect.stop());
            layoutEffects.length = 0;
            // 基座当前为空实现，仍按组合约定调用，保持与其它组件工厂一致的释放链。
            members.dispose();
        },
    };

    /** 安排下一帧重算；重复失效合并为一次，回调引用稳定以便 dispose 摘除 */
    function scheduleLayout(): void
    {
        if (disposed || layoutScheduled) return;
        layoutScheduled = true;
        ticker.nextframe(updateLayout, undefined);
    }

    /** updateLayout：依据 position/size/anchor/pivot/leftTop/rightBottom 计算并写入 object3D.position */
    function updateLayout(): void
    {
        layoutScheduled = false;
        if (disposed || !layoutInvalid) return;

        const position = () => r_layout.position ?? { x: 0, y: 0, z: 0 };
        const size = () => r_layout.size ?? { x: 1, y: 1, z: 1 };
        const leftTop = () => r_layout.leftTop ?? { x: 0, y: 0, z: 0 };
        const rightBottom = () => r_layout.rightBottom ?? { x: 0, y: 0, z: 0 };
        const anchorMin = () => r_layout.anchorMin ?? { x: 0.5, y: 0.5, z: 0.5 };
        const anchorMax = () => r_layout.anchorMax ?? { x: 0.5, y: 0.5, z: 0.5 };
        const pivot = () => r_layout.pivot ?? { x: 0.5, y: 0.5, z: 0.5 };

        const parent = state.entity && getLogicOrThrow(state.entity as Object3D).parent as Object3D | null;
        if (!parent)
        {
            retryMissingParent();
            return;
        }
        const transformLayout = parent.components?.find(c => c.__type__ === 'TransformLayout') as TransformLayout;
        if (!transformLayout)
        {
            retryMissingParent();
            return;
        }
        layoutRetries = 0;

        // 中心点基于anchorMin的坐标（accessor 读取，建立响应式依赖）
        // 阶段 C 收尾：`Vector3Like` 统一为只读后，这里改为**显式浅拷贝出可写副本**
        // （与下面 `_anchorMin` / `_anchorMax` / `_pivot` 同一套路）。顺带修掉了原实现
        // 「就地改响应式数据对象分量」的隐患——原先 `_position.x = ...` 会直接写进 `r_layout.position`。
        const _position = { ...position() };
        // 尺寸
        const _size = { ...size() };
        const _leftTop = { ...leftTop() };
        const _rightBottom = { ...rightBottom() };

        // 最小锚点（字段已放宽为 Vector3Like，没有 clone()：显式浅拷贝出可写副本）
        const _anchorMin = { ...anchorMin() };
        // 最大锚点
        const _anchorMax = { ...anchorMax() };
        const _pivot = { ...pivot() };

        // 父对象显示区域宽高
        const parentSize = transformLayout.size;
        const parentPivot = transformLayout.pivot;
        // 锚点在父Transform2D中锚定的 leftRightTopBottom 位置。
        const anchorLeftTop = {
            x: _anchorMin.x * parentSize.x - parentPivot.x * parentSize.x,
            y: _anchorMin.y * parentSize.y - parentPivot.y * parentSize.y,
            z: _anchorMin.z * parentSize.z - parentPivot.z * parentSize.z,
        };
        const anchorRightBottom = {
            x: _anchorMax.x * parentSize.x - parentPivot.x * parentSize.x,
            y: _anchorMax.y * parentSize.y - parentPivot.y * parentSize.y,
            z: _anchorMax.z * parentSize.z - parentPivot.z * parentSize.z,
        };

        if (_anchorMin.x === _anchorMax.x)
        {
            _leftTop.x = (-_pivot.x * _size.x + _position.x) - anchorLeftTop.x;
            _rightBottom.x = anchorRightBottom.x - (_size.x - _pivot.x * _size.x + _position.x);
        }
        else
        {
            _size.x = (anchorRightBottom.x - _rightBottom.x) - (anchorLeftTop.x + _leftTop.x);
            _position.x = _leftTop.x + _pivot.x * _size.x;
        }

        if (_anchorMin.y === _anchorMax.y)
        {
            _leftTop.y = (-_pivot.y * _size.y + _position.y) - anchorLeftTop.y;
            _rightBottom.y = anchorRightBottom.y - (_size.y - _pivot.y * _size.y + _position.y);
        }
        else
        {
            _size.y = (anchorRightBottom.y - _rightBottom.y) - (anchorLeftTop.y + _leftTop.y);
            _position.y = _leftTop.y + _pivot.y * _size.y;
        }

        if (_anchorMin.z === _anchorMax.z)
        {
            _leftTop.z = (-_pivot.z * _size.z + _position.z) - anchorLeftTop.z;
            _rightBottom.z = anchorRightBottom.z - (_size.z - _pivot.z * _size.z + _position.z);
        }
        else
        {
            _size.z = (anchorRightBottom.z - _rightBottom.z) - (anchorLeftTop.z + _leftTop.z);
            _position.z = _leftTop.z + _pivot.z * _size.z;
        }

        // 整体写回 raw.position（缺失字段时整体赋值，避免子字段修改崩溃）
        batchRun(() =>
        {
            reactive(state.entity as Object3D).position = {
                x: anchorLeftTop.x + _position.x,
                y: anchorLeftTop.y + _position.y,
                z: anchorLeftTop.z + _position.z,
            };
        });
        //
        layoutInvalid = false;
    }

    /**
     * 父级暂缺时有限重试，覆盖“先初始化、后挂到父级”的常见时序。
     *
     * 对象始终不挂父级时不能永久逐帧调度；达到上限后保留失效状态，等待下一次
     * `invalidateLayout()`。长期不用的布局对象仍必须正常 `dispose()`。
     */
    function retryMissingParent(): void
    {
        if (layoutRetries >= MAX_LAYOUT_RETRIES)
        {
            layoutInvalid = false;
            return;
        }
        layoutRetries++;
        scheduleLayout();
    }

    return logic;
}

// 注册到 logic 分发表
registerLogic('TransformLayout', transformLayoutLogic);
