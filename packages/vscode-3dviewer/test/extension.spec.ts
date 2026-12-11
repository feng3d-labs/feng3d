import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() =>
{
    const showErrorMessage = vi.fn(async () => undefined);
    const createWebviewPanel = vi.fn();
    const registerCommand = vi.fn((..._args: unknown[]) => ({ dispose: vi.fn() }));

    return {
        showErrorMessage,
        createWebviewPanel,
        registerCommand,
        activeTextEditor: undefined as { document: { uri: ReturnType<typeof createUri> } } | undefined,
        workspaceFolders: [] as Array<{ uri: ReturnType<typeof createUri> }>,
    };
});

vi.mock('vscode', () =>
{
    const ViewColumn = { Beside: -2 };

    function createUri(fsPath: string, scheme = 'file')
    {
        return {
            scheme,
            fsPath,
            path: fsPath,
            toString(): string
            {
                return `${scheme}://${fsPath}`;
            },
        };
    }

    const Uri = {
        file: (fsPath: string) => createUri(fsPath),
        joinPath: (base: ReturnType<typeof createUri>, ...parts: string[]) =>
        {
            const joined = [base.fsPath, ...parts].join('/');
            const normalized = joined
                .split('/')
                .reduce<string[]>((result, part) =>
                {
                    if (part === '..') result.pop();
                    else if (part !== '.') result.push(part);

                    return result;
                }, [])
                .join('/');

            return createUri(normalized, base.scheme);
        },
    };

    return {
        ViewColumn,
        Uri,
        commands: {
            registerCommand: mocks.registerCommand,
        },
        window: {
            get activeTextEditor()
            {
                return mocks.activeTextEditor;
            },
            createWebviewPanel: mocks.createWebviewPanel,
            showErrorMessage: mocks.showErrorMessage,
        },
        workspace: {
            get workspaceFolders()
            {
                return mocks.workspaceFolders;
            },
        },
    };
});

import { activate, openPreview } from '../src/extension';
import { PREVIEW_COMMAND_ID } from '../src/preview';

describe('VS Code 3D 预览扩展入口', () =>
{
    beforeEach(() =>
    {
        vi.clearAllMocks();
        mocks.activeTextEditor = undefined;
        mocks.workspaceFolders = [];
    });

    it('激活时注册命令，并由命令在 Webview 中打开有效模型', async () =>
    {
        const commandCallback = vi.fn();
        mocks.registerCommand.mockImplementation((...args: unknown[]) =>
        {
            const callback = args[1] as (...callbackArgs: unknown[]) => void;
            commandCallback.mockImplementation(callback);

            return { dispose: vi.fn() };
        });

        const panel = createPanelMock();
        mocks.createWebviewPanel.mockReturnValue(panel.panel);

        const context = {
            extensionUri: createUri('/extension'),
            subscriptions: [] as Array<{ dispose(): void }>,
        };

        activate(context as never);
        commandCallback({ scheme: 'file', fsPath: '/models/demo.glb', path: '/models/demo.glb' });
        await vi.waitFor(() => expect(mocks.createWebviewPanel).toHaveBeenCalledOnce());

        expect(mocks.registerCommand).toHaveBeenCalledWith(PREVIEW_COMMAND_ID, expect.any(Function));
        expect(context.subscriptions).toHaveLength(1);
        expect(mocks.createWebviewPanel).toHaveBeenCalledWith(
            'feng3d.3dPreview',
            'feng3d 3D: demo.glb',
            { viewColumn: -2, preserveFocus: false },
            expect.objectContaining({
                enableScripts: true,
                enableCommandUris: false,
                retainContextWhenHidden: false,
            }),
        );

        const options = mocks.createWebviewPanel.mock.calls[0][3] as {
            localResourceRoots: Array<{ fsPath: string }>;
        };

        expect(options.localResourceRoots.map((uri) => uri.fsPath)).toContain('/models');
        expect(panel.panel.webview.html).toContain('data-model-uri="vscode-webview:///models/demo.glb"');
        expect(panel.panel.webview.html).toContain("script-src 'nonce-");
        expect(panel.panel.webview.html).not.toContain('enableCommandUris');
    });

    it('无参数时回退当前编辑器，非 glTF 目标给出错误且不创建面板', async () =>
    {
        mocks.activeTextEditor = {
            document: {
                uri: createUri('/workspace/active.gltf'),
            },
        };
        const panel = createPanelMock();
        mocks.createWebviewPanel.mockReturnValue(panel.panel);
        const context = {
            extensionUri: createUri('/extension'),
            subscriptions: [],
        };

        await openPreview(context as never);
        expect(mocks.createWebviewPanel).toHaveBeenCalledOnce();

        vi.clearAllMocks();
        mocks.createWebviewPanel.mockReturnValue(panel.panel);
        const result = await openPreview(context as never, {
            scheme: 'file',
            fsPath: '/workspace/active.obj',
            path: '/workspace/active.obj',
        });

        expect(result).toBeNull();
        expect(mocks.showErrorMessage).toHaveBeenCalledWith(
            '请在资源管理器中选择一个 .gltf 或 .glb 文件。',
        );
        expect(mocks.createWebviewPanel).not.toHaveBeenCalled();
    });
});

function createPanelMock()
{
    const webview = {
        cspSource: 'vscode-webview://extension',
        html: '',
        asWebviewUri: vi.fn((uri: { toString(): string }) =>
        {
            const path = uri.toString().replace('file://', '');

            return {
                toString: () => `vscode-webview://${path}`,
            };
        }),
        onDidReceiveMessage: vi.fn(() => ({ dispose: vi.fn() })),
    };
    const panel = {
        webview,
        onDidDispose: vi.fn(() => ({ dispose: vi.fn() })),
        dispose: vi.fn(),
    };

    return { panel, webview };
}

function createUri(fsPath: string, scheme = 'file')
{
    return {
        scheme,
        fsPath,
        path: fsPath,
        toString(): string
        {
            return `${scheme}://${fsPath}`;
        },
    };
}
