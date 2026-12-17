<script setup lang="ts">
import { useOAVVirtualMeshAsset, type OAVVirtualMeshAssetProps } from './useOAVVirtualMeshAsset';

const props = defineProps<OAVVirtualMeshAssetProps>();
const {
    label,
    draft,
    selectedPath,
    entries,
    manifestAssets,
    resolvedUrl,
    message,
    thumbnailUrl,
    metadataText,
    hostAvailable,
    resolveCurrent,
    applyDraft,
    onSelectEntry,
    refreshProjectAssets,
} = useOAVVirtualMeshAsset(props);
</script>

<template>
    <div class="oav-row oav-vm-asset" data-testid="oav-vm-asset">
        <label class="oav-label" :title="props.name">{{ label }}</label>
        <div class="oav-value">
            <div class="oav-vm-asset-top">
                <img :src="thumbnailUrl" class="oav-vm-thumb" data-testid="oav-vm-thumb" alt="virtual mesh thumbnail" />
                <div class="oav-vm-fields">
                    <el-input
                        v-model="draft"
                        size="small"
                        :disabled="!props.editable"
                        placeholder="virtual-mesh/<name>.vgm|.vgc 或 Assets/virtual-mesh/..."
                        data-testid="oav-vm-asset-input"
                        @keyup.enter="applyDraft()"
                    />
                    <div class="oav-vm-actions">
                        <el-button
                            size="small"
                            :disabled="!props.editable"
                            data-testid="oav-vm-asset-apply"
                            @click="applyDraft()"
                        >
                            应用
                        </el-button>
                        <el-button size="small" data-testid="oav-vm-asset-resolve" @click="resolveCurrent()">
                            解析引用
                        </el-button>
                        <el-button v-if="hostAvailable" size="small" data-testid="oav-vm-refresh" @click="refreshProjectAssets()">
                            刷新项目资产
                        </el-button>
                    </div>
                </div>
            </div>
            <div v-if="entries.length > 0 || manifestAssets.length > 0" class="oav-vm-select-row">
                <el-select
                    :model-value="selectedPath || draft"
                    size="small"
                    placeholder="选择资产（项目 / 内置）"
                    data-testid="oav-vm-asset-select"
                    @change="(value: string) => onSelectEntry(value)"
                >
                    <el-option
                        v-for="entry in entries"
                        :key="entry.descriptorPath"
                        :label="`${entry.asset.name ?? entry.descriptorPath}（项目）`"
                        :value="entry.descriptorPath"
                    />
                    <el-option
                        v-for="item in manifestAssets"
                        :key="item"
                        :label="`${item}（内置）`"
                        :value="item"
                    />
                </el-select>
            </div>
            <div class="oav-vm-meta" data-testid="oav-vm-meta">{{ metadataText }}</div>
            <div v-if="resolvedUrl" class="oav-vm-resolved" data-testid="oav-vm-asset-resolved">{{ resolvedUrl }}</div>
            <div v-if="message" class="oav-vm-message" data-testid="oav-vm-message">{{ message }}</div>
        </div>
    </div>
</template>

<style scoped>
.oav-row {
    display: flex;
    align-items: flex-start;
    padding: 4px 8px;
    min-height: 24px;
}

.oav-label {
    flex: 0 0 120px;
    font-size: 12px;
    color: var(--sideBar-foreground, #cccccc);
    user-select: none;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
}

.oav-value {
    flex: 1;
    min-width: 0;
    display: flex;
    flex-direction: column;
    gap: 4px;
}

.oav-vm-asset-top {
    display: flex;
    gap: 6px;
    align-items: flex-start;
}

.oav-vm-thumb {
    width: 80px;
    height: 60px;
    flex: 0 0 80px;
    object-fit: contain;
    border: 1px solid var(--sideBar-border, #3d3d3d);
    border-radius: 2px;
    background-color: #0d1118;
}

.oav-vm-fields {
    flex: 1;
    min-width: 0;
    display: flex;
    flex-direction: column;
    gap: 4px;
}

.oav-vm-actions {
    display: flex;
    gap: 4px;
    flex-wrap: wrap;
}

.oav-vm-select-row {
    width: 100%;
}

.oav-vm-meta,
.oav-vm-resolved,
.oav-vm-message {
    font-size: 11px;
    color: var(--descriptionForeground, #8a9bb0);
    word-break: break-all;
}
</style>
