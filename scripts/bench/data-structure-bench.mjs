#!/usr/bin/env node
/**
 * 数据结构微基准：验证 `docs/DATA_STRUCTURE_SELECTION.md` 的取舍结论（issue #45）。
 *
 * ## 这份脚本为什么存在
 *
 * 「该不该引入第三方数据结构库」这个决策里，最容易空泛的一句是「原生够快 / 库更省事」。
 * 本脚本把文档里的 6 条判断变成可重跑的命令：每条都对比**引擎现状写法**与**候选改法**，
 * 只回答「数量级差多少」，不作为绝对基准（机器、Node 版本不同，绝对值必然不同）。
 *
 * ## 覆盖的对照
 *
 * 1. `scene`：场景扁平化——`ScenePickCache` 现在的 `queue = queue.concat(children)` 写法
 *    vs `queue.push(...children)`（预期：宽而浅的树上前者是平方级复制）。
 * 2. `ticker`：`Ticker` 每帧全量 `sort` vs 脏标记（只在优先级变化后排序）。
 * 3. `pick`：`Raycaster` 的线性扫描 vs 均匀网格索引（附建索引成本）。
 * 4. `dispatch`：事件派发——普通对象 + 数组（现状）vs `Map` + 数组 vs `Map` + `Set`。
 * 5. `queue` / `pool` / `dict`：环缓冲 vs `Array.shift`、对象池 vs 每次新建、
 *    普通对象 vs 无原型对象 vs `Map` 的字符串键查找。
 * 6. `safety`（正确性，不计时）：普通对象当字典时，外部键会撞上原型链
 *    （`constructor` / `toString` / `__proto__`）。
 *
 * ## 用法
 *
 * ```sh
 * node scripts/bench/data-structure-bench.mjs                # 全部
 * node scripts/bench/data-structure-bench.mjs --only=ticker  # 只跑名字含 ticker 的组
 * ```
 *
 * @module scripts/bench/data-structure-bench
 */

/** 阻断死代码消除的累加器（循环里必须真的用到结果，否则 V8 会把整段删掉） */
let sink = 0;

/**
 * 测量一个用例：先预热一次，再取 `samples` 次的中位数。
 *
 * @param {string} label 用例名（打印用）
 * @param {number} ops 单次运行的逻辑操作数（用于换算单次成本）
 * @param {() => void} fn 被测函数体
 * @param {number} [samples] 采样次数
 * @param {number} [warmup] 预热次数（长循环的用例要多预热几次，否则首个用例会带着未优化的 JIT 代码进采样）
 * @returns {{ label: string, nsPerOp: number }} 结果
 */
function measure(label, ops, fn, samples = 7, warmup = 3)
{
    for (let i = 0; i < warmup; i++) fn(); // 预热：让 JIT 先稳定下来

    const runs = [];
    for (let i = 0; i < samples; i++)
    {
        const t0 = performance.now();
        fn();
        runs.push(((performance.now() - t0) * 1e6) / ops);
    }
    runs.sort((a, b) => a - b);

    // 取**最小值**（而非中位数）：微基准在这种机器上容易被后台负载污染，
    // 最小值是「这台机器能做到的最好成绩」，跨次运行最稳定。
    return { label, nsPerOp: runs[0] };
}

/**
 * 打印一组对照结果，并标出与组内第一项（基准）的倍数。
 *
 * @param {string} group 组名
 * @param {{ label: string, nsPerOp: number }[]} results 结果
 */
function report(group, results)
{
    const base = results[0].nsPerOp;
    console.log(`\n[${group}]`);

    for (const r of results)
    {
        const ns = r.nsPerOp;
        const shown = ns >= 1e6 ? `${(ns / 1e6).toFixed(2)} ms`
            : ns >= 1000 ? `${(ns / 1000).toFixed(2)} µs`
                : `${ns.toFixed(1)} ns`;
        const ratio = r === results[0] ? '' : `  ×${(ns / base).toFixed(2)}`;

        console.log(`  ${r.label.padEnd(46)} ${shown.padStart(10)}${ratio}`);
    }
}

/**
 * 构造一棵「宽而浅」的合成树（贴近真实场景：少量分组，每组大量网格）。
 *
 * @param {number} count 节点总数
 * @param {number} groups 第一层分组数
 * @returns {{ children: object[] }} 根节点
 */
function makeTree(count, groups)
{
    const root = { children: [] };

    for (let g = 0; g < groups; g++)
    {
        const group = { children: [] };
        root.children.push(group);
    }

    let created = groups;
    let index = 0;
    while (created < count)
    {
        const group = root.children[index % groups];
        group.children.push({ children: [] });
        created++;
        index++;
    }

    return root;
}

/**
 * 组 1：场景扁平化。复刻 `ScenePickCache.collectActiveModels` 的两种写法。
 */
function benchScene()
{
    for (const n of [1000, 5000])
    {
        const root = makeTree(n, 50);

        const concatVersion = () =>
        {
            let queue = [root];
            let visited = 0;
            while (queue.length > 0)
            {
                const node = queue.pop();
                visited++;
                // 现状写法：每展开一个节点就整体复制一次剩余队列
                queue = queue.concat(node.children);
            }

            return visited;
        };

        const pushVersion = () =>
        {
            const queue = [root];
            let visited = 0;
            while (queue.length > 0)
            {
                const node = queue.pop();
                visited++;
                const children = node.children;
                for (let i = 0; i < children.length; i++) queue.push(children[i]);
            }

            return visited;
        };

        // 单次遍历只有几十到几百微秒，直接计时会被机器负载的尖峰污染：
        // 每个样本里重复跑 repeat 次，再换算成「一次完整遍历」的成本。
        const repeat = Math.max(1, Math.round(20000 / n));

        const a = measure('concat 展开（现状）', repeat, () =>
        {
            for (let i = 0; i < repeat; i++) sink += concatVersion();
        }, 9, 12);
        const b = measure('push 展开', repeat, () =>
        {
            for (let i = 0; i < repeat; i++) sink += pushVersion();
        }, 9, 12);
        report(`scene · ${n} 节点（50 组 × ${Math.round(n / 50)}）· 一次完整遍历`, [a, b]);
    }
}

/**
 * 组 2：Ticker 调度。对比「每帧全量 sort」（现状，分已排序 / 乱序两种输入）与「脏标记」。
 */
function benchTicker()
{
    for (const n of [200, 2000])
    {
        const makeItems = () =>
        {
            const items = [];
            for (let i = 0; i < n; i++) items.push({ priority: (i * 7919) % 10, func: () => i });
            items.sort((x, y) => x.priority - y.priority);

            return items;
        };

        // 现状：每帧 sort 一次。输入通常是「已按优先级排好」的（注册顺序稳定），
        // 但每帧可能追加新项（priority 缺省 0）使它局部乱序——两种都测。
        const sortedItems = makeItems();
        const sortSorted = () =>
        {
            for (let frame = 0; frame < 10; frame++) sortedItems.sort((x, y) => x.priority - y.priority);
            sink += sortedItems[0].priority;
        };

        const shuffled = makeItems();
        const sortShuffled = () =>
        {
            // 每帧把最后一项的优先级打乱，模拟「帧内有新注册」
            for (let frame = 0; frame < 10; frame++)
            {
                shuffled[n - 1].priority = frame % 10;
                shuffled.sort((x, y) => x.priority - y.priority);
            }
            sink += shuffled[0].priority;
        };

        const dirtyItems = makeItems();
        const dirty = () =>
        {
            let isDirty = !true;
            for (let frame = 0; frame < 10; frame++)
            {
                if (isDirty) dirtyItems.sort((x, y) => x.priority - y.priority);
                isDirty = !true;
                sink += dirtyItems[0].priority;
            }
        };

        const a = measure('每帧 sort（输入已排序）', 10, sortSorted);
        const b = measure('每帧 sort（帧内有新注册）', 10, sortShuffled);
        const c = measure('脏标记：只在变化后 sort', 10, dirty);
        report(`ticker · ${n} 个注册项 · 每帧成本`, [a, b, c]);
    }
}

/**
 * 组 3：拾取。线性扫描 vs 均匀网格索引。
 */
function benchPick()
{
    const world = 1000;

    /**
     * 造一个均匀分布的矩形列表（带线性同余随机，保证可复现）。
     *
     * @param {number} n 数量
     * @returns {{ minX: number, minY: number, maxX: number, maxY: number }[]} 矩形
     */
    const makeBoxes = (n) =>
    {
        const boxes = [];
        let seed = 12345;
        const rnd = () =>
        {
            seed = (seed * 1103515245 + 12345) & 0x7fffffff;

            return seed / 0x7fffffff;
        };
        for (let i = 0; i < n; i++)
        {
            const x = rnd() * (world - 20);
            const y = rnd() * (world - 20);
            boxes.push({ minX: x, minY: y, maxX: x + 10, maxY: y + 10 });
        }

        return boxes;
    };

    /**
     * 均匀网格索引。
     *
     * @param {{ minX: number, minY: number, maxX: number, maxY: number }[]} boxes 矩形
     * @param {number} cell 桶边长
     * @returns {(minX: number, minY: number, maxX: number, maxY: number) => number} 查询函数（返回命中数）
     */
    const makeGrid = (boxes, cell) =>
    {
        const grid = new Map();
        const key = (cx, cy) => cx * 100000 + cy;

        for (const box of boxes)
        {
            for (let cx = Math.floor(box.minX / cell); cx <= Math.floor(box.maxX / cell); cx++)
            {
                for (let cy = Math.floor(box.minY / cell); cy <= Math.floor(box.maxY / cell); cy++)
                {
                    const k = key(cx, cy);
                    let bucket = grid.get(k);
                    if (!bucket)
                    {
                        bucket = [];
                        grid.set(k, bucket);
                    }
                    bucket.push(box);
                }
            }
        }

        const seen = new Set();

        return (minX, minY, maxX, maxY) =>
        {
            seen.clear();
            for (let cx = Math.floor(minX / cell); cx <= Math.floor(maxX / cell); cx++)
            {
                for (let cy = Math.floor(minY / cell); cy <= Math.floor(maxY / cell); cy++)
                {
                    const bucket = grid.get(key(cx, cy));
                    if (!bucket) continue;
                    for (const box of bucket)
                    {
                        if (box.maxX >= minX && box.minX <= maxX && box.maxY >= minY && box.minY <= maxY) seen.add(box);
                    }
                }
            }

            return seen.size;
        };
    };

    const queries = [];
    for (let i = 0; i < 100; i++) queries.push([(i * 97) % 900, (i * 131) % 900, ((i * 97) % 900) + 40, ((i * 131) % 900) + 40]);

    for (const n of [1000, 10000])
    {
        const boxes = makeBoxes(n);
        const grid = makeGrid(boxes, 50);

        const linear = () =>
        {
            let hit = 0;
            for (const [minX, minY, maxX, maxY] of queries)
            {
                for (const box of boxes)
                {
                    if (box.maxX >= minX && box.minX <= maxX && box.maxY >= minY && box.minY <= maxY) hit++;
                }
            }

            return hit;
        };

        const indexed = () =>
        {
            let hit = 0;
            for (const [minX, minY, maxX, maxY] of queries) hit += grid(minX, minY, maxX, maxY);

            return hit;
        };

        const build = measure('建一次索引', 1, () => { sink += makeGrid(boxes, 50) ? 1 : 0; });
        const a = measure('线性扫描', 100, linear);
        const b = measure('网格索引查询', 100, indexed);
        report(`pick · ${n} 个矩形 · 单次查询（建索引 ${(build.nsPerOp / 1000).toFixed(0)} µs 未计入）`, [a, b]);
    }
}

/**
 * 组 4：事件派发。普通对象 + 数组（现状）vs Map + 数组 vs Map + Set。
 */
function benchDispatch()
{
    const types = ['update', 'resize', 'pointerdown', 'pointerup', 'wheel', 'keydown'];
    const listenerCount = 6;
    const emits = 200000;

    const fns = [];
    for (let i = 0; i < listenerCount; i++) fns.push(() => { sink += i; });

    const objectMap = Object.create(null);
    const mapArray = new Map();
    const mapSet = new Map();
    for (const type of types)
    {
        objectMap[type] = fns.slice();
        mapArray.set(type, fns.slice());
        mapSet.set(type, new Set(fns));
    }

    const byObject = () =>
    {
        for (let i = 0; i < emits; i++)
        {
            const list = objectMap[types[i % types.length]];
            for (let k = 0; k < list.length; k++) list[k]();
        }
    };

    const byMapArray = () =>
    {
        for (let i = 0; i < emits; i++)
        {
            const list = mapArray.get(types[i % types.length]);
            for (let k = 0; k < list.length; k++) list[k]();
        }
    };

    const byMapSet = () =>
    {
        for (let i = 0; i < emits; i++)
        {
            const set = mapSet.get(types[i % types.length]);
            for (const fn of set) fn();
        }
    };

    const ops = emits * listenerCount;
    const a = measure('普通对象 + 数组（现状）', ops, byObject);
    const b = measure('Map + 数组', ops, byMapArray);
    const c = measure('Map + Set', ops, byMapSet);
    report(`dispatch · ${types.length} 种事件 × 每种 ${listenerCount} 个监听器`, [a, b, c]);
}

/**
 * 组 5：环缓冲 vs `Array.shift`；对象池 vs 每次新建；字典键查找。
 */
function benchQueuePoolDict()
{
    const ops = 200000;
    const capacity = 1024;

    // --- 环缓冲 vs Array.shift ---
    const shiftQueue = [];
    const byShift = () =>
    {
        for (let i = 0; i < ops; i++)
        {
            shiftQueue.push(i);
            if (shiftQueue.length > capacity) sink += shiftQueue.shift();
        }
    };

    const createRing = (cap) =>
    {
        const buf = new Array(cap);
        let head = 0;
        let size = 0;

        return {
            push(v)
            {
                buf[(head + size) % cap] = v;
                if (size < cap) size++;
                else head = (head + 1) % cap;
            },
            shift()
            {
                if (size === 0) return undefined;
                const v = buf[head];
                head = (head + 1) % cap;
                size--;

                return v;
            },
        };
    };
    const ring = createRing(capacity);
    const byRing = () =>
    {
        for (let i = 0; i < ops; i++)
        {
            ring.push(i);
            const v = ring.shift();
            if (i >= capacity) sink += v;
        }
    };

    const q1 = measure(`Array.shift（定长 ${capacity}）`, ops, byShift);
    const q2 = measure(`环缓冲（定长 ${capacity}）`, ops, byRing);
    report('queue · 定长 FIFO', [q1, q2]);

    // --- 对象池 ---
    const pool = [];
    for (let i = 0; i < capacity; i++) pool.push({ x: 0, y: 0, z: 0 });

    const byNew = () =>
    {
        for (let i = 0; i < ops; i++)
        {
            const obj = { x: i, y: i, z: i };
            sink += obj.x;
        }
    };

    const byPool = () =>
    {
        for (let i = 0; i < ops; i++)
        {
            const obj = pool.pop() ?? { x: 0, y: 0, z: 0 };
            obj.x = i;
            sink += obj.x;
            pool.push(obj);
        }
    };

    const p1 = measure('每次新建对象', ops, byNew);
    const p2 = measure(`对象池复用（预热 ${capacity}）`, ops, byPool);
    report('pool · 临时向量', [p1, p2]);

    // --- 字典查找 ---
    const keys = [];
    for (let i = 0; i < 1000; i++) keys.push(`__type_${i}__`);
    const plain = {};
    const nullptr = Object.create(null);
    const map = new Map();
    for (let i = 0; i < keys.length; i++)
    {
        plain[keys[i]] = i;
        nullptr[keys[i]] = i;
        map.set(keys[i], i);
    }

    const lookups = 500000;
    const byPlain = () =>
    {
        let sum = 0;
        for (let i = 0; i < lookups; i++) sum += plain[keys[i % keys.length]];
        sink += sum;
    };
    const byNullProto = () =>
    {
        let sum = 0;
        for (let i = 0; i < lookups; i++) sum += nullptr[keys[i % keys.length]];
        sink += sum;
    };
    const byMap = () =>
    {
        let sum = 0;
        for (let i = 0; i < lookups; i++) sum += map.get(keys[i % keys.length]);
        sink += sum;
    };

    const d1 = measure('普通对象（{}）', lookups, byPlain);
    const d2 = measure('无原型对象（Object.create(null)）', lookups, byNullProto);
    const d3 = measure('Map', lookups, byMap);
    report('dict · 1000 个字符串键', [d1, d2, d3]);
}

/**
 * 组 6（正确性，不是性能）：普通对象当字典时，来自外部的键会撞上原型链。
 *
 * 对应 `packages/polyfill/src/ClassUtils.ts` 的 `_definitionCache` /
 * `defaultInstMap`：键来自反序列化 JSON 的 `__class__`。
 */
function safety()
{
    const plain = {};
    const nullptr = Object.create(null);
    const map = new Map();

    const checks = [
        ['plain["constructor"]', typeof plain.constructor],
        ['plain["toString"]', typeof plain.toString],
        ['"constructor" in plain', 'constructor' in plain],
        ['nullProto["constructor"]', typeof nullptr.constructor],
        ['map.get("constructor")', typeof map.get('constructor')],
    ];

    console.log('\n[safety] 普通对象当字典的原型链碰撞');

    for (const [expr, value] of checks) console.log(`  ${expr.padEnd(28)} → ${value}`);

    // `__proto__` 是访问器：赋值会**改原型**而不是新增键
    const assignTarget = {};
    assignTarget['__proto__'] = { polluted: true };
    console.log(`  obj["__proto__"] = {polluted:true} 后 "polluted" in obj → ${'polluted' in assignTarget}`);

    const safeTarget = Object.create(null);
    safeTarget['__proto__'] = { polluted: true };
    console.log(`  null-proto 同操作后 "polluted" in obj → ${'polluted' in safeTarget}`);
}

const onlyArg = process.argv.find((v) => v.startsWith('--only='));
const only = onlyArg ? onlyArg.slice('--only='.length) : null;

const groups = [
    ['scene', benchScene],
    ['ticker', benchTicker],
    ['pick', benchPick],
    ['dispatch', benchDispatch],
    ['queue/pool/dict', benchQueuePoolDict],
    ['safety', safety],
];

console.log('数据结构微基准（结果只用于比较数量级，不作绝对基线）');
console.log(`Node ${process.version} · ${process.platform}/${process.arch}`);

for (const [name, run] of groups)
{
    if (only && !name.includes(only)) continue;
    run();
}

console.log(`\n（sink=${sink}，仅为阻止死代码消除）`);
