import { anyEmitter } from '@feng3d/event';
import type { IEventTarget } from '@feng3d/event';
import { pathUtils } from '@feng3d/filesystem';
import { mathUtilNewUuid } from '@feng3d/math';
import { path } from '@feng3d/path';
import { serialize } from '@feng3d/serialization';
import { ticker } from 'feng3d';
import { AssetMeta } from './AssetMeta';
import { AssetType } from 'feng3d';
import type { FolderAsset } from './FolderAsset';
import { ReadRS } from './rs/ReadRS';
import { ReadWriteRS } from './rs/ReadWriteRS';

declare global
{
    interface MixinsAssetTypeClassMap
    {

    }
}

export function getAssetTypeClass<K extends keyof AssetTypeClassMap>(type: K)
{
    return assetTypeClassMap[type];
}

export function setAssetTypeClass<K extends keyof AssetTypeClassMap>(type: K, cls: AssetTypeClassMap[K])
{
    assetTypeClassMap[type] = cls;
}

export interface AssetTypeClassMap extends MixinsAssetTypeClassMap
{
}

export const assetTypeClassMap: AssetTypeClassMap = <any>{};

/**
 * feng3d资源
 */
export abstract class FileAsset
{
    /**
     * 资源路径
     */
    @serialize
    assetPath: string;

    /**
     * 资源编号
     */
    @serialize
    assetId: string;

    /**
     * 资源元标签，该对象也用来判断资源是否被加载，值为null表示未加载，否则已加载。
     *
     * 并且该对象还会用于存储主文件无法存储的数据，比如 TextureAsset 中存储了 Texture2D 信息
     */
    meta: AssetMeta;

    /**
     * 资源系统
     *
     * 加载或者创建该资源的资源系统
     */
    rs: ReadWriteRS;

    /**
     * 资源类型，由具体对象类型决定
     */
    assetType: AssetType;

    /**
     * 是否已加载
     */
    isLoaded = false;

    /**
     * 是否正在加载中
     */
    isLoading = false;

    /**
     * 文件后缀
     */
    get extenson()
    {
        console.assert(!!this.assetPath);
        const ext = path.extname(this.assetPath);

        return ext;
    }

    /**
     * 父资源
     */
    get parentAsset()
    {
        const dir = path.dirname(this.assetPath);
        const parent = this.rs.getAssetByPath(dir) as FolderAsset;

        return parent;
    }

    /**
     * 文件名称
     *
     * 不包含后缀
     */
    get fileName()
    {
        console.assert(!!this.assetPath);
        const fn = pathUtils.nameWithOutExt(this.assetPath);

        return fn;
    }

    /**
     * 资源对象
     */
    data: any;

    /**
     * 初始化资源
     */
    initAsset()
    {
    }

    /**
     * 获取资源数据
     */
    async getAssetData()
    {
        if (!this.isLoaded)
        {
            await this.read();
        }
        const assetData = this._getAssetData();

        return assetData;
    }

    /**
     * 资源已加载时获取资源数据，内部使用
     */
    protected _getAssetData()
    {
        return this.data;
    }

    /**
     * 读取资源
     */
    async read()
    {
        if (this.isLoaded)
        {
            return;
        }
        const eventtype = 'loaded';
        if (this.isLoading)
        {
            await new Promise((resolve) =>
            {
                anyEmitter.once(this as IEventTarget, eventtype, () =>
                {
                    this.isLoaded = true;
                    this.isLoading = false;
                    resolve(undefined);
                });
            });

            return;
        }
        this.isLoading = true;

        await this.readMeta();
        await this.readFile();
        anyEmitter.emit(this as IEventTarget, eventtype);
    }

    /**
     * 写入资源
     */
    async write()
    {
        this.meta.mtimeMs = Date.now();
        await this.writeMeta();
        await this.saveFile();
    }

    /**
     * 删除资源
     */
    async delete()
    {
        // 删除 meta 文件
        await this.deleteMeta();
        await this.deleteFile();
        // 删除映射
        ReadRS.rs.deleteAssetById(this.assetId);
    }

    /**
     * 读取资源预览图标
     */
    async readPreview()
    {
        if (this._preview)
        {
            return this._preview;
        }
        const image = await this.rs.fs.readImage(this.previewPath);
        this._preview = image;

        return image;
    }

    /**
     * 读取资源预览图标
     *
     * @param image 预览图
     */
    async writePreview(image: HTMLImageElement)
    {
        if (this._preview === image)
        {
            return;
        }
        this._preview = image;
        await this.rs.fs.writeImage(this.previewPath, image);
    }

    /**
     * 删除资源预览图标
     */
    async deletePreview()
    {
        await this.rs.fs.deleteFile(this.previewPath);
    }

    /**
     * 读取文件
     */
    abstract readFile(): Promise<void>;

    /**
     * 保存文件
     */
    abstract saveFile(): Promise<void>;

    /**
     * 删除文件
     */
    protected async deleteFile()
    {
        await this.rs.fs.deleteFile(this.assetPath);

        // 延迟一帧判断该资源是否被删除，排除移动文件时出现的临时删除情况
        ticker.once(1000, () =>
        {
            // 这里是「探测资源是否还在索引里」，用不抛的入口（#686 契约：getAssetById 不存在即抛）
            if (!this.rs.getAssetByIdOrNull(this.assetId))
            {
                this.deletePreview();
            }
        });
    }

    /**
     * 元标签路径
     */
    protected get metaPath()
    {
        return `${this.assetPath}.meta`;
    }

    /**
     * 从 `.meta` 恢复资源编号（打开已有项目 / 扫描目录时用，`#686` 阶段 B3）
     *
     * `read()` 内部也会调 `readMeta()`，但**扫描阶段不读文件**（`ReadRS.init()` 只反序列化
     * `resource.json`）——不显式恢复的话，索引会按 `undefined` 建键，整个目录的资源挤在同一个
     * 键上互相覆盖。这是「一整个目录首次打开」与「单个资源读取」的差别。
     */
    async restoreAssetId()
    {
        await this.readMeta();
    }

    /**
     * 读取元标签（同时恢复 `assetId`）
     *
     * **id 从这里恢复**（`#686` 阶段 B1/B3）。为什么必须做：`assetId` **不是**每次打开时
     * 新生成的 —— 序列化里写的 `assetId`（`AssetData` 的 `assetPropertySign`）就是
     * `.meta.guid`，两边**必须对上**。少了这一步，打开已有项目时每个资源的 id 都是
     * `undefined`，以 id 为键的索引（`ReadRS` 的 `_idMap`）跟着塌掉 —— 而**新建之后当场
     * 一切正常**，只有重开项目才暴露，所以这个错很难被发现。
     *
     * 三种情形：
     *
     * 1. `.meta.guid` 在 → **以它为准**（持久层权威）；
     * 2. `.meta` 在、`guid` 缺失 → **保留已有 `assetId`**（可能来自资源库）并补写 guid，
     *    没有才重新生成；
     * 3. `.meta` 整个不存在（手工拷进目录的资源）→ 同样保留已有 id 或重新生成，
     *    并**整份补写** `.meta`。
     *
     * 情形 2、3 里「保留已有 id」是关键：资源库（`resource.json`）里可能已有 id，
     * 这里若一律重新生成，已有的序列化引用会全部断掉。
     */
    protected async readMeta()
    {
        let meta: AssetMeta | undefined;

        try
        {
            meta = await this.rs.fs.readObject(this.metaPath) as AssetMeta | undefined;
        }
        catch
        {
            // 读不到 `.meta`：可能真的不存在（`HttpFS` 对 404 直接 reject），也可能是读失败            // 读不到 `.meta`：可能真的不存在（`HttpFS` 对 404 直接 reject），也可能是读失败
            // ——两者**分不出来**。所以这里**不能**当成"缺 `.meta`"去补写：那会覆盖一份可能
            // 真实存在的 guid，把已有引用全弄断。保留已有 id（没有就给个内存 id），只提示，
            // 不中断项目打开（只读文件系统本来就没法持久化 id）。
            this.assetId = (typeof this.assetId === 'string' && this.assetId !== '')
                ? this.assetId
                : mathUtilNewUuid();
            this.meta = {
                guid: this.assetId,
                mtimeMs: Date.now(),
                birthtimeMs: Date.now(),
                assetType: this.assetType,
            };
            console.warn(new Error(`读取 ${this.metaPath} 失败，本次使用内存中的资源编号 ${this.assetId}`));

            return;
        }

        const guid = meta?.guid;

        if (meta && typeof guid === 'string' && guid !== '')
        {
            this.meta = meta;
            this.assetId = guid;

            return;
        }

        // 需要补写：目录里没有 `.meta`，或有 `.meta` 但缺 guid。
        // 这是「迁移」最自然的形式：谁被打开谁补，不需要一次性搬库。
        this.meta = meta ?? {
            guid: '',
            mtimeMs: Date.now(),
            birthtimeMs: Date.now(),
            assetType: this.assetType,
        };
        this.assetId = (typeof this.assetId === 'string' && this.assetId !== '')
            ? this.assetId
            : mathUtilNewUuid();
        this.meta.guid = this.assetId;

        try
        {
            await this.writeMeta();
        }
        catch (e)
        {
            // 只读文件系统（运行预览走 `HttpFS`）写不了 `.meta`。补写失败不该让项目打不开，            // 只读文件系统（运行预览走 `HttpFS`）写不了 `.meta`。补写失败不该让项目打不开，
            // 但下一轮打开会拿到另一个 id —— 这是真问题，如实提示出来。
            console.warn(new Error(`补写 ${this.metaPath} 失败，本次资源编号 ${this.assetId} 无法持久化`), e);
        }
    }

    /**
     * 写元标签
     */
    protected async writeMeta()
    {
        await this.rs.fs.writeObject(this.metaPath, this.meta);
    }

    /**
     * 删除元标签
     */
    protected async deleteMeta()
    {
        await this.rs.fs.deleteFile(this.metaPath);
    }

    /**
     * 预览图
     */
    // 预览图可能读不到（readImage 在数据缺失时返回 undefined），读取点本就有真值判断
    private _preview: HTMLImageElement | undefined;

    /**
     * 预览图路径
     */
    private get previewPath()
    {
        return `previews/${this.assetId}.png`;
    }
}

