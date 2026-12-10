/**
 * `<feng3d-viewer>` 的属性解析（issue #125）。
 *
 * 解析逻辑与 DOM 解耦：只依赖 {@link ViewerAttributesLike}（一个 `getAttribute`），
 * 这样 Node 环境下的单元测试可以直接用假元素验证「默认值 / 合法值 / 非法值回退」，
 * 不需要 jsdom。
 */

/** 默认画布宽度（CSS 像素，与 `<model-viewer>` 的默认尺寸一致） */
export const FENG3D_VIEWER_DEFAULT_WIDTH = 300;

/** 默认画布高度（CSS 像素，与 `<model-viewer>` 的默认尺寸一致） */
export const FENG3D_VIEWER_DEFAULT_HEIGHT = 300;

/**
 * 解析后的查看器选项。
 *
 * 字段全部只读：属性只在元素生命周期内被解析成这份快照，运行期更新走
 * `attributeChangedCallback` 重新解析。
 */
export interface Feng3dViewerOptions
{
    /** 场景 / 模型地址；空字符串或未设置时为 `null` */
    readonly src: string | null;
    /** 画布 CSS 宽度（像素，正数） */
    readonly width: number;
    /** 画布 CSS 高度（像素，正数） */
    readonly height: number;
    /** 是否自动绕 Y 轴旋转 */
    readonly autoRotate: boolean;
}

/**
 * 读取属性的最小接口。
 *
 * `Element` 满足它；测试里的假对象也满足它（见 `packages/addons/test/feng3dViewer.spec.ts`）。
 */
export interface ViewerAttributesLike
{
    getAttribute(name: string): string | null;
}

/**
 * 从元素属性解析查看器选项。
 *
 * 取值规则：
 * - `src`：去首尾空白，空串视为未设置；
 * - `width` / `height`：`parseFloat` 解析（兼容 `"320"` 与 `"320px"`），
 *   非有限数或 `<= 0` 时回退默认值；
 * - `auto-rotate`：布尔属性。**存在且不为 `false` / `0` / `off` / `no`**
 *   即为 `true`（与 HTML 布尔属性「存在即真」一致，同时容忍显式写 `"false"`）。
 *
 * @param attributes 元素（或任何提供 `getAttribute` 的对象）
 */
export function parseViewerOptions(attributes: ViewerAttributesLike): Feng3dViewerOptions
{
    return {
        src: normalizeSrc(attributes.getAttribute('src')),
        width: parseSize(attributes.getAttribute('width'), FENG3D_VIEWER_DEFAULT_WIDTH),
        height: parseSize(attributes.getAttribute('height'), FENG3D_VIEWER_DEFAULT_HEIGHT),
        autoRotate: parseBooleanAttribute(attributes.getAttribute('auto-rotate')),
    };
}

/** 去空白；空串 → `null` */
function normalizeSrc(value: string | null): string | null
{
    if (value === null) return null;

    const trimmed = value.trim();

    return trimmed.length > 0 ? trimmed : null;
}

/** 解析尺寸；非法值回退默认值 */
function parseSize(value: string | null, fallback: number): number
{
    if (value === null) return fallback;

    const parsed = Number.parseFloat(value);

    return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

/** 解析布尔属性（存在即真，显式假值除外） */
function parseBooleanAttribute(value: string | null): boolean
{
    if (value === null) return false;

    const normalized = value.trim().toLowerCase();

    return !['false', '0', 'off', 'no'].includes(normalized);
}
