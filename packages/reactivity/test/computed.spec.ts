import { describe, expect, it, test, vi } from 'vitest';
import { Computed, computed, computedGraphStats, effect, getComputedEvalCount, getMutationCount, markMutation, noMutationCount, noTrack, reactive, ref, resetComputedEvalCount } from '../src';

import { ComputedReactivity } from '../src/computed';
import { RefReactivity } from '../src/ref';

describe('reactivity/computed', () =>
{
    it('should return updated value', () =>
    {
        const value = reactive<{ foo?: number }>({});
        const cValue = computed(() => value.foo);

        expect(cValue.value).toBe(undefined);
        value.foo = 1;
        expect(cValue.value).toBe(1);
    });

    it('pass oldValue to computed getter', () =>
    {
        const count = ref(0);
        const oldValue = ref();
        const curValue = computed((pre) =>
        {
            oldValue.value = pre;

            return count.value;
        });

        expect(curValue.value).toBe(0);
        expect(oldValue.value).toBe(undefined);
        count.value++;
        expect(curValue.value).toBe(1);
        expect(oldValue.value).toBe(0);
    });

    it('should compute lazily', () =>
    {
        const value = reactive<{ foo?: number }>({});
        const getter = vi.fn(() => value.foo);
        const cValue = computed(getter);

        // lazy
        expect(getter).not.toHaveBeenCalled();

        expect(cValue.value).toBe(undefined);
        expect(getter).toHaveBeenCalledTimes(1);

        // should not compute again
        cValue.value;
        expect(getter).toHaveBeenCalledTimes(1);

        // should not compute until needed
        value.foo = 1;
        expect(getter).toHaveBeenCalledTimes(1);

        // now it should compute
        expect(cValue.value).toBe(1);
        expect(getter).toHaveBeenCalledTimes(2);

        // should not compute again
        cValue.value;
        expect(getter).toHaveBeenCalledTimes(2);
    });

    it('should trigger effect', () =>
    {
        const value = reactive<{ foo?: number }>({});
        const cValue = computed(() => value.foo);
        let dummy;

        effect(() =>
        {
            dummy = cValue.value;
        });
        expect(dummy).toBe(undefined);
        value.foo = 1;
        expect(dummy).toBe(1);
    });

    it('should work when chained', () =>
    {
        const value = reactive({ foo: 0 });
        const c1 = computed(() => value.foo);
        const c2 = computed(() => c1.value + 1);

        expect(c2.value).toBe(1);
        expect(c1.value).toBe(0);
        value.foo++;
        expect(c2.value).toBe(2);
        expect(c1.value).toBe(1);
    });

    it('should trigger effect when chained', () =>
    {
        const value = reactive({ foo: 0 });
        const getter1 = vi.fn(() => value.foo);
        const getter2 = vi.fn(() =>
            c1.value + 1);
        const c1 = computed(getter1);
        const c2 = computed(getter2);

        let dummy;

        effect(() =>
        {
            dummy = c2.value;
        });
        expect(dummy).toBe(1);
        expect(getter1).toHaveBeenCalledTimes(1);
        expect(getter2).toHaveBeenCalledTimes(1);
        value.foo++;
        expect(dummy).toBe(2);
        // should not result in duplicate calls
        expect(getter1).toHaveBeenCalledTimes(2);
        expect(getter2).toHaveBeenCalledTimes(2);
    });

    it('should trigger effect when chained (mixed invocations)', () =>
    {
        const value = reactive({ foo: 0 });
        const getter1 = vi.fn(() => value.foo);
        const getter2 = vi.fn(() =>
            c1.value + 1);
        const c1 = computed(getter1);
        const c2 = computed(getter2);

        let dummy;

        effect(() =>
        {
            dummy = c1.value + c2.value;
        });
        expect(dummy).toBe(1);

        expect(getter1).toHaveBeenCalledTimes(1);
        expect(getter2).toHaveBeenCalledTimes(1);
        value.foo++;
        expect(dummy).toBe(3);
        // should not result in duplicate calls
        expect(getter1).toHaveBeenCalledTimes(2);
        expect(getter2).toHaveBeenCalledTimes(2);
    });

    // #5720
    it('should invalidate before non-computed effects', () =>
    {
        const plusOneValues: number[] = [];
        const n = ref(0);
        const plusOne = computed(() => n.value + 1);

        effect(() =>
        {
            n.value;
            plusOneValues.push(plusOne.value);
        });
        // access plusOne, causing it to be non-dirty
        plusOne.value;
        // mutate n
        n.value++;
        // on the 2nd run, plusOne.value should have already updated.
        expect(plusOneValues).toMatchObject([1, 2]);
    });

    // https://github.com/vuejs/core/pull/5912#issuecomment-1497596875
    it('should query deps dirty sequentially', () =>
    {
        const cSpy = vi.fn();

        const a = ref({
            v: 1,
        });
        const b = computed(() =>
            a.value);
        const c = computed(() =>
        {
            cSpy();

            return b.value?.v;
        });
        const d = computed(() =>
        {
            if (b.value)
            {
                return c.value;
            }

            return 0;
        });

        d.value;
        a.value!.v = 2;
        a.value = null as any;
        d.value;
        expect(cSpy).toHaveBeenCalledTimes(2); // 采用了失效子节点的方式，此处结果不再是1，而为2。
    });

    // https://github.com/vuejs/core/pull/5912#issuecomment-1738257692
    it('chained computed dirty reallocation after querying dirty', () =>
    {
        let _msg: string | undefined;

        const items = ref<number[]>();
        const isLoaded = computed(() =>
            !!items.value);
        const msg = computed(() =>
        {
            if (isLoaded.value)
            {
                return 'The items are loaded';
            }

            return 'The items are not loaded';
        });

        effect(() =>
        {
            _msg = msg.value;
        });

        items.value = [1, 2, 3];
        items.value = [1, 2, 3];
        items.value = undefined as any;

        expect(_msg).toBe('The items are not loaded');
    });

    it('chained computed dirty reallocation after trigger computed getter', () =>
    {
        let _msg: string | undefined;

        const items = ref<number[]>();
        const isLoaded = computed(() =>
            !!items.value);
        const msg = computed(() =>
        {
            if (isLoaded.value)
            {
                return 'The items are loaded';
            }

            return 'The items are not loaded';
        });

        msg.value; // <- 触发 computed 求值（读取即副作用，中间值无需保存）
        items.value = [1, 2, 3];
        isLoaded.value; // <- trigger computed getter
        msg.value;
        items.value = undefined as any;
        _msg = msg.value;

        expect(_msg).toBe('The items are not loaded');
    });

    // https://github.com/vuejs/core/pull/5912#issuecomment-1739159832
    it('deps order should be consistent with the last time get value', () =>
    {
        const cSpy = vi.fn();

        const a = ref(0) as RefReactivity;
        const b = computed(() =>
            a.value % 3 !== 0) as ComputedReactivity;
        const c = computed(() =>
        {
            cSpy();
            if (a.value % 3 === 2)
            {
                return 'expensive';
            }

            return 'cheap';
        }) as ComputedReactivity;
        const d = computed(() =>
            a.value % 3 === 2) as ComputedReactivity;
        const e = computed(() =>
        {
            if (b.value)
            {
                if (d.value)
                {
                    return 'Avoiding expensive calculation';
                }
            }

            return c.value;
        }) as ComputedReactivity;

        e.value;
        a.value++;
        e.value;

        expect(a._parents.size === 3).toBe(true);
        expect(a._parents.has(b)).toBe(true);
        expect(a._parents.has(c)).toBe(true);
        expect(a._parents.has(d)).toBe(true);
        expect(b._parents.has(e)).toBe(true);
        expect(c._parents.has(e)).toBe(true);
        expect(d._parents.has(e)).toBe(true);

        expect(cSpy).toHaveBeenCalledTimes(2);

        a.value++;
        e.value;

        expect(cSpy).toHaveBeenCalledTimes(2);
    });

    it('should trigger by the second computed that maybe dirty', () =>
    {
        const cSpy = vi.fn();

        const src1 = ref(0);
        const src2 = ref(0);
        const c1 = computed(() => src1.value);
        const c2 = computed(() => (src1.value % 2) + src2.value);
        const c3 = computed(() =>
        {
            cSpy();
            c1.value;
            c2.value;
        });

        c3.value;
        src1.value = 2;
        c3.value;
        expect(cSpy).toHaveBeenCalledTimes(2);
        src2.value = 1;
        c3.value;
        expect(cSpy).toHaveBeenCalledTimes(3);
    });

    it('should trigger the second effect', () =>
    {
        const fnSpy = vi.fn();
        const v = ref(1);
        const c = computed(() => v.value);

        effect(() =>
        {
            c.value;
        });
        effect(() =>
        {
            c.value;
            fnSpy();
        });

        expect(fnSpy).toBeCalledTimes(1);
        v.value = 2;
        expect(fnSpy).toBeCalledTimes(2);
    });

    it('should chained recursive effects clear dirty after trigger', () =>
    {
        const v = ref(1);
        const c1 = computed(() => v.value) as Computed;
        const c2 = computed(() => c1.value) as Computed;

        c2.value;
        expect(c1['_isDirty']).toBeFalsy();
        expect(c2['_isDirty']).toBeFalsy();
    });

    it('should chained computeds dirtyLevel update with first computed effect', () =>
    {
        const v = ref(0);
        const c1 = computed(() =>
        {
            if (v.value === 0)
            {
                v.value = 1;
            }

            return v.value;
        });
        const c2 = computed(() => c1.value);
        const c3 = computed(() => c2.value);

        c3.value;
    });

    it('should work when chained(ref+computed)', () =>
    {
        const v = ref(0);
        const c1 = computed(() =>
        {
            if (v.value === 0)
            {
                v.value = 1;
            }

            return 'foo';
        });
        const c2 = computed(() => v.value + c1.value);

        expect(c2.value).toBe('0foo');
        expect(c2.value).toBe('1foo');
    });

    it('should trigger effect even computed already dirty', () =>
    {
        const fnSpy = vi.fn();
        const v = ref(0);
        const c1 = computed(() =>
        {
            if (v.value === 0)
            {
                v.value = 1;
            }

            return 'foo';
        });
        const c2 = computed(() => v.value + c1.value);

        effect(() =>
        {
            fnSpy(c2.value);
        });
        expect(fnSpy).toBeCalledTimes(1);
        expect(fnSpy.mock.calls).toMatchObject([['0foo']]);
        expect(v.value).toBe(1);
        v.value = 2;
        expect(fnSpy).toBeCalledTimes(2);
        expect(fnSpy.mock.calls).toMatchObject([['0foo'], ['2foo']]);
        expect(v.value).toBe(2);
    });

    test('should not trigger if value did not change', () =>
    {
        const src = ref(0);
        const c = computed(() => src.value % 2);
        const spy = vi.fn();

        effect(() =>
        {
            spy(c.value);
        });
        expect(spy).toHaveBeenCalledTimes(1);
        src.value = 2;

        // should not trigger
        expect(spy).toHaveBeenCalledTimes(1);

        src.value = 3;
        src.value = 5;
        // should trigger because latest value changes
        expect(spy).toHaveBeenCalledTimes(2);
    });

    test('chained computed trigger', () =>
    {
        const effectSpy = vi.fn();
        const c1Spy = vi.fn();
        const c2Spy = vi.fn();

        const src = ref(0);
        const c1 = computed(() =>
        {
            c1Spy();

            return src.value % 2;
        });
        const c2 = computed(() =>
        {
            c2Spy();

            return c1.value + 1;
        });

        effect(() =>
        {
            effectSpy(c2.value);
        });

        expect(c1Spy).toHaveBeenCalledTimes(1);
        expect(c2Spy).toHaveBeenCalledTimes(1);
        expect(effectSpy).toHaveBeenCalledTimes(1);

        src.value = 1;
        expect(c1Spy).toHaveBeenCalledTimes(2);
        expect(c2Spy).toHaveBeenCalledTimes(2);
        expect(effectSpy).toHaveBeenCalledTimes(2);
    });

    it('should be recomputed without being affected by side effects', () =>
    {
        const v = ref(0);
        const c1 = computed(() =>
        {
            v.value = 1;

            return 0;
        });
        const c2 = computed(() =>
            `${v.value},${c1.value}`);

        expect(c2.value).toBe('0,0');
        v.value = 1;
        expect(c2.value).toBe('1,0');
    });

    test('chained computed avoid re-compute', () =>
    {
        const effectSpy = vi.fn();
        const c1Spy = vi.fn();
        const c2Spy = vi.fn();

        const src = ref(0);
        const c1 = computed(() =>
        {
            c1Spy();

            return src.value % 2;
        });
        const c2 = computed(() =>
        {
            c2Spy();

            return c1.value + 1;
        });

        effect(() =>
        {
            effectSpy(c2.value);
        });

        expect(effectSpy).toHaveBeenCalledTimes(1);
        src.value = 2;
        src.value = 4;
        src.value = 6;
        expect(c1Spy).toHaveBeenCalledTimes(4);
        // c2 should not have to re-compute because c1 did not change.
        expect(c2Spy).toHaveBeenCalledTimes(1);
        // effect should not trigger because c2 did not change.
        expect(effectSpy).toHaveBeenCalledTimes(1);
    });

    test('chained computed value invalidation', () =>
    {
        const effectSpy = vi.fn();
        const c1Spy = vi.fn();
        const c2Spy = vi.fn();

        const src = ref(0);
        const c1 = computed(() =>
        {
            c1Spy();

            return src.value % 2;
        });
        const c2 = computed(() =>
        {
            c2Spy();

            return c1.value + 1;
        });

        effect(() =>
        {
            effectSpy(c2.value);
        });

        expect(effectSpy).toHaveBeenCalledTimes(1);
        expect(effectSpy).toHaveBeenCalledWith(1);
        expect(c2.value).toBe(1);

        expect(c1Spy).toHaveBeenCalledTimes(1);
        expect(c2Spy).toHaveBeenCalledTimes(1);

        src.value = 1;
        // value should be available sync
        expect(c2.value).toBe(2);
        expect(c2Spy).toHaveBeenCalledTimes(2);
    });

    test('sync access of invalidated chained computed should not prevent final effect from running', () =>
    {
        const effectSpy = vi.fn();
        const c1Spy = vi.fn();
        const c2Spy = vi.fn();

        const src = ref(0);
        const c1 = computed(() =>
        {
            c1Spy();

            return src.value % 2;
        });
        const c2 = computed(() =>
        {
            c2Spy();

            return c1.value + 1;
        });

        effect(() =>
        {
            effectSpy(c2.value);
        });
        expect(effectSpy).toHaveBeenCalledTimes(1);

        src.value = 1;
        // sync access c2
        c2.value;
        expect(effectSpy).toHaveBeenCalledTimes(2);
    });

    it('computed should force track in untracked zone', () =>
    {
        const n = ref(0);
        const spy1 = vi.fn();
        const spy2 = vi.fn();

        let c: Computed;

        effect(() =>
        {
            spy1();
            noTrack(() =>
            {
                n.value;
                c = computed(() => n.value + 1) as Computed;
                // access computed now to force refresh
                c.value;
                effect(() => spy2(c.value));
                n.value;
            });
        });

        expect(spy1).toHaveBeenCalledTimes(1);
        expect(spy2).toHaveBeenCalledTimes(1);

        n.value++;
        // outer effect should not trigger
        expect(spy1).toHaveBeenCalledTimes(1);
        // inner effect should trigger
        expect(spy2).toHaveBeenCalledTimes(2);
    });

    // not recommended behavior, but needed for backwards compatibility
    // used in VueUse asyncComputed
    it('computed side effect should be able trigger', () =>
    {
        const a = ref(false);
        const b = ref(false);
        const c = computed(() =>
        {
            a.value = true;

            return b.value;
        });

        effect(() =>
        {
            if (a.value)
            {
                b.value = true;
            }
        });
        expect(b.value).toBe(false);
        // accessing c triggers change
        c.value;
        expect(b.value).toBe(true);
        expect(c.value).toBe(true);
    });

    it('chained computed should work when accessed before having subs', () =>
    {
        const n = ref(0);
        const c = computed(() => n.value);
        const d = computed(() => c.value + 1);
        const spy = vi.fn();

        // access
        d.value;

        let dummy;

        effect(() =>
        {
            spy();
            dummy = d.value;
        });
        expect(spy).toHaveBeenCalledTimes(1);
        expect(dummy).toBe(1);

        n.value++;
        expect(spy).toHaveBeenCalledTimes(2);
        expect(dummy).toBe(2);
    });

    it('should be recomputed without being affected by side effects', () =>
    {
        const v = ref(0);
        const c1 = computed(() =>
        {
            v.value = 1;

            return 0;
        });
        const c2 = computed(() =>
            `${v.value},${c1.value}`);

        expect(c2.value).toBe('0,0');
        v.value = 1;
        expect(c2.value).toBe('1,0');
    });

    test('computed should remain live after losing all subscribers', () =>
    {
        const state = reactive({ a: 1 });
        const p = computed(() => state.a + 1);
        const e = effect(() => p.value);

        e.pause();

        expect(p.value).toBe(2);
        state.a++;
        expect(p.value).toBe(3);
    });

    // #11995
    test('computed dep cleanup should not cause property dep to be deleted', () =>
    {
        const toggle = ref(true);
        const state = reactive({ a: 1 });
        const p = computed(() =>
            (toggle.value ? state.a : 111));
        const pp = computed(() => state.a);

        effect(() => p.value);

        expect(pp.value).toBe(1);
        toggle.value = false;
        state.a++;
        expect(pp.value).toBe(2);
    });

    // #12020
    test('computed value updates correctly after dep cleanup', () =>
    {
        const obj = reactive({ foo: 1, flag: 1 });
        const c1 = computed(() => obj.foo);

        let foo;

        effect(() =>
        {
            foo = obj.flag ? (obj.foo, c1.value) : 0;
        });
        expect(foo).toBe(1);

        obj.flag = 0;
        expect(foo).toBe(0);

        obj.foo = 2;
        obj.flag = 1;
        expect(foo).toBe(2);
    });

    // #11928
    // issue #508：原判据是**绝对毫秒**（`elapsed < 300`，更早是 100ms），它测的是「机器忙不忙」，
    // 不是「实现有没有指数级回归」：同一份代码单跑该文件 ~34ms、全量并行 ~110ms、
    // CPU 被争抢时可到 400ms 以上（issue #508 实测 388ms），于是仓库里**新增任意一个测试文件**
    // 都可能改变并行调度，让这条断言与被测改动无关地变红。
    //
    // 现在的主判据是**相对增长**、且与负载完全无关：1000 层与 500 层在「根变更传播」期间的
    // computed **求值次数比**。指数级回归的实质就是求值次数随层数指数膨胀，求值次数是确定性整数，
    // 不随机器快慢/并行 worker 数量变化（实测两档都是 12 次/层，比值恰好 2.0）。
    // 耗时比保留为**次级判据**，但只在测量干净时（1000 层最小耗时 < 200ms）才断言：
    // 机器被严重抢占时，耗时比反映的是调度与 GC 停顿（实测 5 轮全部 319～373ms，
    // 500 层却只要 9～43ms，比值 8.3～41），那不是实现复杂度，不该判红。
    test('should not lead to exponential perf cost with deeply chained computed', () =>
    {
        /** 链上节点：4 个属性都只需可读的 `.value`（ref 与 computed 都满足） */
        interface ChainLayer
        {
            prop1: { value: number }
            prop2: { value: number }
            prop3: { value: number }
            prop4: { value: number }
        }

        /**
         * 建 `layers` 层 computed 链：每层 4 个 computed 挂在上一层 4 个属性上，
         * 并各挂一条 effect 订阅（与上游 Vue #11928 用例结构一致）。
         */
        function createChain(layers: number)
        {
            const start = {
                prop1: ref(1),
                prop2: ref(2),
                prop3: ref(3),
                prop4: ref(4),
            };

            let layer: ChainLayer = start;

            for (let i = layers; i > 0; i--)
            {
                const m = layer;
                const s: ChainLayer = {
                    prop1: computed(() => m.prop2.value),
                    prop2: computed(() => m.prop1.value - m.prop3.value),
                    prop3: computed(() => m.prop2.value + m.prop4.value),
                    prop4: computed(() => m.prop3.value),
                };

                effect(() => s.prop1.value);
                effect(() => s.prop2.value);
                effect(() => s.prop3.value);
                effect(() => s.prop4.value);

                s.prop1.value;
                s.prop2.value;
                s.prop3.value;
                s.prop4.value;

                layer = s;
            }

            return { start, end: layer };
        }

        /** 写根 ref：依次写入 base、base-1、base-2、base-3（写相同值不会触发传播） */
        function mutateRoots(start: ChainLayer, base: number)
        {
            start.prop1.value = base;
            start.prop2.value = base - 1;
            start.prop3.value = base - 2;
            start.prop4.value = base - 3;
        }

        const BASE_LAYERS = 500;
        const LAYERS = 1000;
        // 5 轮取比值最小值：被操作系统抢占的轮次会拖慢测量，多轮保证至少有一轮是干净的
        const ROUNDS = 5;
        // 线性实现的耗时比 ≈ 2（1000 层是 500 层的 2 倍工作量），实测 1.6～2.5；
        // 阈值 8 留 3 倍以上噪声余量，而指数级回归会到几十以上，仍然抓得住。
        const MAX_TIME_RATIO = 8;
        // 求值次数与 CPU 负载完全无关：实测 500 层 6002 次、1000 层 12000 次，比值恰好 2.0；
        // 阈值 3 允许常数因子变化，但拦下平方级及以上的求值次数增长。
        const MAX_EVAL_RATIO = 3;
        // 耗时判据只在「干净测量」时生效：1000 层最小耗时超过它，说明测量被调度/GC 主导，
        // 此时任何耗时比都不再反映实现复杂度，跳过这条、由求值次数判据守门。
        const CLEAN_MEASURE_LIMIT = 200;

        const baseChain = createChain(BASE_LAYERS);
        const chain = createChain(LAYERS);
        const cases = [baseChain, chain];

        // JIT 预热：每档先变更一次（不计入测量），让传播路径先完成编译
        for (const c of cases)
        {
            mutateRoots(c.start, 8);
        }

        // timings[0] / evalCounts[0] 对应 500 层，[1] 对应 1000 层
        const timings: number[][] = [[], []];
        const evalCounts: number[][] = [[], []];

        for (let round = 0; round < ROUNDS; round++)
        {
            // 交替写 4 与 8 两组根值，保证每一轮都真正触发传播
            const base = round % 2 === 0 ? 4 : 8;

            for (let i = 0; i < cases.length; i++)
            {
                resetComputedEvalCount();
                const startAt = performance.now();

                mutateRoots(cases[i].start, base);
                const elapsed = performance.now() - startAt;

                timings[i].push(elapsed);
                evalCounts[i].push(getComputedEvalCount());
            }
        }

        // 判据一（确定性）：computed 求值次数随层数线性增长，与机器负载无关
        const evalRatio = evalCounts[1][0] / evalCounts[0][0];

        expect(
            evalRatio,
            `computed 求值次数比 ${LAYERS}:${BASE_LAYERS} = ${evalRatio.toFixed(2)}（阈值 ${MAX_EVAL_RATIO}，`
            + `应 ≈ 2；${BASE_LAYERS} 层 ${evalCounts[0][0]} 次、${LAYERS} 层 ${evalCounts[1][0]} 次）`,
        ).toBeLessThanOrEqual(MAX_EVAL_RATIO);

        // 判据二（相对耗时，次级）：每轮相邻测量得到一对耗时，取 5 轮比值的最小值。
        // 只有在「1000 层的最小耗时仍是干净量级」时才断言——否则这次测量测的是机器忙不忙。
        const min1000 = Math.min(...timings[1]);
        const timeRatios = timings[1].map((elapsed, i) => elapsed / timings[0][i]);
        const timeRatio = Math.min(...timeRatios);
        const format = (ms: number) => `${ms.toFixed(2)}ms`;

        if (min1000 <= CLEAN_MEASURE_LIMIT)
        {
            expect(
                timeRatio,
                `传播耗时比 ${LAYERS}:${BASE_LAYERS} = ${timeRatio.toFixed(2)}（阈值 ${MAX_TIME_RATIO}，应 ≈ 2；`
                + `${BASE_LAYERS} 层 ${timings[0].map(format).join('/')}，${LAYERS} 层 ${timings[1].map(format).join('/')}）`,
            ).toBeLessThanOrEqual(MAX_TIME_RATIO);
        }

        // 数值正确性：最后一轮写入的是 4、3、2、1，1000 层链末端应得到与原用例相同的值
        expect([
            chain.end.prop1.value,
            chain.end.prop2.value,
            chain.end.prop3.value,
            chain.end.prop4.value,
        ]).toMatchObject([-2, -4, 2, 3]);
    });

    test('performance when removing dependencies from deeply nested computeds', () =>
    {
        const base = ref(1);
        const trigger = ref(true);
        const computeds: Computed<number>[] = [];

        const LAYERS = 30;

        for (let i = 0; i < LAYERS; i++)
        {
            const earlier = [...computeds];

            computeds.push(
                computed(() =>
                    base.value + earlier.reduce((sum, c) => sum + c.value, 0)) as Computed,
            );
        }

        const tail = computed(() =>
            (trigger.value ? computeds[computeds.length - 1].value : 0),
        );

        const t0 = performance.now();

        expect(tail.value).toBe(2 ** (LAYERS - 1));
        const t1 = performance.now();

        expect(t1 - t0).toBeLessThan(process.env.CI ? 100 : 30);

        trigger.value = false;
        expect(tail.value).toBe(0);
        const t2 = performance.now();

        expect(t2 - t1).toBeLessThan(process.env.CI ? 100 : 30);
    });
});

describe('响应式/computed 求值计数（调试 API）', () =>
{
    it('求值时递增，缓存读取不递增', () =>
    {
        resetComputedEvalCount();

        const value = reactive<{ foo?: number }>({ foo: 1 });
        const c = computed(() => value.foo);

        expect(getComputedEvalCount()).toBe(0);
        expect(c.value).toBe(1);          // 首次求值
        expect(getComputedEvalCount()).toBe(1);
        expect(c.value).toBe(1);          // 缓存命中
        expect(getComputedEvalCount()).toBe(1);

        value.foo = 2;                    // 失效
        expect(c.value).toBe(2);          // 重新求值
        expect(getComputedEvalCount()).toBe(2);
    });

    it('should reset eval count to zero', () =>
    {
        const value = reactive({ foo: 1 });
        const c = computed(() => value.foo);

        void c.value;                     // 触发一次求值

        resetComputedEvalCount();
        expect(getComputedEvalCount()).toBe(0);
    });

    it('不被读取的 computed 失效不产生求值（惰性）', () =>
    {
        resetComputedEvalCount();

        const value = reactive({ foo: 1 });

        computed(() => value.foo);        // 从不读取

        value.foo = 2;

        expect(getComputedEvalCount()).toBe(0);
    });
});

describe('响应式/全局变更计数（按需呈现脏标记）', () =>
{
    it('值变化递增，同值写入不递增', () =>
    {
        const value = reactive({ foo: 1 });
        const c = computed(() => value.foo);

        void c.value;                        // 建立消费者（无消费者的属性写入不产生通知）
        value.foo = 2;
        const after = getMutationCount();

        value.foo = 2;   // 同值不触发

        expect(getMutationCount()).toBe(after);
    });

    it('markMutation 显式递增', () =>
    {
        const before = getMutationCount();

        markMutation();

        expect(getMutationCount()).toBe(before + 1);
    });

    it('noMutationCount 期间挂起计数', () =>
    {
        const value = reactive({ foo: 1 });
        const c = computed(() => value.foo);

        void c.value;                        // 建立消费者
        const before = getMutationCount();

        noMutationCount(() =>
        {
            value.foo = 2;
        });
        expect(getMutationCount()).toBe(before);

        value.foo = 3;
        expect(getMutationCount()).toBeGreaterThan(before);
    });

    it('noMutationCount 内抛异常后计数必须恢复（异常安全回归）', () =>
    {
        // 背景：runSubmit 把整段 GPU 编码包在 noMutationCount 内，
        // 若无 try/finally，一次异常会让计数永久关闭 → 版本戳不再变化
        // → webgpu.submit 永远跳过提交 → 画面永久冻结且不报错。
        const value = reactive({ foo: 1 });
        const c = computed(() => value.foo);

        void c.value;                        // 建立消费者
        const before = getMutationCount();

        expect(() => noMutationCount(() =>
        {
            value.foo = 2;
            throw new Error('GPU 编码失败');
        })).toThrow('GPU 编码失败');

        // 异常后守卫必须已恢复：后续数据变化仍能推高计数
        value.foo = 3;
        expect(getMutationCount()).toBeGreaterThan(before);
    });
});

describe('响应式/devtools 计算图快照', () =>
{
    it('输出节点求值次数与消费者数', () =>
    {
        const base = reactive({ foo: 1 });
        const mid = computed(() => base.foo * 2);
        const top = computed(() => mid.value + 1);

        expect(top.value).toBe(3);   // 首次求值
        expect(top.value).toBe(3);   // 缓存

        const stats = computedGraphStats([top, mid]);

        expect(stats).toContain('computed graph:');
        expect(stats).toContain('evals=1');          // 缓存命中，各只求值一次
        expect(stats).toContain('consumers=1');      // mid 有 1 个下游（top）
        expect(stats).toContain('consumers=0');      // top 无下游

        base.foo = 2;
        expect(top.value).toBe(5);
        const stats2 = computedGraphStats([top, mid]);

        expect(stats2).toContain('evals=2');        // 失效后各重算一次
    });
});
