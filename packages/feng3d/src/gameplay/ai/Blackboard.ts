/**
 * 简单键值黑板（Blackboard）：行为树节点之间共享数据的唯一通道。
 *
 * 设计约束：
 *
 * - **纯逻辑、确定性**：内部只用一个 `Map`，不依赖响应式、DOM 或引擎每帧对象；
 * - **按 key 读写**：键一律是字符串，值可以是任意类型（由调用方用泛型收窄）；
 * - **共享**：同一棵行为树的所有节点拿到的是同一个黑板实例；
 * - **可快照**：`snapshot()` 返回一份浅拷贝，便于调试 / 编辑器展示。
 *
 * 黑板实例通过 {@link createBlackboard} 创建，也可以经
 * `createBehaviorTree(data, { blackboard })` 传给行为树；不传时行为树会自建一个空黑板。
 */

/**
 * 键值黑板接口。
 *
 * 所有方法都直接操作内部 `Map`；`snapshot()` 返回副本，修改副本不影响黑板本身。
 */
export interface Blackboard
{
    /**
     * 读取一个键。
     *
     * @param key 键名
     * @returns 键存在时返回值；不存在时返回 `undefined`
     */
    get<T = unknown>(key: string): T | undefined;

    /**
     * 写入一个键（已存在则覆盖）。
     *
     * @param key 键名
     * @param value 任意值
     */
    set<T>(key: string, value: T): void;

    /**
     * 判断键是否存在。
     *
     * @param key 键名
     * @returns 存在返回 `true`
     */
    has(key: string): boolean;

    /**
     * 删除一个键。
     *
     * @param key 键名
     * @returns 原先存在并已删除返回 `true`，否则 `false`
     */
    delete(key: string): boolean;

    /**
     * 按插入顺序返回全部键名。
     *
     * @returns 新的键名数组（修改它不影响黑板）
     */
    keys(): string[];

    /**
     * 清空全部键值。
     */
    clear(): void;

    /**
     * 返回全部键值的浅拷贝。
     *
     * @returns 新对象；对象内的引用值仍是同一引用
     */
    snapshot(): Readonly<Record<string, unknown>>;
}

/**
 * 创建一个空黑板，或用一个初始对象填充它。
 *
 * @param initial 可选的初始键值；按键的插入顺序复制进黑板
 * @returns 新的黑板实例
 *
 * @example
 * ```ts
 * const blackboard = createBlackboard({ enemyVisible: false });
 * blackboard.set('enemyVisible', true);
 * blackboard.get<boolean>('enemyVisible'); // true
 * ```
 */
export function createBlackboard(initial?: Readonly<Record<string, unknown>>): Blackboard
{
    const values = new Map<string, unknown>();

    if (initial)
    {
        for (const key of Object.keys(initial))
        {
            values.set(key, initial[key]);
        }
    }

    return {
        get<T>(key: string): T | undefined
        {
            return values.get(key) as T | undefined;
        },
        set<T>(key: string, value: T): void
        {
            values.set(key, value);
        },
        has(key: string): boolean
        {
            return values.has(key);
        },
        delete(key: string): boolean
        {
            return values.delete(key);
        },
        keys(): string[]
        {
            return [...values.keys()];
        },
        clear(): void
        {
            values.clear();
        },
        snapshot(): Readonly<Record<string, unknown>>
        {
            const result: Record<string, unknown> = {};

            values.forEach((value, key) =>
            {
                result[key] = value;
            });

            return result;
        },
    };
}
