import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { quitIfWebGPUNotAvailable } from '../src/utils/quitIfWebGPUNotAvailable';

/** Node 环境没有 navigator.gpu；被测代码用它区分「浏览器不支持」与「拿不到 adapter」。 */
beforeEach(() =>
{
    vi.stubGlobal('navigator', { gpu: {} });
});

afterEach(() =>
{
    vi.unstubAllGlobals();
});

/**
 * `quitIfWebGPUNotAvailable` 只负责「初始化拿不到设备」这一条失败路径（issue #154）。
 *
 * 历史实现顺手给 `device.lost` / `device.onuncapturederror` 挂了会抛异常的回调，
 * 于是设备丢失后的每个未捕获错误都变成一个 uncaught 异常（`[pageerror]` 风暴），
 * 丢失事件本身也变成 unhandled rejection。设备级监听现在由 `WebGPU` 统一负责，
 * 这里不允许再挂任何东西——否则又会变成两份处理、一份在抛错。
 */
describe('webgpu/quitIfWebGPUNotAvailable（issue #154）', () =>
{
    it('拿到设备时不再挂 lost / uncapturederror 监听', () =>
    {
        let lostAccessed = false;
        let onUncapturedErrorSet = false;

        const device = new Proxy({} as GPUDevice, {
            get(target, key)
            {
                if (key === 'lost')
                {
                    lostAccessed = true;
                    throw new Error('不应读取 device.lost');
                }

                return Reflect.get(target, key);
            },
            set(target, key, value)
            {
                if (key === 'onuncapturederror')
                {
                    onUncapturedErrorSet = true;
                }

                return Reflect.set(target, key, value);
            },
        });

        expect(() => quitIfWebGPUNotAvailable({} as GPUAdapter, device)).not.toThrow();
        expect(lostAccessed).toBe(false);
        expect(onUncapturedErrorSet).toBe(false);
    });

    it('拿不到设备时如实抛错（初始化失败路径保留）', () =>
    {
        expect(() => quitIfWebGPUNotAvailable(null, null)).toThrow('requestAdapter returned null');
    });

    it('有 adapter 但拿不到 device 时也抛错', () =>
    {
        expect(() => quitIfWebGPUNotAvailable({} as GPUAdapter, null)).toThrow('Unable to get a device');
    });

    it('不产生未处理的 rejection：成功路径不注册任何 Promise 回调', async () =>
    {
        const device = { lost: Promise.resolve({ reason: 'destroyed', message: '' }) } as unknown as GPUDevice;
        const unhandled = vi.fn();

        process.on('unhandledRejection', unhandled);
        quitIfWebGPUNotAvailable({} as GPUAdapter, device);
        await new Promise((resolve) => setTimeout(resolve, 0));
        process.off('unhandledRejection', unhandled);

        expect(unhandled).not.toHaveBeenCalled();
    });
});
