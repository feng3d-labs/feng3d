import { computed, ref } from 'vue';
import { useI18n } from '../composables/useI18n';
import {
    EXAMPLES_BASE_STORAGE_KEY,
    buildExampleUrl,
    emptyExamplesManifest,
    filterExamplesManifest,
    loadExamplesManifest,
    resolveExamplesBase,
} from '../../examples/examplesManifest';
import type { ExampleItem, ExamplesManifest } from '../../examples/examplesManifest';

/**
 * 示例浏览面板的逻辑（视图在 `ExamplesView.vue`）。
 *
 * 职责很窄：解析 base → 拉清单 → 过滤 → 给出可点链接。所有容易出错的规则
 * （清单格式、URL 拼装、base 优先级）都在 `src/examples/examplesManifest.ts` 里，
 * 这里只做 Vue 侧的装载与状态。
 */

/**
 * 读已持久化的 base。
 *
 * 隐私模式下 `localStorage` 可能不可写甚至不可读，读失败按「没配置」处理，
 * 不让一次异常把整个面板打挂。
 *
 * @returns 已持久化的 base；没有时返回 `null`
 */
function readStoredBase(): string | null
{
    try
    {
        return localStorage.getItem(EXAMPLES_BASE_STORAGE_KEY);
    }
    catch
    {
        return null;
    }
}

/**
 * 持久化 base（本次仍生效；写入失败只是下次打开不保留）。
 *
 * @param value 示例 base URL
 */
function writeStoredBase(value: string): void
{
    try
    {
        localStorage.setItem(EXAMPLES_BASE_STORAGE_KEY, value);
    }
    catch
    {
        // 存储不可用时忽略：当前会话内的 base 已经写在 ref 上
    }
}

/**
 * 创建示例浏览面板的状态与动作。
 *
 * @returns 模板需要的状态与动作
 */
export function useExamplesBrowser()
{
    const { t } = useI18n();

    const base = ref(resolveExamplesBase({
        search: window.location.search,
        pathname: window.location.pathname,
        stored: readStoredBase(),
    }));
    const baseDraft = ref(base.value);
    const manifest = ref<ExamplesManifest>(emptyExamplesManifest());
    const query = ref('');
    const loading = ref(false);
    const error = ref('');

    /** 当前关键字下可见的清单 */
    const filtered = computed(() => filterExamplesManifest(manifest.value, query.value));

    /** 清单总条目数（用来区分「清单为空」与「过滤无结果」） */
    const total = computed(() => manifest.value.categories.reduce((sum, category) => sum + category.items.length, 0));

    /** 过滤后是否还有可显示条目 */
    const hasItems = computed(() => filtered.value.categories.some((category) => category.items.length > 0));

    /**
     * 某条示例的完整链接。
     *
     * @param item 示例条目
     * @returns 可直接作为 `href` 的链接
     */
    function urlOf(item: ExampleItem): string
    {
        return buildExampleUrl(base.value, item.path);
    }

    /**
     * 按当前 base 重新拉清单。
     */
    async function load(): Promise<void>
    {
        loading.value = true;
        error.value = '';

        try
        {
            manifest.value = await loadExamplesManifest(base.value);
        }
        catch (err)
        {
            manifest.value = emptyExamplesManifest();
            error.value = err instanceof Error ? err.message : String(err);
        }
        finally
        {
            loading.value = false;
        }
    }

    /**
     * 应用输入框里的 base（持久化后立即重载清单）。
     */
    function applyBase(): void
    {
        const next = baseDraft.value.trim();
        if (!next) return;

        base.value = next;
        writeStoredBase(next);
        void load();
    }

    return {
        t,
        base,
        baseDraft,
        manifest,
        query,
        loading,
        error,
        filtered,
        total,
        hasItems,
        urlOf,
        load,
        applyBase,
    };
}
