import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { WebGPU } from '../src/WebGPU';

/**
 * `WebGPU.init()` / 自动重建都通过 `getGPUDevice` 取设备；这里替换成可控的 mock，
 * 以便按需触发 `device.lost`。设备本身只补被测代码真正用到的成员（`lost` /
 * `addEventListener` / `destroy`），不造一个完整的 GPUDevice 替身。
 */
const { getGPUDeviceMock } = vi.hoisted(() => ({
    getGPUDeviceMock: vi.fn(),
}));

vi.mock('../src/utils/getGPUDevice', () => ({
    getGPUDevice: getGPUDeviceMock,
}));

interface MockDevice
{
    device: GPUDevice;
    /** 手动触发设备丢失（`device.lost` 是 Promise，测试里由它 resolve）。 */
    lose: (reason?: GPUDeviceLostReason, message?: string) => void;
    /** 新设备被销毁时记录次数（用于断言重建期间被 destroy() 打断时丢弃了新设备）。 */
    destroy: ReturnType<typeof vi.fn>;
    /** 队列提交调用（用于断言设备不可用期间不再提交）。 */
    queueSubmit: ReturnType<typeof vi.fn>;
    /**
     * 挂载 `lost` 监听的次数（= `device.lost.then` 的调用次数）。
     *
     * 不能用「读取 `lost` 属性的次数」来计数：断言失败时 vitest 会用
     * pretty-format 序列化设备对象、顺手读一次 getter，计数会被污染（CI 实测虚高到 6）。
     */
    readonly lostHandlerCount: number;
}

/**
 * 创建一个可手动丢失的 mock GPUDevice。
 */
function createMockDevice(): MockDevice
{
    let resolveLost!: (info: GPUDeviceLostInfo) => void;

    const lostPromise = new Promise<GPUDeviceLostInfo>((resolve) =>
    {
        resolveLost = resolve;
    });

    // 只有被测代码真正 `device.lost.then(...)` 时才会命中
    const lostThen = vi.fn((onFulfilled: (info: GPUDeviceLostInfo) => unknown) => lostPromise.then(onFulfilled));

    const destroy = vi.fn();
    const queueSubmit = vi.fn();

    const device = {
        addEventListener: vi.fn(),
        destroy,
        queue: { submit: queueSubmit },
        lost: { then: lostThen } as unknown as Promise<GPUDeviceLostInfo>,
    } as unknown as GPUDevice;

    return {
        device,
        destroy,
        queueSubmit,
        lose(reason: GPUDeviceLostReason = 'unknown', message = 'mock device lost')
        {
            resolveLost({ reason, message } as GPUDeviceLostInfo);
        },
        get lostHandlerCount()
        {
            return lostThen.mock.calls.length;
        },
    };
}

describe('WebGPU 设备丢失后的自动重建（issue #154）', () =>
{
    beforeEach(() =>
    {
        // 丢失 / 重建的日志是如实报告，测试里不打印（但要能被断言）
        vi.spyOn(console, 'error').mockImplementation(() =>
        { });
    });

    afterEach(() =>
    {
        vi.restoreAllMocks();
        getGPUDeviceMock.mockReset();
    });

    it('第二次设备丢失也会重建：重建后的新设备重新挂上 lost 监听', async () =>
    {
        const first = createMockDevice();
        const second = createMockDevice();
        const third = createMockDevice();

        getGPUDeviceMock
            .mockResolvedValueOnce(first.device)
            .mockResolvedValueOnce(second.device)
            .mockResolvedValueOnce(third.device);

        const webgpu = new WebGPU();

        await webgpu.init();

        expect(webgpu.device).toBe(first.device);
        expect(second.lostHandlerCount).toBe(0);

        // 第一次丢失 → 自动重建，新设备必须挂上 lost 监听
        first.lose('unknown', '第一次丢失');

        await vi.waitFor(() =>
        {
            expect(webgpu.device).toBe(second.device);
        });
        expect(second.lostHandlerCount).toBe(1);

        // 第二次丢失 → 仍能重建（旧实现只挂一次监听，这里不会发生）
        second.lose('unknown', '第二次丢失');

        await vi.waitFor(() =>
        {
            expect(webgpu.device).toBe(third.device);
        });
        expect(third.lostHandlerCount).toBe(1);
        expect(getGPUDeviceMock).toHaveBeenCalledTimes(3);
    });

    it('同一设备重复 init 不会重复挂载 lost 监听', async () =>
    {
        const first = createMockDevice();
        const second = createMockDevice();

        // 两次 init 都返回同一个设备对象
        getGPUDeviceMock
            .mockResolvedValueOnce(first.device)
            .mockResolvedValueOnce(first.device)
            .mockResolvedValueOnce(second.device);

        const webgpu = new WebGPU();

        await webgpu.init();
        await webgpu.init();

        // 重复初始化同一设备：lost 只挂一次，否则一次丢失会触发多次重建
        expect(first.lostHandlerCount).toBe(1);

        first.lose('unknown', '丢失');

        await vi.waitFor(() =>
        {
            expect(webgpu.device).toBe(second.device);
        });

        // init 两次 + 一次重建
        expect(getGPUDeviceMock).toHaveBeenCalledTimes(3);
    });

    it('reason 为 destroyed（用户主动销毁）时不重建', async () =>
    {
        const first = createMockDevice();

        getGPUDeviceMock.mockResolvedValueOnce(first.device);

        const webgpu = new WebGPU();

        await webgpu.init();

        first.lose('destroyed', 'Device was destroyed.');

        // 给 lost 回调足够的执行机会：不应发生重建
        await Promise.resolve();
        await Promise.resolve();

        expect(getGPUDeviceMock).toHaveBeenCalledTimes(1);
        expect(webgpu.device).toBe(first.device);
    });

    it('WebGPU.destroy() 之后的丢失不再重建（实例已销毁，不复活）', async () =>
    {
        const first = createMockDevice();

        getGPUDeviceMock.mockResolvedValueOnce(first.device);

        const webgpu = new WebGPU();

        await webgpu.init();
        webgpu.destroy();

        first.lose('unknown', '销毁后丢失');

        await Promise.resolve();
        await Promise.resolve();

        expect(getGPUDeviceMock).toHaveBeenCalledTimes(1);
        expect(webgpu.device).toBe(null);
    });

    it('重建期间被 destroy() 打断：丢弃新设备，不让实例复活', async () =>
    {
        const first = createMockDevice();
        const second = createMockDevice();
        let resolveRebuild!: (device: GPUDevice) => void;

        getGPUDeviceMock
            .mockResolvedValueOnce(first.device)
            .mockImplementationOnce(() => new Promise<GPUDevice>((resolve) =>
            {
                resolveRebuild = resolve;
            }));

        const webgpu = new WebGPU();

        await webgpu.init();

        // 丢失后重建卡在 requestDevice 上
        first.lose('unknown', '丢失');

        await vi.waitFor(() =>
        {
            expect(getGPUDeviceMock).toHaveBeenCalledTimes(2);
        });

        // 重建完成前实例被销毁
        webgpu.destroy();
        resolveRebuild(second.device);

        await vi.waitFor(() =>
        {
            expect(second.destroy).toHaveBeenCalledTimes(1);
        });

        expect(webgpu.device).toBe(null);
    });

    it('重建失败只报错、不抛出（不产生 unhandled rejection）', async () =>
    {
        const first = createMockDevice();

        getGPUDeviceMock
            .mockResolvedValueOnce(first.device)
            .mockRejectedValueOnce(new Error('requestDevice failed'));

        const webgpu = new WebGPU();

        await webgpu.init();

        first.lose('unknown', '丢失');

        await vi.waitFor(() =>
        {
            expect(console.error).toHaveBeenCalledWith(
                'WebGPU 设备重建失败：',
                expect.objectContaining({ message: 'requestDevice failed' }),
            );
        });

        // 重建失败后保留原设备引用，等待下一次显式 init
        expect(webgpu.device).toBe(first.device);
    });

    it('短时间连续丢失超过上限后停止自动重建（防重建风暴）', async () =>
    {
        const devices = Array.from({ length: 4 }, () => createMockDevice());

        for (const { device } of devices)
        {
            getGPUDeviceMock.mockResolvedValueOnce(device);
        }

        const webgpu = new WebGPU();

        await webgpu.init();

        // 每次丢失都会重建出下一个设备，直到第 4 个设备丢失时触发上限
        for (let i = 0; i < devices.length - 1; i++)
        {
            devices[i].lose('unknown', `第 ${i + 1} 次丢失`);

            await vi.waitFor(() =>
            {
                expect(webgpu.device).toBe(devices[i + 1].device);
            });
        }

        // 第 4 次丢失：窗口内已重建 3 次，不再重建
        devices[devices.length - 1].lose('unknown', '超过上限的丢失');

        await vi.waitFor(() =>
        {
            expect(console.error).toHaveBeenCalledWith(
                expect.stringContaining('已停止自动重建'),
            );
        });

        // 初次 init 1 次 + 自动重建 3 次
        expect(getGPUDeviceMock).toHaveBeenCalledTimes(4);
        expect(webgpu.device).toBe(devices[devices.length - 1].device);
    });

    it('设备丢失后、重建完成前不再提交（不产生错误风暴）', async () =>
    {
        const first = createMockDevice();
        const second = createMockDevice();
        let resolveRebuild!: (device: GPUDevice) => void;

        getGPUDeviceMock
            .mockResolvedValueOnce(first.device)
            .mockImplementationOnce(() => new Promise<GPUDevice>((resolve) =>
            {
                resolveRebuild = resolve;
            }));

        const webgpu = new WebGPU();

        await webgpu.init();

        // 正常设备可提交（空命令编码器走同一 runSubmit 路径）
        const submit = { commandEncoders: [], version: 1 };

        webgpu.submit(submit);
        expect(first.queueSubmit).toHaveBeenCalledTimes(1);
        expect(webgpu.deviceLost).toBe(false);

        // 版本未变时按需呈现跳过
        webgpu.submit(submit);
        expect(first.queueSubmit).toHaveBeenCalledTimes(1);

        // 丢失后重建卡在 requestDevice：期间不得再碰旧设备的队列
        first.lose('unknown', '设备丢失');

        await vi.waitFor(() =>
        {
            expect(getGPUDeviceMock).toHaveBeenCalledTimes(2);
        });
        expect(webgpu.deviceLost).toBe(true);

        webgpu.submit(submit);
        expect(first.queueSubmit).toHaveBeenCalledTimes(1);

        // 重建完成：换上新设备、恢复提交
        resolveRebuild(second.device);

        await vi.waitFor(() =>
        {
            expect(webgpu.device).toBe(second.device);
        });
        expect(webgpu.deviceLost).toBe(false);

        // 同一 Submit / 同一版本也必须在新设备上重新编码（新设备还没有任何已提交内容）
        webgpu.submit(submit);
        expect(second.queueSubmit).toHaveBeenCalledTimes(1);
    });

    it('提交同步抛错时只记录一次并停用该设备，后续提交不再重复编码', async () =>
    {
        const first = createMockDevice();

        first.queueSubmit.mockImplementation(() =>
        {
            throw new RangeError('createBuffer failed');
        });
        getGPUDeviceMock.mockResolvedValueOnce(first.device);

        const webgpu = new WebGPU();

        await webgpu.init();

        // 第一次提交把错误原样抛给调用方（不吞错），同时停用该设备
        expect(() => webgpu.submit({ commandEncoders: [] })).toThrow('createBuffer failed');
        expect(webgpu.deviceLost).toBe(true);
        expect(console.error).toHaveBeenCalledWith(
            expect.stringContaining('已暂停该设备上的提交'),
            expect.anything(),
        );

        // 后续提交直接跳过：队列不再被触达，也不会重复刷日志
        expect(() => webgpu.submit({ commandEncoders: [] })).not.toThrow();
        expect(first.queueSubmit).toHaveBeenCalledTimes(1);
        expect(console.error).toHaveBeenCalledTimes(1);
    });
});
