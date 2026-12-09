// 先加载 feng3d 让循环依赖的入口从 feng3d 这一侧进入（本包其它 spec 的同一约定）
import 'feng3d';
import { describe, expect, it, vi } from 'vitest';
import { serialization } from '@feng3d/serialization';
import { ReadRS } from '../src/rs/ReadRS';
import type { ReadWriteRS } from '../src/rs/ReadWriteRS';
import { FolderAsset } from '../src/FolderAsset';
import { Object3DAsset } from '../src/assets/Object3DAsset';

/**
 * `#686` 阶段 B 的两条验收补齐。
 *
 * ## 为什么需要「一整个目录首次打开」
 *
 * 阶段 B1 的用例（`assetIdRestore.spec.ts`）只验**单个资源**的 `.meta` 恢复；
 * 而真实链路是 `ReadRS.init()` —— 它读 `resource.json`、反序列化出**一批**资源、
 * 再用 `addAsset()` 按 id 建索引。这条链路上有两个只有「整目录」才暴露的缺口：
 *
 * 1. **`resource.json` 里的 id 可能是历史遗留的空值**（老版本资源库），
 *    此时 id 的唯一来源是各资源自己的 `.meta`；
 * 2. **一个目录里总会混着没有 `.meta` 的资源**（手工拷进来的 / 老项目）——
 *    单个资源的用例不会覆盖「`.meta` 根本不存在」这一支。
 *
 * 判据仍是**同一性**：第一次打开时补出来的 id，第二次打开必须原样读回。
 * 光断言「id 非空」不够——每次打开都重新生成 uuid 也能让它非空，而引用照样是断的。
 */
class MemoryDirectory
{
    /** 目录里的文件内容，按路径存放（读写共用一份，模拟落盘再读回） */
    readonly files: Record<string, unknown> = {};

    /** 内存文件系统（`ReadRS` / `FileAsset` 用到的那些方法） */
    readonly fs = {
        writeObject: async (path: string, object: unknown) => { this.files[path] = object; },
        readObject: async (path: string) => this.files[path],
        deleteFile: async (path: string) => { delete this.files[path]; },
        mkdir: async (_path: string) => { /* 目录在内存实现里不需要真实创建 */ },
    };
}

/** `resource.json` 的每一项（只关心本用例会用到的字段） */
interface ResourceIndexItem
{
    assetPath: string;
    assetId?: string;
}

/** 资源库路径（`ReadRS` 的默认值） */
const RESOURCES = 'resource.json';

/**
 * 建一个「新建项目」形态的目录：根文件夹 + 子文件夹 + 两个对象资源。
 *
 * 用真实的 `ReadRS.createAsset()` 生成，文件内容与资源库格式才是运行期真正写出的那种
 * （不是手搓的假 JSON）——否则「首次打开」验的就不是同一条链路。
 */
async function createProjectDirectory(directory: MemoryDirectory)
{
    const rs = new ReadRS(directory.fs as never);

    // 空目录 → 自动建根文件夹（`ReadRS.init` 的 else 分支）
    await rs.init();

    // `ReadRS.createAsset` 的返回类型是基类 `FileAsset`，按实际创建的类型收窄
    const folder = await rs.createAsset(FolderAsset, 'Sub', undefined, rs.root) as FolderAsset;
    const assetA = await rs.createAsset(Object3DAsset, 'A', { data: { __type__: 'Object3D', name: 'A' } as never }, folder);
    const assetB = await rs.createAsset(Object3DAsset, 'B', { data: { __type__: 'Object3D', name: 'B' } as never }, folder);

    // 资源库落盘：与 `ReadWriteRS.save()` 的写法一致（只多了一步 JSON 化去掉 undefined）
    const index = JSON.parse(JSON.stringify(serialization.serialize(rs.getAllAssets()))) as ResourceIndexItem[];
    await directory.fs.writeObject(RESOURCES, index);

    return { rs, folder, assetA, assetB, index };
}

/** 把目录改造成「老项目」形态：资源库无 id、一个 `.meta` 缺 guid、一个 `.meta` 整个不存在 */
async function makeLegacy(directory: MemoryDirectory, project: Awaited<ReturnType<typeof createProjectDirectory>>)
{
    // ① 老资源库里的 assetId 是空值（历史版本序列化时 id 还没恢复）
    for (const item of project.index)
    {
        delete item.assetId;
    }
    await directory.fs.writeObject(RESOURCES, project.index);

    // ② A 的 `.meta` 在，但缺 guid
    const metaA = directory.files['Assets/Sub/A.gameobject.json.meta'] as { guid?: string };
    delete metaA.guid;

    // ③ B 的 `.meta` 整个不存在（手工拷进目录的资源）
    delete directory.files['Assets/Sub/B.gameobject.json.meta'];
}

/** 用新实例打开同一个目录（等价于「重新打开项目」） */
async function reopen(directory: MemoryDirectory)
{
    const rs = new ReadRS(directory.fs as never);
    await rs.init();

    return rs;
}

describe('一整个目录首次打开（#686 阶段 B3）', () =>
{
    it('老目录里的每个资源都从 `.meta` 恢复/补齐 id，且资源库索引不塌成 undefined', async () =>
    {
        const directory = new MemoryDirectory();
        const project = await createProjectDirectory(directory);

        await makeLegacy(directory, project);

        const rs = await reopen(directory);
        const allAssets = rs.getAllAssets();

        // 目录里：根文件夹 + Sub + A + B
        expect(allAssets).toHaveLength(4);

        // ① 每个资源都有**非空字符串** id —— 修复前这里全是 `undefined`
        for (const asset of allAssets)
        {
            expect(typeof asset.assetId).toBe('string');
            expect(asset.assetId.length).toBeGreaterThan(0);
        }

        // ② 索引按 id 建起来了，而不是所有资源挤在 `'undefined'` 这一个键上
        expect(rs.getAllIds()).not.toContain('undefined');
        expect(rs.getAllIds()).toHaveLength(4);

        // ③ 按路径仍能取回资源，且 id 与索引一致
        const assetA = rs.getAssetByPath('Assets/Sub/A.gameobject.json');
        const assetB = rs.getAssetByPath('Assets/Sub/B.gameobject.json');

        expect(assetA).toBeDefined();
        expect(assetB).toBeDefined();
        expect(rs.getAssetById(assetA.assetId)).toBe(assetA);
        expect(rs.getAssetById(assetB.assetId)).toBe(assetB);

        // ④ `.meta` 被补写：A 缺的 guid、B 缺的整份 `.meta` 都就位
        const metaA = directory.files['Assets/Sub/A.gameobject.json.meta'] as { guid?: string };
        const metaB = directory.files['Assets/Sub/B.gameobject.json.meta'] as { guid?: string };

        expect(metaA.guid).toBe(assetA.assetId);
        expect(metaB.guid).toBe(assetB.assetId);

        // ⑤ 两个 id 互不相同（不是「同一个 uuid 写给所有人」）
        expect(assetA.assetId).not.toBe(assetB.assetId);
    });

    it('**同一性**：第二次打开（资源库仍无 id）读回的还是同一批 id', async () =>
    {
        const directory = new MemoryDirectory();
        const project = await createProjectDirectory(directory);

        await makeLegacy(directory, project);

        const first = await reopen(directory);
        const firstIds = Object.fromEntries(
            first.getAllPaths().map((p) => [p, first.getAssetByPath(p)!.assetId]),
        );

        // id 必须真的存在 —— 否则「undefined === undefined」会让这条同一性判据蒙混过关
        for (const assetId of Object.values(firstIds))
        {
            expect(typeof assetId).toBe('string');
            expect((assetId as string).length).toBeGreaterThan(0);
        }

        // 资源库仍没有 id —— 第二次打开只能靠 `.meta`，这正是「`.meta` 是持久层权威」的判据
        for (const item of directory.files[RESOURCES] as ResourceIndexItem[])
        {
            expect(item.assetId).toBeUndefined();
        }

        const second = await reopen(directory);

        for (const [assetPath, assetId] of Object.entries(firstIds))
        {
            expect(second.getAssetByPath(assetPath)!.assetId).toBe(assetId);
        }
    });
});

describe('只读 / 读失败时的降级边界（不许覆盖可能存在的 guid）', () =>
{
    /** 造一个只挂 rs.fs 的对象资源（不走真实文件系统） */
    function createAssetWithFS(fs: unknown, assetPath = 'Assets/X.gameobject.json')
    {
        const asset = new Object3DAsset();

        asset.rs = { fs } as unknown as ReadWriteRS;
        asset.assetPath = assetPath;

        return asset;
    }

    it('`.meta` 读不出来时：只 warn + 用内存 id，**不补写**（那会覆盖可能真实存在的 guid）', async () =>
    {
        const writes: string[] = [];
        const fs = {
            readObject: async (_p: string): Promise<unknown> => { throw new Error('404'); },
            writeObject: async (p: string) => { writes.push(p); },
        };
        const asset = createAssetWithFS(fs);
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => { /* 静音 */ });

        try
        {
            await asset.restoreAssetId();

            expect(typeof asset.assetId).toBe('string');
            expect(asset.assetId.length).toBeGreaterThan(0);
            expect(warn).toHaveBeenCalledTimes(1);
            // 关键：一个字都没写 —— 读失败与"不存在"分不开，绝不能当成"缺 `.meta`"去补
            expect(writes).toEqual([]);
        }
        finally
        {
            warn.mockRestore();
        }
    });

    it('补写失败（只读文件系统）不抛、不中断打开项目，但如实 warn', async () =>
    {
        const fs = {
            readObject: async (_p: string): Promise<unknown> => undefined,
            writeObject: async (_p: string): Promise<void> => { throw new Error('只读文件系统'); },
        };
        const asset = createAssetWithFS(fs);
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => { /* 静音 */ });

        try
        {
            await expect(asset.restoreAssetId()).resolves.toBeUndefined();

            expect(asset.assetId.length).toBeGreaterThan(0);
            expect(asset.meta.guid).toBe(asset.assetId);
            expect(warn).toHaveBeenCalledTimes(1);
        }
        finally
        {
            warn.mockRestore();
        }
    });
});

describe('不存在 id 的指名报错（#686 阶段 B 验收负例）', () =>
{
    it('`getAssetById(不存在的 id)` 抛出带该 id 的 Error，而不是静默返回 undefined', () =>
    {
        const rs = new ReadRS();

        expect(() => rs.getAssetById('不存在的id')).toThrow(/不存在的id/);
    });

    it('需要「探测存在性」的调用方走 `getAssetByIdOrNull`：返回 undefined、不抛', () =>
    {
        const rs = new ReadRS();

        expect(rs.getAssetByIdOrNull('不存在的id')).toBeUndefined();
    });

    it('已有 id 仍正常返回同一个资源（报错契约不影响正常路径）', async () =>
    {
        const directory = new MemoryDirectory();
        const project = await createProjectDirectory(directory);
        const rs = project.rs;

        const asset = rs.getAssetByPath('Assets/Sub/A.gameobject.json')!;

        expect(rs.getAssetById(asset.assetId)).toBe(asset);
    });

    it('既有 API 契约不破：`readAsset` 对不存在的 id 仍是 warn + undefined（由它自己指名）', async () =>
    {
        const rs = new ReadRS();
        const spy = vi.spyOn(console, 'warn').mockImplementation(() => { /* 静音 */ });

        try
        {
            await expect(rs.readAsset('不存在的id')).resolves.toBeUndefined();
            expect(spy).toHaveBeenCalledTimes(1);
            expect(String(spy.mock.calls[0][0])).toContain('不存在的id');
        }
        finally
        {
            spy.mockRestore();
        }
    });
});
