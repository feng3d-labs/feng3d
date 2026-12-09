import { reactive } from '@feng3d/reactivity';
import { Buffer } from './data/Buffer';
import { CanvasContext } from './data/CanvasContext';
import { ReadPixels } from './data/ReadPixels';
import { Submit } from './data/Submit';
import { TextureLike } from './data/Texture';
import { TypedArray } from './types/TypedArray';

import { renderState } from './utils/renderState';
import { WGPUBuffer } from './caches/WGPUBuffer';
import { WGPUTextureLike } from './caches/WGPUTextureLike';
import { installGPUTextureCreateViewPatch } from './caches/WGPUTextureView';
import './data/RenderObject';
import './data/RenderPass';
import { runSubmit } from './internal/runSubmit';
import { flushDeferredReleases } from './utils/GpuResourceRef';
import { copyDepthTexture } from './utils/copyDepthTexture';
import { getGPUDevice } from './utils/getGPUDevice';
import { readPixels } from './utils/readPixels';
import { textureInvertYPremultiplyAlpha } from './utils/textureInvertYPremultiplyAlpha';

/**
 * WebGPU 初始化选项
 */
export interface WebGPUOptions extends CanvasContext
{
}

/**
 * 画布纹理视图。
 *
 * 引擎内部用于将 CanvasContext 包装为纹理视图结构（`{ texture: { context } }`），
 * 以便复用通用的纹理视图处理路径。
 */
interface CanvasTextureView
{
    texture: { context: CanvasContext };
}

/**
 * 自动重建的防风暴窗口（毫秒）。
 *
 * 设备丢失（GPU 进程崩溃 / 驱动重置）后重建是正确行为，但如果适配器已彻底不可用，
 * 每次重建得到的新设备都会立刻再丢——不设上限就成了重建风暴。窗口内最多重建
 * {@link MAX_AUTO_REBUILDS_PER_WINDOW} 次，超限后停止自动重建、等外部显式 `init()`。
 */
const AUTO_REBUILD_WINDOW_MS = 30_000;

/** 自动重建窗口内允许的最大重建次数。 */
const MAX_AUTO_REBUILDS_PER_WINDOW = 3;

/**
 * WebGPU
 */
export class WebGPU
{
    /**
     * 初始化 WebGPU 获取 GPUDevice 。
     */
    async init(options?: GPURequestAdapterOptions, descriptor?: GPUDeviceDescriptor)
    {
        const device = await getGPUDevice(options, descriptor);

        // 显式初始化成功：重置自动重建的防风暴计数，重新给满额度
        this._rebuildWindowStart = 0;
        this._rebuildsInWindow = 0;

        this.bindDevice(device, options, descriptor);

        return this;
    }

    device!: GPUDevice;

    /**
     * 已挂载 `uncapturederror` 监听的设备。
     *
     * 用 `WeakSet` 而不是数组：同一设备重复 `init()`（或重复绑定）时不会重复挂监听，
     * 且设备被替换后无需手动清理、不会阻止旧设备回收。
     */
    private _listenedDevices = new WeakSet<GPUDevice>();

    /**
     * 已挂载 `lost` 监听的设备（判据同上：同一设备只挂一次）。
     */
    private _lostHandlerDevices = new WeakSet<GPUDevice>();

    /** 当前自动重建窗口的起始时间戳（毫秒，0 表示尚无窗口）。 */
    private _rebuildWindowStart = 0;

    /** 当前自动重建窗口内已执行的重建次数。 */
    private _rebuildsInWindow = 0;

    /**
     * 绑定设备：写入 `device` 字段并挂载监听。
     *
     * 首次 `init()` 与设备丢失后的自动重建都走这里——重建后的新设备因此会**重新挂上**
     * `lost` 监听（issue #154：旧实现只在 `init()` 内挂一次，第二次丢失就不会再重建）。
     */
    private bindDevice(device: GPUDevice, options?: GPURequestAdapterOptions, descriptor?: GPUDeviceDescriptor)
    {
        const r_this = reactive(this as WebGPU);

        r_this.device = device;

        this.installDeviceListeners(device, options, descriptor);
    }

    /**
     * 为设备挂载设备级监听（`uncapturederror` + `lost`）。
     */
    private installDeviceListeners(device: GPUDevice, options?: GPURequestAdapterOptions, descriptor?: GPUDeviceDescriptor)
    {
        if (!this._listenedDevices.has(device))
        {
            this._listenedDevices.add(device);

            // 未捕获的 WebGPU 验证错误默认只在 devtools 内部记录，业务侧看不到任何提示；
            // 这里统一转成 console.error，便于定位管线/绑定/绘制问题。
            device.addEventListener('uncapturederror', (ev) =>
            {
                console.error(`WebGPU 未捕获错误：${(ev as GPUUncapturedErrorEvent).error.message}`);
            });
        }

        this.installLostHandler(device, options, descriptor);
    }

    /**
     * 为设备挂载 `lost` 监听。**可重复调用**：同一设备只会挂一次
     * （重复挂载会让一次丢失触发多次重建，是重建风暴的另一种来源）。
     */
    private installLostHandler(device: GPUDevice, options?: GPURequestAdapterOptions, descriptor?: GPUDeviceDescriptor)
    {
        if (this._lostHandlerDevices.has(device)) return;

        this._lostHandlerDevices.add(device);

        device.lost.then((info) =>
        {
            // 回调内再抛出会变成 unhandled rejection（例如重建时 `requestDevice` 失败），
            // 这里统一兜住并如实报告，不让它扩散成错误风暴。
            void this.handleDeviceLost(device, info, options, descriptor).catch((e) =>
            {
                console.error('WebGPU 设备重建失败：', e);
            });
        });
    }

    /**
     * 处理设备丢失。
     *
     * 语义：
     * 1. `reason === 'destroyed'` 是**用户主动销毁**，不重建（保持原有语义）；
     * 2. 丢弃过期的丢失事件：设备已被替换（并发 `init()`）或实例已 `destroy()`；
     * 3. 自动重建受防风暴窗口限制（见 {@link AUTO_REBUILD_WINDOW_MS}），超限后停止并报错；
     * 4. 重建是异步的，期间当前设备可能已被替换或置空——重建完成后再核对一次身份，
     *    不匹配就销毁新设备，避免覆盖别人的设备或让已销毁的实例"复活"。
     */
    private async handleDeviceLost(
        device: GPUDevice,
        info: GPUDeviceLostInfo,
        options?: GPURequestAdapterOptions,
        descriptor?: GPUDeviceDescriptor,
    )
    {
        console.error(`WebGPU device was lost: ${info.message}`);

        // 'reason' will be 'destroyed' if we intentionally destroy the device.
        if (info.reason === 'destroyed') return;

        // 过期事件：该设备已不是当前设备（已被重建或 destroy 置空）
        if (this.device !== device) return;

        // 防重建风暴：滚动窗口内限制自动重建次数
        const now = Date.now();

        if (now - this._rebuildWindowStart > AUTO_REBUILD_WINDOW_MS)
        {
            this._rebuildWindowStart = now;
            this._rebuildsInWindow = 0;
        }

        if (this._rebuildsInWindow >= MAX_AUTO_REBUILDS_PER_WINDOW)
        {
            console.error(
                `WebGPU 设备在 ${AUTO_REBUILD_WINDOW_MS / 1000}s 内已自动重建 ${this._rebuildsInWindow} 次仍未稳定，`
                + '已停止自动重建；请修复 GPU 环境后重新初始化。',
            );

            return;
        }

        this._rebuildsInWindow++;

        // try again
        const newDevice = await getGPUDevice(options, descriptor);

        // 重建期间当前设备已被替换（并发 init）或实例被 destroy()：丢弃这个新设备
        if (this.device !== device)
        {
            newDevice.destroy();

            return;
        }

        this.bindDevice(newDevice, options, descriptor);
    }

    private _canvasContext: CanvasContext;
    private _canvasTextureView: CanvasTextureView;

    constructor(options?: WebGPUOptions)
    {
        renderState.isRunWebGPU = true;
        // WebGPU 原型补丁改为显式安装：import 期不再读宿主全局 GPUTexture（issue #624）
        installGPUTextureCreateViewPatch();
        //
        this._canvasContext = options as CanvasContext;
        this._canvasTextureView = {
            texture: {
                context: this._canvasContext,
            },
        };
    }

    destroy()
    {
        const r_this = reactive(this as unknown as { device: GPUDevice | null });

        // 销毁前清空待销毁队列（issue #89）：归零后排队等提交的资源若就此丢弃，
        // 它们的 destroyCall 永不执行——统计的 freed 不涨，`created == freed + 存活`
        // 在设备销毁后就永远不成立。此时 device 对象本身还在（只是马上要被置空），
        // 队列里的销毁仍能如实记账（GPU 对象随设备一起回收）。
        if (this.device) flushDeferredReleases(this.device);

        r_this.device = null;
    }

    /**
     * 实际执行提交的次数（benchmark 统计用：静态场景下按需呈现应趋近 0）。
     */
    private _submitCount = 0;

    /**
     * 已提交版本号（按 Submit 对象缓存）：版本相同则跳过（按需呈现）。
     */
    private _lastSubmitVersions = new WeakMap<Submit, number | undefined>();

    /**
     * 实际执行提交的次数。
     */
    get submitCount(): number
    {
        return this._submitCount;
    }

    submit(submit: Submit)
    {
        const device = this.device;

        // 按需呈现：版本号未变（数据无变化）则跳过编码与提交，画布保持最后呈现帧
        if (submit.version !== undefined && this._lastSubmitVersions.get(submit) === submit.version) return;

        this._lastSubmitVersions.set(submit, submit.version);
        this._submitCount++;

        runSubmit(device, submit, this._canvasContext);
    }

    destoryTexture(texture: TextureLike)
    {
        WGPUTextureLike.getInstance(this.device, texture).destroy();
    }

    textureInvertYPremultiplyAlpha(texture: TextureLike, options: { invertY?: boolean, premultiplyAlpha?: boolean })
    {
        const device = this.device;
        const gpuTexture = WGPUTextureLike.getInstance(this.device, texture);

        textureInvertYPremultiplyAlpha(device, gpuTexture.gpuTexture, options);
    }

    copyDepthTexture(sourceTexture: TextureLike, targetTexture: TextureLike)
    {
        const device = this.device;
        const gpuSourceTexture = WGPUTextureLike.getInstance(this.device, sourceTexture);
        const gpuTargetTexture = WGPUTextureLike.getInstance(this.device, targetTexture);

        copyDepthTexture(device, gpuSourceTexture.gpuTexture, gpuTargetTexture.gpuTexture);
    }

    async readPixels(gpuReadPixels: ReadPixels)
    {
        const device = this.device;

        // 如果没有指定纹理视图，使用当前画布纹理
        if (!gpuReadPixels.textureView && this._canvasContext)
        {
            gpuReadPixels.textureView = {
                texture: {
                    context: this._canvasContext,
                },
            };
        }

        if (!gpuReadPixels.textureView)
        {
            throw new Error('readPixels: textureView is required');
        }

        const textureView = gpuReadPixels.textureView;
        const gpuTexture = WGPUTextureLike.getInstance(this.device, textureView.texture);

        const result = await readPixels(device, {
            texture: gpuTexture.gpuTexture,
            origin: gpuReadPixels.origin,
            copySize: gpuReadPixels.copySize,
            mipLevel: textureView.baseMipLevel ?? 0,
            arrayLayer: textureView.baseArrayLayer ?? 0,
        });

        // 设置纹理格式信息
        gpuReadPixels.format = gpuTexture.gpuTexture.format;
        gpuReadPixels.result = result;

        return result;
    }

    async readBuffer(buffer: TypedArray, byteOffset?: GPUSize64, byteLength?: GPUSize64)
    {
        const buffer0 = Buffer.getBuffer(buffer.buffer);

        const commandEncoder = this.device.createCommandEncoder();

        const source = WGPUBuffer.getInstance(this.device, buffer0).gpuBuffer;

        // 创建临时缓冲区，用于读取GPU缓冲区数据
        const size = byteLength ?? buffer.byteLength;
        const destination = this.device.createBuffer({ size, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });

        const actualOffset = byteOffset ?? buffer.byteOffset;
        const actualLength = byteLength ?? buffer.byteLength;

        commandEncoder.copyBufferToBuffer(source, actualOffset, destination, 0, actualLength);

        this.device.queue.submit([commandEncoder.finish()]);

        // 与 runSubmit 同一口径：提交之后统一销毁归零资源（issue #89）
        flushDeferredReleases(this.device);

        await destination.mapAsync(GPUMapMode.READ);

        const result = destination.getMappedRange().slice(0);

        destination.unmap();

        // 销毁临时缓冲区
        destination.destroy();

        return result;
    }
}