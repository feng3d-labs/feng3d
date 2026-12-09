import { FS } from './FS';
import { HttpFS } from './HttpFS';
import { IReadFS } from './IReadFS';
import { ReadFS } from './ReadFS';

/**
 * 引擎的默认只读包装（`FS.fs` 的装配产物）。
 *
 * 存在模块里是为了**复用同一实例**：`ReadFS` 身上有运行期状态（图片缓存等），
 * 重复装配若换新实例，那些状态会被丢掉。
 */
let defaultReadFS: ReadFS | undefined;

/**
 * 引擎的默认基础 FS（`FS.basefs` 的装配产物）。
 *
 * 与上面同理：`HttpFS` 的构造会按 `document.URL` 算根路径，重复构造没有必要。
 */
let defaultHttpFS: HttpFS | undefined;

/**
 * **显式装配**引擎的默认只读文件系统：把 `FS.fs` 指向 `ReadFS`（issue #679）。
 *
 * ## 为什么不再在模块顶层写
 *
 * 原先 `ReadFS.ts` 末尾有一行 `FS.fs = new ReadFS();`——**import 这个模块 = 改引擎全局装配**。
 * 那正是 R2（零模块级副作用）要消掉的形态：谁装了什么、什么时候装的，都无从查起；
 * 现在由**入口显式调用**本函数，模块顶层只做声明。
 *
 * ## 幂等与"不抢别人的槽位"
 *
 * - **重复调用安全**：槽位里已经有值就原样返回，不再造新实例（运行期状态不会丢）；
 * - **只在空槽位时装默认值**：编辑器会在入口装 `ReadWriteFS`（带写入面），
 *   若某个调用方顺序不当、在它之后又调本函数，**不会**把读写包装降级成只读包装。
 *
 * 引擎侧没有任何入口能替调用方决定"何时装"（`feng3d` 的入口是纯聚合桶），
 * 所以页面 / 运行形态入口各调一次：`packages/editor/src/run.ts` 与项目模板 `app.js`。
 *
 * @returns 当前 `FS.fs`（已装的是 `ReadWriteFS` 时也原样返回，它是 `ReadFS` 的子类）
 */
export function installReadFS(): ReadFS
{
    if (!FS.fs) FS.fs = defaultReadFS ??= new ReadFS();

    return FS.fs;
}

/**
 * **显式装配**引擎的默认基础文件系统：把 `FS.basefs` 指向 `HttpFS`（issue #679）。
 *
 * 原先 `HttpFS.ts` 末尾有一行 `FS.basefs = new HttpFS();`——import 即装配，与本包其他模块
 * 的"零模块级副作用"要求不一致；现在由入口显式调用。
 *
 * ## 幂等与"不抢别人的槽位"
 *
 * - **重复调用安全**：槽位里已经有值就原样返回；
 * - **只在空槽位时装默认值**：编辑器 `pickBaseFS()` 会把 `FS.basefs` 换成宿主文件系统
 *   （`HostFS`），在它之后调本函数**不会**把槽位抢回 `HttpFS`。
 *
 * @param rootPath 根路径；`HttpFS` 的默认值是按 `document.URL` 推出来的页面目录。
 *                 **只在首次装配时生效**——槽位已有值时不重建实例。
 * @returns 当前 `FS.basefs`（可能不是 `HttpFS`：槽位可能已被调用方显式装成别的实现）
 */
export function installHttpFS(rootPath = ''): IReadFS
{
    if (!FS.basefs) FS.basefs = defaultHttpFS ??= new HttpFS(rootPath);

    return FS.basefs;
}
