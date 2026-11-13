<script setup lang="ts">
/**
 * silkpulse 控制台主组件
 *
 * 布局：左侧设备列表，右侧选中设备的 console / network / errors / snapshot 面板
 *
 * 子组件拆分：
 * - AuthPage：登录页
 * - DeviceList：左侧设备列表
 * - InjectPanel：接入代码面板（空状态 + Modal 共用）
 * - ProjectModal：项目管理（仅超管）
 * - AiContextModal：AI 诊断上下文
 */
import { ref, computed, watch, onMounted } from "vue";
import { useRoute, useRouter } from "vue-router";
import { useI18n } from "vue-i18n";
import { useConsoleSocket } from "./composables/useConsoleSocket";
import { useLocale } from "./composables/useLocale";
import { useAuth } from "./composables/useAuth";
import { useTheme } from "./composables/useTheme";
import AuthPage from "./components/AuthPage.vue";
import DeviceList from "./components/DeviceList.vue";
import InjectPanel from "./components/InjectPanel.vue";
import ProjectModal from "./components/ProjectModal.vue";
import AiContextModal from "./components/AiContextModal.vue";
import AgentPromptModal from "./components/AgentPromptModal.vue";
import SnapshotPanel from "./components/SnapshotPanel.vue";
import FeaturePanel from "./components/FeaturePanel.vue";
import ErrorsPanel from "./components/ErrorsPanel.vue";
import NetworkPanel from "./components/NetworkPanel.vue";
import StoragePanel from "./components/StoragePanel.vue";
import DevToolsPanel from "./components/DevToolsPanel.vue";
import ConsolePanel from "./components/ConsolePanel.vue";
import { useResizable } from "./composables/useResizable";
import { openDemoPage as openDemoPageWithAuth } from "./utils/demo";

const { theme, toggleTheme } = useTheme();
const { t, locale } = useI18n();
const { setLocale } = useLocale();

/** 设备列表宽度可拖拽 */
const { width: sidebarWidth, onDragStart: onSidebarResize } = useResizable({
  initial: 288,
  min: 200,
  max: 500,
  direction: "right",
  storageKey: "silkpulse.sidebar-width",
});

const {
  devices,
  logs,
  network,
  errors,
  storageVersion,
  storageUpdateTime,
  storageKeyTimes,
  domChangeVersion,
  domChangeData,
  screenFrame,
  screenShareStatus,
  deviceMouse,
  sendConsoleMessage,
  requestNetworkBody,
  onDevtoolsRelay,
  sendDevtoolsRelay,
  onDeviceReconnect,
  selectedDeviceId,
  connected,
  connect,
  selectDevice,
  setWatchers,
} = useConsoleSocket();

/** ─── 鉴权 ─── */
const {
  apiKey,
  authStatus,
  userRole,
  projectId,
  isPlayground,
  isGuestProject,
  projectExpiresAt,
  saveKey,
  clearKey,
  checkAuthStatus,
  verifyKey,
  guestLogin,
  ensureValidKey,
  guestCreateProject,
  isAuthenticated,
} = useAuth();

/** 是否超管 */
const isAdmin = computed(() => userRole.value === "admin");

/** 当前页面 origin（供 AgentPromptModal 使用，避免模板里直接访问 location） */
const serverOrigin = typeof location !== "undefined" ? location.origin : "";

/** 是否需要显示鉴权页面 */
const needAuth = computed(() => {
  if (!authStatus.value) return false;
  if (!authStatus.value.authEnabled) return false;
  return !isAuthenticated();
});

/** ProjectModal 引用（用于读取项目列表做设备列表映射） */
const projectModalRef = ref<InstanceType<typeof ProjectModal> | null>(null);
/** projectId → 项目名映射 */
const projectNameMap = computed(() => {
  const m: Record<string, string> = {};
  const projects = projectModalRef.value?.projects ?? [];
  for (const p of projects) m[p.id] = p.name;
  return m;
});

/** 当前选中设备对象 */
const selectedDevice = computed(
  () => devices.value.find((d) => d.id === selectedDeviceId.value) ?? null,
);

/** ─── 弹窗状态 ─── */
const showInjectModal = ref(false);
const showProjectModal = ref(false);
const showAiModal = ref(false);
const showAgentModal = ref(false);

/** ─── 首进控制台一次性密钥弹窗 ─── */
/** 游客创建 Key 后自动进入控制台，密钥只展示一次，这里再弹一次防漏存 */
const firstEntryKey = ref<string | null>(null);
const firstKeyCopied = ref(false);

/** 首进弹窗：复制密钥 */
async function copyFirstKey() {
  if (!firstEntryKey.value) return;
  const { copyText } = await import("./utils/clipboard");
  if (await copyText(firstEntryKey.value)) firstKeyCopied.value = true;
}

/** 首进弹窗：关闭（本会话不再弹） */
function dismissFirstKey() {
  firstEntryKey.value = null;
}

/** 移动端 sidebar drawer 开关（窄屏下设备列表以抽屉式展开） */
const sidebarOpen = ref(false);

/** 移动端 header 更多菜单开关 */
const headerMenuOpen = ref(false);

/** 是否开发环境（import.meta.env.DEV 为 Vite 编译期常量，生产构建时死代码消除） */
const isDev = import.meta.env.DEV;

/** 新标签页打开内置 demo 测试页：透传当前项目接入参数（projectId/deviceToken），
 * 打开即自动上线为设备（缺 deviceToken 时鉴权握手失败，设备永远不在线） */
function openDemoPage() {
  void openDemoPageWithAuth({
    authEnabled: !!authStatus.value?.authEnabled,
    projectId: userRole.value === "project" ? projectId.value : undefined,
    isAdmin: userRole.value === "admin",
  });
}

/** 选中设备时自动关闭 sidebar drawer（移动端） */
watch(selectedDeviceId, () => {
  sidebarOpen.value = false;
});

const route = useRoute();
const router = useRouter();

/** 所有合法的 tab id，用于校验 URL query */
const validTabs = [
  "console",
  "element",
  "network",
  "storage",
  "errors",
  "feature",
  "snapshot",
  "devtools",
] as const;

/** 当前激活的面板 —— 初始值从 URL ?tab= 读取，支持复制链接直达 */
const activeTab = ref<(typeof validTabs)[number]>(
  (validTabs as readonly string[]).includes(route.query.tab as string)
    ? (route.query.tab as (typeof validTabs)[number])
    : "console",
);

/** URL → activeTab：外部导航（前进/后退/粘贴链接）时同步 */
watch(
  () => route.query.tab,
  (val) => {
    if (typeof val === "string" && (validTabs as readonly string[]).includes(val)) {
      activeTab.value = val as (typeof validTabs)[number];
    } else if (!val) {
      activeTab.value = "console";
    }
  },
);

/** activeTab → URL：点击切换时用 replace 不污染历史栈 */
watch(activeTab, (val) => {
  if (route.query.tab !== val) {
    router.replace({ query: { ...route.query, tab: val } });
  }
});

/** 面板切换时按需启停远程采集器 */
watch([activeTab, selectedDeviceId], () => {
  const id = selectedDeviceId.value;
  if (!id) return;
  const watchers: string[] = [];
  if (activeTab.value === "storage") watchers.push("storage");
  if (activeTab.value === "element") watchers.push("dom");
  setWatchers(id, watchers);
});

/** 打开 AI 诊断上下文弹窗 */
function openAiContext() {
  showAiModal.value = true;
}

/** 打开接入 Agent 弹窗 */
function openAgent() {
  showAgentModal.value = true;
}

/** AuthPage 的验证回调：保存密钥 -> verify -> 返回结果 */
async function verifyAuthKey(key: string): Promise<boolean> {
  saveKey(key);
  const ok = await verifyKey();
  if (!ok) {
    clearKey();
    return false;
  }
  /** 超管自动加载项目列表 */
  if (userRole.value === "admin" && projectModalRef.value) {
    await projectModalRef.value.loadProjects();
  }
  /** 游客创建后首次进入：读取一次性密钥标记，弹窗重展（读后即焚） */
  try {
    const k = sessionStorage.getItem("silkpulse-new-key");
    if (k) {
      firstEntryKey.value = k;
      sessionStorage.removeItem("silkpulse-new-key");
    }
  } catch {
    /* 无 sessionStorage 时跳过 */
  }
  connect();
  return true;
}

/** 游客一键登录 */
async function handleGuestLogin(): Promise<boolean> {
  const ok = await guestLogin();
  if (!ok) return false;
  connect();
  return true;
}

/** 游客自建项目 Key（AuthPage 调用，创建后返回一次性密钥） */
async function handleGuestCreateProject(name?: string) {
  return guestCreateProject(name);
}

/** 游客在接入面板点「创建我的项目 Key」：清登录态回登录页（AuthPage 有创建入口） */
function handleGoCreateProject() {
  showInjectModal.value = false;
  logout();
}

/** GitHub 开源地址（求 star） */
const GITHUB_URL = "https://github.com/2234839/silkpulse";

/** 游客项目剩余天数（向上取整，用于徽标展示） */
const guestRemainDays = computed(() => {
  if (!projectExpiresAt.value) return undefined;
  const ms = Date.parse(projectExpiresAt.value) - Date.now();
  return ms <= 0 ? 0 : Math.ceil(ms / 86400000);
});

/** 退出登录 */
function logout() {
  clearKey();
  checkAuthStatus();
}

onMounted(async () => {
  /** 刷新鉴权状态并验证 key；key 失效时游客自动续登、项目用户回到登录页 */
  const valid = await ensureValidKey();
  if (apiKey.value && valid && userRole.value === "admin" && projectModalRef.value) {
    await projectModalRef.value.loadProjects();
  }
  if (!needAuth.value) connect();
});
</script>

<template>
  <!-- 鉴权页面 -->
  <AuthPage
    v-if="needAuth"
    :on-verify="verifyAuthKey"
    :on-guest-login="handleGuestLogin"
    :playground-enabled="authStatus?.playgroundEnabled"
    :guest-projects-enabled="authStatus?.guestProjectsEnabled"
    :on-guest-create-project="handleGuestCreateProject"
  />

  <!-- 主界面 -->
  <div v-else class="h-screen flex flex-col">
    <!-- 顶部栏 -->
    <header
      class="bg-gray-900 text-white px-3 sm:px-6 py-2.5 sm:py-3 flex items-center gap-2 sm:gap-4 flex-wrap"
    >
      <!-- 移动端：汉堡菜单按钮（打开设备列表 drawer） -->
      <button
        class="md:hidden p-1.5 rounded text-gray-300 hover:text-white hover:bg-white/10 flex-shrink-0"
        @click="sidebarOpen = true"
        :title="t('shell.openDeviceList')"
      >
        ☰
      </button>
      <h1 class="text-base sm:text-lg font-semibold flex-shrink-0">silkpulse</h1>
      <!-- 副标题：窄屏隐藏 -->
      <span class="hidden lg:inline text-xs text-gray-400">{{ t("shell.subtitle") }}</span>
      <!-- 游客模式标识 -->
      <span
        v-if="isPlayground"
        class="px-2 py-0.5 text-xs rounded-full bg-yellow-900/40 text-yellow-400 border border-yellow-700/40"
        :title="t('shell.guestBadgeTitle')"
        >{{ t("shell.guestBadge") }}</span
      >
      <!-- 游客自建项目标识（临时项目，倒计销毁） -->
      <span
        v-if="isGuestProject"
        class="px-2 py-0.5 text-xs rounded-full bg-green-900/40 text-green-400 border border-green-700/40"
        :title="
          t('shell.guestProjectBadgeTitle', {
            time: projectExpiresAt
              ? new Date(projectExpiresAt).toLocaleString()
              : t('shell.guestProjectExpiresOn'),
          })
        "
        >{{ t("shell.guestProjectBadge")
        }}<template v-if="guestRemainDays !== undefined">
          {{ t("shell.guestProjectDays", { days: guestRemainDays }) }}</template
        ></span
      >
      <span
        class="ml-auto flex items-center gap-1.5 text-xs flex-shrink-0"
        :class="connected ? 'text-green-400' : 'text-red-400'"
      >
        <span
          class="w-2 h-2 rounded-full flex-shrink-0"
          :class="connected ? 'bg-green-400' : 'bg-red-400'"
        />
        <span class="hidden sm:inline">{{
          connected ? t("shell.connected") : t("shell.disconnected")
        }}</span>
      </span>

      <!-- 桌面端：所有按钮平铺 -->
      <div class="hidden md:flex items-center gap-2">
        <button
          @click="toggleTheme"
          class="px-2 py-1 text-xs rounded text-gray-300 hover:text-white hover:bg-white/10"
          :title="theme === 'dark' ? t('shell.toLightTitle') : t('shell.toDarkTitle')"
        >
          {{ theme === "dark" ? "☀️" : "🌙" }}
        </button>
        <button
          @click="setLocale(locale === 'en' ? 'zh' : 'en')"
          class="px-2 py-1 text-xs rounded text-gray-300 hover:text-white hover:bg-white/10"
          :title="t('shell.languageTitle')"
        >
          🌐 {{ t("shell.language") }}
        </button>
        <a
          :href="GITHUB_URL"
          target="_blank"
          rel="noopener noreferrer"
          class="px-2 py-1 text-xs rounded text-gray-300 hover:text-white hover:bg-white/10 flex items-center gap-1"
          :title="t('shell.githubTitle')"
          >⭐ GitHub</a
        >
        <button
          @click="showInjectModal = true"
          class="px-3 py-1.5 text-xs font-medium rounded bg-green-600 text-white hover:bg-green-700 flex items-center gap-1"
          :title="t('shell.addDeviceTitle')"
        >
          {{ t("shell.addDevice") }}
        </button>
        <button
          v-if="isAdmin"
          @click="showProjectModal = true"
          class="px-3 py-1.5 text-xs font-medium rounded bg-purple-600 text-white hover:bg-purple-700 flex items-center gap-1"
          :title="t('shell.projectsTitle')"
        >
          {{ t("shell.projects") }}
        </button>
        <button
          v-if="selectedDevice"
          @click="openAiContext"
          :disabled="showAiModal"
          class="px-3 py-1.5 text-xs font-medium rounded bg-blue-600 text-white hover:bg-blue-700 disabled:opacity-50 flex items-center gap-1.5"
        >
          <span v-if="showAiModal">{{ t("shell.generating") }}</span>
          <span v-else>{{ t("shell.aiContext") }}</span>
        </button>
        <router-link
          to="/tools"
          class="px-3 py-1.5 text-xs font-medium rounded bg-teal-600 text-white hover:bg-teal-700 flex items-center gap-1.5"
          :title="t('shell.toolboxTitle')"
          >{{ t("shell.toolbox") }}</router-link
        >
        <router-link
          to="/blog"
          class="px-3 py-1.5 text-xs font-medium rounded bg-orange-600 text-white hover:bg-orange-700 flex items-center gap-1.5"
          :title="t('shell.blogTitle')"
          >📝 Blog</router-link
        >
        <button
          @click="openAgent"
          class="px-3 py-1.5 text-xs font-medium rounded bg-indigo-600 text-white hover:bg-indigo-700 flex items-center gap-1.5"
          :title="t('shell.agentTitle')"
        >
          {{ t("shell.agent") }}
        </button>
        <button
          v-if="authStatus?.authEnabled && apiKey"
          @click="logout"
          class="px-2 py-1 text-xs rounded text-gray-300 hover:text-white hover:bg-white/10"
          :title="t('shell.signOutTitle')"
        >
          {{ t("shell.signOut") }}
        </button>
      </div>

      <!-- 移动端：折叠菜单 -->
      <div class="md:hidden relative flex-shrink-0">
        <button
          @click="headerMenuOpen = !headerMenuOpen"
          class="p-1.5 rounded text-gray-300 hover:text-white hover:bg-white/10"
        >
          ⚙️
        </button>
        <!-- 外部点击关闭遮罩 -->
        <div v-if="headerMenuOpen" class="fixed inset-0 z-40" @click="headerMenuOpen = false" />
        <div
          v-if="headerMenuOpen"
          class="absolute right-0 top-full mt-1 bg-gray-800 border border-gray-700 rounded-lg shadow-xl py-1 min-w-[160px] z-50"
          @click="headerMenuOpen = false"
        >
          <button
            @click="toggleTheme"
            class="w-full text-left px-3 py-2 text-xs text-gray-300 hover:bg-white/10"
          >
            {{ theme === "dark" ? t("shell.toLight") : t("shell.toDark") }}
          </button>
          <button
            @click="setLocale(locale === 'en' ? 'zh' : 'en')"
            class="w-full text-left px-3 py-2 text-xs text-gray-300 hover:bg-white/10"
            :title="t('shell.languageTitle')"
          >
            🌐 {{ t("shell.language") }}
          </button>
          <a
            :href="GITHUB_URL"
            target="_blank"
            rel="noopener noreferrer"
            class="w-full text-left px-3 py-2 text-xs text-gray-300 hover:bg-white/10 block"
            >{{ t("shell.githubStar") }}</a
          >
          <button
            @click="showInjectModal = true"
            class="w-full text-left px-3 py-2 text-xs text-gray-300 hover:bg-white/10"
          >
            {{ t("shell.addDevice") }}
          </button>
          <button
            v-if="isAdmin"
            @click="showProjectModal = true"
            class="w-full text-left px-3 py-2 text-xs text-gray-300 hover:bg-white/10"
          >
            {{ t("shell.projects") }}
          </button>
          <button
            v-if="selectedDevice"
            @click="openAiContext"
            :disabled="showAiModal"
            class="w-full text-left px-3 py-2 text-xs text-gray-300 hover:bg-white/10 disabled:opacity-50"
          >
            {{ t("shell.aiContext") }}
          </button>
          <router-link
            to="/tools"
            @click="headerMenuOpen = false"
            class="w-full text-left px-3 py-2 text-xs text-gray-300 hover:bg-white/10 block"
            >{{ t("shell.toolbox") }}</router-link
          >
          <router-link
            to="/blog"
            @click="headerMenuOpen = false"
            class="w-full text-left px-3 py-2 text-xs text-gray-300 hover:bg-white/10 block"
            >📝 Blog</router-link
          >
          <button
            @click="openAgent"
            class="w-full text-left px-3 py-2 text-xs text-gray-300 hover:bg-white/10"
          >
            {{ t("shell.agentConnect") }}
          </button>
          <button
            v-if="authStatus?.authEnabled && apiKey"
            @click="logout"
            class="w-full text-left px-3 py-2 text-xs text-gray-300 hover:bg-white/10"
          >
            {{ t("shell.signOutMenu") }}
          </button>
        </div>
      </div>
    </header>

    <div class="flex-1 flex overflow-hidden relative">
      <!-- 移动端 sidebar 遮罩（不覆盖 header） -->
      <div
        v-if="sidebarOpen"
        class="md:hidden absolute inset-0 bg-black/50 z-30"
        @click="sidebarOpen = false"
      />
      <!-- DeviceList：桌面端固定显示，移动端 drawer -->
      <div
        class="flex-shrink-0 md:flex static md:relative z-40 h-full"
        :class="sidebarOpen ? 'flex' : 'hidden md:flex'"
        :style="{ width: sidebarOpen ? undefined : sidebarWidth + 'px' }"
      >
        <DeviceList
          :devices="devices"
          :selected-device-id="selectedDeviceId"
          :is-admin="isAdmin"
          :project-name-map="projectNameMap"
          :class="sidebarOpen ? 'fixed md:static inset-y-0 left-0 shadow-2xl' : ''"
          @select="selectDevice"
        />
      </div>
      <!-- 拖拽手柄：桌面端显示 -->
      <div
        class="hidden md:flex w-1 cursor-col-resize bg-base hover:bg-blue-400/40 active:bg-blue-500 transition-colors flex-shrink-0"
        @mousedown="onSidebarResize"
      />

      <main class="flex-1 flex flex-col overflow-hidden">
        <template v-if="selectedDeviceId">
          <nav class="flex border-b border-base bg-surface overflow-x-auto">
            <button
              v-for="tab in [
                'console',
                'element',
                'network',
                'storage',
                'errors',
                'feature',
                'snapshot',
                'devtools',
              ] as const"
              :key="tab"
              @click="activeTab = tab"
              class="px-4 py-2 text-sm font-medium border-b-2 flex items-center gap-1.5"
              :class="
                activeTab === tab
                  ? 'border-blue-500 text-blue-600 dark:text-blue-400'
                  : 'border-transparent text-muted hover:text-primary'
              "
            >
              {{
                tab === "console"
                  ? "Console"
                  : tab === "network"
                    ? "Network"
                    : tab === "errors"
                      ? "Errors"
                      : tab === "snapshot"
                        ? "Snapshot"
                        : tab === "element"
                          ? "Chrome DevTools"
                          : tab === "feature"
                            ? "Feature"
                            : tab === "devtools"
                              ? "DevTools"
                              : "Storage"
              }}
              <span
                v-if="tab === 'console' && logs.length > 0"
                class="text-xs px-1.5 py-0.5 rounded bg-blue-soft text-secondary"
                >{{ logs.length }}</span
              >
              <span
                v-else-if="tab === 'network' && network.length > 0"
                class="text-xs px-1.5 py-0.5 rounded bg-blue-soft text-secondary"
                >{{ network.length }}</span
              >
              <span
                v-else-if="tab === 'errors' && errors.length > 0"
                class="text-xs px-1.5 py-0.5 rounded font-medium"
                :class="
                  activeTab === 'errors'
                    ? 'bg-red-600 text-white'
                    : 'bg-red-100 text-red-600 dark:bg-red-900/30 dark:text-red-400'
                "
                >{{ errors.length }}</span
              >
            </button>
          </nav>

          <!-- Console 页签 = 自有轻量日志面板（快速过滤/搜索）；
               需要完整 Console 能力（对象展开/堆栈/交互执行）去 Chrome DevTools
               页签，其本身含 Console 面板 -->
          <template v-if="activeTab === 'console'">
            <ConsolePanel :logs="logs" :device-id="selectedDeviceId" />
          </template>
          <!-- Chrome DevTools 页签 = 官方 Elements 面板（chobitsu 桥接，锁定 elements dock）。
               常驻挂载 + v-show 保活：iframe/连接/展开状态在切 tab 时不销毁不重载 -->
          <DevToolsPanel
            v-show="activeTab === 'element'"
            :device-id="selectedDeviceId"
            locked-plugin="elements"
            :on-relay="onDevtoolsRelay"
            :on-reconnect="onDeviceReconnect"
            :send="sendDevtoolsRelay"
            class="flex-1"
          />
          <NetworkPanel
            v-if="activeTab === 'network'"
            :network="network"
            :device-id="selectedDeviceId"
            :request-body="requestNetworkBody"
          />
          <ErrorsPanel v-else-if="activeTab === 'errors'" :errors="errors" />
          <FeaturePanel v-else-if="activeTab === 'feature'" :device-id="selectedDeviceId" />
          <SnapshotPanel v-else-if="activeTab === 'snapshot'" :device-id="selectedDeviceId" />
          <StoragePanel
            v-else-if="activeTab === 'storage'"
            :device-id="selectedDeviceId"
            :storage-version="storageVersion"
            :storage-update-time="storageUpdateTime"
            :storage-key-times="storageKeyTimes"
          />
          <DevToolsPanel
            v-else-if="activeTab === 'devtools'"
            :device-id="selectedDeviceId"
            :frameworks="selectedDevice?.frameworks"
            :on-relay="onDevtoolsRelay"
            :on-reconnect="onDeviceReconnect"
            :send="sendDevtoolsRelay"
          />
        </template>

        <div v-else class="flex-1 flex items-center justify-center text-faint overflow-y-auto">
          <div class="text-center max-w-lg w-full px-6 py-8">
            <p class="text-sm mb-6">{{ t("shell.emptySelectDevice") }}</p>
            <div class="bg-surface border border-base rounded-lg p-4 text-left">
              <h3 class="text-sm font-semibold text-primary mb-3">
                {{ t("shell.emptyAddDeviceTitle") }}
              </h3>
              <InjectPanel @go-create-project="handleGoCreateProject" />
            </div>
          </div>
        </div>
      </main>
    </div>

    <div
      v-if="showInjectModal"
      class="fixed inset-0 bg-black/40 flex items-center justify-center z-50"
      @click.self="showInjectModal = false"
    >
      <div
        class="bg-surface rounded-lg shadow-xl w-full max-w-[560px] mx-4 max-h-[80vh] flex flex-col"
      >
        <InjectPanel
          closable
          @close="showInjectModal = false"
          @go-create-project="handleGoCreateProject"
        />
      </div>
    </div>

    <ProjectModal ref="projectModalRef" v-model="showProjectModal" />

    <!-- 首进控制台：一次性密钥提醒弹窗（游客创建 Key 后自动进入时展示） -->
    <div
      v-if="firstEntryKey"
      class="fixed inset-0 bg-black/50 flex items-center justify-center z-[60]"
      @click.self="dismissFirstKey"
    >
      <div class="bg-surface rounded-lg shadow-xl w-full max-w-[480px] mx-4 p-5">
        <h3 class="text-sm font-semibold text-primary mb-2">{{ t("shell.firstKeyTitle") }}</h3>
        <p class="text-xs text-amber-600 dark:text-amber-400 font-medium mb-1">
          {{ t("shell.firstKeyWarning") }}
        </p>
        <p class="text-[11px] text-faint mb-3">
          {{ t("shell.firstKeyHint") }}
        </p>
        <code
          class="block px-3 py-2 text-xs bg-base border border-base rounded font-mono break-all text-primary select-all mb-3"
          >{{ firstEntryKey }}</code
        >
        <div class="flex gap-2 justify-end">
          <button
            @click="copyFirstKey"
            :class="
              firstKeyCopied
                ? 'bg-green-600 text-white'
                : 'bg-elevated text-secondary bg-elevated-hover'
            "
            class="px-3 py-1.5 rounded text-xs font-medium transition"
          >
            {{ firstKeyCopied ? t("common.copied") : t("shell.copyKey") }}
          </button>
          <button
            @click="dismissFirstKey"
            class="px-3 py-1.5 rounded text-xs font-medium bg-blue-600 text-white hover:bg-blue-700 transition"
          >
            {{ t("shell.firstKeySaved") }}
          </button>
        </div>
      </div>
    </div>

    <AiContextModal
      v-if="selectedDevice"
      v-model="showAiModal"
      :device-id="selectedDevice.id"
      :device="selectedDevice"
      :title="selectedDevice.title"
      :url="selectedDevice.url"
      :errors="errors"
      :network="network"
      :logs="logs"
    />

    <AgentPromptModal
      v-model="showAgentModal"
      :server-url="serverOrigin"
      :api-key="apiKey || ''"
      :is-guest-project="isGuestProject"
      :project-expires-at="projectExpiresAt"
    />
  </div>
</template>
