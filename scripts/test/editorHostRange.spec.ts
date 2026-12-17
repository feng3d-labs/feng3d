/**
 * 宿主静态服务 Range 206 与项目 `/virtual-mesh/*` 映射（#1062 Phase B）回归测试。
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Context } from '@deepseek-ai/cordis';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { parseRangeHeader, parseRangeQuery, resolveByteRange } from '../../packages/editor/bin/host/httpFiles.mjs';
import { StaticServer } from '../../packages/editor/bin/host/staticServer.mjs';

describe('宿主 Range / 项目虚拟几何资产服务（#1062 Phase B）', () =>
{
    let tempRoot = '';
    let publicRoot = '';
    let projectDir = '';
    let ctx: Context;
    let server: StaticServer;
    let base = '';
    const payload = new Uint8Array(1024);
    const projectPayload = new Uint8Array(512);

    for (let i = 0; i < payload.length; i++) payload[i] = i & 0xff;
    for (let i = 0; i < projectPayload.length; i++) projectPayload[i] = (255 - i) & 0xff;

    beforeAll(async () =>
    {
        tempRoot = mkdtempSync(join(tmpdir(), 'feng3d-host-range-'));
        publicRoot = join(tempRoot, 'public');
        projectDir = join(tempRoot, 'project');
        mkdirSync(join(publicRoot, 'virtual-mesh'), { recursive: true });
        mkdirSync(join(projectDir, 'Assets', 'virtual-mesh'), { recursive: true });
        writeFileSync(join(publicRoot, 'index.html'), '<html><head></head><body>ok</body></html>');
        writeFileSync(join(publicRoot, 'virtual-mesh', 'built.vgc'), Buffer.from(payload));
        writeFileSync(join(publicRoot, 'virtual-mesh', 'manifest.json'), JSON.stringify({ version: 1, assets: ['built.vgc'] }));
        writeFileSync(join(projectDir, 'Assets', 'virtual-mesh', 'hero.vgc'), Buffer.from(projectPayload));
        writeFileSync(join(projectDir, 'Assets', 'virtual-mesh', 'hero.virtualmesh.json'), JSON.stringify({
            __type__: 'VirtualMeshAsset',
            assetUrl: 'virtual-mesh/hero.vgc',
            format: 'vgc',
            name: 'hero',
        }));
        ctx = new Context();
        server = new StaticServer(ctx, {
            root: publicRoot,
            host: '127.0.0.1',
            port: 0,
            projectRoot: () => projectDir,
        });
        base = await server.start();
    });

    afterAll(async () => {
        await ctx.fiber.dispose();
        if (tempRoot) rmSync(tempRoot, { recursive: true, force: true });
    });

    it('Range 解析纯函数：单段/后缀/非法/查询参数归一化', () =>
    {
        expect(parseRangeHeader(undefined)).toBeNull();
        expect(parseRangeHeader('bytes=0-9')).toEqual({ start: 0, end: 9 });
        expect(parseRangeHeader('bytes=5-')).toEqual({ start: 5, end: null });
        expect(parseRangeHeader('bytes=-10')).toEqual({ start: null, end: 10, suffix: true });
        expect(parseRangeHeader('bytes=0-1,3-4')).toBe('invalid');
        expect(parseRangeHeader('items=0-1')).toBe('invalid');
        expect(parseRangeHeader('bytes=9-2')).toBe('invalid');
        expect(parseRangeQuery('0-15')).toEqual({ start: 0, end: 15 });
        expect(parseRangeQuery('5-1')).toBe('invalid');
        expect(parseRangeQuery('')).toBeNull();

        expect(resolveByteRange(100, 'bytes=0-9', null)).toEqual({ start: 0, end: 9 });
        expect(resolveByteRange(100, null, '10-19')).toEqual({ start: 10, end: 19 });
        expect(resolveByteRange(100, 'bytes=-10', null)).toEqual({ start: 90, end: 99 });
        expect(resolveByteRange(100, 'bytes=50-200', null)).toEqual({ start: 50, end: 99 });
        expect(resolveByteRange(100, 'bytes=100-', null)).toBe('invalid');
        expect(resolveByteRange(100, null, null)).toBeNull();
    });

    it('宿主 `/virtual-mesh/*` 项目优先 + Range 206 / 416 / 404 / manifest 合并', async () =>
    {
        // 项目资产命中
        const full = await fetch(new URL('virtual-mesh/hero.vgc', base));

        expect(full.status).toBe(200);
        expect(full.headers.get('accept-ranges')).toBe('bytes');
        expect(full.headers.get('content-length')).toBe('512');
        expect(new Uint8Array(await full.arrayBuffer())).toEqual(projectPayload);

        const partial = await fetch(new URL('virtual-mesh/hero.vgc', base), { headers: { Range: 'bytes=10-19' } });

        expect(partial.status).toBe(206);
        expect(partial.headers.get('content-range')).toBe('bytes 10-19/512');
        expect(partial.headers.get('content-length')).toBe('10');
        expect(new Uint8Array(await partial.arrayBuffer())).toEqual(projectPayload.slice(10, 20));

        const suffix = await fetch(new URL('virtual-mesh/hero.vgc?r=500-511', base));

        expect(suffix.status).toBe(206);
        expect(suffix.headers.get('content-range')).toBe('bytes 500-511/512');
        expect(new Uint8Array(await suffix.arrayBuffer())).toEqual(projectPayload.slice(500, 512));

        const invalid = await fetch(new URL('virtual-mesh/hero.vgc', base), { headers: { Range: 'bytes=9999-' } });

        expect(invalid.status).toBe(416);
        expect(invalid.headers.get('content-range')).toBe('bytes */512');

        // 构建产物回退
        const built = await fetch(new URL('virtual-mesh/built.vgc', base), { headers: { Range: 'bytes=0-3' } });

        expect(built.status).toBe(206);
        expect(new Uint8Array(await built.arrayBuffer())).toEqual(payload.slice(0, 4));

        // 不存在 → 404（不回落 index.html）
        const missing = await fetch(new URL('virtual-mesh/nope.vgm', base));

        expect(missing.status).toBe(404);

        // manifest 合并项目资产与构建产物资产
        const manifest = await (await fetch(new URL('virtual-mesh/manifest.json', base))).json();

        expect(manifest.assets).toEqual(['built.vgc', 'hero.vgc']);
    });

    it('普通静态文件也支持 Range，HTML 仍注入入口图（整页 200）', async () =>
    {
        const ranged = await fetch(new URL('virtual-mesh/built.vgc', base), { headers: { Range: 'bytes=0-3' } });

        expect(ranged.status).toBe(206);
        expect(new Uint8Array(await ranged.arrayBuffer())).toEqual(payload.slice(0, 4));

        const head = await fetch(new URL('virtual-mesh/built.vgc', base), { method: 'HEAD', headers: { Range: 'bytes=0-3' } });

        expect(head.status).toBe(206);
        expect(head.headers.get('content-range')).toBe('bytes 0-3/1024');
        expect(head.headers.get('content-length')).toBe('4');

        const html = await fetch(new URL('index.html', base));

        expect(html.status).toBe(200);
        expect(await html.text()).toContain('ok');
    });
});
