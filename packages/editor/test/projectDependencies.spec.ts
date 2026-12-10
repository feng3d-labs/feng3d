import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ProjectBuild } from '../bin/host/projectBuild.mjs';
import { dependencyInstallLines, inspectProjectDependencies } from '../bin/host/projectDependencies.mjs';
import { createProjectSkeleton } from '../bin/host/projectNew.mjs';

const roots: string[] = [];

/**
 * 建一个临时项目根。
 *
 * @param manifest 可选的 package.json 内容
 * @returns 临时目录
 */
function makeProject(manifest?: object): string
{
    const root = mkdtempSync(join(tmpdir(), 'feng3d-project-deps-'));

    roots.push(root);
    if (manifest) writeFileSync(join(root, 'package.json'), JSON.stringify(manifest), 'utf8');

    return root;
}

afterEach(() =>
{
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('项目依赖安装时机（#619）', () =>
{
    it('声明了依赖但没有 node_modules → 需要安装', () =>
    {
        const root = makeProject({
            dependencies: { feng3d: '^0.9.2' },
            devDependencies: { vite: '^7.3.8' },
        });
        const state = inspectProjectDependencies(root);

        expect(state.needsInstall).toBe(true);
        expect(state.declared).toEqual(['feng3d', 'vite']);
        expect(state.error).toBeNull();
    });

    it('node_modules 已存在 → 不再拦截构建', () =>
    {
        const root = makeProject({ dependencies: { feng3d: '^0.9.2' } });

        mkdirSync(join(root, 'node_modules'));

        expect(inspectProjectDependencies(root).needsInstall).toBe(false);
    });

    it('没有 package.json → 给出具体错误，而不是 spawn 后才报 npm 错', () =>
    {
        const state = inspectProjectDependencies(makeProject());

        expect(state.hasManifest).toBe(false);
        expect(state.error).toContain('没有 `package.json`');
    });

    it('★ 新建项目直接构建 → 返回可操作的 npm install 提示', async () =>
    {
        const root = makeProject({
            scripts: { build: 'vite build' },
            dependencies: { feng3d: '^0.9.2' },
        });
        const build = Object.create(ProjectBuild.prototype) as ProjectBuild & {
            workspace: { root: string; isOpen: boolean };
        };

        build.workspace = { root, isOpen: true };
        build.running = null;
        build.cancelling = false;

        const result = await build.run('build');

        expect(result).toEqual({
            script: 'build',
            code: 2,
            output: dependencyInstallLines(root),
            cancelled: false,
            installRequired: true,
        });
        expect(result.output.join('\n')).toContain('npm install');
        expect(result.output.join('\n')).toContain(root);
    });

    it('★ 新建骨架只写项目文件，返回“需要安装依赖”的明确状态', () =>
    {
        const parent = makeProject();
        const root = join(parent, 'new-project');
        const created = createProjectSkeleton(root, 'new-project');

        expect(created.root).toBe(root);
        expect(created.dependencies.needsInstall).toBe(true);
        expect(created.dependencies.declared).toContain('feng3d');
        expect(existsSync(join(root, '.gitignore'))).toBe(true);
        expect(existsSync(join(root, 'README.md'))).toBe(true);
        expect(existsSync(join(root, 'node_modules'))).toBe(false);
        expect(existsSync(join(root, 'dist'))).toBe(false);
    });
});
