<template>
  <div class="virtual-mesh-view" data-testid="vm-panel">
    <div class="vm-section vm-toolbar">
      <span class="vm-title">{{ t('virtualMesh.title') }}</span>
      <div class="vm-row">
        <el-input
          v-model="assetUrlDraft"
          size="small"
          class="vm-asset-input"
          data-testid="vm-asset-url"
          :placeholder="t('virtualMesh.assetPlaceholder')"
          @keyup.enter="loadAssetFromDraft()"
        />
        <el-button size="small" type="primary" :loading="isLoading" data-testid="vm-load" @click="loadAssetFromDraft()">
          {{ t('virtualMesh.load') }}
        </el-button>
        <el-button size="small" data-testid="vm-reload" @click="reload()">{{ t('virtualMesh.reload') }}</el-button>
        <label class="vm-file-label">
          <input
            type="file"
            accept=".vgm,.vgc"
            class="vm-file-input"
            data-testid="vm-file-input"
            @change="onLocalFileSelected"
          />
        </label>
        <el-button
          size="small"
          type="warning"
          :disabled="!hostAvailable"
          data-testid="vm-import-project"
          @click="importCurrentToProject()"
        >
          导入到项目
        </el-button>
      </div>
      <div class="vm-row vm-project-row">
        <img v-if="thumbnailDataUrl" :src="thumbnailDataUrl" class="vm-thumb" data-testid="vm-thumb" alt="资产缩略图" />
        <div class="vm-project-info">
          <span class="vm-label" data-testid="vm-host-status">
            {{ hostAvailable ? '宿主项目：Assets/virtual-mesh 可写（Range 206）' : '无宿主：仅本地预览（导入到项目不可用）' }}
          </span>
          <span v-if="resolvedReference" class="vm-resolved" data-testid="vm-resolved-ref">引用解析：{{ resolvedReference }}</span>
          <span v-if="projectAssets.length > 0" class="vm-project-select-row">
            <el-select
              model-value=""
              size="small"
              placeholder="项目资产（Assets/virtual-mesh）"
              class="vm-grow"
              data-testid="vm-project-asset-select"
              @change="onSelectProjectAsset"
            >
              <el-option
                v-for="entry in projectAssets"
                :key="entry.descriptorPath"
                :label="`${entry.asset.name ?? entry.descriptorPath}（${entry.source === 'descriptor' ? '描述' : '原始'}）`"
                :value="entry.descriptorPath"
              />
            </el-select>
          </span>
        </div>
      </div>
      <div v-if="assetOptions.length > 0" class="vm-row">
        <span class="vm-label">{{ t('virtualMesh.availableAssets') }}</span>
        <el-select
          :model-value="assetUrlDraft"
          size="small"
          class="vm-grow"
          data-testid="vm-asset-select"
          @change="onSelectAssetOption"
        >
          <el-option v-for="item in assetOptions" :key="item" :label="item" :value="item" />
        </el-select>
      </div>
    </div>

    <div class="vm-section vm-preview-wrap">
      <canvas
        ref="canvasRef"
        class="vm-canvas"
        data-testid="vm-canvas"
      ></canvas>
      <div class="vm-overlay">
        <span class="vm-mode" :class="`vm-mode-${previewMode}`" data-testid="vm-mode">{{ previewMode }}</span>
        <span class="vm-status" data-testid="vm-status">{{ snapshot?.status ?? t('virtualMesh.statusIdle') }}</span>
        <span v-if="snapshot?.fallbackReason" class="vm-fallback" data-testid="vm-fallback">
          {{ snapshot.fallbackReason }}
        </span>
      </div>
      <div class="vm-canvas-actions">
        <el-button size="small" @click="applyViewPreset('default')">{{ t('virtualMesh.viewDefault') }}</el-button>
        <el-button size="small" @click="applyViewPreset('near')">{{ t('virtualMesh.viewNear') }}</el-button>
        <el-button size="small" @click="applyViewPreset('mid')">{{ t('virtualMesh.viewMid') }}</el-button>
        <el-button size="small" @click="applyViewPreset('far')">{{ t('virtualMesh.viewFar') }}</el-button>
        <el-button size="small" :type="autoRotate ? 'primary' : 'default'" data-testid="vm-autorotate" @click="toggleAutoRotate()">
          {{ t('virtualMesh.autoRotate') }}
        </el-button>
      </div>
    </div>

    <div class="vm-section vm-controls">
      <div class="vm-row">
        <label class="vm-check">
          <el-switch v-model="params.enabled" data-testid="vm-enabled" @change="applyParams()" />
          <span>{{ t('virtualMesh.enabled') }}</span>
        </label>
        <label class="vm-check">
          <el-switch v-model="params.streaming" data-testid="vm-streaming" @change="applyParams()" />
          <span>{{ t('virtualMesh.streaming') }}</span>
        </label>
        <span class="vm-label">{{ t('virtualMesh.budget') }}</span>
        <el-select v-model="params.memoryBudgetMB" size="small" class="vm-small" data-testid="vm-budget" @change="applyParams()">
          <el-option v-for="mb in budgetOptions" :key="mb" :label="`${mb} MB`" :value="mb" />
        </el-select>
        <span class="vm-label">{{ t('virtualMesh.workers') }}</span>
        <el-select v-model="workerCountChoice" size="small" class="vm-small" data-testid="vm-workers" @change="applyParams()">
          <el-option v-for="opt in workerOptions" :key="opt.value" :label="opt.label" :value="opt.value" />
        </el-select>
        <span class="vm-label">{{ t('virtualMesh.feedback') }}</span>
        <el-select v-model="params.feedbackMode" size="small" class="vm-small" data-testid="vm-feedback" @change="applyParams()">
          <el-option label="GPU" value="gpu" />
          <el-option label="CPU" value="cpu" />
        </el-select>
      </div>

      <div class="vm-row">
        <span class="vm-label">{{ t('virtualMesh.threshold') }}</span>
        <el-slider
          v-model="params.errorThresholdPx"
          :min="0.1"
          :max="5"
          :step="0.05"
          class="vm-slider"
          data-testid="vm-threshold"
          @input="applyParams()"
        />
        <span class="vm-value">{{ params.errorThresholdPx.toFixed(2) }} px</span>
        <span class="vm-label">{{ t('virtualMesh.scale') }}</span>
        <el-input-number
          v-model="params.modelScale"
          size="small"
          :min="0.01"
          :max="100"
          :step="0.1"
          controls-position="right"
          class="vm-number"
          data-testid="vm-scale"
          @change="applyParams()"
        />
        <span class="vm-label">{{ t('virtualMesh.materials') }}</span>
        <el-input-number
          v-model="params.materialCount"
          size="small"
          :min="1"
          :max="64"
          :step="1"
          controls-position="right"
          class="vm-number"
          data-testid="vm-materials"
          @change="applyParams()"
        />
      </div>

      <div class="vm-row">
        <span class="vm-label">{{ t('virtualMesh.debugMode') }}</span>
        <el-select v-model="params.debugMode" size="small" class="vm-small" data-testid="vm-debug-mode" @change="applyParams()">
          <el-option v-for="mode in debugModes" :key="mode" :label="mode" :value="mode" />
        </el-select>
        <el-checkbox v-model="params.frustumCulling" data-testid="vm-frustum" @change="applyParams()">
          {{ t('virtualMesh.frustumCulling') }}
        </el-checkbox>
        <el-checkbox v-model="params.backfaceCulling" data-testid="vm-backface" @change="applyParams()">
          {{ t('virtualMesh.backfaceCulling') }}
        </el-checkbox>
        <el-checkbox v-model="params.occlusionCulling" data-testid="vm-occlusion" @change="applyParams()">
          {{ t('virtualMesh.occlusionCulling') }}
        </el-checkbox>
        <el-checkbox v-model="params.visibilityBuffer" data-testid="vm-visbuffer" @change="applyParams()">
          {{ t('virtualMesh.visibilityBuffer') }}
        </el-checkbox>
        <el-radio-group v-model="params.mode" size="small" data-testid="vm-render-mode" @change="applyParams()">
          <el-radio-button label="virtual">virtual</el-radio-button>
          <el-radio-button label="static">static</el-radio-button>
        </el-radio-group>
      </div>

      <div class="vm-row">
        <el-button
          size="small"
          type="success"
          :disabled="!canMount"
          data-testid="vm-mount"
          @click="mountToScene()"
        >
          {{ selectedComponent ? t('virtualMesh.updateComponent') : t('virtualMesh.mount') }}
        </el-button>
        <span class="vm-label" data-testid="vm-mounted">
          {{ mountedInfo ? t('virtualMesh.mounted', { name: mountedInfo.objectName }) : t('virtualMesh.notMounted') }}
        </span>
        <span v-if="feedbackMessage" class="vm-feedback" data-testid="vm-feedback-msg">{{ feedbackMessage }}</span>
        <span v-if="importedFileName" class="vm-imported" data-testid="vm-imported">本地预览：{{ importedFileName }}</span>
      </div>
    </div>

    <div class="vm-section vm-stats" data-testid="vm-stats">
      <div class="vm-stats-col">
        <div class="vm-stats-title">{{ t('virtualMesh.statsLoad') }}</div>
        <template v-if="stats">
          <div class="vm-kv"><span>{{ t('virtualMesh.sourceTriangles') }}</span><b data-testid="vm-source-triangles">{{ stats.sourceTriangles.toLocaleString() }}</b></div>
          <div class="vm-kv"><span>{{ t('virtualMesh.totalClusters') }}</span><b data-testid="vm-total-clusters">{{ stats.totalClusters.toLocaleString() }}</b></div>
          <div class="vm-kv"><span>{{ t('virtualMesh.totalGroups') }}</span><b data-testid="vm-total-groups">{{ stats.totalGroups.toLocaleString() }}</b></div>
          <div class="vm-kv"><span>{{ t('virtualMesh.maxLod') }}</span><b data-testid="vm-max-lod">{{ stats.maxLodLevel }}</b></div>
          <div class="vm-kv"><span>{{ t('virtualMesh.totalPages') }}</span><b data-testid="vm-total-pages">{{ stats.totalPages.toLocaleString() }}</b></div>
          <div class="vm-kv"><span>{{ t('virtualMesh.assetSize') }}</span><b>{{ mb(stats.assetBytes) }}</b></div>
          <div class="vm-kv"><span>{{ t('virtualMesh.loadTiming') }}</span><b>{{ stats.fetchMs.toFixed(1) }} / {{ stats.parseMs.toFixed(1) }} / {{ stats.decodeMs.toFixed(1) }} / {{ stats.unpackMs.toFixed(1) }} ms</b></div>
        </template>
        <div v-else class="vm-dim">{{ t('virtualMesh.noAssetLoaded') }}</div>
      </div>

      <div class="vm-stats-col">
        <div class="vm-stats-title">{{ t('virtualMesh.statsGpu') }}</div>
        <template v-if="gpu">
          <div class="vm-kv"><span>{{ t('virtualMesh.selectedClusters') }}</span><b data-testid="vm-selected-clusters">{{ gpu.selectedClusters.toLocaleString() }}</b></div>
          <div class="vm-kv"><span>{{ t('virtualMesh.visibleTriangles') }}</span><b data-testid="vm-visible-triangles">{{ gpu.visibleTriangles.toLocaleString() }}</b></div>
          <div class="vm-kv"><span>{{ t('virtualMesh.cullRate') }}</span><b>{{ (gpu.cullRate * 100).toFixed(1) }}%</b></div>
          <div class="vm-kv"><span>{{ t('virtualMesh.buckets') }}</span><b>{{ gpu.bucketCounts.join(' / ') }}</b></div>
          <div class="vm-kv"><span>{{ t('virtualMesh.lodHistogram') }}</span><b>{{ gpu.lodHistogram.join(', ') }}</b></div>
          <div class="vm-kv"><span>{{ t('virtualMesh.occlusionState') }}</span><b>{{ gpu.occlusion.enabled ? `${gpu.occlusion.phase1Occluded} / ${gpu.occlusion.phase2Rescued} / ${gpu.occlusion.occlusionCulled}` : '-' }}</b></div>
          <div class="vm-kv"><span>{{ t('virtualMesh.visibilityState') }}</span><b>{{ gpu.visibility ? `${gpu.visibility.nonEmptyTiles}/${gpu.visibility.tilesX * gpu.visibility.tilesY} tiles` : '-' }} · overdraw {{ gpu.overdraw.overdrawRatio.toFixed(2) }}</b></div>
        </template>
        <div v-else class="vm-dim">{{ t('virtualMesh.noGpuStats') }}</div>
      </div>

      <div class="vm-stats-col">
        <div class="vm-stats-title">{{ t('virtualMesh.statsMemory') }}</div>
        <template v-if="memory">
          <div class="vm-kv"><span>{{ t('virtualMesh.geometryBuffers') }}</span><b data-testid="vm-geometry-bytes">{{ mb(memory.geometryBytes.total) }}</b></div>
          <div class="vm-kv"><span>{{ t('virtualMesh.pagePool') }}</span><b>{{ mb(memory.pagePoolCapacityBytes) }} / {{ mb(memory.pagePoolDecodedBytes) }}</b></div>
          <div class="vm-kv"><span>{{ t('virtualMesh.deviceBuffer') }}</span><b data-testid="vm-device-buffer">{{ mb(memory.deviceBufferMemory) }}</b></div>
          <div class="vm-kv"><span>{{ t('virtualMesh.deviceTexture') }}</span><b>{{ mb(memory.textureMemory) }}</b></div>
          <div class="vm-kv"><span>{{ t('virtualMesh.deviceTotal') }}</span><b data-testid="vm-device-total">{{ mb(memory.deviceTotalMemory) }}</b></div>
          <div v-if="memory.qualityBytes" class="vm-kv"><span>{{ t('virtualMesh.qualityMemory') }}</span><b>{{ mb(memory.qualityBytes.total) }}</b></div>
        </template>
        <div v-else class="vm-dim">{{ t('virtualMesh.noMemoryStats') }}</div>
      </div>

      <div class="vm-stats-col">
        <div class="vm-stats-title">{{ t('virtualMesh.statsStreaming') }}</div>
        <template v-if="streaming">
          <div class="vm-kv"><span>{{ t('virtualMesh.streamingActive') }}</span><b data-testid="vm-streaming-active">{{ streaming.active ? 'true' : 'false' }} ({{ streaming.assetKind }})</b></div>
          <div class="vm-kv"><span>{{ t('virtualMesh.streamingBudget') }}</span><b>{{ streaming.budgetMB }} MB · worker {{ streaming.workerMode }}×{{ streaming.workerCount }}</b></div>
          <div v-if="streaming.pool" class="vm-kv"><span>{{ t('virtualMesh.streamingPool') }}</span><b>{{ streaming.pool.residentSlots }}/{{ streaming.pool.capacitySlots }} · evict {{ streaming.pool.evictions }} · hit {{ (streaming.pool.hitRate * 100).toFixed(1) }}%</b></div>
          <div class="vm-kv"><span>{{ t('virtualMesh.streamingConverged') }}</span><b data-testid="vm-streaming-converged">{{ streaming.controller ? String(streaming.controller.converged) : '-' }}</b></div>
          <div class="vm-kv"><span>{{ t('virtualMesh.streamingRange') }}</span><b>{{ streaming.rangeRequestsTotal }} req · {{ mb(streaming.rangeBytesFetched) }}</b></div>
          <div v-if="streaming.fallback.reason" class="vm-kv"><span>{{ t('virtualMesh.streamingFallback') }}</span><b class="vm-warn">{{ streaming.fallback.reason }}</b></div>
          <div class="vm-kv"><span>{{ t('virtualMesh.streamingTiming') }}</span><b>init {{ (streaming.bootstrapMs + 0).toFixed(1) }} ms · converge {{ streaming.firstConvergedMs.toFixed(1) }} ms</b></div>
        </template>
        <div v-else class="vm-dim">{{ t('virtualMesh.noStreamingStats') }}</div>
      </div>
    </div>

    <div class="vm-section vm-viewport" data-testid="vm-viewport-stats">
      <div class="vm-stats-title">主视口虚拟几何（Phase C）</div>
      <template v-if="viewportSnapshot">
        <div class="vm-kv"><span>WebGPU / 追加 pass / 场景</span><b data-testid="vm-viewport-pass-count">{{ viewportSnapshot.webgpuAvailable ? '可用' : '不可用' }} · {{ viewportSnapshot.passCount }} pass{{ viewportSnapshot.active ? ' · active' : '' }} · {{ viewportSnapshot.sceneLighting?.shadowsEnabled ? '场景阴影' : '无阴影' }} · 共享纹理 {{ viewportSnapshot.sharedTextureCount }} · 异步 GPU 回读 {{ viewportSnapshot.gpuStatsReadbacks }}</b></div>
        <template v-if="viewportSnapshot.sharedAssetCache && viewportSnapshot.sharedAssetCache.entries > 0">
          <div class="vm-kv" data-testid="vm-viewport-shared-cache"><span>共享资产缓存</span><b>条目 {{ viewportSnapshot.sharedAssetCache.entries }} · 加载 {{ viewportSnapshot.sharedAssetCache.loads }} · 命中 {{ viewportSnapshot.sharedAssetCache.hits }} · 节省几何 {{ mb(viewportSnapshot.sharedAssetCache.savedGeometryBytes) }}</b></div>
        </template>
        <template v-if="viewportSnapshot.entries.length > 0">
          <div v-for="entry in viewportSnapshot.entries" :key="entry.entityName + entry.assetUrl" class="vm-kv" data-testid="vm-viewport-entry">
            <span>{{ entry.entityName }}</span>
            <b>
              {{ entry.status }}<template v-if="entry.assetId"> · assetId {{ entry.assetId }}</template> · {{ entry.assetUrl }}
              <template v-if="entry.loadStats"> · {{ entry.loadStats.sourceTriangles.toLocaleString() }} tri / {{ entry.loadStats.totalClusters }} 簇 / LOD {{ entry.loadStats.maxLodLevel }}</template>
              <template v-if="entry.memoryStats"> · 显存 {{ mb(entry.memoryStats.deviceTotalMemory) }}</template>
              <template v-if="entry.streamingStats?.active"> · 流式 {{ entry.streamingStats.assetKind }} · Range {{ entry.streamingStats.rangeRequestsTotal }}</template>
              <template v-if="entry.gpuStats"> · GPU回读 {{ entry.gpuStats.selectedClusters.toLocaleString() }} 簇 / {{ entry.gpuStats.visibleTriangles.toLocaleString() }} 三角 / 剔除 {{ (entry.gpuStats.cullRate * 100).toFixed(0) }}% / LOD {{ entry.gpuStats.lodHistogram.join(',') }}<template v-if="entry.gpuStats.shadow.enabled"> / 阴影 {{ entry.gpuStats.shadow.mapSize }}²</template><template v-if="entry.gpuStats.triCull"> / 三角剔除 {{ entry.gpuStats.triCull.visibleTriangles }}</template></template>
              <template v-else-if="entry.gpuStatsPending"> · GPU 统计回读中…</template>
              · {{ entry.passCount }} pass · 帧 {{ entry.frameMs.toFixed(1) }} ms<template v-if="entry.gpuTimeMs !== null"> · GPU {{ entry.gpuTimeMs.toFixed(2) }} ms</template>
              <template v-if="entry.sharedAsset"> · 共享资产 ×{{ entry.sharedAsset.refCount }}{{ entry.sharedAsset.reused ? '（复用）' : '（首次）' }}</template>
              · 阴影 {{ entry.shadows ? '开' : '关' }} · 深度{{ entry.overlayDepthShared ? '共享' : '独立' }}
              <template v-if="entry.resolutionWarning"> · ⚠ {{ entry.resolutionWarning }}</template>
              <template v-if="entry.error"> · 错误 {{ entry.error }}</template>
            </b>
          </div>
        </template>
        <div v-else class="vm-dim">场景中没有启用的 VirtualMeshRenderer 组件（挂载后在此显示主视口状态）</div>
        <div v-if="viewportSnapshot.lastError" class="vm-warn">{{ viewportSnapshot.lastError }}</div>
      </template>
      <div v-else class="vm-dim">主视口尚未就绪</div>
    </div>

    <div class="vm-section vm-diagnostics" data-testid="vm-diagnostics">
      <span>{{ t('virtualMesh.diagnostics') }}：frames {{ snapshot?.renderedFrames ?? 0 }} / {{ snapshot?.frame ?? 0 }} · submit {{ snapshot?.submitCount ?? 0 }} · canvas {{ snapshot?.canvasSize?.[0] ?? 0 }}×{{ snapshot?.canvasSize?.[1] ?? 0 }} · validationErrors {{ diagnostics?.validationErrors.length ?? 0 }} · lastReadbackError {{ diagnostics?.lastReadbackError ?? '-' }}</span>
    </div>
  </div>
</template>

<script setup lang="ts">
import { ref } from 'vue';
import { useVirtualMeshPanel } from './VirtualMeshView';

const canvasRef = ref<HTMLCanvasElement | null>(null);
const vm = useVirtualMeshPanel(canvasRef);

const {
  t,
  assetUrlDraft,
  params,
  workerCountChoice,
  autoRotate,
  assetOptions,
  importedFileName,
  snapshot,
  selectedComponent,
  mountedInfo,
  feedbackMessage,
  hostAvailable,
  projectAssets,
  resolvedReference,
  thumbnailDataUrl,
  viewportSnapshot,
  debugModes,
  budgetOptions,
  workerOptions,
  isLoading,
  previewMode,
  stats,
  gpu,
  memory,
  streaming,
  diagnostics,
  canMount,
  loadAssetFromDraft,
  reload,
  applyParams,
  onSelectAssetOption,
  onLocalFileSelected,
  importCurrentToProject,
  onSelectProjectAsset,
  mountToScene,
  applyViewPreset,
  toggleAutoRotate,
} = vm;

function mb(bytes: number): string
{
  if (!Number.isFinite(bytes)) return '0 MB';

  return `${(bytes / 1048576).toFixed(2)} MB`;
}
</script>

<style scoped>
.virtual-mesh-view {
  display: flex;
  flex-direction: column;
  height: 100%;
  min-height: 0;
  overflow: auto;
  gap: 6px;
  padding: 8px;
  color: var(--foreground, #cccccc);
  font-size: 12px;
}

.vm-section {
  border: 1px solid var(--editor-border, #3c3c3c);
  border-radius: 4px;
  padding: 6px 8px;
  background: var(--editor-background, #1e1e1e);
}

.vm-toolbar,
.vm-controls {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.vm-title {
  font-weight: 600;
  color: var(--foreground, #e0e0e0);
}

.vm-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
}

.vm-label {
  color: var(--description-foreground, #999999);
  white-space: nowrap;
}

.vm-value {
  min-width: 58px;
  color: var(--foreground, #e0e0e0);
  font-variant-numeric: tabular-nums;
}

.vm-asset-input {
  flex: 1 1 240px;
  min-width: 180px;
}

.vm-grow {
  flex: 1 1 auto;
}

.vm-small {
  width: 92px;
}

.vm-number {
  width: 92px;
}

.vm-slider {
  flex: 0 1 140px;
  min-width: 90px;
}

.vm-check {
  display: inline-flex;
  align-items: center;
  gap: 4px;
}

.vm-file-input {
  max-width: 190px;
  font-size: 11px;
  color: var(--description-foreground, #999999);
}

.vm-preview-wrap {
  position: relative;
  min-height: 220px;
  height: 260px;
  padding: 0;
  overflow: hidden;
  background: #080a0d;
}

.vm-canvas {
  display: block;
  width: 100%;
  height: 100%;
  cursor: grab;
  touch-action: none;
}

.vm-canvas:active {
  cursor: grabbing;
}

.vm-overlay {
  position: absolute;
  top: 4px;
  left: 6px;
  right: 6px;
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  pointer-events: none;
  text-shadow: 0 1px 2px #000000;
}

.vm-mode {
  padding: 1px 6px;
  border-radius: 3px;
  background: #2d3c66;
  color: #ffffff;
  font-weight: 600;
  text-transform: uppercase;
  font-size: 11px;
}

.vm-mode-virtual {
  background: #1e6b3a;
}

.vm-mode-fallback {
  background: #8a5a12;
}

.vm-mode-nowebgpu {
  background: #8a1f1f;
}

.vm-status {
  color: #f0f0f0;
}

.vm-fallback {
  color: #ffb74d;
}

.vm-canvas-actions {
  position: absolute;
  right: 6px;
  bottom: 6px;
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
}

.vm-stats {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(220px, 1fr));
  gap: 8px;
}

.vm-stats-col {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}

.vm-stats-title {
  font-weight: 600;
  color: var(--foreground, #e0e0e0);
  margin-bottom: 2px;
}

.vm-kv {
  display: flex;
  justify-content: space-between;
  gap: 8px;
}

.vm-kv span {
  color: var(--description-foreground, #999999);
}

.vm-kv b {
  font-weight: 500;
  text-align: right;
  font-variant-numeric: tabular-nums;
  word-break: break-all;
}

.vm-dim {
  color: var(--description-foreground, #777777);
}

.vm-warn {
  color: #ffb74d;
}

.vm-feedback,
.vm-imported {
  color: #8bc34a;
}

.vm-diagnostics {
  color: var(--description-foreground, #999999);
  font-size: 11px;
  word-break: break-all;
}

.vm-project-row {
  align-items: flex-start;
  gap: 8px;
}

.vm-thumb {
  width: 96px;
  height: 72px;
  flex: 0 0 96px;
  object-fit: contain;
  border: 1px solid var(--editor-border, #3c3c3c);
  border-radius: 3px;
  background: #0d1118;
}

.vm-project-info {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 3px;
}

.vm-resolved {
  color: #8bc34a;
  font-size: 11px;
  word-break: break-all;
}

.vm-project-select-row {
  display: flex;
  margin-top: 2px;
}
</style>
