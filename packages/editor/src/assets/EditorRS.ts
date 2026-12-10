import { saveAs } from 'file-saver';
import { FS, loader, ReadRS, ReadWriteFS, ReadWriteRS } from 'feng3d';
import JSZip from 'jszip';
import type { EditorCache } from '../caches/Editorcache';
import { callHost, probeHost } from '../bridge/hostCall';
import { HostFS } from './HostFS';

/**
 * 模板文件清单：`[模板内相对路径, 项目内目标路径, 是否只在新建时写入]`。
 *
 * **每一项的源路径都必须真实存在**：`writeTemplateFilesTo()` 会逐项 `loadText`，
 * 而加载失败是 reject —— `Promise.all` 会让"新建 / 升级项目"整条失败。
 * 模板现代化（2026-10-05）之后 `libs/` 快照已删、依赖走 `package.json`，
 * 清单里那 6 条 `libs/*` 曾长期留着（#619），所以反向校验由
 * `scripts/check-editor-project-shape.mjs` 与单测共同守着。
 */
export const templateurls: [string, string, boolean?][] = [
    ['./resource/template/.gitignore', '.gitignore', true],
    ['./resource/template/.vscode/settings.json', '.vscode/settings.json'],
    ['./resource/template/app.js', 'app.js'],
    ['./resource/template/index.html', 'index.html'],
    ['./resource/template/README.md', 'README.md', true],
    ['./resource/template/public/resource.json', 'public/resource.json', true],
    ['./resource/template/tsconfig.json', 'tsconfig.json'],
    ['./resource/template/scenes/default.scene.json', 'scenes/default.scene.json'],
    // 【#274 新增·用户所有物】第三个元素 `true` = **只在新项目里写一次**：
    // 升级项目时**不覆盖**（用户会自己改依赖 / 入口场景 / 构建配置，理由见 `writeTemplateFiles`）。
    //
    // `createOnly` 批次包含工程清单、锁文件、编辑器元数据与可替换配置。`package.json` 让项目能自己
    // `npm install && npm run build`（D10「脱离 editor 也能跑」），`feng3d.project.json`
    // 是**编辑器元数据**（决策 16：与 `package.json` 不合并），`vite.config.js` 是可替换的构建配置。
    ['./resource/template/package.json', 'package.json', true],
    ['./resource/template/package-lock.json', 'package-lock.json', true],
    ['./resource/template/feng3d.project.json', 'feng3d.project.json', true],
    ['./resource/template/vite.config.js', 'vite.config.js', true],
];

/** 写模板用到的目标文件系统能力（`ReadWriteFS` 天然满足；抽出来便于单测注入） */
export interface TemplateTargetFS
{
    /** 目标文件是否已存在（判断"只新建时写入"的那几项要不要跳过） */
    exists(path: string): Promise<boolean>;

    /** 写字符串到目标文件 */
    writeString(path: string, content: string): Promise<void>;
}

/**
 * 把模板文件逐个读进来、写进目标文件系统（"创建项目"与"升级项目"共用）。
 *
 * ## 为什么抽成独立函数
 *
 * 清单里只要**一项**源文件不存在，`loadText` 就会 reject，`Promise.all` 随之失败 ——
 * 新建 / 升级项目整体失败（#619：模板早已删掉 `libs/`，清单却还列着 6 条）。
 * 把 loader 与 FS 作为参数注入，单测就能在不碰真实 HTTP 的前提下验证
 * "被请求的模板文件都真实存在"。
 *
 * ## 并发
 *
 * **并发**发（#274）：宿主 FS 每一次写就是两趟 HTTP，串行在这里是最贵的写法。
 * 这些文件彼此独立（各写各的路径），并发不改变结果，只把等待叠起来。
 * 并发建目录是安全的：`HostFS` 走 `mkdirSync(recursive)`，同目录被建两次不会失败。
 *
 * @param fs 目标文件系统
 * @param loadText 读模板文本的能力（默认走编辑器页面的 `loader`）
 */
export async function writeTemplateFilesTo(
    fs: TemplateTargetFS,
    loadText: (url: string) => Promise<string> = (url) => loader.loadText(url),
): Promise<void>
{
    await Promise.all(templateurls.map(async ([url, target, createOnly]) =>
    {
        // `createOnly` 的是**用户所有物**（#274）：依赖清单 / 锁文件 / 编辑器元数据 /
        // 构建配置 / README / .gitignore / resource.json —— 用户会自己改，而"升级项目"
        // 会重写全部模板文件；把这几份也覆盖回去等于**抹掉用户的改动**。
        if (createOnly && await fs.exists(target)) return;

        const content = await loadText(url);

        await fs.writeString(target, content);
    }));
}

/**
 * 编辑器资源系统
 */
export class EditorRS extends ReadWriteRS
{
    /**
     * 初始化项目
     *
     * @param cache 编辑器缓存（**调用方传入**，#278 路线 B 第七批：原先内部调 `getEditorCache()`）
     */
    async initproject(cache: EditorCache)
    {
        const has = await this.fs.hasProject(cache.projectname);

        const projectname = await this.fs.initproject(cache.projectname);
        if (projectname)
        {
            cache.projectname = projectname;
        }
        if (!has)
        {
            await this.createproject();
        }
    }

    /**
     * 创建项目
     */
    private async createproject()
    {
        await this.writeTemplateFiles();
    }

    /**
     * 升级项目（把模板文件按当前版本重写一遍）
     */
    async upgradeProject()
    {
        await this.writeTemplateFiles();
    }

    /**
     * 把模板文件逐个读进来、写进当前文件系统（"创建"与"升级"走的是同一条链）。
     *
     * 实际逻辑在 `writeTemplateFilesTo()`：抽成独立函数是为了能被单测**注入** mock
     * loader / 文件系统，从而钉住"清单里每一项都真实存在"（#619）。
     */
    private async writeTemplateFiles()
    {
        await writeTemplateFilesTo(this.fs);
    }

    /**
     * 选择文件
     *
     * @param callback 完成回调
     */
    selectFile(callback: (file: FileList) => void)
    {
        selectFileCallback = callback;
        isSelectFile = true;
    }

    /**
     * 清理项目
     */
    async clearProject()
    {
        this._idMap = {};
        this._pathMap = {};

        await this.fs.delete('');
    }

    /**
     * 导出项目为zip压缩包
     *
     * @param filename 导出后压缩包名称
     */
    async exportProjectToJSZip(filename: string)
    {
        const filepaths = await this.fs.getAllPathsInFolder('');
        await this.exportFilesToJSZip(filename, filepaths);
    }

    /**
     * 导出指定文件夹为zip压缩包
     *
     * @param filename 导出后压缩包名称
     * @param folderpath 需要导出的文件夹路径
     */
    async exportFolderToJSZip(filename: string, folderpath: string)
    {
        const filepaths = await this.fs.getAllPathsInFolder(folderpath);
        await this.exportFilesToJSZip(filename, filepaths);
    }

    /**
     * 导出文件列表为zip压缩包
     *
     * @param filename 导出后压缩包名称
     * @param filepaths 需要导出的文件列表
     */
    async exportFilesToJSZip(filename: string, filepaths: string[])
    {
        const zip = new JSZip();
        await Promise.all(filepaths.map(async (p) =>
        {
            const result = await this.fs.isDirectory(p);
            if (result)
            {
                zip.folder(p);
            }
            else
            {
                const data = await this.fs.readArrayBuffer(p);
                // 处理文件夹
                data && zip.file(p, data);
            }
        }));

        const content = await zip.generateAsync({ type: 'blob' });
        saveAs(content, filename);
    }

    /**
     * 导入项目
     */
    async importProject(file: File)
    {
        const zip = new JSZip();
        const value = await zip.loadAsync(file);

        const filepaths = Object.keys(value.files);
        filepaths.sort();

        await Promise.all(filepaths.map(async (p) =>
        {
            if (value.files[p].dir)
            {
                await this.fs.mkdir(p);
            }
            else
            {
                // p 来自上面遍历的 zip 文件列表，必然能查到；取不到时原实现同样会崩在 .async 上
                const data = await zip.file(p)!.async('arraybuffer');
                await this.fs.writeFile(p, data);
            }
        }));
    }
}

// native 直连已删除（2026-10-05，决策见 `ARCHITECTURE.md` §11-9）：那条路既走不通（`nativeFS1 = null`
// 一旦 `supportNative = true` 必空指针）也不该走——**页面直接碰 Node fs 已被 HostFS（经宿主）取代**。
// 那行 `FS.basefs = …` 也移进 `installEditorResourceSystem()` 了（#278）：
// 模块顶层写**引擎全局槽位**与 `FS.fs` / `ReadRS.rs` 是同一类——"import 即改装配"。

/**
 * 编辑器资源系统。
 *
 * 实例仍在模块顶层构造（那只是"造一个对象"，冻结在 `toplevel-new` 基线里）；
 * 但**写引擎槽位**的那两行已经移进 `installEditorResourceSystem()`——见下。
 */
export const editorRS = new EditorRS();

/** 是否已经装过（让装配**幂等**：重复调用不会把 `FS.fs` 换掉） */
let installed = false;

/**
 * **显式装配**编辑器资源系统（#278 阶段 4a）。
 *
 * ## 为什么不放在模块顶层
 *
 * 这两件事都是**写全局**：`FS.fs = new ReadWriteFS()` 与 `ReadRS.rs = editorRS`。
 * 放在模块顶层时，只要有人 `import` 这个模块，引擎的资源系统槽位就被改写——
 * 这正是 R2（零模块级副作用）要消掉的东西，也让"谁装了什么、什么时候装的"无从查起。
 * `editor-singleton-survey.mjs` 里那条"`editorRS` 不许在模块顶层被使用"就是它的执行者。
 *
 * ## 调用时机与幂等
 *
 * 由入口显式调用（`vue-app/main.ts`），且必须在 `pickBaseFS()` **之前**——
 * 后者会按宿主能力替换 `FS.basefs`，而读写包装得先就位。
 *
 * **重复调用是安全的**：`FS.fs` 只装一次（重复调用**不会**换掉包装实例，
 * 免得把运行期挂在它上面的状态丢掉），`ReadRS.rs` 则每次重设（它本来就指向同一个单例）。
 *
 * @returns 装配好的资源系统（调用方直接用，不必再 import 单例——#278 阶段 4b 的装配点就靠它）
 */
export function installEditorResourceSystem(): EditorRS
{
    if (!installed)
    {
        // **初值就是宿主**（决策 ①，2026-10-05：不再支持 IndexedDB —— 每个项目对应一个
        // 本地目录、由 Node 操作、网页经 WS 交互）。
        //
        // 原先这里给的是"浏览器侧副本"（`indexedDBFS`），等 `pickBaseFS()` 在宿主开着项目时
        // 再覆盖。现在**没有副本可退**：没有项目时 `HostFS` 的调用会**如实失败** ——
        // 那是有意的，比"保存看着成功、其实写进一份空副本"好（见 `docs/ARCHITECTURE.md`
        // §11 问题 24 记下的语义）。
        FS.basefs = new HostFS();
        FS.fs = new ReadWriteFS();
        installed = true;
    }

    ReadRS.rs = editorRS;

    return editorRS;
}

/** 探测宿主的超时（毫秒）。静态部署下这个请求会被投给页面、**没人应答**，不能让它拖住启动 */
const HOST_PROBE_TIMEOUT = 1500;

/** 宿主是否可用（`pickBaseFS()` 的探测结果，读它请用 `isHostAvailable()`） */
let hostAvailable = false;

/**
 * 当前是否连着宿主（#274 / 决策 ①）。
 *
 * 它是"有没有项目"的**唯一判据**：没有宿主 = 没有项目（`npm run dev` 的纯前端、静态部署），
 * 那是**正常态**而不是错误。启动流程据此跳过项目初始化——否则页面会对着一个不存在的宿主
 * 发一串 `host.*`，每个都拿到 400，还会抛出未捕获异常（用户看到的只是"页面报错"）。
 *
 * @returns 宿主可用（开着项目）返回 true
 */
export function isHostAvailable(): boolean
{
    return hostAvailable;
}

/**
 * **如果宿主开着项目，就把文件系统切到它上面**（#274；设计稿见 `docs/MIGRATE_TO_HOST_FS.md`）。
 *
 * ## 为什么要有这一步
 *
 * 上面那两行 `FS.basefs = …` 是**显式装配**里的同步赋值（决策 ① 之后是 `HostFS`），
 * 而"宿主有没有开着项目"只能**异步**问。所以"选哪个 FS"这件事必须从模块顶层挪进启动流程——
 * 也就是这个函数：启动时 `await` 它，它再决定要不要覆盖 `FS.basefs`。
 *
 * ## 两步探测：先问能力、再问项目
 *
 * ① 服务端接没接**宿主调用器**（`probeHost()` 走 `/ping`，固定 200）——没有就到此为止。
 *    直接调 `host.workspace.info` 的话，没有宿主时回的是 **400**，那是控制台里一条
 *    `Failed to load resource`；而"没有宿主"是**正常态**（`npm run dev` 只有 vite 中继、
 *    静态部署连中继都没有），不该看起来像页面坏了。
 * ② 接了再问它有没有开着项目——这一步的失败是**真的异常**，如实返回 `false`（不切 FS）。
 *
 * ## "没有宿主"与"宿主挂了"
 *
 * - **没有宿主**：静默返回 `false`，并把 `hostAvailable` 记为 `false`。决策 ① 之后
 *   **没有副本可退** —— `FS.basefs` 就是 `HostFS`，于是**任何碰项目的操作会如实失败**。
 *   启动流程据 `isHostAvailable()` 跳过项目初始化，页面本身照样起得来（设置页这类不碰项目的部分不受影响）。
 * - **宿主挂了**（探测成功之后的调用失败）：同样当场报错，由 `HostFS` / `callHost` 抛出去。
 *
 * 两条都**不再"悄悄退回另一份项目"** —— 那会让"保存"看着成功、实际写进了别处，
 * 比直接失败危险得多。这条纪律在决策 ① 之前就有，决策 ① 只是把"退回"这条退路整个删掉了。
 *
 * @returns 是否切到了宿主（便于日志与验收）
 */
export async function pickBaseFS(): Promise<boolean>
{
    hostAvailable = false;

    // ① 能力探测：服务端没有宿主调用器就到此为止（一个 host.* 都不发，避免 400 噪音）
    if (!await probeHost()) return false;

    try
    {
        // ② 宿主接入了，再问它开没开项目
        const info = await Promise.race([
            callHost<{ open: boolean }>('host.workspace.info'),
            new Promise<never>((_, reject) =>
            {
                setTimeout(() => reject(new Error('探测宿主超时')), HOST_PROBE_TIMEOUT);
            }),
        ]);

        if (!info.open) return false;

        FS.basefs = new HostFS();
        hostAvailable = true;

        return true;
    }
    catch
    {
        return false;
    }
}

//
let isSelectFile = false;
let selectFileCallback: ((file: FileList) => void) | null = null;
let fileInput: HTMLInputElement | null = null;

/**
 * 取隐藏的 file input（**延迟创建**）。
 *
 * 原先它在模块顶层 `document.createElement('input')`——于是本模块在非浏览器环境
 * （Node 里跑单元测试）**import 就崩**：`ReferenceError: document is not defined`。
 * issue #170 把插件清单接到编辑器主干后，这条链被单元测试走到，问题才暴露出来。
 * 延迟到真正要选文件时创建，浏览器里行为完全一致。
 *
 * @returns 可直接 `click()` 的 input；非浏览器环境返回 `null`
 */
function getFileInput(): HTMLInputElement | null
{
    if (typeof document === 'undefined') return null;
    if (fileInput) return fileInput;

    const input = document.createElement('input');
    input.type = 'file';
    input.multiple = true;
    input.style.display = 'none';
    input.addEventListener('change', function (_event)
    {
        // change 事件触发时 files 必然存在（用户刚选完文件）；原实现会把 null 传下去并在回调里崩
        selectFileCallback && selectFileCallback(input.files!);
        selectFileCallback = null;
        // 清空 input 的值：原来写 null，DOM 会把它转成字符串 "null"（真实行为就是如此），这里改为空串
        input.value = '';
    });
    // document.body.appendChild(input);
    fileInput = input;

    return fileInput;
}

if (typeof window !== 'undefined')
{
    window.addEventListener('click', () =>
    {
        if (isSelectFile)
        { getFileInput()?.click(); }
        isSelectFile = false;
    });
}
