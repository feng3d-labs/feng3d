#!/usr/bin/env node
/**
 * feng3d-editor **宿主进程**（#272 P0：契约与骨架）。
 *
 * ## 它是什么
 *
 * 编辑器是 Web 应用而不是可 import 的库：`vite build` 的产物在 `public/`。
 * 从 npm 安装后没有 dev server 可用，所以这个进程把产物跑起来——
 * 而它同时是**宿主**：将来文件系统、项目工作区、插件装载、AI 桥接的服务端半都落在这里
 * （见 [NODE_HOST.md](../docs/NODE_HOST.md) §3 的 L0）。
 *
 * 现在的形态是 P0 要求的**骨架**：一个 cordis `Context` + 两个 `Service`
 * （{@link HostInfo} 报版本、{@link StaticServer} 提供静态资源），
 * 生命周期交给 context——`SIGINT`/`SIGTERM` → `ctx.fiber.dispose()` → 服务清理自动跑。
 *
 *   npx feng3d-editor                    # 默认 http://127.0.0.1:3000
 *   npx feng3d-editor --port 8080 --open
 *   npx feng3d-editor --version          # 报版本（宿主可自述）
 *
 * ## 为什么模块顶层就执行
 *
 * 本文件是**进程入口**——"import 时执行代码"正是它的职责，也是
 * `scripts/check-editor-host.mjs` 的入口白名单登记项（那条登记会被反向校验：
 * 文件不存在、或不再有启动调用，门禁就报过期）。
 * 宿主**内部**的模块（`bin/host/*.mjs`）不得有模块级启动：它们只导出 Service 与纯函数。
 */
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Context } from '@deepseek-ai/cordis';
import { BridgeSocket } from '../bridge/bridgeSocket.mjs';
import { bridgeTokenScript, createBridgeToken } from '../bridge/security.mjs';
import { HostConfig } from './host/hostConfig.mjs';
import { HostInfo } from './host/hostInfo.mjs';
import { HostMethods } from './host/hostMethods.mjs';
import { PluginPackages } from './host/pluginPackages.mjs';
import { PluginTree } from './host/pluginTree.mjs';
import { ProjectBuild } from './host/projectBuild.mjs';
import { ProjectMeta } from './host/projectMeta.mjs';
import { ProjectNew, createProjectSkeleton } from './host/projectNew.mjs';
import { ProjectRecent, readRecent, stateDir } from './host/projectRecent.mjs';
import { ProjectPublish } from './host/projectPublish.mjs';
import { ProjectWorkspace } from './host/projectWorkspace.mjs';
import { StaticServer } from './host/staticServer.mjs';
import { openBrowser } from './host/httpFiles.mjs';

/** 静态资源根目录：本文件在 <包根>/bin/ 下，产物在 <包根>/public/ */
const PACKAGE_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const DEFAULT_ROOT = resolve(PACKAGE_ROOT, 'public');

/**
 * 解析命令行参数。
 *
 * @returns {{ port: number, host: string, root: string, open: boolean, version: boolean, plugins: string | undefined, builtinPlugins: string | undefined }}
 */
function parseArgs()
{
    const argv = process.argv.slice(2);
    const options = {
        port: Number(process.env.PORT) || 3000,
        host: '127.0.0.1',
        root: DEFAULT_ROOT,
        open: false,
        version: false,
        plugins: undefined,
        builtinPlugins: undefined,
        project: undefined,
        /**
         * **显式给了**的命令行键。
         *
         * 这是"配置层叠加"能对的前提（#272 P2）：只有**显式给的**才进覆盖层——
         * 否则缺省值会被当成用户的意图，悄悄盖掉配置文件里写的端口 / 监听地址。
         */
        given: new Set(),
    };

    if (process.env.PORT) options.given.add('port');

    for (let i = 0; i < argv.length; i++)
    {
        const arg = argv[i];

        if (arg === '--port' || arg === '-p')
        {
            options.port = Number(argv[++i]);
            options.given.add('port');
        }
        else if (arg === '--host' || arg === '-h')
        {
            options.host = argv[++i];
            options.given.add('host');
        }
        else if (arg === '--root' || arg === '-r')
        {
            options.root = resolve(argv[++i]);
            options.given.add('root');
        }
        else if (arg === '--plugins')
        {
            options.plugins = resolve(argv[++i]);
            options.given.add('plugins');
        }
        else if (arg === '--builtin-plugins')
        {
            options.builtinPlugins = resolve(argv[++i]);
            options.given.add('builtinPlugins');
        }
        else if (arg === '--project')
        {
            options.project = resolve(argv[++i]);
            options.given.add('project');
        }
        else if (arg === '--open')
        {
            // `--open` 是 §5.2 三个命令里的名字，语义与 `--project` **完全一样**
            // （打开一个已有的项目目录）。留着两个名字是因为文档里一直写的是 `open`，
            // 而 `--project` 已经在脚本与文档里用了很久——改名的收益不抵迁移成本。
            options.project = resolve(argv[++i]);
            options.given.add('project');
        }
        else if (arg === '--recent')
        {
            // 列出最近打开过的项目（新的在前）——**不启动服务**，列完就退出。
            options.recent = true;
            options.given.add('recent');
        }
        else if (arg === '--new')
        {
            // `--new <目录>`：**先建骨架，再当项目打开**（#274 P3）。
            // 建在这一步（而不是创建 ctx 之后）是因为 `ProjectWorkspace` 打开时会校验
            // "这个目录存在且是目录"——先把骨架写出来它才校验得过。
            options.new = resolve(argv[++i]);
            options.given.add('new');
        }
        else if (arg === '--open' || arg === '-o')
        {
            options.open = true;
        }
        else if (arg === '--version' || arg === '-v')
        {
            options.version = true;
        }
        else if (arg === '--help')
        {
            printHelp();
            process.exit(0);
        }
    }

    if (!Number.isInteger(options.port) || options.port < 0 || options.port > 65535)
    {
        console.error(`[feng3d-editor] 端口非法：${options.port}`);
        process.exit(1);
    }

    return options;
}

/** 打印用法。 */
function printHelp()
{
    console.log(`feng3d-editor —— 启动 feng3d 编辑器（宿主进程）

用法：
  feng3d-editor [选项]

选项：
  -p, --port <端口>   监听端口，默认 3000（也可用环境变量 PORT）
  -h, --host <地址>   监听地址，默认 127.0.0.1
  -r, --root <目录>   静态资源根目录，默认包内 public/
      --builtin-plugins <文件>  **内置层**插件配置（随编辑器发布的那一层；缺省为空）
      --plugins <文件> **用户层**插件配置（叠在产物配置之上；缺省不叠用户层）
      --project <目录> 打开项目目录：宿主只在这个目录内读写文件（缺省不打开项目）
      --new <目录>     新建一个项目骨架到该目录（**必须为空或不存在**），然后当项目打开
      --open <目录>    与 --project 同义（§5.2 里的三个命令写作 new / open / recent）
      --recent         列出最近打开过的项目（新的在前），然后退出
  -o, --open          启动后尝试用系统默认浏览器打开
  -v, --version       打印版本信息后退出
      --help          显示本帮助

插件包按**三层叠加**决定装谁（层序：内置 < 插件 < 用户，上层赢且留痕）：
  内置  --builtin-plugins 指定的文件（页面侧对应 src/plugins/builtin.ts 那份界面清单）
  插件  <root>/plugins/<名字>/ 目录约定 + <root>/editor.plugins.json（同 id 时显式赢）
  用户  --plugins 指定的文件

插件包配置（本地、不入库）形如：
  { "plugins": [ { "id": "@feng3d/editor-plugin-rotate", "clientUrl": "/plugins/rotate.js" } ] }
宿主会把这份入口图注入页面（window.__EDITOR_BOOT__），页面启动时自行装载，
并按条目里的 layer 登记到对应层——所以"谁盖住了谁"在页面侧也查得到。
clientUrl 必须是浏览器能解析的地址（/xxx.js 或 http(s) URL）——裸包名在浏览器里解析不了。
`);
}

const options = parseArgs();

// 宿主 context：所有服务都挂在它下面；它的 fiber 就是宿主进程的生命周期
const ctx = new Context();
const hostInfo = new HostInfo(ctx);

// `--version` 只读宿主信息，不启动任何监听
if (options.recent)
{
    const list = readRecent(stateDir());

    if (list.length === 0)
    {
        console.log('[feng3d-editor] 还没有记录过任何项目（用 --project / --open / --new 打开一个就会记下）');
    }
    else
    {
        console.log(`[feng3d-editor] 最近的 ${list.length} 个项目（新的在前）：`);

        for (const [index, item] of list.entries()) console.log(`  ${index + 1}. ${item}`);
    }

    process.exit(0);
}

if (options.version)
{
    console.log(hostInfo.describe());
    process.exit(0);
}

if (!existsSync(options.root))
{
    console.error(`[feng3d-editor] 找不到构建产物目录：${options.root}
请先在包目录执行 \`npm run build\`（产物输出到 public/）。`);
    process.exit(1);
}

// 插件包目录（#276 任务 4 的宿主半）：读**三层**配置产出**入口图**，由静态服务注入页面。
// 层序 **内置 < 插件 < 用户**（#272 P3 的"完整三层叠加"）——**层由这里判定**并随入口图下发，
// 页面按层登记，于是跨层的同名贡献点是"上层赢 + 留痕"，而不是同层冲突（页面没有资格猜层）。
const pluginPackages = new PluginPackages(ctx, {
    // 内置层：随编辑器发布的插件（`--builtin-plugins`；缺省为空，见类注释）
    builtinPath: options.builtinPlugins,
    // 插件层：目录约定（`<root>/plugins/`）+ 显式文件（同 id 时显式赢）
    configPath: join(options.root, 'editor.plugins.json'),
    // 用户层：`--plugins`（**叠加**在产物配置之上，不再"替换"配置路径）
    userConfigPath: options.plugins,
    // 项目级**启用集**（#274 / §5.2）：`feng3d.project.json` 的 `plugins`（只有 id）。
    // 它回答"这个项目要用哪些"，与"插件从哪来"（产物配置，带 clientUrl）是两件事。
    projectMetaPath: options.project ? join(options.project, 'feng3d.project.json') : undefined,
    hostDescription: hostInfo.describe(),
});

const pluginSummary = pluginPackages.load();

if (pluginSummary.entries > 0)
{
    console.log(`[feng3d-editor] 插件包：${pluginSummary.entries} 个（配置 ${pluginPackages.configPath}）`);
}

for (const problem of pluginSummary.problems)
{
    console.warn(`[feng3d-editor] 插件配置有问题：${problem}`);
}

// `--new` 与 `--project` 是两件事（一个"从零开始"、一个"打开已有的"），同时给就是没想清楚：
if (options.new && options.project)
{
    console.error('[feng3d-editor] --new 与 --project 只能给一个：前者新建、后者打开已有的');
    process.exit(2);
}

if (options.new)
{
    const created = createProjectSkeleton(options.new);

    console.log(`[feng3d-editor] 已新建项目：${created.root}（${created.files} 个文件，名称 ${created.name}）`);
    if (created.dependencies.needsInstall)
    {
        console.log(`[feng3d-editor] 依赖尚未安装；先运行：cd "${created.root}" && npm install`);
    }
    options.project = created.root;
}

// 项目工作区（#272 P2）：宿主"碰文件"的那一半。`--project <目录>` 打开项目；
// 之后所有路径都过 `resolveInside()`——只接受项目内的相对路径，越界一律拒绝。
let workspace;

try
{
    workspace = new ProjectWorkspace(ctx, { root: options.project });

    // 记下"打开过它"（`--recent` 读的就是这份）。只在**确实给了目录**时记——
    // 没给目录时 `workspace.root` 是 null，记它就等于往清单里塞垃圾。
    // 最近项目（#274 P3）：`--recent` 与宿主方法 `host.project.recent` 读的都是这份。
    const projectRecent = new ProjectRecent(ctx);

    // 记下「打开过它」。只在**确实给了目录**时记——没给目录时 `workspace.root` 是 null，
    // 记它就等于往清单里塞垃圾。
    if (options.project) projectRecent.record(workspace.root);
}
catch (error)
{
    console.error(`[feng3d-editor] 打开项目失败：${error.message}`);
    process.exit(1);
}

if (workspace.isOpen)
{
    console.log(`[feng3d-editor] 项目：${workspace.root}`);
    workspace.onChanged((change) =>
    {
        console.log(`[feng3d-editor] 项目内变化：${change.path}（${change.kind}）`);
    });
}

// 宿主配置（#272 P2）：层叠加 **缺省 → 配置文件 → 命令行显式给的**（后面的赢）。
// 只有**显式给的**命令行键才进覆盖层——否则缺省值会被当成用户的意图，
// 悄悄盖掉配置文件里写的端口 / 监听地址（`options.given` 就是为这件事准备的）
const hostConfig = new HostConfig(ctx, {
    defaults: { port: 3000, host: '127.0.0.1' },
    files: [resolve(options.root, 'editor.config.jsonc')],
    overrides: Object.fromEntries(
        ['port', 'host'].filter((key) => options.given.has(key)).map((key) => [key, options[key]])),
});

options.port = hostConfig.get('port', options.port);
options.host = hostConfig.get('host', options.host);

console.log(`[feng3d-editor] 配置层：${hostConfig.layers.join(' → ')} → 生效 port=${options.port} host=${options.host}`);

for (const problem of hostConfig.problems)
{
    console.warn(`[feng3d-editor] 配置层有问题：${problem}`);
}

// 宿主方法表（#272）：调用方用 `host.` 前缀**直接调**宿主的服务，不经页面。
// 首批是项目工作区——于是"页面碰不到磁盘"这件事不再是死角：编辑器关着，
// 调用方照样能列目录、读写项目文件（这是 D12"脱离编辑器也能干活"的地基）
const hostMethods = new HostMethods(ctx);

hostMethods.register('host.workspace.info', () => ({ open: workspace.isOpen, root: workspace.root }));
hostMethods.register('host.workspace.list', ({ dir } = {}) => workspace.list(dir ?? '.'));
hostMethods.register('host.workspace.readText', ({ path }) => workspace.readText(path));

// 批量读（#274 的"批量"一截）：一次往返读多个文件。**引擎侧不必认识编辑器**——
// `IReadFS.readStrings` 是**可选**能力，`HostFS` 实现它、`ReadFS.readStrings` 检测到就走这条路
// （检测不到则退回"并发逐个"）。所以这里多一个方法，引擎那边零改动、也不反向依赖编辑器
hostMethods.register('host.workspace.readMany', ({ paths } = {}) => workspace.readMany(paths));

hostMethods.register('host.workspace.writeText', ({ path, text }) =>
{
    workspace.writeText(path, text);

    return { written: path };
});

// 为 `HostFS` 铺路的那些（#274）：页面侧要当"文件系统"用，就得能问存在性、
// 建目录、删东西、读写二进制——只靠 readText / writeText 撑不起一个 FS
hostMethods.register('host.workspace.exists', ({ path }) => workspace.exists(path));
hostMethods.register('host.workspace.isDirectory', ({ path }) => workspace.isDirectory(path));
hostMethods.register('host.workspace.mkdir', ({ path }) => ({ made: workspace.mkdir(path) }));
hostMethods.register('host.workspace.remove', ({ path }) => ({ removed: workspace.remove(path) }));
hostMethods.register('host.workspace.readBinary', ({ path }) => workspace.readBinary(path));
hostMethods.register('host.workspace.writeBinary', ({ path, base64 }) =>
{
    workspace.writeBinary(path, base64);

    return { written: path };
});

// 项目构建（#277 的宿主半）：**编辑器关着也能构建**——页面里没有 npm、没有子进程，
// 这件事只有宿主能做；而 D12 要求项目"脱离编辑器也能构建"，所以它是那条决策的地基
const projectBuild = new ProjectBuild(ctx, { workspace });
// 项目元数据（#274 P3）：`feng3d.project.json` 的**读 + 校验**那一端。
// 在此之前它只是"模板里一个没人读的文件"。
const projectMeta = new ProjectMeta(ctx, { workspace });
// 新建项目骨架（#274 P3）：给一个**空目录**，写出标准 npm 工程的骨架。
// 在此之前宿主只能"打开已有目录"，没有"从零开始"这一半。
const projectNew = new ProjectNew(ctx, { workspace });

hostMethods.register('host.build.run', async ({ script } = {}) =>
{
    const result = await projectBuild.run(script ?? 'build');

    // **失败如实**：非 0 退出码照原样回，绝不"跑挂了还说成功"（#271 那条断链路的教训）
    // `cancelled` 要带出去（#273 长任务）：调用方据此把"我叫停的"与"项目自己报错"分开——
    // 少了它，取消看起来就只是又一个失败（`code: -2`）。
    return {
        script: result.script,
        code: result.code,
        ok: result.code === 0,
        output: result.output,
        cancelled: result.cancelled === true,
        installRequired: result.installRequired === true,
    };
});

// `status` 从"在不在跑"扩展成"这次任务长什么样"（#273 长任务）：多了 `taskId` / `elapsedMs` / `lines`。
// **`running` 仍在**——现有调用方不必改。
hostMethods.register('host.build.status', () => projectBuild.status());
// 读 + 校验项目元数据（#274 P3）。**坏清单会指名报错**——不静默当空项目：
// "打不开却看着像打开了"是最难查的一类（与 #271 的"假成功编译"同一个病）。
hostMethods.register('host.project.meta', () => projectMeta.read());
// 新建项目骨架（#274 P3）。**只写进空目录**——往用户已有项目里糊模板是不可逆的。
// 缺省用宿主当前打开的项目目录（`--project`），也可显式给 `dir`。
hostMethods.register('host.project.new', ({ dir, name } = {}) => projectNew.create(dir ?? options.project, name));
// 最近打开过的项目（#274 P3）：新的在前。它是「我上次在改哪个」的唯一入口——
// 没有它，用户每次都要从文件系统里重新找回那个目录。
hostMethods.register('host.project.recent', () => ({ projects: projectRecent.list() }));
// **可取消**（#273 长任务）：长任务协议里"调用方能叫停"这一条的宿主半。
hostMethods.register('host.build.cancel', () => projectBuild.cancel());

// 项目发布（#277 核心）：按**启用状态**把插件 runtime 端打进产物的
// `dist/runtime.js`——未启用的插件**连入口都不给它进**，而不是"打进去再 tree-shake"
const projectPublish = new ProjectPublish(ctx, {
    workspace,
    entries: () => pluginPackages.entries,
    // **publish = 项目构建 + 插件打包**（#277 决策）：先跑项目自己的 `npm run build`，
    // 成功了再打插件 runtime 端；构建失败则中止并如实回报（不产出"半个产物"）
    build: projectBuild,
});

hostMethods.register('host.publish.run', async ({ enabledPlugins } = {}) =>
    // `enabledPlugins` 是**编辑器界面里的开关**（#277）：页面把当前启用集传下来，
    // 宿主据此决定谁进产物——不传就退回静态配置。
    await projectPublish.run({ enabledPlugins }));

console.log(`[feng3d-editor] 宿主方法：${hostMethods.names.length} 个（${hostMethods.names.join(', ')}）`);

// 宿主侧插件树（#272 P3）：插件包的**宿主半**装在这里，可装可卸。
// 装/卸这条链验过（`scripts/check-editor-plugin-tree.mjs` 14/14：
// 卸载后定时器与监听**确实不再触发**，含真样板包与级联停止）；
// 目录约定与按配置装载见 `pluginPackages.mjs` 与下面的装载循环
const pluginTree = new PluginTree(ctx);

// 按配置装载**宿主半**（#272 P3）：只有声明了 `hostModule` 的条目才会被装。
// 坏模块只丢那一条并说明原因（与"坏插件配置不拖垮宿主"同一纪律）——
// 一个装不上的插件不该让编辑器起不来。
for (const entry of pluginPackages.entries)
{
    if (!entry.hostModule) continue;

    try
    {
        // 路径基准是静态根：配置里的 hostModule 必须是相对它的路径（校验见 pluginPackages.checkEntry）
        const loaded = await import(pathToFileURL(resolve(options.root, entry.hostModule)).href);

        pluginTree.load(entry.id, loaded.default ?? loaded);

        console.log(`[feng3d-editor] 已装载宿主插件：${entry.id}`);
    }
    catch (error)
    {
        console.warn(`[feng3d-editor] 宿主插件装载失败（${entry.id}）：${error.message}`);
    }
}

console.log(`[feng3d-editor] 插件树：${pluginTree.ids.length} 个宿主插件`);

// **一次性 token**（#273 P2 / D9 第二步）：服务端生成、注入页面；
// 页面拿它领任务 / 连 WS，跨源网页拿不到它。
//
// 打印到日志是**给本地工具用的**（`check-bridge-socket.mjs` 这类自检要直连 WS，得带上它）——
// 浏览器里的攻击者读不到本机 stdout，所以这不削弱上面那条。
const bridgeToken = createBridgeToken();

const staticServer = new StaticServer(ctx, {
    root: options.root,
    host: options.host,
    port: options.port,
    token: bridgeToken,
    // token 脚本与入口图**一起**从这同一个出口注入（不会出现"漏注入一个"）
    bootScript: () => `${bridgeTokenScript(bridgeToken)}\n${pluginPackages.bootScript()}`,
    // #1062 Phase B：`/virtual-mesh/*` 映射到打开项目的 Assets/virtual-mesh（支持 Range 206）
    projectRoot: () => (workspace && workspace.isOpen ? workspace.root : null),
});

console.log(`[feng3d-editor] 桥接一次性 token：${bridgeToken}（本地工具用；页面由 bootScript 注入）`);

// 让桥接把 `host.` 前缀的方法交给**宿主**执行（#272）：调用方（CLI / MCP / e2e）零改动——
// 还是同一个 `POST /call` + `GET /result`，只是这次干活的不是页面
staticServer.relay.bridge.setHostInvoker(hostMethods);

let url;
/** WebSocket 通道（#273 第二阶段）：与 HTTP 同端口、共用命令层 */
let bridgeSocket;

try
{
    url = await staticServer.start();

    // 页面不必再每秒问"有没有活儿"，服务端也能主动推——后续的宿主服务
    //（文件变化 / 项目状态 / 长任务进度）都要靠这条
    bridgeSocket = new BridgeSocket(ctx, { relay: staticServer.relay, token: bridgeToken });
    bridgeSocket.attach(staticServer.server);

    // 把"项目文件变了"广播给在线页面（#272 P2 第二阶段）：这是 WebSocket 通道相对
    // HTTP 轮询的**第二个**用处——轮询能拉任务，但服务端没法主动说话。
    // 页面侧由 `subscribeBridgeEvent('workspace/changed', …)` 消费（见 EditorBridge.ts）
    workspace.onChanged((change) => bridgeSocket.broadcastEvent('workspace/changed', change));

    // 构建输出 → **推给页面**（#277；`NODE_HOST.md` §6.7「长任务协议」的最小形态）：
    // 过程可见，而不是"点了构建，界面上什么也没有，两分钟后突然成功或失败"
    projectBuild.onOutput(({ script, line }) => bridgeSocket.broadcastEvent('build/output', { script, line }));
}
catch (error)
{
    if (error?.code === 'EADDRINUSE')
    {
        console.error(`[feng3d-editor] 端口 ${options.port} 已被占用，换一个：--port <端口>`);
    }
    else
    {
        console.error(`[feng3d-editor] 启动失败：${error?.message ?? error}`);
    }
    process.exit(1);
}

console.log(`[feng3d-editor] 已启动：${url}（${hostInfo.describe()}）`);
console.log(`[feng3d-editor] 静态根目录：${options.root}`);
console.log('[feng3d-editor] 按 Ctrl+C 停止');

if (options.open) openBrowser(url);

/** 防止重复进入停止流程（连按 Ctrl+C 不该关两次） */
let stopping = false;

/**
 * 优雅停止：卸载 context → 服务的清理函数（关闭监听）自动跑。
 *
 * @param {string} signal 收到的信号名
 * @returns {Promise<void>} 停止完成
 */
async function shutdown(signal)
{
    if (stopping) return;
    stopping = true;

    console.log(`\n[feng3d-editor] 收到 ${signal}，正在停止…`);

    // 这一句就是"cordis 接管宿主"的落点：不需要谁记得手动 close 监听
    await ctx.fiber.dispose();

    console.log('[feng3d-editor] 已停止');

    process.exit(0);
}

for (const signal of ['SIGINT', 'SIGTERM'])
{
    process.on(signal, () => { void shutdown(signal); });
}
