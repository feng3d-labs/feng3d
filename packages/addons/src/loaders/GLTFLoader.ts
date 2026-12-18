import { mat4Append, mat4FromPosition, mat4FromQuaternion, mat4FromScale, mat4Identity, mat4Invert, mat4TransformPoints, mat4TransformVector3, mat4Transpose, Matrix4x4, quatSet } from '@feng3d/math';
import type { Sampler, Texture } from '@feng3d/webgpu';
import { AssetType, CustomGeometry, Object3D, PropertyClip, PropertyClipPathItemType, reactive, StandardMaterial } from 'feng3d';
import type { AnimationClipData, Components, Skeleton, StandardMaterialSamplers, TextureResource } from 'feng3d';
import { createTextureFromRgba, isKTX2Bytes, loadKTX2Transcoder, type KTX2TranscoderConfig } from './ktx2/KTX2Transcoder';

/**
 * glTF 2.0 加载器（做深而非做多）。
 *
 * 支持：
 * - GLB 二进制容器（JSON chunk + BIN chunk）
 * - `.gltf` JSON 文档 + **内嵌 base64 buffer**（`data:application/octet-stream;base64,...`）
 * - 一个 mesh 的**全部 primitive**：每个 primitive 独立产出一份几何（不跨 primitive 合并）
 * - 节点层级（scenes/nodes/children）与节点变换（translation/rotation/scale，含 `matrix` 形式）
 * - POSITION / NORMAL / TEXCOORD_0 顶点属性与 indices
 * - primitive 的 `mode`：`TRIANGLES(4)`（含缺省）索引**一字不改**；`TRIANGLE_STRIP(5)` 与
 *   `TRIANGLE_FAN(6)` 在 **primitive 一级**把索引展开成独立三角形列表（strip 的奇数三角形交换
 *   后两个顶点以统一绕序），展开后 `mode` 记为 `4`。为什么不在材质上解决：本仓库的拓扑声明在
 *   材质上（`StandardMaterial.primitive.topology`），而 glTF 里一个材质可被多个 `mode` 不同的
 *   primitive 共用，挂在材质上无法同时表达，故只能在 primitive 级展开（详见
 *   `expandIndicesToTriangles`）
 * - 蒙皮顶点属性 `JOINTS_0`/`WEIGHTS_0`（存在时含第二组 `JOINTS_1`/`WEIGHTS_1`）→ 几何的
 *   `a_skinIndices`/`a_skinWeights`（第二组 `a_skinIndices1`/`a_skinWeights1`），每顶点最多 8 根骨骼
 * - 骨骼蒙皮数据（`skins`）：`joints` → `Skeleton.boneNames`、`inverseBindMatrices` → `Skeleton.boneInverses`，
 *   Skeleton 组件挂在引用该 skin 的节点上
 * - glTF `materials` 的**因子**映射到 StandardMaterial：`pbrMetallicRoughness.baseColorFactor` → `u_diffuse`、
 *   `doubleSided` → `cullFace`、`alphaMode`/`alphaCutoff` → `u_alphaThreshold`、`name` → `Material.name`
 *   （逐条映射依据见 `parseGLTFDocument` 内的 `buildMaterial`）
 * - primitive 按自身的 `material` 下标取材质；下标缺失或越界时回落到默认材质（灰色无高光），
 *   且每个 primitive 各持一份**独立**的材质数据（不共享实例，避免"改一处影响全部"）
 * - **纹理的索引链与来源**：`textures` / `images` / `samplers` 三个顶层数组被解析，
 *   解出 `material.<槽位>.index` → `textures[i].source` → `images[j].uri`（或
 *   `bufferView` + `mimeType`）这条链，落在 {@link GLTFResult.textures}（按 `textures` 下标一一对应）
 *   与 {@link GLTFPrimitive.textures}（该 primitive 的材质实际引用了哪些槽位）。`samplers` 的
 *   `wrapS`/`wrapT`/`magFilter`/`minFilter` 同时保留原始数字枚举，并映射成 WebGPU `Sampler`
 * - 覆盖的纹理槽位：`pbrMetallicRoughness.baseColorTexture` / `metallicRoughnessTexture`、
 *   `normalTexture` / `occlusionTexture` / `emissiveTexture`；`texCoord` 原样保留
 * - **纹理映射**：`baseColorTexture` → `s_diffuse`、`metallicRoughnessTexture` → `s_metallicRoughness`、
 *   `normalTexture` → `s_normal`、`emissiveTexture` → `s_emissive`，值是声明式纹理引用
 *   `{ __type__: 'Texture', url }`，由引擎的 `resolveTexture` 异步加载（见下段）
 *
 * 变换语义：**顶点在解析期被烘焙到世界空间**——每个节点沿父链累乘得到世界矩阵
 * （`M_world = M_local × M_parent_world`，与 {@link Object3DLogic.local2world} 同一约定），
 * 位置用世界矩阵变换、法线用其逆转置变换。因此产出的 Object3D 树只承载层级/名称，
 * 其自身 transform 保持单位矩阵，避免对已烘焙的顶点二次变换。
 *
 * **纹理映射**：在索引链之上，把 glTF PBR 基础通道写成声明式纹理引用
 * （`{ __type__: 'Texture', url }`，见 `TextureResource`），由引擎的 `resolveTexture` 异步加载：
 * `baseColorTexture` → `s_diffuse`、`metallicRoughnessTexture` → `s_metallicRoughness`、
 * `normalTexture` → `s_normal`、`emissiveTexture` → `s_emissive`。`occlusionTexture` 本阶段不映射。
 *
 * 来源转 url 的三条规则：`data:` URI（`.gltf` 内嵌图片）原样作为 url；普通 `uri`（外部图片）按
 * `baseUri` 解析成绝对地址——`loadGltfFromUrl` / `loadGLTFWithExternalBuffersFromUrl` 会传 glTF 自身地址，
 * `parseGLTF` 直接调用时没有基准、**原样保留**（不猜基准）；`bufferView`（GLB 内嵌图片）转成
 * `data:<mimeType>;base64,…`——GLB 的常见形态，转完即可被引擎加载。
 *
 * **Phase 1 通用场景导入扩展**：
 * - 交错顶点缓冲（`bufferViews[].byteStride`）按步长读取并拷贝为紧凑 TypedArray；
 * - `KHR_texture_basisu` / `.ktx2` / `image/ktx2` 贴图：`loadGltfFromUrl` / `loadGLTFWithExternalBuffersFromUrl` /
 *   `loadGLTFFromBuffer` 接受 `options.ktx2`（Basis transcoder JS/WASM 地址或注入 factory），异步转码为 RGBA8
 *   运行期 `Texture` 并替换材质对应槽位；`GLTFResult.ktx2Textures` 给出转码摘要；
 * - `cameras` 与 `KHR_lights_punctual` 灯光解析为 `GLTFResult.cameras/lights` 元数据（最小支持）；
 * - 贴图 `KHR_texture_basisu` / `KHR_texture_webp` / `EXT_texture_avif` 的 source 扩展字段可回退解析。
 *
 * 暂不支持：`alphaMode: 'BLEND'` 的透明混合、`occlusionTexture` 映射到材质、非 `TEXCOORD_0` 的纹理坐标、
 * `KHR_texture_transform` / `KHR_materials_*` 扩展语义、Draco/Meshopt 压缩（必需扩展明确报错）、
 * 同步 `parseGLTF` 不触发 KTX2 转码（需走异步加载 API）。外部 buffer URI 需用
 * `loadGLTFWithExternalBuffersFromUrl` 或 `loadGLTFFromBuffer`（内嵌数据）。
 *
 * **动画可播放（本批）**：`animations` 除索引链外，另产出 {@link GLTFResult.animationClips}——
 * 已读好关键帧、换算成毫秒、`path` 为场景根起的名称链，可直接挂到 `Animation` 组件播放。
 * 支持节点变换（translation/rotation/scale）与 morph weights；`LINEAR` / `STEP` / `CUBICSPLINE`
 * 三种 glTF 插值均精确保留，其中 CUBICSPLINE 保留切线并按 Hermite 采样。
 *
 * **非三角形图元显式抛错**（不静默当三角形画）：`POINTS(0)` / `LINES(1)` / `LINE_LOOP(2)` /
 * `LINE_STRIP(3)` 以及未知 `mode` 一律 `throw`，错误信息带上 `mode` 值。转换它们需要点/线材质，
 * 而加载器现在一律产出 `StandardMaterial`，本次不做转换；静默按三角形列表产出错误几何
 * （"画出来不对但不报错"）比直接失败更难排查，因此选择让调用方拿到可判别的失败。
 *
 * **蒙皮已落地（issue #337）**：带 `node.skin` 的节点产出 `SkinnedMeshRenderer`（而非 `MeshRenderer`），
 * 主库的 WGSL 蒙皮变体会按 `a_skinIndices`/`a_skinWeights`（含第二组）加权顶点位置。
 * `a_skinIndices` 等字段的接口声明在主库 `CustomGeometry`（顶点属性通道也已接通）。
 *
 * 对应 three.js addons/loaders/GLTFLoader.js（大幅简化）。
 */

/** glTF componentType → TypedArray 构造器 */
const COMPONENT_TYPES: Record<number, { new (n: number): ArrayBufferView; new (buffer: ArrayBufferLike): ArrayBufferView; BYTES_PER_ELEMENT: number }> = {
    5120: Int8Array,
    5121: Uint8Array,
    5122: Int16Array,
    5123: Uint16Array,
    5125: Uint32Array,
    5126: Float32Array,
};

/** glTF accessor.type → 每元素分量数 */
const TYPE_COMPONENTS: Record<string, number> = {
    SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4, MAT2: 4, MAT3: 9, MAT4: 16,
};

/**
 * glTF `normalized` 整数分量类型 → 反归一化除数。
 *
 * 规范（3.6.2.2）：无符号类型映射到 [0,1]（除以最大值）、有符号类型映射到 [-1,1]（除以最大值）。
 * 注意 `UNSIGNED_SHORT(5123)` 的除数是 65535 而非 255——蒙皮权重允许用 normalized 的 ushort。
 */
const NORMALIZED_DIVISORS: Record<number, number> = {
    5120: 127,   // BYTE
    5121: 255,   // UNSIGNED_BYTE
    5122: 32767, // SHORT
    5123: 65535, // UNSIGNED_SHORT
};

/** glTF 绘制模式：TRIANGLES（也是 `mode` 的缺省值） */
const MODE_TRIANGLES = 4;
/** glTF 绘制模式：TRIANGLE_STRIP */
const MODE_TRIANGLE_STRIP = 5;
/** glTF 绘制模式：TRIANGLE_FAN */
const MODE_TRIANGLE_FAN = 6;

/** 索引按绘制模式展开的结果（纯数据） */
interface ExpandedPrimitiveIndices
{
    /** 展开后的索引（`TRIANGLES` 为原样） */
    readonly indices: number[];
    /** 归一化后的绘制模式（三角形列表恒为 `4`） */
    readonly mode: number;
}

/**
 * 把 primitive 的索引按绘制模式展开成**独立三角形列表**。
 *
 * 目标几何一律按三角形列表被消费（CustomGeometry 只有索引数组，没有拓扑信息），因此
 * `TRIANGLE_STRIP`/`TRIANGLE_FAN` 必须在 **primitive 一级**把索引展开掉。为什么不去改材质拓扑：
 * 本仓库的拓扑确实声明在材质上（`StandardMaterial.primitive.topology`），但 glTF 里同一个材质
 * 可以被多个 primitive 共用，而这些 primitive 的 `mode` 可以不同——挂在材质上没法同时表达。
 *
 * 展开规则（顶点数据不动，只改索引）：
 * - `TRIANGLES(4)`（含缺省）：索引**一字不改**（返回原数组）；
 * - `TRIANGLE_STRIP(5)`：三角形 `i` 用 `(vi, vi+1, vi+2)`，但 `i` 为奇数时交换后两个顶点写成
 *   `(vi+1, vi, vi+2)`。strip 相邻三角形的绕序天然相反，不交换会让一半三角形朝向相反
 *   （开背面剔除时看起来像破洞，而且渲染器不会报错）；例如 `[0,1,2,3]` → `[0,1,2, 2,1,3]`；
 * - `TRIANGLE_FAN(6)`：固定的第 0 个顶点当扇心，三角形为 `(v0, vi, vi+1)`；
 * - 两者三角形个数均为 `顶点数 - 2`，展开后总长度 `3 * (n - 2)`；
 * - `POINTS(0)`/`LINES(1)`/`LINE_LOOP(2)`/`LINE_STRIP(3)` 及未知 `mode`：**显式抛错**（见文件头说明）。
 *
 * @param indices 原始索引（primitive 无 `indices` 时由调用方补 `[0..vertexCount-1]`）
 * @param mode glTF primitive 的绘制模式（缺省调用方按 `4` 传入）
 * @returns 展开后的索引与归一化后的绘制模式（成功时为 `4`）
 */
function expandIndicesToTriangles(indices: number[], mode: number): ExpandedPrimitiveIndices
{
    if (mode === MODE_TRIANGLES) return { indices, mode: MODE_TRIANGLES };

    if (mode !== MODE_TRIANGLE_STRIP && mode !== MODE_TRIANGLE_FAN)
    {
        throw new Error(`glTF: primitive 的 mode ${mode} 不受支持`
            + `（仅支持 4 TRIANGLES、5 TRIANGLE_STRIP、6 TRIANGLE_FAN）`);
    }

    const expanded: number[] = [];

    if (mode === MODE_TRIANGLE_STRIP)
    {
        for (let i = 0; i + 2 < indices.length; i++)
        {
            // 奇数三角形的绕序与相邻的偶数三角形相反，交换后两个顶点统一朝向
            if (i % 2 === 0) expanded.push(indices[i], indices[i + 1], indices[i + 2]);
            else expanded.push(indices[i + 1], indices[i], indices[i + 2]);
        }
    }
    else
    {
        for (let i = 1; i + 1 < indices.length; i++)
        {
            expanded.push(indices[0], indices[i], indices[i + 1]);
        }
    }

    return { indices: expanded, mode: MODE_TRIANGLES };
}

/** GLB 容器魔数 'glTF'（小端） */
const GLB_MAGIC = 0x46546c67;
/** GLB JSON chunk 类型 'JSON'（小端） */
const GLB_CHUNK_JSON = 0x4e4f534a;
/** GLB BIN chunk 类型 'BIN\0'（小端） */
const GLB_CHUNK_BIN = 0x004e4942;

/**
 * 材质某个槽位对纹理的引用（glTF `textureInfo`，规范 5.28）。
 *
 * 只是**索引链的第一跳**：`index` 指向 `textures[]`，真正的图片来源要继续走
 * `textures[index].source` → `images[]`。
 */
interface GLTFTextureRefDef
{
    /** `textures[]` 下标 */
    index: number;
    /** 用哪一组 TEXCOORD（glTF 缺省 `0`） */
    texCoord?: number;
    /** `normalTexture` 的法线强度（glTF 缺省 `1`，映射到 `u_normalScale`） */
    scale?: number;
    /** `occlusionTexture` 的环境光遮蔽强度（glTF 缺省 `1`，**未映射**） */
    strength?: number;
}

/**
 * glTF 材质定义（`materials[i]`）。
 *
 * 只声明**本轮实际消费**的字段：PBR 因子、四个基础通道的纹理引用与渲染状态。
 * 逐项映射见 `parseGLTFDocument` 内的 `buildMaterial`。
 *
 * 纹理引用有两条消费路径：`baseColorTexture` / `normalTexture` 进 `StandardMaterial` 的
 * `s_diffuse` / `s_normal`（声明式纹理引用，见 `buildMaterial`），全部槽位另进
 * {@link GLTFTextureUsage} 索引链（见 `resolveMaterialTextures`）。
 */
interface GLTFMaterialDef
{
    /** 材质名称（glTF 可选） */
    name?: string;
    /** PBR 金属-粗糙度参数 */
    pbrMetallicRoughness?: {
        /** 基础色因子 `[r,g,b,a]`，glTF 缺省 `[1,1,1,1]` */
        baseColorFactor?: number[];
        /** 金属度因子，glTF 缺省 `1` */
        metallicFactor?: number;
        /** 粗糙度因子，glTF 缺省 `1` */
        roughnessFactor?: number;
        /** 基础色贴图（索引链第一跳） */
        baseColorTexture?: GLTFTextureRefDef;
        /** 金属-粗糙度贴图（索引链第一跳） */
        metallicRoughnessTexture?: GLTFTextureRefDef;
    };
    /** 法线贴图（索引链第一跳） */
    normalTexture?: GLTFTextureRefDef;
    /** 环境光遮蔽贴图（索引链第一跳） */
    occlusionTexture?: GLTFTextureRefDef;
    /** 自发光贴图（索引链第一跳） */
    emissiveTexture?: GLTFTextureRefDef;
    /** 自发光颜色因子 `[r,g,b]`，glTF 缺省 `[0,0,0]` */
    emissiveFactor?: number[];
    /** 是否双面渲染（glTF 缺省 `false`，即单面 + 剔除背面） */
    doubleSided?: boolean;
    /** 透明度模式（glTF 缺省 `'OPAQUE'`） */
    alphaMode?: 'OPAQUE' | 'MASK' | 'BLEND';
    /** 透明度裁剪阈值，**仅 `alphaMode === 'MASK'` 时有效**（glTF 缺省 `0.5`） */
    alphaCutoff?: number;
}

/**
 * glTF 采样器定义（`samplers[i]`，规范 5.26）。
 *
 * 四个字段保留 glTF 的**数字枚举**，同时映射成 WebGPU `Sampler`。原始数字仍留在
 * {@link GLTFTextureInfo} 中，便于排错与无损往返。
 *
 * 枚举取值（规范 5.26 / 3.8.3）：
 * - `wrapS` / `wrapT`：`10497` REPEAT（缺省）、`33071` CLAMP_TO_EDGE、`33648` MIRRORED_REPEAT；
 * - `magFilter`：`9728` NEAREST、`9729` LINEAR；
 * - `minFilter`：`9728` NEAREST、`9729` LINEAR、`9984` NEAREST_MIPMAP_NEAREST、
 *   `9985` LINEAR_MIPMAP_NEAREST、`9986` NEAREST_MIPMAP_LINEAR、`9987` LINEAR_MIPMAP_LINEAR。
 *
 * `magFilter` / `minFilter` 在 glTF 里是**可缺省**的（缺省表示实现自选，规范没有规定具体值），
 * 因此这里不做缺省填充：缺省就是 `undefined`。
 */
interface GLTFSamplerDef
{
    /** S 轴环绕方式（数字枚举，见上） */
    wrapS?: number;
    /** T 轴环绕方式（数字枚举，见上） */
    wrapT?: number;
    /** 放大过滤（数字枚举，见上） */
    magFilter?: number;
    /** 缩小过滤（数字枚举，见上） */
    minFilter?: number;
    /** 采样器名称（glTF 可选） */
    name?: string;
}

/**
 * glTF 图片定义（`images[j]`，规范 5.16）。
 *
 * 来源二选一：
 * - `uri`：外部文件相对路径，或**内嵌 data URI**（`data:image/png;base64,...`，规范 3.6.1.1）；
 * - `bufferView` + `mimeType`：像素数据就在 buffer 里（GLB 常见），`mimeType` 必填。
 *
 * `uri` **原样保留字符串**：内嵌 `data:` URI 也不解码（解码属于"加载图片"，本加载器不做，
 * 见文件头"不支持"清单）。
 */
interface GLTFImageDef
{
    /** 图片来源（相对路径或内嵌 `data:` URI，**原样保留不解码**） */
    uri?: string;
    /** 图片 MIME 类型，如 `'image/png'` / `'image/jpeg'`（`bufferView` 形式必填） */
    mimeType?: string;
    /** 像素数据所在的 `bufferViews[]` 下标（与 `uri` 二选一） */
    bufferView?: number;
    /** 图片名称（glTF 可选） */
    name?: string;
}

/** glTF 纹理定义（`textures[i]`，规范 5.27）：`source` 指向 `images[]`，`sampler` 指向 `samplers[]` */
interface GLTFTextureDef
{
    /** 图片来源 `images[]` 下标（规范允许缺省：由扩展提供来源） */
    source?: number;
    /** 采样器 `samplers[]` 下标（缺省表示用 glTF 的缺省采样器，本加载器**不代为填充**） */
    sampler?: number;
    /** 纹理名称（glTF 可选） */
    name?: string;
    /** 纹理扩展（`KHR_texture_basisu` / `KHR_texture_webp` / `EXT_texture_avif` 提供 source） */
    extensions?: {
        readonly KHR_texture_basisu?: { readonly source?: number };
        readonly KHR_texture_webp?: { readonly source?: number };
        readonly EXT_texture_avif?: { readonly source?: number };
    };
}

/**
 * 一条纹理的解析结果（**纯数据**，`GLTFResult.textures[i]` 与 `textures[i]` 下标一一对应）。
 *
 * 它是索引链 `material.<槽位>.index` → `textures[i].source` → `images[j]` 的**终点数据**：
 * 调用方拿到 `uri`（或 `bufferView` + `mimeType`）即可自行决定怎么加载图片。
 *
 * 三处"不硬塞"的取舍：
 * - `uri` 原样保留（含 `data:image/png;base64,...` 内嵌数据，**不解码、不截断**）；
 * - 采样器的四个数字枚举原样保留（`sampler` 缺省时不填充 glTF 缺省采样器的值——那是"实现自选"，
 *   不是文档里写着的值）；
 * - `source` / `sampler` 下标越界时**只保留下标、不猜测来源、也不抛错**：贴图是装饰性数据，
 *   不该让整份资产加载失败（因子与几何仍可正常使用）。
 */
export interface GLTFTextureInfo
{
    /** 该纹理在 `textures[]` 中的下标（即 `material.<槽位>.index` 指向的值） */
    readonly textureIndex: number;
    /** `textures[i].source`，即图片来源 `images[]` 下标（文档缺省时为 undefined） */
    readonly sourceIndex?: number;
    /** `textures[i].sampler`，即采样器 `samplers[]` 下标（缺省或用不到时为 undefined） */
    readonly samplerIndex?: number;
    /** 映射后的 WebGPU 采样器；采样器缺省或下标越界时为 undefined */
    readonly sampler?: Sampler;
    /** `textures[i].name`（glTF 可选） */
    readonly name?: string;
    /** 图片来源 `uri`（相对路径或内嵌 `data:` URI，**原样保留**） */
    readonly uri?: string;
    /** 图片来源 `mimeType`（`bufferView` 形式必填） */
    readonly mimeType?: string;
    /** 图片来源 `bufferView`（像素数据在 buffer 里时给出） */
    readonly bufferView?: number;
    /** 图片在 `images[]` 中的下标（与 `sourceIndex` 同值；单独给出便于调用方按 image 检索） */
    readonly imageIndex?: number;
    /** `images[j].name`（glTF 可选） */
    readonly imageName?: string;
    /** 采样器 `wrapS`（数字枚举，原样保留） */
    readonly wrapS?: number;
    /** 采样器 `wrapT`（数字枚举，原样保留） */
    readonly wrapT?: number;
    /** 采样器 `magFilter`（数字枚举，原样保留） */
    readonly magFilter?: number;
    /** 采样器 `minFilter`（数字枚举，原样保留） */
    readonly minFilter?: number;
}

/**
 * 材质引用纹理的槽位名。
 *
 * 取值即 glTF 里的字段路径（`pbrMetallicRoughness.` 前缀省略），一眼看得出对应哪一项。
 */
export type GLTFTextureSlot =
    | 'baseColorTexture'
    | 'metallicRoughnessTexture'
    | 'normalTexture'
    | 'occlusionTexture'
    | 'emissiveTexture';

/**
 * 一个 primitive 的材质用到的**一张**贴图：槽位 + 索引链 + 终点来源。
 *
 * 调用方查"某材质用了哪些贴图"就是读 {@link GLTFPrimitive.textures}：
 * 每个 primitive 各持独立材质（见 {@link GLTFPrimitive.material}），故按 primitive 检索即可。
 */
export interface GLTFTextureUsage
{
    /** 材质中的槽位（`baseColorTexture` / `normalTexture` / …） */
    readonly slot: GLTFTextureSlot;
    /** 该槽位的 `textureInfo.index`（`textures[]` 下标，与 {@link GLTFTextureInfo.textureIndex} 同值） */
    readonly textureIndex: number;
    /** 该槽位的 `texCoord`（glTF 缺省 `0`，此处补成 0 因为它是规范写明的缺省值） */
    readonly texCoord: number;
    /** 索引链解出的终点数据 */
    readonly texture: GLTFTextureInfo;
}

/** glTF JSON 文档结构（仅声明本加载器用到的字段） */
interface GLTFJson
{
    asset?: { version?: string };
    /** 使用到的扩展名（用于识别 KTX2/webp/avif 等） */
    extensionsUsed?: string[];
    /** 必需扩展名（Draco/Meshopt 等未支持扩展在加载期明确报错） */
    extensionsRequired?: string[];
    /** 相机定义（最小支持，`nodes[].camera` 引用本数组下标） */
    cameras?: {
        name?: string;
        type: 'perspective' | 'orthographic';
        perspective?: { yfov?: number; znear?: number; zfar?: number; aspectRatio?: number };
        orthographic?: { xmag?: number; ymag?: number; znear?: number; zfar?: number };
    }[];
    /** 顶层扩展（当前支持 `KHR_lights_punctual` 灯光元数据） */
    extensions?: {
        KHR_lights_punctual?: {
            lights?: {
                name?: string;
                type: 'directional' | 'point' | 'spot';
                color?: number[];
                intensity?: number;
                range?: number;
                spot?: { innerConeAngle?: number; outerConeAngle?: number };
            }[];
        };
    };
    buffers?: { byteLength: number; uri?: string }[];
    bufferViews?: { buffer?: number; byteOffset?: number; byteLength: number; byteStride?: number; target?: number }[];
    accessors?: {
        bufferView?: number;
        componentType: number;
        count: number;
        byteOffset?: number;
        type: string;
        normalized?: boolean;
        /** glTF 规范要求动画的 input accessor 必须带 min/max（时长可以直接从这两个值取） */
        min?: number[];
        max?: number[];
    }[];
    /** 材质定义（primitive 的 `material` 指向本数组下标） */
    materials?: GLTFMaterialDef[];
    /** 采样器定义（`textures[i].sampler` 指向本数组下标） */
    samplers?: GLTFSamplerDef[];
    /** 图片定义（`textures[i].source` 指向本数组下标） */
    images?: GLTFImageDef[];
    /** 纹理定义（材质槽位的 `index` / `textureInfo.index` 指向本数组下标） */
    textures?: GLTFTextureDef[];
    /** 动画定义（`channels` 指向 `samplers`，`samplers` 的 input/output 指向 `accessors`） */
    animations?: {
        name?: string;
        channels: { sampler: number; target: { node?: number; path?: string } }[];
        samplers: { input: number; output: number; interpolation?: string }[];
    }[];
    meshes?: {
        name?: string;
        /** 初始 morph 权重（与 `primitives[].targets` 的 target 数对应；缺省视为全 0） */
        weights?: number[];
        primitives: {
            attributes: Record<string, number>;
            indices?: number;
            material?: number;
            mode?: number;
            /**
             * morph target（形变目标）列表：每个 target 只声明它改动哪些属性。
             * 本加载器目前只取 `POSITION`（NORMAL 等其它 delta 不产出）。
             */
            targets?: { POSITION?: number }[];
        }[];
    }[];
    nodes?: {
        mesh?: number;
        skin?: number;
        camera?: number;
        children?: number[];
        matrix?: number[];
        translation?: number[];
        rotation?: number[];
        scale?: number[];
        name?: string;
        extensions?: {
            KHR_lights_punctual?: { light?: number };
        };
    }[];
    /** 骨骼蒙皮定义（`joints` 为 node 下标列表，`inverseBindMatrices` 为 MAT4 accessor 下标） */
    skins?: {
        name?: string;
        joints: number[];
        inverseBindMatrices?: number;
        skeleton?: number;
    }[];
    scenes?: { nodes?: number[]; name?: string }[];
    scene?: number;
}

/** 单个 glTF primitive 解析结果 */
export interface GLTFPrimitive
{
    /** 所属 glTF mesh 在 `meshes` 中的下标 */
    readonly meshIndex: number;
    /** 该 primitive 在 `mesh.primitives` 中的下标 */
    readonly primitiveIndex: number;
    /** 产出该 primitive 的节点在 `nodes` 中的下标（未挂在任何节点上时为 -1） */
    readonly nodeIndex: number;
    /** 顶点数 */
    readonly vertexCount: number;
    /**
     * 归一化后的绘制模式，恒为 `4`（TRIANGLES）。
     *
     * `TRIANGLE_STRIP(5)` / `TRIANGLE_FAN(6)` 的索引已在解析期展开成独立三角形列表；
     * `POINTS`/`LINES`/`LINE_LOOP`/`LINE_STRIP` 与未知 `mode` 直接抛错，不会产出 primitive。
     * 保留本字段是为了让调用方能确认"几何已是三角形列表"这一不变量。
     */
    readonly mode: number;
    /**
     * 该 primitive 的材质（按自身 `material` 下标解析 `materials[i]` 的因子与贴图）。
     *
     * `material` 下标缺失或越界时回落到默认材质；无论哪条路径，每个 primitive
     * 都持有**独立**的材质数据实例。`s_diffuse` / `s_normal` 是声明式纹理引用，
     * 由引擎异步加载（见下方 `textures` 与文件头"纹理映射"）。
     */
    readonly material: StandardMaterial;
    /**
     * 该 primitive 的材质**实际引用**的贴图（按槽位固定顺序，见 {@link GLTFTextureSlot}）。
     *
     * 每项含槽位名 + `texCoord` + 索引链解出的终点数据（{@link GLTFTextureInfo}）。
     * 其中 `baseColorTexture` / `normalTexture` 已同时写进 `material.s_diffuse` / `material.s_normal`
     * （声明式纹理引用）；其余三个槽位没有语义对应的材质字段，这里保留"该去哪加载"的信息。
     *
     * 材质下标缺失/越界（回落默认材质）或材质没写任何贴图时为空数组。
     */
    readonly textures: GLTFTextureUsage[];
    /** 该 primitive 的几何数据（顶点已烘焙到世界空间） */
    readonly geometry: CustomGeometry;
    /**
     * morph target（形变目标）的 `POSITION` delta，按 `primitives[].targets` 顺序。
     *
     * 每项是扁平数组（每顶点 3 个分量，与 `geometry.positions` 的顶点数一致）；
     * delta 是**方向量**，因此只做了世界矩阵的线性部分（旋转/缩放），不含平移。
     * 无 `targets` 的 primitive 为空数组。
     */
    readonly morphTargets: number[][];
    /**
     * 该 primitive 的初始 morph 权重（glTF 的 `meshes[].weights`）。
     *
     * 长度与 {@link GLTFPrimitive.morphTargets} 一致；文档未给 `weights` 时按 glTF 规范视为全 0。
     * 无 `targets` 的 primitive 为空数组。
     */
    readonly morphWeights: number[];
}

/** 一个 glTF mesh 的解析结果（含它挂载到的节点） */
export interface GLTFMesh
{
    /** 所属 glTF mesh 在 `meshes` 中的下标 */
    readonly meshIndex: number;
    /** 承载该 mesh 的节点在 `nodes` 中的下标（未挂载时为 -1） */
    readonly nodeIndex: number;
    /** 该 mesh 的**全部** primitive（顺序与 glTF 一致） */
    readonly primitives: GLTFPrimitive[];
}

/** 一个 glTF skin（骨骼蒙皮）的解析结果 */
export interface GLTFSkin
{
    /** 该 skin 在 `skins` 中的下标 */
    readonly skinIndex: number;
    /** skin 名称（glTF 未命名时为 undefined） */
    readonly name?: string;
    /** 引用该 skin 的节点在 `nodes` 中的下标（即 `node.skin` 所在节点） */
    readonly nodeIndex: number;
    /**
     * 骨骼名称列表（与 `skins[].joints` 逐项对应）。
     *
     * 取名规则与建树时**完全一致**（`nodeDef.name || \`node_${index}\``），
     * 因此 `SkeletonLogic` 能在实体树里按这些名字找到骨骼对象。
     */
    readonly boneNames: string[];
    /** 骨骼逆绑定矩阵列表（与 `joints` 逐项对应，列主序） */
    readonly boneInverses: Matrix4x4[];
}

/** 一个 glTF 动画采样器：`input`（关键帧时间）/ `output`（关键帧值）都是 accessor 下标 */
export interface GLTFAnimationSampler
{
    /** 该 sampler 在 `animations[i].samplers` 中的下标 */
    readonly samplerIndex: number;
    /** 关键帧时间的 accessor 下标 */
    readonly inputAccessor: number;
    /** 关键帧值的 accessor 下标 */
    readonly outputAccessor: number;
    /**
     * 插值方式。
     *
     * glTF 规范只允许 `LINEAR` / `STEP` / `CUBICSPLINE`，缺省是 `LINEAR`；
     * 未知值在解析期显式失败。
     */
    readonly interpolation: 'LINEAR' | 'STEP' | 'CUBICSPLINE';
    /** 时间范围（取自 `input` accessor 的 `min`；规范要求提供，缺失时为 undefined） */
    readonly timeMin?: number;
    /** 时间范围（取自 `input` accessor 的 `max`） */
    readonly timeMax?: number;
}

/** 一个 glTF 动画通道：把某个 sampler 应用到某个节点的某个属性上 */
export interface GLTFAnimationChannel
{
    /** 该 channel 在 `animations[i].channels` 中的下标 */
    readonly channelIndex: number;
    /** 指向 `animations[i].samplers` 的下标 */
    readonly samplerIndex: number;
    /**
     * 目标节点在 `nodes` 中的下标。
     *
     * 规范里 `target.node` 是可选的；越界或缺省时**如实保留 undefined**，不猜指向谁。
     */
    readonly targetNode?: number;
    /** 目标属性（`translation` / `rotation` / `scale` / `weights`，原样保留） */
    readonly targetPath?: string;
}

/** 一个 glTF 动画的解析结果 */
export interface GLTFAnimation
{
    /** 该 animation 在 `animations` 中的下标 */
    readonly animationIndex: number;
    /** 动画名称（glTF 未命名时为 undefined） */
    readonly name?: string;
    /** 采样器列表（与 `animations[i].samplers` 逐项对应） */
    readonly samplers: GLTFAnimationSampler[];
    /** 通道列表（与 `animations[i].channels` 逐项对应） */
    readonly channels: GLTFAnimationChannel[];
    /**
     * 整段动画的时间范围 = 各采样器时间范围的**并集**（无可用范围时为 undefined）。
     *
     * 之所以另给一份：单一 sampler 的范围只是它自己那条曲线的，而"动画多长"要取全部曲线的并集。
     */
    readonly timeMin?: number;
    readonly timeMax?: number;
}

/** glTF 相机定义（最小支持：仅保留投影参数与所在节点，供示例/调用方使用） */
export interface GLTFCamera
{
    /** `cameras[]` 下标 */
    readonly cameraIndex: number;
    /** 相机名称（glTF 可选） */
    readonly name?: string;
    /** 投影类型 */
    readonly type: 'perspective' | 'orthographic';
    /** 透视：垂直视场角（弧度） */
    readonly yfov?: number;
    /** 近裁面（米） */
    readonly znear: number;
    /** 远裁面（米；透视缺省为无穷远时 undefined） */
    readonly zfar?: number;
    /** 透视：宽高比（glTF 可选） */
    readonly aspectRatio?: number;
    /** 正交：水平放大系数 */
    readonly xmag?: number;
    /** 正交：垂直放大系数 */
    readonly ymag?: number;
    /** 引用该相机的节点下标 */
    readonly nodeIndex?: number;
    /** 引用该相机的节点名称 */
    readonly nodeName?: string;
}

/** glTF 灯光定义（`KHR_lights_punctual` 最小支持：颜色/强度/类型与所在节点） */
export interface GLTFLight
{
    /** 灯光在 `extensions.KHR_lights_punctual.lights[]` 中的下标 */
    readonly lightIndex: number;
    /** 灯光名称（glTF 可选） */
    readonly name?: string;
    /** 灯光类型 */
    readonly type: 'directional' | 'point' | 'spot';
    /** 线性 RGB 颜色（缺省 `[1,1,1]`） */
    readonly color: [number, number, number];
    /** 强度（缺省 1；directional 单位 lux，point/spot 单位 candela） */
    readonly intensity: number;
    /** 影响范围（point/spot 可选） */
    readonly range?: number;
    /** 聚光参数（spot 可选） */
    readonly spot?: { readonly innerConeAngle: number; readonly outerConeAngle: number };
    /** 引用该灯光的节点下标 */
    readonly nodeIndex?: number;
    /** 引用该灯光的节点名称 */
    readonly nodeName?: string;
}

/** 一张 KTX2/Basis 贴图的转码结果摘要 */
export interface GLTFKtx2Texture
{
    /** `images[]` 下标 */
    readonly imageIndex: number;
    /** 引用该图片的 `textures[]` 下标列表 */
    readonly textureIndexes: readonly number[];
    /** 图像宽 */
    readonly width: number;
    /** 图像高 */
    readonly height: number;
    /** Basis 源格式（ETC1S / UASTC） */
    readonly sourceFormat: 'etc1s' | 'uastc';
    /** 源文件是否带 alpha */
    readonly hasAlpha: boolean;
}

/** glTF/GLB 异步加载选项 */
export interface GLTFLoadOptions
{
    /**
     * KTX2/Basis 转码器配置。文档中包含 `KHR_texture_basisu` / `.ktx2` 图片时必填；
     * 缺省会抛出带指引的错误（不静默把压缩数据当普通图片加载）。
     */
    readonly ktx2?: KTX2TranscoderConfig;
    /** 自定义 fetch（测试/鉴权场景） */
    readonly fetchImpl?: typeof fetch;
}

/** 从内存字节加载 glTF/GLB 的选项 */
export interface GLTFBufferLoadOptions extends GLTFLoadOptions
{
    /** 用于解析相对图片 URL 的基准（文件选择/拖拽单文件场景可省略） */
    readonly baseUri?: string;
}

/** glTF 解析结果 */
export interface GLTFResult
{
    /** 根节点（含所有 node 层级 + mesh） */
    readonly root: Object3D;
    /** 全部相机（无 `cameras` 时为空数组） */
    readonly cameras: GLTFCamera[];
    /** 全部灯光（无 `KHR_lights_punctual` 时为空数组） */
    readonly lights: GLTFLight[];
    /** KTX2/Basis 贴图转码摘要（同步 parse 无转码时为空数组） */
    readonly ktx2Textures: GLTFKtx2Texture[];
    /** 全部 primitive 的平铺列表（含未挂在场景中的 mesh） */
    readonly primitives: GLTFPrimitive[];
    /** 按 glTF mesh 分组的 primitive 列表 */
    readonly meshes: GLTFMesh[];
    /** 全部 skin 的平铺列表（无 `skins` 的文档为空数组） */
    readonly skins: GLTFSkin[];
    /** 全部动画（无 `animations` 的文档为空数组）。**只解析结构与时长**；可播放数据见 {@link GLTFResult.animationClips} */
    readonly animations: GLTFAnimation[];
    /**
     * 可直接挂到 `Animation` 组件播放的动画片段（与 `animations` 同序，无 `animations` 时为空数组）。
     *
     * 由 {@link GLTFResult} 的解析过程顺带产出：把 glTF 的
     * `channel → sampler → accessor` 索引链读成关键帧数据，生成 feng3d 的
     * `PropertyClip`（时间单位换算成**毫秒**，`path` 是从 glTF 场景根到目标节点的**名称链**）。
     * 把 `Animation` 组件挂在 {@link GLTFResult.root} 上、`animation` 指向其中一项即可播放。
     *
     * 覆盖**节点变换**（`translation` / `rotation` / `scale`）与 morph `weights`；
     * `LINEAR` / `STEP` / `CUBICSPLINE` 三种插值均保留到 {@link PropertyClip}。
     * CUBICSPLINE 保留每帧输入/输出切线并按 Hermite 采样；四元数 LINEAR 使用 slerp。
     */
    readonly animationClips: AnimationClipData[];
    /**
     * 全部纹理的解析结果（与 `json.textures` **下标一一对应**，无 `textures` 的文档为空数组）。
     *
     * 每项已走完索引链 `textureInfo.index` → `textures[i].source` → `images[j]`，
     * 给出 `uri`（或 `bufferView` + `mimeType`）与采样器的原始枚举值。
     * **图片没有加载**，调用方据此自行加载（口径同 `MTLMaterialRecord.textureFiles`）。
     *
     * "某材质用了哪些贴图"看 {@link GLTFPrimitive.textures}（含槽位名与 `texCoord`）；
     * 本列表用于按 `textureIndex` 反查来源。
     */
    readonly textures: GLTFTextureInfo[];
}

/** glTF accessor 读取结果 */
interface AccessorData
{
    /** 类型化数组（已按 accessor 的 byteOffset/byteLength 从 buffer 中切出独立副本） */
    readonly array: ArrayBufferView;
    /** 该 accessor 是否为整数归一化数据（如 Int8/Uint16 归一化到 [0,1] 或 [-1,1]） */
    readonly normalized: boolean;
    /** 分量类型（glTF componentType） */
    readonly componentType: number;
}

/** 同步解析后交给异步 KTX2 转码用的图片源描述 */
interface GLTFImageSource
{
    readonly imageIndex: number;
    readonly uri?: string;
    readonly mimeType?: string;
    readonly bytes?: Uint8Array;
    readonly usedByBasisU: boolean;
}

/** 材质纹理槽位 → StandardMaterial 字段名（KTX2 转码后替换为运行期 Texture） */
const SLOT_TO_MATERIAL_FIELD: Partial<Record<GLTFTextureSlot, 's_diffuse' | 's_metallicRoughness' | 's_normal' | 's_emissive'>> = {
    baseColorTexture: 's_diffuse',
    metallicRoughnessTexture: 's_metallicRoughness',
    normalTexture: 's_normal',
    emissiveTexture: 's_emissive',
};

function isKtx2ImageSource(source: GLTFImageSource): boolean
{
    if (source.usedByBasisU) return true;
    if (source.mimeType?.toLowerCase() === 'image/ktx2') return true;
    if (source.bytes && isKTX2Bytes(source.bytes)) return true;
    if (source.uri)
    {
        const path = source.uri.split(/[?#]/)[0].toLowerCase();
        if (path.endsWith('.ktx2') || path.endsWith('.basis')) return true;
    }

    return false;
}

/** 解析 glTF `cameras`（最小支持；节点引用关系从 `nodes[].camera` 反查） */
function parseCameras(json: GLTFJson, nodes: NonNullable<GLTFJson['nodes']>): GLTFCamera[]
{
    const camerasDef = json.cameras || [];
    if (camerasDef.length === 0) return [];

    const nodeByCamera = new Map<number, number>();
    for (let i = 0; i < nodes.length; i++)
    {
        const cameraIndex = nodes[i]?.camera;
        if (cameraIndex !== undefined && !nodeByCamera.has(cameraIndex)) nodeByCamera.set(cameraIndex, i);
    }

    return camerasDef.map((cameraDef, cameraIndex) =>
    {
        const nodeIndex = nodeByCamera.get(cameraIndex);
        const nodeName = nodeIndex === undefined ? undefined : (nodes[nodeIndex]?.name || `node_${nodeIndex}`);
        const base = {
            cameraIndex,
            ...(cameraDef.name !== undefined && { name: cameraDef.name }),
            ...(nodeIndex !== undefined && { nodeIndex }),
            ...(nodeName !== undefined && { nodeName }),
        };

        if (cameraDef.type === 'orthographic')
        {
            const ortho = cameraDef.orthographic || {};

            return {
                ...base,
                type: 'orthographic' as const,
                znear: ortho.znear ?? 0,
                ...(ortho.zfar !== undefined && { zfar: ortho.zfar }),
                ...(ortho.xmag !== undefined && { xmag: ortho.xmag }),
                ...(ortho.ymag !== undefined && { ymag: ortho.ymag }),
            };
        }
        const persp = cameraDef.perspective || {};

        return {
            ...base,
            type: 'perspective' as const,
            znear: persp.znear ?? 0.01,
            ...(persp.yfov !== undefined && { yfov: persp.yfov }),
            ...(persp.zfar !== undefined && { zfar: persp.zfar }),
            ...(persp.aspectRatio !== undefined && { aspectRatio: persp.aspectRatio }),
        };
    });
}

/** 解析 `KHR_lights_punctual` 灯光（最小支持；节点引用关系从 `nodes[].extensions` 反查） */
function parseLights(json: GLTFJson, nodes: NonNullable<GLTFJson['nodes']>): GLTFLight[]
{
    const lightsDef = json.extensions?.KHR_lights_punctual?.lights || [];
    if (lightsDef.length === 0) return [];

    const nodeByLight = new Map<number, number>();
    for (let i = 0; i < nodes.length; i++)
    {
        const lightIndex = nodes[i]?.extensions?.KHR_lights_punctual?.light;
        if (lightIndex !== undefined && !nodeByLight.has(lightIndex)) nodeByLight.set(lightIndex, i);
    }

    return lightsDef.map((lightDef, lightIndex) =>
    {
        const nodeIndex = nodeByLight.get(lightIndex);
        const nodeName = nodeIndex === undefined ? undefined : (nodes[nodeIndex]?.name || `node_${nodeIndex}`);
        const color = lightDef.color;
        const c0 = color?.[0] ?? 1;
        const c1 = color?.[1] ?? 1;
        const c2 = color?.[2] ?? 1;

        return {
            lightIndex,
            ...(lightDef.name !== undefined && { name: lightDef.name }),
            type: lightDef.type,
            color: [c0, c1, c2] as [number, number, number],
            intensity: lightDef.intensity ?? 1,
            ...(lightDef.range !== undefined && { range: lightDef.range }),
            ...(lightDef.spot !== undefined && {
                spot: {
                    innerConeAngle: lightDef.spot.innerConeAngle ?? 0,
                    outerConeAngle: lightDef.spot.outerConeAngle ?? Math.PI / 4,
                },
            }),
            ...(nodeIndex !== undefined && { nodeIndex }),
            ...(nodeName !== undefined && { nodeName }),
        };
    });
}

/** 对已解析结果做 KTX2/Basis 异步转码，并把材质槽位换成运行期 Texture */
async function finalizeGLTFKtx2(
    json: GLTFJson,
    result: GLTFResult,
    imageSources: readonly GLTFImageSource[],
    options?: GLTFLoadOptions,
): Promise<GLTFResult>
{
    const required = json.extensionsRequired || [];
    const unsupported = required.filter((ext) => ext === 'KHR_draco_mesh_compression' || ext === 'EXT_meshopt_compression');

    if (unsupported.length > 0)
    {
        throw new Error(`glTF: 必需扩展 ${unsupported.join(', ')} 暂不支持（Draco/Meshopt 压缩几何）`);
    }

    const ktx2ImageIndexes = new Set<number>();

    for (const info of result.textures)
    {
        if (info.sourceIndex === undefined) continue;
        const source = imageSources[info.sourceIndex];
        if (source && isKtx2ImageSource(source)) ktx2ImageIndexes.add(info.sourceIndex);
    }

    if (ktx2ImageIndexes.size === 0) return result;

    if (!options?.ktx2)
    {
        throw new Error('glTF: 检测到 KTX2/Basis 贴图，但未提供 options.ktx2 转码器配置（basis_transcoder.js / .wasm 地址或 basisFactory）');
    }

    const transcoder = await loadKTX2Transcoder(options.ktx2);
    const fetchImpl = options.fetchImpl ?? fetch;
    const decodedByImage = new Map<number, { texture: Texture; info: GLTFKtx2Texture }>();

    // 外部 KTX2 贴图并发取回（FlightHelmet 15 张、ChronographWatch 8 张）：逐张串行等待网络会
    // 把远程样例加载时间拉长数倍；转码仍按顺序（WASM 单线程同步）执行。
    const imageIndexes = Array.from(ktx2ImageIndexes);
    const imageBytes = await Promise.all(imageIndexes.map(async (imageIndex) =>
    {
        const source = imageSources[imageIndex];

        if (source.bytes) return { imageIndex, bytes: source.bytes };

        if (!source.uri) throw new Error(`glTF: images[${imageIndex}] 缺少可读取的 KTX2 数据`);
        const response = await fetchImpl(source.uri);

        if (!response.ok)
        {
            throw new Error(`glTF: 加载 KTX2 贴图 "${source.uri}" 失败（HTTP ${response.status} ${response.statusText}）`);
        }

        return { imageIndex, bytes: new Uint8Array(await response.arrayBuffer()) };
    }));

    for (const { imageIndex, bytes } of imageBytes)
    {
        const decoded = transcoder.transcode(bytes);
        const texture = createTextureFromRgba(decoded.width, decoded.height, decoded.rgba);
        const textureIndexes = result.textures
            .filter((info) => info.sourceIndex === imageIndex)
            .map((info) => info.textureIndex);

        decodedByImage.set(imageIndex, {
            texture,
            info: {
                imageIndex,
                textureIndexes,
                width: decoded.width,
                height: decoded.height,
                sourceFormat: decoded.sourceFormat,
                hasAlpha: decoded.hasAlpha,
            },
        });
    }

    const textureByIndex = new Map<number, Texture>();

    for (const info of result.textures)
    {
        if (info.sourceIndex === undefined) continue;
        const decoded = decodedByImage.get(info.sourceIndex);
        if (decoded) textureByIndex.set(info.textureIndex, decoded.texture);
    }

    for (const primitive of result.primitives)
    {
        for (const usage of primitive.textures)
        {
            const texture = textureByIndex.get(usage.textureIndex);
            if (!texture) continue;
            const field = SLOT_TO_MATERIAL_FIELD[usage.slot];
            if (!field) continue;
            (primitive.material as unknown as Record<string, unknown>)[field] = texture;
        }
    }

    return {
        ...result,
        ktx2Textures: Array.from(decodedByImage.values()).map((entry) => entry.info),
    };
}

async function parseGLTFDocumentAsync(
    json: GLTFJson,
    buffers: ArrayBuffer[],
    baseUri: string | undefined,
    options?: GLTFLoadOptions,
): Promise<GLTFResult>
{
    let imageSources: GLTFImageSource[] = [];
    const result = parseGLTFDocument(json, buffers, baseUri, (sources) => { imageSources = sources; });

    return finalizeGLTFKtx2(json, result, imageSources, options);
}

async function parseGLTFTextAsync(
    text: string,
    externalBuffers: ReadonlyMap<string, ArrayBuffer> | undefined,
    baseUri: string | undefined,
    options?: GLTFLoadOptions,
): Promise<GLTFResult>
{
    const json: GLTFJson = JSON.parse(text);
    const buffers = (json.buffers || []).map((bufferDef, i) => decodeBuffer(bufferDef, i, null, externalBuffers));

    return parseGLTFDocumentAsync(json, buffers, baseUri, options);
}

/**
 * 从 URL 加载 glTF 资源。
 *
 * 依据内容魔数分发（比看 URL 后缀可靠，后缀可能是查询串/带 hash 的）：
 * 以 `glTF` 魔数开头走 GLB 解析，否则按 JSON 文档解析。
 * 外部文件 buffer URI 未支持（请用 {@link loadGLTFWithExternalBuffersFromUrl}）。
 * 文档含 KTX2/Basis 贴图时需在 `options.ktx2` 提供转码器配置。
 *
 * @param url glTF/GLB 资源地址
 * @param options KTX2 转码器配置与自定义 fetch
 */
export async function loadGltfFromUrl(url: string, options?: GLTFLoadOptions): Promise<GLTFResult>
{
    const fetchImpl = options?.fetchImpl ?? fetch;
    const resp = await fetchImpl(url);
    if (!resp.ok)
    {
        throw new Error(`glTF: 加载 "${url}" 失败（HTTP ${resp.status} ${resp.statusText}）`);
    }

    const buffer = await resp.arrayBuffer();

    if (buffer.byteLength >= 4 && new DataView(buffer).getUint32(0, true) === GLB_MAGIC)
    {
        return parseGLBBufferAsync(buffer, url, options);
    }

    // 传 url 作为图片 uri 的解析基准：纹理声明能直接拿到可加载的绝对地址
    return parseGLTFTextAsync(new TextDecoder().decode(buffer), undefined, url, options);
}

/** 「调用方没有提供该文件」时提示该怎么办（避免只报错不给方向） */
const EXTERNAL_BUFFER_HINT = '若要按 URL 加载含外部 buffer 的 .gltf，请改用 loadGLTFWithExternalBuffersFromUrl';

/**
 * 取出 `.gltf` JSON 里**需要自己去取**的那些 `buffers[].uri`（不含 `data:` 内嵌与 GLB 的 BIN chunk）。
 *
 * @param text `.gltf` 文档内容
 * @returns 去重后的外部 uri 列表（**保持书写顺序**）
 */
export function collectExternalBufferUris(text: string): string[]
{
    const json: GLTFJson = JSON.parse(text);
    const uris: string[] = [];

    for (const bufferDef of json.buffers || [])
    {
        const uri = bufferDef.uri;

        // `undefined` = 来自 GLB 的 BIN chunk；`data:` = 自带数据，都不需要取
        if (!uri || uri.startsWith('data:') || uris.includes(uri)) continue;
        uris.push(uri);
    }

    return uris;
}

/**
 * 从 URL 加载 glTF，并**自动取回它引用的外部 buffers**。
 *
 * 与 {@link loadGltfFromUrl} 的区别：那个只取主文件，遇到 `buffers[].uri` 指向外部文件时会抛错
 * （因为 `parseGLTF` 是同步的，它不可能自己去取）。本函数先取主文件，若是 `.gltf` 便解析出
 * 外部 uri、按 **相对 glTF 的 URL** 并发取回、再注入给解析器；`.glb` 自包含，行为与
 * {@link loadGltfFromUrl} 一致。
 *
 * IO 策略与 OBJ 的 `loadOBJWithMaterialsFromUrl`（#352）保持一致：
 * 相对 URL 用 `new URL(uri, gltfUrl)` 解析、多个引用并发取回但**保序**、**取不到就抛错**且
 * 错误信息带「哪个 glTF、哪个 uri、HTTP 状态」——不静默降级（静默会让用户拿到缺顶点的模型
 * 却以为加载成功了）。
 *
 * @param gltfUrl glTF/GLB 资源地址
 * @returns 解析结果（与 {@link parseGLTF} 相同）
 */
export async function loadGLTFWithExternalBuffersFromUrl(gltfUrl: string, options?: GLTFLoadOptions): Promise<GLTFResult>
{
    const fetchImpl = options?.fetchImpl ?? fetch;
    const resp = await fetchImpl(gltfUrl);
    if (!resp.ok)
    {
        throw new Error(`glTF: 加载 "${gltfUrl}" 失败（HTTP ${resp.status} ${resp.statusText}）`);
    }
    const buffer = await resp.arrayBuffer();

    // GLB 自包含（其 BIN chunk 就是全部数据）
    if (buffer.byteLength >= 4 && new DataView(buffer).getUint32(0, true) === GLB_MAGIC)
    {
        return parseGLBBufferAsync(buffer, gltfUrl, options);
    }

    const text = new TextDecoder().decode(buffer);
    const uris = collectExternalBufferUris(text);

    if (uris.length === 0)
    {
        // 没有外部引用：与 loadGltfFromUrl 完全等价，不必多绕
        return parseGLTFTextAsync(text, undefined, gltfUrl, options);
    }

    // `new URL` 在 gltfUrl 本身是相对地址时会抛错，此处如实抛给调用方（与 #352 一致）
    const urls = uris.map((uri) => new URL(uri, gltfUrl).href);

    // 各外部 buffer 互相独立，并发取回；Promise.all 按 urls 顺序收结果，与书写顺序一致
    const contents = await Promise.all(urls.map(async (url) =>
    {
        const r = await fetchImpl(url);
        if (!r.ok)
        {
            throw new Error(
                `glTF "${gltfUrl}" 引用的 "${url}" 加载失败（HTTP ${r.status} ${r.statusText}）`,
            );
        }

        return r.arrayBuffer();
    }));

    // 表的键用**原始 uri**：decodeBuffer 拿到的是定义里的 uri，不是解析后的绝对地址
    const externalBuffers = new Map<string, ArrayBuffer>();
    uris.forEach((uri, i) => externalBuffers.set(uri, contents[i]));

    return parseGLTFTextAsync(text, externalBuffers, gltfUrl, options);
}

/**
 * 从内存字节加载 glTF/GLB（文件选择/拖拽、自定义加载器场景）。
 *
 * 仅支持自包含文档：GLB（JSON + BIN + bufferView 贴图）或内嵌 data URI buffer 的 `.gltf`；
 * 引用了外部 `.bin` 的 `.gltf` 会抛错（请改用 URL 加载或把文件转为 GLB）。
 * KTX2 图片位于 bufferView 或内嵌 data URI 时可直接转码；外部 `.ktx2` 相对路径需要提供
 * `baseUri`（否则无法解析）。
 *
 * @param buffer glTF/GLB 文件字节
 * @param options 转码器配置与可选 baseUri
 */
export async function loadGLTFFromBuffer(buffer: ArrayBuffer, options?: GLTFBufferLoadOptions): Promise<GLTFResult>
{
    if (buffer.byteLength >= 4 && new DataView(buffer).getUint32(0, true) === GLB_MAGIC)
    {
        return parseGLBBufferAsync(buffer, options?.baseUri, options);
    }

    return parseGLTFTextAsync(new TextDecoder().decode(buffer), undefined, options?.baseUri, options);
}

/**
 * 从 URL 加载 glTF 资源（`loadGltfFromUrl` 的历史别名，保留以免破坏既有调用）。
 *
 * @deprecated 拼写有误，请改用 {@link loadGltfFromUrl}。
 */
export const loadGLFFromUrl = loadGltfFromUrl;

/**
 * 解析 GLB 二进制容器。
 *
 * @param buffer GLB 文件字节
 */
function parseGLBBuffer(
    buffer: ArrayBuffer,
    baseUri?: string,
    onImageSources?: (sources: GLTFImageSource[]) => void): GLTFResult
{
    const view = new DataView(buffer);
    if (buffer.byteLength < 12) throw new Error('GLB: 文件长度不足 12 字节，缺少文件头');

    // GLB header: magic(4) + version(4) + length(4)
    const magic = view.getUint32(0, true);
    if (magic !== GLB_MAGIC) throw new Error('Not a GLB file (magic mismatch)');

    const totalLength = view.getUint32(8, true);

    // GLB chunks: JSON chunk + BIN chunk
    let offset = 12;
    let jsonChunk: ArrayBuffer | null = null;
    let binChunk: ArrayBuffer | null = null;

    while (offset + 8 <= totalLength && offset + 8 <= buffer.byteLength)
    {
        const chunkLength = view.getUint32(offset, true);
        const chunkType = view.getUint32(offset + 4, true);
        const chunkData = buffer.slice(offset + 8, offset + 8 + chunkLength);

        if (chunkType === GLB_CHUNK_JSON) jsonChunk = chunkData;
        else if (chunkType === GLB_CHUNK_BIN) binChunk = chunkData;

        offset += 8 + chunkLength;
        // 4-byte padding
        if (offset % 4 !== 0) offset += 4 - (offset % 4);
    }

    if (!jsonChunk) throw new Error('GLB: no JSON chunk');

    const json: GLTFJson = JSON.parse(new TextDecoder().decode(jsonChunk));

    // buffers[i] 无 uri 时数据来自 BIN chunk（解码失败直接抛错，不静默产出空几何）
    const buffers = (json.buffers || []).map((bufferDef, i) => decodeBuffer(bufferDef, i, binChunk));

    return parseGLTFDocument(json, buffers, baseUri, onImageSources);
}

async function parseGLBBufferAsync(buffer: ArrayBuffer, baseUri: string | undefined, options?: GLTFLoadOptions): Promise<GLTFResult>
{
    let imageSources: GLTFImageSource[] = [];
    const view = new DataView(buffer);

    if (buffer.byteLength < 12 || view.getUint32(0, true) !== GLB_MAGIC)
    {
        throw new Error('Not a GLB file (magic mismatch)');
    }

    const totalLength = view.getUint32(8, true);
    let offset = 12;
    let jsonChunk: ArrayBuffer | null = null;
    let binChunk: ArrayBuffer | null = null;

    while (offset + 8 <= totalLength && offset + 8 <= buffer.byteLength)
    {
        const chunkLength = view.getUint32(offset, true);
        const chunkType = view.getUint32(offset + 4, true);

        if (chunkType === GLB_CHUNK_JSON) jsonChunk = buffer.slice(offset + 8, offset + 8 + chunkLength);
        else if (chunkType === GLB_CHUNK_BIN) binChunk = buffer.slice(offset + 8, offset + 8 + chunkLength);
        offset += 8 + chunkLength;
        if (offset % 4 !== 0) offset += 4 - (offset % 4);
    }

    if (!jsonChunk) throw new Error('GLB: no JSON chunk');
    const json: GLTFJson = JSON.parse(new TextDecoder().decode(jsonChunk));
    const buffers = (json.buffers || []).map((bufferDef, i) => decodeBuffer(bufferDef, i, binChunk));
    const result = parseGLTFDocument(json, buffers, baseUri, (sources) => { imageSources = sources; });

    return finalizeGLTFKtx2(json, result, imageSources, options);
}

/**
 * 解析 GLB 二进制容器。
 *
 * @param buffer GLB 文件字节
 */
export function parseGLB(buffer: ArrayBuffer): GLTFResult
{
    return parseGLBBuffer(buffer);
}

/**
 * 解析 `.gltf` JSON 文档。
 *
 * 仅支持内嵌 base64 buffer（`data:` URI）；外部文件 URI 会抛错而不是静默产出空几何。
 *
 * @param text `.gltf` 文档内容
 * @param externalBuffers 外部 `buffers[].uri` 的内容（键为**定义里的原始 uri**）
 * @param baseUri 图片 `uri` 的解析基准（glTF 文件自身的地址）。缺省时图片 uri **原样**保留——
 *   `parseGLTF` 直接调用时没有基准信息，猜一个基准比不解析更危险；`loadGltfFromUrl` /
 *   `loadGLTFWithExternalBuffersFromUrl` 会自动传入。解析失败（baseUri 本身是相对地址）也原样降级。
 */
export function parseGLTF(text: string, externalBuffers?: ReadonlyMap<string, ArrayBuffer>, baseUri?: string): GLTFResult
{
    const json: GLTFJson = JSON.parse(text);
    const buffers = (json.buffers || []).map((bufferDef, i) => decodeBuffer(bufferDef, i, null, externalBuffers));

    return parseGLTFDocument(json, buffers, baseUri);
}

/**
 * 解码 `buffers[i]`。
 *
 * glTF 规范：`uri` 缺省表示数据来自 GLB 的 BIN chunk，此时必须传入 `binChunk`
 * （否则会退化成空 buffer，读 accessor 时报 "Invalid typed array length"）。
 * `data:` URI 直接解码；外部文件 URI 显式报错。
 *
 * @param bufferDef buffers[i] 定义
 * @param index buffers 下标（用于报错定位）
 * @param binChunk GLB 的 BIN chunk（非 GLB 来源时传 null）
 */
function decodeBuffer(
    bufferDef: { byteLength: number; uri?: string },
    index: number,
    binChunk: ArrayBuffer | null,
    externalBuffers?: ReadonlyMap<string, ArrayBuffer>): ArrayBuffer
{
    if (bufferDef.uri === undefined)
    {
        if (!binChunk || binChunk.byteLength === 0)
        {
            throw new Error(`glTF: buffers[${index}] 没有 uri 且没有可用的 GLB BIN chunk`);
        }

        return binChunk;
    }

    if (!bufferDef.uri.startsWith('data:'))
    {
        // 外部文件 URI：由调用方预先取回后经 `externalBuffers` 注入（见 loadGLTFWithExternalBuffersFromUrl）。
        // 注意表的键是**定义里的原始 uri**（不是解析成绝对地址后的 URL）——decodeBuffer 只拿得到前者。
        const external = externalBuffers?.get(bufferDef.uri);
        if (external)
        {
            return external;
        }

        throw new Error(
            `glTF: buffers[${index}] 使用外部 URI "${bufferDef.uri}"，但调用方没有提供该文件的内容`
            + `（${EXTERNAL_BUFFER_HINT}）`,
        );
    }

    const commaIndex = bufferDef.uri.indexOf(',');
    if (commaIndex < 0) throw new Error(`glTF: buffers[${index}] 的 data URI 缺少逗号分隔符`);

    const meta = bufferDef.uri.slice(5, commaIndex);
    const payload = bufferDef.uri.slice(commaIndex + 1);

    return meta.includes(';base64') ? decodeBase64(payload) : decodePercentEncoded(payload);
}

/** 解码 base64 字符串（不依赖 atob/Buffer，浏览器与 Node 通用） */
function decodeBase64(base64: string): ArrayBuffer
{
    const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
    // 去掉 URL-safe 变体字符与空白，并忽略尾部 padding
    const clean = base64.replace(/[\s]/g, '').replace(/-/g, '+').replace(/_/g, '/').replace(/=+$/, '');
    const bytes = new Uint8Array(Math.floor((clean.length * 3) / 4));
    let byteIndex = 0;
    let buffer = 0;
    let bits = 0;

    for (let i = 0; i < clean.length; i++)
    {
        const value = alphabet.indexOf(clean[i]);
        if (value < 0) throw new Error(`glTF: base64 buffer 含非法字符 "${clean[i]}"`);
        buffer = (buffer << 6) | value;
        bits += 6;
        if (bits >= 8)
        {
            bits -= 8;
            bytes[byteIndex++] = (buffer >> bits) & 0xff;
        }
    }

    return bytes.buffer;
}

/** 解码 `data:...;charset=...` 形式的非 base64（百分号转义）buffer */
function decodePercentEncoded(payload: string): ArrayBuffer
{
    const decoded = decodeURIComponent(payload);
    const bytes = new Uint8Array(decoded.length);
    for (let i = 0; i < decoded.length; i++) bytes[i] = decoded.charCodeAt(i) & 0xff;

    return bytes.buffer;
}

/**
 * 解析 glTF JSON + 已解码的 buffers。
 *
 * @param json glTF JSON 文档
 * @param buffers 与 `json.buffers` 一一对应的二进制数据
 */
/**
 * 解析 glTF 的 `animations`（结构与时长，**不读关键帧数据**）。
 *
 * 索引链：`animations[i].channels[j].sampler` → `animations[i].samplers[k]`，
 * 而 `samplers[k].input/output` 是 `accessors` 的下标；时长取自 `input` accessor 的 `min/max`
 * （glTF 规范要求动画的 input accessor 必须带这两个值，所以不必去读关键帧）。
 *
 * 容错口径与纹理那一块一致：**下标越界或字段缺省时不抛错**，如实保留（`undefined` / 原值），不猜。
 *
 * @param json glTF JSON 文档
 * @returns 动画列表（无 `animations` 时为空数组）
 */
function parseAnimations(json: GLTFJson): GLTFAnimation[]
{
    const animations = json.animations;

    if (!animations) return [];

    return animations.map((animationDef, animationIndex) =>
    {
        const samplers: GLTFAnimationSampler[] = (animationDef.samplers || []).map((samplerDef, samplerIndex) =>
        {
            const inputAccessor = json.accessors?.[samplerDef.input];
            const interpolation = samplerDef.interpolation ?? 'LINEAR';

            if (interpolation !== 'LINEAR' && interpolation !== 'STEP' && interpolation !== 'CUBICSPLINE')
            {
                throw new Error(`glTF: animations[${animationIndex}].samplers[${samplerIndex}] 的 interpolation`
                    + ` "${interpolation}" 非法（仅支持 LINEAR / STEP / CUBICSPLINE）`);
            }

            return {
                samplerIndex,
                inputAccessor: samplerDef.input,
                outputAccessor: samplerDef.output,
                // 规范缺省是 LINEAR；未知值在解析期显式失败
                interpolation,
                timeMin: inputAccessor?.min?.[0],
                timeMax: inputAccessor?.max?.[0],
            };
        });

        const channels: GLTFAnimationChannel[] = (animationDef.channels || []).map((channelDef, channelIndex) => ({
            channelIndex,
            samplerIndex: channelDef.sampler,
            targetNode: channelDef.target?.node,
            targetPath: channelDef.target?.path,
        }));

        // 整段动画的范围 = 各采样器范围的并集
        const mins = samplers.map((s) => s.timeMin).filter((v): v is number => v !== undefined);
        const maxs = samplers.map((s) => s.timeMax).filter((v): v is number => v !== undefined);

        return {
            animationIndex,
            name: animationDef.name,
            samplers,
            channels,
            timeMin: mins.length > 0 ? Math.min(...mins) : undefined,
            timeMax: maxs.length > 0 ? Math.max(...maxs) : undefined,
        };
    });
}

/**
 * 把二进制数据编码为 base64（分块，避免大图片一次性展开成超长参数列表）。
 *
 * 用 `btoa`：浏览器与 Node 16+ 都有，纹理解析要能同时在两边跑（单元测试在 Node 下）。
 */
function bytesToBase64(bytes: Uint8Array): string
{
    const chunkSize = 0x8000;
    let binary = '';

    for (let i = 0; i < bytes.length; i += chunkSize)
    {
        binary += String.fromCharCode(...Array.from(bytes.subarray(i, i + chunkSize)));
    }

    return btoa(binary);
}

/** 把 `images[].bufferView` 的像素数据转成可被纹理资源加载的 data URL */
function bytesToDataUrl(bytes: Uint8Array, mimeType: string): string
{
    return `data:${mimeType};base64,${bytesToBase64(bytes)}`;
}

/**
 * 把图片 `uri` 解析为可加载的 url。
 *
 * - `data:` URI 原样（内嵌数据与基准无关）；
 * - 没有 `baseUri` 时原样（`parseGLTF` 直接调用，没有基准信息）；
 * - `new URL(uri, baseUri)` 失败（baseUri 本身是相对地址）时原样——如实降级，不猜测。
 */
function resolveTextureUri(uri: string, baseUri: string | undefined): string
{
    if (!baseUri || uri.startsWith('data:')) return uri;

    try
    {
        return new URL(uri, baseUri).href;
    }
    catch
    {
        return uri;
    }
}

function parseGLTFDocument(
    json: GLTFJson,
    buffers: ArrayBuffer[],
    baseUri?: string,
    onImageSources?: (sources: GLTFImageSource[]) => void): GLTFResult
{
    const accessors = json.accessors || [];
    const bufferViews = json.bufferViews || [];
    const meshesDef = json.meshes || [];
    const nodes = json.nodes || [];
    const skinsDef = json.skins || [];
    const scenes = json.scenes || [];
    const materialsDef = json.materials || [];
    const texturesDef = json.textures || [];
    const imagesDef = json.images || [];
    const samplersDef = json.samplers || [];

    /**
     * 默认 StandardMaterial（灰色无高光，不触发 envmap 采样）。
     *
     * 做成工厂而不是共享常量：多个 primitive 回落时各自拿到独立实例，
     * 消除"改一个材质影响全部 primitive"的隐患；内容与此前的 `defaultMat` 完全一致。
     */
    function createDefaultMaterial(): StandardMaterial
    {
        return {
            __type__: 'StandardMaterial',
            uniforms: {
                u_diffuse: { __type__: 'Color4', r: 0.8, g: 0.8, b: 0.8, a: 1 },
                u_specular: { __type__: 'Color4', r: 0.04, g: 0.04, b: 0.04, a: 1 },
                u_glossiness: 32, u_reflectivity: 0,
            },
        };
    }

    /**
     * glTF sampler 数字枚举 → WebGPU Sampler。
     *
     * `texture.sampler` 缺省时 glTF 要求 repeat + 自动过滤；显式 sampler 内缺省的
     * wrap/filter 也落到同一组实现选择（repeat + linear）。未知枚举不抛错，退回该默认值，
     * 原始数字仍保留在 {@link GLTFTextureInfo} 中供排错。
     */
    function buildSampler(samplerDef: GLTFSamplerDef): Sampler
    {
        const wrap = (value: number | undefined): Sampler['addressModeU'] =>
        {
            if (value === 33071) return 'clamp-to-edge';
            if (value === 33648) return 'mirror-repeat';
            return 'repeat';
        };

        const magFilter: Sampler['magFilter'] = samplerDef.magFilter === 9728 ? 'nearest' : 'linear';
        let minFilter: Sampler['minFilter'] = 'linear';
        let mipmapFilter: Sampler['mipmapFilter'];
        let lodMaxClamp: number | undefined;

        switch (samplerDef.minFilter)
        {
            case 9728:
                minFilter = 'nearest';
                lodMaxClamp = 0;
                break;
            case 9984:
                minFilter = 'nearest';
                mipmapFilter = 'nearest';
                break;
            case 9985:
                minFilter = 'linear';
                mipmapFilter = 'nearest';
                break;
            case 9986:
                minFilter = 'nearest';
                mipmapFilter = 'linear';
                break;
            case 9987:
                minFilter = 'linear';
                mipmapFilter = 'linear';
                break;
            case 9729:
            default:
                lodMaxClamp = 0;
                break;
        }

        return {
            ...(samplerDef.name !== undefined && { label: samplerDef.name }),
            addressModeU: wrap(samplerDef.wrapS),
            addressModeV: wrap(samplerDef.wrapT),
            magFilter,
            minFilter,
            ...(mipmapFilter !== undefined && { mipmapFilter }),
            ...(lodMaxClamp !== undefined && { lodMaxClamp }),
            maxAnisotropy: 1,
        };
    }

    /** 取某个 texture 下标对应的可用采样器（缺省/越界返回 undefined，交给材质默认采样器） */
    function getTextureSampler(index: number): Sampler | undefined
    {
        const samplerIndex = texturesDef[index]?.sampler;
        const samplerDef = samplerIndex === undefined ? undefined : samplersDef[samplerIndex];

        return samplerDef === undefined ? undefined : buildSampler(samplerDef);
    }

    /**
     * 把 `materials[index]` 的**因子**解析为一份 StandardMaterial 数据。
     *
     * 映射及其依据（glTF 2.0 规范条目 + 仓库字段）：
     * - `pbrMetallicRoughness.baseColorFactor`（规范 5.20，4 分量 `[r,g,b,a]`，缺省 `[1,1,1,1]`）
     *   → `uniforms.u_diffuse`（`StandardUniforms.u_diffuse`，类型 `Color4`）；
     * - `doubleSided`（规范 5.19，缺省 `false`）→ `cullFace`：`true` → `'none'`（双面，
     *   与 `StandardMaterial.cullFace` 的注释"对应 three.js DoubleSide"一致），否则 `'back'`；
     * - `alphaMode` / `alphaCutoff`（规范 5.19 / 3.9.2）→ `uniforms.u_alphaThreshold`：
     *   `'MASK'` 用 `alphaCutoff`（缺省 `0.5`），其余模式为 `0`（规范明确 `alphaCutoff`
     *   只对 `'MASK'` 有效，`'OPAQUE'`/`'BLEND'` 不应受它影响）；
     * - `name`（规范 5.19）→ `Material.name`；
     * - `metallicFactor` / `roughnessFactor`（缺省均为 `1`）→ `u_metallic` / `u_roughness`；
     * - `emissiveFactor`（缺省 `[0,0,0]`）→ `u_emissive`。
     *
     * glTF 材质启用 `pbr` 着色器变体与线性光照；`StandardMaterial` 的历史 Phong 路径保持不变。
     *
     * **贴图映射**：`baseColorTexture` → `s_diffuse`、`metallicRoughnessTexture` →
     * `s_metallicRoughness`、`normalTexture` → `s_normal`、`emissiveTexture` → `s_emissive`，
     * 值均为声明式纹理引用（`{ __type__: 'Texture', url }`）。每个槽位同时写入 glTF sampler
     * 映射后的材质级采样器，避免共享 url 时把采样方式错误地绑到图片缓存上。
     *
     * `alphaMode: 'BLEND'` 的透明混合仍不在本阶段：当前 `StandardMaterial` 没有混合状态字段。
     *
     * @param index primitive 的 `material` 下标（缺省/越界时回落默认材质）
     */
    function buildMaterial(index: number | undefined): StandardMaterial
    {
        const materialDef = index === undefined ? undefined : materialsDef[index];
        if (!materialDef) return createDefaultMaterial();

        // Color4 是纯数据接口（packages/feng3d/src/core/Color4.ts）：下面用 __type__ 字面量构造，禁止 new。
        // baseColorFactor 缺省 [1,1,1,1]（规范 5.20），分量缺失按 1 处理
        const baseColor = materialDef.pbrMetallicRoughness?.baseColorFactor;
        const emissiveFactor = materialDef.emissiveFactor;
        const alphaMode = materialDef.alphaMode ?? 'OPAQUE';
        const alphaThreshold = alphaMode === 'MASK' ? (materialDef.alphaCutoff ?? 0.5) : 0;
        const factor = (value: number | undefined, fallback: number) =>
            value !== undefined && Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : fallback;

        // 四个 PBR 基础通道都写入声明式纹理引用。
        const baseColorTexture = materialDef.pbrMetallicRoughness?.baseColorTexture;
        const metallicRoughnessTexture = materialDef.pbrMetallicRoughness?.metallicRoughnessTexture;
        const normalTexture = materialDef.normalTexture;
        const emissiveTexture = materialDef.emissiveTexture;
        const normalScale = normalTexture?.scale;
        const s_diffuse = baseColorTexture === undefined ? undefined : textureInfoToResource(buildTextureInfo(baseColorTexture.index));
        const s_metallicRoughness = metallicRoughnessTexture === undefined ? undefined : textureInfoToResource(buildTextureInfo(metallicRoughnessTexture.index));
        const s_normal = normalTexture === undefined ? undefined : textureInfoToResource(buildTextureInfo(normalTexture.index));
        const s_emissive = emissiveTexture === undefined ? undefined : textureInfoToResource(buildTextureInfo(emissiveTexture.index));

        const baseColorSampler = baseColorTexture === undefined ? undefined : getTextureSampler(baseColorTexture.index);
        const metallicRoughnessSampler = metallicRoughnessTexture === undefined ? undefined : getTextureSampler(metallicRoughnessTexture.index);
        const normalSampler = normalTexture === undefined ? undefined : getTextureSampler(normalTexture.index);
        const emissiveSampler = emissiveTexture === undefined ? undefined : getTextureSampler(emissiveTexture.index);
        const samplers: StandardMaterialSamplers = {
            ...(baseColorSampler !== undefined && { s_diffuse: baseColorSampler }),
            ...(metallicRoughnessSampler !== undefined && { s_metallicRoughness: metallicRoughnessSampler }),
            ...(normalSampler !== undefined && { s_normal: normalSampler }),
            ...(emissiveSampler !== undefined && { s_emissive: emissiveSampler }),
        };
        const hasSamplers = Object.keys(samplers).length > 0;

        return {
            __type__: 'StandardMaterial',
            ...(materialDef.name !== undefined && { name: materialDef.name }),
            ...(s_diffuse !== undefined && { s_diffuse }),
            ...(s_metallicRoughness !== undefined && { s_metallicRoughness }),
            ...(s_normal !== undefined && { s_normal }),
            ...(s_emissive !== undefined && { s_emissive }),
            ...(hasSamplers && { samplers }),
            pbr: true,
            linearLighting: true,
            // doubleSided 缺省 false：glTF 默认单面 + 剔除背面
            cullFace: materialDef.doubleSided === true ? 'none' : 'back',
            uniforms: {
                u_diffuse: {
                    __type__: 'Color4',
                    r: baseColor?.[0] ?? 1,
                    g: baseColor?.[1] ?? 1,
                    b: baseColor?.[2] ?? 1,
                    a: baseColor?.[3] ?? 1,
                },
                u_alphaThreshold: alphaThreshold,
                // 历史 Phong 字段保留默认值；glTF 材质走 pbr 着色器变体，不会消费它们
                u_specular: { __type__: 'Color4', r: 0.04, g: 0.04, b: 0.04, a: 1 },
                u_glossiness: 32,
                u_metallic: factor(materialDef.pbrMetallicRoughness?.metallicFactor, 1),
                u_roughness: factor(materialDef.pbrMetallicRoughness?.roughnessFactor, 1),
                u_normalScale: normalScale !== undefined && Number.isFinite(normalScale) ? Math.max(0, normalScale) : 1,
                u_emissive: {
                    __type__: 'Color4',
                    r: factor(emissiveFactor?.[0], 0),
                    g: factor(emissiveFactor?.[1], 0),
                    b: factor(emissiveFactor?.[2], 0),
                    a: 1,
                },
                u_reflectivity: 0,
            },
        };
    }

    /**
     * 解析一条纹理的**索引链**：`textures[index]` → `images[source]` 与 `samplers[sampler]`。
     *
     * 链的走法（glTF 2.0 规范 5.27 / 5.16 / 5.26）：
     * 1. `materials[i].<槽位>.index` → `textures[index]`（本函数入口，槽位那一跳在
     *    {@link resolveMaterialTextures} 里）；
     * 2. `textures[index].source` → `images[j]`，取其 `uri`（**原样保留**，内嵌
     *    `data:image/png;base64,...` 也不解码、不截断）或 `bufferView` + `mimeType`；
     * 3. `textures[index].sampler` → `samplers[k]`，其 `wrapS`/`wrapT`/`magFilter`/`minFilter`
     *    同时保留原始数字枚举并映射为 WebGPU {@link Sampler}。
     *
     * 容错取舍：`source` / `sampler` 下标越界或 `textures[index]` 不存在时**不抛错**——贴图是
     * 装饰性数据，缺一张图不该让整份资产的几何与因子都加载不出来；此时只保留能拿到的下标，
     * 不猜测来源（`uri` 等保持 undefined）。
     *
     * @param index `textures[]` 下标
     */
    function buildTextureInfo(index: number): GLTFTextureInfo
    {
        const textureDef = texturesDef[index];
        const sourceIndex = textureDef?.source
            ?? textureDef?.extensions?.KHR_texture_basisu?.source
            ?? textureDef?.extensions?.KHR_texture_webp?.source
            ?? textureDef?.extensions?.EXT_texture_avif?.source;
        const imageDef = sourceIndex === undefined ? undefined : imagesDef[sourceIndex];

        const samplerIndex = textureDef?.sampler;
        const samplerDef = samplerIndex === undefined ? undefined : samplersDef[samplerIndex];
        const sampler = samplerDef === undefined ? undefined : buildSampler(samplerDef);

        return {
            textureIndex: index,
            ...(sourceIndex !== undefined && { sourceIndex }),
            ...(samplerIndex !== undefined && { samplerIndex }),
            ...(sampler !== undefined && { sampler }),
            ...(textureDef?.name !== undefined && { name: textureDef.name }),
            ...(imageDef?.uri !== undefined && { uri: imageDef.uri }),
            ...(imageDef?.mimeType !== undefined && { mimeType: imageDef.mimeType }),
            ...(imageDef?.bufferView !== undefined && { bufferView: imageDef.bufferView }),
            ...(imageDef && sourceIndex !== undefined && { imageIndex: sourceIndex }),
            ...(imageDef?.name !== undefined && { imageName: imageDef.name }),
            ...(samplerDef?.wrapS !== undefined && { wrapS: samplerDef.wrapS }),
            ...(samplerDef?.wrapT !== undefined && { wrapT: samplerDef.wrapT }),
            ...(samplerDef?.magFilter !== undefined && { magFilter: samplerDef.magFilter }),
            ...(samplerDef?.minFilter !== undefined && { minFilter: samplerDef.minFilter }),
        };
    }

    /** 取 `bufferViews[index]` 的字节（图片像素在 buffer 里时用；越界或 buffer 缺失返回 undefined） */
    function getBufferViewBytes(viewIndex: number): Uint8Array | undefined
    {
        const viewDef = (json.bufferViews || [])[viewIndex];
        if (!viewDef) return undefined;

        const buffer = buffers[viewDef.buffer ?? 0];
        if (!buffer) return undefined;

        return new Uint8Array(buffer, viewDef.byteOffset ?? 0, viewDef.byteLength);
    }

    /**
     * 把一条纹理的索引链终点转成**声明式纹理引用**（`{ __type__: 'Texture', url }`）。
     *
     * 三种来源：`data:` URI 原样作为 url；普通 `uri` 原样保留（相对路径的基准由调用方决定）；
     * `bufferView` 把像素数据转成 `data:<mimeType>;base64,…`。取不到来源时返回 undefined，不猜测。
     */
    function textureInfoToResource(info: GLTFTextureInfo): TextureResource | undefined
    {
        if (info.uri !== undefined) return { __type__: 'Texture', url: resolveTextureUri(info.uri, baseUri) };
        if (info.bufferView === undefined) return undefined;

        const bytes = getBufferViewBytes(info.bufferView);
        if (!bytes) return undefined;

        return { __type__: 'Texture', url: bytesToDataUrl(bytes, info.mimeType ?? 'image/png') };
    }

    /**
     * 全部纹理的解析结果：与 `json.textures` **下标一一对应**（没被任何材质引用的纹理也列出，
     * 这样 `textureIndex` 可以直接当本数组下标用）。
     *
     * 全部预先解出（而不是按需懒解）：glTF 文档的 `textures` 数量与 `images` 同量级，
     * 代价可忽略，换来的是本数组与文档下标严格对齐、调用方少一层映射。
     */
    const textureInfos: GLTFTextureInfo[] = texturesDef.map((_, index) => buildTextureInfo(index));

    /**
     * 材质槽位 → 该槽位的纹理引用，按**固定顺序**列出（保证 `GLTFPrimitive.textures` 的顺序稳定）。
     *
     * 五个槽位的结构完全相同（都是 glTF `textureInfo`），因此用一张表统一处理，
     * 不逐个写 if——新增槽位只需往表里加一行。
     */
    const TEXTURE_SLOTS: readonly { readonly slot: GLTFTextureSlot; readonly pick: (def: GLTFMaterialDef) => GLTFTextureRefDef | undefined }[] = [
        { slot: 'baseColorTexture', pick: (def) => def.pbrMetallicRoughness?.baseColorTexture },
        { slot: 'metallicRoughnessTexture', pick: (def) => def.pbrMetallicRoughness?.metallicRoughnessTexture },
        { slot: 'normalTexture', pick: (def) => def.normalTexture },
        { slot: 'occlusionTexture', pick: (def) => def.occlusionTexture },
        { slot: 'emissiveTexture', pick: (def) => def.emissiveTexture },
    ];

    /**
     * 解析一个 primitive 的材质引用了哪些贴图（不影响因子的映射，二者是独立产物）。
     *
     * 索引链的**第一跳**在这里：读 `materials[index].<槽位>` 拿到 `textureInfo.index` 与
     * `texCoord`，再交给 {@link buildTextureInfo} 走完 `textures[] → images[]/samplers[]`。
     *
     * `texCoord` 缺省补 `0`：这是 glTF 规范写明的缺省值（规范 5.28），不是本加载器的臆断；
     * 反过来 `samplers` 缺失时**不**填充缺省采样器，因为规范只说"实现自选"（见 {@link GLTFSamplerDef}）。
     *
     * @param index primitive 的 `material` 下标（缺省/越界时返回空数组，与因子回落一致）
     */
    function resolveMaterialTextures(index: number | undefined): GLTFTextureUsage[]
    {
        const materialDef = index === undefined ? undefined : materialsDef[index];
        if (!materialDef) return [];

        const usages: GLTFTextureUsage[] = [];
        for (const { slot, pick } of TEXTURE_SLOTS)
        {
            const ref = pick(materialDef);
            // `index` 按规范必填；文档里真的缺了它时跳过该槽位（不猜一张图出来）
            if (!ref || !Number.isInteger(ref.index)) continue;

            usages.push({
                slot,
                textureIndex: ref.index,
                texCoord: ref.texCoord ?? 0,
                texture: textureInfos[ref.index] ?? buildTextureInfo(ref.index),
            });
        }

        return usages;
    }

    /** 解析 accessor → 类型化数组视图 + 元信息 */
    function getAccessorData(index: number): AccessorData
    {
        const acc = accessors[index];
        if (!acc) throw new Error(`glTF: accessors[${index}] 不存在`);
        if (acc.bufferView === undefined) throw new Error(`glTF: accessors[${index}] 没有 bufferView`);

        const bv = bufferViews[acc.bufferView];
        if (!bv) throw new Error(`glTF: bufferViews[${acc.bufferView}] 不存在`);

        const buffer = buffers[bv.buffer ?? 0];
        const TypedArrayCtor = COMPONENT_TYPES[acc.componentType];
        if (!TypedArrayCtor) throw new Error(`Unknown componentType ${acc.componentType}`);
        if (!buffer) throw new Error(`glTF: buffers[${bv.buffer ?? 0}] 未提供`);

        const byteOffset = (bv.byteOffset || 0) + (acc.byteOffset || 0);
        const components = TYPE_COMPONENTS[acc.type] || 1;
        const bytesPerElement = TypedArrayCtor.BYTES_PER_ELEMENT;
        const elementBytes = components * bytesPerElement;
        const stride = bv.byteStride ?? elementBytes;
        const accessorByteOffset = acc.byteOffset || 0;

        if (!Number.isInteger(stride) || stride < elementBytes)
        {
            throw new Error(`glTF: bufferViews[${acc.bufferView}] 的 byteStride=${bv.byteStride} 非法（元素字节 ${elementBytes}）`);
        }
        // 交错顶点缓冲（byteStride > 元素字节，FlightHelmet 等标准资产常见）：
        // 末尾元素同样只占 elementBytes，而不是 stride。
        const viewRequiredBytes = acc.count === 0 ? accessorByteOffset : (accessorByteOffset + (acc.count - 1) * stride + elementBytes);

        if (viewRequiredBytes > bv.byteLength)
        {
            throw new Error(`glTF: accessors[${index}] 越界（需要 ${viewRequiredBytes} 字节，`
                + `bufferViews[${acc.bufferView}] 只有 ${bv.byteLength} 字节）`);
        }
        if ((bv.byteOffset || 0) + viewRequiredBytes > buffer.byteLength)
        {
            throw new Error(`glTF: accessors[${index}] 越界（需要 ${(bv.byteOffset || 0) + viewRequiredBytes} 字节，buffer 只有 ${buffer.byteLength} 字节）`);
        }

        if (stride === elementBytes)
        {
            // `new TypedArray(buffer, byteOffset, length)` 要求 byteOffset 按元素大小对齐，而 glTF 只保证
            // accessor 起点 4 字节对齐——当元素更大（如 MAT4）或从奇数偏移读 uint16 时会直接抛错。
            // 统一 slice 出对齐的独立副本：既绕开对齐限制，也避免视图共享外部 buffer。
            const byteLength = acc.count * elementBytes;
            const slice = buffer.slice(byteOffset, byteOffset + byteLength);
            const array = new TypedArrayCtor(slice);

            return { array, normalized: acc.normalized === true, componentType: acc.componentType };
        }

        // 交错布局：逐元素拷贝为紧凑 TypedArray
        const compact = new TypedArrayCtor(acc.count * components);
        const srcBytes = new Uint8Array(buffer);
        const dstBytes = new Uint8Array(compact.buffer);

        for (let i = 0; i < acc.count; i++)
        {
            const start = byteOffset + i * stride;

            dstBytes.set(srcBytes.subarray(start, start + elementBytes), i * elementBytes);
        }

        return { array: compact, normalized: acc.normalized === true, componentType: acc.componentType };
    }

    /**
     * 把 accessor 读成普通 number[]。
     *
     * 带 `normalized` 标记的整数 accessor 按 glTF 规范反归一化：
     * 无符号映射到 [0,1]、有符号映射到 [-1,1]。
     */
    function readAccessor(index: number): number[]
    {
        const data = getAccessorData(index);
        const view = data.array as unknown as ArrayLike<number>;
        if (!data.normalized) return Array.from(view);

        const out = new Array<number>(view.length);
        const divisor = NORMALIZED_DIVISORS[data.componentType] ?? 1;
        const unsigned = data.componentType === 5121 || data.componentType === 5123;

        for (let i = 0; i < view.length; i++)
        {
            out[i] = unsigned ? view[i] / divisor : Math.max(view[i] / divisor, -1);
        }

        return out;
    }

    /**
     * 节点名。
     *
     * 建树（`buildNode`）与骨骼名（`boneNames`）必须共用**同一个取名规则**，
     * 否则 `SkeletonLogic` 按名字在实体树里找不到骨骼对象、逆绑定矩阵形同虚设。
     */
    function getNodeName(index: number): string
    {
        const nodeDef = nodes[index];
        if (!nodeDef) throw new Error(`glTF: nodes[${index}] 不存在`);

        return nodeDef.name || `node_${index}`;
    }

    /**
     * 计算「glTF 场景根 → 该节点」的名称路径。
     *
     * `PropertyClip.path` 的语义是：从 `Animation` 组件所在节点出发，逐级用名称找**子**节点，
     * 所以这里给出从场景根开始的完整名称链（把 Animation 组件挂在 {@link GLTFResult.root} 上即可）。
     * glTF 规范不允许一个 node 有多个父，从 `scenes[json.scene].nodes` 做一次 DFS 就够；
     * 未被当前场景引用的节点（channel 仍可能指向它们）单独作为一条链的根补上。
     */
    function buildNodeNamePaths(): Map<number, string[]>
    {
        const paths = new Map<number, string[]>();

        const visit = (index: number, parentPath: string[]): void =>
        {
            // 防御异常文档里的环：已经在链上就不再往下走
            if (paths.has(index)) return;
            const path = [...parentPath, getNodeName(index)];

            paths.set(index, path);

            const children = nodes[index]?.children || [];
            for (let i = 0; i < children.length; i++) visit(children[i], path);
        };

        const sceneNodes = scenes[json.scene ?? 0]?.nodes || [];
        for (let i = 0; i < sceneNodes.length; i++) visit(sceneNodes[i], []);
        for (let i = 0; i < nodes.length; i++) if (!paths.has(i)) visit(i, []);

        return paths;
    }

    /**
     * glTF 的 `target.path` → fengd3 的属性名与曲线类型。
     *
     * `weights`（morph target 权重）写的是**渲染组件**上的 `morphWeights`（数字数组），
     * 因此它的 `PropertyClip.path` 要在对象名链之后再接一段"组件"项——由 {@link AnimationTarget.component} 指明。
     */
    function animationTarget(path: string): { propertyName: string; type: 'Number' | 'Vector3' | 'Quaternion' | 'Numbers'; components: number; component?: string } | null
    {
        switch (path)
        {
            case 'translation': return { propertyName: 'position', type: 'Vector3', components: 3 };
            case 'rotation': return { propertyName: 'rotation', type: 'Quaternion', components: 4 };
            case 'scale': return { propertyName: 'scale', type: 'Vector3', components: 3 };
            // morph target 权重：值是长度为 target 数的数组，写到**渲染组件**的 morphWeights 上。
        //
        // 这里的组件名必须用基类型 `Renderable`，不能用 `MeshRenderer`：
        // `Animation.getPropertyHost` 是用 `matchType(component, 名字)` 找宿主的，而 `matchType` 只对
        // 基类型名命中子类型（内置表里登记的是 Component / Behaviour / Renderable 这些**基类型**，
        // `MeshRenderer` 是叶子、没有反查项）。示例把渲染组件换成 `MorphMeshRenderer` 之后，
        // 若这里写 `MeshRenderer` 就永远找不到宿主，权重静默不写、morph 形变完全静止。
            case 'weights': return { propertyName: 'morphWeights', type: 'Numbers', components: 1, component: 'Renderable' };
            default: return null;
        }
    }

    /**
     * 读出关键帧值。
     *
     * `CUBICSPLINE` 的每组是 `[inTangent, value, outTangent]`。切线在 glTF 中按
     * **秒**给出；PropertyClip 的时间单位是毫秒，因此这里同步把切线除以 1000。
     */
    function readAnimationValues(
        outputAccessor: number,
        components: number | undefined,
        interpolation: 'LINEAR' | 'STEP' | 'CUBICSPLINE',
        keyCount: number
    ): { values: number[]; inTangents?: number[]; outTangents?: number[] }
    {
        const raw = readAccessor(outputAccessor);
        if (interpolation !== 'CUBICSPLINE') return { values: raw };

        // morph weights 的 accessor 类型是 SCALAR，但每帧包含“全部 target”的分量；
        // 此时 components 由三元组总长度反推。
        const componentCount = components ?? raw.length / (keyCount * 3);
        const expected = keyCount * componentCount * 3;
        if (!Number.isInteger(componentCount) || componentCount <= 0 || raw.length !== expected)
        {
            throw new Error(`glTF: CUBICSPLINE 的 output accessor 分量数与 input 关键帧不匹配：`
                + `需要 ${expected} 个分量，实际 ${raw.length}（${keyCount} 帧 × ${componentCount} 分量 × 3 元组）`);
        }

        const values = new Array<number>(keyCount * componentCount);
        const inTangents = new Array<number>(keyCount * componentCount);
        const outTangents = new Array<number>(keyCount * componentCount);
        for (let k = 0; k < keyCount; k++)
        {
            const inBase = (k * 3) * componentCount;
            const valueBase = (k * 3 + 1) * componentCount;
            const outBase = (k * 3 + 2) * componentCount;
            for (let c = 0; c < componentCount; c++)
            {
                const index = k * componentCount + c;
                inTangents[index] = raw[inBase + c] / 1000;
                values[index] = raw[valueBase + c];
                outTangents[index] = raw[outBase + c] / 1000;
            }
        }

        return { values, inTangents, outTangents };
    }

    /**
     * 把 glTF 的 animations 读成可播放的 `AnimationClipData`（见 {@link GLTFResult.animationClips}）。
     *
     * 时间单位要换算：glTF 的关键帧时间是**秒**，而 `Animation` 组件的 `time`/`length`/
     * `PropertyClip.times` 都是**毫秒**（见 packages/feng3d/src/animation/Animation.spec.ts）。
     */
    function buildAnimationClips(): AnimationClipData[]
    {
        const animationsDef = json.animations || [];
        if (animationsDef.length === 0) return [];

        const namePaths = buildNodeNamePaths();
        const clips: AnimationClipData[] = [];

        for (let ai = 0; ai < animationsDef.length; ai++)
        {
            const animationDef = animationsDef[ai];
            const propertyClips: PropertyClip[] = [];
            let length = 0;

            const channels = animationDef.channels || [];
            for (let ci = 0; ci < channels.length; ci++)
            {
                const channelDef = channels[ci];
                const targetPath = channelDef.target?.path;
                const targetNode = channelDef.target?.node;
                if (targetPath === undefined || targetNode === undefined) continue;

                const target = animationTarget(targetPath);
                if (!target) continue;

                const samplerDef = (animationDef.samplers || [])[channelDef.sampler];
                if (!samplerDef) continue;

                const namePath = namePaths.get(targetNode);
                if (!namePath || namePath.length === 0) continue;

                const inputAccessor = accessors[samplerDef.input];
                if (!inputAccessor)
                {
                    throw new Error(`glTF: animations[${ai}].channels[${ci}] 的 input`
                        + ` accessors[${samplerDef.input}] 不存在`);
                }
                if (inputAccessor.type !== 'SCALAR' || inputAccessor.componentType !== 5126)
                {
                    throw new Error(`glTF: animations[${ai}].channels[${ci}] 的 input`
                        + ` accessors[${samplerDef.input}] 必须是 FLOAT SCALAR`);
                }

                const times = readAccessor(samplerDef.input).map((seconds) => seconds * 1000);
                if (times.length === 0) continue;
                for (let ti = 0; ti < times.length; ti++)
                {
                    if (!Number.isFinite(times[ti]) || (ti > 0 && times[ti] <= times[ti - 1]))
                    {
                        throw new Error(`glTF: animations[${ai}].channels[${ci}] 的关键帧时间必须严格递增`);
                    }
                }

                const outputAccessor = accessors[samplerDef.output];
                if (!outputAccessor)
                {
                    throw new Error(`glTF: animations[${ai}].channels[${ci}] 的 output`
                        + ` accessors[${samplerDef.output}] 不存在`);
                }
                const interpolation = samplerDef.interpolation ?? 'LINEAR';
                if (interpolation !== 'LINEAR' && interpolation !== 'STEP' && interpolation !== 'CUBICSPLINE')
                {
                    throw new Error(`glTF: animations[${ai}] 的 sampler 使用了不支持的 interpolation "${interpolation}"`);
                }
                const expectedOutputType = target.component === undefined ? `VEC${target.components}` : 'SCALAR';
                if (outputAccessor.type !== expectedOutputType || outputAccessor.componentType !== 5126)
                {
                    throw new Error(`glTF: animations[${ai}].channels[${ci}] 的 output`
                        + ` accessors[${samplerDef.output}] 必须是 FLOAT ${expectedOutputType}`);
                }

                const values = readAccessor(samplerDef.output);
                const tupleMultiplier = interpolation === 'CUBICSPLINE' ? 3 : 1;
                const expectedComponentCount = times.length * target.components * tupleMultiplier;
                if (interpolation === 'CUBICSPLINE')
                {
                    if (target.component !== undefined
                        && (values.length === 0 || values.length % (times.length * tupleMultiplier) !== 0))
                    {
                        throw new Error(`glTF: animations[${ai}].channels[${ci}] 的 output`
                            + ` accessors[${samplerDef.output}] 分量数必须能被关键帧数 ${times.length} × 3 元组整除`);
                    }
                }
                else if (target.component !== undefined)
                {
                    if (values.length === 0 || values.length % times.length !== 0)
                    {
                        throw new Error(`glTF: animations[${ai}].channels[${ci}] 的 output`
                            + ` accessors[${samplerDef.output}] 分量数必须能被关键帧数 ${times.length} 整除`);
                    }
                }
                else if (values.length !== expectedComponentCount)
                {
                    throw new Error(`glTF: animations[${ai}].channels[${ci}] 的 output`
                        + ` accessors[${samplerDef.output}] 有 ${values.length} 个分量，`
                        + `与 ${times.length} 个关键帧 × ${target.components} 分量不匹配`);
                }
                if (!values.every(Number.isFinite))
                {
                    throw new Error(`glTF: animations[${ai}].channels[${ci}] 的 output`
                        + ` accessors[${samplerDef.output}] 含非有限数值`);
                }

                const propertyClip = new PropertyClip();

                const clipPath = namePath.map((name) => [PropertyClipPathItemType.Object3D, name] as [PropertyClipPathItemType, string]);

                // `weights` 的宿主是组件（`morphWeights` 在 MeshRenderer 上），其余是节点自身的变换属性
                if (target.component !== undefined)
                {
                    clipPath.push([PropertyClipPathItemType.Component, target.component]);
                }
                propertyClip.path = clipPath;
                propertyClip.propertyName = target.propertyName;
                propertyClip.type = target.type;
                propertyClip.times = times;
                const animationValues = readAnimationValues(
                    samplerDef.output,
                    target.type === 'Numbers' ? undefined : target.components,
                    interpolation,
                    times.length
                );
                propertyClip.interpolation = interpolation;
                propertyClip.values = animationValues.values;
                propertyClip.inTangents = animationValues.inTangents;
                propertyClip.outTangents = animationValues.outTangents;
                propertyClips.push(propertyClip);

                length = Math.max(length, times[times.length - 1]);
            }

            if (propertyClips.length === 0) continue;

            clips.push({
                assetType: AssetType.anim,
                name: animationDef.name || `animation_${ai}`,
                length,
                loop: true,
                propertyClips,
            });
        }

        return clips;
    }

    /**
     * 解析一个 skin：`joints`（node 下标）→ 骨骼名，`inverseBindMatrices` accessor → 逆绑定矩阵。
     *
     * 列主序依据：glTF 规范（3.6.2.4）规定 MAT4 accessor 的 16 个元素按**列主序**排列
     * （即连续 4 个 float 是一列），而 {@link Matrix4x4} 的 `elements` 同样是列主序
     * （构造器注释「每四个元素可以是 4x4 矩阵的一列」，且 `elements[12..14]` 是平移）。二者一致，
     * 因此读出的 16 个 float 直接交给 `new Matrix4x4(...)`，**不做转置**。
     *
     * @param skinIndex skin 在 `skins` 中的下标
     * @param nodeIndex 引用该 skin 的节点下标（`node.skin`）
     */
    function buildSkin(skinIndex: number, nodeIndex: number): GLTFSkin
    {
        const skinDef = skinsDef[skinIndex];
        if (!skinDef) throw new Error(`glTF: skins[${skinIndex}] 不存在`);

        const joints = skinDef.joints || [];
        if (joints.length === 0)
        {
            throw new Error(`glTF: skins[${skinIndex}].joints 不能为空`);
        }
        const boneNames = joints.map(getNodeName);

        let boneInverses: Matrix4x4[];
        if (skinDef.inverseBindMatrices === undefined)
        {
            // 规范允许省略（绑定姿势即初始姿势）：逆绑定矩阵按单位矩阵处理
            boneInverses = joints.map(() => ({ __type__: 'Matrix4x4', ...mat4Identity() }));
        }
        else
        {
            const inverseBindAccessor = accessors[skinDef.inverseBindMatrices];
            if (!inverseBindAccessor)
            {
                throw new Error(`glTF: skins[${skinIndex}].inverseBindMatrices`
                    + ` 的 accessors[${skinDef.inverseBindMatrices}] 不存在`);
            }
            if (inverseBindAccessor.type !== 'MAT4' || inverseBindAccessor.componentType !== 5126)
            {
                throw new Error(`glTF: skins[${skinIndex}].inverseBindMatrices`
                    + ` 的 accessors[${skinDef.inverseBindMatrices}] 必须是 FLOAT MAT4`);
            }
            if (inverseBindAccessor.count !== joints.length)
            {
                throw new Error(`glTF: skins[${skinIndex}].inverseBindMatrices`
                    + ` 的 accessors[${skinDef.inverseBindMatrices}] 有 ${inverseBindAccessor.count} 个矩阵，`
                    + `与 ${joints.length} 根骨骼不匹配`);
            }

            const values = readAccessor(skinDef.inverseBindMatrices);
            const expected = joints.length * 16;
            if (values.length < expected)
            {
                throw new Error(`glTF: accessors[${skinDef.inverseBindMatrices}] 只有 ${values.length} 个分量，`
                    + `不足 ${joints.length} 根骨骼的逆绑定矩阵（需要 ${expected}）`);
            }

            // 阶段 C-e：`Matrix4x4` 的 class 已删除，改用纯数据字面量
            // （`slice` 已产生新数组，与 `new Matrix4x4(...)` 直接持有的语义一致）
            boneInverses = joints.map((_, i) => ({ __type__: 'Matrix4x4' as const, elements: values.slice(i * 16, i * 16 + 16) }));
        }

        const skin: GLTFSkin = {
            skinIndex,
            nodeIndex,
            boneNames,
            boneInverses,
            ...(skinDef.name !== undefined && { name: skinDef.name }),
        };
        allSkins.push(skin);

        return skin;
    }

    /**
     * 读取一组蒙皮顶点属性（`JOINTS_n` + `WEIGHTS_n`），并校验分量数与顶点数一致。
     *
     * 语义依据（glTF 2.0 规范 3.6.2.2 / 3.7.2.1）：
     * - `JOINTS_n` 是 4 分量**无符号整数**（只允许 UNSIGNED_BYTE / UNSIGNED_SHORT），且不允许 `normalized`；
     * - `WEIGHTS_n` 是 4 分量浮点（也允许 `normalized` 的 ubyte/ushort），规范要求每顶点权重和为 1。
     *
     * 两者必须成对出现；**整组都缺失时返回 undefined**——没有蒙皮属性的 glTF（如 collision-world.glb）
     * 因此完全不走这条路径。
     *
     * @param attributes primitive 的属性表（属性名 → accessor 下标）
     * @param indicesName `JOINTS_n` 属性名
     * @param weightsName `WEIGHTS_n` 属性名
     * @param vertexCount 顶点数（分量数应为 4 × 顶点数）
     */
    function readSkinAttributeGroup(
        attributes: Record<string, number>, indicesName: string, weightsName: string, vertexCount: number
    ): { indices: number[]; weights: number[] } | undefined
    {
        const indicesAccessor = attributes[indicesName];
        const weightsAccessor = attributes[weightsName];

        if (indicesAccessor === undefined && weightsAccessor === undefined) return undefined;

        if (indicesAccessor === undefined || weightsAccessor === undefined)
        {
            throw new Error(`glTF: primitive 的 ${indicesName} 与 ${weightsName} 必须成对出现`);
        }

        const indicesDef = accessors[indicesAccessor];
        const weightsDef = accessors[weightsAccessor];
        if (!indicesDef)
        {
            throw new Error(`glTF: ${indicesName} 的 accessors[${indicesAccessor}] 不存在`);
        }
        if (!weightsDef)
        {
            throw new Error(`glTF: ${weightsName} 的 accessors[${weightsAccessor}] 不存在`);
        }
        if (indicesDef.type !== 'VEC4')
        {
            throw new Error(`glTF: ${indicesName} 的 accessors[${indicesAccessor}] 必须是 VEC4`);
        }
        if (weightsDef.type !== 'VEC4')
        {
            throw new Error(`glTF: ${weightsName} 的 accessors[${weightsAccessor}] 必须是 VEC4`);
        }

        // 索引走 getAccessorData 而非 readAccessor：骨骼索引是整数，即使被误标 `normalized` 也不能反归一化
        // （除以 255/65535 会把索引全压到 0 号骨骼）
        const indicesData = getAccessorData(indicesAccessor);
        if (indicesData.componentType !== 5121 && indicesData.componentType !== 5123)
        {
            throw new Error(`glTF: ${indicesName} 的 componentType 必须是 UNSIGNED_BYTE(5121) 或 UNSIGNED_SHORT(5123)，`
                + `实际为 ${indicesData.componentType}`);
        }
        const indices = Array.from(indicesData.array as unknown as ArrayLike<number>);

        // 权重走 readAccessor：normalized 的 ubyte/ushort 按规范反归一化到 [0,1]
        const weights = readAccessor(weightsAccessor);

        const expected = vertexCount * 4;
        if (indices.length !== expected)
        {
            throw new Error(`glTF: ${indicesName} 有 ${indices.length} 个分量，与顶点数 ${vertexCount} 不匹配（应为 ${expected}）`);
        }
        if (weights.length !== expected)
        {
            throw new Error(`glTF: ${weightsName} 有 ${weights.length} 个分量，与顶点数 ${vertexCount} 不匹配（应为 ${expected}）`);
        }

        return { indices, weights };
    }

    /**
     * 当前渲染链每顶点最多支持 8 根骨骼，因此加载器最多接受两组
     * `JOINTS_n`/`WEIGHTS_n`。发现更高编号时直接报错，避免静默丢权重。
     */
    function validateSkinAttributeGroupLimit(attributes: Record<string, number>): void
    {
        for (const name of Object.keys(attributes))
        {
            const match = /^(?:JOINTS|WEIGHTS)_(\d+)$/.exec(name);
            if (match && Number(match[1]) > 1)
            {
                throw new Error(`glTF: primitive 的 ${name} 超出当前最多支持 2 组 JOINTS/WEIGHTS 的上限`);
            }
        }
    }

    /**
     * 将同一个顶点的两组权重统一归一化到和为 1。
     *
     * glTF 规范要求所有组的权重总和为 1，但导出器可能带浮点误差或只写相对权重。
     * 全零组保持全零，交给着色器的 `weightSum <= 0` 分支原样返回位置。
     */
    function normalizeSkinWeights(
        vertexCount: number,
        groups: readonly ({ indices: number[]; weights: number[] } | undefined)[],
    ): void
    {
        const presentGroups = groups.filter((group) => group !== undefined);
        if (presentGroups.length === 0) return;

        const names = groups
            .map((group, index) => group === undefined ? null : `WEIGHTS_${index}`)
            .filter((name): name is string => name !== null)
            .join('/');
        for (let vertex = 0; vertex < vertexCount; vertex++)
        {
            let sum = 0;
            for (const group of presentGroups)
            {
                const offset = vertex * 4;
                for (let component = 0; component < 4; component++)
                {
                    const weight = group.weights[offset + component];
                    if (!Number.isFinite(weight) || weight < 0)
                    {
                        throw new Error(`glTF: ${names} 第 ${vertex} 个顶点含非法权重 ${weight}`);
                    }
                    sum += weight;
                }
            }
            if (sum <= 0) continue;

            for (const group of presentGroups)
            {
                const offset = vertex * 4;
                for (let component = 0; component < 4; component++)
                {
                    group.weights[offset + component] /= sum;
                }
            }
        }
    }

    /**
     * 构建单个 primitive 的几何：顶点先按世界矩阵烘焙到世界空间。
     *
     * 索引按 primitive 自身的 `mode` 展开成三角形列表（`TRIANGLE_STRIP`/`TRIANGLE_FAN` 在此处
     * 展开，非三角形图元抛错），返回的 `mode` 即归一化后的绘制模式。
     *
     * @param prim glTF primitive 定义
     * @param worldMatrix 该 primitive 所属节点的世界矩阵（顶点与法线据此烘焙）
     * @returns 几何数据与归一化后的绘制模式
     */
    function buildPrimitiveGeometry(
        prim: { attributes: Record<string, number>; indices?: number; mode?: number; targets?: { POSITION?: number }[] },
        worldMatrix: Matrix4x4): { readonly geometry: CustomGeometry; readonly mode: number; readonly morphTargets: number[][] }
    {
        if (prim.attributes.POSITION === undefined) throw new Error('glTF: primitive 缺少 POSITION 属性');

        const positions = readAccessor(prim.attributes.POSITION);
        const vertexCount = positions.length / 3;

        // 位置：世界矩阵（先拷贝，transformPoints 会就地写 vout，不能与 vin 同一数组）
        const worldPositions: number[] = [];
        mat4TransformPoints(worldMatrix, positions, worldPositions);


        let uvs: number[];
        if (prim.attributes.TEXCOORD_0 !== undefined)
        {
            uvs = readAccessor(prim.attributes.TEXCOORD_0);
        }
        else
        {
            uvs = new Array(vertexCount * 2).fill(0);
        }

        let indices: number[];
        if (prim.indices !== undefined)
        {
            indices = readAccessor(prim.indices);
        }
        else
        {
            indices = Array.from({ length: vertexCount }, (_, i) => i);
        }

        // 展开成三角形列表（TRIANGLES 原样；STRIP/FAN 展开；点/线抛错）
        const expanded = expandIndicesToTriangles(indices, prim.mode === undefined ? MODE_TRIANGLES : prim.mode);
        indices = expanded.indices;

        // 法线：世界矩阵的逆转置（等比缩放下等价于旋转，非等比时保持法线垂直于表面）
        let normals: number[];
        if (prim.attributes.NORMAL !== undefined)
        {
            normals = transformNormals(readAccessor(prim.attributes.NORMAL), worldMatrix);
        }
        else
        {
            // 规范要求客户端自算法线；位置已变换到世界坐标，这里直接用它算（法线此时就是世界空间的）
            normals = computeVertexNormals(worldPositions, indices, vertexCount);
        }

        // 顶点色（COLOR_0）：glTF 的材质因子/纹理之外，颜色还可以来自逐顶点色。
        //
        // 实测教训：本仓原先这里**无条件写白**（1,1,1,1），而 Horse/Stork/Flamingo/Parrot 这些
        // glTF 的材质只有 `pbrMetallicRoughness: { metallicFactor: 0, roughnessFactor: 1 }`（白色、无纹理），
        // 颜色**全在 COLOR_0 里**——于是动物渲染出来是一团灰剪影（片元着色器的 `v_color * finalColor` 乘的是白，
        // 但 three 的材质会自动乘顶点色）。
        //
        // `readAccessor` 已按 glTF 规范处理 `normalized`（整数分量会除到 0..1），所以这里直接用。
        const colors: number[] = [];
        const colorAccessor = prim.attributes.COLOR_0;
        if (colorAccessor !== undefined)
        {
            const raw = readAccessor(colorAccessor);
            // COLOR_0 允许 VEC3 或 VEC4；VEC3 时补 alpha = 1
            const components = vertexCount > 0 ? Math.round(raw.length / vertexCount) : 0;
            if (components === 3 || components === 4)
            {
                for (let i = 0; i < vertexCount; i++)
                {
                    const o = i * components;
                    colors.push(raw[o], raw[o + 1], raw[o + 2], components === 4 ? raw[o + 3] : 1);
                }
            }
        }
        if (colors.length === 0)
        {
            for (let i = 0; i < vertexCount; i++) colors.push(1, 1, 1, 1);
        }

        // 法线贴图需要世界空间切线。glTF 的 TANGENT 是可选属性，缺失时规范要求客户端自行生成；
        // 这里统一按世界位置 + UV 计算，保证有 TEXCOORD_0 的模型都能正确进入 TBN。
        const tangents = computeVertexTangents(worldPositions, normals, uvs, indices, vertexCount);

        const geo: CustomGeometry = { __type__: 'CustomGeometry' };
        // 顶点数据通过响应式数据接口写入（logic 字段只读）
        const r_geo = reactive(geo);
        r_geo.positions = worldPositions;
        r_geo.normals = normals;
        r_geo.uvs = uvs;
        r_geo.tangents = tangents;
        r_geo.indices = indices;
        r_geo.colors = colors;

        // morph target（形变目标）：delta 不走顶点属性，落到几何数据上由渲染层转成 storage buffer
        const morphTargets = readMorphTargets(prim.targets, vertexCount, worldMatrix);

        if (morphTargets.length > 0)
        {
            r_geo.morphTargets = morphTargets;
        }

        // 蒙皮顶点属性（issue #337 / #96 阶段 3）：解析落盘到几何数据，字段名与主库着色器约定一致。
        // 当前渲染链固定两组（每顶点最多 8 根骨骼）；未知更高组直接报错，不静默丢权重。
        validateSkinAttributeGroupLimit(prim.attributes);
        const skinGroup0 = readSkinAttributeGroup(prim.attributes, 'JOINTS_0', 'WEIGHTS_0', vertexCount);
        const skinGroup1 = readSkinAttributeGroup(prim.attributes, 'JOINTS_1', 'WEIGHTS_1', vertexCount);
        normalizeSkinWeights(vertexCount, [skinGroup0, skinGroup1]);

        if (skinGroup0)
        {
            r_geo.a_skinIndices = skinGroup0.indices;
            r_geo.a_skinWeights = skinGroup0.weights;
        }
        if (skinGroup1)
        {
            r_geo.a_skinIndices1 = skinGroup1.indices;
            r_geo.a_skinWeights1 = skinGroup1.weights;
        }

        return { geometry: geo, mode: expanded.mode, morphTargets };
    }

    /**
     * 解析 morph target 的 `POSITION` delta（glTF 的 `primitives[].targets`）。
     *
     * delta 是**方向量**：只做世界矩阵的线性部分（旋转 / 缩放），**不加平移**——
     * 顶点位置本身已经烘焙到世界空间，delta 跟着做同一套变换才与之一致。
     * target 没写 `POSITION` 时补零数组，保持"每个 target 一项、长度都是 `vertexCount * 3`"的不变量。
     */
    function readMorphTargets(targets: { POSITION?: number }[] | undefined, vertexCount: number, worldMatrix: Matrix4x4): number[][]
    {
        if (!targets || targets.length === 0) return [];

        const result: number[][] = [];
        for (const target of targets)
        {
            const accessor = target.POSITION;
            if (accessor === undefined)
            {
                result.push(new Array<number>(vertexCount * 3).fill(0));
                continue;
            }

            const deltas = readAccessor(accessor);
            const transformed = new Array<number>(vertexCount * 3);
            for (let i = 0; i < vertexCount; i++)
            {
                const v = mat4TransformVector3(worldMatrix, { x: deltas[i * 3], y: deltas[i * 3 + 1], z: deltas[i * 3 + 2] });
                transformed[i * 3] = v.x;
                transformed[i * 3 + 1] = v.y;
                transformed[i * 3 + 2] = v.z;
            }
            result.push(transformed);
        }

        return result;
    }

    /**
     * 按三角形计算顶点法线（面积加权）。
     *
     * glTF 规范（3.7.2.1 的 `NORMAL` 条目）要求：**primitive 未提供 `NORMAL` 时，客户端必须自行计算法线**。
     * 原先这里直接填 0，后果是光照完全失效——实测 `Horse` / `Flamingo` / `Stork` / `Parrot` 四个 GLB 的
     * primitive 属性只有 `POSITION, COLOR_0, TEXCOORD_0`（本来就都没有 `NORMAL`），于是动物全部渲染成
     * **均匀的深色剪影**：既没有立体感（光照不对），morph 形变也因此看不出来（被误判成「动画没播」）。
     *
     * 实现上先累加各三角形的**未归一化**法线（叉积模长即面积，天然面积加权），再按顶点归一化——
     * 既给出正确朝向，又比逐面拆顶点更省内存、曲面也更平滑。退化三角形（叉积为零）给一个稳定的朝上法线。
     *
     * @param positions 世界坐标下的顶点位置（每顶点 3 个分量）
     * @param indices 已展开为三角形列表的索引
     * @param vertexCount 顶点数
     * @returns 每顶点 3 个分量的归一化法线
     */
    function computeVertexNormals(positions: number[], indices: number[], vertexCount: number): number[]
    {
        const normals = new Array<number>(vertexCount * 3).fill(0);

        for (let i = 0; i + 2 < indices.length; i += 3)
        {
            const i0 = indices[i] * 3;
            const i1 = indices[i + 1] * 3;
            const i2 = indices[i + 2] * 3;
            const ax = positions[i1] - positions[i0];
            const ay = positions[i1 + 1] - positions[i0 + 1];
            const az = positions[i1 + 2] - positions[i0 + 2];
            const bx = positions[i2] - positions[i0];
            const by = positions[i2 + 1] - positions[i0 + 1];
            const bz = positions[i2 + 2] - positions[i0 + 2];
            // cross(a, b)：不归一化，模长即两倍三角形面积（面积加权）
            const nx = ay * bz - az * by;
            const ny = az * bx - ax * bz;
            const nz = ax * by - ay * bx;
            normals[i0] += nx; normals[i0 + 1] += ny; normals[i0 + 2] += nz;
            normals[i1] += nx; normals[i1 + 1] += ny; normals[i1 + 2] += nz;
            normals[i2] += nx; normals[i2 + 1] += ny; normals[i2 + 2] += nz;
        }

        for (let i = 0; i < normals.length; i += 3)
        {
            const len = Math.sqrt(normals[i] * normals[i] + normals[i + 1] * normals[i + 1] + normals[i + 2] * normals[i + 2]);

            if (len > 1e-9)
            {
                normals[i] /= len; normals[i + 1] /= len; normals[i + 2] /= len;
            }
            else
            {
                normals[i] = 0; normals[i + 1] = 1; normals[i + 2] = 0;
            }
        }

        return normals;
    }

    /**
     * 按三角形 UV 梯度计算每顶点切线，并正交化到顶点法线。
     *
     * 退化三角形与零 UV 面积会保留一个与法线正交的稳定兜底切线，避免法线贴图产生 NaN。
     */
    function computeVertexTangents(
        positions: number[],
        normals: number[],
        uvs: number[],
        indices: number[],
        vertexCount: number,
    ): number[]
    {
        const tangents = new Array<number>(vertexCount * 3).fill(0);

        for (let i = 0; i + 2 < indices.length; i += 3)
        {
            const i0 = indices[i];
            const i1 = indices[i + 1];
            const i2 = indices[i + 2];
            const p0 = i0 * 3;
            const p1 = i1 * 3;
            const p2 = i2 * 3;
            const uv0 = i0 * 2;
            const uv1 = i1 * 2;
            const uv2 = i2 * 2;

            const e1x = positions[p1] - positions[p0];
            const e1y = positions[p1 + 1] - positions[p0 + 1];
            const e1z = positions[p1 + 2] - positions[p0 + 2];
            const e2x = positions[p2] - positions[p0];
            const e2y = positions[p2 + 1] - positions[p0 + 1];
            const e2z = positions[p2 + 2] - positions[p0 + 2];
            const duv1x = uvs[uv1] - uvs[uv0];
            const duv1y = uvs[uv1 + 1] - uvs[uv0 + 1];
            const duv2x = uvs[uv2] - uvs[uv0];
            const duv2y = uvs[uv2 + 1] - uvs[uv0 + 1];
            const determinant = duv1x * duv2y - duv2x * duv1y;
            if (Math.abs(determinant) < 1e-12) continue;

            const reciprocal = 1 / determinant;
            const tx = (e1x * duv2y - e2x * duv1y) * reciprocal;
            const ty = (e1y * duv2y - e2y * duv1y) * reciprocal;
            const tz = (e1z * duv2y - e2z * duv1y) * reciprocal;
            for (const vertex of [i0, i1, i2])
            {
                const o = vertex * 3;
                tangents[o] += tx;
                tangents[o + 1] += ty;
                tangents[o + 2] += tz;
            }
        }

        for (let i = 0; i < vertexCount; i++)
        {
            const o = i * 3;
            const nx = normals[o];
            const ny = normals[o + 1];
            const nz = normals[o + 2];
            const projection = tangents[o] * nx + tangents[o + 1] * ny + tangents[o + 2] * nz;
            let tx = tangents[o] - nx * projection;
            let ty = tangents[o + 1] - ny * projection;
            let tz = tangents[o + 2] - nz * projection;
            let length = Math.sqrt(tx * tx + ty * ty + tz * tz);

            if (length < 1e-8)
            {
                const fallbackX = Math.abs(nx) < 0.9 ? 1 : 0;
                const fallbackY = fallbackX === 0 ? 1 : 0;
                tx = fallbackY * nz - 0 * ny;
                ty = 0 * nx - fallbackX * nz;
                tz = fallbackX * ny - fallbackY * nx;
                length = Math.sqrt(tx * tx + ty * ty + tz * tz);
            }

            tangents[o] = tx / length;
            tangents[o + 1] = ty / length;
            tangents[o + 2] = tz / length;
        }

        return tangents;
    }

    /** 用世界矩阵的逆转置变换法线并归一化 */
    function transformNormals(source: number[], worldMatrix: Matrix4x4): number[]
    {
        // 阶段 C-e：`clone().invert().transpose()` 换成等价的纯函数组合
        const normalMatrix = mat4Transpose(mat4Invert(worldMatrix));
        const out = new Array<number>(source.length);
        const v = { x: 0, y: 0, z: 0 };

        for (let i = 0; i < source.length; i += 3)
        {
            v.x = source[i]; v.y = source[i + 1]; v.z = source[i + 2];
            const n = mat4TransformVector3(normalMatrix, v);
            const len = Math.sqrt(n.x * n.x + n.y * n.y + n.z * n.z);
            // 退化法线（零向量或不可逆矩阵）保持原值，避免 NaN
            if (len > 0 && Number.isFinite(len))
            {
                out[i] = n.x / len; out[i + 1] = n.y / len; out[i + 2] = n.z / len;
            }
            else
            {
                out[i] = source[i]; out[i + 1] = source[i + 1]; out[i + 2] = source[i + 2];
            }
        }

        return out;
    }

    /** 节点局部矩阵：优先 `matrix`（列主序 16 元素），否则 T × R × S */
    function getLocalMatrix(nodeDef: NonNullable<GLTFJson['nodes']>[number]): Matrix4x4
    {
        if (nodeDef.matrix && nodeDef.matrix.length === 16)
        {
            // 与 `new Matrix4x4(nodeDef.matrix)` 一致：**直接持有**该数组（后续 `append` 会就地写它）
            return { __type__: 'Matrix4x4', elements: nodeDef.matrix };
        }

        const t = nodeDef.translation;
        const r = nodeDef.rotation;
        const s = nodeDef.scale;

        const position = { x: t ? t[0] : 0, y: t ? t[1] : 0, z: t ? t[2] : 0 };
        const scale = { x: s ? s[0] : 1, y: s ? s[1] : 1, z: s ? s[2] : 1 };

        // glTF 四元数顺序为 [x, y, z, w]，与 `quatSet(x, y, z, w)` 一致
        const rotationMatrix = r
            ? mat4FromQuaternion(quatSet(r[0], r[1], r[2], r[3]))
            : mat4Identity();

        // T × R × S：append 是左乘（this = lhs × this）
        // （阶段 C-e：`Matrix4x4` 的 class 已删除，链式调用换成「纯数据基准 + 纯函数」）
        const local: Matrix4x4 = { __type__: 'Matrix4x4', ...mat4Identity() };

        mat4Append(local, mat4FromScale(scale.x, scale.y, scale.z), local);
        mat4Append(local, rotationMatrix, local);
        mat4Append(local, mat4FromPosition(position.x, position.y, position.z), local);

        return local;
    }

    // 自顶向下算出每个节点的世界矩阵（M_world = M_local × M_parent_world）
    const worldMatrices = new Map<number, Matrix4x4>();

    function computeWorldMatrices(nodeIndex: number, parentWorld: Matrix4x4 | null, visiting: Set<number>): void
    {
        if (worldMatrices.has(nodeIndex)) return;
        if (visiting.has(nodeIndex)) throw new Error(`glTF: nodes 存在循环引用（node ${nodeIndex}）`);
        visiting.add(nodeIndex);

        const nodeDef = nodes[nodeIndex];
        if (!nodeDef) throw new Error(`glTF: nodes[${nodeIndex}] 不存在`);

        // append 左乘：M_local × M_parent_world
        const world = getLocalMatrix(nodeDef);
        if (parentWorld) mat4Append(world, parentWorld, world);
        worldMatrices.set(nodeIndex, world);

        for (const child of nodeDef.children || []) computeWorldMatrices(child, world, visiting);
        visiting.delete(nodeIndex);
    }

    const sceneDef = scenes[json.scene ?? 0] || scenes[0] || { nodes: nodes.length > 0 ? [0] : [] };
    const visiting = new Set<number>();
    for (const sceneNode of sceneDef.nodes || [])
    {
        computeWorldMatrices(sceneNode, null, visiting);
    }
    // 未挂在场景里的节点也要算，否则它的 mesh 拿不到世界矩阵
    for (let i = 0; i < nodes.length; i++)
    {
        if (!worldMatrices.has(i)) computeWorldMatrices(i, null, visiting);
    }

    const allPrimitives: GLTFPrimitive[] = [];
    const meshGroups: GLTFMesh[] = [];
    const allSkins: GLTFSkin[] = [];

    /**
     * 为一个 mesh 产出**全部** primitive 的 MeshRenderer 组件。
     *
     * 语义选择：多个 primitive 之间**不做几何合并**——CustomGeometry 承载顶点/索引数组，
     * 跨 primitive 合并需要同时重排索引与顶点属性（且各 primitive 可有不同属性集与材质），
     * 收益不抵复杂度。因此每个 primitive 独立产出一份几何 + 一份渲染组件，
     * 全部组件挂在同一个节点下，结果里另有 `primitives`/`meshes` 两个平铺列表可供检索。
     *
     * `skinned` 为真（节点带 `node.skin`）时产出 `SkinnedMeshRenderer`——主库据此把顶点着色器换成
     * 蒙皮变体并按 `a_skinIndices`/`a_skinWeights` 加权（issue #337）；否则产出 `MeshRenderer`。
     */
    function buildMeshComponents(
        meshIndex: number, nodeIndex: number, worldMatrix: Matrix4x4, skinIndex: number | undefined): Components[]
    {
        const meshDef = meshesDef[meshIndex];
        if (!meshDef) throw new Error(`glTF: meshes[${meshIndex}] 不存在`);

        const skinned = skinIndex !== undefined;
        const components: Components[] = [];
        const group: GLTFPrimitive[] = [];

        for (let primitiveIndex = 0; primitiveIndex < meshDef.primitives.length; primitiveIndex++)
        {
            const prim = meshDef.primitives[primitiveIndex];
            // 几何构建期把索引展开成三角形列表，返回的 mode 已归一化（STRIP/FAN → 4）
            const built = buildPrimitiveGeometry(prim, worldMatrix);
            const geometry = built.geometry;
            validateSkinBinding(geometry, skinIndex, nodeIndex);
            // 每个 primitive 按自身 material 下标解析材质（各持独立实例，不共享 defaultMat）
            const material = buildMaterial(prim.material);
            // 贴图索引链与因子映射是两条独立产物：图片不加载，只解出"该去哪加载"
            const textures = resolveMaterialTextures(prim.material);

            components.push({ __type__: skinned ? 'SkinnedMeshRenderer' : 'MeshRenderer', geometry, material } as Components);

            const morphTargets = built.morphTargets;
            // glTF 的 `meshes[].weights` 缺省时按规范视为全 0
            const morphWeights = morphTargets.map((_, i) => meshDef.weights?.[i] ?? 0);

            const info: GLTFPrimitive = {
                meshIndex,
                primitiveIndex,
                nodeIndex,
                vertexCount: (geometry.positions || []).length / 3,
                mode: built.mode,
                material,
                textures,
                geometry,
                morphTargets,
                morphWeights,
            };
            group.push(info);
            allPrimitives.push(info);
        }

        meshGroups.push({ meshIndex, nodeIndex, primitives: group });

        return components;
    }

    /** 校验 primitive 的蒙皮属性确实由节点 `skin` 承载，且 joint 下标落在该 skin 的骨骼范围内。 */
    function validateSkinBinding(geometry: CustomGeometry, skinIndex: number | undefined, nodeIndex: number): void
    {
        const indexGroups = [geometry.a_skinIndices, geometry.a_skinIndices1];
        const hasSkinAttributes = indexGroups.some((indices) => indices !== undefined);
        if (!hasSkinAttributes) return;

        if (skinIndex === undefined)
        {
            throw new Error(`glTF: nodes[${nodeIndex}] 的 primitive 含 JOINTS/WEIGHTS，但节点没有 skin`);
        }

        const skinDef = skinsDef[skinIndex];
        if (!skinDef)
        {
            throw new Error(`glTF: nodes[${nodeIndex}].skin 引用的 skins[${skinIndex}] 不存在`);
        }
        const boneCount = (skinDef.joints || []).length;
        for (const indices of indexGroups)
        {
            if (!indices) continue;
            for (const jointIndex of Array.from(indices))
            {
                if (!Number.isInteger(jointIndex) || jointIndex < 0 || jointIndex >= boneCount)
                {
                    throw new Error(`glTF: nodes[${nodeIndex}] 的蒙皮 joint 下标 ${jointIndex}`
                        + ` 超出 skins[${skinIndex}] 的 ${boneCount} 根骨骼范围`);
                }
            }
        }
    }

    // 构建 node 树（transform 已在顶点上烘焙，节点自身保持单位变换）
    function buildNode(nodeIndex: number): Object3D
    {
        const nodeDef = nodes[nodeIndex];
        if (!nodeDef) throw new Error(`glTF: nodes[${nodeIndex}] 不存在`);

        const worldMatrix = worldMatrices.get(nodeIndex) || { __type__: 'Matrix4x4', ...mat4Identity() };

        const components: Components[] = nodeDef.mesh !== undefined
            ? buildMeshComponents(nodeDef.mesh, nodeIndex, worldMatrix, nodeDef.skin)
            : [];

        // 引用 skin 的节点挂上 Skeleton 组件数据（joints → boneNames，inverseBindMatrices → boneInverses）
        if (nodeDef.skin !== undefined)
        {
            const skin = buildSkin(nodeDef.skin, nodeIndex);
            const skeleton: Skeleton = {
                __type__: 'Skeleton',
                boneNames: skin.boneNames,
                boneInverses: skin.boneInverses,
            };
            components.push(skeleton);
        }

        const children = nodeDef.children && nodeDef.children.length > 0
            ? nodeDef.children.map(buildNode)
            : undefined;

        // 一次性组装字面量（确保响应式系统在 init 时能读到所有字段）
        const obj: Object3D = {
            __type__: 'Object3D',
            name: getNodeName(nodeIndex),
            ...(components.length > 0 && { components }),
            ...(children && { children }),
        };

        return obj;
    }

    // 构建场景（sceneDef 已在计算世界矩阵时确定）
    const root: Object3D = {
        __type__: 'Object3D',
        name: 'glTF Scene',
        children: (sceneDef.nodes || []).map(buildNode),
    };

    // 给异步加载器留出图片来源与原始字节（KTX2 在解析后转码；同步 parse 不触发转码）
    const basisImageIndices = new Set<number>();
    for (const textureDef of texturesDef)
    {
        const source = textureDef?.extensions?.KHR_texture_basisu?.source;
        if (source !== undefined) basisImageIndices.add(source);
    }
    const imageSources: GLTFImageSource[] = imagesDef.map((imageDef, imageIndex) =>
    {
        let bytes: Uint8Array | undefined;

        if (imageDef.bufferView !== undefined)
        {
            bytes = getBufferViewBytes(imageDef.bufferView);
        }
        else if (imageDef.uri?.startsWith('data:'))
        {
            try
            {
                bytes = new Uint8Array(decodeBuffer({ byteLength: 0, uri: imageDef.uri }, imageIndex, null));
            }
            catch
            {
                bytes = undefined;
            }
        }

        return {
            imageIndex,
            ...(imageDef.uri !== undefined && { uri: resolveTextureUri(imageDef.uri, baseUri) }),
            ...(imageDef.mimeType !== undefined && { mimeType: imageDef.mimeType }),
            ...(bytes !== undefined && { bytes }),
            usedByBasisU: basisImageIndices.has(imageIndex),
        };
    });
    onImageSources?.(imageSources);

    return {
        root,
        cameras: parseCameras(json, nodes),
        lights: parseLights(json, nodes),
        ktx2Textures: [],
        primitives: allPrimitives,
        meshes: meshGroups,
        skins: allSkins,
        textures: textureInfos,
        animations: parseAnimations(json),
        animationClips: buildAnimationClips(),
    };
}
