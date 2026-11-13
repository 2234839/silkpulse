<script setup lang="ts">
/**
 * SnapshotPanel —— 页面快照（compact 文本）
 *
 * AI 友好的页面结构文本快照，支持行级搜索过滤。
 * 布局框图预览已移至 Element 面板（与 DOM 树联动）。
 */
import { ref, computed, watch } from "vue";
import { useI18n } from "vue-i18n";
import { useSnapshot } from "../composables/useSnapshot";
import { copyText } from "../utils/clipboard";
import { apiFetch } from "../utils/api";
import ScreenshotViewer from "./ScreenshotViewer.vue";

const props = defineProps<{
  /** 当前选中设备 id */
  deviceId: string;
}>();

const { snapshotText, loading: snapLoading, fetchSnapshot } = useSnapshot();

const { t } = useI18n();

/** 进入面板时拉取快照（deviceId 变化时也重拉） */
watch(
  () => props.deviceId,
  (id) => {
    if (id) fetchSnapshot(id);
  },
  { immediate: true },
);

/**
 * 行级搜索过滤
 *
 * 快照几百字符压缩整页结构，诊断"某个按钮在哪""表单有没有 disabled"时，
 * 输入关键词只显示匹配行，快速定位元素。
 */
const snapshotSearch = ref("");
const filteredSnapshotLines = computed(() => {
  const q = snapshotSearch.value.trim().toLowerCase();
  if (!q) return null;
  return snapshotText.value.split("\n").filter((line) => line.toLowerCase().includes(q));
});

/** 复制状态 */
const snapCopyState = ref<"idle" | "copied">("idle");
async function copySnapshot() {
  await copyText(snapshotText.value);
  snapCopyState.value = "copied";
  setTimeout(() => {
    snapCopyState.value = "idle";
  }, 1500);
}

/** 刷新快照 */
function refreshSnapshot() {
  if (props.deviceId) fetchSnapshot(props.deviceId);
}

/** ─── 截图 ─── */
/** 截图 loading 状态 */
const screenshotLoading = ref(false);
/** 截图 objectURL */
const screenshotUrl = ref<string | null>(null);
/** 截图失败原因（展示在面板上，不再静默吞掉） */
const screenshotError = ref<string>("");
/** 截图放大 dialog 是否显示 */
const screenshotDialogVisible = ref(false);
/** 正在截图的元素 idx（行级截图按钮 loading） */
const elementShotLoadingIdx = ref<number | null>(null);

/**
 * 打开截图查看器（拉取二进制响应 → objectURL → dialog）
 *
 * 整页截图与节点截图共用：res 已确认 ok 后传入。
 */
function openScreenshotViewer(res: Response) {
  return res.blob().then((blob) => {
    screenshotUrl.value = URL.createObjectURL(blob);
    screenshotDialogVisible.value = true;
  });
}
/**
 * 从失败响应提取可读错误信息
 */
async function readScreenshotError(res: Response): Promise<string> {
  const text = await res.text().catch(() => "unknown error");
  try {
    return JSON.parse(text).error ?? text;
  } catch {
    return text;
  }
}

/**
 * 截取远端页面当前视口的整页截图
 *
 * 复用 /api/devices/:id/screenshot 接口（不传 idx = 整个 viewport），
 * 返回二进制图片存为 objectURL，在 dialog 中展示。
 */
async function takeScreenshot() {
  if (!props.deviceId) return;
  /** 清理旧截图与旧错误 */
  if (screenshotUrl.value) {
    URL.revokeObjectURL(screenshotUrl.value);
    screenshotUrl.value = null;
  }
  screenshotError.value = "";
  screenshotLoading.value = true;
  try {
    const res = await apiFetch(
      /** cache-bust：历史上错误响应缺 Cache-Control 被浏览器缓存过（410 毒缓存），
       * 加时间戳参数让每次截图都走网络，不再被缓存回放毒害 */
      `/api/devices/${props.deviceId}/screenshot?format=png&scale=2&_=${Date.now()}`,
    );
    if (!res.ok) {
      screenshotError.value = await readScreenshotError(res);
      return;
    }
    await openScreenshotViewer(res);
  } catch (err) {
    screenshotError.value = err instanceof Error ? err.message : String(err);
    console.error("[screenshot error]", err);
  } finally {
    screenshotLoading.value = false;
  }
}

/**
 * 截取快照行对应元素的单独截图（idx 参数复用同一 screenshot 接口）
 */
async function takeElementScreenshot(idx: number) {
  if (!props.deviceId || elementShotLoadingIdx.value != null) return;
  if (screenshotUrl.value) {
    URL.revokeObjectURL(screenshotUrl.value);
    screenshotUrl.value = null;
  }
  screenshotError.value = "";
  elementShotLoadingIdx.value = idx;
  try {
    const res = await apiFetch(
      `/api/devices/${props.deviceId}/screenshot?idx=${idx}&format=png&scale=2&_=${Date.now()}`,
    );
    if (!res.ok) {
      screenshotError.value = await readScreenshotError(res);
      return;
    }
    await openScreenshotViewer(res);
  } catch (err) {
    screenshotError.value = err instanceof Error ? err.message : String(err);
    console.error("[element screenshot error]", err);
  } finally {
    elementShotLoadingIdx.value = null;
  }
}

/** 点击快照行 → 远端页面滚动到该元素并闪烁高亮（文本快照与元素联动） */
async function locateElement(line: string): Promise<void> {
  if (!props.deviceId) return;
  const m = line.match(/#(\d+)/);
  if (!m) return;
  const idx = m[1];
  try {
    await apiFetch(`/api/devices/${props.deviceId}/exec`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        code: `const el=__silkpulse_elements[${idx}];if(!el)throw new Error('idx=${idx} 不存在，先 __silkpulse_snapshot()');__silkpulse_scrollIntoView(${idx});el.style.outline='3px solid #f59e0b';setTimeout(()=>{el.style.outline=''},1500);'ok'`,
      }),
    });
  } catch {
    /** 定位失败静默（设备可能刚离线） */
  }
}
</script>

<template>
  <div class="flex-1 flex flex-col overflow-hidden bg-base">
    <!-- 工具栏 -->
    <div class="flex items-center gap-2 px-4 py-2 border-b border-base bg-surface flex-wrap">
      <input
        v-model="snapshotSearch"
        :placeholder="t('snapshotPanel.searchPlaceholder')"
        class="flex-1 min-w-[120px] px-2 py-0.5 text-xs border border-input rounded bg-input text-primary focus:outline-none focus:border-blue-400"
      />
      <span v-if="filteredSnapshotLines" class="text-xs text-faint whitespace-nowrap">{{
        t("snapshotPanel.linesCount", filteredSnapshotLines.length)
      }}</span>

      <div class="ml-auto flex items-center gap-2">
        <button
          @click="copySnapshot"
          class="px-2 py-0.5 text-xs rounded border border-base bg-elevated hover:bg-elevated-hover text-secondary whitespace-nowrap"
        >
          {{ snapCopyState === "copied" ? t("common.copied") : t("common.copy") }}
        </button>
        <button
          @click="takeScreenshot"
          :disabled="screenshotLoading || !deviceId"
          class="px-2 py-0.5 text-xs rounded border border-base bg-elevated hover:bg-elevated-hover text-secondary whitespace-nowrap disabled:opacity-50"
        >
          {{ screenshotLoading ? t("snapshotPanel.screenshotLoading") : t("snapshotPanel.screenshot") }}
        </button>
        <button
          @click="refreshSnapshot"
          class="px-2 py-0.5 text-xs rounded border border-base bg-elevated hover:bg-elevated-hover text-secondary whitespace-nowrap"
        >
          {{ t("snapshotPanel.refresh") }}
        </button>
      </div>
    </div>

    <!-- 截图失败提示 -->
    <div
      v-if="screenshotError"
      class="px-4 py-2 text-xs text-red-500 bg-red-500/10 border-b border-red-500/20"
    >
      {{ t("snapshotPanel.screenshotFailed") }}：{{ screenshotError }}
    </div>

    <!-- 快照文本 -->
    <div class="flex-1 overflow-auto">
      <div v-if="snapLoading" class="text-faint text-center py-8">
        {{ t("snapshotPanel.loading") }}
      </div>
      <div v-else class="p-4">
        <pre v-if="filteredSnapshotLines" class="text-xs font-mono text-primary whitespace-pre-wrap">{{
          filteredSnapshotLines.join("\n")
        }}</pre>
        <template v-else>
          <!-- 每行一个元素，点击联动远端定位（提取行内 #idx 滚动 + 高亮），
               行尾 hover 出现 📸 截图按钮（只截该节点） -->
          <div
            v-for="(line, i) in snapshotText.split('\n')"
            :key="i"
            class="group text-xs font-mono text-primary whitespace-pre-wrap rounded px-1 cursor-pointer hover:bg-blue-500/10 flex items-center"
            :title="line.includes('#') ? t('snapshotPanel.clickToLocate') : ''"
            @click="locateElement(line)"
          ><span class="flex-1">{{ line }}</span><button
              v-if="/#\d+/.test(line)"
              class="opacity-0 group-hover:opacity-100 shrink-0 px-1 text-[10px] rounded border border-base bg-elevated hover:bg-elevated-hover text-secondary"
              :disabled="elementShotLoadingIdx != null"
              :title="t('snapshotPanel.elementScreenshot')"
              @click.stop="takeElementScreenshot(Number(line.match(/#(\d+)/)![1]))"
            >{{ elementShotLoadingIdx === Number(line.match(/#(\d+)/)![1]) ? "⏳" : "📸" }}</button></div>
        </template>
        <div
          v-if="filteredSnapshotLines && filteredSnapshotLines.length === 0"
          class="text-faint text-center py-8 text-sm"
        >
          {{ t("snapshotPanel.noMatch") }}
        </div>
      </div>
    </div>

    <!-- 截图查看器（滚轮缩放 / 拖拽平移 / 下载） -->
    <ScreenshotViewer
      :src="screenshotUrl ?? ''"
      :visible="screenshotDialogVisible && !!screenshotUrl"
      @close="screenshotDialogVisible = false"
    />
  </div>
</template>
