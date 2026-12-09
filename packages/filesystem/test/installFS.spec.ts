import { describe, expect, it } from 'vitest';

import { FS } from '../src/FS';
import { FSType } from '../src/FSType';
// 这几个 import 本身就是本文件要证明的对象：**import 它们不写引擎全局槽位**
import { HttpFS } from '../src/HttpFS';
import { installHttpFS, installReadFS } from '../src/install';
import { IReadFS } from '../src/IReadFS';
import { ReadFS } from '../src/ReadFS';

/**
 * 引擎 FS 全局槽位的**显式装配**（issue #679）。
 *
 * ## 背景
 *
 * 原先 `ReadFS.ts` / `HttpFS.ts` 的**模块顶层**各有一行：
 *
 * ```ts
 * FS.fs = new ReadFS();        // import ReadFS = 改引擎全局装配
 * FS.basefs = new HttpFS();    // import HttpFS = 改引擎全局装配
 * ```
 *
 * 那是 R2（零模块级副作用）要消掉的形态：谁装了什么、什么时候装的，都无从查起。
 * 现在装配挪进 `installReadFS()` / `installHttpFS()`，由入口显式调用。
 *
 * ## 本文件守三件事
 *
 * 1. **import 不写**：把这两个模块 import 进来之后，槽位仍是空的（改回模块级赋值这条立刻红）；
 * 2. **install 才写，且幂等**：重复调用返回同一实例（`ReadFS` 身上有运行期状态，不能换实例）；
 * 3. **不抢别人的槽位**：编辑器会装 `ReadWriteFS` / `HostFS`，默认装配不得把它们降级——
 *    这正是"引擎没有统一入口"时最容易踩的回归。
 */

/** 第一个用例装出来的默认实例，供第三个用例判"复用单例" */
let firstReadFS: ReadFS;
let firstBaseFS: IReadFS;

describe('引擎 FS 全局槽位：显式装配（#679）', () =>
{
    it('★ import 不写槽位；install 才写，且重复调用是幂等的', () =>
    {
        // 本文件的 import 全部已求值。若模块顶层还在写全局，这两条就是红的
        expect(FS.fs, 'import ReadFS 不该写 FS.fs').toBeUndefined();
        expect(FS.basefs, 'import HttpFS 不该写 FS.basefs').toBeUndefined();

        firstReadFS = installReadFS();
        expect(firstReadFS).toBeInstanceOf(ReadFS);
        expect(FS.fs).toBe(firstReadFS);
        // 幂等：不换实例（`ReadFS` 上的运行期状态必须留着）
        expect(installReadFS()).toBe(firstReadFS);

        firstBaseFS = installHttpFS();
        expect(firstBaseFS).toBeInstanceOf(HttpFS);
        expect(FS.basefs).toBe(firstBaseFS);
        expect(installHttpFS()).toBe(firstBaseFS);
    });

    it('★ 槽位已被显式装配时不覆盖（编辑器的读写包装 / 宿主 FS 不会被降级）', () =>
    {
        const customReadFS = new ReadFS();
        FS.fs = customReadFS;

        expect(installReadFS(), '调用方已装只读包装时，默认装配不该换掉它').toBe(customReadFS);
        expect(FS.fs).toBe(customReadFS);

        const customBaseFS = { type: FSType.native } as unknown as IReadFS;
        FS.basefs = customBaseFS;

        expect(installHttpFS(), '调用方已装基础 FS 时，默认装配不该抢回 HttpFS').toBe(customBaseFS);
        expect(FS.basefs).toBe(customBaseFS);
    });

    it('槽位被清空后重新装配：复用同一个默认实例（不丢运行期状态）', () =>
    {
        // 模拟"槽位被清空"（非常规操作，但能钉住"默认实例复用"这条语义）
        FS.fs = undefined as unknown as ReadFS;
        FS.basefs = undefined as unknown as IReadFS;

        expect(installReadFS()).toBe(firstReadFS);
        expect(installHttpFS()).toBe(firstBaseFS);
    });
});
