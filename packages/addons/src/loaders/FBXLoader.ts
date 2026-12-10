import { mat4Append, mat4Copy, mat4FromTRS, Matrix4x4, RotationOrder } from '@feng3d/math';
import type { Components, CustomGeometry, MeshRenderer, Object3D, StandardMaterial } from 'feng3d';

/**
 * ASCII FBX 阶段 1 加载器（issue #11）。
 *
 * 已支持：
 * - `Objects` 下的多个 `Geometry`（带 `Vertices` + `PolygonVertexIndex` 的 Mesh）
 * - FBX 的负索引闭合规则：负值 `n` 表示多边形最后一个控制点，其下标为 `-n - 1`
 * - `LayerElementNormal` / `LayerElementUV` 的 `Direct` 与 `IndexToDirect` 映射，
 *   覆盖 `ByPolygonVertex` / `ByControlPoint`（兼容旧名 `ByVertice`）/ `ByPolygon`
 * - `Model` 的 `Lcl Translation` / `Lcl Rotation` / `Lcl Scaling`，旋转按角度转弧度；
 *   可通过 `RotationOrder` 属性选择 FBX 的六种欧拉角顺序
 * - `Connections` 中的 `OO` 关系：Model→Model 构建父子层级，Geometry→Model 构建挂载
 * - 输出与 glTF 加载器同形的顶点数据（`positions` / `normals` / `uvs` / `indices`），
 *   同时给出节点局部/世界矩阵与 `Object3D` 树
 *
 * 输入可以是 ASCII 文本或 `ArrayBuffer`。以 `Kaydara FBX Binary` 开头的二进制 FBX
 * 会抛出明确错误，不会尝试按文本解析。
 *
 * 阶段 1 不支持：
 * - 二进制 FBX
 * - 材质、纹理、动画
 * - 骨骼、蒙皮、BlendShape/形变
 * - NURBS、Patch、顶点色、切线、多 UV 集与几何缓存
 */

/** 一个 FBX 几何的解析结果 */
export interface FBXGeometry
{
    /** 该 Geometry 在 {@link FBXResult.geometries} 中的下标 */
    readonly geometryIndex: number;
    /** FBX object id（`Geometry: <id>, ...`） */
    readonly id: number;
    /** 去掉 `Geometry::` 前缀后的显示名 */
    readonly name: string;
    /** FBX 几何类型（通常为 `Mesh`） */
    readonly type: string;
    /** 纯数据几何，顶点位于所属 Model 的局部空间 */
    readonly geometry: CustomGeometry;
}

/** 一个 FBX Model 节点的解析结果 */
export interface FBXNode
{
    /** 该 Model 在 {@link FBXResult.nodes} 中的下标 */
    readonly nodeIndex: number;
    /** FBX object id（`Model: <id>, ...`） */
    readonly id: number;
    /** 去掉 `Model::` 前缀后的显示名 */
    readonly name: string;
    /** FBX 节点类型（如 `Mesh` / `Null` / `LimbNode`） */
    readonly type: string;
    /** 首个挂载几何在 {@link FBXResult.geometries} 中的下标；无几何时为 -1 */
    readonly geometryIndex: number;
    /** 父 Model 在 {@link FBXResult.nodes} 中的下标；无父节点时为 -1 */
    readonly parentIndex: number;
    /** 由 Lcl Translation/Rotation/Scaling 得到的局部矩阵 */
    readonly localTransform: Matrix4x4;
    /** 沿 Model 父链累乘得到的世界矩阵（`M_world = M_local × M_parent_world`） */
    readonly worldTransform: Matrix4x4;
}

/** Geometry 与 Model 的一次实例绑定 */
export interface FBXPrimitive
{
    /** 几何在 {@link FBXResult.geometries} 中的下标 */
    readonly geometryIndex: number;
    /** 挂载节点在 {@link FBXResult.nodes} 中的下标；未连接 Model 时为 -1 */
    readonly nodeIndex: number;
    /** 该次绑定使用的几何数据（局部空间） */
    readonly geometry: CustomGeometry;
    /** Model 的局部矩阵；未挂载时为单位矩阵 */
    readonly localTransform: Matrix4x4;
    /** Model 的世界矩阵；未挂载时为单位矩阵 */
    readonly worldTransform: Matrix4x4;
}

/** ASCII FBX 阶段 1 解析结果 */
export interface FBXResult
{
    /** 可渲染的节点根；几何位于 Model 局部空间，节点保留 Lcl 变换 */
    readonly root: Object3D;
    /** 全部受支持的 Mesh Geometry */
    readonly geometries: FBXGeometry[];
    /** 全部 Model 节点（按 Objects 中的声明顺序） */
    readonly nodes: FBXNode[];
    /** Geometry→Model 的实例绑定；未挂载的 Geometry 也会以 `nodeIndex = -1` 产出 */
    readonly primitives: FBXPrimitive[];
}

interface FBXValueToken
{
    readonly kind: 'word' | 'string' | 'number' | 'symbol' | 'newline';
    readonly value: string;
}

interface FBXChunk
{
    readonly name: string;
    readonly args: (string | number)[];
    readonly children: FBXChunk[];
}

interface FBXTransform
{
    readonly translation: readonly number[];
    readonly rotation: readonly number[];
    readonly scale: readonly number[];
    readonly order: RotationOrder;
}

interface FBXPolygonCorner
{
    readonly controlPointIndex: number;
    readonly polygonIndex: number;
    readonly cornerIndex: number;
}

interface FBXPolygonRange
{
    readonly start: number;
    readonly end: number;
}

const BINARY_FBX_HEADER = 'Kaydara FBX Binary';

/**
 * 从 URL 加载并解析 ASCII FBX。
 *
 * HTTP 非 2xx 会直接报错，不把错误页当 FBX 文本解析。
 *
 * @param url FBX 资源地址
 * @returns ASCII FBX 阶段 1 解析结果
 */
export async function loadFBXFromUrl(url: string): Promise<FBXResult>
{
    const response = await fetch(url);
    if (!response.ok)
    {
        throw new Error(`FBX: 加载 "${url}" 失败（HTTP ${response.status} ${response.statusText}）`);
    }

    return parseFBX(await response.arrayBuffer());
}

/**
 * 解析 ASCII FBX。
 *
 * 二进制 FBX 会抛出“暂不支持二进制”错误；空输入与缺少受支持 Geometry 的输入也会明确报错。
 *
 * @param source ASCII 文本或 FBX 文件字节
 * @returns 几何、Model 节点、实例绑定与可渲染根节点
 */
export function parseFBX(source: string | ArrayBuffer): FBXResult
{
    const text = source instanceof ArrayBuffer
        ? new TextDecoder().decode(source)
        : source;

    if (text.startsWith(BINARY_FBX_HEADER))
    {
        throw new Error('FBX: 暂不支持二进制格式（Kaydara FBX Binary），阶段 1 仅支持 ASCII FBX');
    }
    if (text.trim().length === 0)
    {
        throw new Error('FBX: 文件为空');
    }

    const rootChunks = parseASCIIChunks(text);
    const objects = rootChunks.find((chunk) => chunk.name === 'Objects');
    if (!objects)
    {
        throw new Error('FBX: 未找到 Objects/Geometry，无法导入');
    }

    const geometries: FBXGeometry[] = [];
    const geometryIdToIndex = new Map<number, number>();
    const geometryChunks = objects.children.filter((chunk) => chunk.name === 'Geometry');

    for (const chunk of geometryChunks)
    {
        const polygonNode = findChild(chunk, 'PolygonVertexIndex');
        // Shape/NURBS 也可能叫 Geometry；阶段 1 只接收有面索引的 Mesh。
        if (!polygonNode) continue;

        const id = readFirstNumber(chunk);
        if (id === undefined)
        {
            throw new Error('FBX: Geometry 缺少 object id');
        }

        const rawName = readStringAfterFirstNumber(chunk) ?? `Geometry_${id}`;
        const name = stripNamespace(rawName);
        const type = chunk.args.find((arg, index) => index >= 2 && typeof arg === 'string') as string | undefined ?? 'Mesh';
        const geometry = buildGeometry(chunk, name);
        const geometryIndex = geometries.length;

        geometries.push({ geometryIndex, id, name, type, geometry });
        geometryIdToIndex.set(id, geometryIndex);
    }

    if (geometries.length === 0)
    {
        throw new Error('FBX: 未找到 Geometry（阶段 1 仅支持带 PolygonVertexIndex 的 Mesh）');
    }

    const modelChunks = objects.children.filter((chunk) => chunk.name === 'Model');
    const modelIds = modelChunks.map(readFirstNumber);
    const modelIdToIndex = new Map<number, number>();
    modelIds.forEach((id, index) =>
    {
        if (id !== undefined) modelIdToIndex.set(id, index);
    });

    const connections = rootChunks.find((chunk) => chunk.name === 'Connections');
    const parentByModelId = new Map<number, number>();
    const geometryParents = new Map<number, number[]>();

    for (const connection of connections?.children ?? [])
    {
        if (connection.name !== 'C' || connection.args[0] !== 'OO') continue;

        const sourceId = connection.args.find((arg, index) => index > 0 && typeof arg === 'number') as number | undefined;
        const destinationId = connection.args.find((arg, index) => index > 1 && typeof arg === 'number') as number | undefined;
        if (sourceId === undefined || destinationId === undefined) continue;

        if (modelIdToIndex.has(sourceId) && modelIdToIndex.has(destinationId))
        {
            parentByModelId.set(sourceId, destinationId);
        }
        else if (geometryIdToIndex.has(sourceId) && modelIdToIndex.has(destinationId))
        {
            const parents = geometryParents.get(sourceId) ?? [];
            if (!parents.includes(destinationId)) parents.push(destinationId);
            geometryParents.set(sourceId, parents);
        }
    }

    const transforms = modelChunks.map(readModelTransform);
    const localTransforms = transforms.map((transform) => buildTransform(transform.translation, transform.rotation, transform.scale, transform.order));
    const parentIndices = modelIds.map((id) =>
    {
        if (id === undefined) return -1;
        const parentId = parentByModelId.get(id);
        if (parentId === undefined || parentId === id) return -1;

        return modelIdToIndex.get(parentId) ?? -1;
    });
    const worldTransforms = computeWorldTransforms(localTransforms, parentIndices);

    const geometryIndicesByModel = new Map<number, number[]>();
    for (const [geometryId, parentIds] of geometryParents)
    {
        const geometryIndex = geometryIdToIndex.get(geometryId);
        if (geometryIndex === undefined) continue;

        for (const parentId of parentIds)
        {
            const modelIndex = modelIdToIndex.get(parentId);
            if (modelIndex === undefined) continue;
            const geometryIndices = geometryIndicesByModel.get(modelIndex) ?? [];
            if (!geometryIndices.includes(geometryIndex)) geometryIndices.push(geometryIndex);
            geometryIndicesByModel.set(modelIndex, geometryIndices);
        }
    }

    const nodes: FBXNode[] = modelChunks.map((chunk, nodeIndex) =>
    {
        const id = modelIds[nodeIndex];
        if (id === undefined) throw new Error('FBX: Model 缺少 object id');

        const rawName = readStringAfterFirstNumber(chunk) ?? `Model_${id}`;
        const type = chunk.args.find((arg, index) => index >= 2 && typeof arg === 'string') as string | undefined ?? 'Null';
        const geometryIndices = geometryIndicesByModel.get(nodeIndex) ?? [];

        return {
            nodeIndex,
            id,
            name: stripNamespace(rawName),
            type,
            geometryIndex: geometryIndices[0] ?? -1,
            parentIndex: parentIndices[nodeIndex],
            localTransform: localTransforms[nodeIndex],
            worldTransform: worldTransforms[nodeIndex],
        };
    });

    const primitives: FBXPrimitive[] = [];
    for (const item of geometries)
    {
        const parentIds = geometryParents.get(item.id) ?? [];
        if (parentIds.length === 0)
        {
            primitives.push({
                geometryIndex: item.geometryIndex,
                nodeIndex: -1,
                geometry: item.geometry,
                localTransform: identityMatrix(),
                worldTransform: identityMatrix(),
            });
            continue;
        }

        for (const parentId of parentIds)
        {
            const nodeIndex = modelIdToIndex.get(parentId);
            if (nodeIndex === undefined) continue;
            const node = nodes[nodeIndex];
            primitives.push({
                geometryIndex: item.geometryIndex,
                nodeIndex,
                geometry: item.geometry,
                localTransform: node.localTransform,
                worldTransform: node.worldTransform,
            });
        }
    }

    const root = buildObjectTree(nodes, transforms, geometries, geometryIndicesByModel);

    return { root, geometries, nodes, primitives };
}

/**
 * 把一个 Mesh Geometry 转为 CustomGeometry。
 *
 * 每个多边形角点按“控制点 + 法线源 + UV 源”去重；索引统一展开为三角形列表。
 */
function buildGeometry(chunk: FBXChunk, name: string): CustomGeometry
{
    const verticesNode = findChild(chunk, 'Vertices');
    const polygonIndexNode = findChild(chunk, 'PolygonVertexIndex');
    if (!verticesNode) throw new Error(`FBX: Geometry "${name}" 缺少 Vertices`);
    if (!polygonIndexNode) throw new Error(`FBX: Geometry "${name}" 缺少 PolygonVertexIndex`);

    const positions = readArrayValues(verticesNode);
    if (positions.length === 0 || positions.length % 3 !== 0)
    {
        throw new Error(`FBX: Geometry "${name}" 的 Vertices 长度必须是 3 的正整数倍`);
    }

    const controlPointCount = positions.length / 3;
    const { corners, polygons } = readPolygons(readArrayValues(polygonIndexNode), controlPointCount, name);
    const normalLayer = findChild(chunk, 'LayerElementNormal');
    const uvLayer = findChild(chunk, 'LayerElementUV');
    const normals = normalLayer ? readAttributeLayer(normalLayer, 'Normals', 'NormalIndex', 3, corners, name, 'Normal') : undefined;
    const uvs = uvLayer ? readAttributeLayer(uvLayer, 'UV', 'UVIndex', 2, corners, name, 'UV') : undefined;

    const outputPositions: number[] = [];
    const outputNormals: number[] | undefined = normals ? [] : undefined;
    const outputUVs: number[] | undefined = uvs ? [] : undefined;
    const cornerVertexIndices: number[] = [];
    const vertexCache = new Map<string, number>();

    for (let i = 0; i < corners.length; i++)
    {
        const corner = corners[i];
        const normalIndex = normals?.sourceIndices[i];
        const uvIndex = uvs?.sourceIndices[i];
        const key = `${corner.controlPointIndex}:${normalIndex ?? 'n'}:${uvIndex ?? 'u'}`;
        let outputIndex = vertexCache.get(key);

        if (outputIndex === undefined)
        {
            outputIndex = outputPositions.length / 3;
            vertexCache.set(key, outputIndex);
            const positionOffset = corner.controlPointIndex * 3;
            outputPositions.push(positions[positionOffset], positions[positionOffset + 1], positions[positionOffset + 2]);

            if (outputNormals && normals && normalIndex !== undefined)
            {
                appendAttribute(outputNormals, normals.values, normalIndex, 3);
            }
            if (outputUVs && uvs && uvIndex !== undefined)
            {
                appendAttribute(outputUVs, uvs.values, uvIndex, 2);
            }
        }

        cornerVertexIndices.push(outputIndex);
    }

    const indices: number[] = [];
    for (const polygon of polygons)
    {
        for (let i = polygon.start + 1; i < polygon.end - 1; i++)
        {
            indices.push(cornerVertexIndices[polygon.start], cornerVertexIndices[i], cornerVertexIndices[i + 1]);
        }
    }

    return {
        __type__: 'CustomGeometry',
        name,
        positions: outputPositions,
        ...(outputNormals && { normals: outputNormals }),
        ...(outputUVs && { uvs: outputUVs }),
        indices,
    };
}

/**
 * 读取 FBX PolygonVertexIndex。
 *
 * 正值是普通控制点下标；负值 `n` 既表示控制点 `-n-1`，也表示当前多边形结束。
 */
function readPolygons(values: number[], controlPointCount: number, geometryName: string): {
    corners: FBXPolygonCorner[];
    polygons: FBXPolygonRange[];
}
{
    const corners: FBXPolygonCorner[] = [];
    const polygons: FBXPolygonRange[] = [];
    let polygonStart = 0;
    let polygonIndex = 0;

    for (const rawIndex of values)
    {
        if (!Number.isInteger(rawIndex))
        {
            throw new Error(`FBX: Geometry "${geometryName}" 的 PolygonVertexIndex 含非整数 ${rawIndex}`);
        }

        const closesPolygon = rawIndex < 0;
        const controlPointIndex = closesPolygon ? -rawIndex - 1 : rawIndex;
        if (controlPointIndex < 0 || controlPointIndex >= controlPointCount)
        {
            throw new Error(`FBX: Geometry "${geometryName}" 的控制点下标 ${controlPointIndex} 越界（共 ${controlPointCount} 个）`);
        }

        corners.push({ controlPointIndex, polygonIndex, cornerIndex: corners.length });
        if (closesPolygon)
        {
            const end = corners.length;
            if (end - polygonStart < 3)
            {
                throw new Error(`FBX: Geometry "${geometryName}" 的第 ${polygonIndex} 个多边形少于 3 个顶点`);
            }
            polygons.push({ start: polygonStart, end });
            polygonStart = end;
            polygonIndex++;
        }
    }

    if (polygonStart !== corners.length)
    {
        throw new Error(`FBX: Geometry "${geometryName}" 的 PolygonVertexIndex 最后一个多边形未以负索引闭合`);
    }

    return { corners, polygons };
}

/**
 * 读取法线/UV 层，并为每个多边形角点解出“源数组下标”。
 */
function readAttributeLayer(
    layer: FBXChunk,
    valuesNodeName: string,
    indexNodeName: string,
    componentCount: number,
    corners: FBXPolygonCorner[],
    geometryName: string,
    layerName: string,
): { values: number[]; sourceIndices: number[] }
{
    const valuesNode = findChild(layer, valuesNodeName);
    if (!valuesNode) throw new Error(`FBX: Geometry "${geometryName}" 的 ${layerName} 层缺少 ${valuesNodeName}`);

    const values = readArrayValues(valuesNode);
    if (values.length % componentCount !== 0)
    {
        throw new Error(`FBX: Geometry "${geometryName}" 的 ${valuesNodeName} 长度不是 ${componentCount} 的整数倍`);
    }

    const mapping = readStringChild(layer, 'MappingInformationType') ?? 'ByPolygonVertex';
    const reference = readStringChild(layer, 'ReferenceInformationType') ?? 'Direct';
    const indexValues = reference === 'IndexToDirect'
        ? readArrayValues(requireChild(layer, indexNodeName, geometryName, layerName))
        : undefined;
    const sourceIndices = corners.map((corner) =>
    {
        const lookupIndex = getMappingIndex(mapping, corner);
        let sourceIndex = lookupIndex;

        if (indexValues)
        {
            const value = indexValues[lookupIndex];
            if (value === undefined)
            {
                throw new Error(`FBX: Geometry "${geometryName}" 的 ${indexNodeName} 缺少角点 ${corner.cornerIndex} 对应的下标`);
            }
            sourceIndex = value;
        }

        if (!Number.isInteger(sourceIndex) || sourceIndex < 0 || sourceIndex >= values.length / componentCount)
        {
            throw new Error(`FBX: Geometry "${geometryName}" 的 ${layerName} 源下标 ${sourceIndex} 越界`);
        }

        return sourceIndex;
    });

    return { values, sourceIndices };
}

/**
 * 把 FBX MappingInformationType 映射为角点对应的源数据下标。
 */
function getMappingIndex(mapping: string, corner: FBXPolygonCorner): number
{
    if (mapping === 'ByControlPoint' || mapping === 'ByVertice') return corner.controlPointIndex;
    if (mapping === 'ByPolygon') return corner.polygonIndex;

    return corner.cornerIndex;
}

/**
 * 读取 Model 的 Lcl TRS 与旋转顺序。
 */
function readModelTransform(chunk: FBXChunk): FBXTransform
{
    const properties = findChild(chunk, 'Properties70');

    return {
        translation: readVectorProperty(properties, 'Lcl Translation', [0, 0, 0]),
        rotation: readVectorProperty(properties, 'Lcl Rotation', [0, 0, 0]),
        scale: readVectorProperty(properties, 'Lcl Scaling', [1, 1, 1]),
        order: readRotationOrder(properties),
    };
}

/**
 * 从 Properties70 读取一个三分量属性。
 */
function readVectorProperty(properties: FBXChunk | undefined, name: string, fallback: readonly number[]): number[]
{
    const property = properties?.children.find((child) =>
        child.name === 'P' && child.args[0] === name);
    const values = property?.args.filter((arg): arg is number => typeof arg === 'number') ?? [];

    return values.length >= 3 ? values.slice(0, 3) : Array.from(fallback);
}

/**
 * 读取 FBX RotationOrder 数值并映射到引擎枚举。
 */
function readRotationOrder(properties: FBXChunk | undefined): RotationOrder
{
    const property = properties?.children.find((child) =>
        child.name === 'P' && child.args[0] === 'RotationOrder');
    const value = property?.args.find((arg) => typeof arg === 'number');
    const orders: RotationOrder[] = [
        RotationOrder.XYZ,
        RotationOrder.XZY,
        RotationOrder.YZX,
        RotationOrder.YXZ,
        RotationOrder.ZXY,
        RotationOrder.ZYX,
    ];

    return typeof value === 'number' && orders[value] !== undefined ? orders[value] : RotationOrder.XYZ;
}

/**
 * 由角度制欧拉角与缩放构造局部矩阵。
 */
function buildTransform(
    translation: readonly number[],
    rotationDegrees: readonly number[],
    scale: readonly number[],
    order: RotationOrder,
): Matrix4x4
{
    const radians = rotationDegrees.map((value) => value * Math.PI / 180);

    return {
        __type__: 'Matrix4x4',
        ...mat4FromTRS(
            { x: translation[0], y: translation[1], z: translation[2] },
            { x: radians[0], y: radians[1], z: radians[2] },
            { x: scale[0], y: scale[1], z: scale[2] },
            order,
        ),
    };
}

/**
 * 沿父链计算所有 Model 的世界矩阵，并检测循环引用。
 */
function computeWorldTransforms(localTransforms: Matrix4x4[], parentIndices: number[]): Matrix4x4[]
{
    const worlds = new Array<Matrix4x4 | undefined>(localTransforms.length);
    const visiting = new Set<number>();

    function compute(nodeIndex: number): Matrix4x4
    {
        const cached = worlds[nodeIndex];
        if (cached) return cached;
        if (visiting.has(nodeIndex)) throw new Error(`FBX: Model 层级存在循环引用（node ${nodeIndex}）`);
        visiting.add(nodeIndex);

        const world: Matrix4x4 = { __type__: 'Matrix4x4', ...mat4Copy(localTransforms[nodeIndex]) };
        const parentIndex = parentIndices[nodeIndex];
        if (parentIndex >= 0) mat4Append(world, compute(parentIndex), world);
        worlds[nodeIndex] = world;
        visiting.delete(nodeIndex);

        return world;
    }

    for (let i = 0; i < localTransforms.length; i++) compute(i);

    return worlds as Matrix4x4[];
}

/**
 * 由 Model 层级与几何挂载关系构建可渲染 Object3D 树。
 */
function buildObjectTree(
    nodes: FBXNode[],
    transforms: FBXTransform[],
    geometries: FBXGeometry[],
    geometryIndicesByModel: Map<number, number[]>,
): Object3D
{
    const childrenByParent = new Map<number, number[]>();
    const roots: number[] = [];
    for (const node of nodes)
    {
        if (node.parentIndex < 0)
        {
            roots.push(node.nodeIndex);
        }
        else
        {
            const children = childrenByParent.get(node.parentIndex) ?? [];
            children.push(node.nodeIndex);
            childrenByParent.set(node.parentIndex, children);
        }
    }

    function buildNode(nodeIndex: number): Object3D
    {
        const node = nodes[nodeIndex];
        const transform = transforms[nodeIndex];
        const geometryIndices = geometryIndicesByModel.get(nodeIndex) ?? [];
        const components: Components[] = geometryIndices.map((geometryIndex) =>
        {
            const item = geometries[geometryIndex];
            const material: StandardMaterial = {
                __type__: 'StandardMaterial',
                name: `${item.name} Material`,
            };
            const renderer: MeshRenderer = {
                __type__: 'MeshRenderer',
                geometry: item.geometry,
                material,
            };

            return renderer;
        });
        const children = (childrenByParent.get(nodeIndex) ?? []).map(buildNode);

        return {
            __type__: 'Object3D',
            name: node.name,
            position: {
                x: transform.translation[0],
                y: transform.translation[1],
                z: transform.translation[2],
            },
            rotation: {
                x: transform.rotation[0] * Math.PI / 180,
                y: transform.rotation[1] * Math.PI / 180,
                z: transform.rotation[2] * Math.PI / 180,
            },
            scale: {
                x: transform.scale[0],
                y: transform.scale[1],
                z: transform.scale[2],
            },
            ...(components.length > 0 && { components }),
            ...(children.length > 0 && { children }),
        };
    }

    return {
        __type__: 'Object3D',
        name: 'FBX Scene',
        ...(roots.length > 0 && { children: roots.map(buildNode) }),
    };
}

/**
 * 解析 ASCII FBX 的块结构。
 *
 * FBX 数组允许在 `a:` 后跨行继续；只有下一行以数字开头时才把它并入上一条语句。
 */
function parseASCIIChunks(text: string): FBXChunk[]
{
    const tokens = tokenizeASCIIFBX(text);
    let cursor = 0;

    function peek(): FBXValueToken | undefined
    {
        return tokens[cursor];
    }

    function take(): FBXValueToken | undefined
    {
        return tokens[cursor++];
    }

    function skipNewlines(): void
    {
        while (peek()?.kind === 'newline') cursor++;
    }

    function parseBlock(expectClosingBrace: boolean): FBXChunk[]
    {
        const chunks: FBXChunk[] = [];

        while (true)
        {
            skipNewlines();
            const token = peek();
            if (!token)
            {
                if (expectClosingBrace) throw new Error('FBX: ASCII 结构括号未闭合');

                return chunks;
            }
            if (token.kind === 'symbol' && token.value === '}')
            {
                cursor++;
                if (!expectClosingBrace) throw new Error('FBX: ASCII 结构出现多余的右括号');

                return chunks;
            }
            if (token.kind !== 'word' && token.kind !== 'string')
            {
                throw new Error(`FBX: ASCII 结构在字符位置附近出现非法语句起始 "${token.value}"`);
            }

            const name = String(take()!.value);
            const colon = take();
            if (colon?.kind !== 'symbol' || colon.value !== ':')
            {
                throw new Error(`FBX: ASCII 字段 "${name}" 后缺少冒号`);
            }

            const args: (string | number)[] = [];
            let children: FBXChunk[] = [];
            while (true)
            {
                const valueToken = peek();
                if (!valueToken || valueToken.kind === 'newline') break;
                if (valueToken.kind === 'symbol' && valueToken.value === '{')
                {
                    cursor++;
                    children = parseBlock(true);
                    break;
                }
                if (valueToken.kind === 'symbol' && valueToken.value === '}')
                {
                    break;
                }
                if (valueToken.kind === 'symbol')
                {
                    cursor++;
                    continue;
                }

                cursor++;
                args.push(valueToken.kind === 'number' ? Number(valueToken.value) : valueToken.value);
            }

            if (peek()?.kind === 'newline')
            {
                cursor++;
                while (true)
                {
                    const checkpoint = cursor;
                    skipNewlines();
                    if (peek()?.kind !== 'number') break;

                    while (peek() && peek()!.kind !== 'newline')
                    {
                        const continuationToken = take()!;
                        if (continuationToken.kind === 'number') args.push(Number(continuationToken.value));
                        else if (continuationToken.kind === 'string') args.push(continuationToken.value);
                    }
                    if (peek()?.kind === 'newline') cursor++;
                    if (cursor === checkpoint) break;
                }
            }

            chunks.push({ name, args, children });
        }
    }

    return parseBlock(false);
}

/**
 * 把 ASCII FBX 文本切成不丢行边界的 token。
 */
function tokenizeASCIIFBX(text: string): FBXValueToken[]
{
    const tokens: FBXValueToken[] = [];
    const numberPattern = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?/;
    let cursor = 0;

    while (cursor < text.length)
    {
        const char = text[cursor];
        if (char === ' ' || char === '\t' || char === '\r') { cursor++; continue; }
        if (char === '\n')
        {
            tokens.push({ kind: 'newline', value: '\n' });
            cursor++;
            continue;
        }
        if (char === ';')
        {
            while (cursor < text.length && text[cursor] !== '\n') cursor++;
            continue;
        }
        if (char === '"')
        {
            let value = '';
            cursor++;
            while (cursor < text.length && text[cursor] !== '"')
            {
                if (text[cursor] === '\\' && cursor + 1 < text.length)
                {
                    cursor++;
                    const escaped = text[cursor];
                    value += escaped === 'n' ? '\n'
                        : escaped === 'r' ? '\r'
                            : escaped === 't' ? '\t'
                                : escaped;
                }
                else
                {
                    value += text[cursor];
                }
                cursor++;
            }
            if (text[cursor] !== '"') throw new Error('FBX: ASCII 字符串未闭合');
            cursor++;
            tokens.push({ kind: 'string', value });
            continue;
        }
        if ('{}:,*'.includes(char))
        {
            tokens.push({ kind: 'symbol', value: char });
            cursor++;
            continue;
        }

        const rest = text.slice(cursor);
        const numberMatch = rest.match(numberPattern);
        if (numberMatch)
        {
            tokens.push({ kind: 'number', value: numberMatch[0] });
            cursor += numberMatch[0].length;
            continue;
        }

        let end = cursor;
        while (end < text.length && !/[\s{}:,*";]/.test(text[end])) end++;
        if (end === cursor) throw new Error(`FBX: ASCII 无法识别的字符 "${char}"`);
        tokens.push({ kind: 'word', value: text.slice(cursor, end) });
        cursor = end;
    }

    return tokens;
}

/**
 * 读取数组块：既接受 `Vertices: *N { a: ... }`，也接受 `a: ...` 的直接参数形式。
 */
function readArrayValues(chunk: FBXChunk): number[]
{
    const valueChunk = findChild(chunk, 'a') ?? chunk;

    return valueChunk.args.filter((arg): arg is number => typeof arg === 'number');
}

/**
 * 找一个直属子块。
 */
function findChild(chunk: FBXChunk, name: string): FBXChunk | undefined
{
    return chunk.children.find((child) => child.name === name);
}

/**
 * 找必需子块；缺失时报带几何/层名的错误。
 */
function requireChild(chunk: FBXChunk, name: string, geometryName: string, layerName: string): FBXChunk
{
    const child = findChild(chunk, name);
    if (!child) throw new Error(`FBX: Geometry "${geometryName}" 的 ${layerName} 层缺少 ${name}`);

    return child;
}

/**
 * 读取直属字符串子字段。
 */
function readStringChild(chunk: FBXChunk, name: string): string | undefined
{
    const value = findChild(chunk, name)?.args.find((arg) => typeof arg === 'string');

    return typeof value === 'string' ? value : undefined;
}

/**
 * 读第一个数值参数作为 object id。
 */
function readFirstNumber(chunk: FBXChunk): number | undefined
{
    const value = chunk.args.find((arg) => typeof arg === 'number');

    return typeof value === 'number' ? value : undefined;
}

/**
 * 读 object id 之后的第一个字符串作为对象名。
 */
function readStringAfterFirstNumber(chunk: FBXChunk): string | undefined
{
    let foundNumber = false;
    for (const arg of chunk.args)
    {
        if (typeof arg === 'number')
        {
            foundNumber = true;
        }
        else if (foundNumber)
        {
            return arg;
        }
    }

    return undefined;
}

/**
 * 去掉 FBX 的 `Type::` 命名空间前缀。
 */
function stripNamespace(name: string): string
{
    const separator = name.indexOf('::');

    return separator >= 0 ? name.slice(separator + 2) : name;
}

/**
 * 从源数组复制一个固定分量数的属性值。
 */
function appendAttribute(output: number[], source: number[], sourceIndex: number, componentCount: number): void
{
    const offset = sourceIndex * componentCount;
    for (let i = 0; i < componentCount; i++) output.push(source[offset + i]);
}

/**
 * 新建单位矩阵。
 */
function identityMatrix(): Matrix4x4
{
    return {
        __type__: 'Matrix4x4',
        elements: [
            1, 0, 0, 0,
            0, 1, 0, 0,
            0, 0, 1, 0,
            0, 0, 0, 1,
        ],
    };
}
