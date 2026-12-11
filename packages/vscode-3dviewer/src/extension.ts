import { randomBytes } from 'node:crypto';
import * as vscode from 'vscode';
import
{
    createWebviewHtml,
    parsePreviewTarget,
    PREVIEW_COMMAND_ID,
    PREVIEW_VIEW_TYPE,
} from './preview';

/** 当前预览面板；阶段 1 只保留一个面板，避免同一模型多实例占用 GPU。 */
let currentPanel: vscode.WebviewPanel | null = null;

/**
 * 激活扩展并注册「在 3D 预览中打开」命令。
 *
 * @param context 扩展上下文
 */
export function activate(context: vscode.ExtensionContext): void
{
    const command = vscode.commands.registerCommand(PREVIEW_COMMAND_ID, (argument?: unknown) =>
    {
        void openPreview(context, argument);
    });

    context.subscriptions.push(command);
}

/** 关闭当前预览面板。 */
export function deactivate(): void
{
    currentPanel?.dispose();
    currentPanel = null;
}

/**
 * 为命令参数或当前编辑器打开预览。
 *
 * @param context 扩展上下文
 * @param argument Explorer / editor title 传来的 URI
 * @returns 创建的面板；没有有效目标时返回 `null`
 */
export async function openPreview(
    context: vscode.ExtensionContext,
    argument?: unknown,
): Promise<vscode.WebviewPanel | null>
{
    const activeUri = vscode.window.activeTextEditor?.document.uri;
    const target = parsePreviewTarget(asPreviewUri(argument), activeUri);

    if (!target)
    {
        await vscode.window.showErrorMessage('请在资源管理器中选择一个 .gltf 或 .glb 文件。');

        return null;
    }

    const modelUri = vscode.Uri.file(target.fsPath);
    const panel = vscode.window.createWebviewPanel(
        PREVIEW_VIEW_TYPE,
        `feng3d 3D: ${target.displayName}`,
        {
            viewColumn: vscode.ViewColumn.Beside,
            preserveFocus: false,
        },
        {
            enableScripts: true,
            enableCommandUris: false,
            retainContextWhenHidden: false,
            localResourceRoots: createLocalResourceRoots(context.extensionUri, modelUri),
        },
    );

    const previousPanel = currentPanel;
    currentPanel = panel;
    previousPanel?.dispose();

    panel.onDidDispose(() =>
    {
        if (currentPanel === panel) currentPanel = null;
    });

    panel.webview.onDidReceiveMessage((message: unknown) =>
    {
        if (!isWebviewMessage(message) || message.type !== 'error') return;

        void vscode.window.showErrorMessage(`3D 预览失败：${message.message}`);
    });

    const webview = panel.webview;
    const scriptUri = webview.asWebviewUri(vscode.Uri.joinPath(context.extensionUri, 'dist', 'webview.js'));
    const webviewModelUri = webview.asWebviewUri(modelUri);
    const nonce = randomBytes(16).toString('base64');

    webview.html = createWebviewHtml({
        title: target.displayName,
        cspSource: webview.cspSource,
        nonce,
        scriptUri: scriptUri.toString(),
        modelUri: webviewModelUri.toString(),
    });

    return panel;
}

/** 只接受 URI 形状，避免把任意命令对象误当文件。 */
function asPreviewUri(value: unknown): { scheme: string; fsPath?: string; path?: string } | undefined
{
    if (typeof value !== 'object' || value === null) return undefined;

    const candidate = value as { scheme?: unknown; fsPath?: unknown; path?: unknown };
    if (typeof candidate.scheme !== 'string') return undefined;

    return {
        scheme: candidate.scheme,
        fsPath: typeof candidate.fsPath === 'string' ? candidate.fsPath : undefined,
        path: typeof candidate.path === 'string' ? candidate.path : undefined,
    };
}

/**
 * Webview 本地资源根：扩展自身、全部工作区、目标文件目录。
 *
 * 目标目录保证工作区外通过 Explorer 打开的模型及其 `.bin` / 纹理仍能被读取，同时不放开整盘。
 */
function createLocalResourceRoots(
    extensionUri: vscode.Uri,
    modelUri: vscode.Uri,
): readonly vscode.Uri[]
{
    const roots = [
        extensionUri,
        ...(vscode.workspace.workspaceFolders ?? []).map((folder) => folder.uri),
        vscode.Uri.joinPath(modelUri, '..'),
    ];
    const seen = new Set<string>();

    return roots.filter((root) =>
    {
        const key = root.toString();
        if (seen.has(key)) return false;
        seen.add(key);

        return true;
    });
}

/** Webview 消息最小形状。 */
function isWebviewMessage(value: unknown): value is { type: 'error'; message: string }
{
    if (typeof value !== 'object' || value === null) return false;

    const message = value as { type?: unknown; message?: unknown };

    return message.type === 'error' && typeof message.message === 'string';
}
