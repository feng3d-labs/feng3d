/**
 * 战争迷雾（Fog of War）核心数据结构与可见性计算。
 *
 * 阶段 1 只做「可独立验收的核心」：纯 CPU 的网格状态 + 射线可见性 + 历史探索记忆，
 * 不依赖 GPU / 响应式 / 引擎对象。渲染层可以拿 {@link FogOfWar.getColorData} 产出的
 * RGBA 数组直接喂给纹理（阶段 2 再做 GPU 遮罩与视野平滑）。
 *
 * 三态约定（数值即 {@link FogState}）：
 *
 * - `Unexplored`：从未被任何观察者看到过（偏黑）；
 * - `Explored`：曾经看到过、但当前不在任何观察者视野内（灰）；
 * - `Visible`：当前可见（亮）。
 *
 * 可见性算法：以格子为单位做 Bresenham 网格射线。对视野圆（半径按「格」计、判定用
 * `(radius + 0.5)²` 的欧氏距离，半径 0 只亮自身、半径 1 亮 3×3）包围盒内的每个格子，
 * 从观察者所在格向目标格投一条射线，途中任一不透明格挡住即不可见；目标本身是墙时
 * 仍视为可见（能看到墙面）。对角穿越采用「墙角遮挡」规则：一步同时跨 x 与 y 时，
 * 两侧正交格都不透明则判定被墙角挡住。
 *
 * 复杂度：单次 `update()` 为 `O(观察者数 × 视野面积 × 视野半径)`（每个目标格投一条
 * 长度约为半径的射线），空间为 `O(地图格数 × 阵营数)`。阶段 2 可换成阴影投射 /
 * GPU 遮罩把单观察者降到 `O(视野面积)`。
 *
 * 设计约束：
 *
 * - 无任何 `import`，不依赖 `@feng3d/reactivity` / 渲染层，可在 Node 里直接单测；
 * - 观察者按 `teamId` 分组，每个阵营拥有独立的「当前可见 / 历史探索」两张位图；
 * - 历史探索只增不减（同一阵营的多个观察者取并集），`reset()` 才会清空。
 *
 * 完整 API、复杂度与阶段 2 限制见 `docs/FOG_OF_WAR.md`。
 */

/**
 * 格子迷雾状态。
 */
export enum FogState
{
    /** 未探索：从未进入视野。 */
    Unexplored = 0,
    /** 已探索但当前不可见。 */
    Explored = 1,
    /** 当前可见。 */
    Visible = 2,
}

/**
 * 一个 RGBA 颜色（分量 0–255）。
 */
export interface FogColor
{
    readonly r: number;
    readonly g: number;
    readonly b: number;
    readonly a: number;
}

/**
 * 三态对应的颜色，供 {@link FogOfWar.getColorData} 生成纹理数据。
 */
export interface FogOfWarColors
{
    readonly unexplored: FogColor;
    readonly explored: FogColor;
    readonly visible: FogColor;
}

/**
 * 默认三态颜色：未探索偏黑、已探索中灰、当前可见近白。
 *
 * 三者都是不透明色，便于直接作为纹理显示；需要「雾覆盖在地形上」时在
 * {@link FogOfWarOptions.colors} 里自行传入带 alpha 的颜色即可。
 */
export const DEFAULT_FOG_COLORS: FogOfWarColors = {
    unexplored: { r: 8, g: 10, b: 16, a: 255 },
    explored: { r: 74, g: 78, b: 90, a: 255 },
    visible: { r: 232, g: 236, b: 245, a: 255 },
};

/**
 * 创建一个观察者时的初始参数。
 */
export interface FogObserverInit
{
    /** 所属阵营；缺省为 0。 */
    readonly teamId?: number;
    /** 所在格子的 x。 */
    readonly x: number;
    /** 所在格子的 y。 */
    readonly y: number;
    /** 视野半径（单位：格）。 */
    readonly radius: number;
}

/**
 * 观察者（只读快照）。`id` 由 {@link FogOfWar.addObserver} 分配。
 */
export interface FogObserver
{
    readonly id: number;
    readonly teamId: number;
    readonly x: number;
    readonly y: number;
    readonly radius: number;
}

/**
 * {@link createFogOfWar} 的初始化参数。
 */
export interface FogOfWarOptions
{
    /** 地图宽度（格数）。 */
    readonly width: number;
    /** 地图高度（格数）。 */
    readonly height: number;
    /**
     * 初始不透明格（墙 / 遮挡物）。
     *
     * 传坐标数组时按数组内每一项 `[x, y]` 标记；传函数时对每个格子求值。
     * 缺省全部可通行。
     */
    readonly opaque?: ReadonlyArray<readonly [number, number]> | ((x: number, y: number) => boolean);
    /** 初始观察者列表。 */
    readonly observers?: ReadonlyArray<FogObserverInit>;
    /** 覆盖默认三态颜色（每个状态给全量 RGBA）。 */
    readonly colors?: Partial<FogOfWarColors>;
}

/**
 * 战争迷雾核心对象。
 *
 * 典型用法：
 *
 * ```ts
 * const fog = createFogOfWar({ width: 32, height: 32, opaque: [[5, 5], [6, 5]] });
 * const id = fog.addObserver({ teamId: 0, x: 2, y: 2, radius: 6 });
 * fog.update();
 * fog.getState(2, 2, 0); // FogState.Visible
 * const rgba = fog.getColorData(0); // Uint8ClampedArray，长度 width * height * 4
 * ```
 */
export interface FogOfWar
{
    readonly width: number;
    readonly height: number;
    /** 当前使用的三态颜色。 */
    readonly colors: FogOfWarColors;

    /**
     * 设置某个格子的不透明状态。越界坐标忽略。
     *
     * 阻挡状态影响之后的 `update()`；不会立即重算视野，需调用方在下一次 `update()` 生效。
     */
    setOpaque(x: number, y: number, opaque?: boolean): void;
    /** 查询某个格子是否不透明；越界坐标返回 `false`。 */
    isOpaque(x: number, y: number): boolean;

    /**
     * 添加观察者并返回其 `id`。
     *
     * @throws RangeError 坐标越界或半径小于 0 时抛出。
     */
    addObserver(init: FogObserverInit): number;
    /** 移除观察者；不存在时返回 `false`。 */
    removeObserver(id: number): boolean;
    /** 查询观察者快照；不存在返回 `undefined`。 */
    getObserver(id: number): FogObserver | undefined;
    /** 按 `teamId` 过滤观察者；不传则返回全部。 */
    getObservers(teamId?: number): readonly FogObserver[];
    /**
     * 更新观察者坐标 / 半径 / 阵营。
     *
     * @throws Error 观察者不存在时抛出。
     * @throws RangeError 坐标越界或半径小于 0 时抛出。
     */
    updateObserver(id: number, patch: Partial<Omit<FogObserver, 'id'>>): void;

    /**
     * 重算可见性并并入历史探索。
     *
     * @param teamId 只更新指定阵营；不传则更新全部阵营。每帧调用一次即可。
     */
    update(teamId?: number): void;

    /** 查询格子状态；越界或阵营尚无数据时返回 {@link FogState.Unexplored}。 */
    getState(x: number, y: number, teamId?: number): FogState;
    /** 格子当前是否可见。 */
    isVisible(x: number, y: number, teamId?: number): boolean;
    /** 格子是否曾经被探索过（含当前可见）。 */
    isExplored(x: number, y: number, teamId?: number): boolean;

    /**
     * 当前可见位图（长度 `width * height`，`1` = 可见）。
     *
     * 返回的是内部数组的**活引用**，仅供读取 / 上传纹理；请勿在外部修改。
     */
    getVisibleMask(teamId?: number): Uint8Array;
    /**
     * 历史探索位图（长度 `width * height`，`1` = 曾探索）。
     *
     * 返回的是内部数组的**活引用**，仅供读取；请勿在外部修改。
     */
    getExploredMask(teamId?: number): Uint8Array;

    /**
     * 生成 RGBA 颜色数据（长度 `width * height * 4`，行优先、每格 4 字节）。
     *
     * 可直接写入 `ImageData` 或作为纹理数据源。每次调用都会按当前状态重新生成，
     * 复杂度 `O(width × height)`。
     */
    getColorData(teamId?: number): Uint8ClampedArray;

    /**
     * 清空指定阵营（不传则全部阵营）的「当前可见」与「历史探索」，恢复到全 `Unexplored`。
     *
     * 观察者与阻挡格不受影响。
     */
    reset(teamId?: number): void;
}

/** 内部阵营图层：当前可见 + 历史探索两张位图。 */
interface TeamLayer
{
    readonly visible: Uint8Array;
    readonly explored: Uint8Array;
}

/**
 * 判断从 `(x0, y0)` 到 `(x1, y1)` 是否通视。
 *
 * 采用 Bresenham 网格射线：
 *
 * - 沿射线逐格检查，命中不透明格即返回 `false`；
 * - 目标格本身不透明时仍返回 `true`（能看到墙面）；
 * - 对角步进时若两侧正交格都不透明，则按「墙角遮挡」返回 `false`。
 *
 * @param isOpaque 查询格子是否不透明；越界格由调用方决定（本函数按传入结果判定）。
 */
export function hasLineOfSight(
    x0: number,
    y0: number,
    x1: number,
    y1: number,
    isOpaque: (x: number, y: number) => boolean,
): boolean
{
    let x = x0;
    let y = y0;
    const dx = Math.abs(x1 - x0);
    const dy = Math.abs(y1 - y0);
    const sx = x0 < x1 ? 1 : -1;
    const sy = y0 < y1 ? 1 : -1;
    let err = dx - dy;

    while (x !== x1 || y !== y1)
    {
        const e2 = 2 * err;
        const prevX = x;
        const prevY = y;
        let movedX = false;
        let movedY = false;

        if (e2 > -dy)
        {
            err -= dy;
            x += sx;
            movedX = true;
        }
        if (e2 < dx)
        {
            err += dx;
            y += sy;
            movedY = true;
        }

        // 对角穿越：两侧正交格都被挡住时视为被墙角遮挡。
        if (movedX && movedY && isOpaque(x, prevY) && isOpaque(prevX, y))
        {
            return false;
        }

        // 到达目标：目标本身是墙也可见（能看到墙面）。
        if (x === x1 && y === y1)
        {
            return true;
        }

        // 中途命中不透明格：视线被挡住。
        if (isOpaque(x, y))
        {
            return false;
        }
    }

    return true;
}

/**
 * 创建一个独立的战争迷雾对象。
 *
 * @throws RangeError 地图宽高不是正整数时抛出。
 */
export function createFogOfWar(options: FogOfWarOptions): FogOfWar
{
    const { width, height } = options;

    if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0)
    {
        throw new RangeError(`createFogOfWar: width/height 必须是正整数，收到 ${width}×${height}`);
    }

    const cellCount = width * height;
    const opacity = new Uint8Array(cellCount);
    const observers = new Map<number, FogObserver>();
    const teams = new Map<number, TeamLayer>();
    let nextObserverId = 1;

    const colors: FogOfWarColors = {
        unexplored: { ...DEFAULT_FOG_COLORS.unexplored, ...(options.colors?.unexplored ?? {}) },
        explored: { ...DEFAULT_FOG_COLORS.explored, ...(options.colors?.explored ?? {}) },
        visible: { ...DEFAULT_FOG_COLORS.visible, ...(options.colors?.visible ?? {}) },
    };

    const inBounds = (x: number, y: number) => x >= 0 && y >= 0 && x < width && y < height;

    /** 越界视为墙（地图边界不可窥视）。 */
    const isOpaqueAt = (x: number, y: number) => (inBounds(x, y) ? opacity[y * width + x] === 1 : true);

    const ensureTeam = (teamId: number): TeamLayer =>
    {
        let layer = teams.get(teamId);
        if (!layer)
        {
            layer = { visible: new Uint8Array(cellCount), explored: new Uint8Array(cellCount) };
            teams.set(teamId, layer);
        }

        return layer;
    };

    const assertPlaceable = (x: number, y: number, radius: number) =>
    {
        if (!Number.isInteger(x) || !Number.isInteger(y) || !inBounds(x, y))
        {
            throw new RangeError(`观察者坐标必须是地图内的整数格：(${x}, ${y})，地图 ${width}×${height}`);
        }
        if (!Number.isFinite(radius) || radius < 0)
        {
            throw new RangeError(`观察者视野半径必须是非负有限数，收到 ${radius}`);
        }
    };

    const markVisible = (observer: FogObserver, target: Uint8Array) =>
    {
        const r = observer.radius;
        const reach = r + 0.5;
        const reachSq = reach * reach;
        const minX = Math.max(0, Math.floor(observer.x - reach));
        const maxX = Math.min(width - 1, Math.ceil(observer.x + reach));
        const minY = Math.max(0, Math.floor(observer.y - reach));
        const maxY = Math.min(height - 1, Math.ceil(observer.y + reach));

        for (let y = minY; y <= maxY; y++)
        {
            for (let x = minX; x <= maxX; x++)
            {
                const ddx = x - observer.x;
                const ddy = y - observer.y;
                if (ddx * ddx + ddy * ddy > reachSq) continue;
                if (hasLineOfSight(observer.x, observer.y, x, y, isOpaqueAt))
                {
                    target[y * width + x] = 1;
                }
            }
        }
    };

    const fog: FogOfWar = {
        width,
        height,
        colors,

        setOpaque(x: number, y: number, opaque = true)
        {
            if (!inBounds(x, y)) return;
            opacity[y * width + x] = opaque ? 1 : 0;
        },

        isOpaque(x: number, y: number)
        {
            return inBounds(x, y) && opacity[y * width + x] === 1;
        },

        addObserver(init: FogObserverInit)
        {
            const teamId = init.teamId ?? 0;
            assertPlaceable(init.x, init.y, init.radius);
            const observer: FogObserver = {
                id: nextObserverId++,
                teamId,
                x: init.x,
                y: init.y,
                radius: init.radius,
            };
            observers.set(observer.id, observer);

            return observer.id;
        },

        removeObserver(id: number)
        {
            return observers.delete(id);
        },

        getObserver(id: number)
        {
            return observers.get(id);
        },

        getObservers(teamId?: number)
        {
            const result: FogObserver[] = [];
            observers.forEach((observer) =>
            {
                if (teamId === undefined || observer.teamId === teamId) result.push(observer);
            });

            return result;
        },

        updateObserver(id: number, patch: Partial<Omit<FogObserver, 'id'>>)
        {
            const prev = observers.get(id);
            if (!prev)
            {
                throw new Error(`updateObserver: 观察者 ${id} 不存在`);
            }
            const next: FogObserver = { ...prev, ...patch };
            assertPlaceable(next.x, next.y, next.radius);
            observers.set(id, next);
        },

        update(teamId?: number)
        {
            // 本次要更新的阵营：全部阵营（或指定阵营）∪ 观察者所属阵营。
            const targets = new Set<number>(teamId === undefined ? [...teams.keys()] : [teamId]);
            observers.forEach((observer) =>
            {
                if (teamId === undefined || observer.teamId === teamId) targets.add(observer.teamId);
            });

            // 先按阵营清空「当前可见」，再由每个观察者叠加，最后并入历史探索（同阵营取并集）。
            targets.forEach((id) => ensureTeam(id).visible.fill(0));
            observers.forEach((observer) =>
            {
                if (teamId !== undefined && observer.teamId !== teamId) return;
                markVisible(observer, ensureTeam(observer.teamId).visible);
            });
            targets.forEach((id) =>
            {
                const layer = ensureTeam(id);
                for (let i = 0; i < cellCount; i++)
                {
                    if (layer.visible[i] === 1) layer.explored[i] = 1;
                }
            });
        },

        getState(x: number, y: number, teamId = 0)
        {
            if (!inBounds(x, y)) return FogState.Unexplored;
            const layer = teams.get(teamId);
            if (!layer) return FogState.Unexplored;
            const i = y * width + x;
            if (layer.visible[i] === 1) return FogState.Visible;
            if (layer.explored[i] === 1) return FogState.Explored;

            return FogState.Unexplored;
        },

        isVisible(x: number, y: number, teamId = 0)
        {
            return inBounds(x, y) && teams.get(teamId)?.visible[y * width + x] === 1;
        },

        isExplored(x: number, y: number, teamId = 0)
        {
            return inBounds(x, y) && teams.get(teamId)?.explored[y * width + x] === 1;
        },

        getVisibleMask(teamId = 0)
        {
            return ensureTeam(teamId).visible;
        },

        getExploredMask(teamId = 0)
        {
            return ensureTeam(teamId).explored;
        },

        getColorData(teamId = 0)
        {
            const data = new Uint8ClampedArray(cellCount * 4);
            const layer = teams.get(teamId);
            for (let i = 0; i < cellCount; i++)
            {
                const color = !layer
                    ? colors.unexplored
                    : (layer.visible[i] === 1
                        ? colors.visible
                        : (layer.explored[i] === 1 ? colors.explored : colors.unexplored));
                const o = i * 4;
                data[o] = color.r;
                data[o + 1] = color.g;
                data[o + 2] = color.b;
                data[o + 3] = color.a;
            }

            return data;
        },

        reset(teamId?: number)
        {
            if (teamId !== undefined)
            {
                const layer = teams.get(teamId);
                if (layer)
                {
                    layer.visible.fill(0);
                    layer.explored.fill(0);
                }

                return;
            }
            teams.forEach((layer) =>
            {
                layer.visible.fill(0);
                layer.explored.fill(0);
            });
        },
    };

    // 初始化阻挡格与观察者（放在对象构造之后，复用同一套校验与 id 分配逻辑）。
    if (typeof options.opaque === 'function')
    {
        for (let y = 0; y < height; y++)
        {
            for (let x = 0; x < width; x++)
            {
                if (options.opaque(x, y)) opacity[y * width + x] = 1;
            }
        }
    }
    else if (options.opaque)
    {
        for (const [x, y] of options.opaque)
        {
            fog.setOpaque(x, y, true);
        }
    }

    options.observers?.forEach((init) => fog.addObserver(init));

    return fog;
}
