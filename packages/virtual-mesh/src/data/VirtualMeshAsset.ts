/**
 * 虚拟几何资产纯数据声明（M2 #1062 Phase A）。
 *
 * 遵循 feng3d 纯数据约定：只含可序列化字段（无 class / 无方法 / import 期零副作用），
 * 资产描述文件（`<name>.virtualmesh.json`）与场景中的 `VirtualMeshRenderer` 组件共用同一份声明。
 * 大资产（`.vgm` / 压缩分片容器 `.vgc`）不入库，仓库只保存描述与路径约定。
 */

/** 资产格式：`auto` 表示按 `assetUrl` 后缀嗅探（运行时会再嗅探文件魔数） */
export type VirtualMeshAssetFormat = 'auto' | 'vgm' | 'vgc';

/** 资源描述文件后缀（保留 `.json` 并在前面加类型标记，遵循 AGENTS.md §14 的后缀约定） */
export const VIRTUAL_MESH_ASSET_FILE_SUFFIX = '.virtualmesh.json';

/** 默认资产描述文件名（不含路径）生成 */
export function virtualMeshAssetFileName(name: string): string
{
    return `${name}${VIRTUAL_MESH_ASSET_FILE_SUFFIX}`;
}

/**
 * 虚拟几何资产描述（纯数据接口）。
 *
 * - `assetUrl`：`.vgm` / `.vgc` 的地址，支持相对路径（相对场景/资产所在目录或项目资源根）；
 * - 其余字段为导入时缓存的元数据（可选），面板/资产浏览器可在不加载大资产时展示；
 * - `assetId` 由编辑器资源系统动态附加，不参与逻辑语义。
 */
export interface VirtualMeshAsset
{
    /** 类型字面量 */
    readonly __type__: 'VirtualMeshAsset';

    /** 资产 URL（相对路径或同源 http(s)/blob URL） */
    readonly assetUrl: string;

    /** 资产格式（缺省 `auto`：按后缀/魔数嗅探） */
    readonly format?: VirtualMeshAssetFormat;

    /** 展示名（缺省取文件名） */
    readonly name?: string;

    /** 资产原始字节数 */
    readonly sourceBytes?: number;

    /** 资产文件 SHA-256（十六进制小写；无 Crypto API 时可省略） */
    readonly sha256?: string;

    /** 源三角形数（`.vgm` 头） */
    readonly sourceTriangles?: number;

    /** 簇总数（`.vgm` 头） */
    readonly totalClusters?: number;

    /** 页总数（`.vgm` 头） */
    readonly totalPages?: number;

    /** 组总数（`.vgm` 头） */
    readonly totalGroups?: number;

    /** 最大 LOD 级别（`.vgm` 头，0 起） */
    readonly maxLodLevel?: number;

    /**
     * 缩略图引用（M2 #1062 Phase B）：相对描述文件目录的路径（如 `<name>.virtualmesh.thumb.svg`）
     * 或 `data:` URL；未提供时编辑器按元数据生成确定性占位缩略图。
     */
    readonly thumbnail?: string;

    /**
     * 编辑器资源编号（资产描述文件 `.meta.guid` / 描述内 `assetId`；#1062 Phase C 支持场景/组件
     * 以 `assetId` 间接引用资产：解析时按 id 查描述取 `assetUrl`，重命名跟随 `.meta`，缺失时回退 `assetUrl`）。
     */
    readonly assetId?: string;
}

/** 资产校验结果 */
export interface VirtualMeshAssetValidation
{
    readonly ok: boolean;
    readonly errors: readonly string[];
}

/** 创建虚拟几何资产纯数据（补默认字段；保留传入的已知可选字段） */
export function createVirtualMeshAsset(options: Partial<Omit<VirtualMeshAsset, '__type__'>> = {}): VirtualMeshAsset
{
    const asset: VirtualMeshAsset = {
        __type__: 'VirtualMeshAsset',
        assetUrl: options.assetUrl ?? '',
        format: options.format ?? 'auto',
        ...(options.name !== undefined ? { name: options.name } : {}),
        ...(options.sourceBytes !== undefined ? { sourceBytes: options.sourceBytes } : {}),
        ...(options.sha256 !== undefined ? { sha256: options.sha256 } : {}),
        ...(options.sourceTriangles !== undefined ? { sourceTriangles: options.sourceTriangles } : {}),
        ...(options.totalClusters !== undefined ? { totalClusters: options.totalClusters } : {}),
        ...(options.totalPages !== undefined ? { totalPages: options.totalPages } : {}),
        ...(options.totalGroups !== undefined ? { totalGroups: options.totalGroups } : {}),
        ...(options.maxLodLevel !== undefined ? { maxLodLevel: options.maxLodLevel } : {}),
        ...(options.thumbnail !== undefined ? { thumbnail: options.thumbnail } : {}),
        ...(options.assetId !== undefined ? { assetId: options.assetId } : {}),
    };

    return asset;
}

/** 判断值是否为虚拟几何资产描述（`__type__ === 'VirtualMeshAsset'`） */
export function isVirtualMeshAsset(value: unknown): value is VirtualMeshAsset
{
    if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
    const record = value as { __type__?: unknown };

    return record.__type__ === 'VirtualMeshAsset';
}

/**
 * 校验资产描述：`assetUrl` 非空、`format` 合法、数值元数据为非负有限数、`sha256` 为 64 位十六进制（若提供）。
 *
 * 仅做数据层校验（不触网、不读文件），供导入脚本、编辑器与运行时加载前复用。
 */
export function validateVirtualMeshAsset(asset: unknown): VirtualMeshAssetValidation
{
    const errors: string[] = [];

    if (!isVirtualMeshAsset(asset))
    {
        return { ok: false, errors: ['不是 VirtualMeshAsset（缺少 __type__: \'VirtualMeshAsset\'）'] };
    }

    const record = asset as unknown as Record<string, unknown>;
    const assetUrl = record.assetUrl;
    const assetId = record.assetId;
    const hasAssetId = typeof assetId === 'string' && assetId.trim() !== '';

    if (assetId !== undefined && typeof assetId !== 'string')
    {
        errors.push('assetId 必须为字符串');
    }

    if (typeof assetUrl !== 'string' || assetUrl.trim() === '')
    {
        // #1062 Phase C：允许仅用 assetId 间接引用资产（assetUrl 可空；两者皆空仍判非法）
        if (!hasAssetId) errors.push('assetUrl 必须为非空字符串（或提供非空 assetId 间接引用）');
    }
    else if (assetUrl.includes('\0'))
    {
        errors.push('assetUrl 不能包含空字符');
    }

    if (record.format !== undefined && record.format !== 'auto' && record.format !== 'vgm' && record.format !== 'vgc')
    {
        errors.push(`format 非法：${String(record.format)}（允许 auto / vgm / vgc）`);
    }

    for (const key of ['sourceBytes', 'sourceTriangles', 'totalClusters', 'totalPages', 'totalGroups', 'maxLodLevel'] as const)
    {
        const value = record[key];

        if (value !== undefined && (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || !Number.isInteger(value)))
        {
            errors.push(`${key} 必须为非负整数（实际：${String(value)}）`);
        }
    }

    if (record.sha256 !== undefined && (typeof record.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(record.sha256)))
    {
        errors.push('sha256 必须为 64 位小写十六进制字符串');
    }

    if (record.name !== undefined && typeof record.name !== 'string')
    {
        errors.push('name 必须为字符串');
    }

    if (record.thumbnail !== undefined && (typeof record.thumbnail !== 'string' || record.thumbnail.trim() === ''))
    {
        errors.push('thumbnail 必须为非空字符串（相对路径或 data URL）');
    }

    return { ok: errors.length === 0, errors };
}

/** 去掉查询串与哈希后的 URL 路径 */
function stripQueryAndHash(url: string): string
{
    const queryIndex = url.indexOf('?');
    const hashIndex = url.indexOf('#');
    let end = url.length;

    if (queryIndex >= 0 && queryIndex < end) end = queryIndex;
    if (hashIndex >= 0 && hashIndex < end) end = hashIndex;

    return url.slice(0, end);
}

/** 按 URL 后缀嗅探资产格式（无法判定返回 `auto`） */
export function detectVirtualMeshAssetFormat(assetUrl: string): VirtualMeshAssetFormat
{
    const pathname = stripQueryAndHash(assetUrl).toLowerCase();

    if (pathname.endsWith('.vgm')) return 'vgm';
    if (pathname.endsWith('.vgc')) return 'vgc';

    return 'auto';
}

/** 允许的 URL 协议前缀（其余按相对路径解析） */
function hasUrlScheme(url: string): boolean
{
    return /^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(url);
}

/**
 * 归一化相对路径：合并冗余的 `.` / `..` 与重复斜杠；不改变前导 `/` 与 URL 协议。
 *
 * @param path 相对或绝对路径
 * @returns 归一化后的路径（`..` 越过根时保留前导 `../`）
 */
export function normalizeVirtualMeshAssetPath(path: string): string
{
    const unified = path.replace(/\\/g, '/');
    const isAbsolute = unified.startsWith('/');
    const segments = unified.split('/');
    const out: string[] = [];

    for (const segment of segments)
    {
        if (segment === '' || segment === '.') continue;
        if (segment === '..')
        {
            if (out.length > 0 && out[out.length - 1] !== '..') out.pop();
            else if (!isAbsolute) out.push('..');
            continue;
        }
        out.push(segment);
    }

    return `${isAbsolute ? '/' : ''}${out.join('/')}`;
}

/**
 * 解析资产使用地址：支持相对路径（相对 `baseUrl` 所在目录）、根路径、同源 http(s) 与 blob/data URL。
 *
 * 例：
 * - `resolveVirtualMeshAssetUrl('virtual-mesh/a.vgm', 'scenes/default.scene.json')` →
 *   `scenes/virtual-mesh/a.vgm`（相对场景目录拼接）；
 * - `resolveVirtualMeshAssetUrl('virtual-mesh/a.vgm')` → `virtual-mesh/a.vgm`；
 * - 绝对 URL / `/` 开头路径原样（归一化）返回。
 *
 * @param assetUrl 资产描述中的地址
 * @param baseUrl 基准（场景/资源文件路径或页面地址）；省略时按当前路径归一化
 * @returns 解析后的地址（空输入返回空串）
 */
export function resolveVirtualMeshAssetUrl(assetUrl: string, baseUrl?: string): string
{
    const trimmed = assetUrl.trim();

    if (trimmed === '') return '';
    if (hasUrlScheme(trimmed)) return trimmed;
    if (trimmed.startsWith('/')) return normalizeVirtualMeshAssetPath(trimmed);

    if (baseUrl === undefined || baseUrl === '')
    {
        return normalizeVirtualMeshAssetPath(trimmed);
    }

    if (hasUrlScheme(baseUrl))
    {
        // 页面/HTTP 基准：交给标准 URL 解析（保留查询串与协议）
        try
        {
            return new URL(trimmed, baseUrl.endsWith('/') ? baseUrl : `${baseUrl.slice(0, baseUrl.lastIndexOf('/') + 1)}`).href;
        }
        catch
        {
            return normalizeVirtualMeshAssetPath(trimmed);
        }
    }

    // 文件路径基准：取所在目录（末尾无斜杠时按文件处理）
    const normalizedBase = baseUrl.endsWith('/')
        ? baseUrl
        : baseUrl.slice(0, Math.max(0, baseUrl.lastIndexOf('/') + 1));

    return normalizeVirtualMeshAssetPath(`${normalizedBase}${trimmed}`);
}

/**
 * 取得资产的有效格式（声明为非 auto 时以声明为准，否则按后缀嗅探，无法判定默认 `vgm`）。
 */
export function resolveVirtualMeshAssetFormat(asset: Pick<VirtualMeshAsset, 'assetUrl' | 'format'>): 'vgm' | 'vgc'
{
    if (asset.format === 'vgm' || asset.format === 'vgc') return asset.format;
    const detected = detectVirtualMeshAssetFormat(asset.assetUrl);

    return detected === 'vgc' ? 'vgc' : 'vgm';
}

/** 取资产展示名（优先 `name`，否则取 URL 文件名） */
export function getVirtualMeshAssetDisplayName(asset: Pick<VirtualMeshAsset, 'assetUrl' | 'name'>): string
{
    if (asset.name !== undefined && asset.name.trim() !== '') return asset.name;
    const pathname = stripQueryAndHash(asset.assetUrl);
    const slash = pathname.lastIndexOf('/');
    const file = slash >= 0 ? pathname.slice(slash + 1) : pathname;

    return file || '(未命名虚拟几何资产)';
}
