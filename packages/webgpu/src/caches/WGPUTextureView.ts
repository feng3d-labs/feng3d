import { computed, Computed, reactive } from '@feng3d/reactivity';
import { ChainMap } from '../utils/ChainMap';
import { Texture } from '../data/Texture';
import { TextureView } from '../data/TextureView';
import { RefCountedReactiveObject } from '../utils/GpuResourceRef';
import { WGPUTextureLike } from './WGPUTextureLike';
import { trackCreate, trackFree } from '../utils/GPUDeviceStats';

/**
 * WebGPU纹理视图缓存管理器
 *
 * 负责管理WebGPU纹理视图的完整生命周期，包括：
 * - 纹理视图的创建和配置
 * - 响应式监听纹理视图参数变化
 * - 自动重新创建纹理视图当依赖变化时
 * - 纹理视图实例的缓存和复用
 * - 资源清理和内存管理
 *
 * 主要功能：
 * 1. **响应式更新** - 监听纹理视图配置变化，自动重新创建纹理视图
 * 2. **实例缓存** - 使用WeakMap缓存纹理视图实例，避免重复创建
 * 3. **资源管理** - 自动处理纹理视图的创建和销毁
 * 4. **依赖追踪** - 监听底层纹理变化，确保纹理视图与纹理保持同步
 *
 * 使用场景：
 * - 渲染管线中的纹理采样
 * - 计算着色器中的纹理访问
 * - 纹理数组和立方体贴图的不同视图
 * - 多级纹理的不同mip级别访问
 */
export class WGPUTextureView extends RefCountedReactiveObject
{
    /**
     * WebGPU纹理视图对象
     *
     * 这是实际的GPU纹理视图实例，用于在渲染管线中访问纹理数据。
     * 当纹理视图配置发生变化时，此对象会自动重新创建。
     */
    get textureView()
    {
        return this._computedTextureView.value;
    }

    private _computedTextureView!: Computed<GPUTextureView>;

    /**
     * 构造函数
     *
     * 创建纹理视图管理器实例，并设置响应式监听。
     *
     * @param device GPU设备实例，用于创建纹理视图
     * @param view 纹理视图配置对象，包含视图参数
     */
    constructor(device: GPUDevice, view: TextureView)
    {
        super(device);

        // 设置纹理视图创建和更新逻辑
        this._onCreate(device, view);
        //
        WGPUTextureView.map.set([device, view], this);
        // 归零即摘缓存（issue #89）：归零到提交之间有窗口，getInstance 不能再取到待销毁实例
        this.setZeroRefCall(() => WGPUTextureView.map.delete([device, view]));
        trackCreate(device, 'textureView');
        this.destroyCall(() =>
        {
            WGPUTextureView.map.delete([device, view]);
            trackFree(device, 'textureView');
        });
    }

    /**
     * 设置纹理视图创建和更新逻辑
     *
     * 使用响应式系统监听纹理视图配置变化，自动重新创建纹理视图。
     * 当纹理视图参数或底层纹理发生变化时，会触发纹理视图的重新创建。
     *
     * @param device GPU设备实例
     * @param view 纹理视图配置对象
     */
    private _onCreate(device: GPUDevice, view: TextureView)
    {
        const r_view = reactive(view);

        // 监听纹理视图配置变化，自动重新创建纹理视图
        this._computedTextureView = computed(() =>
        {
            // 获取底层纹理的WebGPU纹理实例
            r_view.texture;
            const wgpuTexture = WGPUTextureLike.getInstance(device, view.texture);

            // 持有底层纹理（issue #89）：视图活着，纹理就不能被销毁。
            // 用 replaceHeld：computed 每次重算都会重新取，累积 hold 会让计数只增不减。
            this.replaceHeld([wgpuTexture]);
            const gpuTexture = wgpuTexture.gpuTexture;

            // 生成纹理视图标签，如果没有指定则使用纹理标签
            const label = r_view.label ?? `${gpuTexture.label}视图`;
            // 如果没有指定维度，则从纹理描述符中获取
            const dimension = r_view.dimension ?? (r_view.texture as Texture).descriptor?.dimension;

            const baseMipLevel = r_view.baseMipLevel;
            const baseArrayLayer = r_view.baseArrayLayer;
            const format = r_view.format;
            const usage = r_view.usage;
            const aspect = r_view.aspect;
            const mipLevelCount = r_view.mipLevelCount;

            // 监听 isUsedAsColorAttachment 属性
            r_view.isUsedAsColorAttachment;
            // 数组层数逻辑：
            // - 如果被用作颜色附件，必须为 1（WebGPU 要求）
            // - 如果显式指定了 arrayLayerCount，使用指定值
            // - 否则为 undefined（使用所有剩余层）
            const arrayLayerCount = r_view.arrayLayerCount !== undefined
                ? r_view.arrayLayerCount
                : (r_view.isUsedAsColorAttachment ? 1 : undefined);

            // 创建纹理视图描述符
            const descriptor: GPUTextureViewDescriptor = {
                label,
                dimension,
                baseMipLevel,
                baseArrayLayer,
                format,
                usage,
                aspect,
                mipLevelCount,
            };

            // 只有当 arrayLayerCount 有值时才添加到描述符中
            // 如果为 undefined，WebGPU 会使用所有剩余层
            if (arrayLayerCount !== undefined)
            {
                descriptor.arrayLayerCount = arrayLayerCount;
            }

            // 创建新的纹理视图
            const gpuTextureView = gpuTexture.createView(descriptor);

            return gpuTextureView;
        });
    }

    /**
     * 获取或创建纹理视图实例
     *
     * 使用单例模式管理纹理视图实例，避免重复创建相同的纹理视图。
     * 如果缓存中已存在对应的实例，则直接返回；否则创建新实例并缓存。
     *
     * @param device GPU设备实例
     * @param view 纹理视图配置对象
     * @returns 纹理视图实例，如果view为null/undefined则返回undefined
     */
    static getInstance(device: GPUDevice, view: TextureView)
    {
        // 惰性安装宿主原型补丁（幂等）：保证之后 createView 出来的视图带 texture 反向引用
        installGPUTextureCreateViewPatch();

        // 如果纹理视图配置为空，直接返回undefined
        if (!view) return undefined;

        // 尝试从缓存中获取现有实例，如果不存在则创建新实例
        return this.map.get([device, view]) || new WGPUTextureView(device, view);
    }

    /**
     * 实例缓存的存储（R2，issue #614：缓存一律 lazy-init，不在 import 时分配）。
     */
    private static _map: ChainMap<[GPUDevice, TextureView], WGPUTextureView> | null = null;

    /** 实例缓存（首次访问时创建） */
    private static get map(): ChainMap<[GPUDevice, TextureView], WGPUTextureView>
    {
        if (!WGPUTextureView._map) WGPUTextureView._map = new ChainMap();

        return WGPUTextureView._map;
    }
}

/**
 * 全局类型声明
 *
 * 扩展GPUDevice接口，添加纹理视图缓存映射。
 * 这个WeakMap用于缓存纹理视图实例，避免重复创建相同的纹理视图。
 */
declare global
{
    interface GPUTextureView
    {
        texture: GPUTexture;
    }
}

/** `GPUTexture.prototype.createView` 原型补丁是否已安装（幂等：多个安装点只生效一次） */
let createViewPatchInstalled = false;

/**
 * 安装 `GPUTexture.prototype.createView` 原型补丁：让创建出来的纹理视图带上反向引用
 * `texture`（渲染路径用 `view.texture` 从视图反查纹理）。
 *
 * **为什么不在模块顶层直接执行**：这里要访问宿主全局 `GPUTexture`，而模块顶层代码在
 * **import 期**就会执行——Node / SSR 下没有该全局，`import` 即
 * `ReferenceError: GPUTexture is not defined`（issue #624，实测首个报错栈就在原来的顶层 IIFE 上）。
 * 改成显式的安装函数后，由 WebGPU 的初始化路径（WebGPU 构造）与纹理视图缓存入口
 * （{@link WGPUTextureView.getInstance}）调用；`typeof` 守卫保证在没有该全局的宿主里安全跳过。
 *
 * **行为差异**：补丁的安装时机从「模块 import 时」变为「WebGPU 实例构造 / 首次取纹理视图时」。
 * 浏览器里 `createView` 只会发生在引擎运行期，所以补丁仍然先于任何一次 `createView` 安装，
 * 行为与改动前一致；非 WebGPU 宿主下原本 import 就崩，现在只是不安装（也无从安装）。
 */
export function installGPUTextureCreateViewPatch(): void
{
    if (createViewPatchInstalled) return;
    if (typeof GPUTexture === 'undefined') return;
    createViewPatchInstalled = true;

    const createView = GPUTexture.prototype.createView;

    GPUTexture.prototype.createView = function (this: GPUTexture, descriptor: GPUTextureViewDescriptor): GPUTextureView
    {
        const textureView: GPUTextureView = createView.call(this, descriptor);

        textureView.texture = this;

        return textureView;
    };
}
