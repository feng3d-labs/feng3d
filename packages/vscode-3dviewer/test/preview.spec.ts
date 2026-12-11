import { describe, expect, it } from 'vitest';
import
{
    PREVIEW_COMMAND_ID,
    createCsp,
    createWebviewHtml,
    isPreviewableModelPath,
    parsePreviewTarget,
} from '../src/preview';

describe('VS Code 3D 预览纯逻辑', () =>
{
    it('识别 glTF / GLB，并忽略大小写、查询串与 hash', () =>
    {
        expect(isPreviewableModelPath('model.glb')).toBe(true);
        expect(isPreviewableModelPath('MODEL.GLTF?version=2#mesh')).toBe(true);
        expect(isPreviewableModelPath('C:\\models\\scene.GLB')).toBe(true);
        expect(isPreviewableModelPath('scene.obj')).toBe(false);
        expect(isPreviewableModelPath('gltf')).toBe(false);
    });

    it('优先命令参数，缺省时回退到当前编辑器，并拒绝非文件资源', () =>
    {
        const active = { scheme: 'file', fsPath: '/workspace/active.gltf', path: '/workspace/active.gltf' };
        const argument = { scheme: 'file', fsPath: '/workspace/clicked.glb', path: '/workspace/clicked.glb' };

        expect(parsePreviewTarget(argument, active)).toEqual({
            scheme: 'file',
            fsPath: '/workspace/clicked.glb',
            path: '/workspace/clicked.glb',
            displayName: 'clicked.glb',
        });
        expect(parsePreviewTarget(undefined, active)?.displayName).toBe('active.gltf');
        expect(parsePreviewTarget({ scheme: 'untitled', fsPath: '/tmp/x.glb', path: '/tmp/x.glb' }, undefined)).toBeNull();
        expect(parsePreviewTarget({ scheme: 'file', fsPath: '/tmp/x.obj', path: '/tmp/x.obj' }, undefined)).toBeNull();
    });

    it('生成带 nonce、受限 CSP 和 asWebviewUri 资源的 HTML', () =>
    {
        const html = createWebviewHtml({
            title: 'model.glb',
            cspSource: 'vscode-webview://test',
            nonce: 'nonce123',
            scriptUri: 'vscode-webview://test/dist/webview.js',
            modelUri: 'vscode-webview://test/model.glb?a=1&b="2"',
        });

        expect(html).toContain(`data-model-uri="vscode-webview://test/model.glb?a=1&amp;b=&quot;2&quot;"`);
        expect(html).toContain(`nonce="nonce123"`);
        expect(html).toContain('Content-Security-Policy');
        expect(html).toContain('script-src \'nonce-nonce123\'');
        expect(html).toContain('reset-view');
        expect(html).not.toContain('enableCommandUris');
        expect(PREVIEW_COMMAND_ID).toBe('feng3d.openIn3DPreview');
    });

    it('CSP 不放开脚本内联、命令 URI 或任意网络来源', () =>
    {
        const csp = createCsp('vscode-webview://test', 'safeNonce');

        expect(csp).toContain("default-src 'none'");
        expect(csp).toContain("script-src 'nonce-safeNonce'");
        expect(csp).toContain('connect-src vscode-webview://test');
        expect(csp).not.toContain("script-src 'unsafe-inline'");
        expect(csp).not.toContain('https:');
    });
});
