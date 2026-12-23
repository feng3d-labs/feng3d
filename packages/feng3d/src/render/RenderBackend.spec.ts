import { afterEach, describe, expect, it, vi } from 'vitest';
import { checkWebGPUSupport, probeWebGPU, RenderBackend } from './RenderBackend';
import { getMaterialGlslSource, setMaterialGlslSource } from '../shaders/tsl/materialGlslPolicy';

describe('RenderBackend (WebGL default / WebGPU optional live switch)', () =>
{
    afterEach(() =>
    {
        vi.unstubAllGlobals();
    });

    it('checkWebGPUSupport / probeWebGPU 按环境返回明确原因', async () =>
    {
        vi.stubGlobal('navigator', {});
        vi.stubGlobal('window', { isSecureContext: false });
        expect(checkWebGPUSupport()).toEqual({ ok: false, reason: '非安全上下文（WebGPU 需要 HTTPS 或 localhost）' });

        vi.stubGlobal('window', { isSecureContext: true });
        expect(checkWebGPUSupport()).toEqual({ ok: false, reason: '当前浏览器不支持 WebGPU（navigator.gpu 不可用）' });
        expect(await probeWebGPU()).toEqual({ ok: false, reason: '当前浏览器不支持 WebGPU（navigator.gpu 不可用）' });

        vi.stubGlobal('navigator', { gpu: { requestAdapter: async () => null } });
        expect(checkWebGPUSupport()).toEqual({ ok: true, reason: '' });
        expect(await probeWebGPU()).toEqual({ ok: false, reason: 'WebGPU 适配器不可用（requestAdapter 返回 null；无 GPU/无头/SwiftShader/旧驱动等）' });

        vi.stubGlobal('navigator', { gpu: { requestAdapter: async () => ({}) } });
        expect(await probeWebGPU()).toEqual({ ok: true, reason: '' });

        vi.stubGlobal('navigator', { gpu: { requestAdapter: async () => { throw new Error('boom'); } } });
        expect(await probeWebGPU()).toEqual({ ok: false, reason: 'WebGPU 适配器请求失败：boom' });
    });

    it('checkWebGPUSupport reports unavailable in a Node environment without navigator.gpu', () =>
    {
        const r = checkWebGPUSupport();
        expect(r.ok).toBe(false);
        expect(r.reason.length).toBeGreaterThan(0);
    });

    it('throws a clear error when constructed without any canvas', () =>
    {
        expect(() => new RenderBackend({} as any)).toThrow(/canvas/);
    });

    it('exposes preference/status snapshot and safe submit no-op before init', () =>
    {
        const fakeCanvas: any = { parentElement: null, attributes: [], getBoundingClientRect: () => ({ left: 0, top: 0, width: 10, height: 10 }), addEventListener: () => {}, removeEventListener: () => {} };
        const backend = new RenderBackend({ canvas: fakeCanvas, preference: 'auto' });
        expect(backend.preference).toBe('auto');
        expect(backend.backend).toBe('webgl');
        expect(backend.ready).toBe(false);
        expect(backend.submit({ commandEncoders: [] })).toBe(false);
        const st = backend.status;
        expect(st.backend).toBe('webgl');
        expect(st.preference).toBe('auto');
        expect(st.generation).toBe(0);
        expect(st.switchCount).toBe(0);
        expect(() => backend.destroy()).not.toThrow();
    });

    it('default preference is auto (WebGL-first universal path)', () =>
    {
        const fakeCanvas: any = { parentElement: null, attributes: [], getBoundingClientRect: () => ({ left: 0, top: 0, width: 10, height: 10 }) };
        const backend = new RenderBackend({ canvas: fakeCanvas });
        expect(backend.preference).toBe('auto');
    });

    it('glslSource option is explicit opt-in; default stays legacy; restore after test', () =>
    {
        const fakeCanvas: any = { parentElement: null, attributes: [], getBoundingClientRect: () => ({ left: 0, top: 0, width: 10, height: 10 }) };
        try
        {
            setMaterialGlslSource(undefined);
            new RenderBackend({ canvas: fakeCanvas });
            expect(getMaterialGlslSource()).toBe('legacy');

            new RenderBackend({ canvas: fakeCanvas, glslSource: 'tsl' });
            expect(getMaterialGlslSource()).toBe('tsl');

            new RenderBackend({ canvas: fakeCanvas, glslSource: 'legacy' });
            expect(getMaterialGlslSource()).toBe('legacy');
        }
        finally
        {
            setMaterialGlslSource(undefined);
        }
    });
});
