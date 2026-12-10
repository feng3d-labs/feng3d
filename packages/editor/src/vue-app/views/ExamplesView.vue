<template>
  <div class="examples-view">
    <!-- 工具栏：搜索 + 刷新 -->
    <div class="examples-toolbar">
      <el-input v-model="query" size="small" clearable :placeholder="t('examples.searchPlaceholder')"
        class="examples-search">
        <template #prefix>
          <Icon icon="mdi:magnify" :size="14" />
        </template>
      </el-input>
      <el-button size="small" text :loading="loading" :title="t('examples.refresh')" @click="load">
        <Icon icon="mdi:refresh" :size="14" style="margin-right: 4px" />
        {{ t('examples.refresh') }}
      </el-button>
    </div>

    <!-- base URL：部署形态自动推导；本地开发 / 分享链接可覆盖 -->
    <div class="examples-base">
      <el-input v-model="baseDraft" size="small" :placeholder="t('examples.basePlaceholder')"
        @keyup.enter="applyBase" />
      <el-button size="small" text @click="applyBase">{{ t('examples.apply') }}</el-button>
    </div>

    <!-- 错误优先显示：清单加载失败时不要拿空列表冒充「没有示例」 -->
    <div v-if="error" class="examples-error">
      <el-alert type="error" :title="error" :closable="false" show-icon />
    </div>

    <div v-else-if="loading && counts.total === 0" class="examples-note">{{ t('examples.loading') }}</div>

    <div v-else-if="counts.total === 0" class="examples-note">{{ t('examples.empty') }}</div>

    <div v-else-if="!hasItems" class="examples-note">{{ t('examples.noMatch') }}</div>

    <div v-else class="examples-list">
      <div class="examples-summary">
        {{ counts.filtering
          ? t('examples.filtered', { visible: counts.visible, total: counts.total })
          : t('examples.total', { count: counts.total }) }}
        <span class="examples-hint">{{ t('examples.openHint') }}</span>
      </div>

      <section v-for="category in filtered.categories" :key="category.name" class="examples-category"
        v-show="category.items.length > 0">
        <h3 class="examples-category-title">
          {{ category.name }}
          <span class="examples-count">{{ category.items.length }}</span>
        </h3>
        <div class="examples-items">
          <a v-for="item in category.items" :key="item.path" class="examples-item" :href="urlOf(item)"
            target="_blank" rel="noopener noreferrer" :title="urlOf(item)">
            <span class="examples-item-name">{{ item.name }}</span>
            <span class="examples-item-path">{{ item.path }}</span>
          </a>
        </div>
      </section>
    </div>
  </div>
</template>

<script setup lang="ts">
import Icon from '../components/Icon.vue';
import { useExamplesBrowser } from './ExamplesView';

const { t, query, loading, error, filtered, counts, hasItems, baseDraft, urlOf, load, applyBase } = useExamplesBrowser();

// 挂载即加载：面板由插槽驱动，卸载/重挂都会走到这里（与其它面板一致）
void load();
</script>

<style scoped>
.examples-view {
  display: flex;
  flex-direction: column;
  height: 100%;
  padding: 8px;
  gap: 8px;
  overflow: hidden;
  color: var(--foreground, #cccccc);
}

.examples-toolbar {
  display: flex;
  align-items: center;
  gap: 8px;
}

.examples-search {
  flex: 1;
}

.examples-base {
  display: flex;
  align-items: center;
  gap: 8px;
}

.examples-error,
.examples-note {
  padding: 8px;
  color: var(--descriptionForeground, #9d9d9d);
}

.examples-list {
  flex: 1;
  overflow: auto;
}

.examples-summary {
  padding: 4px 2px;
  font-size: 12px;
  color: var(--descriptionForeground, #9d9d9d);
}

.examples-hint {
  margin-left: 8px;
}

.examples-category {
  margin-bottom: 12px;
}

.examples-category-title {
  margin: 8px 0 6px;
  font-size: 13px;
  font-weight: 600;
  color: var(--foreground, #cccccc);
}

.examples-count {
  margin-left: 6px;
  font-size: 11px;
  font-weight: normal;
  color: var(--descriptionForeground, #9d9d9d);
}

.examples-items {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(220px, 1fr));
  gap: 4px;
}

.examples-item {
  display: flex;
  flex-direction: column;
  padding: 6px 8px;
  border: 1px solid var(--editorWidgetBorder, #333333);
  border-radius: 4px;
  text-decoration: none;
  color: var(--textLinkForeground, #3794ff);
  overflow: hidden;
}

.examples-item:hover {
  background: var(--listHoverBackground, #2a2d2e);
}

.examples-item-name {
  font-size: 13px;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.examples-item-path {
  font-size: 11px;
  color: var(--descriptionForeground, #9d9d9d);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
</style>
