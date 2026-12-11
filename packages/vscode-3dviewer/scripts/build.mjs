import { rm } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const extensionEntry = resolve(packageRoot, 'src/extension.ts');
const extensionOutput = resolve(packageRoot, 'dist/extension.js');
const webviewEntry = resolve(packageRoot, 'webview/main.ts');
const webviewOutput = resolve(packageRoot, 'dist/webview.js');

await rm(resolve(packageRoot, 'dist'), { recursive: true, force: true });

await build({
    entryPoints: [extensionEntry],
    outfile: extensionOutput,
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node20',
    external: ['vscode'],
    sourcemap: true,
    logLevel: 'info',
});

await build({
    entryPoints: [webviewEntry],
    outfile: webviewOutput,
    bundle: true,
    platform: 'browser',
    format: 'iife',
    target: 'es2022',
    sourcemap: true,
    logLevel: 'info',
});
