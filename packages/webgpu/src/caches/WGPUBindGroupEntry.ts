import { computed, Computed, reactive } from '@feng3d/reactivity';
import { BindingResources } from '../data/BindingResources';
import { BufferBinding } from '../data/BufferBinding';
import { ChainMap } from '../utils/ChainMap';
import { Sampler } from '../data/Sampler';
import { Texture } from '../data/Texture';
import { TextureView } from '../data/TextureView';
import { ResourceType } from 'wgsl_reflect';
import { VideoTexture } from '../data/VideoTexture';
import { RefCountedReactiveObject } from '../utils/GpuResourceRef';
import { ExternalSampledTextureType } from '../types/TextureType';
import { WGPUBufferBinding } from './WGPUBufferBinding';
import { WGPUExternalTexture } from './WGPUExternalTexture';
import { WGPUSampler } from './WGPUSampler';
import { WGPUTextureView } from './WGPUTextureView';
import { trackGpuResource } from '../utils/GpuResourceReleaser';

/**
 * 检查对象是否是包含 texture 和 sampler 的纹理对象
 */
function isTextureSamplerObject(value: unknown): value is { texture: Texture; sampler: Sampler }
{
    return !!value && typeof value === 'object' && 'texture' in value && 'sampler' in value;
}

// 用于追踪已警告的纹理，避免重复警告
// 缓存一律 lazy-init（R2，issue #606）：不在 import 时分配 WeakSet
let warnedTextures: WeakSet<Texture> | null = null;

function getWarnedTextures(): WeakSet<Texture>
{
    if (!warnedTextures) warnedTextures = new WeakSet();

    return warnedTextures;
}

/**
 * 根据纹理的 mip level 数量调整采样器配置
 * 当纹理只有单一 mip level 时，忽略 mipmapFilter 并限制 lodMaxClamp
 */
function adjustSamplerForTexture(texture: Texture | undefined, sampler: Sampler): Sampler
{
    if (!texture) return sampler;

    const descriptor = texture.descriptor;
    const hasMipmap = descriptor.generateMipmap || (descriptor.mipLevelCount && descriptor.mipLevelCount > 1);

    if (!hasMipmap && sampler.mipmapFilter)
    {
        // 只警告一次
        const warned = getWarnedTextures();

        if (!warned.has(texture))
        {
            warned.add(texture);
            console.warn(
                `[WebGPU] 纹理没有 mipmap（generateMipmap: false），但采样器设置了 mipmapFilter: '${sampler.mipmapFilter}'。`
                + ` 已自动忽略 mipmapFilter 并将 lodMaxClamp 设为 0，以避免采样错误。`
                + ` 建议：设置 generateMipmap: true 或移除 mipmapFilter 配置。`,
            );
        }

        return {
            ...sampler,
            mipmapFilter: undefined,
            lodMaxClamp: 0,
        };
    }

    return sampler;
}

export class WGPUBindGroupEntry extends RefCountedReactiveObject
{
    get gpuBindGroupEntry()
    {
        // destroy() 会把字段置 null（置空后访问与原来的 null.value 一样抛错，行为不变）
        return this._computedGpuBindGroupEntry!.value;
    }

    private _computedGpuBindGroupEntry!: Computed<GPUBindGroupEntry> | null;

    constructor(device: GPUDevice, bindGroupLayout: GPUBindGroupLayoutEntry, bindingResources: BindingResources)
    {
        super(device);
        this._onCreate(device, bindGroupLayout, bindingResources);

        //
        WGPUBindGroupEntry.map.set([device, bindGroupLayout, bindingResources], this);
        // 确定性释放索引（设计 7.2）：bindingResources 为数据侧键（per renderObject 独占），
        // 数据 dispose 时 releaseBindingResources 批量销毁（GPU 资源/统计/缓存条目）
        const untrack = trackGpuResource(bindingResources, this);

        this.destroyCall(() =>
        {
            WGPUBindGroupEntry.map.delete([device, bindGroupLayout, bindingResources]);
            untrack();
        });
    }

    private _onCreate(device: GPUDevice, v: GPUBindGroupLayoutEntry, bindingResources: BindingResources)
    {
        const r_bindingResources = reactive(bindingResources);

        const { name, type, resourceType, binding } = v.variableInfo;

        this._computedGpuBindGroupEntry = computed(() =>
        {
            // 监听当前名称
            r_bindingResources[name];

            // 如果变量名以 _texture 结尾，也需要监听基础名称（如 uSampler_texture -> uSampler）
            // 这样当基础名称变化时，也能触发响应式更新
            if (name.endsWith('_texture'))
            {
                const baseName = name.replace(/_texture$/, ''); // 移除 '_texture' 后缀

                r_bindingResources[baseName];
            }

            // 执行
            // resource 先占位（`null!` 只影响类型，运行时仍是 null）：下面每个 resourceType 分支都会重新赋值，
            // 若某天出现未覆盖的分支，行为与原来一致——把 null 交给 WebGPU 由它报错
            const entry: GPUBindGroupEntry = { binding, resource: null! };

            // 本轮用到的资源（issue #89 / #946）：收在局部数组里，computed 末尾整体 replaceHeld。
            // 累积 hold 会让引用计数只增不减（本 computed 每次数据变化都会重算），资源永远不归零。
            const acquired: unknown[] = [];

            //
            if (resourceType === ResourceType.Uniform || resourceType === ResourceType.Storage)
            {
                // 优先使用变量名查找，如果找不到则尝试使用结构体名
                let bufferBinding = bindingResources[name] as BufferBinding;

                if (!bufferBinding)
                {
                    // 监听结构体名
                    r_bindingResources[type.name];
                    bufferBinding = bindingResources[type.name] as BufferBinding;
                }
                if (!bufferBinding)
                {
                    throw new Error(`没有找到缓冲区绑定 '${name}'，同时尝试了 '${type.name}'`);
                }

                //
                const wgpuBufferBinding = WGPUBufferBinding.getInstance(device, bufferBinding, type);

                acquired.push(wgpuBufferBinding);
                entry.resource = wgpuBufferBinding.gpuBufferBinding;
            }
            else if (ExternalSampledTextureType[type.name]) // 判断是否为外部纹理
            {
                const wgpuExternalTexture = WGPUExternalTexture.getInstance(device, bindingResources[name] as VideoTexture);

                acquired.push(wgpuExternalTexture);
                entry.resource = wgpuExternalTexture.gpuExternalTexture;
            }
            else if (resourceType === ResourceType.Texture || resourceType === ResourceType.StorageTexture)
            {
                let textureView: TextureView | undefined;

                // 如果变量名以 _texture 结尾，说明是展开格式（如 uSampler_texture）
                if (name.endsWith('_texture'))
                {
                    // 先尝试直接获取展开格式
                    textureView = bindingResources[name] as TextureView | undefined;

                    // 如果没有找到，尝试从基础名称中提取（如 uSampler_texture -> uSampler）
                    if (!textureView)
                    {
                        const baseName = name.replace(/_texture$/, ''); // 移除 '_texture' 后缀
                        const value = bindingResources[baseName];

                        if (isTextureSamplerObject(value))
                        {
                            textureView = { texture: value.texture } as TextureView;
                        }
                    }
                }
                else
                {
                    // 检查是否是 texture+sampler 对象（如 { uSampler: { texture, sampler } }）
                    const value = bindingResources[name];

                    if (isTextureSamplerObject(value))
                    {
                        textureView = { texture: value.texture } as TextureView;
                    }
                    else
                    {
                        textureView = bindingResources[name] as TextureView | undefined;
                    }
                }

                if (!textureView)
                {
                    throw new Error(`没有找到纹理绑定 '${name}'`);
                }

                // 上面已确认 textureView 非空，而 WGPUTextureView.getInstance 只在 view 为空时返回 undefined
                const wgpuTextureView = WGPUTextureView.getInstance(device, textureView)!;

                acquired.push(wgpuTextureView);
                entry.resource = wgpuTextureView.textureView;
            }
            else
            {
                // 检查是否是 texture+sampler 对象
                let sampler: Sampler;
                let texture: Texture | undefined;
                const value = bindingResources[name];

                if (!value)
                {
                    throw new Error(`没有找到采样器绑定 '${name}'`);
                }

                if (isTextureSamplerObject(value))
                {
                    // 从 texture+sampler 对象中提取 sampler 和 texture
                    sampler = value.sampler;
                    texture = value.texture;
                }
                else
                {
                    sampler = value as Sampler;
                    // 尝试从展开格式获取对应的纹理（如 diffuse -> diffuse_texture）
                    const textureKey = `${name}_texture`;
                    const textureValue = bindingResources[textureKey];

                    if (textureValue && typeof textureValue === 'object' && 'texture' in textureValue)
                    {
                        texture = (textureValue as TextureView).texture as Texture;
                    }
                }

                // 检查纹理是否只有单一 mip level，如果是则调整采样器配置
                const adjustedSampler = adjustSamplerForTexture(texture, sampler);

                const wgpuSampler = WGPUSampler.getInstance(device, adjustedSampler);

                acquired.push(wgpuSampler);
                entry.resource = wgpuSampler.gpuSampler;
            }

            // 持有本项用到的资源（issue #89 / #946）：本 entry 活着，它们就不能被销毁
            this.replaceHeld(acquired);

            return entry;
        });

        this.destroyCall(() =>
        {
            this._computedGpuBindGroupEntry = null;
        });
    }

    static getInstance(device: GPUDevice, bindGroupLayout: GPUBindGroupLayoutEntry, bindingResources: BindingResources)
    {
        return this.map.get([device, bindGroupLayout, bindingResources]) || new WGPUBindGroupEntry(device, bindGroupLayout, bindingResources);
    }

    /**
     * 实例缓存的存储（R2，issue #614：缓存一律 lazy-init，不在 import 时分配）。
     */
    private static _map: ChainMap<[GPUDevice, GPUBindGroupLayoutEntry, BindingResources], WGPUBindGroupEntry> | null = null;

    /** 实例缓存（首次访问时创建） */
    private static get map(): ChainMap<[GPUDevice, GPUBindGroupLayoutEntry, BindingResources], WGPUBindGroupEntry>
    {
        if (!WGPUBindGroupEntry._map) WGPUBindGroupEntry._map = new ChainMap();

        return WGPUBindGroupEntry._map;
    }
}
