/**
 * 项目资源导入 / 引用解析 / 缩略图（M2 #1062 Phase B）。
 *
 * 职责：
 * - 浏览器侧最小导入入口：把本地 `.vgm` / `.vgc` 写入宿主项目 `Assets/virtual-mesh/`，
 *   生成 `.virtualmesh.json` 描述（含头元数据 / sha256 / 缩略图引用）与确定性 SVG 缩略图；
 * - 项目资源引用解析：把 `virtual-mesh/<name>`、`Assets/virtual-mesh/<name>`、
 *   `../Assets/virtual-mesh/<name>`、`<name>.virtualmesh.json` 等引用解析为运行时可 fetch 的
 *   `virtual-mesh/<file>` URL（宿主静态服务把 `/virtual-mesh/*` 映射到项目目录并支持 Range 206）；
 * - 缩略图：优先读取描述引用的 SVG，缺失时按元数据生成确定性占位 SVG（可复现）；
 * - 项目资产清单：读取 `Assets/virtual-mesh/*.virtualmesh.json` 与原始 `.vgm`/`.vgc` 供面板/检查器选择。
 *
 * 无宿主（dev / 静态 Pages）时写入/枚举如实返回空/抛出说明；纯映射与缩略图函数无副作用可单测。
 */
import {
    createVirtualMeshAsset,
    detectVirtualMeshAssetFormat,
    normalizeVirtualMeshAssetPath,
    parseVgcBootstrapHeader,
    parseVgmHeader,
    validateVirtualMeshAsset,
    type VirtualMeshAsset,
} from '@feng3d/virtual-mesh';
import { isHostAvailable } from './EditorRS';
import { HostFS } from './HostFS';
import { resolvePreviewAssetUrl } from '../feng3d/virtualMeshPreview';

/** 项目虚拟几何资产目录（项目内相对路径，正斜杠） */
export const VIRTUAL_MESH_PROJECT_DIR = 'Assets/virtual-mesh';

/** 项目虚拟几何缩略图后缀（保留 `.svg` 并带类型标记） */
export const VIRTUAL_MESH_THUMB_SUFFIX = '.virtualmesh.thumb.svg';

/** 项目文件系统能力（HostFS 满足；单测可注入） */
export interface VirtualMeshProjectFS
{
    exists(path: string): Promise<boolean>;
    isDirectory?(path: string): Promise<boolean>;
    readdirWithTypes?(path: string): Promise<{ name: string; directory: boolean }[]>;
    readdir?(path: string): Promise<string[]>;
    readString(path: string): Promise<string>;
    readArrayBuffer(path: string): Promise<ArrayBuffer>;
    writeString(path: string, content: string): Promise<void>;
    writeArrayBuffer(path: string, content: ArrayBuffer): Promise<void>;
}

/** 依赖注入（测试用；缺省使用宿主 FS 与宿主可用状态） */
export interface VirtualMeshProjectDeps
{
    readonly fs?: VirtualMeshProjectFS;
    readonly hostAvailable?: boolean;
}

/** 项目虚拟几何资产条目（面板 / 检查器选择） */
export interface ProjectVirtualMeshAssetEntry
{
    /** 描述文件或原始资产的项目内相对路径 */
    readonly descriptorPath: string;
    /** 资产描述（纯数据） */
    readonly asset: VirtualMeshAsset;
    /** 运行期 URL（`virtual-mesh/<file>`；外部 URL 原样） */
    readonly runtimeUrl: string;
    /** 缩略图 data URL（描述引用 SVG 或确定性占位） */
    readonly thumbnailDataUrl: string;
    /** 来源：描述文件 / 原始资产文件 */
    readonly source: 'descriptor' | 'raw';
}

/** 导入结果 */
export interface VirtualMeshProjectImportResult
{
    readonly descriptorPath: string;
    readonly assetPath: string;
    readonly thumbnailPath: string;
    readonly asset: VirtualMeshAsset;
    readonly runtimeUrl: string;
    readonly thumbnailDataUrl: string;
    /** 导入元数据（来自 `.vgm`/`.vgc` 头） */
    readonly metadata: VirtualMeshImportMetadata;
    /** sha256（环境无 SubtleCrypto 时为 null） */
    readonly sha256: string | null;
}

/** 导入时解析到的头元数据 */
export interface VirtualMeshImportMetadata
{
    readonly sourceBytes: number;
    readonly sourceTriangles: number;
    readonly totalClusters: number;
    readonly totalPages: number;
    readonly totalGroups: number;
    readonly maxLodLevel: number;
}

let defaultHostFS: VirtualMeshProjectFS | null = null;

function getDefaultHostFS(): VirtualMeshProjectFS
{
    if (!defaultHostFS) defaultHostFS = new HostFS() as unknown as VirtualMeshProjectFS;

    return defaultHostFS;
}

function resolveDeps(deps?: VirtualMeshProjectDeps): { fs: VirtualMeshProjectFS; hostAvailable: boolean }
{
    return {
        fs: deps?.fs ?? getDefaultHostFS(),
        hostAvailable: deps?.hostAvailable ?? isHostAvailable(),
    };
}

/** 是否为外部地址（协议 / 协议相对 / data / blob） */
function isExternalUrl(url: string): boolean
{
    return /^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(url);
}

/** 把引用规范成项目内相对路径（`../` / `./` 相对基准目录解析；`Assets/...` 视为项目根） */
function toProjectReferencePath(unified: string, baseDir?: string): string
{
    if (unified.startsWith('/')) return normalizeVirtualMeshAssetPath(unified.slice(1));
    if (unified.startsWith('Assets/')) return normalizeVirtualMeshAssetPath(unified);
    if (unified.startsWith('./') || unified.startsWith('../'))
    {
        return baseDir ? normalizeVirtualMeshAssetPath(`${baseDir}/${unified}`) : normalizeVirtualMeshAssetPath(unified);
    }

    return baseDir ? normalizeVirtualMeshAssetPath(`${baseDir}/${unified}`) : normalizeVirtualMeshAssetPath(unified);
}

/** 从路径取文件名（兼容 `/` 与 `\`） */
function baseName(path: string): string
{
    const unified = path.replace(/\\/g, '/');
    const index = unified.lastIndexOf('/');

    return index >= 0 ? unified.slice(index + 1) : unified;
}

/** 从项目内路径取目录（无目录返回空串） */
function dirName(path: string): string
{
    const unified = path.replace(/\\/g, '/');
    const index = unified.lastIndexOf('/');

    return index > 0 ? unified.slice(0, index) : '';
}

/** 项目内相对路径 → 运行期 URL（`Assets/virtual-mesh/...` → `virtual-mesh/...`） */
export function projectPathToVirtualMeshRuntimeUrl(projectPath: string): string | null
{
    const normalized = normalizeVirtualMeshAssetPath(projectPath);
    const prefix = `${VIRTUAL_MESH_PROJECT_DIR}/`;

    if (normalized.startsWith(prefix))
    {
        return `virtual-mesh/${normalized.slice(prefix.length)}`;
    }

    return null;
}

/**
 * 纯映射引用（不读宿主的同步部分）：把常见引用映射为 `virtual-mesh/<file>` 或保持外部 URL。
 * 无法映射时返回 null（调用方再用 `resolveVirtualMeshRuntimeReference` 异步解析或页面相对路径）。
 *
 * @param assetUrl 组件/描述中的引用
 * @param baseDir 解析相对路径的基准目录（项目内相对目录，如 `Assets/virtual-mesh` 或 `scenes`）
 */
export function resolveVirtualMeshReferenceSync(assetUrl: string, baseDir?: string): string | null
{
    const trimmed = assetUrl.trim();

    if (trimmed === '') return null;
    if (isExternalUrl(trimmed)) return trimmed;

    const unified = trimmed.replace(/\\/g, '/');

    if (unified.startsWith('virtual-mesh/')) return normalizeVirtualMeshAssetPath(unified);

    const projectPath = toProjectReferencePath(unified, baseDir);
    const mapped = projectPathToVirtualMeshRuntimeUrl(projectPath);

    if (mapped) return mapped;

    // 相对路径本身指向 `virtual-mesh/`（例如 `../virtual-mesh/x.vgm`）
    if (projectPath.startsWith('virtual-mesh/')) return projectPath;

    return null;
}

/**
 * 解析资产引用为运行时可 fetch 的 URL。
 *
 * 支持：外部 URL（原样）、`virtual-mesh/<name>`、`Assets/virtual-mesh/<name>`、
 * 相对场景/资源的 `../Assets/virtual-mesh/<name>`、以及 `.virtualmesh.json` 描述引用
 * （宿主可用时读取描述取其 `assetUrl` 再解析）。
 *
 * @param assetUrl 引用
 * @param baseDir 基准目录（项目内相对，如描述文件所在目录或场景目录）
 * @param deps 依赖注入
 * @returns 运行期 URL；无法映射时回退页面相对地址解析
 */
export async function resolveVirtualMeshRuntimeReference(
    assetUrl: string,
    baseDir?: string,
    deps?: VirtualMeshProjectDeps,
): Promise<string>
{
    const trimmed = assetUrl.trim();

    if (trimmed === '') return '';
    if (isExternalUrl(trimmed)) return trimmed;

    const { fs, hostAvailable } = resolveDeps(deps);
    const unified = trimmed.replace(/\\/g, '/');

    if (unified.endsWith('.virtualmesh.json'))
    {
        const descriptorPath = toProjectReferencePath(unified, baseDir);

        if (hostAvailable && !descriptorPath.startsWith('..'))
        {
            try
            {
                if (await fs.exists(descriptorPath))
                {
                    const text = await fs.readString(descriptorPath);
                    const parsed = JSON.parse(text) as VirtualMeshAsset;

                    if (validateVirtualMeshAsset(parsed).ok)
                    {
                        return await resolveVirtualMeshRuntimeReference(parsed.assetUrl, dirName(descriptorPath), deps);
                    }
                }
            }
            catch
            {
                // 描述读取失败 → 回退页面相对解析
            }
        }
    }

    const mapped = resolveVirtualMeshReferenceSync(trimmed, baseDir);

    if (mapped) return mapped;

    return resolvePreviewAssetUrl(trimmed);
}

/** 确定性字符串哈希（FNV-1a 32 位，用于缩略图线框占位） */
function hashString(text: string): number
{
    let hash = 0x811c9dc5;

    for (let i = 0; i < text.length; i++)
    {
        hash ^= text.charCodeAt(i);
        hash = Math.imul(hash, 0x01000193) >>> 0;
    }

    return hash >>> 0;
}

function escapeXml(text: string): string
{
    return text
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&apos;');
}

/**
 * 生成确定性占位缩略图 SVG（不依赖时间/随机数；同输入同输出，可复现）。
 *
 * @param asset 资产描述（使用 name/assetUrl/元数据派生画面与文字）
 */
export function createVirtualMeshThumbnailSvg(asset: VirtualMeshAsset): string
{
    const seed = hashString(`${asset.name ?? ''}|${asset.assetUrl}|${asset.sourceTriangles ?? 0}|${asset.totalClusters ?? 0}`);
    const points: string[] = [];
    const count = 10;

    for (let i = 0; i < count; i++)
    {
        const a = ((seed >>> (i % 24)) & 0xff) / 255 * Math.PI * 2;
        const r = 0.32 + ((seed >>> ((i * 3) % 24)) & 0x3f) / 0x3f * 0.18;
        const x = 80 + Math.cos(a) * r * 70;
        const y = 56 + Math.sin(a) * r * 42;

        points.push(`${x.toFixed(1)},${y.toFixed(1)}`);
    }
    const name = escapeXml(asset.name ?? baseName(asset.assetUrl) ?? 'VirtualMesh');
    const format = escapeXml((asset.format ?? detectVirtualMeshAssetFormat(asset.assetUrl)).toUpperCase());
    const tri = asset.sourceTriangles !== undefined ? `${asset.sourceTriangles.toLocaleString()} tri` : '-';
    const clusters = asset.totalClusters !== undefined ? `${asset.totalClusters} clusters` : '-';

    return [
        '<svg xmlns="http://www.w3.org/2000/svg" width="160" height="120" viewBox="0 0 160 120">',
        '<defs><linearGradient id="bg" x1="0" y1="0" x2="1" y2="1">',
        '<stop offset="0" stop-color="#1f2a3a"/><stop offset="1" stop-color="#0d1118"/>',
        '</linearGradient></defs>',
        '<rect width="160" height="120" rx="6" fill="url(#bg)"/>',
        '<polygon points="' + points.join(' ') + '" fill="none" stroke="#6fb3ff" stroke-width="1.2" opacity="0.85"/>',
        '<polyline points="' + points.slice(0, 5).join(' ') + '" fill="none" stroke="#ffd27a" stroke-width="0.9" opacity="0.7"/>',
        `<text x="8" y="16" fill="#e8eef7" font-family="monospace" font-size="9">${name}</text>`,
        `<text x="8" y="108" fill="#9fb3cc" font-family="monospace" font-size="8">${format} · ${tri} · ${clusters}</text>`,
        '</svg>',
    ].join('');
}

/** 缩略图 SVG → data URL */
export function svgToDataUrl(svg: string): string
{
    return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
}

/** 生成确定性占位缩略图 data URL */
export function createVirtualMeshThumbnailDataUrl(asset: VirtualMeshAsset): string
{
    return svgToDataUrl(createVirtualMeshThumbnailSvg(asset));
}

/**
 * 读取资产缩略图 data URL：`data:` 原样；相对路径读取项目内 SVG；缺失时生成确定性占位图。
 *
 * @param asset 资产描述
 * @param descriptorPath 描述文件项目内路径（解析相对缩略图路径）
 * @param deps 依赖注入
 */
export async function loadVirtualMeshThumbnailDataUrl(
    asset: VirtualMeshAsset,
    descriptorPath?: string,
    deps?: VirtualMeshProjectDeps,
): Promise<string>
{
    const thumbnail = asset.thumbnail?.trim() ?? '';

    if (thumbnail.startsWith('data:')) return thumbnail;
    if (thumbnail !== '' && descriptorPath)
    {
        const { fs, hostAvailable } = resolveDeps(deps);
        const thumbPath = normalizeVirtualMeshAssetPath(`${dirName(descriptorPath)}/${thumbnail}`);

        if (hostAvailable)
        {
            try
            {
                if (await fs.exists(thumbPath))
                {
                    const content = await fs.readString(thumbPath);

                    if (thumbPath.toLowerCase().endsWith('.svg') || content.trimStart().startsWith('<svg'))
                    {
                        return svgToDataUrl(content);
                    }
                }
            }
            catch
            {
                // 读取失败用占位图（可复现）
            }
        }
    }

    return createVirtualMeshThumbnailDataUrl(asset);
}

/** 解析导入文件的头元数据并校验格式（`.vgm` 用 VGM3 头；`.vgc` 用 VGC1 引导头） */
export function parseVirtualMeshImportMetadata(bytes: ArrayBuffer, fileName: string): VirtualMeshImportMetadata
{
    const ext = fileName.toLowerCase().endsWith('.vgc') ? '.vgc' : (fileName.toLowerCase().endsWith('.vgm') ? '.vgm' : '');

    if (ext === '') throw new Error(`仅支持 .vgm / .vgc 资产：${fileName}`);
    if (bytes.byteLength < 16) throw new Error(`资产文件过小（${bytes.byteLength} B）：${fileName}`);

    if (ext === '.vgm')
    {
        const header = parseVgmHeader(bytes);

        return {
            sourceBytes: bytes.byteLength,
            sourceTriangles: header.sourceTriangleCount,
            totalClusters: header.totalClusters,
            totalPages: header.totalPages,
            totalGroups: header.totalGroups,
            maxLodLevel: header.maxLodLevel,
        };
    }
    const prefix = new Uint8Array(bytes, 0, Math.min(bytes.byteLength, 256));
    const header = parseVgcBootstrapHeader(prefix, bytes.byteLength);

    return {
        sourceBytes: bytes.byteLength,
        sourceTriangles: header.sourceTriangleCount,
        totalClusters: header.totalClusters,
        totalPages: header.totalPages,
        totalGroups: header.totalGroups,
        maxLodLevel: header.maxLodLevel,
    };
}

/** 计算 SHA-256（十六进制小写；无 SubtleCrypto 时返回 null） */
async function computeSha256Hex(bytes: ArrayBuffer): Promise<string | null>
{
    try
    {
        const subtle = globalThis.crypto?.subtle;

        if (!subtle) return null;
        const digest = await subtle.digest('SHA-256', bytes);
        const view = new Uint8Array(digest);
        let out = '';

        for (let i = 0; i < view.length; i++) out += view[i].toString(16).padStart(2, '0');

        return out;
    }
    catch
    {
        return null;
    }
}

/** 清洗导入文件名（去扩展名与路径；非法字符替换为 `_`） */
export function sanitizeVirtualMeshImportName(fileName: string): { baseName: string; ext: '.vgm' | '.vgc' }
{
    const clean = baseName(fileName.trim());
    const lower = clean.toLowerCase();
    const ext = lower.endsWith('.vgc') ? '.vgc' : (lower.endsWith('.vgm') ? '.vgm' : '');

    if (ext === '') throw new Error(`仅支持 .vgm / .vgc 资产：${fileName}`);
    const rawBase = clean.slice(0, -4);
    const safeBase = rawBase.replace(/[^A-Za-z0-9._-]/g, '_').replace(/^\.+/, '');

    if (safeBase === '' || safeBase === '.' || safeBase === '..')
    {
        throw new Error(`非法资产名：${fileName}`);
    }

    return { baseName: safeBase, ext };
}

/**
 * 导入本地虚拟几何资产到宿主项目（浏览器侧最小导入入口）。
 *
 * 写入项目 `Assets/virtual-mesh/`：源资产文件 + `.virtualmesh.json` 描述 + 确定性 SVG 缩略图。
 *
 * @param fileName 原始文件名（用于推导资产名与扩展名）
 * @param bytes 资产字节
 * @param deps 依赖注入
 */
export async function importVirtualMeshToProject(
    fileName: string,
    bytes: ArrayBuffer,
    deps?: VirtualMeshProjectDeps,
): Promise<VirtualMeshProjectImportResult>
{
    const { fs, hostAvailable } = resolveDeps(deps);

    if (!hostAvailable)
    {
        throw new Error('未连接宿主项目：请用 `node packages/editor/bin/serve.mjs --project <目录>`（或 --new）打开项目后再导入；当前仅支持本地预览');
    }
    const { baseName: name, ext } = sanitizeVirtualMeshImportName(fileName);
    const metadata = parseVirtualMeshImportMetadata(bytes, fileName);
    const sha256 = await computeSha256Hex(bytes);
    const assetFileName = `${name}${ext}`;
    const descriptorPath = `${VIRTUAL_MESH_PROJECT_DIR}/${name}.virtualmesh.json`;
    const thumbnailName = `${name}${VIRTUAL_MESH_THUMB_SUFFIX}`;
    const thumbnailPath = `${VIRTUAL_MESH_PROJECT_DIR}/${thumbnailName}`;
    const assetPath = `${VIRTUAL_MESH_PROJECT_DIR}/${assetFileName}`;
    const asset = createVirtualMeshAsset({
        assetUrl: `virtual-mesh/${assetFileName}`,
        format: ext === '.vgm' ? 'vgm' : 'vgc',
        name: fileName,
        sourceBytes: metadata.sourceBytes,
        ...(sha256 ? { sha256 } : {}),
        sourceTriangles: metadata.sourceTriangles,
        totalClusters: metadata.totalClusters,
        totalPages: metadata.totalPages,
        totalGroups: metadata.totalGroups,
        maxLodLevel: metadata.maxLodLevel,
        thumbnail: thumbnailName,
    });
    const validation = validateVirtualMeshAsset(asset);

    if (!validation.ok) throw new Error(`资产描述校验失败：${validation.errors.join('；')}`);

    const thumbnailSvg = createVirtualMeshThumbnailSvg(asset);

    await fs.writeArrayBuffer(assetPath, bytes);
    await fs.writeString(thumbnailPath, thumbnailSvg);
    await fs.writeString(descriptorPath, `${JSON.stringify(asset, null, 4)}\n`);

    return {
        descriptorPath,
        assetPath,
        thumbnailPath,
        asset,
        runtimeUrl: asset.assetUrl,
        thumbnailDataUrl: svgToDataUrl(thumbnailSvg),
        metadata,
        sha256,
    };
}

/** 列目录（兼容只有 `readdir` 或只有 `readdirWithTypes` 的 FS） */
async function listDirEntries(fs: VirtualMeshProjectFS, dir: string): Promise<{ name: string; directory: boolean }[]>
{
    if (fs.readdirWithTypes)
    {
        return await fs.readdirWithTypes(dir);
    }
    if (fs.readdir && fs.isDirectory)
    {
        const names = await fs.readdir(dir);
        const out: { name: string; directory: boolean }[] = [];

        for (const name of names)
        {
            out.push({ name, directory: await fs.isDirectory(`${dir}/${name}`) });
        }

        return out;
    }

    return [];
}

/**
 * 列出项目中的虚拟几何资产（描述文件优先；同时列出未建描述的原始 `.vgm`/`.vgc`）。
 *
 * @param deps 依赖注入
 */
export async function listProjectVirtualMeshAssets(deps?: VirtualMeshProjectDeps): Promise<ProjectVirtualMeshAssetEntry[]>
{
    const { fs, hostAvailable } = resolveDeps(deps);

    if (!hostAvailable) return [];
    let entries: { name: string; directory: boolean }[];

    try
    {
        if (!await fs.exists(VIRTUAL_MESH_PROJECT_DIR)) return [];
        entries = await listDirEntries(fs, VIRTUAL_MESH_PROJECT_DIR);
    }
    catch
    {
        return [];
    }

    const results: ProjectVirtualMeshAssetEntry[] = [];
    const described = new Set<string>();

    for (const entry of entries)
    {
        if (entry.directory || !entry.name.endsWith('.virtualmesh.json')) continue;
        const descriptorPath = `${VIRTUAL_MESH_PROJECT_DIR}/${entry.name}`;

        try
        {
            const parsed = JSON.parse(await fs.readString(descriptorPath)) as VirtualMeshAsset;

            if (!validateVirtualMeshAsset(parsed).ok) continue;
            const runtimeUrl = resolveVirtualMeshReferenceSync(parsed.assetUrl, VIRTUAL_MESH_PROJECT_DIR) ?? parsed.assetUrl;
            const thumbnailDataUrl = await loadVirtualMeshThumbnailDataUrl(parsed, descriptorPath, deps);

            described.add(baseName(runtimeUrl));
            results.push({
                descriptorPath,
                asset: parsed,
                runtimeUrl,
                thumbnailDataUrl,
                source: 'descriptor',
            });
        }
        catch
        {
            // 单条描述损坏不影响其它资产列出
        }
    }

    // 未建描述的原始资产（.vgm / .vgc）也列出（仅记录大小/头元数据，出错跳过）
    for (const entry of entries)
    {
        if (entry.directory) continue;
        const lower = entry.name.toLowerCase();

        if (!lower.endsWith('.vgm') && !lower.endsWith('.vgc')) continue;
        if (described.has(entry.name)) continue;
        const assetPath = `${VIRTUAL_MESH_PROJECT_DIR}/${entry.name}`;

        try
        {
            const bytes = await fs.readArrayBuffer(assetPath);
            const metadata = parseVirtualMeshImportMetadata(bytes, entry.name);
            const asset = createVirtualMeshAsset({
                assetUrl: `virtual-mesh/${entry.name}`,
                format: lower.endsWith('.vgc') ? 'vgc' : 'vgm',
                name: entry.name,
                sourceBytes: metadata.sourceBytes,
                sourceTriangles: metadata.sourceTriangles,
                totalClusters: metadata.totalClusters,
                totalPages: metadata.totalPages,
                totalGroups: metadata.totalGroups,
                maxLodLevel: metadata.maxLodLevel,
            });

            results.push({
                descriptorPath: assetPath,
                asset,
                runtimeUrl: asset.assetUrl,
                thumbnailDataUrl: createVirtualMeshThumbnailDataUrl(asset),
                source: 'raw',
            });
        }
        catch
        {
            // 非法/无法读取的原始文件跳过
        }
    }

    results.sort((a, b) => (a.asset.name ?? a.descriptorPath).localeCompare(b.asset.name ?? b.descriptorPath));

    return results;
}
