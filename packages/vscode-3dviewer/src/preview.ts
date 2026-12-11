/**
 * VS Code 3D 预览的纯逻辑。
 *
 * 本文件不导入 `vscode`，供扩展宿主与 Node 单元测试共同使用。
 */

/** 「在 3D 预览中打开」命令 ID。 */
export const PREVIEW_COMMAND_ID = 'feng3d.openIn3DPreview';

/** 预览面板 viewType。 */
export const PREVIEW_VIEW_TYPE = 'feng3d.3dPreview';

/** VS Code URI 中本模块需要读取的最小字段。 */
export interface PreviewUriLike
{
    readonly scheme: string;
    readonly fsPath?: string;
    readonly path?: string;
}

/** 经过解析与校验的本地模型目标。 */
export interface PreviewTarget
{
    readonly scheme: 'file';
    readonly fsPath: string;
    readonly path: string;
    readonly displayName: string;
}

/** Webview HTML 生成参数。 */
export interface WebviewHtmlOptions
{
    readonly title: string;
    readonly cspSource: string;
    readonly nonce: string;
    readonly scriptUri: string;
    readonly modelUri: string;
}

/**
 * 判断路径是否指向阶段 1 支持的 glTF / GLB 文件。
 *
 * 查询串与 hash 不参与判断；目录名中的 `.gltf` 不会误命中。
 *
 * @param value 文件路径、URI 或带查询串的地址
 * @returns 是否为 `.gltf` / `.glb`
 */
export function isPreviewableModelPath(value: string): boolean
{
    const queryIndex = value.indexOf('?');
    const hashIndex = value.indexOf('#');
    let end = value.length;

    if (queryIndex >= 0) end = Math.min(end, queryIndex);
    if (hashIndex >= 0) end = Math.min(end, hashIndex);

    return /\.(?:gltf|glb)$/i.test(value.slice(0, end).trim());
}

/**
 * 解析命令参数；参数缺省时回退到当前编辑器。
 *
 * 命令参数存在但无效时不会静默回退，避免 Explorer 点中错误文件却预览了另一个文件。
 *
 * @param argument 命令收到的候选 URI
 * @param activeEditorUri 当前编辑器 URI
 * @returns 有效目标；参数不是本地 glTF / GLB 时为 `null`
 */
export function parsePreviewTarget(
    argument: PreviewUriLike | undefined,
    activeEditorUri: PreviewUriLike | undefined,
): PreviewTarget | null
{
    const candidate = argument ?? activeEditorUri;
    if (!candidate || candidate.scheme !== 'file') return null;

    const fsPath = candidate.fsPath ?? candidate.path;
    if (!fsPath || !isPreviewableModelPath(fsPath)) return null;

    return {
        scheme: 'file',
        fsPath,
        path: candidate.path ?? fsPath,
        displayName: fileNameOf(fsPath),
    };
}

/**
 * 生成 Webview CSP。
 *
 * 脚本只允许带本次随机 nonce 的本地入口；样式允许 Webview 内联，图片/网络请求仅允许
 * `webview.cspSource`。不使用 `unsafe-eval`、命令 URI 或任意 `https:`。
 *
 * @param cspSource `webview.cspSource`
 * @param nonce 本次 Webview 的随机 nonce
 * @returns CSP 字符串
 */
export function createCsp(cspSource: string, nonce: string): string
{
    const source = assertCspSource(cspSource);
    const safeNonce = assertNonce(nonce);

    return [
        "default-src 'none'",
        `script-src 'nonce-${safeNonce}'`,
        `style-src ${source} 'unsafe-inline'`,
        `img-src ${source} data: blob:`,
        `font-src ${source}`,
        `media-src ${source} data: blob:`,
        `connect-src ${source}`,
        `worker-src ${source} blob:`,
        "base-uri 'none'",
        "form-action 'none'",
        "frame-src 'none'",
        "object-src 'none'",
    ].join('; ');
}

/**
 * 生成预览 Webview HTML。
 *
 * 模型 URI 与脚本 URI 均由扩展进程通过 `webview.asWebviewUri` 生成；本函数只负责
 * HTML 转义与 CSP 装配。
 *
 * @param options HTML 参数
 * @returns 完整 HTML
 */
export function createWebviewHtml(options: WebviewHtmlOptions): string
{
    const title = escapeHtml(options.title);
    const csp = escapeAttribute(createCsp(options.cspSource, options.nonce));
    const nonce = escapeHtml(options.nonce);
    const scriptUri = escapeHtml(options.scriptUri);
    const modelUri = escapeHtml(options.modelUri);

    return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <meta http-equiv="Content-Security-Policy" content="${csp}">
    <title>${title}</title>
    <style>
        html, body { width: 100%; height: 100%; margin: 0; overflow: hidden; }
        body { background: #121419; color: #d9dde5; font: 13px/1.5 system-ui, sans-serif; }
        #viewer { position: relative; width: 100%; height: 100%; }
        #preview-canvas { display: block; width: 100%; height: 100%; outline: none; }
        .toolbar {
            position: absolute; top: 12px; left: 12px; right: 12px; display: flex;
            align-items: center; gap: 10px; pointer-events: none;
        }
        .toolbar-title {
            min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
            color: #aeb6c4;
        }
        #reset-view {
            pointer-events: auto; margin-left: auto; border: 1px solid #485264;
            border-radius: 5px; padding: 5px 10px; background: #222832; color: #eef2f7;
            cursor: pointer;
        }
        #reset-view:hover { background: #30394a; }
        #status {
            position: absolute; inset: 0; display: grid; place-items: center;
            padding: 24px; box-sizing: border-box; text-align: center; white-space: pre-wrap;
            background: rgba(18, 20, 25, 0.94); color: #c5ccd8;
        }
        #status[hidden] { display: none; }
        #status.error { color: #ffb4ab; }
    </style>
</head>
<body>
    <main id="viewer" data-model-uri="${modelUri}" data-model-name="${title}">
        <canvas id="preview-canvas" tabindex="0"></canvas>
        <div class="toolbar">
            <span class="toolbar-title">${title}</span>
            <button id="reset-view" type="button" title="按模型包围盒重新取景">重置视角</button>
        </div>
        <div id="status">正在加载模型…</div>
    </main>
    <script nonce="${nonce}" src="${scriptUri}"></script>
</body>
</html>`;
}

/** 从 Windows 或 POSIX 路径取文件名。 */
function fileNameOf(value: string): string
{
    const normalized = value.replace(/[\\/]+$/, '');
    const separator = Math.max(normalized.lastIndexOf('/'), normalized.lastIndexOf('\\'));

    return normalized.slice(separator + 1);
}

/** CSP source 必须是单个无空格 URI 源，防止通过 Webview HTML 注入额外指令。 */
function assertCspSource(value: string): string
{
    const source = value.trim();

    if (!/^[a-z][a-z0-9+.-]*:\/\/[^\s;'"]+$/i.test(source))
    {
        throw new Error('Webview cspSource 不是合法的 URI 源');
    }

    return source;
}

/** nonce 只允许 CSP token 字符。 */
function assertNonce(value: string): string
{
    const nonce = value.trim();

    if (!/^[A-Za-z0-9+/=_-]+$/.test(nonce))
    {
        throw new Error('Webview nonce 含有非法字符');
    }

    return nonce;
}

/** HTML 文本与属性转义。 */
function escapeHtml(value: string): string
{
    return value
        .replaceAll('&', '&amp;')
        .replaceAll('<', '&lt;')
        .replaceAll('>', '&gt;')
        .replaceAll('"', '&quot;')
        .replaceAll("'", '&#39;');
}

/** HTML 双引号属性转义；单引号在双引号属性内无需转义，保留 CSP 原貌便于审计。 */
function escapeAttribute(value: string): string
{
    return value
        .replaceAll('&', '&amp;')
        .replaceAll('<', '&lt;')
        .replaceAll('>', '&gt;')
        .replaceAll('"', '&quot;');
}
