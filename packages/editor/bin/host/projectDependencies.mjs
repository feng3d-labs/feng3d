import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * 检查项目是否声明了 npm 依赖、以及依赖目录是否已经存在。
 *
 * 新建项目采用 issue #619 建议的“选项 2”：编辑器只写骨架，不在创建时隐式联网安装。
 * 因而“声明了依赖但还没有 `node_modules/`”是正常中间态，调用方必须给出可执行提示，
 * 不能把它当成项目损坏，也不能让构建只回一句 `vite is not recognized`。
 *
 * @param {string} root 项目根目录
 * @returns {{
 *   hasManifest: boolean,
 *   declared: string[],
 *   installed: boolean,
 *   needsInstall: boolean,
 *   error: string | null
 * }} 依赖状态
 */
export function inspectProjectDependencies(root)
{
    const manifestPath = join(root, 'package.json');

    if (!existsSync(manifestPath))
    {
        return {
            hasManifest: false,
            declared: [],
            installed: existsSync(join(root, 'node_modules')),
            needsInstall: false,
            error: '项目根没有 `package.json`，无法执行项目自己的 npm script',
        };
    }

    let manifest;

    try
    {
        manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
    }
    catch (error)
    {
        return {
            hasManifest: true,
            declared: [],
            installed: existsSync(join(root, 'node_modules')),
            needsInstall: false,
            error: `项目 package.json 无法解析：${error instanceof Error ? error.message : String(error)}`,
        };
    }

    const declared = [
        ...Object.keys(manifest.dependencies ?? {}),
        ...Object.keys(manifest.devDependencies ?? {}),
        ...Object.keys(manifest.optionalDependencies ?? {}),
    ];
    const installed = existsSync(join(root, 'node_modules'));

    return {
        hasManifest: true,
        declared,
        installed,
        needsInstall: declared.length > 0 && !installed,
        error: null,
    };
}

/**
 * 生成一条可直接复制的安装说明。
 *
 * @param {string} root 项目根目录
 * @returns {string[]} 展示给用户 / 构建日志的行
 */
export function dependencyInstallLines(root)
{
    return [
        `[project] 依赖尚未安装：${root}`,
        `[project] 先运行：cd "${root}"`,
        '[project] 再运行：npm install',
        '[project] 离线环境请使用 npm 缓存或私有 registry。安装完成后再构建 / 发布。',
    ];
}
