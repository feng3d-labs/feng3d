import { ArrayBufferAsset, AudioAsset, dataTransform, FileAsset, FolderAsset, Object3DAsset, GeometryAsset, globalEmitter, ImageUtil, JSAsset, JsonAsset, logicOrThrow, MaterialAsset, path, regExps, ScriptAsset, serialization, ShaderAsset, TextAsset, TextureAsset, TextureCubeAsset, watcher } from 'feng3d';
import type { Object3D, gPartial, Material, Scene } from 'feng3d';
// IEvent 是纯类型（interface），运行时不存在，必须用 import type 以免 ESM 链接期报错
import type { IEvent } from 'feng3d';
import type { EditorRS } from '../../assets/EditorRS';
import { useEditorStore } from '../../vue-app/stores/editorStore';
import { menu, MenuItem } from '../components/Menu';
import { assetFileTemplates } from './AssetFileTemplates';
import { AssetNode } from './AssetNode';
import { isPureDataAssetFile, object3DToAssetFileData } from './Object3DAssetFile';
import { VirtualMeshAssetFile } from '../../assets/VirtualMeshAssetFile';
import { createVirtualMeshAsset } from '@feng3d/virtual-mesh';
import { invalidateAssettree } from '../../vue-app/views/ProjectViewAdapter';
import { importVirtualMeshFilesToProject, type VirtualMeshImportFilesResult } from './virtualMeshImport';

export class EditorAsset
{
    /**
     * 资源ID字典
     */
    private _assetIDMap: { [id: string]: AssetNode } = {};
    private _assetPathMap: { [path: string]: AssetNode } = {};

    /**
     * 显示文件夹
     */
    showFloder: AssetNode;

    /**
     * 项目资源id树形结构
     */
    rootFile: AssetNode;

    /**
     * 资源系统（**构造注入**，#278"挪创建点"那一批）。
     *
     * 本类是**在自己的模块顶层创建自己**的（`export const editorAsset = new EditorAsset()`），
     * 于是外面拿不到注入 rs 的时机——那是 `editorRS` 迁移一直卡住的地方。
     * 现在创建点挪到入口 `vue-app/main.ts`（`new EditorAsset(resourceSystem)`）。
     */
    private rs: EditorRS;

    constructor(rs: EditorRS)
    {
        this.rs = rs;

        globalEmitter.on('asset.parsed', this.onParsed, this);
        //
        watcher.watch(this as EditorAsset, 'showFloder', this.showFloderChanged, this);
    }

    /**
     * 初始化项目
     */
    async initproject()
    {
        await this.rs.init();

        this._assetIDMap = {};
        this._assetPathMap = {};

        const allAssets = this.rs.getAllAssets();
        allAssets.map((asset) =>
        {
            const node = new AssetNode(asset, this, this.rs);
            this.addAsset(node);

            return node;
        }).forEach((element) =>
        {
            if (element.asset.parentAsset)
            {
                const parentNode = this.getAssetByID(element.asset.parentAsset.assetId);
                parentNode.addChild(element);
            }
        });

        this.rootFile = this.getAssetByID(this.rs.root.assetId);
        this.showFloder = this.rootFile;
        this.rootFile.isOpen = true;
    }

    /**
     * 添加新资源
     *
     * @param node 资源
     */
    addAsset(node: AssetNode)
    {
        if (this._assetIDMap[node.asset.assetId])
        { throw new Error('添加重复资源！'); }
        if (this._assetPathMap[node.asset.assetPath])
        { throw new Error('添加重复资源！'); }

        this._assetIDMap[node.asset.assetId] = node;
        this._assetPathMap[node.asset.assetPath] = node;
    }

    async readScene(path: string)
    {
        const obj = await this.rs.fs.readObject(path);
        if (!obj)
        {
            return null;
        }
        // 纯数据格式（`__type__`，主仓新范式的场景文件）：不含资源引用，直接反序列化即可，
        // 无需经过「类名 → 构造器」的资源加载链路（该链路对纯数据接口不适用）。
        // 旧格式（`__class__`）仍走 deserializeWithAssets，保持既有工程文件可读。
        // 判定与对象资源（`./Object3DAssetFile`）共用一份实现，避免两处规则分叉。
        const isDataFormat = isPureDataAssetFile(obj);
        const object = (isDataFormat
            ? serialization.deserialize(obj)
            : await this.rs.deserializeWithAssets(obj)) as Object3D | undefined;
        if (!object)
        {
            console.warn(`[EditorAsset] readScene 反序列化失败，已退回空场景: ${path}`);

            return null;
        }

        console.info(`[EditorAsset] 场景已从文件加载: ${path}${isDataFormat ? '（纯数据格式）' : '（旧格式）'}`);

        return logicOrThrow(object).getComponent<Scene>('Scene') ?? null;
    }

    /**
     * 根据资源编号获取文件
     *
     * @param assetId 资源编号（uuid，不是文件路径——路径用 {@link getAssetByPath}）
     */
    getAssetByID(assetId: string)
    {
        return this._assetIDMap[assetId];
    }

    /**
     * 根据资源路径获取文件
     *
     * @param path 资源路径
     */
    getAssetByPath(path: string)
    {
        return this._assetPathMap[path];
    }

    /**
     * 删除资源
     *
     * @param assetNode 资源
     */
    async deleteAsset(assetNode: AssetNode)
    {
        await this.rs.deleteAsset(assetNode.asset);
        delete this._assetIDMap[assetNode.asset.assetId];
        delete this._assetPathMap[assetNode.asset.assetPath];

        globalEmitter.emit('asset.deletefile', { id: assetNode.asset.assetId });
    }

    /**
     * 保存资源
     *
     * @param assetNode 资源
     */
    async saveAsset(assetNode: AssetNode)
    {
        await this.rs.writeAsset(assetNode.asset);
    }

    /**
     * 新增资源
     *
     * @param folderPath 文件夹路径
     * @param cls 资源类定义
     * @param fileName 文件名称
     * @param value 初始数据（其形状由调用方按资源数据类型 `D` 声明：新建材质 / 几何体时
     *   传的是**具体子类型**的纯数据字面量，与 `FileAsset.data` 的静态类型（基接口
     *   `Material` / `Geometry`）在结构上不等价，故这里用独立的 `D` 泛型描述）
     */
    async createAsset<T extends FileAsset, D = T>(folderPath: string, cls: new () => T, fileName?: string, value?: gPartial<D>)
    {
        const folderNode = this.getAssetByPath(folderPath);

        const folder = <FolderAsset>folderNode.asset;
        // 纯数据类型与 FileAsset.data 的静态基类型不同构，边界处显式断言（不做运行时转换）
        const asset = await this.rs.createAsset(cls, fileName, value as unknown as gPartial<T>, folder);
        const assetNode = new AssetNode(asset, this, this.rs);

        assetNode.isLoaded = true;

        this.addAsset(assetNode);

        folderNode.addChild(assetNode);

        useEditorStore().selectObject(assetNode);

        return assetNode;
    }

    /**
     * 弹出文件菜单
     */
    popupmenu(assetNode: AssetNode)
    {
        const folder = <FolderAsset>assetNode.asset;
        // 资源所在文件夹
        let folderPath = assetNode.asset.assetPath;
        if (!assetNode.isDirectory) folderPath = assetNode.parent.asset.assetPath;

        const menuconfig: MenuItem[]
            = [
                {
                    label: 'Create',
                    submenu: [
                        {
                            label: 'Folder', click: () =>
                            {
                                this.createAsset(folderPath, FolderAsset, 'NewFolder');
                            }
                        },
                        {
                            label: 'TS Script', click: async () =>
                            {
                                const fileName = this.rs.getValidChildName(folder, 'NewScript');
                                await this.createAsset(folderPath, ScriptAsset, fileName, { textContent: assetFileTemplates.getNewScript(fileName) });
                            }
                        },
                        {
                            label: 'Shader', click: async () =>
                            {
                                const fileName = this.rs.getValidChildName(folder, 'NewShader');
                                await this.createAsset(folderPath, ShaderAsset, fileName, { textContent: assetFileTemplates.getNewShader(fileName) });
                            }
                        },
                        {
                            label: 'js', click: () =>
                            {
                                this.createAsset(folderPath, JSAsset, 'NewJs');
                            }
                        },
                        {
                            label: 'Json', click: () =>
                            {
                                this.createAsset(folderPath, JsonAsset, 'New Json', { textContent: '{}' });
                            }
                        },
                        {
                            label: 'Txt', click: () =>
                            {
                                this.createAsset(folderPath, TextAsset, 'New Text');
                            }
                        },
                        { type: 'separator' },
                        {
                            label: '立方体贴图', click: () =>
                            {
                                // TODO(P1 API 迁移)：`TextureCube` 类已从主仓移除（纹理统一为
                                // `{ __type__: 'Texture', url }` 声明式引用），待立方体贴图资源创建迁移后恢复。
                                // this.createAsset(folderPath, TextureCubeAsset, 'new TextureCube', { data: new TextureCube() as any });
                            }
                        },
                        {
                            label: 'Material', click: () =>
                            {
                                // `Material` 是纯数据接口（基接口不声明 `__type__`，不可构造），
                                // 新建材质用具体子类型字面量；`ColorUniforms.u_diffuseInput` 必填
                                this.createAsset(folderPath, MaterialAsset, 'New Material', {
                                    data: {
                                        __type__: 'ColorMaterial',
                                        uniforms: { u_diffuseInput: { __type__: 'Color4', r: 1, g: 1, b: 1, a: 1 } },
                                    },
                                });
                            }
                        },
                        {
                            label: '虚拟几何资产',
                            click: () =>
                            {
                                // 虚拟几何资产描述（.virtualmesh.json）：引用 .vgm/.vgc 与导入元数据；
                                // 导入步骤见 docs/virtual-mesh-editor.md（工具脚本生成描述与路径约定）
                                this.createAsset(folderPath, VirtualMeshAssetFile, 'New VirtualMeshAsset', {
                                    data: createVirtualMeshAsset({ assetUrl: 'virtual-mesh/' }),
                                });
                            }
                        },
                        {
                            label: '几何体',
                            submenu: [
                                {
                                    label: '平面', click: () =>
                                    {
                                        this.createAsset(folderPath, GeometryAsset, 'New PlaneGeometry', { data: { __type__: 'PlaneGeometry' } });
                                    }
                                },
                                {
                                    label: '立方体', click: () =>
                                    {
                                        this.createAsset(folderPath, GeometryAsset, 'New CubeGeometry', { data: { __type__: 'CubeGeometry' } });
                                    }
                                },
                                {
                                    label: '球体', click: () =>
                                    {
                                        this.createAsset(folderPath, GeometryAsset, 'New SphereGeometry', { data: { __type__: 'SphereGeometry' } });
                                    }
                                },
                                {
                                    label: '胶囊体', click: () =>
                                    {
                                        this.createAsset(folderPath, GeometryAsset, 'New CapsuleGeometry', { data: { __type__: 'CapsuleGeometry' } });
                                    }
                                },
                                {
                                    label: '圆柱体', click: () =>
                                    {
                                        this.createAsset(folderPath, GeometryAsset, 'New CylinderGeometry', { data: { __type__: 'CylinderGeometry' } });
                                    }
                                },
                                {
                                    label: '圆锥体', click: () =>
                                    {
                                        this.createAsset(folderPath, GeometryAsset, 'New ConeGeometry', { data: { __type__: 'ConeGeometry' } });
                                    }
                                },
                                {
                                    label: '圆环', click: () =>
                                    {
                                        this.createAsset(folderPath, GeometryAsset, 'New TorusGeometry', { data: { __type__: 'TorusGeometry' } });
                                    }
                                },
                                {
                                    label: '线段', click: () =>
                                    {
                                        // `SegmentGeometry.segments` 必填（主仓无 addSegment，整体替换）
                                        this.createAsset(folderPath, GeometryAsset, 'New SegmentGeometry', {
                                            data: { __type__: 'SegmentGeometry', segments: [] },
                                        });
                                    }
                                },
                                // {
                                //     label: "地形", click: () =>
                                //     {
                                //         this.createAsset(folderPath, GeometryAsset, "New TerrainGeometry", { data: new TerrainGeometry() });
                                //     }
                                // },
                            ],
                        },
                    ]
                },
                {
                    label: 'Open', click: () =>
                    {
                        if (assetNode.asset instanceof TextAsset)
                        {
                            globalEmitter.emit('openScript', <TextAsset>assetNode.asset);
                        }
                    },
                },
                {
                    label: 'Delete', click: () =>
                    {
                        assetNode.delete();
                    }, enable: assetNode !== this.rootFile && assetNode !== this.showFloder,
                },
                {
                    label: 'Rename',
                    click: () =>
                    {
                        console.warn('未实现');
                    }
                },
                { type: 'separator' },
                {
                    label: 'Import New Asset...', click: () =>
                    {
                        this.rs.selectFile((fileList: FileList) =>
                        {
                            const files: File[] = [];
                            for (let i = 0; i < fileList.length; i++)
                            {
                                files[i] = fileList[i];
                            }
                            this.inputFiles(files);
                        });
                    }, enable: assetNode.isDirectory,
                },
                {
                    label: '导入虚拟几何资产 (.vgm/.vgc)...', click: () =>
                    {
                        this.rs.selectFile((fileList: FileList) =>
                        {
                            void this.importVirtualMeshFiles(fileList);
                        });
                    }, enable: assetNode.isDirectory,
                },
                {
                    label: 'Export Package...', click: () =>
                    {
                        assetNode.export();
                    },
                },
            ];

        // 解析菜单
        this.parserMenu(menuconfig, assetNode);
        menuconfig.push(
            {
                label: '去除背景色', click: async () =>
                {
                    const image: HTMLImageElement = assetNode.asset['image'];
                    // fromImage 的返回类型可空，但这里 image 必然是有效图像；取不到时原实现同样会崩在下一行
                    const imageUtil = new ImageUtil().fromImage(image)!;
                    // `Color4` 是纯数据接口（不可 `new`），用字面量即可：
                    // `ImageUtil` 的颜色参数现在只要求可读的 r/g/b(/a)（issue #134），
                    // 纯数据字面量与 math 的 class 版 Color4 都能直接传，无需边界适配
                    const backColor = { r: 222 / 255, g: 222 / 255, b: 222 / 255, a: 1 };
                    imageUtil.clearBackColor(backColor);
                    const img = await dataTransform.imagedataToImage(imageUtil.imageData, 1);
                    assetNode.asset['image'] = img;
                    this.saveAsset(assetNode);
                },
                // TODO(P1 API 迁移)：`Texture2D` 类已移除，类型判别改用 `__type__` 字符串；
                // 迁移前该项暂置为不可用，避免误操作。
                // enable: assetNode.asset.data instanceof Texture2D,
                enable: false,
            },
        );
        menu.popup(menuconfig);
    }

    /**
     * 保存对象
     *
     * @param object 对象
     */
    async saveObject(object: any)
    {
        // 拷贝而非引用（issue #113 的遗留缺口）：早先这里直接传 `{ data: object }`，
        // 于是资源与场景里的对象**共用同一份数据**——之后在场景中编辑该对象会连带改写资源内容
        // （`ObjectAsset` 监听 `data` 的属性变化并回写资源文件），用户看到的是"资源自己变了"。
        //
        // `object3DToAssetFileData` 正是为此准备的（见其 JSDoc）：它走 `serialization.serialize`
        // 产生一份**新数据**，并剥离 `assetId` / `prefabId`（资源实例的身份字段，写进资源文件会自引用）。
        //
        // 它返回的是纯数据形态 `Record<string, unknown>`，与 `FileAsset.data` 的静态基类型不同构，
        // 所以在边界处显式断言——与同文件 `createAsset` 内部的写法一致（不做运行时转换）。
        const data = object3DToAssetFileData(object) as unknown as gPartial<Object3D>;

        const assetNode = await this.createAsset(this.showFloder.asset.assetPath, Object3DAsset, object.name, { data });

        return assetNode;
    }

    /**
     * 导入虚拟几何资产（#1062 Phase C：资源浏览器右键/菜单导入）。
     *
     * 写 `Assets/virtual-mesh/` 的源资产/描述/缩略图（`importVirtualMeshToProject`），并尝试把描述
     * 登记进编辑器资源树（`VirtualMeshAssetFile`，生成 `.meta` 持久化 assetId）；失败不抛，
     * 由返回值 `errors` 汇报。导入完成后刷新资源树/缩略图网格。
     *
     * @param files 浏览器 FileList / File 数组
     */
    async importVirtualMeshFiles(files: FileList | readonly File[]): Promise<VirtualMeshImportFilesResult>
    {
        const list: File[] = [];

        for (let i = 0; i < files.length; i++)
        {
            list.push(files[i] as File);
        }
        const result = await importVirtualMeshFilesToProject(list);

        for (const imported of result.imported)
        {
            try
            {
                await this.registerImportedVirtualMesh(imported);
            }
            catch (err)
            {
                console.warn('[EditorAsset] 登记虚拟几何资产到资源树失败', err);
            }
        }
        invalidateAssettree();

        return result;
    }

    /** 确保资源树中存在项目文件夹（不存在则逐级创建；根不在树中时返回 null） */
    private async ensureAssetFolder(projectPath: string): Promise<AssetNode | null>
    {
        const existing = this.getAssetByPath(projectPath);

        if (existing?.isDirectory) return existing;
        const parts = projectPath.split('/').filter((part) => part !== '');
        let currentPath = '';

        for (let i = 0; i < parts.length; i++)
        {
            const parentPath = currentPath;

            currentPath = currentPath ? `${currentPath}/${parts[i]}` : parts[i];
            if (this.getAssetByPath(currentPath)) continue;
            if (!parentPath || !this.getAssetByPath(parentPath)) return null;
            await this.createAsset(parentPath, FolderAsset, parts[i]);
        }

        return this.getAssetByPath(projectPath) ?? null;
    }

    /** 把导入的 `.virtualmesh.json` 描述登记为编辑器资源（VirtualMeshAssetFile + .meta 持久化 assetId） */
    private async registerImportedVirtualMesh(imported: { descriptorPath: string; asset: unknown }): Promise<void>
    {
        if (this.getAssetByPath(imported.descriptorPath)) return;
        const slash = imported.descriptorPath.lastIndexOf('/');
        const folderPath = slash > 0 ? imported.descriptorPath.slice(0, slash) : '';
        const fileName = slash >= 0 ? imported.descriptorPath.slice(slash + 1) : imported.descriptorPath;
        const baseName = fileName.replace(/\.virtualmesh\.json$/i, '');

        if (!folderPath || baseName === '') return;
        const folderNode = await this.ensureAssetFolder(folderPath);

        if (!folderNode) return;
        if (this.getAssetByPath(imported.descriptorPath)) return;
        await this.createAsset(folderPath, VirtualMeshAssetFile, baseName, { data: imported.asset as never });
    }

    /**
     *
     * @param files 需要导入的文件列表
     * @param callback 完成回调
     * @param assetNodes 生成资源文件列表（不用赋值，函数递归时使用）
     */
    inputFiles(files: File[], callback?: (files: AssetNode[]) => void, assetNodes: AssetNode[] = [])
    {
        if (files.length === 0)
        {
            useEditorStore().selectMultiObject(assetNodes);
            callback && callback(assetNodes);

            return;
        }
        // 上面已判过空队列并提前 return，shift 必有值
        const file = files.shift()!;
        const reader = new FileReader();
        reader.addEventListener('load', async (event) =>
        {
            const result: ArrayBuffer = <any>event.target!['result'];
            const showFloder = this.showFloder.asset.assetPath;

            // err 允许为 null：函数体内本来就是 `if (err)` 的真值判断，调用方也一直传 null
            const createAssetCallback = (err: Error | null, assetNode: AssetNode) =>
            {
                if (err)
                {
                    console.warn(err.message);
                }
                else
                {
                    assetNodes.push(assetNode);
                }
                this.inputFiles(files, callback, assetNodes);
            };

            const fileName = file.name;
            if (regExps.image.test(file.name))
            {
                const img = await dataTransform.arrayBufferToImage(result);
                // TODO(P1 API 迁移)：`Texture2D` 类已移除，图片资源改由声明式纹理承载；
                // 迁移前直接把图片对象作为资源数据（原 `texture2D['_pixels']` 包装逻辑待重建）。
                // const texture2D = new Texture2D();
                // texture2D['_pixels'] = img;
                const assetNode = await this.createAsset(showFloder, TextureAsset, fileName, { data: <any>img });

                createAssetCallback(null, assetNode);
            }
            else if (regExps.audio.test(file.name))
            {
                const assetNode = await this.createAsset(showFloder, AudioAsset, fileName, { arraybuffer: <any>result });

                createAssetCallback(null, assetNode);
            }
            else
            {
                const assetNode = await this.createAsset(showFloder, ArrayBufferAsset, fileName, { arraybuffer: <any>result });

                createAssetCallback(null, assetNode);
            }
        }, false);
        reader.readAsArrayBuffer(file);
    }

    // **`runProjectScript()` 已删（#271 收尾）**：它读 `project.js` 后 `eval()`，而那条链路
    // **实际不可用**（`src/run.ts:8` 的注释：编译器本体从未加载，D12 已把"编辑器内编译"整体取消），
    // 失败还只 `console.warn`——正是 #271 说的"失败被吞掉"同款。
    // 守护判据：`scripts/check-editor-no-project-script.mjs`。
    /**
     * 解析菜单
     * @param menuconfig 菜单
     * @param assetNode 文件
     */
    private parserMenu(menuconfig: MenuItem[], assetNode: AssetNode)
    {
        if (assetNode.asset instanceof FileAsset)
        {
            const filePath = assetNode.asset.assetPath;
            const extensions = path.extname(filePath);
             
            switch (extensions)
            {
                // case '.mdl': menuconfig.push({ label: '解析', click: () => mdlLoader.load(filePath) }); break;
                // case '.obj': menuconfig.push({ label: '解析', click: () => objLoader.load(filePath) }); break;
                // case '.mtl': menuconfig.push({ label: '解析', click: () => mtlLoader.load(filePath) }); break;
                // case '.fbx': menuconfig.push({ label: '解析', click: () => threejsLoader.load(filePath) }); break;
                // case '.md5mesh': menuconfig.push({ label: '解析', click: () => md5Loader.load(filePath) }); break;
                // case '.md5anim': menuconfig.push({ label: '解析', click: () => md5Loader.loadAnim(filePath) }); break;
            }
        }
    }

    private showFloderChanged(_property, oldValue, newValue)
    {
        this.showFloder.openParents();
        globalEmitter.emit('asset.showFloderChanged', { oldpath: oldValue, newpath: newValue });
    }

    private onParsed(e: IEvent<any>)
    {
        const data = e.data;
        if (data instanceof FileAsset)
        {
            this.saveObject(data.data);
        }
    }
}

// **不在模块顶层创建**了（#278）：创建已挪到入口 `vue-app/main.ts`——
// 只有那里才知道"资源系统是谁"（`installEditorResourceSystem()` 的返回值）。
//
// 消费方怎么拿：Vue 组件走 `useEditorAssets()`；非组件走**构造/参数注入**
//（`Editor`、`MenuConfig`、`AssetNode` 都已经这么做）。
