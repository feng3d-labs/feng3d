/**
 * ObjectView 设置模式：用户可调的变换控件幅度（issue #120）。
 *
 * ## 为什么需要这一层
 *
 * 属性面板的变换控件默认步长是 0.001，旋转单位又是**弧度**——拖一次只动 0.057°，
 * 这就是 issue #120 说的"调整旋转控件的幅度太小，调整很费劲"。人工配置
 * （`objectViewSchema.ts`）已经把默认值改到 0.01 / 0.1，但它是**写死的**：不同项目、
 * 不同操作习惯想要的幅度不一样，用户需要能自己调。
 *
 * ## 覆盖优先级（`extends` 合并）
 *
 * 每一项的有效步长按下面的顺序取第一个**合法**值：
 *
 * ```
 * 用户设置  >  schema 配置值（objectViewSchema.ts）  >  控件默认值（0.001）
 * ```
 *
 * 实现就是对象展开（`{ ...默认, ...schema, ...用户 }`）：后写覆盖先写，等价于让用户设置
 * "extends" 掉下层的默认值。`extends` 在 TypeScript 里既可以是接口继承（本文件的
 * {@link ObjectViewSettings}），也可以是这种逐字段的展开合并——这里两者都用上，
 * 与 issue 的「使用 extends 处理继承」对应。
 *
 * ## 持久化与校验
 *
 * 设置存 `localStorage`（编辑器已有机制，主题 / 语言都这么做），key 见
 * {@link OBJECT_VIEW_SETTINGS_STORAGE_KEY}。读回来的值一律经过
 * {@link normalizeObjectViewSettings}：未知字段丢弃，非正数 / 超上限 / NaN 视为非法，
 * 直接回退到下一优先级，而不是把 `NaN` 写进控件（那会让控件直接失效）。
 */
import type { ObjectViewConfigMap } from 'feng3d';

/** 变换三件套的字段名（与 `objectViewSchema.ts` 的 `Object3D.attributes` 一致） */
export type TransformField = 'position' | 'rotation' | 'scale';

/** 变换字段的合法取值，UI 与校验共用 */
export const TRANSFORM_FIELDS: readonly TransformField[] = ['position', 'rotation', 'scale'];

/** 设置持久化的 localStorage key */
export const OBJECT_VIEW_SETTINGS_STORAGE_KEY = 'feng3d-editor.object-view-settings';

/** 控件自身在没有任何配置时的默认步长（与 `registerComponents.ts` 的缺省值一致） */
export const DEFAULT_STEP = 0.001;
/** 控件自身在没有任何配置时的默认上下键步长 */
export const DEFAULT_STEP_DOWNUP = 0.001;
/** 用户可设置的下限：再小拖一格在浮点精度里已经看不出来 */
export const MIN_STEP = 0.0001;
/** 用户可设置的上限：避免一格拖飞整个场景 */
export const MAX_STEP = 100;

/** 单个字段的用户步长设置（只暴露 `step`，上下键沿用 schema 配置） */
export interface TransformStepSettings
{
    position?: number;
    rotation?: number;
    scale?: number;
}

/**
 * 用户可持久化的 ObjectView 设置。
 *
 * 用接口继承表达"哪些字段可扩展"：以后新增设置项（例如吸附、坐标系）加在这里，
 * 序列化 / 校验 / 设置面板一处改完，不必再造一套存储。
 */
export interface ObjectViewSettings
{
    /** 变换控件幅度：字段 → 步长 */
    transformStep: TransformStepSettings;
}

/** 默认设置：没有任何用户覆盖 */
export const DEFAULT_OBJECT_VIEW_SETTINGS: Readonly<ObjectViewSettings> = Object.freeze({
    transformStep: {},
});

/** 控件参数里与本设置相关的两项（其余由 schema 管，不在这里重复） */
export interface StepParams
{
    step: number;
    stepDownup: number;
}

/** 最小可用的 storage 接口（便于测试注入内存实现，也兼容没有 `localStorage` 的环境） */
export interface KeyValueStorage
{
    getItem(key: string): string | null;
    setItem(key: string, value: string): void;
}

/**
 * 把用户输入的步长收敛成合法值。
 *
 * 合法判据：有限数值、`MIN_STEP <= value <= MAX_STEP`。其余一律返回 `undefined`，
 * 由 {@link resolveStepParams} 回退到 schema / 默认值。
 *
 * @param value 待校验的值（从 localStorage 或输入框来，类型不可信）
 * @returns 合法步长，或 `undefined`（非法）
 */
export function normalizeStepValue(value: unknown): number | undefined
{
    if (typeof value !== 'number' || !Number.isFinite(value)) return undefined;
    if (value < MIN_STEP || value > MAX_STEP) return undefined;

    return value;
}

/**
 * 把任意来源的设置对象收敛成 {@link ObjectViewSettings}。
 *
 * 只保留已知字段、只保留合法步长；结构不对时返回默认设置。读损坏的 JSON 由
 * {@link loadObjectViewSettings} 负责，这里只处理已经解析出来的值。
 *
 * @param raw 反序列化后的原始值
 */
export function normalizeObjectViewSettings(raw: unknown): ObjectViewSettings
{
    const result: ObjectViewSettings = { transformStep: {} };
    if (!raw || typeof raw !== 'object') return result;

    const rawTransform = (raw as { transformStep?: unknown }).transformStep;
    if (!rawTransform || typeof rawTransform !== 'object') return result;

    const rawRecord = rawTransform as Record<string, unknown>;
    for (const field of TRANSFORM_FIELDS)
    {
        const step = normalizeStepValue(rawRecord[field]);
        if (step !== undefined) result.transformStep[field] = step;
    }

    return result;
}

/**
 * 取默认 storage。
 *
 * 单测/Node 环境没有 `localStorage`（或浏览器禁用），此时返回 `undefined`，
 * 读写都静默退回默认值——设置失效不应把编辑器打挂。
 */
function defaultStorage(): KeyValueStorage | undefined
{
    try
    {
        return typeof localStorage === 'undefined' ? undefined : localStorage;
    }
    catch
    {
        return undefined;
    }
}

/**
 * 从存储读取设置；不存在、JSON 损坏或结构非法时返回默认设置。
 *
 * @param storage 可注入的存储（测试用），缺省为 `localStorage`
 */
export function loadObjectViewSettings(storage = defaultStorage()): ObjectViewSettings
{
    if (!storage) return normalizeObjectViewSettings(undefined);

    try
    {
        const text = storage.getItem(OBJECT_VIEW_SETTINGS_STORAGE_KEY);
        if (!text) return normalizeObjectViewSettings(undefined);

        return normalizeObjectViewSettings(JSON.parse(text));
    }
    catch
    {
        return normalizeObjectViewSettings(undefined);
    }
}

/**
 * 规范化并写入设置，返回**实际生效**的对象（调用方应回读它，而不是假定输入合法）。
 *
 * @param settings 待保存设置
 * @param storage 可注入的存储（测试用），缺省为 `localStorage`
 */
export function saveObjectViewSettings(settings: unknown, storage = defaultStorage()): ObjectViewSettings
{
    const normalized = normalizeObjectViewSettings(settings);

    try
    {
        storage?.setItem(OBJECT_VIEW_SETTINGS_STORAGE_KEY, JSON.stringify(normalized));
    }
    catch
    {
        // 存储不可写（隐私模式 / 配额满）不应影响本次会话的覆盖值
    }

    return normalized;
}

/** 清掉用户设置，恢复 schema 配置值（设置面板的「恢复默认」） */
export function resetObjectViewSettings(storage = defaultStorage()): ObjectViewSettings
{
    return saveObjectViewSettings(DEFAULT_OBJECT_VIEW_SETTINGS, storage);
}

/** `{ step?, stepDownup? }` 里只取合法的两项，非法项忽略：靠上层优先级兜底 */
function sanitizeStepParams(param: { step?: unknown; stepDownup?: unknown } | undefined): Partial<StepParams>
{
    const result: Partial<StepParams> = {};
    if (!param) return result;

    const step = normalizeStepValue(param.step);
    if (step !== undefined) result.step = step;

    const stepDownup = normalizeStepValue(param.stepDownup);
    if (stepDownup !== undefined) result.stepDownup = stepDownup;

    return result;
}

/**
 * 合并三个来源，得到控件最终使用的步长。
 *
 * 覆盖优先级：**用户设置 > schema 配置值 > 控件默认值**。
 * `stepDownup` 不在用户设置里，仍按 schema > 默认值。
 *
 * @param schemaParam schema 配置里的 `componentParam`（`objectViewSchema.ts` 中写死的值）
 * @param userStep 用户为该字段设置的步长（可能未设置或非法）
 * @returns 最终 `{ step, stepDownup }`
 */
export function resolveStepParams(
    schemaParam: { step?: unknown; stepDownup?: unknown } | undefined,
    userStep: unknown,
): StepParams
{
    const base: StepParams = { step: DEFAULT_STEP, stepDownup: DEFAULT_STEP_DOWNUP };
    const fromSchema = sanitizeStepParams(schemaParam);
    const user = normalizeStepValue(userStep);

    return {
        ...base,
        ...fromSchema,
        // 用户设置最后展开：有合法值才覆盖，没有就让 schema / 默认值继续生效
        ...(user !== undefined ? { step: user } : {}),
    };
}

/**
 * 判断一个属性视图信息是否属于 `Object3D` 的变换字段。
 *
 * 只对 `Object3D` 的 `position` / `rotation` / `scale` 生效：其它类型也可能有叫
 * `position` 的字段，不能按名字一刀切。
 *
 * @param owner 属性所属对象
 * @param name 字段名
 */
export function isObject3DTransformField(owner: unknown, name: string): boolean
{
    if (!owner || typeof owner !== 'object') return false;
    const typeName = (owner as { __type__?: unknown }).__type__;
    if (typeName !== 'Object3D') return false;

    return (TRANSFORM_FIELDS as readonly string[]).includes(name);
}

/**
 * 从用户设置里取某变换字段的步长（未设置时为 `undefined`）。
 *
 * @param settings 用户设置
 * @param field 变换字段
 */
export function getUserTransformStep(settings: ObjectViewSettings, field: TransformField): number | undefined
{
    return settings.transformStep[field];
}

/**
 * 把用户设置应用到 schema 配置（用于调试 / 测试断言，运行时不改写全局配置）。
 *
 * 运行时由 `registerComponents.ts` 在创建控件时调用 {@link resolveStepParams}，
 * 这样设置一改、面板重建即可生效，不需要改动 `objectview` 单例里的配置对象。
 *
 * @param config 人工配置表
 * @param settings 用户设置
 */
export function applyObjectViewSettingsToConfig(
    config: ObjectViewConfigMap,
    settings: ObjectViewSettings,
): ObjectViewConfigMap
{
    const attributes = config.Object3D?.attributes;
    if (!attributes) return config;

    for (const field of TRANSFORM_FIELDS)
    {
        const attribute = attributes[field];
        if (!attribute) continue;

        const schemaParam = attribute.componentParam as { step?: unknown; stepDownup?: unknown } | undefined;
        attribute.componentParam = {
            ...schemaParam,
            ...resolveStepParams(schemaParam, getUserTransformStep(settings, field)),
        };
    }

    return config;
}
