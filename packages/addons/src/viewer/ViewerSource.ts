/**
 * `<feng3d-viewer>` 的资源加载（issue #125）。
 *
 * 一个 `src` 可以是两种东西：
 * - **模型**：`.glb` / `.gltf`（走 {@link loadGLTFWithExternalBuffersFromUrl}，含外部 buffer 取回）；
 * - **场景**：feng3d 的纯数据场景 JSON（`.f.scene.json` 等），由 `serialization.deserialize`
 *   还原成 `Object3D` 数据树。
 *
 * 后缀只用于**分流**，内容仍按事实判定：`.json` 也可能是一份 glTF 文档（带 `asset.version`），
 * 这时按 glTF 解析，避免「文件名对了、内容不对」时走到错误的反序列化器上。
 */
import { serialization } from 'feng3d';
import type { Object3D } from 'feng3d';
import { loadGLTFWithExternalBuffersFromUrl, parseGLTF } from '../loaders/GLTFLoader';

/** 加载结果的类别 */
export type ViewerSourceKind = 'model' | 'scene';

/** 加载后的场景内容 */
export interface ViewerSource
{
    /** 来源类别：模型（glTF）或场景（feng3d 场景 JSON） */
    readonly kind: ViewerSourceKind;
    /** 内容根节点（不包含查看器自己生成的相机 / 灯光） */
    readonly root: Object3D;
}

/**
 * 加载 `src` 指向的场景或模型。
 *
 * @param src 资源地址（相对地址按当前页面解析，由 `fetch` 负责）
 * @returns 内容根节点与来源类别
 * @throws 网络失败、HTTP 非 2xx、JSON 非法或内容既不是 glTF 也不是 feng3d 场景时抛出
 */
export async function loadViewerSource(src: string): Promise<ViewerSource>
{
    const pathname = resolvePathname(src);

    if (pathname.endsWith('.glb') || pathname.endsWith('.gltf'))
    {
        const result = await loadGLTFWithExternalBuffersFromUrl(src);

        return { kind: 'model', root: result.root };
    }

    const response = await fetch(src);
    if (!response.ok)
    {
        throw new Error(`feng3d-viewer: 加载 "${src}" 失败（HTTP ${response.status} ${response.statusText}）`);
    }

    const text = await response.text();
    const json = parseJson(text, src);

    if (isGltfDocument(json))
    {
        // `.json` 后缀的 glTF：没有外部 buffer 的解析基准可用，只支持自包含文档
        return { kind: 'model', root: parseGLTF(text, undefined, src).root };
    }

    const root = serialization.deserialize<Object3D>(json as never);
    if (!isObject3D(root))
    {
        throw new Error(`feng3d-viewer: "${src}" 不是有效的 feng3d 场景或 glTF 模型`);
    }

    return { kind: 'scene', root };
}

/** 场景 / 模型都可能出现的顶层字段（只用于分流，不参与反序列化） */
interface ViewerSourceJson
{
    readonly __type__?: string;
    readonly asset?: { readonly version?: string };
}

/** 解析 JSON，错误信息带上来源地址 */
function parseJson(text: string, src: string): ViewerSourceJson
{
    try
    {
        return JSON.parse(text) as ViewerSourceJson;
    }
    catch (error)
    {
        throw new Error(`feng3d-viewer: "${src}" 不是合法 JSON（${error instanceof Error ? error.message : String(error)}）`);
    }
}

/** 是否是 glTF JSON 文档（GLB 已由后缀分流） */
function isGltfDocument(json: ViewerSourceJson): boolean
{
    return typeof json.asset === 'object' && json.asset !== null && typeof json.asset.version === 'string';
}

/** 反序列化结果是否是 Object3D 根 */
function isObject3D(value: unknown): value is Object3D
{
    return typeof value === 'object' && value !== null && (value as ViewerSourceJson).__type__ === 'Object3D';
}

/** 取 URL 的路径部分（小写），并去掉查询串 / hash 对后缀判断的干扰 */
function resolvePathname(src: string): string
{
    try
    {
        const base = typeof document === 'undefined' ? 'http://localhost/' : document.baseURI;

        return new URL(src, base).pathname.toLowerCase();
    }
    catch
    {
        return src.toLowerCase();
    }
}
