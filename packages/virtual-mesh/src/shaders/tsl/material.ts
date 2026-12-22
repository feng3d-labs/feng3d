/**
 * 虚拟几何最小 TSL 着色（vertex + fragment）：
 * - 顶点着色器按 `DrawIndexedIndirect` 的 `baseVertex = bucket*512` 解析桶号与顶点槽位：
 *   `bucket = vertex_index >> 9`，`local = vertex_index & 511`，`triIndex = local / 3`；
 *   由 `selectedClusters[bucketBase[bucket] + instance_index]` 取簇，按簇内 u16 索引
 *   （`indices` 每 word 打包 2 个 u16）与全局顶点流（`vertexPos` float4：xyz + cavity；
 *   `vertexNormal` u32：nxQ | nyQ<<8 八面体量化）解码位置/法线；
 * - 片元着色器：最小 Lambert + 环境/腔体调制（不使用贴图），并提供 4 种调试视图：
 *   1 簇色 / 2 LOD 色 / 3 线框（重心坐标）/ 4 法线 / 5 腔体。
 *
 * 全部着色器由 @feng3d/tsl 生成（AGENTS.md §9 单源要求）；未复制 VM 着色器代码，
 * 仅借鉴其「按桶位解包簇顶点」的公开算法思路（见 THIRD_PARTY_NOTICES.md）。
 */
import { abs, builtin, discard, dot, float, fragment, fract, gl_Position, if_, let_, mat4, max, normalize, return_, select, sin, storageBuffer, struct, uint, uniform, uvec4, var_, varying, vec3, vec4, vertex } from '@feng3d/tsl';
import type { StructMembers, StructType } from '@feng3d/tsl';

export interface VmRenderShaderSet
{
    readonly vertex: string;
    readonly fragment: string;
}

/**
 * render uniform 结构体（176 B）：
 * - `instanceTransform` = xyz 平移 + w 均匀缩放（#1059 跨变换实例共享顶点流）；
 * - 末尾 `aabbMin`/`aabbExtent` 供 Studio PBR 对比模式按资产高度分层着色。
 */
export function vmRenderUniformsStruct(): StructType<StructMembers>
{
    return struct('VmRenderUniforms', {
        viewProj: mat4,
        camPos: vec4,
        params: vec4,
        lightDir: vec4,
        bucketBase: uvec4,
        /** xyz=实例平移（世界单位），w=实例均匀缩放（与 params.y=场景 modelScale 相乘；缺省 0,0,0,1） */
        instanceTransform: vec4,
        /** xyz=资产头 AABB 最小角（Studio PBR 对比模式 normY 基准）；w 保留 */
        aabbMin: vec4,
        /** xyz=资产头 AABB 尺寸（max-min；Studio PBR 对比模式 normY 归一化）；w 保留 */
        aabbExtent: vec4,
    });
}

export function buildVmRenderShaders(): VmRenderShaderSet
{
    const RenderUniforms = vmRenderUniformsStruct();
    const u = RenderUniforms(uniform('vmRenderUniforms', 0, 0)) as any;

    const selected = storageBuffer('selectedClusters', {
        elementType: uint,
        access: 'read',
        group: 0,
        binding: 2,
    });
    const vertexPos = storageBuffer('vertexPos', {
        elementType: vec4,
        access: 'read',
        group: 0,
        binding: 3,
    });
    const vertexNormal = storageBuffer('vertexNormal', {
        elementType: uint,
        access: 'read',
        group: 0,
        binding: 4,
    });
    const indices = storageBuffer('indices', {
        elementType: uint,
        access: 'read',
        group: 0,
        binding: 5,
    });

    // 簇缓冲按原始 u32 数组读取（顶点阶段只读每簇 20 word 中的 geom 段：12=vertBase,
    // 13=indexBaseWord, 14=triCount, 15=vertCount | lod<<8 | groupId<<12），
    // 避免在 vertex 模块里引入 storage struct 定义（TSL vertex/fragment 不生成 storage struct）。
    const clusterWords = storageBuffer('clusters', {
        elementType: uint,
        access: 'read',
        group: 0,
        binding: 1,
    });

    // varyings（显式 location，顶点/片元两侧同名同槽）
    const vWorldPos = vec3(varying('vmWorldPos', 0));
    const vWorldNormal = vec3(varying('vmWorldNormal', 1));
    const vDebug = vec4(varying('vmDebug', 2)); // x=clusterId, y=lod, z=cavity, w=corner
    const vBary = vec3(varying('vmBary', 3));
    const vPhase = float(varying('vmPhase', 4)); // 0=阶段一可见 / 1=阶段二补洞回选

    const vertexIndex = let_('vertexIndex', uint(builtin('gl_VertexID')));
    const instanceIndex = let_('instanceIndex', uint(builtin('gl_InstanceID')));

    const vertexShader = vertex('main', () =>
    {
        const bucket = let_('bucket', vertexIndex.shiftRight(9));
        const local = let_('local', vertexIndex.bitAnd(uint(0x1ff)));
        const triIdx = let_('triIdx', local.divide(3));
        const corner = let_('corner', local.subtract(triIdx.multiply(3)));

        const base = let_(
            'bucketBase',
            select(
                bucket.equals(uint(0)),
                u.bucketBase.x,
                select(
                    bucket.equals(uint(1)),
                    u.bucketBase.y,
                    select(bucket.equals(uint(2)), u.bucketBase.z, u.bucketBase.w),
                ),
            ),
        );
        // 选中条目高 bit 标记阶段二补洞回选（见 cull.ts phase2）；渲染侧掩码取真实簇 id
        const rawEntry = let_('rawEntry', selected.index(base.add(instanceIndex)) as any);
        const clusterId = let_('clusterId', rawEntry.bitAnd(uint(0x7fffffff)));
        const phase = let_('phaseFlag', rawEntry.shiftRight(31));
        const clusterBase = let_('clusterBase', clusterId.multiply(20));
        const geomVertBase = let_('geomVertBase', clusterWords.index(clusterBase.add(uint(12))) as any);
        const geomIndexBase = let_('geomIndexBase', clusterWords.index(clusterBase.add(uint(13))) as any);
        const triCount = let_('triCount', clusterWords.index(clusterBase.add(uint(14))) as any);
        const geomPacked = let_('geomPacked', clusterWords.index(clusterBase.add(uint(15))) as any);
        const valid = let_('valid', triIdx.lessThan(triCount));

        if_(valid, () =>
        {
            const k = let_('k', triIdx.multiply(3).add(corner));
            const wordIndex = let_('wordIndex', geomIndexBase.add(k.shiftRight(1)));
            const idxWord = let_('idxWord', indices.index(wordIndex) as any);
            const shift = let_('shift', k.bitAnd(1).shiftLeft(4));
            const localVert = let_('localVert', idxWord.shiftRight(shift).bitAnd(uint(0xffff)));
            const vBase = let_('vBase', geomVertBase.add(localVert));
            const p = vertexPos.index(vBase) as any;
            const nPacked = let_('nPacked', vertexNormal.index(vBase) as any);

            // 八面体法线解码（与 VMZ8 编码一致）
            const ox = let_(
                'ox',
                float(nPacked.bitAnd(uint(0xff)))
                    .multiply(float(1.0 / 127.0))
                    .subtract(float(128.0 / 127.0)),
            );
            const oy = let_(
                'oy',
                float(nPacked.shiftRight(8).bitAnd(uint(0xff)))
                    .multiply(float(1.0 / 127.0))
                    .subtract(float(128.0 / 127.0)),
            );
            const nz0 = let_('nz0', float(1.0).subtract(abs(ox)).subtract(abs(oy)));
            const t = let_('octT', max(nz0.negate(), float(0.0)));
            const nx2 = let_('nx2', ox.add(select(ox.greaterThanOrEqual(float(0.0)), t.negate(), t)));
            const ny2 = let_('ny2', oy.add(select(oy.greaterThanOrEqual(float(0.0)), t.negate(), t)));
            const normal = let_('normal', normalize(vec3(nx2, ny2, nz0)));

            // #1059 跨变换实例共享：顶点流保存资产局部坐标，实例平移+均匀缩放在此与世界 modelScale 一起施加
            const modelScale = u.params.y;
            const totalScale = let_('totalScale', modelScale.multiply(u.instanceTransform.w));
            const worldPos = let_('worldPos', p.xyz.multiply(totalScale).add(u.instanceTransform.xyz));

            gl_Position.assign(u.viewProj.multiply(vec4(worldPos, float(1.0))) as any);
            vWorldPos.assign(worldPos);
            vWorldNormal.assign(normal);

            const lod = let_('lod', geomPacked.shiftRight(uint(8)).bitAnd(uint(0xf)));

            vDebug.assign(vec4(float(clusterId), float(lod), p.w, float(corner)));
            vBary.assign(vec3(
                select(corner.equals(uint(0)), float(1.0), float(0.0)),
                select(corner.equals(uint(1)), float(1.0), float(0.0)),
                select(corner.equals(uint(2)), float(1.0), float(0.0)),
            ));
            vPhase.assign(float(phase));
        }).else(() =>
        {
            // 超出簇三角形数的槽位：裁到视锥外
            gl_Position.assign(vec4(float(0.0), float(0.0), float(2.0), float(1.0)));
            vWorldPos.assign(vec3(float(0.0), float(0.0), float(0.0)));
            vWorldNormal.assign(vec3(float(0.0), float(0.0), float(1.0)));
            vDebug.assign(vec4(float(0.0), float(0.0), float(0.0), float(0.0)));
            vBary.assign(vec3(float(1.0), float(0.0), float(0.0)));
            vPhase.assign(float(0.0));
        });
    });

    const fragmentShader = fragment('main', () =>
    {
        const fNormal = let_('fNormal', normalize(vWorldNormal) as any) as any;
        const lightDir = let_('lightDir', normalize(u.lightDir.xyz) as any) as any;
        const ndl = let_('ndl', max(dot(fNormal, lightDir) as any, float(0.0)));
        const cavity = let_('cavity', vDebug.z);
        const albedo = vec3(float(0.76), float(0.70), float(0.60));
        const shaded = let_(
            'shaded',
            albedo
                .multiply(float(0.22).add(ndl.multiply(float(0.88))))
                .multiply(float(0.55).add(cavity.multiply(float(0.45)))),
        );

        const color = var_('color', shaded as any) as any;
        const mode = let_('debugMode', u.params.x);

        // 1：簇色（clusterId 哈希；父子簇不同时被选中 → 不重叠）
        if_(mode.greaterThan(float(0.5)).and(mode.lessThan(float(1.5))), () =>
        {
            const cid = vDebug.x;
            const h1 = let_('h1', fract(sin(cid.multiply(float(12.9898))).multiply(float(43758.5453))));
            const h2 = let_('h2', fract(sin(cid.multiply(float(39.3468))).multiply(float(24634.6345))));
            const h3 = let_('h3', fract(sin(cid.multiply(float(73.1569))).multiply(float(56445.2345))));

            color.assign(vec3(
                float(0.25).add(h1.multiply(float(0.75))),
                float(0.25).add(h2.multiply(float(0.75))),
                float(0.25).add(h3.multiply(float(0.75))),
            ));
        });

        // 2：LOD 色（按 LOD 序号循环 5 色相：LOD0 黄 / LOD1 橙红 / LOD2 紫 / LOD3 蓝 / LOD4 青，
        // 近景细簇与远景粗簇色相明显不同，便于验证「近细远粗」）
        if_(mode.greaterThan(float(1.5)).and(mode.lessThan(float(2.5))), () =>
        {
            const lodH = let_('lodH', fract(vDebug.y.multiply(float(0.2))));
            const lodAng = let_('lodAng', lodH.multiply(float(6.2831853)));

            color.assign(vec3(
                float(0.5).add(sin(lodAng).multiply(float(0.5))),
                float(0.5).add(sin(lodAng.add(float(2.0943951))).multiply(float(0.5))),
                float(0.5).add(sin(lodAng.add(float(4.1887902))).multiply(float(0.5))),
            ));
        });

        // 3：线框（重心坐标边缘）
        if_(mode.greaterThan(float(2.5)).and(mode.lessThan(float(3.5))), () =>
        {
            const minYZ = let_('minYZ', select(vBary.y.lessThan(vBary.z), vBary.y, vBary.z));
            const edge = let_('edge', select(vBary.x.lessThan(minYZ), vBary.x, minYZ));

            if_(edge.lessThan(float(0.06)), () =>
            {
                color.assign(vec3(float(0.20), float(1.0), float(0.45)));
            }).else(() =>
            {
                color.assign(shaded.multiply(float(0.32)));
            });
        });

        // 4：世界法线可视化
        if_(mode.greaterThan(float(3.5)).and(mode.lessThan(float(4.5))), () =>
        {
            color.assign(vec3(
                fNormal.x.multiply(float(0.5)).add(float(0.5)),
                fNormal.y.multiply(float(0.5)).add(float(0.5)),
                fNormal.z.multiply(float(0.5)).add(float(0.5)),
            ));
        });

        // 5：腔体（AO 近似）可视化（限定 < 5.5，避免覆盖 6 遮挡调试模式）
        if_(mode.greaterThan(float(4.5)).and(mode.lessThan(float(5.5))), () =>
        {
            color.assign(vec3(cavity, cavity, cavity));
        });

        // 6：遮挡剔除调试着色（阶段一可见 = 冷蓝灰 / 阶段二补洞回选 = 亮橙红）
        if_(mode.greaterThan(float(5.5)).and(mode.lessThan(float(6.5))), () =>
        {
            const phase1Color = shaded.multiply(float(0.55)).add(vec3(float(0.10), float(0.22), float(0.42)));
            const phase2Color = shaded.multiply(float(0.45))
                .add(vec3(float(0.95), float(0.34), float(0.08)));
            const phaseColor = select(vPhase.greaterThan(float(0.5)), phase2Color, phase1Color);

            color.assign(phaseColor);
        });

        // 保留段：避免未使用变量被误删（discard 占位在正常路径不会触发）
        if_(color.x.lessThan(float(-1000.0)), () =>
        {
            discard();
        });

        return_(vec4(color, float(1.0)));
    });

    return {
        vertex: vertexShader.toWGSL(),
        fragment: fragmentShader.toWGSL(vertexShader),
    };
}



