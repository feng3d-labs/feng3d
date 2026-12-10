import { Computed, computed } from '@feng3d/reactivity';
import { BindingResources } from '../data/BindingResources';
import { ChainMap } from '../utils/ChainMap';

import { RefCountedReactiveObject } from '../utils/GpuResourceRef';
import { WGPUBindGroupEntry } from './WGPUBindGroupEntry';
import { WGPUBindGroupLayout } from './WGPUBindGroupLayout';
import { BindGroupLayoutDescriptor } from './WGPUPipelineLayout';
import { trackCreate, trackFree } from '../utils/GPUDeviceStats';
import { trackGpuResource } from '../utils/GpuResourceReleaser';

export class WGPUBindGroup extends RefCountedReactiveObject
{
    get gpuBindGroup()
    {
        return this._computedGpuBindGroup.value;
    }

    private _computedGpuBindGroup!: Computed<GPUBindGroup>;

    constructor(device: GPUDevice, bindGroupLayout: BindGroupLayoutDescriptor, bindingResources: BindingResources)
    {
        super(device);

        this._onCreate(device, bindGroupLayout, bindingResources);
        //
        WGPUBindGroup.map.set([device, bindGroupLayout, bindingResources], this);
        // 归零即摘缓存（issue #89）：归零到提交之间有窗口，getInstance 不能再取到待销毁实例
        this.setZeroRefCall(() => WGPUBindGroup.map.delete([device, bindGroupLayout, bindingResources]));
        trackCreate(device, 'bindGroup');
        // 确定性释放索引（设计 7.2）：bindingResources 为数据侧键，dispose 时批量销毁
        const untrack = trackGpuResource(bindingResources, this);

        this.destroyCall(() =>
        {
            WGPUBindGroup.map.delete([device, bindGroupLayout, bindingResources]);
            trackFree(device, 'bindGroup');
            untrack();
        });
    }

    private _onCreate(device: GPUDevice, bindGroupLayout: BindGroupLayoutDescriptor, bindingResources: BindingResources)
    {
        this._computedGpuBindGroup = computed(() =>
        {
            // 持有本项 entry（issue #946）：bindGroup 活着时，它引用的 buffer / texture / sampler
            // 都不能被销毁（entry 自己已经持有那些，这里把这条链续上）。
            // 同样用 replaceHeld：本 computed 每次重算都会重新取一遍 entry。
            const held: unknown[] = [];
            const entries = bindGroupLayout.entries.map((v) =>
            {
                const wgpuBindGroupEntry = WGPUBindGroupEntry.getInstance(device, v, bindingResources);

                held.push(wgpuBindGroupEntry);

                return wgpuBindGroupEntry.gpuBindGroupEntry;
            });

            //
            const resources = entries.map((v) => v.resource);
            const gpuBindGroupKey: [BindGroupLayoutDescriptor, ...GPUBindingResource[]] = [bindGroupLayout, ...resources];
            let gBindGroup = WGPUBindGroup.gpuBindGroupMap.get(gpuBindGroupKey);

            if (!gBindGroup)
            {
                const gpuBindGroupLayout = WGPUBindGroupLayout.getGPUBindGroupLayout(device, bindGroupLayout);

                gBindGroup = device.createBindGroup({ layout: gpuBindGroupLayout, entries });

                WGPUBindGroup.gpuBindGroupMap.set(gpuBindGroupKey, gBindGroup);
            }

            this.replaceHeld(held);

            return gBindGroup;
        });
    }

    static getInstance(device: GPUDevice, bindGroupLayout: BindGroupLayoutDescriptor, bindingResources: BindingResources)
    {
        return this.map.get([device, bindGroupLayout, bindingResources]) || new WGPUBindGroup(device, bindGroupLayout, bindingResources);
    }

    /**
     * GPU 绑定组缓存的存储（R2，issue #614：缓存一律 lazy-init，不在 import 时分配）。
     */
    private static _gpuBindGroupMap: ChainMap<[BindGroupLayoutDescriptor, ...GPUBindingResource[]], GPUBindGroup> | null = null;

    /** GPU 绑定组缓存（首次访问时创建） */
    private static get gpuBindGroupMap(): ChainMap<[BindGroupLayoutDescriptor, ...GPUBindingResource[]], GPUBindGroup>
    {
        if (!WGPUBindGroup._gpuBindGroupMap) WGPUBindGroup._gpuBindGroupMap = new ChainMap();

        return WGPUBindGroup._gpuBindGroupMap;
    }

    /**
     * 实例缓存的存储（R2，issue #614：缓存一律 lazy-init，不在 import 时分配）。
     */
    private static _map: ChainMap<[GPUDevice, BindGroupLayoutDescriptor, BindingResources], WGPUBindGroup> | null = null;

    /** 实例缓存（首次访问时创建） */
    private static get map(): ChainMap<[GPUDevice, BindGroupLayoutDescriptor, BindingResources], WGPUBindGroup>
    {
        if (!WGPUBindGroup._map) WGPUBindGroup._map = new ChainMap();

        return WGPUBindGroup._map;
    }
}
