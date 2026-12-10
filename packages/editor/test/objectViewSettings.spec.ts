import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
    applyObjectViewSettingsToConfig,
    DEFAULT_STEP,
    DEFAULT_STEP_DOWNUP,
    isObject3DTransformField,
    loadObjectViewSettings,
    MAX_STEP,
    MIN_STEP,
    normalizeObjectViewSettings,
    normalizeStepValue,
    OBJECT_VIEW_SETTINGS_STORAGE_KEY,
    resolveStepParams,
    saveObjectViewSettings,
    type KeyValueStorage,
} from '../src/configs/objectViewSettings';
import { OBJECT_VIEW_CONFIG } from '../src/configs/objectViewSchema';

/** 内存 storage：测试不依赖 jsdom / 浏览器 localStorage */
function createMemoryStorage(initial: Record<string, string> = {}): KeyValueStorage & { data: Record<string, string> }
{
    const data = { ...initial };

    return {
        data,
        getItem: (key) => (key in data ? data[key] : null),
        setItem: (key, value) => { data[key] = value; },
    };
}

describe('ObjectView 设置：数值校验', () =>
{
    it('接受正数范围内的合法步长', () =>
    {
        expect(normalizeStepValue(0.05)).toBe(0.05);
        expect(normalizeStepValue(MIN_STEP)).toBe(MIN_STEP);
        expect(normalizeStepValue(MAX_STEP)).toBe(MAX_STEP);
    });

    it('非法值（0、负数、NaN、超过上限、非数值）一律返回 undefined', () =>
    {
        expect(normalizeStepValue(0)).toBeUndefined();
        expect(normalizeStepValue(-1)).toBeUndefined();
        expect(normalizeStepValue(Number.NaN)).toBeUndefined();
        expect(normalizeStepValue(Number.POSITIVE_INFINITY)).toBeUndefined();
        expect(normalizeStepValue(MAX_STEP + 1)).toBeUndefined();
        expect(normalizeStepValue(MIN_STEP / 10)).toBeUndefined();
        expect(normalizeStepValue('0.1')).toBeUndefined();
        expect(normalizeStepValue(null)).toBeUndefined();
    });
});

describe('ObjectView 设置：持久化', () =>
{
    it('保存后能原样读回合法字段', () =>
    {
        const storage = createMemoryStorage();
        saveObjectViewSettings({ transformStep: { position: 1, rotation: 0.05, scale: 0.2 } }, storage);

        expect(storage.data[OBJECT_VIEW_SETTINGS_STORAGE_KEY]).toBeTruthy();
        expect(loadObjectViewSettings(storage)).toEqual({
            transformStep: { position: 1, rotation: 0.05, scale: 0.2 },
        });
    });

    it('非法值在保存与读取时都被丢弃，回退到默认（未设置）', () =>
    {
        const storage = createMemoryStorage();
        saveObjectViewSettings({ transformStep: { position: 0, rotation: -2, scale: MAX_STEP + 1 } }, storage);

        expect(loadObjectViewSettings(storage)).toEqual({ transformStep: {} });
    });

    it('未知字段被过滤，JSON 损坏或存储为空时返回默认设置', () =>
    {
        const storage = createMemoryStorage({
            [OBJECT_VIEW_SETTINGS_STORAGE_KEY]: JSON.stringify({
                transformStep: { rotation: 0.3, bogus: 5 },
                anotherSetting: true,
            }),
        });
        expect(loadObjectViewSettings(storage)).toEqual({ transformStep: { rotation: 0.3 } });

        storage.data[OBJECT_VIEW_SETTINGS_STORAGE_KEY] = '{not json';
        expect(loadObjectViewSettings(storage)).toEqual({ transformStep: {} });
        expect(loadObjectViewSettings(createMemoryStorage())).toEqual({ transformStep: {} });
    });

    it('没有 localStorage 时不抛异常', () =>
    {
        expect(loadObjectViewSettings(undefined)).toEqual({ transformStep: {} });
    });
});

describe('ObjectView 设置：覆盖优先级（用户 > schema > 默认）', () =>
{
    const schema = { step: 0.01, stepDownup: 0.1 };

    it('用户设置优先于 schema 值', () =>
    {
        expect(resolveStepParams(schema, 0.5)).toEqual({ step: 0.5, stepDownup: 0.1 });
    });

    it('未设置或非法时回退到 schema 值', () =>
    {
        expect(resolveStepParams(schema, undefined)).toEqual({ step: 0.01, stepDownup: 0.1 });
        expect(resolveStepParams(schema, 0)).toEqual({ step: 0.01, stepDownup: 0.1 });
        expect(resolveStepParams(schema, -1)).toEqual({ step: 0.01, stepDownup: 0.1 });
    });

    it('schema 也没有时回退到控件默认值', () =>
    {
        expect(resolveStepParams(undefined, undefined)).toEqual({
            step: DEFAULT_STEP,
            stepDownup: DEFAULT_STEP_DOWNUP,
        });
        expect(resolveStepParams({ step: Number.NaN }, undefined)).toEqual({
            step: DEFAULT_STEP,
            stepDownup: DEFAULT_STEP_DOWNUP,
        });
    });
});

describe('ObjectView 设置：只作用于 Object3D 的变换字段', () =>
{
    it('识别 Object3D 的 position / rotation / scale', () =>
    {
        expect(isObject3DTransformField({ __type__: 'Object3D' }, 'position')).toBe(true);
        expect(isObject3DTransformField({ __type__: 'Object3D' }, 'rotation')).toBe(true);
        expect(isObject3DTransformField({ __type__: 'Object3D' }, 'scale')).toBe(true);
    });

    it('其它类型或其它字段不受影响', () =>
    {
        expect(isObject3DTransformField({ __type__: 'MeshRenderer' }, 'position')).toBe(false);
        expect(isObject3DTransformField({ __type__: 'Object3D' }, 'name')).toBe(false);
        expect(isObject3DTransformField(null, 'position')).toBe(false);
    });
});

describe('ObjectView 设置：控件 step 实际变化', () =>
{
    it('应用设置后，Object3D 变换配置的 componentParam 使用用户步长', () =>
    {
        // 深拷贝后再改：不污染其它测试共享的 OBJECT_VIEW_CONFIG
        const config = JSON.parse(JSON.stringify(OBJECT_VIEW_CONFIG));
        const before = config.Object3D.attributes.rotation.componentParam;

        applyObjectViewSettingsToConfig(config, { transformStep: { rotation: 0.2, position: 2 } });

        expect(config.Object3D.attributes.rotation.componentParam.step).toBe(0.2);
        // stepDownup 不由本设置覆盖，仍沿用 schema 值
        expect(config.Object3D.attributes.rotation.componentParam.stepDownup).toBe(before.stepDownup);
        expect(config.Object3D.attributes.position.componentParam.step).toBe(2);
        // 未设置的字段保持 schema 值
        const scaleParam = OBJECT_VIEW_CONFIG.Object3D.attributes!.scale.componentParam as { step: number };
        expect(config.Object3D.attributes.scale.componentParam.step).toBe(scaleParam.step);
    });

    it('normalizeObjectViewSettings 丢弃未知/非法字段', () =>
    {
        expect(normalizeObjectViewSettings({ transformStep: { rotation: 'x', scale: 3, extra: 9 } }))
            .toEqual({ transformStep: { scale: 3 } });
    });
});

describe('ObjectView 设置：设置面板入口', () =>
{
    it('SettingsDialog 含 ObjectView 设置区与三个字段输入', () =>
    {
        const source = readFileSync(new URL('../src/vue-app/components/SettingsDialog.vue', import.meta.url), 'utf8');

        expect(source).toContain('settings.objectView');
        expect(source).toContain('objectview-step-position');
        expect(source).toContain('objectview-step-rotation');
        expect(source).toContain('objectview-step-scale');
        expect(source).toContain('objectview-reset');
        expect(source).toContain('saveObjectViewSettings');
    });
});
