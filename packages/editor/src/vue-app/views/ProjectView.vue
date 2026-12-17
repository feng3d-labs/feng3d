<template>
  <div class="project-view">
    <!-- 左侧：资源树 -->
    <div class="project-view-tree">
      <el-tree
        ref="treeRef"
        :data="processedTreeData"
        :props="treeProps"
        :default-expand-all="false"
        node-key="id"
        :highlight-current="true"
        :draggable="true"
        :allow-drop="allowTreeDrop"
        :allow-drag="allowTreeDrag"
        @node-click="onTreeNodeClick"
        @node-contextmenu="onTreeNodeRightClick"
        @node-drag-start="onTreeNodeDragStart"
        @node-drop="onTreeNodeDrop"
      >
        <template #default="{ node, data }">
          <div 
            v-if="data"
            class="tree-node"
            :class="{ 'tree-node-drag-over': isTreeNodeDragOver(data) }"
          >
            <Icon
              :icon="data.isDirectory ? 'material-symbols:folder' : getFileIcon(data)"
              :size="16"
              style="margin-right: 4px"
            />
            <span>{{ data.label }}</span>
          </div>
        </template>
      </el-tree>
    </div>

    <!-- 右侧：文件列表 -->
    <div class="project-view-content">
      <!-- 文件夹路径导航 -->
      <div class="project-view-path">
        <el-breadcrumb separator=">">
          <el-breadcrumb-item
            v-for="(folder, index) in folderPath"
            :key="folder.asset.assetId"
            @click="onPathClick(folder as AssetNode)"
            style="cursor: pointer"
          >
            {{ folder.label }}
          </el-breadcrumb-item>
        </el-breadcrumb>
      </div>

      <!-- 文件过滤 -->
      <div class="project-view-filter">
        <el-input
          v-model="includeFilter"
          placeholder="包含（正则）"
          clearable
          size="small"
          style="width: 150px; margin-right: 8px"
        >
          <template #prefix>
            <Icon icon="mdi:magnify" :size="14" />
          </template>
        </el-input>
        <el-input
          v-model="excludeFilter"
          placeholder="排除（正则）"
          clearable
          size="small"
          style="width: 150px"
        >
          <template #prefix>
            <Icon icon="mdi:filter-remove" :size="14" />
          </template>
        </el-input>
        <div class="project-view-mode">
          <el-button size="small" :type="viewMode === 'grid' ? 'primary' : 'default'" data-testid="project-view-grid" @click="viewMode = 'grid'">网格</el-button>
          <el-button size="small" :type="viewMode === 'list' ? 'primary' : 'default'" data-testid="project-view-list" @click="viewMode = 'list'">列表</el-button>
          <el-button size="small" data-testid="project-view-vm-import" title="导入虚拟几何资产（.vgm/.vgc）" @click="triggerVmImport">导入虚拟几何</el-button>
          <input ref="vmImportInput" type="file" accept=".vgm,.vgc" multiple data-testid="project-view-vm-import-input" style="display: none" @change="onVmImportInputChange" />
        </div>
      </div>

      <!-- Phase C：项目虚拟几何资产缩略图网格（右键导入/刷新；资源树 + 面板共用清单） -->
      <div
        v-if="projectVirtualMeshAssets.length > 0"
        class="project-view-vm"
        data-testid="vm-browser-grid"
        @contextmenu="onVmGridRightClick"
      >
        <div class="vm-grid-header">
          <span>虚拟几何资产（{{ projectVirtualMeshAssets.length }}）</span>
          <span class="vm-grid-hint">缩略图网格 · 右键导入/刷新 · 点击选择</span>
        </div>
        <div class="vm-grid">
          <div
            v-for="entry in projectVirtualMeshAssets"
            :key="entry.descriptorPath"
            class="vm-grid-card"
            :class="{ 'vm-grid-card-selected': isVmAssetSelected(entry) }"
            :data-asset-id="entry.assetId || ''"
            :data-descriptor="entry.descriptorPath"
            data-testid="vm-browser-card"
            @click.stop="onVmAssetClick(entry)"
            @contextmenu.stop="onVmAssetContextMenu(entry, $event)"
          >
            <img :src="entry.thumbnailDataUrl" class="vm-grid-thumb" :alt="entry.asset.name || entry.descriptorPath" />
            <div class="vm-grid-name">{{ entry.asset.name || entry.descriptorPath }}</div>
            <div class="vm-grid-meta">{{ formatVmEntryMeta(entry) }}</div>
          </div>
        </div>
      </div>

      <!-- 文件列表 -->
      <div
        ref="fileListRef"
        class="project-view-filelist"
        :class="{
          'file-list-drag-over': isDragOverFileList,
          'file-list-mode-list': viewMode === 'list',
          'file-list-mode-grid': viewMode === 'grid',
        }"
        @click="onFileListClick"
        @contextmenu="onFileListRightClick"
        @mousedown="onFileListMouseDown"
        @drop="onFileDrop"
        @dragover.prevent="onFileListDragOver"
        @dragenter.prevent="onFileListDragEnter"
        @dragleave="onFileListDragLeave"
      >
        <div
          v-for="(file, index) in filteredFiles"
          :key="(file as AssetNode).asset.assetId || index"
          :class="['file-item', { 
            'file-item-selected': isFileSelected(file as AssetNode), 
            'file-item-dragging': draggingFile === file,
            'file-item-drag-over': dragOverFolder === file && file.isDirectory
          }]"
          :draggable="true"
          @click.stop="onFileClick(file as AssetNode, $event)"
          @dblclick="onFileDoubleClick(file as AssetNode)"
          @contextmenu.stop="onFileRightClick(file as AssetNode, $event)"
          @dragstart="onFileDragStart(file as AssetNode, $event)"
          @dragend="onFileDragEnd"
          @dragover.prevent="onFileItemDragOver(file as AssetNode, $event)"
          @dragenter.prevent="onFileItemDragEnter(file as AssetNode, $event)"
          @dragleave="onFileItemDragLeave(file as AssetNode, $event)"
          @drop.prevent="onFileItemDrop(file as AssetNode, $event)"
        >
          <div class="file-item-icon">
            <img
              v-if="getFileThumbnail(file as AssetNode)"
              :src="getFileThumbnail(file as AssetNode)"
              class="file-item-thumb"
              :alt="(file as AssetNode).label"
            />
            <Icon
              v-else
              :icon="(file as AssetNode).isDirectory ? 'material-symbols:folder' : getFileIcon(file as AssetNode)"
              :size="24"
            />
          </div>
          <div class="file-item-label">{{ (file as AssetNode).label }}</div>
        </div>
      </div>

      <!-- 文件路径显示 -->
      <div class="project-view-filepath">
        {{ selectedFilePath }}
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { ref, computed, watch, onMounted, onUnmounted, nextTick } from 'vue';
import { globalEmitter, vec2Max, vec2Min, windowEventProxy, shortcut } from 'feng3d';
import type { WritableVector2Like } from 'feng3d';
// IEvent 是纯类型（interface），运行时不存在，必须用 import type 以免 ESM 链接期报错
import type { IEvent } from 'feng3d';
import { useEditorAssets } from '../composables/useEditorAssets';
import { isHostAvailable } from '../../assets/EditorRS';
import { AssetNode } from '../../ui/assets/AssetNode';
import { useEditorStore } from '../stores/editorStore';
import Icon from '../components/Icon.vue';
import { registerProjectView, unregisterProjectView } from './ProjectViewAdapter';
import { DragData } from '../../ui/drag/Drag';
import { menu as contextMenu } from '../../ui/components/Menu';
import {
  listProjectVirtualMeshAssets,
  type ProjectVirtualMeshAssetEntry,
} from '../../assets/virtualMeshProject';
import {
  createVirtualMeshBrowserThumbnailMap,
  resolveVirtualMeshFileThumbnail,
} from './virtualMeshBrowser';

// 资源管理器（#278 路线 B 第二批）：走**注入**，不 import 单例
const assetManager = useEditorAssets();

const editorStore = useEditorStore();

// 树数据
const treeData = ref<AssetNode[]>([]);
const treeRef = ref();
const treeProps = {
  children: 'children',
  label: 'label',
};

// 为树节点添加 id 属性（el-tree 需要）
// 注意：返回的对象是普通对象，不是 AssetNode 实例，但包含所有 AssetNode 的属性
// 左边栏仅显示文件夹，过滤掉文件
const processedTreeData = computed(() => {
  function addId(nodes: AssetNode[]): any[] {
    return nodes.map((node) => {
      // 只处理文件夹的子节点，过滤掉文件
      const folderChildren = node.children 
        ? (node.children as AssetNode[]).filter((child) => child.isDirectory)
        : [];
      
      return {
        ...node,
        id: node.asset.assetId, // el-tree 的 node-key
        children: folderChildren.length > 0 ? addId(folderChildren) : undefined,
      };
    });
  }
  return addId(treeData.value as AssetNode[]);
});

// 文件列表
const fileListRef = ref<HTMLElement>();
const filteredFiles = ref<AssetNode[]>([]);
const includeFilter = ref('');
const excludeFilter = ref('');
// Phase C：资源浏览器缩略图网格/列表模式、项目虚拟几何资产清单与缩略图映射
const viewMode = ref<'grid' | 'list'>('grid');
const vmImportInput = ref<HTMLInputElement>();
const projectVirtualMeshAssets = ref<ProjectVirtualMeshAssetEntry[]>([]);
const fileThumbnails = ref<Record<string, string>>({});
let vmBrowserBusy = false;
let vmBrowserDirty = false;

/** 项目虚拟几何资产项元数据文本 */
function formatVmEntryMeta(entry: ProjectVirtualMeshAssetEntry): string {
  const parts: string[] = [];
  const format = String(entry.asset.format ?? 'auto').toUpperCase();
  parts.push(format);
  if (entry.asset.sourceTriangles !== undefined) parts.push(`${entry.asset.sourceTriangles.toLocaleString()} tri`);
  if (entry.asset.totalClusters !== undefined) parts.push(`${entry.asset.totalClusters} 簇`);
  if (entry.source === 'raw') parts.push('原始');
  if (entry.assetId) parts.push(`id ${entry.assetId.slice(0, 10)}`);
  return parts.join(' · ');
}

/** 文件列表项缩略图（项目虚拟几何资产命中时复用确定性缩略图） */
function getFileThumbnail(file: AssetNode): string {
  return resolveVirtualMeshFileThumbnail(
    file.asset.assetPath || file.label,
    file.label,
    file.asset.assetId,
    fileThumbnails.value,
  );
}

function isVmAssetSelected(entry: ProjectVirtualMeshAssetEntry): boolean {
  const node = assetManager?.getAssetByPath?.(entry.descriptorPath);
  if (!node) return false;
  return editorStore.selectedAssetNodes.some((v) => v.asset.assetId === node.asset.assetId);
}

function updateFileThumbnails(): void {
  const next = { ...fileThumbnails.value };
  for (const file of filteredFiles.value) {
    const assetPath = file.asset.assetPath || file.label;
    if (next[file.asset.assetId] || next[assetPath] || next[file.label]) continue;
    const thumb = resolveVirtualMeshFileThumbnail(assetPath, file.label, file.asset.assetId, next);
    if (thumb) next[assetPath] = thumb;
  }
  fileThumbnails.value = next;
}

/** 刷新项目虚拟几何资产缩略图网格与文件列表缩略图（去重防抖：进行中再次触发只排一次） */
async function refreshVirtualMeshBrowser(): Promise<void> {
  if (vmBrowserBusy) {
    vmBrowserDirty = true;
    return;
  }
  vmBrowserBusy = true;
  try {
    do {
      vmBrowserDirty = false;
      const entries = await listProjectVirtualMeshAssets();
      projectVirtualMeshAssets.value = entries;
      fileThumbnails.value = createVirtualMeshBrowserThumbnailMap(entries);
      updateFileThumbnails();
    } while (vmBrowserDirty);
  } catch {
    projectVirtualMeshAssets.value = [];
  } finally {
    vmBrowserBusy = false;
  }
}

function triggerVmImport(): void {
  vmImportInput.value?.click();
}

async function onVmImportInputChange(event: Event): Promise<void> {
  const input = event.target as HTMLInputElement;
  const files = input.files;
  if (!files || files.length === 0) return;
  try {
    await assetManager.importVirtualMeshFiles(files);
  } catch (err) {
    console.warn('[ProjectView] 导入虚拟几何资产失败', err);
  } finally {
    input.value = '';
    await refreshVirtualMeshBrowser();
  }
}

function onVmAssetClick(entry: ProjectVirtualMeshAssetEntry): void {
  const node = assetManager?.getAssetByPath?.(entry.descriptorPath);
  if (node) {
    editorStore.selectObject(node);
  }
}

function onVmAssetContextMenu(entry: ProjectVirtualMeshAssetEntry, event: MouseEvent): void {
  event.preventDefault();
  contextMenu.popup([
    { label: '导入虚拟几何资产 (.vgm/.vgc)...', click: () => triggerVmImport() },
    { label: '刷新虚拟几何资产', click: () => { void refreshVirtualMeshBrowser(); } },
    {
      label: '复制 assetId',
      enable: Boolean(entry.assetId),
      click: () => {
        if (entry.assetId && typeof navigator !== 'undefined' && navigator.clipboard) {
          void navigator.clipboard.writeText(entry.assetId);
        }
      },
    },
  ]);
}

function onVmGridRightClick(event: MouseEvent): void {
  event.preventDefault();
  contextMenu.popup([
    { label: '导入虚拟几何资产 (.vgm/.vgc)...', click: () => triggerVmImport() },
    { label: '刷新虚拟几何资产', click: () => { void refreshVirtualMeshBrowser(); } },
  ]);
}

// 上一次点击的文件（用于 Shift 多选）
let preAssetFile: AssetNode | null = null;

// 文件夹路径（使用 ref 以便在文件夹变化时更新）
const folderPath = ref<AssetNode[]>([]);

// 更新文件夹路径
function updateFolderPath() {
  const path: AssetNode[] = [];
  let folder = assetManager.showFloder;
  while (folder) {
    path.unshift(folder);
    folder = folder.parent;
  }
  folderPath.value = path;
}

// 选中的文件路径
const selectedFilePath = computed(() => {
  const selected = editorStore.selectedAssetNodes;
  if (selected.length > 0) {
    return selected.map((v) => (v.asset.fileName || v.label) + (v.asset.extenson || '')).join(', ');
  }
  return '';
});

// 区域选择
const areaSelectStartPosition = ref<WritableVector2Like | null>(null);
const isAreaSelecting = ref(false);

// 初始化资源树监听
function setupAssetTreeListeners() {
  if (assetManager && assetManager.rootFile) {
    // 移除旧的监听器（如果存在）
    assetManager.rootFile.off('openChanged', invalidateAssetTree);
    assetManager.rootFile.off('added', invalidateAssetTree);
    assetManager.rootFile.off('removed', invalidateAssetTree);
    
    // 添加新的监听器
    assetManager.rootFile.on('openChanged', invalidateAssetTree);
    assetManager.rootFile.on('added', invalidateAssetTree);
    assetManager.rootFile.on('removed', invalidateAssetTree);
    
    // 立即更新资源树
    invalidateAssetTree();
    return true;
  }
  return false;
}

// 初始化
function initList() {
  // 检查 editorAsset 和 rootFile 是否已初始化
  if (setupAssetTreeListeners()) {
    return; // 已成功初始化
  }

  // 没有宿主 = 没有项目可列（dev 纯前端 / 静态部署）：不要空等 5 秒再报"初始化超时"——
  // 那不是错误，是正常态（见 EditorRS 的 isHostAvailable()）。
  if (!isHostAvailable()) {
    console.info('ProjectView: 未检测到宿主，资源树为空（项目来自宿主磁盘目录）');
    return;
  }

  // 如果还未初始化，等待一下再试
  let checkCount = 0;
  const maxChecks = 50; // 最多检查 50 次（5 秒）
  const checkInterval = setInterval(() => {
    checkCount++;
    if (setupAssetTreeListeners()) {
      clearInterval(checkInterval);
      console.log('ProjectView: assetManager initialized after', checkCount * 100, 'ms');
    } else if (checkCount >= maxChecks) {
      clearInterval(checkInterval);
      console.warn('ProjectView: assetManager initialization timeout after 5 seconds');
    }
  }, 100);
}

// 更新资源树
function invalidateAssetTree() {
  // 检查 editorAsset 和 rootFile 是否已初始化
  if (!assetManager || !assetManager.rootFile) {
    // 如果还未初始化，等待一下再试
    setTimeout(() => {
      if (assetManager && assetManager.rootFile) {
        invalidateAssetTree();
      }
    }, 100);
    return;
  }
  
  // 直接使用根文件夹构建树形结构，避免使用 getFolderList() 导致的扁平化重复显示
  // processedTreeData 会递归处理并过滤掉文件，只保留文件夹
  treeData.value = [assetManager.rootFile];
  
  // 更新当前文件夹的文件列表
  updateFileList();
  // Phase C：刷新资源浏览器缩略图网格与文件缩略图
  void refreshVirtualMeshBrowser();
}

// 更新文件列表
function updateFileList() {
  const folder = assetManager.showFloder;
  if (!folder) {
    filteredFiles.value = [];
    return;
  }

  const children = folder.children || [];
  
  // 应用过滤
  let files = children.filter((file) => {
    // 包含过滤
    if (includeFilter.value) {
      try {
        const includeReg = new RegExp(includeFilter.value);
        if (!includeReg.test(file.label)) {
          return false;
        }
      } catch (e) {
        // 正则表达式错误，忽略
      }
    }
    
    // 排除过滤
    if (excludeFilter.value) {
      try {
        const excludeReg = new RegExp(excludeFilter.value);
        if (excludeReg.test(file.label)) {
          return false;
        }
      } catch (e) {
        // 正则表达式错误，忽略
      }
    }
    
    return true;
  });
  
  // 排序：文件夹在前，然后按名称排序
  files = files.sort((a, b) => {
    if (a.isDirectory && !b.isDirectory) return -1;
    if (!a.isDirectory && b.isDirectory) return 1;
    return a.label.localeCompare(b.label);
  });
  
  filteredFiles.value = files;
  updateFileThumbnails();
}

// 获取文件图标
function getFileIcon(file: AssetNode): string {
  if (file.isDirectory) {
    return 'material-symbols:folder';
  }
  
  // 根据文件扩展名返回图标
  const ext = file.asset.extenson?.toLowerCase() || '';
  if (ext === '.vgm' || ext === '.vgc') return 'mdi:cube-outline';
  const iconMap: Record<string, string> = {
    '.js': 'vscode-icons:file-type-js',
    '.ts': 'vscode-icons:file-type-typescript',
    '.json': 'vscode-icons:file-type-json',
    '.vue': 'vscode-icons:file-type-vue',
    '.html': 'vscode-icons:file-type-html',
    '.css': 'vscode-icons:file-type-css',
    '.png': 'vscode-icons:file-type-image',
    '.jpg': 'vscode-icons:file-type-image',
    '.jpeg': 'vscode-icons:file-type-image',
    '.gif': 'vscode-icons:file-type-image',
    '.svg': 'vscode-icons:file-type-svg',
  };
  
  return iconMap[ext] || 'vscode-icons:default-file';
}

// 树节点点击
function onTreeNodeClick(data: any) {
  // data 是 processedTreeData 返回的对象，包含所有 AssetNode 的属性
  // 使用 editorAsset.getAssetByID 直接获取 AssetNode 实例
  const assetId = data.asset?.assetId || data.id;
  if (!assetId) return;
  
  const node = assetManager.getAssetByID(assetId);
  if (node && node.isDirectory) {
    // 设置显示文件夹，这会触发 watch 更新右侧文件列表
    assetManager.showFloder = node;
  }
}

// 根据 assetId 查找 AssetNode 实例
function findAssetNodeByAssetId(assetId: string): AssetNode | null {
  function search(nodes: AssetNode[]): AssetNode | null {
    for (const node of nodes) {
      if (node.asset.assetId === assetId) {
        return node;
      }
      if (node.children && node.children.length > 0) {
        const found = search(node.children as AssetNode[]);
        if (found) return found;
      }
    }
    return null;
  }
  return search(treeData.value as AssetNode[]);
}

// 树节点右键
function onTreeNodeRightClick(event: MouseEvent, data: any) {
  event.preventDefault();
  // 使用 editorAsset.getAssetByID 直接获取 AssetNode 实例
  const assetId = data.asset?.assetId || data.id;
  if (!assetId) return;
  
  const node = assetManager.getAssetByID(assetId);
  if (node) {
    assetManager.popupmenu(node);
  }
}

// 路径点击
function onPathClick(folder: AssetNode) {
  assetManager.showFloder = folder;
}

// 文件点击
function onFileClick(file: AssetNode, event?: MouseEvent) {
  // 处理按下 Shift 键时的多选
  const isShift = event?.shiftKey || shortcut.keyState.getKeyState('shift');
  if (isShift && preAssetFile) {
    // 找到当前点击的文件和之前点击的文件之间的所有文件
    const source = filteredFiles.value as AssetNode[];
    let currentIndex = source.indexOf(file);
    let preIndex = source.indexOf(preAssetFile);
    
    // 如果找不到之前的文件，只选择当前文件
    if (preIndex === -1) {
      editorStore.selectObject(file);
      preAssetFile = file;
      return;
    }
    
    // 确定选择范围
    let min = Math.min(currentIndex, preIndex);
    let max = Math.max(currentIndex, preIndex);
    
    // 选择范围内的所有文件
    const filesToSelect = source.slice(min, max + 1);
    editorStore.selectMultiObject(filesToSelect, false);
  } else {
    // 正常选择
    editorStore.selectObject(file);
    preAssetFile = file;
  }
}

// 文件双击
function onFileDoubleClick(file: AssetNode) {
  if (file.isDirectory) {
    assetManager.showFloder = file;
  } else {
    // 打开文件（根据文件类型处理）
    // TODO: 实现文件打开逻辑
  }
}

// 文件右键
function onFileRightClick(file: AssetNode, event: MouseEvent) {
  event.preventDefault();
  editorStore.selectObject(file);
  assetManager.popupmenu(file);
}

// 文件列表点击（空白处）
function onFileListClick(event: MouseEvent) {
  if (event.target === fileListRef.value) {
    editorStore.clearSelectedObjects();
  }
}

// 文件列表右键（空白处）
function onFileListRightClick(event: MouseEvent) {
  event.preventDefault();
  editorStore.clearSelectedObjects();
  assetManager.popupmenu(assetManager.showFloder);
}

// 文件列表鼠标按下（区域选择）
function onFileListMouseDown(event: MouseEvent) {
  if (event.target !== fileListRef.value) return;
  if (shortcut.getState('splitGroupDraging')) return;
  
  areaSelectStartPosition.value = { x: windowEventProxy.clientX, y: windowEventProxy.clientY };
  isAreaSelecting.value = true;
  
  windowEventProxy.on('mousemove', onMouseMove);
  windowEventProxy.on('mouseup', onMouseUp);
}

// 鼠标移动（区域选择）
function onMouseMove() {
  if (!isAreaSelecting.value || !areaSelectStartPosition.value || !fileListRef.value) return;
  
  const endPosition = { x: windowEventProxy.clientX, y: windowEventProxy.clientY };
  const rect = fileListRef.value.getBoundingClientRect();
  
  // 限制在选择区域内
  const clampedEnd = { x: Math.max(rect.left, Math.min(rect.right, endPosition.x)), y: Math.max(rect.top, Math.min(rect.bottom, endPosition.y)) };
  
  // TODO: 显示选择矩形
  // 计算选中的文件
  const min = vec2Min(areaSelectStartPosition.value, clampedEnd);
  const max = vec2Max(areaSelectStartPosition.value, clampedEnd);
  // issue #134 阶段 C-a：`Rectangle` 已是纯数据接口，用普通字面量（这段选择逻辑本身还是 TODO，
  // 矩形只被算出来、还没被消费）
  const areaRect = { x: min.x, y: min.y, width: max.x - min.x, height: max.y - min.y };
  
  // 获取选中的文件（需要根据实际渲染位置计算）
  // 这里简化处理，实际需要根据文件项的实际位置判断
  const selectedFiles: AssetNode[] = [];
  // TODO: 实现区域选择逻辑
  
  if (selectedFiles.length > 0) {
    editorStore.selectMultiObject(selectedFiles);
  }
}

// 鼠标释放
function onMouseUp() {
  isAreaSelecting.value = false;
  areaSelectStartPosition.value = null;
  windowEventProxy.off('mousemove', onMouseMove);
  windowEventProxy.off('mouseup', onMouseUp);
}

// 判断文件是否被选中
function isFileSelected(file: AssetNode): boolean {
  return editorStore.selectedAssetNodes.some(
    (node) => node.asset.assetId === file.asset.assetId
  );
}

// 树节点拖拽相关
let treeDragData: DragData | null = null;
let treeDragSourceNode: AssetNode | null = null;
const dragOverTreeNode = ref<any>(null); // 当前拖拽悬停的树节点（响应式）

// 检查节点是否应该高亮（用于模板中的安全访问）
function isTreeNodeDragOver(data: any): boolean {
  return dragOverTreeNode.value === data;
}

// 判断树节点是否允许拖拽
function allowTreeDrag(node: any): boolean {
  const assetNode = node.data as AssetNode;
  return assetNode && assetNode.isDirectory;
}

// 判断树节点是否允许放置
function allowTreeDrop(draggingNode: any, dropNode: any, type: 'prev' | 'inner' | 'next'): boolean {
  const sourceNode = draggingNode.data as AssetNode;
  const targetNode = dropNode.data as AssetNode;
  
  if (!targetNode || !targetNode.isDirectory) {
    // 更新高亮状态
    dragOverTreeNode.value = null;
    return false;
  }
  
  // 检查是否是从树节点拖拽
  if (sourceNode) {
    // 不能拖拽到自己或自己的子节点中
    if (sourceNode === targetNode || sourceNode.contain(targetNode)) {
      dragOverTreeNode.value = null;
      return false;
    }
    
    // 只允许拖拽到节点内部（作为子节点）
    if (type === 'inner') {
      dragOverTreeNode.value = dropNode.data; // 更新高亮状态
      return true;
    }
    dragOverTreeNode.value = null;
    return false;
  }
  
  // 检查是否是从文件列表拖拽
  if (fileDragData && draggingFile) {
    // 不能拖拽到自己或自己的子文件夹中
    if (draggingFile === targetNode || draggingFile.contain(targetNode)) {
      dragOverTreeNode.value = null;
      return false;
    }
    
    // 只允许拖拽到节点内部（作为子节点）
    if (type === 'inner') {
      dragOverTreeNode.value = dropNode.data; // 更新高亮状态
      return true;
    }
    dragOverTreeNode.value = null;
    return false;
  }
  
  dragOverTreeNode.value = null;
  return false;
}

// 树节点拖拽开始
function onTreeNodeDragStart(node: any) {
  const assetNode = node.data as AssetNode;
  if (!assetNode || !assetNode.isDirectory) {
    return;
  }
  
  treeDragSourceNode = assetNode;
  treeDragData = new DragData();
  assetNode.setdargSource(treeDragData);
  dragOverTreeNode.value = null; // 重置拖拽悬停状态
}

// 树节点拖拽悬停
function onTreeNodeDragOver(draggingNode: any, dropNode: any, event: DragEvent) {
  if (!treeDragData || !dropNode) {
    return;
  }
  
  const sourceNode = draggingNode.data as AssetNode;
  const targetNode = dropNode.data as AssetNode;
  
  // 检查是否允许放置（只允许拖拽到节点内部）
  if (sourceNode && targetNode && targetNode.isDirectory) {
    // 不能拖拽到自己或自己的子节点中
    if (sourceNode !== targetNode && !sourceNode.contain(targetNode)) {
      dragOverTreeNode.value = dropNode.data;
      return;
    }
  }
  
  // 如果是从文件列表拖拽过来的
  if (fileDragData && targetNode && targetNode.isDirectory) {
    if (draggingFile && draggingFile !== targetNode && !draggingFile.contain(targetNode)) {
      dragOverTreeNode.value = dropNode.data;
      return;
    }
  }
  
  dragOverTreeNode.value = null;
}

// 树节点拖拽离开
function onTreeNodeDragLeave(draggingNode: any, dropNode: any, event: DragEvent) {
  // 检查是否真的离开了节点
  const target = event.target as HTMLElement;
  const treeElement = treeRef.value?.$el;
  if (treeElement && !treeElement.contains(target)) {
    dragOverTreeNode.value = null;
  }
}

// 树节点拖拽放置
function onTreeNodeDrop(draggingNode: any, dropNode: any, dropType: 'prev' | 'inner' | 'next', event: DragEvent) {
  event.preventDefault();
  event.stopPropagation();
  
  if (!dropNode) {
    dragOverTreeNode.value = null;
    return;
  }
  
  // 处理树节点拖拽
  if (treeDragData) {
    const targetNode = dropNode.data as AssetNode;
    if (!targetNode || !targetNode.isDirectory) {
      dragOverTreeNode.value = null;
      return;
    }
    
    // 只处理拖拽到节点内部的情况
    if (dropType === 'inner') {
      targetNode.acceptDragDrop(treeDragData);
      // 触发资源树更新
      invalidateAssetTree();
    }
    
    // 清理拖拽状态
    treeDragData = null;
    treeDragSourceNode = null;
  }
  
  // 处理文件列表拖拽到树节点
  if (fileDragData && draggingFile) {
    const targetNode = dropNode.data as AssetNode;
    if (targetNode && targetNode.isDirectory && dropType === 'inner') {
      // 不能拖到自己或自己的子文件夹中
      if (draggingFile !== targetNode && !draggingFile.contain(targetNode)) {
        targetNode.acceptDragDrop(fileDragData);
        // 触发资源树更新
        invalidateAssetTree();
      }
    }
    
    // 清理文件拖拽状态
    onFileDragEnd();
  }
  
  dragOverTreeNode.value = null;
}

// 文件列表拖拽相关
let fileDragData: DragData | null = null;
let draggingFile: AssetNode | null = null;
let isDragOverFileList = ref(false);
let dragOverFolder: AssetNode | null = null;

// 文件拖拽开始
function onFileDragStart(file: AssetNode, event: DragEvent) {
  draggingFile = file;
  fileDragData = new DragData();
  file.setdargSource(fileDragData);
  
  // 设置拖拽效果
  if (event.dataTransfer) {
    event.dataTransfer.effectAllowed = 'move';
  }
}

// 文件拖拽结束
function onFileDragEnd() {
  draggingFile = null;
  fileDragData = null;
  isDragOverFileList.value = false;
  dragOverFolder = null;
  dragOverTreeNode.value = null; // 清理树节点拖拽悬停状态
}

// 文件项拖拽悬停
function onFileItemDragOver(file: AssetNode, event: DragEvent) {
  event.preventDefault();
  event.stopPropagation();
  
  // 如果是内部文件拖拽，且目标是文件夹
  if (fileDragData && file.isDirectory && draggingFile) {
    // 不能拖到自己或自己的子文件夹中
    if (draggingFile !== file && !draggingFile.contain(file)) {
      dragOverFolder = file;
      isDragOverFileList.value = true;
    } else {
      dragOverFolder = null;
    }
  }
  // 如果是树节点拖拽到文件列表
  else if (treeDragData && treeDragSourceNode && file.isDirectory) {
    // 不能拖到自己或自己的子文件夹中
    if (treeDragSourceNode !== file && !treeDragSourceNode.contain(file)) {
      dragOverFolder = file;
      isDragOverFileList.value = true;
    } else {
      dragOverFolder = null;
    }
  }
}

// 文件项拖拽进入
function onFileItemDragEnter(file: AssetNode, event: DragEvent) {
  event.preventDefault();
  event.stopPropagation();
  onFileItemDragOver(file, event);
}

// 文件项拖拽离开
function onFileItemDragLeave(file: AssetNode, event: DragEvent) {
  // 检查是否真的离开了文件项
  const target = event.target as HTMLElement;
  const fileItem = event.currentTarget as HTMLElement;
  if (!fileItem.contains(target)) {
    if (dragOverFolder === file) {
      dragOverFolder = null;
      isDragOverFileList.value = false;
    }
  }
}

// 文件项拖拽放置
async function onFileItemDrop(file: AssetNode, event: DragEvent) {
  event.preventDefault();
  event.stopPropagation();
  
  // 如果是内部文件拖拽，且目标是文件夹
  if (fileDragData && file.isDirectory && draggingFile) {
    try {
      // 不能拖到自己或自己的子文件夹中
      if (draggingFile === file || draggingFile.contain(file)) {
        onFileDragEnd();
        return;
      }
      
      // 调用文件夹的 acceptDragDrop 方法
      file.acceptDragDrop(fileDragData);
      
      // 等待异步操作完成
      await nextTick();
      
      // 触发资源树更新
      invalidateAssetTree();
    } catch (error) {
      console.error('ProjectView: 文件拖拽放置失败', error);
    } finally {
      onFileDragEnd();
    }
  }
  // 如果是树节点拖拽到文件列表
  else if (treeDragData && treeDragSourceNode && file.isDirectory) {
    try {
      // 不能拖到自己或自己的子文件夹中
      if (treeDragSourceNode === file || treeDragSourceNode.contain(file)) {
        treeDragData = null;
        treeDragSourceNode = null;
        dragOverTreeNode.value = null;
        return;
      }
      
      // 调用文件夹的 acceptDragDrop 方法
      file.acceptDragDrop(treeDragData);
      
      // 等待异步操作完成
      await nextTick();
      
      // 触发资源树更新
      invalidateAssetTree();
    } catch (error) {
      console.error('ProjectView: 树节点拖拽到文件列表失败', error);
    } finally {
      treeDragData = null;
      treeDragSourceNode = null;
      dragOverTreeNode.value = null;
    }
  }
}

// 文件列表拖拽悬停（用于拖拽到空白区域）
function onFileListDragOver(event: DragEvent) {
  event.preventDefault();
  
  // 如果是内部文件拖拽，检查是否悬停在当前文件夹上（可以拖到当前文件夹）
  if (fileDragData && assetManager.showFloder && assetManager.showFloder.isDirectory) {
    // 检查是否悬停在文件项上（如果悬停在文件项上，由 onFileItemDragOver 处理）
    const target = event.target as HTMLElement;
    const fileItem = target.closest('.file-item');
    if (!fileItem) {
      // 悬停在空白区域，可以拖到当前文件夹
      dragOverFolder = assetManager.showFloder;
      isDragOverFileList.value = true;
    }
  }
  // 外部文件拖入时，允许拖入到当前文件夹
  else if (assetManager.showFloder && assetManager.showFloder.isDirectory) {
    isDragOverFileList.value = true;
  }
}

// 文件列表拖拽进入
function onFileListDragEnter(event: DragEvent) {
  event.preventDefault();
  onFileListDragOver(event);
}

// 文件列表拖拽离开
function onFileListDragLeave(event: DragEvent) {
  // 检查是否真的离开了文件列表区域
  const target = event.target as HTMLElement;
  if (!fileListRef.value || !fileListRef.value.contains(target)) {
    isDragOverFileList.value = false;
    dragOverFolder = null;
  }
}

// 文件拖拽放置（更新原有的 onFileDrop，用于拖拽到空白区域）
async function onFileDrop(event: DragEvent) {
  event.preventDefault();
  event.stopPropagation();
  
  const dt = event.dataTransfer;
  if (!dt) {
    onFileDragEnd();
    return;
  }
  
  // 优先处理从外部拖入的文件
  const fileList = dt.files;
  if (fileList.length > 0) {
    const files: File[] = [];
    for (let i = 0; i < fileList.length; i++) {
      files.push(fileList[i]);
    }
    
    if (files.length > 0) {
      assetManager.inputFiles(files);
      onFileDragEnd();
      return;
    }
  }
  
  // 处理内部文件拖拽（拖到当前文件夹的空白区域）
  if (fileDragData && dragOverFolder && draggingFile) {
    // 不能拖到自己或自己的子文件夹中
    if (draggingFile === dragOverFolder || draggingFile.contain(dragOverFolder)) {
      onFileDragEnd();
      return;
    }
    
    // 调用文件夹的 acceptDragDrop 方法
    dragOverFolder.acceptDragDrop(fileDragData);
    
    // 触发资源树更新
    invalidateAssetTree();
  }
  
  onFileDragEnd();
}

// 处理显示文件夹变化
function onShowFloderChanged() {
  // 使用 nextTick 确保 editorAsset.showFloder 已经更新
  nextTick(() => {
    updateFolderPath(); // 更新文件夹路径
    updateFileList();
    // 更新树节点选中状态
    if (treeRef.value && assetManager.showFloder) {
      // 使用 assetId 作为 node-key
      treeRef.value.setCurrentKey(assetManager.showFloder.asset.assetId);
    }
  });
}

// 监听过滤变化
watch([includeFilter, excludeFilter], () => {
  updateFileList();
});

// 监听项目资源树失效事件的回调函数
function onProjectViewInvalidate() {
  // 如果资源树监听器还未设置，尝试设置
  if (!assetManager || !assetManager.rootFile) {
    initList();
  } else {
    invalidateAssetTree();
  }
}

onMounted(() => {
  initList();
  
  // 注册适配器，支持旧代码调用
  registerProjectView({
    invalidateAssettree: invalidateAssetTree, // 使用正确的函数名
  });
  
  // 监听显示文件夹变化事件（editorAsset.showFloder 不是响应式对象，需要使用事件监听）
  globalEmitter.on('asset.showFloderChanged', onShowFloderChanged);
  
  // 监听项目资源树失效事件（当项目初始化完成或资源更新时触发）
  globalEmitter.on('projectview.invalidateAssettree', onProjectViewInvalidate);
  
  // 初始化时显示当前文件夹内容和路径
  if (assetManager && assetManager.showFloder) {
    updateFolderPath();
    onShowFloderChanged();
  }
});

onUnmounted(() => {
  // 注销适配器
  unregisterProjectView();
  
  // 移除资源变化监听
  if (assetManager && assetManager.rootFile) {
    assetManager.rootFile.off('openChanged', invalidateAssetTree);
    assetManager.rootFile.off('added', invalidateAssetTree);
    assetManager.rootFile.off('removed', invalidateAssetTree);
  }
  
  // 清理初始化检查定时器（如果有）
  // 注意：这里无法直接清理，因为定时器在 initList 内部
  // 但组件卸载时定时器会自动停止
  
  // 移除事件监听
  globalEmitter.off('asset.showFloderChanged', onShowFloderChanged);
  globalEmitter.off('projectview.invalidateAssettree', onProjectViewInvalidate);
  
  if (isAreaSelecting.value) {
    onMouseUp();
  }
});
</script>

<style scoped>
.project-view {
  display: flex;
  flex-direction: row;
  width: 100%;
  height: 100%;
  /* 使用 VSCode 主题变量 */
  background-color: var(--editor-background);
  color: var(--editor-foreground);
}

.project-view-tree {
  width: 200px;
  min-width: 150px;
  border-right: 1px solid var(--sideBar-border);
  overflow-y: auto;
  padding: 8px;
}

.project-view-content {
  flex: 1;
  display: flex;
  flex-direction: column;
  overflow: hidden;
}

.project-view-path {
  padding: 8px 12px;
  border-bottom: 1px solid var(--sideBar-border, #3d3d3d);
  /* 使用 VSCode 主题变量 */
  background-color: var(--sideBar-background, #2d2d2d);
}

.project-view-filter {
  padding: 8px 12px;
  border-bottom: 1px solid var(--sideBar-border, #3d3d3d);
  display: flex;
  align-items: center;
  /* 使用 VSCode 主题变量 */
  background-color: var(--sideBar-background, #2d2d2d);
}

.project-view-filelist {
  flex: 1;
  overflow-y: auto;
  padding: 8px;
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(80px, 1fr));
  gap: 8px;
  align-content: start;
}

.file-item {
  display: flex;
  flex-direction: column;
  align-items: center;
  padding: 8px;
  border-radius: 4px;
  cursor: pointer;
  user-select: none;
  /* 使用 VSCode 主题变量 */
  background-color: var(--sideBar-background, #2d2d2d);
  border: 1px solid transparent;
}

.file-item:hover {
  /* 使用 VSCode 主题变量 */
  background-color: var(--list-hoverBackground, #2d2d2d);
  border-color: var(--sideBar-border, #3d3d3d);
}

.file-item-selected {
  /* 使用 VSCode 主题变量 */
  background-color: var(--list-activeSelectionBackground, #3d3d3d);
  border-color: var(--button-background, #007acc);
}

.file-item-dragging {
  opacity: 0.5;
  cursor: move;
}

.file-item-drag-over {
  background-color: var(--list-activeSelectionBackground, #1e3a5f) !important;
  border-color: var(--button-background, #007acc) !important;
  border-style: dashed !important;
}

.file-list-drag-over {
  background-color: var(--list-hoverBackground, #2a2a2a);
  border: 2px dashed var(--button-background, #007acc);
}

.file-item-icon {
  margin-bottom: 4px;
}

.file-item-label {
  font-size: 12px;
  text-align: center;
  word-break: break-all;
  max-width: 100%;
  overflow: hidden;
  text-overflow: ellipsis;
  /* 使用 VSCode 主题变量 */
  color: var(--editor-foreground, #cccccc);
}

.project-view-filepath {
  padding: 4px 12px;
  font-size: 12px;
  border-top: 1px solid var(--sideBar-border, #3d3d3d);
  /* 使用 VSCode 主题变量 */
  background-color: var(--sideBar-background, #2d2d2d);
  color: var(--sideBarSectionHeader-foreground, #666666);
}

.tree-node {
  display: flex;
  align-items: center;
  flex: 1;
}

.tree-node-drag-over {
  background-color: var(--list-activeSelectionBackground, #1e3a5f) !important;
  border-radius: 4px;
  padding: 2px 4px;
}

/* 树形组件样式已移至全局主题 global-theme.css */

/* Element Plus Breadcrumb 样式覆盖 */
:deep(.el-breadcrumb) {
  font-size: 12px;
}

:deep(.el-breadcrumb__inner) {
  color: var(--editor-foreground, #cccccc);
}

:deep(.el-breadcrumb__inner:hover) {
  color: var(--button-background, #007acc);
}

/* Phase C：资源浏览器模式切换按钮与虚拟几何资产缩略图网格 */
.project-view-mode {
  display: flex;
  align-items: center;
  gap: 4px;
  margin-left: auto;
}

.project-view-vm {
  padding: 8px 12px;
  border-bottom: 1px solid var(--sideBar-border, #3d3d3d);
  background-color: var(--sideBar-background, #2d2d2d);
  max-height: 38%;
  overflow-y: auto;
}

.vm-grid-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  font-size: 12px;
  font-weight: 600;
  margin-bottom: 6px;
}

.vm-grid-hint {
  color: var(--editor-foreground, #cccccc);
  opacity: 0.6;
  font-weight: 400;
  font-size: 11px;
}

.vm-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(112px, 1fr));
  gap: 8px;
}

.vm-grid-card {
  display: flex;
  flex-direction: column;
  align-items: center;
  padding: 6px;
  border-radius: 4px;
  border: 1px solid transparent;
  background-color: var(--editor-background, #1e1e1e);
  cursor: pointer;
  user-select: none;
}

.vm-grid-card:hover {
  border-color: var(--sideBar-border, #3d3d3d);
}

.vm-grid-card-selected {
  border-color: var(--button-background, #007acc);
  background-color: var(--list-activeSelectionBackground, #1e3a5f);
}

.vm-grid-thumb {
  width: 96px;
  height: 72px;
  object-fit: cover;
  border-radius: 3px;
  background: #0d1118;
}

.vm-grid-name {
  width: 100%;
  margin-top: 4px;
  font-size: 11px;
  text-align: center;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.vm-grid-meta {
  width: 100%;
  font-size: 10px;
  text-align: center;
  opacity: 0.65;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.file-item-thumb {
  width: 48px;
  height: 36px;
  object-fit: cover;
  border-radius: 3px;
  background: #0d1118;
}

.file-list-mode-list {
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.file-list-mode-list .file-item {
  flex-direction: row;
  justify-content: flex-start;
  gap: 8px;
  padding: 4px 8px;
}

.file-list-mode-list .file-item-icon {
  margin-bottom: 0;
}

.file-list-mode-list .file-item-thumb {
  width: 24px;
  height: 18px;
}
</style>

