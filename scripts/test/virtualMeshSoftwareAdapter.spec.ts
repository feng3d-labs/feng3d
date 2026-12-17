import { describe, expect, it } from 'vitest';
// @ts-expect-error 纯 JS 门禁脚本无类型声明（仓库 scripts 门禁的既有模式）
import { isSoftwareAdapter, isSoftwarePageInfo } from '../virtual-mesh-software-adapter.mjs';

describe('虚拟几何软件适配器识别（#1063 Phase B 收窄裸 google）', () => {
    it('硬件适配器不判为软件（NVIDIA / Intel / AMD 常见 adapterInfo）', () => {
        expect(isSoftwareAdapter('nvidia / ampere /  / ')).toBe(false);
        expect(isSoftwareAdapter('intel / gen-12lp / Intel(R) UHD Graphics / ')).toBe(false);
        expect(isSoftwareAdapter('amd / rdna-3 / AMD Radeon RX 7800 XT / ')).toBe(false);
        expect(isSoftwareAdapter('')).toBe(false);
        expect(isSoftwareAdapter(null)).toBe(false);
        expect(isSoftwareAdapter(undefined)).toBe(false);
        expect(isSoftwareAdapter('N/A')).toBe(false);
    });

    it('SwiftShader / llvmpipe / basic render / WARP / Lavapipe 判为软件', () => {
        expect(isSoftwareAdapter('google / swiftshader /  / ')).toBe(true);
        expect(isSoftwareAdapter('mesa / llvmpipe / llvmpipe (LLVM 15.0.7, 256 bits) / ')).toBe(true);
        expect(isSoftwareAdapter('microsoft / basic render / Microsoft Basic Render Driver / ')).toBe(true);
        expect(isSoftwareAdapter('microsoft / warp / Microsoft Basic Render Driver / ')).toBe(true);
        expect(isSoftwareAdapter('mesa / lavapipe / llvmpipe / ')).toBe(true);
        expect(isSoftwareAdapter('vendor / cpu / software rasterizer / ')).toBe(true);
    });

    it('不再把裸 google 当软件通用判据（Phase A 回归）', () => {
        // 旧正则 /google/i 会把这类非 SwiftShader 环境误判为软件
        expect(isSoftwareAdapter('google / hardware-arch / hardware device / ')).toBe(false);
        expect(isSoftwareAdapter('google /  /  / ')).toBe(false);
    });

    it('isFallbackAdapter=true 显式回退标记优先判为软件/回退适配器', () => {
        expect(isSoftwareAdapter('nvidia / ampere /  / ', { isFallbackAdapter: true })).toBe(true);
        expect(isSoftwareAdapter('', { isFallbackAdapter: true })).toBe(true);
        expect(isSoftwareAdapter('nvidia / ampere /  / ', { isFallbackAdapter: false })).toBe(false);
    });

    it('对象形式字段（vendor/architecture/device/description）同样生效', () => {
        expect(isSoftwareAdapter({ vendor: 'google', architecture: 'swiftshader', device: '', description: '' })).toBe(true);
        expect(isSoftwareAdapter({ vendor: 'nvidia', architecture: 'ampere', device: '', description: '' })).toBe(false);
        expect(isSoftwareAdapter({ adapterInfo: 'google / swiftshader /  / ' })).toBe(true);
    });

    it('isSoftwarePageInfo 组合 adapterInfo + isFallbackAdapter', () => {
        expect(isSoftwarePageInfo({ adapterInfo: 'nvidia / ampere /  / ', isFallbackAdapter: false })).toBe(false);
        expect(isSoftwarePageInfo({ adapterInfo: 'nvidia / ampere /  / ', isFallbackAdapter: true })).toBe(true);
        expect(isSoftwarePageInfo({ adapterInfo: 'google / swiftshader /  / ' })).toBe(true);
        expect(isSoftwarePageInfo(undefined)).toBe(false);
    });
});
