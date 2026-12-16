import { describe, expect, it } from 'vitest';
import {
    assign,
    compute,
    float,
    forU32_,
    fragment,
    if_,
    let_,
    return_,
    uint,
    uniform,
    usampler2D,
    vec4,
} from '../src/index';


/**
 * #1061 Phase A 所需的 TSL 能力回归：
 * - `fragment(..., { outputType: 'u32' })`：r32uint Visibility Buffer 的标量整数输出；
 * - 统一语句块栈（for/if 嵌套时 let_ 声明落在正确的词法作用域，不跑到循环外）；
 * - `usampler2D(..., { textureOnly: true })`：整数裸纹理 `texture_2d<u32>`。
 */
describe('TSL #1061 Phase A 支撑能力（整数输出 / 嵌套块语句 / 整数裸纹理）', () =>
{
    it('fragment outputType=u32 生成 @location(0) u32 返回类型', () =>
    {
        const f = fragment('main', () =>
        {
            return_(uint(7) as never);
        }, { outputType: 'u32' });
        const w = f.toWGSL();

        expect(w).toContain('-> @location(0) u32 {');
        expect(w).toContain('return 7u;');
    });

    it('缺省 fragment 仍为 vec4<f32>（不回归）', () =>
    {
        const f = fragment('main', () =>
        {
            return_(vec4(1.0, 0.0, 0.0, 1.0));
        });
        const w = f.toWGSL();

        expect(w).toContain('-> @location(0) vec4<f32> {');
    });

    it('for 内的 if 内声明 let_：声明必须落在 if 体内、在引用之前（统一块栈回归）', () =>
    {
        const c = compute('main', [8], () =>
        {
            const acc = let_('acc', float(0.0));

            forU32_('i', 0, uint(8), (i) =>
            {
                const inner = let_('inner', float(i).multiply(float(2.0)));

                if_(inner.greaterThan(float(1.0)), () =>
                {
                    const doubled = let_('doubled', inner.multiply(float(2.0)));

                    assign(acc, doubled);
                });
            });
            return_(acc as never);
        });
        const w = c.toWGSL();
        const forPos = w.indexOf('for (var i: u32');
        const innerPos = w.indexOf('let inner =');
        const ifPos = w.indexOf('if (inner > 1.0)');
        const doubledPos = w.indexOf('let doubled =');

        expect(forPos).toBeGreaterThanOrEqual(0);
        expect(innerPos).toBeGreaterThan(forPos);
        expect(ifPos).toBeGreaterThan(innerPos);
        expect(doubledPos).toBeGreaterThan(ifPos);
        // doubled 的声明必须在 if 体内（if 开始与 acc 赋值之间）
        const assignPos = w.indexOf('acc = doubled;');

        expect(assignPos).toBeGreaterThan(doubledPos);
    });

    it('if 内的 for 内 let_：声明位于循环体内且在 if 内', () =>
    {
        const c = compute('main', [1], () =>
        {
            const cond = uniform('cond', 0, 0);
            const out = uniform('out', 0, 1);
            const total = let_('total', float(0.0));

            if_(uint(cond).greaterThan(uint(0)), () =>
            {
                forU32_('j', 0, uint(4), (j) =>
                {
                    const v = let_('v', float(j).add(float(1.0)));

                    assign(total, total.add(v));
                });
            });
            void out;
            return_(total as never);
        });
        const w = c.toWGSL();
        const ifPos = w.indexOf('if ((cond > 0u))');
        const forPos = w.indexOf('for (var j: u32');
        const vPos = w.indexOf('let v =');
        const addPos = w.indexOf('total = total + v;');

        expect(ifPos).toBeGreaterThanOrEqual(0);
        expect(forPos).toBeGreaterThan(ifPos);
        expect(vPos).toBeGreaterThan(forPos);
        expect(addPos).toBeGreaterThan(vPos);
        // 结束大括号层级：if 块包含 for 块（缩进检查简化：for 行前有 8 空格、v 行前有 12 空格）
        const lines = w.split('\n');
        const forLine = lines.find((l) => l.includes('for (var j: u32'));

        expect(forLine?.startsWith('        for')).toBe(true);
        const vLine = lines.find((l) => l.includes('let v ='));

        expect(vLine?.startsWith('            let v')).toBe(true);
    });

    it('usampler2D textureOnly 只声明 texture_2d<u32>，不生成 sampler', () =>
    {
        const tex = usampler2D(uniform('vis', 0, 1), { textureOnly: true });

        expect(tex.toWGSL()).toBe('@binding(1) @group(0) var vis_texture: texture_2d<u32>;');
        const texWithSampler = usampler2D(uniform('vis2', 0, 2));

        expect(texWithSampler.toWGSL()).toContain('var vis2_texture: texture_2d<u32>;');
        expect(texWithSampler.toWGSL()).toContain('var vis2: sampler;');
    });
});
