<script setup lang="ts">
/**
 * ScreenshotViewer —— 截图查看器（全屏 overlay）
 *
 * 支持滚轮缩放（以鼠标位置为中心）、拖拽平移、双击切换适应/原始尺寸、
 * 工具栏缩放按钮、下载。按 Esc 或点击背景关闭。
 */
import { ref, watch, computed, onMounted, onBeforeUnmount } from "vue";
import { useI18n } from "vue-i18n";

const props = defineProps<{
  /** 图片 objectURL / src */
  src: string;
  /** 是否显示 */
  visible: boolean;
}>();

const emit = defineEmits<{
  (e: "close"): void;
}>();

const { t } = useI18n();

/** 当前缩放比例 */
const scale = ref(1);
/** 平移偏移（px） */
const tx = ref(0);
const ty = ref(0);
/** 图片原始尺寸 */
const naturalW = ref(0);
const naturalH = ref(0);
/** 容器尺寸（视口） */
const viewW = ref(0);
const viewH = ref(0);

/** 下限要足够小：整页长截图在适应窗口后比例可能低于 0.1 */
const MIN_SCALE = 0.02;
const MAX_SCALE = 8;

/** 正在拖拽 */
let dragging = false;
let dragStartX = 0;
let dragStartY = 0;
let dragStartTx = 0;
let dragStartTy = 0;

const stageRef = ref<HTMLElement | null>(null);

/** 计算适应窗口的比例 */
function fitScale(): number {
  if (!naturalW.value || !viewW.value || !viewH.value) return 1;
  const pad = 32;
  return Math.min(
    (viewW.value - pad) / naturalW.value,
    (viewH.value - pad) / naturalH.value,
  );
}

/**
 * 以某视口点为中心缩放
 *
 * 图片用 flex 居中 + translate(tx,ty) 平移，图像点与屏幕点的映射：
 *   screen = stageCenter + translate + (imgPoint - imgCenter) * scale
 * 保持 cursor 处图像点不动的反解即为下方公式。
 */
function zoomAt(cx: number, cy: number, next: number) {
  const clamped = Math.min(MAX_SCALE, Math.max(MIN_SCALE, next));
  const prev = scale.value;
  if (clamped === prev) return;
  const stage = stageRef.value;
  if (!stage) {
    scale.value = clamped;
    return;
  }
  const rect = stage.getBoundingClientRect();
  const scx = rect.left + rect.width / 2;
  const scy = rect.top + rect.height / 2;
  /** 鼠标指向的图像坐标（以图像中心为原点） */
  const ix = (cx - scx - tx.value) / prev;
  const iy = (cy - scy - ty.value) / prev;
  scale.value = clamped;
  tx.value = cx - scx - ix * clamped;
  ty.value = cy - scy - iy * clamped;
}

/** 重置为适应窗口居中（居中交给 flex，偏移归零） */
function fit() {
  /** img load 回调时 stage 可能刚挂载，重新量一次视口，避免用 0 尺寸算出负缩放 */
  measure();
  scale.value = fitScale();
  tx.value = 0;
  ty.value = 0;
}

/** 重置为 1:1 居中 */
function actual() {
  measure();
  scale.value = 1;
  tx.value = 0;
  ty.value = 0;
}

/** 工具栏缩放步进（以视口中心为锚） */
function zoomStep(factor: number) {
  zoomAt(viewW.value / 2, viewH.value / 2, scale.value * factor);
}

function onWheel(e: WheelEvent) {
  e.preventDefault();
  const factor = e.deltaY < 0 ? 1.15 : 1 / 1.15;
  zoomAt(e.clientX, e.clientY, scale.value * factor);
}

function onPointerDown(e: PointerEvent) {
  dragging = true;
  dragStartX = e.clientX;
  dragStartY = e.clientY;
  dragStartTx = tx.value;
  dragStartTy = ty.value;
  (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
}

function onPointerMove(e: PointerEvent) {
  if (!dragging) return;
  tx.value = dragStartTx + (e.clientX - dragStartX);
  ty.value = dragStartTy + (e.clientY - dragStartY);
}

function onPointerUp() {
  dragging = false;
}

function onDoubleClick() {
  /** 双击在适应态与 1:1 之间切换 */
  if (Math.abs(scale.value - fitScale()) < 0.01) {
    actual();
  } else {
    fit();
  }
}

function onKeydown(e: KeyboardEvent) {
  if (e.key === "Escape") emit("close");
}

/** 图片加载完成后记录原始尺寸并适应窗口 */
function onImgLoad(e: Event) {
  const img = e.target as HTMLImageElement;
  naturalW.value = img.naturalWidth;
  naturalH.value = img.naturalHeight;
  fit();
}

/** 更新视口尺寸 */
function measure() {
  if (stageRef.value) {
    viewW.value = stageRef.value.clientWidth;
    viewH.value = stageRef.value.clientHeight;
  }
}

/** 显示时重置视图 */
watch(
  () => props.visible,
  (v) => {
    if (v) {
      measure();
      scale.value = 1;
      tx.value = 0;
      ty.value = 0;
      naturalW.value = 0;
      naturalH.value = 0;
      document.addEventListener("keydown", onKeydown);
    } else {
      document.removeEventListener("keydown", onKeydown);
    }
  },
);

onMounted(() => {
  window.addEventListener("resize", measure);
  if (props.visible) {
    measure();
    document.addEventListener("keydown", onKeydown);
  }
});

onBeforeUnmount(() => {
  window.removeEventListener("resize", measure);
  document.removeEventListener("keydown", onKeydown);
});

/** 下载图片 */
function download() {
  const a = document.createElement("a");
  a.href = props.src;
  a.download = `screenshot-${Date.now()}.png`;
  a.click();
}

const scalePercent = computed(() => Math.round(scale.value * 100) + "%");
</script>

<template>
  <Teleport to="body">
    <div
      v-if="visible"
      class="fixed inset-0 bg-black/85 z-[100] flex flex-col select-none"
    >
      <!-- 工具栏 -->
      <div
        class="flex items-center justify-center gap-1 py-2 bg-black/50 text-white/90 text-xs shrink-0"
        @wheel.stop
      >
        <button
          @click="zoomStep(1 / 1.25)"
          class="w-7 h-7 rounded hover:bg-white/15 text-base"
          title="-"
        >
          −
        </button>
        <span class="w-12 text-center font-mono tabular-nums">{{ scalePercent }}</span>
        <button
          @click="zoomStep(1.25)"
          class="w-7 h-7 rounded hover:bg-white/15 text-base"
          title="+"
        >
          +
        </button>
        <div class="w-px h-4 bg-white/25 mx-1"></div>
        <button
          @click="fit"
          class="px-2 h-7 rounded hover:bg-white/15"
          :title="t('imageViewer.fit')"
        >
          {{ t("imageViewer.fit") }}
        </button>
        <button
          @click="actual"
          class="px-2 h-7 rounded hover:bg-white/15"
          title="1:1"
        >
          1:1
        </button>
        <div class="w-px h-4 bg-white/25 mx-1"></div>
        <button
          @click="download"
          class="w-7 h-7 rounded hover:bg-white/15"
          :title="t('imageViewer.download')"
        >
          ⬇
        </button>
      </div>

      <!-- 图像舞台：flex 居中 + 拖拽平移 + 滚轮缩放；松开鼠标的 click 不关闭（只允许 ✕ / Esc 关闭） -->
      <div
        ref="stageRef"
        class="flex-1 overflow-hidden cursor-grab active:cursor-grabbing relative flex items-center justify-center"
        @wheel="onWheel"
        @pointerdown="onPointerDown"
        @pointermove="onPointerMove"
        @pointerup="onPointerUp"
        @pointercancel="onPointerUp"
        @dblclick="onDoubleClick"
      >
        <img
          :src="src"
          class="max-w-none shrink-0 will-change-transform"
          :class="dragging ? '' : 'transition-transform duration-100'"
          :style="{
            transform: `translate(${tx}px, ${ty}px) scale(${scale})`,
            width: naturalW ? naturalW + 'px' : 'auto',
          }"
          draggable="false"
          @load="onImgLoad"
          @dragstart.prevent
          :alt="t('imageViewer.alt')"
        />
      </div>

      <!-- 关闭 -->
      <button
        @click="emit('close')"
        class="absolute top-2 right-3 text-white/70 hover:text-white text-2xl px-3 shrink-0"
        :title="t('imageViewer.close')"
      >
        ✕
      </button>
      <div class="text-center text-white/40 text-[10px] pb-1.5 shrink-0">
        {{ t("imageViewer.hint") }}
      </div>
    </div>
  </Teleport>
</template>
