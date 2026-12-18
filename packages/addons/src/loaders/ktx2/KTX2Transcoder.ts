/**
 * KTX2 / Basis Universal 贴图转码器（Phase 1 通用场景导入）。
 *
 * 使用 Khronos / Binomial Basis Universal 的 `basis_transcoder.js` + `.wasm`（Apache-2.0），
 * 把 glTF 的 `KHR_texture_basisu` / `.ktx2` 图片转码为 **RGBA8**，直接交给现有
 * `Texture` 路径（`ImageData` 源），因此不依赖 BC/ETC 等 GPU 压缩纹理扩展，PNG/JPG/WebP/AVIF
 * 继续走浏览器原生图片解码。
 *
 * 限制（MVP）：
 * - 仅取 mip0 / layer0 / face0（glTF 2D 贴图语义）；转码为 RGBA8，未走 BC/ETC/ASTC 直传
 *   （VM 的 VTC1 路径已有 BC 直传，StandardMaterial 的压缩纹理上传不在本阶段范围）；
 * - 不支持 KTX2 中 Zstd 超压缩的普通纹理（Basis 超压缩由 transcoder 内部处理）；
 * - 需要在页面中提供 basis transcoder 的 JS/WASM 地址（与 three.js KTX2Loader 的
 *   `setTranscoderPath` 同口径），示例页默认使用 `packages/feng3d/examples/resources/basis/`。
 */
import type { Texture } from '@feng3d/webgpu';

/** Basis transcoder 模块的少量运行时字段（避免依赖第三方类型声明） */
interface BasisTranscoderModule
{
    KTX2File: new (bytes: Uint8Array) => BasisKTX2File;
    initializeBasis?: () => void;
}

interface BasisKTX2File
{
    isValid(): boolean;
    isUASTC(): boolean;
    getWidth(): number;
    getHeight(): number;
    getLevels(): number;
    getLayers(): number;
    getFaces(): number;
    getHasAlpha(): boolean;
    startTranscoding(): boolean;
    getImageTranscodedSizeInBytes(mip: number, layer: number, face: number, format: number): number;
    transcodeImage(dst: Uint8Array, mip: number, layer: number, face: number, format: number, ...args: number[]): boolean;
    close(): void;
    delete(): void;
}

/** Emscripten 工厂函数：传入 `{ wasmBinary }` 后返回 ready Promise（或经 onRuntimeInitialized 通知） */
export type BasisTranscoderFactory = (module: Record<string, unknown>) => Promise<unknown> | unknown;

/**
 * KTX2/Basis 转码器配置。
 *
 * 三种提供方式（任选一种）：
 * - `jsUrl` + `wasmUrl`：页面/静态服务器可访问的 `basis_transcoder.js` / `.wasm`（示例页默认）；
 * - `basisFactory` + `wasmBinary`：调用方自行加载后注入（Node 测试或自定义打包）；
 * - 也可用 `fetchImpl` 替换网络请求（默认 `globalThis.fetch`）。
 */
export interface KTX2TranscoderConfig
{
    /** `basis_transcoder.js` 地址 */
    readonly jsUrl?: string;
    /** `basis_transcoder.wasm` 地址 */
    readonly wasmUrl?: string;
    /** 自定义 fetch（测试/鉴权场景） */
    readonly fetchImpl?: typeof fetch;
    /** 直接注入 BASIS 工厂（跳过 JS 下载/求值） */
    readonly basisFactory?: BasisTranscoderFactory;
    /** 直接注入 WASM 二进制（与 `basisFactory` 搭配或配合 URL 使用） */
    readonly wasmBinary?: ArrayBuffer | Uint8Array;
}

/** 单张 KTX2 转码结果（RGBA8，行主序，长度 = width × height × 4） */
export interface KTX2DecodedImage
{
    readonly width: number;
    readonly height: number;
    readonly rgba: Uint8Array;
    readonly hasAlpha: boolean;
    readonly sourceFormat: 'etc1s' | 'uastc';
}

/** 可复用的 KTX2 转码器实例（一个实例复用同一份 WASM 模块） */
export interface KTX2Transcoder
{
    /** 转码一张 KTX2（`.basis` 也兼容，返回 RGBA8） */
    transcode(bytes: Uint8Array): KTX2DecodedImage;
}

const KTX2_MAGIC = [0xab, 0x4b, 0x54, 0x58, 0x20, 0x32, 0x30, 0xbb, 0x0d, 0x0a, 0x1a, 0x0a] as const;
const BASIS_RGBA32 = 13;

let _transcoderCache: Map<string, Promise<KTX2Transcoder>> | null = null;

/** 惰性缓存（R2：不在模块顶层创建 Map） */
function getTranscoderCache(): Map<string, Promise<KTX2Transcoder>>
{
    if (!_transcoderCache) _transcoderCache = new Map();

    return _transcoderCache;
}

/** 是否为 KTX2 容器魔数（`«KTX 20»`） */
export function isKTX2Bytes(bytes: Uint8Array): boolean
{
    if (bytes.length < KTX2_MAGIC.length) return false;
    for (let i = 0; i < KTX2_MAGIC.length; i++)
    {
        if (bytes[i] !== KTX2_MAGIC[i]) return false;
    }

    return true;
}

/** 在隔离函数作用域内求值 UMD 版 `basis_transcoder.js`，返回 BASIS 工厂 */
function evaluateBasisFactory(source: string): BasisTranscoderFactory
{
    const moduleShim: { exports?: unknown } = { exports: {} };
    const exportsShim = moduleShim.exports;
    // 显式屏蔽 Node 宿主全局：即使测试/SSR 在 Node 中求值也走浏览器分支，且 WASM 二进制由
    // 调用方注入（不需要 Emscripten 的 fs/path 读取），避免 `__dirname`/`require` 泄漏到函数作用域。
    const evaluator = new Function(
        'module',
        'exports',
        'process',
        'require',
        '__dirname',
        '__filename',
        `${source}\n;return module.exports || exports || (typeof BASIS !== 'undefined' ? BASIS : undefined);`,
    );
    const factory = evaluator(moduleShim, exportsShim, undefined, undefined, undefined, undefined);

    if (typeof factory !== 'function')
    {
        throw new Error('KTX2: basis_transcoder.js 求值后未导出 BASIS 工厂函数');
    }

    return factory as BasisTranscoderFactory;
}

async function loadBasisModule(config: KTX2TranscoderConfig): Promise<BasisTranscoderModule>
{
    const fetchImpl = config.fetchImpl ?? fetch;
    let factory = config.basisFactory;
    let wasmBinary = config.wasmBinary;

    if (!factory)
    {
        if (!config.jsUrl)
        {
            throw new Error('KTX2: 未配置 basis_transcoder.js 地址（ktx2.jsUrl / ktx2.basisFactory）');
        }
        const response = await fetchImpl(config.jsUrl);

        if (!response.ok) throw new Error(`KTX2: 加载 ${config.jsUrl} 失败（HTTP ${response.status}）`);
        const source = await response.text();

        factory = evaluateBasisFactory(source);
    }

    if (!wasmBinary)
    {
        if (!config.wasmUrl)
        {
            throw new Error('KTX2: 未配置 basis_transcoder.wasm 地址（ktx2.wasmUrl / ktx2.wasmBinary）');
        }
        const response = await fetchImpl(config.wasmUrl);

        if (!response.ok) throw new Error(`KTX2: 加载 ${config.wasmUrl} 失败（HTTP ${response.status}）`);
        wasmBinary = await response.arrayBuffer();
    }

    const wasmBuffer = wasmBinary instanceof ArrayBuffer
        ? wasmBinary
        : wasmBinary.buffer.slice(wasmBinary.byteOffset, wasmBinary.byteOffset + wasmBinary.byteLength) as ArrayBuffer;

    const module = await new Promise<Record<string, unknown>>((resolve, reject) =>
    {
        const basisModule: Record<string, unknown> = {
            wasmBinary: wasmBuffer,
            onRuntimeInitialized: () => resolve(basisModule),
            onAbort: (reason: unknown) => reject(new Error(`KTX2: basis transcoder WASM 中止：${String(reason)}`)),
        };

        try
        {
            const maybePromise = factory!(basisModule);

            if (maybePromise && typeof (maybePromise as Promise<unknown>).then === 'function')
            {
                (maybePromise as Promise<unknown>).catch(reject);
            }
        }
        catch (error)
        {
            reject(error);
        }
    });

    const typed = module as unknown as BasisTranscoderModule;
    typed.initializeBasis?.();

    if (typeof typed.KTX2File !== 'function')
    {
        throw new Error('KTX2: basis transcoder 版本过旧（缺少 KTX2File）');
    }

    return typed;
}

/**
 * 加载并初始化 KTX2/Basis 转码器（同一 `jsUrl`/`wasmUrl` 只加载一次）。
 *
 * @param config 转码器资源或已加载的工厂/WASM
 * @returns 可复用转码器
 */
export async function loadKTX2Transcoder(config: KTX2TranscoderConfig): Promise<KTX2Transcoder>
{
    if (config.jsUrl && config.wasmUrl && !config.basisFactory && !config.wasmBinary)
    {
        const key = `${config.jsUrl}|${config.wasmUrl}`;
        const cache = getTranscoderCache();
        let pending = cache.get(key);

        if (!pending)
        {
            pending = loadBasisModule(config).then((module) => createTranscoder(module));
            cache.set(key, pending);
        }

        return pending;
    }

    const module = await loadBasisModule(config);

    return createTranscoder(module);
}

function createTranscoder(module: BasisTranscoderModule): KTX2Transcoder
{
    return {
        transcode(bytes: Uint8Array): KTX2DecodedImage
        {
            const file = new module.KTX2File(new Uint8Array(bytes));

            try
            {
                if (!file.isValid()) throw new Error('KTX2: 无效或不受支持的 KTX2/Basis 文件');

                const width = file.getWidth();
                const height = file.getHeight();
                const levelCount = file.getLevels();

                if (!width || !height || !levelCount)
                {
                    throw new Error(`KTX2: 图像尺寸/层级非法（${width}x${height}, levels=${levelCount}）`);
                }
                if (!file.startTranscoding()) throw new Error('KTX2: startTranscoding 失败');

                const byteLength = file.getImageTranscodedSizeInBytes(0, 0, 0, BASIS_RGBA32);
                const rgba = new Uint8Array(byteLength);

                if (!file.transcodeImage(rgba, 0, 0, 0, BASIS_RGBA32, 0, -1, -1))
                {
                    throw new Error('KTX2: transcodeImage(RGBA32) 失败');
                }

                const expected = width * height * 4;
                const out = rgba.length === expected ? rgba : rgba.slice(0, expected);

                return {
                    width,
                    height,
                    rgba: out,
                    hasAlpha: file.getHasAlpha(),
                    sourceFormat: file.isUASTC() ? 'uastc' : 'etc1s',
                };
            }
            finally
            {
                file.close();
                file.delete();
            }
        },
    };
}

/**
 * 把 RGBA8 像素包装为引擎可直接上传的 `Texture`（`rgba8unorm` + mipmap）。
 *
 * 使用 `new ImageData(width, height)` 后 `data.set`（而非 4 参数构造），兼容 Node 测试里的
 * 最小 ImageData stub 与浏览器原生 ImageData。
 */
export function createTextureFromRgba(width: number, height: number, rgba: Uint8Array): Texture
{
    if (typeof ImageData === 'undefined')
    {
        throw new Error('KTX2: 当前环境没有 ImageData，无法把转码结果包装为运行期 Texture');
    }
    const imageData = new ImageData(width, height);

    imageData.data.set(rgba);

    return {
        descriptor: {
            label: 'KTX2Decoded',
            size: [width, height],
            format: 'rgba8unorm',
            generateMipmap: true,
        },
        sources: [{ image: imageData }],
    };
}
