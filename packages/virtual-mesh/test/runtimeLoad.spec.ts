import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { loadVirtualMeshAsset } from '../src/logic/VirtualMeshRuntime';

const fixturePath = fileURLToPath(new URL('./fixtures/cube.vgm', import.meta.url));

function readFixtureBuffer(): ArrayBuffer
{
    const nodeBuffer = readFileSync(fixturePath);
    const copy = new Uint8Array(nodeBuffer.byteLength);

    copy.set(nodeBuffer);

    return copy.buffer;
}

/**
 * #1056 运行时加载统计与可选 fetchAsset 注入（示例页冷/热缓存对照入口）最小验证。
 * 覆盖 loadVirtualMeshAsset 的默认 fetch 分支、自定义 fetchAsset 分支、错误分支与新增加载统计字段。
 */
describe('@feng3d/virtual-mesh 资产加载统计与 fetchAsset 注入（#1056）', () =>
{
    const originalFetch = globalThis.fetch;

    afterEach(() =>
    {
        globalThis.fetch = originalFetch;
    });

    it('默认 fetch 路径返回完整加载统计（hashMs/sourceVertices/dagTriangles/pageSizeBytes 等）', async () =>
    {
        const buffer = readFixtureBuffer();
        let fetchCache: RequestCache | undefined;

        globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) =>
        {
            fetchCache = init?.cache;

            return new Response(buffer.slice(0), { status: 200 });
        }) as unknown as typeof globalThis.fetch;
        const loaded = await loadVirtualMeshAsset('/virtual-mesh/cube.vgm');
        const stats = loaded.stats;

        expect(fetchCache).toBe('no-store');
        expect(stats.assetBytes).toBe(buffer.byteLength);
        expect(stats.fetchMs).toBeGreaterThanOrEqual(0);
        expect(stats.hashMs).toBeGreaterThanOrEqual(0);
        expect(stats.sourceTriangles).toBe(12);
        expect(stats.sourceVertices).toBeGreaterThan(0);
        expect(stats.dagTriangles).toBeGreaterThanOrEqual(stats.sourceTriangles);
        expect(stats.pageSizeBytes).toBe(16384);
        expect(stats.baselineTriangleCount).toBe(12);
        expect(stats.assetSha256).toMatch(/^[0-9a-f]{64}$/);
    });

    it('fetchAsset 注入路径使用自定义 ArrayBuffer 与 fetchMs（热缓存读取分项）', async () =>
    {
        const buffer = readFixtureBuffer();
        let calledWith = '';
        const loaded = await loadVirtualMeshAsset('/virtual-mesh/cube.vgm', undefined, async (url) =>
        {
            calledWith = url;

            return { arrayBuffer: buffer.slice(0), fetchMs: 12.5 };
        });

        expect(calledWith).toBe('/virtual-mesh/cube.vgm');
        expect(loaded.stats.fetchMs).toBe(12.5);
        expect(loaded.stats.sourceTriangles).toBe(12);
        expect(loaded.stats.totalClusters).toBeGreaterThan(0);
    });

    it('默认 fetch 非 OK 状态抛出带 HTTP 状态的错误', async () =>
    {
        globalThis.fetch = (async () => new Response('missing', { status: 404 })) as unknown as typeof globalThis.fetch;

        await expect(loadVirtualMeshAsset('/virtual-mesh/__missing__.vgm')).rejects.toThrow(/HTTP 404/);
    });
});
