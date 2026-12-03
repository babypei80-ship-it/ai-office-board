(function () {
  'use strict';

  const DEFAULT_POLL_INTERVAL_MS = 5000;
  const MAX_BACKOFF_MS = 60000;
  const FETCH_TIMEOUT_MS = 9000;
  const CONFIG_URL = './config/characters.json';
  const MANIFEST_URL = './assets/manifest.json';
  const RUNTIME_CONFIG_URL = './config/runtime.json';
  const WALK_GRID_URL = './config/walk-grid.json';
  const WALK_CYCLES_URL = './config/walk-cycles.json';

  const DEFAULT_RUNTIME_CONFIG = {
    mode: 'local',
    local_status_dir: '../status/',
    api_base: '',
    poll_interval_ms: DEFAULT_POLL_INTERVAL_MS,
    token_storage_key: 'ai-office-view-token',
    vapid_public_key: '',
  };

  const VALID_STATUSES = new Set([
    'idle',
    'running',
    'waiting',
    'blocked',
    'billing',
    'done',
    'offline',
  ]);

  const STATUS_META = {
    running: { label: '进行中', icon: '⚙️' },
    waiting: { label: '等待确认', icon: '⏳' },
    blocked: { label: '卡住', icon: '⛔' },
    billing: { label: '欠费', icon: '🪙', bubbleText: '欠费/没额度了' },
    done: { label: '已完成', icon: '✅', bubbleText: '已完成' },
    idle: { label: '空闲', icon: '💤' },
    offline: { label: '未接入', icon: '🔌', bubbleText: '未接入' },
  };

  const ATTENTION_PRIORITY = {
    blocked: 0,
    billing: 1,
    waiting: 2,
  };

  const FALLBACK_GRADIENTS = [
    'linear-gradient(135deg, #3b6fd4, #264891)',
    'linear-gradient(135deg, #2d8f7b, #1b5c4f)',
    'linear-gradient(135deg, #7d53b8, #4d3078)',
    'linear-gradient(135deg, #c98a3b, #8a5321)',
    'linear-gradient(135deg, #3c9c92, #246962)',
    'linear-gradient(135deg, #e06a3b, #b23c22)',
  ];

  const urlParams = new URLSearchParams(window.location.search);
  const isSampleMode = urlParams.get('sample') === '1';
  const isDemoWalk = isSampleMode && urlParams.get('demo_walk') === '1';

  // “可能过期”：判断逻辑与阈值常量都在 stale.js；这里只负责按状态挂样式和标签（不改状态值）
  const Stale = window.StaleCheck || null;
  const pageLoadedAtMs = Date.now();
  /** 当前时间；?sample=1 用样例时钟，让样例数据里只有刻意放的几条过期。 */
  function nowMs() {
    return isSampleMode && Stale ? Stale.sampleNowMs(Date.now() - pageLoadedAtMs) : Date.now();
  }
  function isStateStale(state) {
    return Boolean(Stale && state && Stale.isStale(state.status, state.updated_at, nowMs()));
  }
  const DEMO_WALK_MEMBER_ID = 'workbuddy';
  const DEMO_SIT_MEMBER_ID = 'github';
  const DEMO_SIT_SPOT_ID = 'stool_left';
  const DEMO_WALK_NODES = ['wp_west_south', 'aisle_desk_south', 'wp_east_south'];
  const DEMO_WALK_INSTABOX_ID = 'instabox';
  const DEMO_WALK_INSTABOX_NODES = [
    'aisle_rooms_col',
    'aisle_hub',
    'wp_west_south',
    'aisle_desk_south',
    'wp_east_south',
  ];
  const DEMO_WALK_EXTRAS = [
    { id: 'eggbot', nodes: ['wp_west_north', 'aisle_hub', 'wp_east_mid', 'aisle_meeting'] },
    { id: 'claude', nodes: ['wp_mgmt_north', 'aisle_rooms_col', 'aisle_hub', 'wp_west_mid'] },
    { id: 'volcano', nodes: ['wp_video_south', 'aisle_video', 'wp_video_east', 'aisle_desk_south'] },
    { id: 'openai', nodes: ['wp_west_mid', 'aisle_entry', 'wp_lead_west', 'aisle_hub'] },
    { id: 'gemini', nodes: ['wp_east_south', 'aisle_desk_south', 'wp_east_mid'] },
    { id: 'codex', nodes: ['aisle_meeting', 'wp_mgmt_north', 'door_lounge_open_side'] },
    { id: 'grokbot', nodes: ['wp_lead_west', 'aisle_hub', 'wp_west_south', 'aisle_desk_south'] },
    { id: 'deepseek', nodes: ['wp_east_mid', 'aisle_meeting', 'wp_mgmt_north', 'aisle_rooms_col'] },
  ];
  let demoWalkStarted = false;
  let demoInstaboxStarted = false;
  let demoExtrasStarted = false;
  const urlModeParam = (urlParams.get('mode') || '').trim().toLowerCase();
  // ?debug_grid=1：半透明显示可行走网格障碍与当前路径（只影响本地绘制）
  const isDebugGrid = urlParams.get('debug_grid') === '1';
  let cloudConfigFallbackNotice = '';

  // 数据源运行时配置（由 config/runtime.json 与 URL 参数汇总）
  let runtimeConfig = Object.assign({}, DEFAULT_RUNTIME_CONFIG);
  let effectiveMode = isSampleMode ? 'sample' : 'local';
  let awaitingCloudAuth = false;
  let currentBackoffMs = 0;
  let runtimeReadyResolve;
  const runtimeReadyPromise = new Promise((resolve) => {
    runtimeReadyResolve = resolve;
  });
  function markRuntimeReady() {
    if (runtimeReadyResolve) {
      runtimeReadyResolve();
      runtimeReadyResolve = null;
    }
  }

  // 频率配置：正式模式低调（2~5 分钟），?sample=1 验收模式缩到 8~20 秒
  const TIMING = isSampleMode
    ? {
        initialMinMs: 2500,
        initialMaxMs: 9000,
        intervalMinMs: 8000,
        intervalMaxMs: 20000,
        bubbleMinMs: 2200,
        bubbleMaxMs: 3000,
        doneFlashMs: 1800,
        chatCooldownMs: 12000,
      }
    : {
        initialMinMs: 25000,
        initialMaxMs: 140000,
        intervalMinMs: 120000,
        intervalMaxMs: 300000,
        bubbleMinMs: 2200,
        bubbleMaxMs: 3000,
        doneFlashMs: 2000,
        chatCooldownMs: 90000,
      };

  // 运行时配置与数据（全部从 config/characters.json 与 assets/manifest.json 读取）
  let sceneWidth = 1536;
  let sceneHeight = 1024;
  let walkBboxHeightPx = 105;
  let walkCyclesById = {};
  let restBboxHeightPx = 92;
  let restHipFrac = [0.5, 0.62];
  let currentScale = 1;
  let configData = null;
  let manifestData = null;

  let characters = [];
  const characterById = new Map();
  let seats = [];
  const seatById = new Map();
  const seatByOccupant = new Map();
  let loungeSpots = [];
  let graphNodes = new Map(); // 具名点位（走道点/门口），坐标已吸附到可走格
  let wanderNodeIds = [];
  let walkGrid = null; // OfficeWalkGrid 实例（config/walk-grid.json）
  let walkGridData = null;
  let debugGridCanvas = null;
  let debugGridBase = null;

  // 步行手感：恒定巡航速度 + 起步/停止缓动；步幅驱动上下轻弹与左右微摇（脚底不离地）
  const GAIT = {
    accelPxPerS2: 220,
    minSpeedPxPerS: 14,
    strideLenPx: 26,
    bobScale: 0.028,
    swayDeg: 2.2,
    flipMinDx: 3,
  };

  // 运行态缓存
  const stateById = new Map();
  const actorById = new Map();
  const cardRefs = new Map();
  const emptySeatEls = [];
  const failedAssetUrls = new Set();
  const spriteAspectCache = new Map();
  const loungeOccupancy = new Map(); // spotId -> memberId
  const aisleOccupancy = new Map(); // nodeId -> memberId

  // 动画与定时器管理（无动作不空转，隐藏页面自动暂停）
  const activeWalkers = new Set();
  const managedTimers = new Map();
  let rafId = null;
  let lastFrameTs = 0;
  let isPageHidden = document.hidden;
  let prefersReducedMotion = false;

  let activeModalId = null;
  let lastTriggerEl = null;
  let isPolling = false;
  let pollTimerId = null;

  const dom = {
    brandSubtitle: document.getElementById('brand-subtitle'),
    modeBadge: document.getElementById('mode-badge'),
    modeSwitchLink: document.getElementById('mode-switch-link'),
    attentionJump: document.getElementById('attention-jump'),
    attentionJumpText: document.getElementById('attention-jump-text'),
    lastRefreshTime: document.getElementById('last-refresh-time'),
    refreshBtn: document.getElementById('refresh-btn'),
    clearTokenBtn: document.getElementById('clear-token-btn'),
    pushToggleBtn: document.getElementById('push-toggle-btn'),
    pushHint: document.getElementById('push-hint'),
    pushHintText: document.getElementById('push-hint-text'),
    pushHintClose: document.getElementById('push-hint-close'),

    cloudAuthPanel: document.getElementById('cloud-auth-panel'),
    cloudAuthForm: document.getElementById('cloud-auth-form'),
    cloudAuthMsg: document.getElementById('cloud-auth-msg'),
    cloudTokenInput: document.getElementById('cloud-token-input'),
    connectionBanner: document.getElementById('connection-banner'),
    connectionBannerText: document.getElementById('connection-banner-text'),
    sceneInterval: document.getElementById('scene-interval'),

    officeStage: document.getElementById('office-stage'),
    hudClock: document.getElementById('hud-clock'),
    hudSummary: document.getElementById('hud-summary'),
    officeBgImg: document.getElementById('office-bg-img'),
    officeSvgBg: document.getElementById('office-svg-bg'),
    officeEmptySeats: document.getElementById('office-empty-seats'),
    officeSeats: document.getElementById('office-seats'),
    officeNameplates: document.getElementById('office-nameplates'),

    teamCount: document.getElementById('team-count'),
    teamGrid: document.getElementById('team-grid'),
    attentionCount: document.getElementById('attention-count'),
    attentionList: document.getElementById('attention-list'),

    modalBackdrop: document.getElementById('detail-backdrop'),
    modalDialog: document.getElementById('detail-modal'),
    modalAccentBar: document.getElementById('modal-accent-bar'),
    modalAvatarWrap: document.getElementById('modal-avatar-wrap'),
    modalName: document.getElementById('modal-name'),
    modalLeadBadge: document.getElementById('modal-lead-badge'),
    modalRole: document.getElementById('modal-role'),
    modalCloseBtn: document.getElementById('modal-close-btn'),
    modalParseWarning: document.getElementById('modal-parse-warning'),
    modalStatusPill: document.getElementById('modal-status-pill'),
    modalStatusDot: document.getElementById('modal-status-dot'),
    modalStatusText: document.getElementById('modal-status-text'),
    modalTask: document.getElementById('modal-task'),
    modalModel: document.getElementById('modal-model'),
    modalUpdatedAt: document.getElementById('modal-updated-at'),
    modalSource: document.getElementById('modal-source'),
  };

  /* ---------------- 通用工具 ---------------- */

  function clamp(val, min, max) {
    return Math.max(min, Math.min(max, val));
  }

  function randBetween(min, max) {
    return min + Math.random() * (max - min);
  }

  function pickRandom(list) {
    if (!Array.isArray(list) || list.length === 0) return null;
    return list[Math.floor(Math.random() * list.length)];
  }

  function toWebRelativeUrl(rawPath) {
    if (!rawPath || typeof rawPath !== 'string') return '';
    const trimmed = rawPath.trim();
    if (!trimmed) return '';
    if (trimmed.startsWith('./') || trimmed.startsWith('../') || trimmed.startsWith('/')) {
      return trimmed;
    }
    return `./${trimmed}`;
  }

  function truncateTask(text, maxChars) {
    if (!text || typeof text !== 'string') return '';
    const clean = text.trim();
    if (!clean) return '';
    const chars = Array.from(clean);
    if (chars.length <= maxChars) return clean;
    return `${chars.slice(0, maxChars).join('')}…`;
  }

  function defaultInitial(name, id) {
    const clean = (name || id || '?').trim();
    const chars = Array.from(clean);
    return chars.length > 0 ? chars[0].toUpperCase() : '?';
  }

  function defaultGradient(id) {
    let hash = 0;
    const str = String(id || '');
    for (let i = 0; i < str.length; i += 1) {
      hash = (hash * 31 + str.charCodeAt(i)) >>> 0;
    }
    return FALLBACK_GRADIENTS[hash % FALLBACK_GRADIENTS.length];
  }

  async function fetchJsonWithTimeout(url, options) {
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    const timeoutId = controller
      ? window.setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS)
      : null;

    try {
      const fetchOpts = Object.assign({ cache: 'no-cache' }, options || {});
      if (controller) {
        fetchOpts.signal = controller.signal;
      }
      const response = await fetch(url, fetchOpts);
      if (!response.ok) {
        return { ok: false, status: response.status, data: null, parseError: false };
      }
      const rawText = await response.text();
      try {
        const data = JSON.parse(rawText);
        return { ok: true, status: response.status, data, parseError: false };
      } catch (_err) {
        return { ok: false, status: response.status, data: null, parseError: true };
      }
    } catch (_err) {
      return { ok: false, status: 0, data: null, parseError: false };
    } finally {
      if (timeoutId !== null) {
        window.clearTimeout(timeoutId);
      }
    }
  }

  /* ---------------- 可暂停定时器管理 ---------------- */

  function cancelTimer(key) {
    const entry = managedTimers.get(key);
    if (!entry) return;
    if (entry.timeoutId !== null) {
      window.clearTimeout(entry.timeoutId);
    }
    managedTimers.delete(key);
  }

  function scheduleTimer(key, delayMs, callback) {
    cancelTimer(key);
    const safeDelay = Math.max(0, Math.round(delayMs));
    const entry = {
      key,
      callback,
      remainingMs: safeDelay,
      expiresAt: 0,
      timeoutId: null,
    };
    managedTimers.set(key, entry);

    if (!isPageHidden) {
      entry.expiresAt = performance.now() + safeDelay;
      entry.timeoutId = window.setTimeout(() => {
        managedTimers.delete(key);
        callback();
      }, safeDelay);
    }
  }

  function pauseAllTimers() {
    const now = performance.now();
    for (const entry of managedTimers.values()) {
      if (entry.timeoutId !== null) {
        window.clearTimeout(entry.timeoutId);
        entry.timeoutId = null;
        entry.remainingMs = Math.max(0, entry.expiresAt - now);
      }
    }
  }

  function resumeAllTimers() {
    const now = performance.now();
    for (const entry of managedTimers.values()) {
      if (entry.timeoutId === null) {
        const delay = Math.max(0, Math.round(entry.remainingMs));
        entry.expiresAt = now + delay;
        entry.timeoutId = window.setTimeout(() => {
          managedTimers.delete(entry.key);
          entry.callback();
        }, delay);
      }
    }
  }

  /* ---------------- 时间格式化（北京时间 Asia/Shanghai） ---------------- */

  function getBeijingParts(date) {
    const formatter = new Intl.DateTimeFormat('zh-CN', {
      timeZone: 'Asia/Shanghai',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: false,
    });
    const parts = {};
    for (const part of formatter.formatToParts(date)) {
      if (part.type !== 'literal') {
        parts[part.type] = part.value;
      }
    }
    if (parts.hour === '24') {
      parts.hour = '00';
    }
    return parts;
  }

  function formatBeijingFull(date) {
    const p = getBeijingParts(date);
    return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}:${p.second}`;
  }

  function formatBeijingClock(date) {
    const p = getBeijingParts(date);
    return `${p.hour}:${p.minute}:${p.second}`;
  }

  function formatBeijingShort(date) {
    const p = getBeijingParts(date);
    return `${p.hour}:${p.minute}`;
  }

  function formatUpdatedAt(rawValue) {
    if (!rawValue || typeof rawValue !== 'string') return '—';
    const trimmed = rawValue.trim();
    if (!trimmed) return '—';
    const parsed = new Date(trimmed);
    if (Number.isNaN(parsed.getTime())) return trimmed;
    return `${formatBeijingFull(parsed)}（北京时间）`;
  }

  function formatUpdatedAtCompact(rawValue) {
    if (!rawValue || typeof rawValue !== 'string') return '';
    const parsed = new Date(rawValue.trim());
    if (Number.isNaN(parsed.getTime())) return '';
    const p = getBeijingParts(parsed);
    return `${p.month}-${p.day} ${p.hour}:${p.minute}`;
  }

  /* ---------------- 路径与多级图片回退 ---------------- */

  function normalizeLocalStatusDir(rawDir) {
    const trimmed = typeof rawDir === 'string' ? rawDir.trim() : '';
    if (!trimmed) return '../status/';
    return trimmed.endsWith('/') ? trimmed : `${trimmed}/`;
  }

  function normalizeApiBase(rawBase) {
    const trimmed = typeof rawBase === 'string' ? rawBase.trim() : '';
    return trimmed.replace(/\/+$/, '');
  }

  function resolveRuntimeConfig(rawCfg) {
    const merged = Object.assign({}, DEFAULT_RUNTIME_CONFIG);
    if (rawCfg && typeof rawCfg === 'object' && !Array.isArray(rawCfg)) {
      if (rawCfg.mode === 'local' || rawCfg.mode === 'cloud') {
        merged.mode = rawCfg.mode;
      }
      if (typeof rawCfg.local_status_dir === 'string' && rawCfg.local_status_dir.trim()) {
        merged.local_status_dir = rawCfg.local_status_dir.trim();
      }
      if (typeof rawCfg.api_base === 'string') {
        merged.api_base = rawCfg.api_base.trim();
      }
      if (Number.isFinite(Number(rawCfg.poll_interval_ms)) && Number(rawCfg.poll_interval_ms) >= 1000) {
        merged.poll_interval_ms = Math.round(Number(rawCfg.poll_interval_ms));
      }
      if (typeof rawCfg.token_storage_key === 'string' && rawCfg.token_storage_key.trim()) {
        merged.token_storage_key = rawCfg.token_storage_key.trim();
      }
      // VAPID 公钥不是秘密；留空时运行时向 Worker 的 GET /push/public-key 获取
      if (typeof rawCfg.vapid_public_key === 'string') {
        merged.vapid_public_key = rawCfg.vapid_public_key.trim();
      }
    }

    // URL 仅允许 ?mode= 与 ?sample= 覆盖模式；api_base 只来自 config/runtime.json，绝不读取 ?api= 或 ?k=
    if (urlModeParam === 'local' || urlModeParam === 'cloud') {
      merged.mode = urlModeParam;
    }

    merged.local_status_dir = normalizeLocalStatusDir(merged.local_status_dir);
    merged.api_base = normalizeApiBase(merged.api_base);
    runtimeConfig = merged;
    cloudConfigFallbackNotice = '';

    if (isSampleMode) {
      effectiveMode = 'sample';
    } else if (merged.mode === 'cloud') {
      if (!merged.api_base) {
        effectiveMode = 'local';
        cloudConfigFallbackNotice = '云端模式未配置 api_base，已回退为本地模式';
      } else {
        effectiveMode = 'cloud';
      }
    } else {
      effectiveMode = 'local';
    }
  }

  function readStoredToken() {
    try {
      const raw = window.localStorage.getItem(runtimeConfig.token_storage_key);
      if (!raw || typeof raw !== 'string') return '';
      const trimmed = raw.trim();
      if (!trimmed) return '';
      // 旧版把口令存成裸字符串：直接清除，避免被带到别的 api_base
      if (trimmed.charAt(0) !== '{') {
        clearStoredToken();
        return '';
      }
      let parsed;
      try {
        parsed = JSON.parse(trimmed);
      } catch (_parseErr) {
        clearStoredToken();
        return '';
      }
      if (!parsed || typeof parsed !== 'object' || typeof parsed.token !== 'string') {
        clearStoredToken();
        return '';
      }
      const storedBase = normalizeApiBase(parsed.api_base || '');
      if (!runtimeConfig.api_base || storedBase !== runtimeConfig.api_base) {
        clearStoredToken();
        return '';
      }
      return parsed.token.trim();
    } catch (_err) {
      return '';
    }
  }

  function writeStoredToken(token) {
    try {
      if (!runtimeConfig.api_base || !token) {
        return;
      }
      const payload = JSON.stringify({
        api_base: runtimeConfig.api_base,
        token: token,
      });
      window.localStorage.setItem(runtimeConfig.token_storage_key, payload);
    } catch (_err) {
      // 隐私模式或存储受限时静默忽略
    }
  }

  function clearStoredToken() {
    try {
      window.localStorage.removeItem(runtimeConfig.token_storage_key);
    } catch (_err) {
      // 忽略存储异常
    }
  }

  let quotaEditorOpen = false;

  function syncClearTokenButton() {
    if (!dom.clearTokenBtn) return;
    dom.clearTokenBtn.hidden = !(effectiveMode === 'cloud' && Boolean(readStoredToken()));
    const locked = quotaEditorOpen;
    dom.clearTokenBtn.disabled = locked;
    if (locked) {
      dom.clearTokenBtn.setAttribute('aria-disabled', 'true');
      dom.clearTokenBtn.title = '请先关闭修改额度窗口';
    } else {
      dom.clearTokenBtn.removeAttribute('aria-disabled');
      if (dom.clearTokenBtn.title === '请先关闭修改额度窗口') {
        dom.clearTokenBtn.title = '';
      }
    }
  }

  function showCloudAuthPanel(message, isError) {
    awaitingCloudAuth = true;
    clearPollTimer();
    if (dom.cloudAuthMsg) {
      dom.cloudAuthMsg.textContent = message || '请输入看板访问口令';
    }
    if (dom.cloudAuthPanel) {
      dom.cloudAuthPanel.classList.toggle('is-error', Boolean(isError));
      dom.cloudAuthPanel.hidden = false;
    }
    syncClearTokenButton();
  }

  function hideCloudAuthPanel() {
    awaitingCloudAuth = false;
    if (dom.cloudAuthPanel) {
      dom.cloudAuthPanel.hidden = true;
      dom.cloudAuthPanel.classList.remove('is-error');
    }
    syncClearTokenButton();
  }

  function setConnectionNotice(message) {
    if (!dom.connectionBanner || !dom.connectionBannerText) return;
    if (message) {
      dom.connectionBannerText.textContent = message;
      dom.connectionBanner.hidden = false;
    } else {
      dom.connectionBanner.hidden = true;
      dom.connectionBannerText.textContent = '';
    }
  }

  function getStatusUrl(id, timestamp) {
    if (effectiveMode === 'sample') {
      return `./sample-${id}.json?t=${timestamp}`;
    }
    return `${runtimeConfig.local_status_dir}${id}.json?t=${timestamp}`;
  }

  function getStatusSourceLabel(id) {
    if (effectiveMode === 'sample') {
      return `./sample-${id}.json`;
    }
    if (effectiveMode === 'cloud') {
      return runtimeConfig.api_base ? `${runtimeConfig.api_base}/status` : 'cloud:/status';
    }
    return `${runtimeConfig.local_status_dir}${id}.json`;
  }

  function getAvatarCandidates(member) {
    const list = [];
    const manifestAvatar = manifestData?.avatars?.[member.id]?.path;
    if (manifestAvatar) list.push(toWebRelativeUrl(manifestAvatar));
    if (member.avatar) list.push(toWebRelativeUrl(member.avatar));
    list.push(`./assets/avatars/${member.id}.webp`);
    if (member.avatar_src) list.push(toWebRelativeUrl(member.avatar_src));
    list.push(`../avatars/${member.id}.png`);
    return Array.from(new Set(list.filter(Boolean)));
  }

  function resolvePoseKey(member, desiredPose) {
    if (desiredPose === 'seated') return 'seated';
    const manifestPose = manifestData?.sprites?.[member.id]?.[desiredPose];
    const cfgSrc = member.sprites?.[desiredPose];
    if (manifestPose?.path || (typeof cfgSrc === 'string' && cfgSrc.trim())) {
      return desiredPose;
    }
    return 'seated';
  }

  function getSpriteCandidates(member, pose) {
    const list = [];
    const addPoseUrls = (p) => {
      const mInfo = manifestData?.sprites?.[member.id]?.[p];
      if (mInfo?.path) list.push(toWebRelativeUrl(mInfo.path));
      list.push(`./assets/sprites/${member.id}-${p}.webp`);
      const cfgSrc = member.sprites?.[p];
      if (typeof cfgSrc === 'string' && cfgSrc.trim()) {
        list.push(toWebRelativeUrl(cfgSrc));
      }
    };

    const resolved = resolvePoseKey(member, pose);
    addPoseUrls(resolved);
    if (resolved !== 'seated') {
      addPoseUrls('seated');
    }
    return Array.from(new Set(list.filter(Boolean)));
  }

  function getManifestAspect(memberId, pose) {
    const info = manifestData?.sprites?.[memberId]?.[pose];
    if (!info) return null;
    if (info.cropped_width > 0 && info.cropped_height > 0) {
      return info.cropped_width / info.cropped_height;
    }
    if (info.width > 0 && info.height > 0) {
      return info.width / info.height;
    }
    return null;
  }

  function getActorAspect(actor, poseOverride) {
    const pose = poseOverride || actor.resolvedPose || 'seated';
    const resolved = resolvePoseKey(actor.member, pose);
    const cacheKey = `${actor.member.id}:${resolved}`;
    if (spriteAspectCache.has(cacheKey)) {
      return spriteAspectCache.get(cacheKey);
    }
    const mAspect = getManifestAspect(actor.member.id, resolved) ?? getManifestAspect(actor.member.id, 'seated');
    if (mAspect) {
      spriteAspectCache.set(cacheKey, mAspect);
      return mAspect;
    }
    return 0.65;
  }

  function createPlaceholderEl(member) {
    const el = document.createElement('div');
    el.className = 'avatar-placeholder';
    el.style.background = member.gradient || defaultGradient(member.id);
    el.textContent = member.initial || defaultInitial(member.name, member.id);
    el.setAttribute('aria-hidden', 'true');
    return el;
  }

  function createAvatarContent(member, imgClassName) {
    const candidates = getAvatarCandidates(member).filter(
      (url) => !failedAssetUrls.has(url)
    );
    if (candidates.length === 0) {
      return createPlaceholderEl(member);
    }

    let idx = 0;
    const img = document.createElement('img');
    img.className = imgClassName || 'card-avatar-img';
    img.alt = `${member.name} 头像`;
    img.decoding = 'async';

    img.addEventListener('error', () => {
      failedAssetUrls.add(candidates[idx]);
      idx += 1;
      if (idx < candidates.length) {
        img.src = candidates[idx];
      } else if (img.parentNode) {
        img.parentNode.replaceChild(createPlaceholderEl(member), img);
      }
    });

    img.src = candidates[idx];
    return img;
  }


  function getWalkCycle(memberId) {
    const cycle = walkCyclesById[memberId];
    if (!cycle || cycle.enabled !== true) return null;
    if (!cycle.file) return null;
    return cycle;
  }

  function usesWalkCycle(actor) {
    return Boolean(actor && actor.seatRef && actor.seatRef.usingWalkSheet && getWalkCycle(actor.member.id));
  }

  function getWalkFrameOrder(cycle) {
    if (Array.isArray(cycle.frame_order) && cycle.frame_order.length > 0) {
      return cycle.frame_order;
    }
    const n = Math.max(1, Number(cycle.frame_count) || 4);
    return Array.from({ length: n }, (_, i) => i);
  }

  function getWalkSheetFrameIndex(actor) {
    const cycle = getWalkCycle(actor.member.id);
    if (!cycle) return 0;
    const order = getWalkFrameOrder(cycle);
    if (actor.mode !== 'walking') return order[0];
    const frameMs = Number(cycle.frame_ms) > 0 ? Number(cycle.frame_ms) : 120;
    const idx = Math.floor((actor.walkAnimElapsedMs || 0) / frameMs) % order.length;
    return order[idx];
  }

  function applyWalkSheetFrame(actor) {
    if (!usesWalkCycle(actor)) return;
    const cycle = getWalkCycle(actor.member.id);
    const img = actor.seatRef.spriteImg;
    if (!img) return;
    const n = Math.max(1, Number(cycle.frame_count) || getWalkFrameOrder(cycle).length || 4);
    const frame = getWalkSheetFrameIndex(actor);
    img.style.width = `${n * 100}%`;
    img.style.height = '100%';
    img.style.transform = `translateX(${(-(100 / n) * frame).toFixed(4)}%)`;
  }

  function mountWalkSheet(actor, cycle) {
    const animEl = actor.seatRef.spriteAnim;
    const fallbackToStatic = () => {
      actor.seatRef.usingWalkSheet = false;
      actor.seatRef.walkSheetWindow = null;
      actor.seatRef.walkSheetFailed = true;
      actor.resolvedPose = null;
      mountActorSprite(actor, 'walk');
    };

    const windowEl = document.createElement('div');
    windowEl.className = 'seat-walk-sheet-window';
    const img = document.createElement('img');
    img.className = 'seat-sprite-img seat-walk-sheet';
    img.alt = `${actor.member.name} 走动帧`;
    img.decoding = 'async';

    img.addEventListener('load', () => {
      if (img.naturalWidth > 0 && img.naturalHeight > 0) {
        const fw = Number(cycle.frame_w) || img.naturalWidth / (Number(cycle.frame_count) || 4);
        const fh = Number(cycle.frame_h) || img.naturalHeight;
        if (fw > 0 && fh > 0) {
          spriteAspectCache.set(`${actor.member.id}:walk`, fw / fh);
        }
        applyWalkSheetFrame(actor);
        renderActorTransform(actor);
      }
    });

    img.addEventListener('error', () => {
      failedAssetUrls.add(toWebRelativeUrl(cycle.file));
      fallbackToStatic();
    });

    animEl.textContent = '';
    windowEl.appendChild(img);
    animEl.appendChild(windowEl);
    actor.seatRef.usingAvatarFallback = false;
    actor.seatRef.usingWalkSheet = true;
    actor.seatRef.walkSheetWindow = windowEl;
    actor.seatRef.spriteImg = img;
    img.src = toWebRelativeUrl(cycle.file);
    applyWalkSheetFrame(actor);
    applyActorFlip(actor);
  }

  function mountActorSprite(actor, desiredPose) {
    const resolvedPose = resolvePoseKey(actor.member, desiredPose);
    const wantSheet =
      resolvedPose === 'walk' &&
      Boolean(getWalkCycle(actor.member.id)) &&
      !actor.seatRef.walkSheetFailed;
    if (
      actor.resolvedPose === resolvedPose &&
      actor.seatRef.spriteImg &&
      !actor.seatRef.usingAvatarFallback &&
      Boolean(actor.seatRef.usingWalkSheet) === wantSheet
    ) {
      return;
    }
    actor.resolvedPose = resolvedPose;
    actor.seatRef.usingWalkSheet = false;
    actor.seatRef.walkSheetWindow = null;

    if (wantSheet) {
      mountWalkSheet(actor, getWalkCycle(actor.member.id));
      return;
    }

    const animEl = actor.seatRef.spriteAnim;
    const candidates = getSpriteCandidates(actor.member, resolvedPose).filter(
      (url) => !failedAssetUrls.has(url)
    );

    const fallbackToAvatar = () => {
      actor.seatRef.usingAvatarFallback = true;
      actor.seatRef.usingWalkSheet = false;
      actor.seatRef.walkSheetWindow = null;
      actor.seatRef.spriteImg = null;
      animEl.textContent = '';
      const ring = document.createElement('div');
      ring.className = 'seat-avatar-ring';
      ring.appendChild(createAvatarContent(actor.member, 'seat-avatar-img'));
      animEl.appendChild(ring);
      renderActorTransform(actor);
    };

    if (candidates.length === 0) {
      fallbackToAvatar();
      return;
    }

    actor.seatRef.usingAvatarFallback = false;
    let idx = 0;
    const img = document.createElement('img');
    img.className = 'seat-sprite-img';
    img.alt = `${actor.member.name} 形象`;
    img.decoding = 'async';

    img.addEventListener('load', () => {
      if (img.naturalWidth > 0 && img.naturalHeight > 0) {
        spriteAspectCache.set(
          `${actor.member.id}:${resolvedPose}`,
          img.naturalWidth / img.naturalHeight
        );
        renderActorTransform(actor);
      }
    });

    img.addEventListener('error', () => {
      failedAssetUrls.add(candidates[idx]);
      idx += 1;
      if (idx < candidates.length) {
        img.src = candidates[idx];
      } else {
        fallbackToAvatar();
      }
    });

    animEl.textContent = '';
    animEl.appendChild(img);
    actor.seatRef.spriteImg = img;
    img.src = candidates[idx];
    applyActorFlip(actor);
  }

  /* ---------------- 底图加载 ---------------- */

  function initOfficeBackground() {
    const img = dom.officeBgImg;
    const svg = dom.officeSvgBg;
    const sceneCfg = configData?.scene || {};
    const bgCandidates = Array.from(
      new Set(
        [
          manifestData?.background?.path ? toWebRelativeUrl(manifestData.background.path) : '',
          sceneCfg.background_asset ? toWebRelativeUrl(sceneCfg.background_asset) : '',
          './assets/office-bg.webp',
          sceneCfg.fallback_background ? toWebRelativeUrl(sceneCfg.fallback_background) : '',
          sceneCfg.background_src ? toWebRelativeUrl(sceneCfg.background_src) : '',
        ].filter(Boolean)
      )
    );

    const showImageBg = (url) => {
      img.src = url;
      img.removeAttribute('hidden');
      svg.setAttribute('hidden', '');
    };

    const showSvgFallback = () => {
      img.setAttribute('hidden', '');
      svg.removeAttribute('hidden');
    };

    let idx = 0;
    const tryNextBg = () => {
      if (idx >= bgCandidates.length) {
        showSvgFallback();
        return;
      }
      const candidateUrl = bgCandidates[idx];
      const probe = new Image();
      probe.onload = () => {
        if (probe.naturalWidth > 0) {
          showImageBg(candidateUrl);
        } else {
          idx += 1;
          tryNextBg();
        }
      };
      probe.onerror = () => {
        idx += 1;
        tryNextBg();
      };
      probe.src = candidateUrl;
    };

    tryNextBg();
  }

  /* ---------------- 可行走网格（A* 寻路，见 walkgrid.js） ---------------- */

  // path_graph 只保留具名点位（走道点、门口），不再使用手工连线；
  // 点位坐标优先取 walk-grid.json 里吸附到可走格后的坐标。
  function buildPoiNodes(pathGraphCfg) {
    graphNodes = new Map();
    wanderNodeIds = [];
    if (!pathGraphCfg || typeof pathGraphCfg !== 'object') return;

    const snapped = walkGridData?.points || {};
    const rawNodes = pathGraphCfg.nodes || {};
    for (const [nodeId, nodeInfo] of Object.entries(rawNodes)) {
      if (!nodeInfo || !Array.isArray(nodeInfo.xy) || nodeInfo.xy.length < 2) continue;
      let xy = Array.isArray(snapped[nodeId]) ? snapped[nodeId] : nodeInfo.xy;
      if (walkGrid && !Array.isArray(snapped[nodeId])) {
        const near = walkGrid.nearestWalkable(Number(xy[0]), Number(xy[1]));
        if (near) xy = [near.x, near.y];
      }
      graphNodes.set(nodeId, {
        id: nodeId,
        xy: [Number(xy[0]), Number(xy[1])],
        type: nodeInfo.type || 'aisle',
      });
    }

    if (Array.isArray(pathGraphCfg.wander_nodes)) {
      wanderNodeIds = pathGraphCfg.wander_nodes.filter((id) => graphNodes.has(id));
    }
    if (wanderNodeIds.length === 0) {
      for (const [nodeId, nodeInfo] of graphNodes.entries()) {
        if (nodeInfo.type === 'aisle') {
          wanderNodeIds.push(nodeId);
        }
      }
    }
  }

  function initWalkGrid(data) {
    walkGrid = null;
    walkGridData = null;
    if (!data || !window.OfficeWalkGrid) return;
    try {
      walkGrid = window.OfficeWalkGrid.createWalkGrid(data);
      walkGridData = data;
    } catch (err) {
      console.warn('[walk-grid] 网格载入失败，走动将直接回座', err);
      walkGrid = null;
      walkGridData = null;
    }
  }

  // 坐位锚点：臀部 xy + 离座出口（离线生成，保证这段只穿自己的椅子/沙发）
  function getSitAnchor(key, xy) {
    const pre = walkGridData?.anchors?.[key];
    if (pre && Array.isArray(pre.exit)) {
      return { xy: [Number(xy[0]), Number(xy[1])], exit: pre.exit };
    }
    if (!walkGrid) return null;
    const near = walkGrid.nearestWalkable(Number(xy[0]), Number(xy[1]));
    return near ? { xy: [Number(xy[0]), Number(xy[1])], exit: [near.x, near.y] } : null;
  }

  function getStandPoint(key, xy) {
    const pre = walkGridData?.points?.[key];
    if (Array.isArray(pre)) return { x: pre[0], y: pre[1] };
    if (!walkGrid) return { x: xy[0], y: xy[1] };
    return walkGrid.nearestWalkable(Number(xy[0]), Number(xy[1])) || { x: xy[0], y: xy[1] };
  }

  /* ---------------- 锚点计算、翻转与遮挡裁切 ---------------- */

  function getPoseScale(member, pose) {
    const raw = member?.pose_scales?.[pose];
    return Number(raw) > 0 ? Number(raw) : 1;
  }

  function getPoseNaturalFacing(member, resolvedPose) {
    if (resolvedPose === 'walk' || resolvedPose === 'rest') {
      return member.action_facing || 'right';
    }
    return member.default_facing || 'right';
  }

  function computeSeatedGeometry(actor) {
    const charScale = Number(actor.member.scale) > 0 ? Number(actor.member.scale) : 1;
    const poseScale = getPoseScale(actor.member, 'seated');
    const dispH = (actor.seat.display_bbox_height_px || 92) * charScale * poseScale;
    const aspect = getActorAspect(actor, 'seated');
    const dispW = dispH * aspect;
    const hipFracX = Array.isArray(actor.seat.hip_frac) ? actor.seat.hip_frac[0] : 0.5;
    const hipFracY = Array.isArray(actor.seat.hip_frac) ? actor.seat.hip_frac[1] : 0.62;
    const bboxLeft = actor.seat.xy[0] - hipFracX * dispW;
    const bboxTop = actor.seat.xy[1] - hipFracY * dispH;
    return {
      dispW,
      dispH,
      bboxLeft,
      bboxTop,
      footX: bboxLeft + 0.5 * dispW,
      footY: bboxTop + dispH,
      sortY: actor.seat.xy[1],
    };
  }

  function computeRestSpotGeometry(actor, spot) {
    const charScale = Number(actor.member.scale) > 0 ? Number(actor.member.scale) : 1;
    const poseScale = getPoseScale(actor.member, 'rest');
    const dispH = restBboxHeightPx * charScale * poseScale;
    const aspect = getActorAspect(actor, 'rest');
    const dispW = dispH * aspect;
    const hip = Array.isArray(spot.hip_frac) && spot.hip_frac.length >= 2 ? spot.hip_frac : restHipFrac;
    const bboxLeft = spot.xy[0] - hip[0] * dispW;
    const bboxTop = spot.xy[1] - hip[1] * dispH;
    return {
      dispW,
      dispH,
      bboxLeft,
      bboxTop,
      footX: bboxLeft + 0.5 * dispW,
      footY: bboxTop + dispH,
      sortY: spot.xy[1],
    };
  }

  function clipPolygonBelowY(pts, minY) {
    if (!Array.isArray(pts) || pts.length === 0 || !Number.isFinite(minY)) return pts || [];
    const intersectY = (a, b, y) => {
      const dy = b[1] - a[1];
      const t = dy === 0 ? 0 : (y - a[1]) / dy;
      return [a[0] + t * (b[0] - a[0]), y];
    };
    const out = [];
    for (let i = 0; i < pts.length; i += 1) {
      const a = pts[i];
      const b = pts[(i + 1) % pts.length];
      const aIn = a[1] >= minY;
      const bIn = b[1] >= minY;
      if (aIn && bIn) {
        out.push(b);
      } else if (aIn && !bIn) {
        out.push(intersectY(a, b, minY));
      } else if (!aIn && bIn) {
        out.push(intersectY(a, b, minY));
        out.push(b);
      }
    }
    return out;
  }

  function pointsToClipPercent(points, bboxLeft, bboxTop, dispW, dispH) {
    return points.map(([x, y]) => {
      const xPct = clamp((x - bboxLeft) / dispW, 0, 1) * 100;
      const yPct = clamp((y - bboxTop) / dispH, 0, 1) * 100;
      return `${xPct.toFixed(2)}% ${yPct.toFixed(2)}%`;
    });
  }

  function computeBelowClipOuter(bboxLeft, bboxTop, dispW, dispH, occlusion) {
    const belowY = Number(occlusion.below_y);
    const xRange = Array.isArray(occlusion.x_range) ? occlusion.x_range : null;
    if (!Number.isFinite(belowY) || !xRange || xRange.length < 2) return null;

    const yCut = clamp((belowY - bboxTop) / dispH, 0, 1);
    const x1 = clamp((Number(xRange[0]) - bboxLeft) / dispW, 0, 1);
    const x2 = clamp((Number(xRange[1]) - bboxLeft) / dispW, 0, 1);

    if (yCut >= 0.999 || x2 <= x1 + 0.001) {
      return null;
    }

    const yPct = `${(yCut * 100).toFixed(2)}%`;
    const x1Pct = `${(x1 * 100).toFixed(2)}%`;
    const x2Pct = `${(x2 * 100).toFixed(2)}%`;

    // Case 1: 整行下方全部被挡（如 grokbot 主管桌、mgmt1 小腿）
    if (x1 <= 0.001 && x2 >= 0.999) {
      return [`0% 0%`, `100% 0%`, `100% ${yPct}`, `0% ${yPct}`];
    }
    // Case 2: 右下角被挡（如 A 排、video1 朝右）
    if (x1 > 0.001 && x2 >= 0.999) {
      return [`0% 0%`, `100% 0%`, `100% ${yPct}`, `${x1Pct} ${yPct}`, `${x1Pct} 100%`, `0% 100%`];
    }
    // Case 3: 左下角被挡（如 B 排朝左）
    if (x1 <= 0.001 && x2 < 0.999) {
      return [`0% 0%`, `100% 0%`, `100% 100%`, `${x2Pct} 100%`, `${x2Pct} ${yPct}`, `0% ${yPct}`];
    }
    // Case 4: 底部中间段被挡
    return [
      `0% 0%`,
      `100% 0%`,
      `100% 100%`,
      `${x2Pct} 100%`,
      `${x2Pct} ${yPct}`,
      `${x1Pct} ${yPct}`,
      `${x1Pct} 100%`,
      `0% 100%`,
    ];
  }

  function computeOcclusionClipPath(bboxLeft, bboxTop, dispW, dispH, occlusion) {
    if (!occlusion || dispW <= 0 || dispH <= 0) return 'none';

    const outer = computeBelowClipOuter(bboxLeft, bboxTop, dispW, dispH, occlusion) || [
      '0% 0%',
      '100% 0%',
      '100% 100%',
      '0% 100%',
    ];
    const hasBelowClip = computeBelowClipOuter(bboxLeft, bboxTop, dispW, dispH, occlusion) !== null;

    const rawPoly = occlusion.backrest_polygon;
    let hole = null;
    if (Array.isArray(rawPoly) && rawPoly.length >= 3) {
      let pts = rawPoly
        .map((p) => [Number(p[0]), Number(p[1])])
        .filter((p) => Number.isFinite(p[0]) && Number.isFinite(p[1]));
      const minY = Number(occlusion.backrest_min_y);
      if (Number.isFinite(minY)) {
        pts = clipPolygonBelowY(pts, minY);
      }
      if (pts.length >= 3) {
        hole = pointsToClipPercent(pts, bboxLeft, bboxTop, dispW, dispH);
      }
    }

    if (!hasBelowClip && !hole) return 'none';
    if (hole && hole.length >= 3) {
      return `polygon(evenodd, ${outer.join(', ')}, ${hole.join(', ')})`;
    }
    return `polygon(${outer.join(', ')})`;
  }

  function shouldFlipHorizontal(naturalFacing, targetFacing) {
    if (!targetFacing || targetFacing === 'down') return false;
    if (naturalFacing === 'right') return targetFacing === 'left';
    if (naturalFacing === 'left') return targetFacing === 'right';
    if (naturalFacing === 'down') return targetFacing === 'left';
    return false;
  }

  function applyActorFlip(actor) {
    const img = actor.seatRef.spriteImg;
    const flipTarget = actor.seatRef.walkSheetWindow || img;
    if (!flipTarget) return;
    const naturalFacing = getPoseNaturalFacing(actor.member, actor.resolvedPose || 'seated');
    const flip = shouldFlipHorizontal(naturalFacing, actor.facing);
    flipTarget.classList.toggle('is-flipped', flip);
    if (img && img !== flipTarget) {
      img.classList.remove('is-flipped');
    }
  }

  function renderActorTransform(actor) {
    if (!actor || !actor.seatRef) return;
    const scale = currentScale;
    const charScale = Number(actor.member.scale) > 0 ? Number(actor.member.scale) : 1;

    let dispW;
    let dispH;
    let bboxLeft;
    let bboxTop;
    let sortY;
    let clipPath = 'none';

    if (actor.mode === 'seated') {
      const geo = computeSeatedGeometry(actor);
      dispW = geo.dispW;
      dispH = geo.dispH;
      bboxLeft = geo.bboxLeft;
      bboxTop = geo.bboxTop;
      sortY = geo.sortY;
      clipPath = computeOcclusionClipPath(
        bboxLeft,
        bboxTop,
        dispW,
        dispH,
        actor.seat.occlusion
      );
    } else if (actor.mode === 'resting' && actor.location.kind === 'lounge' && actor.location.spot) {
      const geo = computeRestSpotGeometry(actor, actor.location.spot);
      dispW = geo.dispW;
      dispH = geo.dispH;
      bboxLeft = geo.bboxLeft;
      bboxTop = geo.bboxTop;
      sortY = geo.sortY;
      clipPath = 'none';
    } else if (usesWalkCycle(actor)) {
      // 4 帧条带：按 json 脚底锚点对齐路径点；显示高度仍按 walk 有效框高来缩放
      const cycle = getWalkCycle(actor.member.id);
      const poseScale = getPoseScale(actor.member, 'walk');
      const fw = Number(cycle.frame_w) || 128;
      const fh = Number(cycle.frame_h) || 256;
      const anchorX = Array.isArray(cycle.anchor) ? Number(cycle.anchor[0]) : fw * 0.5;
      const anchorY = Array.isArray(cycle.anchor) ? Number(cycle.anchor[1]) : fh;
      const contentH = Number(cycle.content_h) > 0
        ? Number(cycle.content_h)
        : Math.max(1, anchorY - (Number(cycle.content_top) || 0));
      const unit = (walkBboxHeightPx * charScale * poseScale) / contentH;
      dispW = fw * unit;
      dispH = fh * unit;
      bboxLeft = actor.x - anchorX * unit;
      bboxTop = actor.y - anchorY * unit;
      sortY = actor.y;
      clipPath = 'none';
    } else {
      // walking / standing：按 walk 有效框高 105px，脚底（底边中点）对齐路径点
      const poseScale = getPoseScale(actor.member, 'walk');
      dispH = walkBboxHeightPx * charScale * poseScale;
      dispW = dispH * getActorAspect(actor);
      bboxLeft = actor.x - 0.5 * dispW;
      bboxTop = actor.y - dispH;
      sortY = actor.y;
      clipPath = 'none';
    }

    // 步行动画：条带角色只播帧，去掉轻压和摇摆；单帧角色仍以脚底为原点做轻弹/微摇
    const animEl = actor.seatRef.spriteAnim;
    const shadowEl = actor.seatRef.shadow;
    if (shadowEl) {
      if (usesWalkCycle(actor)) {
        const cycle = getWalkCycle(actor.member.id);
        const fh = Number(cycle.frame_h) || 256;
        const anchorY = Array.isArray(cycle.anchor) ? Number(cycle.anchor[1]) : fh;
        shadowEl.style.bottom = `${(((fh - anchorY) / fh) * 100).toFixed(3)}%`;
      } else {
        shadowEl.style.bottom = '';
      }
    }
    if (actor.mode === 'walking' && usesWalkCycle(actor)) {
      animEl.style.transform = '';
      if (shadowEl) {
        shadowEl.style.transform = 'translate(-50%, 50%)';
      }
      applyWalkSheetFrame(actor);
    } else if (actor.mode === 'walking') {
      const speedRatio = actor.speed > 0 ? clamp((actor.walkSpeedNow || 0) / actor.speed, 0, 1) : 0;
      const phase = (actor.walkTraveledDist / GAIT.strideLenPx) * Math.PI;
      const lift = Math.abs(Math.sin(phase)) * speedRatio;
      const sway = Math.sin(phase) * GAIT.swayDeg * speedRatio;
      animEl.style.transform = `rotate(${sway.toFixed(2)}deg) scaleY(${(1 - GAIT.bobScale * 0.5 + GAIT.bobScale * lift).toFixed(4)})`;
      if (shadowEl) {
        shadowEl.style.transform = `translate(-50%, 50%) scale(${(1 - 0.12 * lift).toFixed(3)}, ${(1 - 0.08 * lift).toFixed(3)})`;
      }
    } else if (animEl.style.transform) {
      animEl.style.transform = '';
      if (shadowEl) shadowEl.style.transform = '';
    }

    const root = actor.seatRef.root;
    root.style.left = `${bboxLeft * scale}px`;
    root.style.top = `${bboxTop * scale}px`;
    root.style.width = `${dispW * scale}px`;
    root.style.height = `${dispH * scale}px`;
    root.style.zIndex = String(Math.max(10, Math.round(sortY)));

    actor.seatRef.spriteClip.style.clipPath = clipPath;
    actor.seatRef.spriteClip.style.webkitClipPath = clipPath;

    root.classList.toggle('is-seated', actor.mode === 'seated');
    root.classList.toggle('is-walking', actor.mode === 'walking');
    root.classList.toggle('is-resting', actor.mode === 'resting');
    root.classList.toggle('is-standing', actor.mode === 'standing');

    if (actor.seatRef.nameplate) {
      const plateX = usesWalkCycle(actor) ? actor.x : bboxLeft + dispW * 0.5;
      const plateY = usesWalkCycle(actor) ? actor.y : bboxTop + dispH;
      actor.seatRef.nameplate.style.left = `${plateX * scale}px`;
      actor.seatRef.nameplate.style.top = `${plateY * scale}px`;
    }
  }

  function layoutScene() {
    if (!dom.officeStage) return;
    const stageWidth =
      dom.officeStage.clientWidth || dom.officeStage.getBoundingClientRect().width;
    if (!stageWidth || stageWidth <= 0) return;

    currentScale = stageWidth / sceneWidth;
    dom.officeStage.style.setProperty('--scene-scale', String(currentScale));

    for (const item of emptySeatEls) {
      item.el.style.left = `${item.xy[0] * currentScale}px`;
      item.el.style.top = `${item.xy[1] * currentScale}px`;
    }

    for (const actor of actorById.values()) {
      renderActorTransform(actor);
    }
  }

  function initSceneResizeObserver() {
    if (typeof ResizeObserver === 'function' && dom.officeStage) {
      const observer = new ResizeObserver(() => {
        layoutScene();
      });
      observer.observe(dom.officeStage);
    }
    window.addEventListener('resize', layoutScene);
  }

  /* ---------------- 气泡系统（状态图标气泡 + 口头禅/短气泡） ---------------- */

  function syncBubbleVisibility(actor) {
    const state = stateById.get(actor.member.id);
    if (!state) return;
    const status = state.status;
    const meta = STATUS_META[status] || STATUS_META.idle;
    const ref = actor.seatRef;

    const hasSpeech = Boolean(actor.activeSpeechText);
    const isBusy =
      status === 'running' ||
      status === 'waiting' ||
      status === 'blocked' ||
      status === 'billing';

    if (hasSpeech) {
      ref.catchphraseEl.textContent = actor.activeSpeechText;
      ref.catchphraseEl.classList.toggle('is-chat', actor.activeSpeechKind === 'chat');
      ref.catchphraseEl.classList.toggle('is-done-flash', actor.activeSpeechKind === 'done-flash');
      ref.catchphraseEl.hidden = false;
    } else {
      ref.catchphraseEl.hidden = true;
      ref.catchphraseEl.textContent = '';
    }

    // running/waiting/blocked/billing 始终显示状态气泡；idle/done/offline 有临时口头禅时让位给口头禅，平时静坐/停留显示状态图标
    const showStatusBubble = isBusy || (!hasSpeech && actor.mode !== 'walking');

    if (showStatusBubble) {
      setStatusClass(ref.indicator, status);
      ref.indicator.hidden = false;
      ref.indicatorIcon.textContent = meta.icon;

      let textToShow = '';
      if (status === 'running') {
        textToShow = truncateTask(state.task, 12);
      } else if (meta.bubbleText) {
        textToShow = meta.bubbleText;
      }

      if (textToShow) {
        ref.indicator.classList.remove('is-icon-only');
        ref.indicatorText.textContent = textToShow;
        ref.indicatorText.hidden = false;
      } else {
        ref.indicator.classList.add('is-icon-only');
        ref.indicatorText.textContent = '';
        ref.indicatorText.hidden = true;
      }
    } else {
      ref.indicator.hidden = true;
      ref.indicatorText.hidden = true;
    }
  }

  function showSpeechBubble(actor, text, durationMs, kind) {
    if (!actor || !text) return;
    actor.activeSpeechText = text;
    actor.activeSpeechKind = kind || 'catchphrase';
    syncBubbleVisibility(actor);

    const dur = durationMs || randBetween(TIMING.bubbleMinMs, TIMING.bubbleMaxMs);
    scheduleTimer(`bubble:${actor.member.id}`, dur, () => {
      actor.activeSpeechText = '';
      actor.activeSpeechKind = '';
      syncBubbleVisibility(actor);
    });
  }

  function clearSpeechBubble(actor) {
    cancelTimer(`bubble:${actor.member.id}`);
    if (actor.activeSpeechText) {
      actor.activeSpeechText = '';
      actor.activeSpeechKind = '';
      syncBubbleVisibility(actor);
    }
  }

  function popRandomCatchphrase(actor) {
    const phrases = actor.member.catchphrases;
    if (!Array.isArray(phrases) || phrases.length === 0) return;
    const text = pickRandom(phrases);
    if (text) {
      showSpeechBubble(actor, text, randBetween(TIMING.bubbleMinMs, TIMING.bubbleMaxMs), 'catchphrase');
    }
  }

  /* ---------------- 行为与走动调度（零空转 rAF） ---------------- */

  function isWorkStatus(status) {
    return (
      status === 'running' ||
      status === 'waiting' ||
      status === 'blocked' ||
      status === 'billing'
    );
  }

  function isRoamStatus(status) {
    return status === 'idle' || status === 'done';
  }

  function ensureWalkLoop() {
    if (rafId !== null || activeWalkers.size === 0 || isPageHidden || prefersReducedMotion) {
      return;
    }
    lastFrameTs = performance.now();
    rafId = window.requestAnimationFrame(stepWalkers);
  }

  function stopWalkLoop() {
    if (rafId !== null) {
      window.cancelAnimationFrame(rafId);
      rafId = null;
    }
  }

  function releaseActorReservations(actor) {
    if (!actor) return;
    if (actor.reservedSpotId && loungeOccupancy.get(actor.reservedSpotId) === actor.member.id) {
      loungeOccupancy.delete(actor.reservedSpotId);
    }
    actor.reservedSpotId = null;

    if (actor.reservedAisleNodeId && aisleOccupancy.get(actor.reservedAisleNodeId) === actor.member.id) {
      aisleOccupancy.delete(actor.reservedAisleNodeId);
    }
    actor.reservedAisleNodeId = null;
  }

  function reserveLoungeSpot(actor, spot) {
    releaseActorReservations(actor);
    if (!spot) return;
    loungeOccupancy.set(spot.id, actor.member.id);
    actor.reservedSpotId = spot.id;
  }

  function reserveAisleNode(actor, nodeId) {
    releaseActorReservations(actor);
    if (!nodeId) return;
    aisleOccupancy.set(nodeId, actor.member.id);
    actor.reservedAisleNodeId = nodeId;
  }

  function snapActorToSeat(actor) {
    activeWalkers.delete(actor.member.id);
    releaseActorReservations(actor);
    actor.waypoints = [];
    actor.waypointIdx = 0;
    actor.destination = null;
    actor.mode = 'seated';
    actor.location = { kind: 'seat', seatId: actor.seat.id };
    actor.facing = actor.seat.facing || actor.member.default_facing || 'down';
    const geo = computeSeatedGeometry(actor);
    actor.x = geo.footX;
    actor.y = geo.footY;
    mountActorSprite(actor, 'seated');
    applyActorFlip(actor);
    renderActorTransform(actor);
    syncBubbleVisibility(actor);
    if (activeWalkers.size === 0) {
      stopWalkLoop();
    }
  }

  // 当前所在位置 → 路线起点（坐着则从臀部锚点经离座出口出发）
  function getRouteOrigin(actor) {
    if (actor.mode === 'seated') {
      const a = getSitAnchor(`seat:${actor.seat.id}`, actor.seat.xy);
      if (a) return { anchor: a };
    }
    if (actor.mode === 'resting' && actor.location.kind === 'lounge' && actor.location.spot) {
      const spot = actor.location.spot;
      const a = getSitAnchor(`spot:${spot.id}`, spot.xy);
      if (a) return { anchor: a };
    }
    // 走在离座/入座短段上（椅子范围内、格子不可走）时被改道：沿同一短段退回到它的网格出口
    if (
      actor.mode === 'walking' &&
      walkGrid &&
      !walkGrid.isWalkableXY(actor.x, actor.y) &&
      Array.isArray(actor.routePoints) &&
      actor.routePoints.length >= 2
    ) {
      const pts = actor.routePoints;
      const exitPt = actor.waypointIdx <= 0 ? pts[1] : pts[pts.length - 2];
      return { anchor: { xy: [actor.x, actor.y], exit: [exitPt.x, exitPt.y] } };
    }
    return { point: { x: actor.x, y: actor.y } };
  }

  function getRouteTarget(actor, destination) {
    if (destination.kind === 'seat') {
      const a = getSitAnchor(`seat:${actor.seat.id}`, actor.seat.xy);
      return a ? { anchor: a } : null;
    }
    if (destination.kind === 'lounge') {
      const spot = destination.spot;
      if (spot.kind === 'sit') {
        const a = getSitAnchor(`spot:${spot.id}`, spot.xy);
        return a ? { anchor: a } : null;
      }
      return { point: getStandPoint(`spot:${spot.id}`, spot.xy) };
    }
    if (destination.kind === 'node') {
      const node = graphNodes.get(destination.nodeId);
      return node ? { point: { x: node.xy[0], y: node.xy[1] } } : null;
    }
    return null;
  }

  // 返回完整点序列（首点=起步位置），失败返回 null（调用方改为直接回座，绝不直线穿墙）
  function buildRoute(actor, destination) {
    if (!walkGrid || !window.OfficeWalkGrid) return null;
    const origin = getRouteOrigin(actor);
    const target = getRouteTarget(actor, destination);
    if (!target) return null;
    return window.OfficeWalkGrid.planRoute(walkGrid, origin, target);
  }

  function startWalk(actor, destination) {
    if (prefersReducedMotion) {
      if (destination.kind === 'seat') {
        snapActorToSeat(actor);
      }
      return;
    }

    // 起身：脚底放到臀部锚点（椅面/沙发面），先走离座短段到网格出口，再按 A* 路线走
    const route = buildRoute(actor, destination);
    const waypoints = route ? route.slice(1) : [];
    if (waypoints.length === 0) {
      if (destination.kind === 'seat') {
        snapActorToSeat(actor);
      }
      return;
    }

    // 占用表登记：出发即占用目标位，避免两人同时走向同一位置
    if (destination.kind === 'lounge') {
      reserveLoungeSpot(actor, destination.spot);
    } else if (destination.kind === 'node') {
      reserveAisleNode(actor, destination.nodeId);
    } else {
      releaseActorReservations(actor);
    }

    actor.x = route[0].x;
    actor.y = route[0].y;
    actor.destination = destination;
    actor.waypoints = waypoints;
    actor.routePoints = route;
    actor.waypointIdx = 0;
    actor.walkSpeedNow = 0;
    actor.gaitPhase = 0;
    actor.mode = 'walking';
    actor.location = { kind: 'transit' };

    // 路程总长，用于在途中随机冒一次口头禅
    let totalDist = 0;
    let prevX = actor.x;
    let prevY = actor.y;
    for (const pt of waypoints) {
      totalDist += Math.hypot(pt.x - prevX, pt.y - prevY);
      prevX = pt.x;
      prevY = pt.y;
    }
    actor.walkTotalDist = totalDist;
    actor.walkTraveledDist = 0;
    actor.walkAnimElapsedMs = 0;
    actor.midWalkBubbleRatio =
      destination.kind !== 'seat' && Math.random() < 0.4 ? randBetween(0.28, 0.72) : -1;

    mountActorSprite(actor, 'walk');
    applyWalkSheetFrame(actor);
    renderActorTransform(actor);
    syncBubbleVisibility(actor);

    activeWalkers.add(actor.member.id);
    ensureWalkLoop();
  }

  function checkLoungeEncounter(arrivedActor) {
    if (!arrivedActor || arrivedActor.location.kind !== 'lounge') return false;
    const now = Date.now();
    if (now - arrivedActor.lastChatAt < TIMING.chatCooldownMs) return false;

    for (const other of actorById.values()) {
      if (other === arrivedActor) continue;
      if (other.location.kind !== 'lounge') continue;
      if (other.mode !== 'resting' && other.mode !== 'standing') continue;
      if (now - other.lastChatAt < TIMING.chatCooldownMs) continue;

      // 站位的人转向彼此；沙发/吧台凳坐位的人保持座位朝向以免背对房间
      if (Math.abs(other.x - arrivedActor.x) > 4) {
        if (arrivedActor.mode === 'standing') {
          arrivedActor.facing = other.x > arrivedActor.x ? 'right' : 'left';
          applyActorFlip(arrivedActor);
        }
        if (other.mode === 'standing') {
          other.facing = arrivedActor.x > other.x ? 'right' : 'left';
          applyActorFlip(other);
        }
      }

      arrivedActor.lastChatAt = now;
      other.lastChatAt = now;
      showSpeechBubble(arrivedActor, '…', 2600, 'chat');
      showSpeechBubble(other, '…', 2600, 'chat');
      return true;
    }
    return false;
  }

  function onWalkArrival(actor) {
    activeWalkers.delete(actor.member.id);
    const dest = actor.destination;
    actor.destination = null;
    actor.waypoints = [];
    actor.routePoints = null;
    actor.waypointIdx = 0;
    actor.walkSpeedNow = 0;

    const state = stateById.get(actor.member.id);
    const status = state ? state.status : 'idle';

    // 如果在走动途中状态变成了需回工位，直接再走回工位（demo 巡走除外）
    if (dest?.kind !== 'seat' && !isRoamStatus(status) && !actor.demoRole) {
      startWalk(actor, { kind: 'seat' });
      return;
    }

    if (!dest || dest.kind === 'seat') {
      snapActorToSeat(actor);
      if (actor.demoRole) {
        continueDemoWalk(actor);
      } else if (isRoamStatus(status)) {
        scheduleRoamAction(actor, false);
      }
      return;
    }

    if (dest.kind === 'lounge') {
      actor.location = { kind: 'lounge', spot: dest.spot };
      if (dest.spot.kind === 'sit') {
        // 休息区真实座位（沙发/吧台凳）：使用 rest 坐姿，臀部对齐 spot.xy
        actor.mode = 'resting';
        actor.facing = dest.spot.facing || 'right';
        mountActorSprite(actor, 'rest');
      } else {
        // 休息区站位（stand_table / stand_window）：使用 walk 图静止站立 + 轻微呼吸
        // 站位已吸附到可走格，停在路线终点（不再跳回原始坐标）
        actor.mode = 'standing';
        actor.facing = dest.spot.facing || actor.facing || 'left';
        mountActorSprite(actor, 'walk');
      }
    } else if (dest.kind === 'node') {
      // 走道点只能站立（使用 walk 图静止），不能悬空使用 rest 坐姿
      actor.mode = 'standing';
      actor.location = { kind: 'node', nodeId: dest.nodeId };
      mountActorSprite(actor, 'walk');
    }

    applyActorFlip(actor);
    renderActorTransform(actor);
    syncBubbleVisibility(actor);

    const chatted = dest.kind === 'lounge' ? checkLoungeEncounter(actor) : false;
    if (!chatted && Math.random() < 0.45) {
      popRandomCatchphrase(actor);
    }

    if (actor.demoRole) {
      continueDemoWalk(actor);
    } else if (isRoamStatus(status)) {
      scheduleRoamAction(actor, false);
    }
  }

  function stepWalkers(nowTs) {
    rafId = null;
    if (isPageHidden || prefersReducedMotion || activeWalkers.size === 0) {
      return;
    }

    const dt = Math.min(0.08, Math.max(0, (nowTs - lastFrameTs) / 1000));
    lastFrameTs = nowTs;

    const arrived = [];
    for (const memberId of activeWalkers) {
      const actor = actorById.get(memberId);
      if (!actor || actor.mode !== 'walking') {
        activeWalkers.delete(memberId);
        continue;
      }

      // 速度：起步加速、到站前按剩余距离减速（v ≤ sqrt(2·a·剩余)），中段恒速
      const remainingTotal = Math.max(0, actor.walkTotalDist - actor.walkTraveledDist);
      const brakeCap = Math.sqrt(2 * GAIT.accelPxPerS2 * remainingTotal);
      let speedNow = Math.min(actor.speed, (actor.walkSpeedNow || 0) + GAIT.accelPxPerS2 * dt, brakeCap);
      speedNow = Math.max(speedNow, GAIT.minSpeedPxPerS);
      actor.walkSpeedNow = speedNow;

      let remainingMove = speedNow * dt;
      while (remainingMove > 0 && actor.waypointIdx < actor.waypoints.length) {
        const target = actor.waypoints[actor.waypointIdx];
        const dx = target.x - actor.x;
        const dy = target.y - actor.y;
        const segDist = Math.hypot(dx, dy);

        // 按水平移动方向镜像；近乎竖直的段保持原朝向，避免抖动
        if (Math.abs(dx) > GAIT.flipMinDx && Math.abs(dx) > 0.25 * Math.abs(dy)) {
          const nextFacing = dx > 0 ? 'right' : 'left';
          if (actor.facing !== nextFacing) {
            actor.facing = nextFacing;
            applyActorFlip(actor);
          }
        }

        if (segDist <= remainingMove) {
          actor.x = target.x;
          actor.y = target.y;
          actor.walkTraveledDist += segDist;
          remainingMove -= segDist;
          actor.waypointIdx += 1;
        } else {
          const ratio = remainingMove / segDist;
          actor.x += dx * ratio;
          actor.y += dy * ratio;
          actor.walkTraveledDist += remainingMove;
          remainingMove = 0;
        }
      }

      actor.walkAnimElapsedMs = (actor.walkAnimElapsedMs || 0) + dt * 1000;

      if (
        actor.midWalkBubbleRatio > 0 &&
        actor.walkTotalDist > 0 &&
        actor.walkTraveledDist / actor.walkTotalDist >= actor.midWalkBubbleRatio
      ) {
        actor.midWalkBubbleRatio = -1;
        popRandomCatchphrase(actor);
      }

      if (usesWalkCycle(actor)) {
        applyWalkSheetFrame(actor);
      }
      renderActorTransform(actor);

      if (actor.waypointIdx >= actor.waypoints.length) {
        arrived.push(actor);
      }
    }

    for (const actor of arrived) {
      onWalkArrival(actor);
    }

    if (activeWalkers.size > 0 && !isPageHidden && !prefersReducedMotion) {
      rafId = window.requestAnimationFrame(stepWalkers);
    }
  }

  function pickAvailableLoungeSpot(excludeSpotId) {
    const candidates = loungeSpots.filter(
      (spot) => spot.id !== excludeSpotId && !loungeOccupancy.has(spot.id)
    );
    return candidates.length > 0 ? pickRandom(candidates) : null;
  }

  function pickAvailableAisleNode(excludeNodeId) {
    const freeNodes = wanderNodeIds.filter(
      (id) => id !== excludeNodeId && !aisleOccupancy.has(id)
    );
    if (freeNodes.length > 0) return pickRandom(freeNodes);
    const fallback = wanderNodeIds.filter((id) => id !== excludeNodeId);
    return pickRandom(fallback.length > 0 ? fallback : wanderNodeIds);
  }

  function pickRoamDestination(actor) {
    // 在走道点站一会儿后直接回自己座位
    if (actor.location.kind === 'node') {
      return { kind: 'seat' };
    }

    // 在休息区停留后，约 55% 回座位，45% 换一个空闲休息位（满员则回座位）
    if (actor.location.kind === 'lounge') {
      if (Math.random() < 0.55) {
        return { kind: 'seat' };
      }
      const nextSpot = pickAvailableLoungeSpot(actor.location.spot?.id || null);
      if (nextSpot) {
        return { kind: 'lounge', spot: nextSpot };
      }
      return { kind: 'seat' };
    }

    // 从工位出发：优先去有空位的休息区（沙发/吧台凳/站位）；若休息位已满，则在走道点站一会儿再回座
    if (loungeSpots.length > 0 && Math.random() < 0.8) {
      const spot = pickAvailableLoungeSpot(null);
      if (spot) {
        return { kind: 'lounge', spot };
      }
    }

    const nodeId = pickAvailableAisleNode(null);
    if (nodeId) {
      return { kind: 'node', nodeId };
    }
    return { kind: 'seat' };
  }

  function getDemoWalkNodes(actor) {
    const list = actor && Array.isArray(actor.demoPatrolNodes) && actor.demoPatrolNodes.length
      ? actor.demoPatrolNodes
      : DEMO_WALK_NODES;
    return list.filter((id) => graphNodes.has(id));
  }

  function startDemoPatrol(actor, idx) {
    const nodes = getDemoWalkNodes(actor);
    if (!actor || nodes.length === 0) return;
    const nextIdx = ((idx % nodes.length) + nodes.length) % nodes.length;
    actor.demoPatrolIndex = nextIdx;
    startWalk(actor, { kind: 'node', nodeId: nodes[nextIdx] });
  }

  function continueDemoWalk(actor) {
    if (!actor || !actor.demoRole) return;
    if (actor.demoRole === 'patrol') {
      const nodes = getDemoWalkNodes(actor);
      if (nodes.length === 0) return;
      const nextIdx = (actor.demoPatrolIndex || 0) + 1;
      scheduleTimer(`demo:${actor.member.id}`, 400, () => {
        if (prefersReducedMotion) return;
        if (actor.mode === 'walking') return;
        startDemoPatrol(actor, nextIdx);
      });
      return;
    }
    // stool：到达吧台凳后保持坐着，不再走开
  }

  function maybeStartDemoWalk() {
    if (!isDemoWalk || prefersReducedMotion) return;

    if (!demoWalkStarted) {
      const walker = actorById.get(DEMO_WALK_MEMBER_ID);
      const sitter = actorById.get(DEMO_SIT_MEMBER_ID);
      const spot = loungeSpots.find((s) => s.id === DEMO_SIT_SPOT_ID);
      const walkerState = walker ? stateById.get(walker.member.id) : null;
      const sitterState = sitter ? stateById.get(sitter.member.id) : null;
      if (
        walker &&
        sitter &&
        spot &&
        walkerState &&
        isRoamStatus(walkerState.status) &&
        sitterState &&
        isRoamStatus(sitterState.status)
      ) {
        demoWalkStarted = true;
        walker.demoRole = 'patrol';
        sitter.demoRole = 'stool';
        cancelTimer(`roam:${walker.member.id}`);
        cancelTimer(`depart:${walker.member.id}`);
        cancelTimer(`roam:${sitter.member.id}`);
        cancelTimer(`depart:${sitter.member.id}`);
        startDemoPatrol(walker, 0);
        startWalk(sitter, { kind: 'lounge', spot });
      }
    }

    if (!demoInstaboxStarted) {
      const instabox = actorById.get(DEMO_WALK_INSTABOX_ID);
      if (instabox) {
        demoInstaboxStarted = true;
        instabox.demoRole = 'patrol';
        instabox.demoPatrolNodes = DEMO_WALK_INSTABOX_NODES;
        cancelTimer(`roam:${instabox.member.id}`);
        cancelTimer(`depart:${instabox.member.id}`);
        startDemoPatrol(instabox, 0);
      }
    }

    if (!demoExtrasStarted) {
      demoExtrasStarted = true;
      for (const extra of DEMO_WALK_EXTRAS) {
        const actor = actorById.get(extra.id);
        if (!actor) continue;
        actor.demoRole = 'patrol';
        actor.demoPatrolNodes = extra.nodes;
        cancelTimer(`roam:${actor.member.id}`);
        cancelTimer(`depart:${actor.member.id}`);
        startDemoPatrol(actor, 0);
      }
    }
  }

  function scheduleRoamAction(actor, isInitial) {
    if (actor && actor.demoRole) return;
    const timerKey = `roam:${actor.member.id}`;
    const delay = isInitial
      ? randBetween(TIMING.initialMinMs, TIMING.initialMaxMs)
      : randBetween(TIMING.intervalMinMs, TIMING.intervalMaxMs);

    scheduleTimer(timerKey, delay, () => {
      const state = stateById.get(actor.member.id);
      if (!state || !isRoamStatus(state.status)) return;

      // prefers-reduced-motion 时不走动，仅偶尔静坐冒口头禅
      if (prefersReducedMotion) {
        popRandomCatchphrase(actor);
        scheduleRoamAction(actor, false);
        return;
      }

      if (actor.mode === 'walking') return;

      const dest = pickRoamDestination(actor);
      // done 状态从工位出发前，先冒一次 ✅
      if (state.status === 'done' && actor.mode === 'seated' && dest.kind !== 'seat') {
        showSpeechBubble(actor, '✅', TIMING.doneFlashMs, 'done-flash');
        scheduleTimer(`depart:${actor.member.id}`, Math.min(1400, TIMING.doneFlashMs), () => {
          const latest = stateById.get(actor.member.id);
          if (!latest || !isRoamStatus(latest.status) || prefersReducedMotion) return;
          startWalk(actor, dest);
        });
        return;
      }

      startWalk(actor, dest);
    });
  }

  function scheduleOfflineCatchphrase(actor, isInitial) {
    const timerKey = `offline:${actor.member.id}`;
    const delay = isInitial
      ? randBetween(TIMING.initialMinMs, TIMING.initialMaxMs)
      : randBetween(TIMING.intervalMinMs, TIMING.intervalMaxMs);

    scheduleTimer(timerKey, delay, () => {
      const state = stateById.get(actor.member.id);
      if (!state || state.status !== 'offline') return;
      popRandomCatchphrase(actor);
      scheduleOfflineCatchphrase(actor, false);
    });
  }

  function syncActorBehavior(actor, prevStatus, nextStatus) {
    if (!actor) return;
    const isFirstSync = prevStatus === null;

    if (isWorkStatus(nextStatus)) {
      cancelTimer(`roam:${actor.member.id}`);
      cancelTimer(`depart:${actor.member.id}`);
      cancelTimer(`offline:${actor.member.id}`);
      if (!actor.demoRole) {
        clearSpeechBubble(actor);
      }

      if (actor.demoRole) {
        syncBubbleVisibility(actor);
        return;
      }

      if (actor.mode !== 'seated') {
        if (prefersReducedMotion) {
          snapActorToSeat(actor);
        } else if (!(actor.mode === 'walking' && actor.destination?.kind === 'seat')) {
          startWalk(actor, { kind: 'seat' });
        }
      }
      syncBubbleVisibility(actor);
      return;
    }

    if (nextStatus === 'offline') {
      cancelTimer(`roam:${actor.member.id}`);
      cancelTimer(`depart:${actor.member.id}`);

      if (actor.mode !== 'seated') {
        if (prefersReducedMotion) {
          snapActorToSeat(actor);
        } else if (!(actor.mode === 'walking' && actor.destination?.kind === 'seat')) {
          startWalk(actor, { kind: 'seat' });
        }
      }

      if (!managedTimers.has(`offline:${actor.member.id}`)) {
        scheduleOfflineCatchphrase(actor, isFirstSync);
      }
      syncBubbleVisibility(actor);
      return;
    }

    if (isRoamStatus(nextStatus)) {
      cancelTimer(`offline:${actor.member.id}`);

      if (!isFirstSync && prevStatus !== 'done' && nextStatus === 'done' && actor.mode === 'seated') {
        showSpeechBubble(actor, '✅', TIMING.doneFlashMs, 'done-flash');
      }

      if (prefersReducedMotion && actor.mode !== 'seated') {
        snapActorToSeat(actor);
      }

      if (actor.demoRole) {
        syncBubbleVisibility(actor);
        return;
      }

      if (
        actor.mode !== 'walking' &&
        !managedTimers.has(`roam:${actor.member.id}`) &&
        !managedTimers.has(`depart:${actor.member.id}`)
      ) {
        scheduleRoamAction(actor, isFirstSync);
      }
      syncBubbleVisibility(actor);
    }
  }

  /* ---------------- 初始结构渲染 ---------------- */

  function initModeUI() {
    if (cloudConfigFallbackNotice) {
      setConnectionNotice(cloudConfigFallbackNotice);
    }
    if (effectiveMode === 'sample') {
      dom.modeBadge.hidden = false;
      dom.modeBadge.textContent = '示例数据模式';
      const nextParams = new URLSearchParams(window.location.search);
      nextParams.delete('sample');
      const qs = nextParams.toString();
      dom.modeSwitchLink.href = qs ? `${window.location.pathname}?${qs}` : window.location.pathname;
      dom.modeSwitchLink.textContent = '真实状态';
    } else {
      if (effectiveMode === 'cloud') {
        dom.modeBadge.hidden = false;
        dom.modeBadge.textContent = '云端模式';
      } else {
        dom.modeBadge.hidden = true;
      }
      const nextParams = new URLSearchParams(window.location.search);
      nextParams.set('sample', '1');
      dom.modeSwitchLink.href = `?${nextParams.toString()}`;
      dom.modeSwitchLink.textContent = '示例数据';
    }

    if (dom.sceneInterval) {
      const sec = Math.max(1, Math.round(runtimeConfig.poll_interval_ms / 1000));
      dom.sceneInterval.textContent = `每 ${sec} 秒自动同步`;
    }
    syncClearTokenButton();
  }

  function bindCloudAuthEvents() {
    if (dom.cloudAuthForm) {
      dom.cloudAuthForm.addEventListener('submit', (event) => {
        event.preventDefault();
        const raw = dom.cloudTokenInput ? dom.cloudTokenInput.value.trim() : '';
        if (!raw) {
          showCloudAuthPanel('请输入看板访问口令', false);
          return;
        }
        writeStoredToken(raw);
        if (dom.cloudTokenInput) {
          dom.cloudTokenInput.value = '';
        }
        hideCloudAuthPanel();
        setConnectionNotice('');
        currentBackoffMs = 0;
        clearPollTimer();
        refreshAll();
      });
    }

    if (dom.clearTokenBtn) {
      dom.clearTokenBtn.addEventListener('click', () => {
        const clearToken = () => {
          clearStoredToken();
          if (dom.cloudTokenInput) {
            dom.cloudTokenInput.value = '';
          }
          setConnectionNotice('');
          currentBackoffMs = 0;
          showCloudAuthPanel('请输入看板访问口令', false);
          if (dom.cloudTokenInput) {
            dom.cloudTokenInput.focus();
          }
        };
        if (window.QuotaEditUI && typeof window.QuotaEditUI.handleClearTokenClick === 'function') {
          window.QuotaEditUI.handleClearTokenClick({
            disabled: Boolean(dom.clearTokenBtn.disabled),
            editorOpen: quotaEditorOpen,
            confirm: (message) => window.confirm(message),
            onClear: clearToken,
          });
          return;
        }
        if (dom.clearTokenBtn.disabled || quotaEditorOpen) return;
        if (!window.confirm('确定退出并清除本机保存的看板口令吗？')) return;
        clearToken();
      });
    }
  }

  function createDefaultState(member) {
    const defaultStatus = member.force_offline ? 'offline' : 'idle';
    return {
      id: member.id,
      name: member.name,
      role: member.role,
      status: defaultStatus,
      model: '',
      task: member.force_offline ? '备用席位，暂未接入' : '',
      updated_at: '',
      parseError: false,
      notFound: false,
    };
  }

  function buildInitialViews() {
    if (dom.brandSubtitle) {
      dom.brandSubtitle.textContent = `${characters.length} 席位本地动态协作看板`;
    }
    if (dom.teamCount) {
      dom.teamCount.textContent = `${characters.length} 位伙伴`;
    }
    if (dom.officeStage) {
      dom.officeStage.style.aspectRatio = `${sceneWidth} / ${sceneHeight}`;
    }

    // 1) 空座位显示淡色 “虚位以待” 小牌
    const emptyFrag = document.createDocumentFragment();
    emptySeatEls.length = 0;
    for (const seat of seats) {
      if (seat.occupant) continue;
      const tag = document.createElement('span');
      tag.className = 'empty-seat-tag';
      tag.textContent = '虚位以待';
      tag.dataset.seatId = seat.id;
      emptyFrag.appendChild(tag);
      emptySeatEls.push({ el: tag, xy: seat.xy });
    }
    if (dom.officeEmptySeats) {
      dom.officeEmptySeats.textContent = '';
      dom.officeEmptySeats.appendChild(emptyFrag);
    }

    // 2) 场景角色 + 名牌 + 团队卡片
    const seatFragment = document.createDocumentFragment();
    const nameplateFragment = document.createDocumentFragment();
    const cardFragment = document.createDocumentFragment();

    for (const member of characters) {
      const initialState = createDefaultState(member);
      stateById.set(member.id, initialState);

      const seat = seatByOccupant.get(member.id);
      if (seat) {
        const seatBtn = document.createElement('button');
        seatBtn.type = 'button';
        seatBtn.className = `seat-node status-${initialState.status} is-seated`;
        if (member.is_lead) {
          seatBtn.classList.add('is-lead');
        }
        if (member.force_offline) {
          seatBtn.classList.add('is-offline');
        }
        seatBtn.dataset.memberId = member.id;
        seatBtn.addEventListener('click', () => openModal(member.id, seatBtn));

        // 头顶气泡栈（口头禅 / 聊天 / 状态图标）
        const bubbleStack = document.createElement('div');
        bubbleStack.className = 'seat-bubble-stack';
        bubbleStack.setAttribute('aria-hidden', 'true');

        const catchphraseEl = document.createElement('span');
        catchphraseEl.className = 'seat-catchphrase';
        catchphraseEl.hidden = true;

        const indicator = document.createElement('span');
        indicator.className = 'seat-indicator';
        indicator.hidden = true;

        const indicatorIcon = document.createElement('span');
        indicatorIcon.className = 'seat-indicator-icon';

        const indicatorText = document.createElement('span');
        indicatorText.className = 'seat-indicator-text';
        indicatorText.hidden = true;

        indicator.appendChild(indicatorIcon);
        indicator.appendChild(indicatorText);
        bubbleStack.appendChild(catchphraseEl);
        bubbleStack.appendChild(indicator);

        // 精灵遮挡裁切层 + 动画层
        const spriteClip = document.createElement('div');
        spriteClip.className = 'seat-sprite-clip';

        const spriteAnim = document.createElement('div');
        spriteAnim.className = 'seat-sprite-anim';
        spriteClip.appendChild(spriteAnim);

        // 脚下椭圆影子（走动/站立时显示，跟随脚底）
        const shadow = document.createElement('span');
        shadow.className = 'seat-foot-shadow';
        shadow.setAttribute('aria-hidden', 'true');

        seatBtn.appendChild(bubbleStack);
        seatBtn.appendChild(shadow);
        seatBtn.appendChild(spriteClip);

        // 悬停/聚焦名牌（主管位常显）
        const nameplate = document.createElement('span');
        nameplate.className = 'seat-nameplate';
        if (member.is_lead) {
          nameplate.classList.add('is-lead');
          const star = document.createElement('span');
          star.className = 'seat-lead-star';
          star.textContent = '★';
          star.setAttribute('aria-hidden', 'true');
          nameplate.appendChild(star);
        }
        if (member.force_offline) {
          nameplate.classList.add('is-offline');
        }
        const nameSpan = document.createElement('span');
        nameSpan.textContent = member.name;
        nameplate.appendChild(nameSpan);

        let isSeatHovered = false;
        let isSeatFocused = false;
        const syncNameplateState = () => {
          nameplate.classList.toggle('is-visible', isSeatHovered || isSeatFocused);
          let focusVisible = false;
          if (isSeatFocused) {
            try {
              focusVisible = seatBtn.matches(':focus-visible');
            } catch (_err) {
              focusVisible = true;
            }
          }
          nameplate.classList.toggle('is-focus-visible', focusVisible);
        };
        seatBtn.addEventListener('mouseenter', () => {
          isSeatHovered = true;
          syncNameplateState();
        });
        seatBtn.addEventListener('mouseleave', () => {
          isSeatHovered = false;
          syncNameplateState();
        });
        seatBtn.addEventListener('focus', () => {
          isSeatFocused = true;
          syncNameplateState();
        });
        seatBtn.addEventListener('blur', () => {
          isSeatFocused = false;
          syncNameplateState();
        });

        const seatRef = {
          root: seatBtn,
          spriteClip,
          spriteAnim,
          shadow,
          spriteImg: null,
          indicator,
          indicatorIcon,
          indicatorText,
          catchphraseEl,
          nameplate,
          usingAvatarFallback: false,
        };

        const actor = {
          member,
          seat,
          seatRef,
          mode: 'seated',
          location: { kind: 'seat', seatId: seat.id },
          x: seat.xy[0],
          y: seat.xy[1],
          facing: seat.facing || member.default_facing || 'down',
          resolvedPose: '',
          speed: randBetween(64, 76),
          waypoints: [],
          routePoints: null,
          waypointIdx: 0,
          walkSpeedNow: 0,
          destination: null,
          walkTotalDist: 0,
          walkTraveledDist: 0,
          midWalkBubbleRatio: -1,
          activeSpeechText: '',
          activeSpeechKind: '',
          reservedSpotId: null,
          reservedAisleNodeId: null,
          lastChatAt: 0,
          prevSyncedStatus: null,
        };

        mountActorSprite(actor, 'seated');
        const geo = computeSeatedGeometry(actor);
        actor.x = geo.footX;
        actor.y = geo.footY;

        actorById.set(member.id, actor);
        seatFragment.appendChild(seatBtn);
        nameplateFragment.appendChild(nameplate);
      }

      // 下方团队卡片
      const cardBtn = document.createElement('button');
      cardBtn.type = 'button';
      cardBtn.className = `team-card status-${initialState.status}`;
      if (member.is_lead) {
        cardBtn.classList.add('is-lead');
      }
      cardBtn.dataset.memberId = member.id;
      cardBtn.addEventListener('click', () => openModal(member.id, cardBtn));

      const avatarBox = document.createElement('div');
      avatarBox.className = 'card-avatar-box';
      avatarBox.appendChild(createAvatarContent(member, 'card-avatar-img'));

      const cardBody = document.createElement('div');
      cardBody.className = 'card-body';

      const topRow = document.createElement('div');
      topRow.className = 'card-top-row';

      const nameEl = document.createElement('span');
      nameEl.className = 'card-name';
      nameEl.textContent = member.name;
      topRow.appendChild(nameEl);

      if (member.is_lead) {
        const leadTag = document.createElement('span');
        leadTag.className = 'lead-badge';
        leadTag.textContent = '主管';
        topRow.appendChild(leadTag);
      }

      const roleEl = document.createElement('div');
      roleEl.className = 'card-role';
      roleEl.textContent = member.role;

      const statusRow = document.createElement('div');
      statusRow.className = 'card-status-row';

      const statusDot = document.createElement('span');
      statusDot.className = `status-dot status-${initialState.status}`;
      statusDot.setAttribute('aria-hidden', 'true');

      const initialMeta = STATUS_META[initialState.status] || STATUS_META.idle;

      const statusIcon = document.createElement('span');
      statusIcon.className = 'card-status-icon';
      statusIcon.textContent = initialMeta.icon;
      statusIcon.setAttribute('aria-hidden', 'true');

      const statusText = document.createElement('span');
      statusText.className = 'card-status-text';
      statusText.textContent = initialMeta.label;

      statusRow.appendChild(statusDot);
      statusRow.appendChild(statusIcon);
      statusRow.appendChild(statusText);

      const staleTag = document.createElement('span');
      staleTag.className = 'stale-tag';
      staleTag.hidden = true;
      statusRow.appendChild(staleTag);

      const taskPreview = document.createElement('p');
      taskPreview.className = 'card-task-preview';
      taskPreview.textContent = initialState.task || '暂无进行中任务';

      cardBody.appendChild(topRow);
      cardBody.appendChild(roleEl);
      cardBody.appendChild(statusRow);
      cardBody.appendChild(taskPreview);

      cardBtn.appendChild(avatarBox);
      cardBtn.appendChild(cardBody);

      cardRefs.set(member.id, {
        root: cardBtn,
        statusDot,
        statusIcon,
        statusText,
        staleTag,
        taskPreview,
      });
      cardFragment.appendChild(cardBtn);
    }

    dom.officeSeats.textContent = '';
    dom.officeSeats.appendChild(seatFragment);
    if (dom.officeNameplates) {
      dom.officeNameplates.textContent = '';
      dom.officeNameplates.appendChild(nameplateFragment);
    }
    dom.teamGrid.textContent = '';
    dom.teamGrid.appendChild(cardFragment);

    layoutScene();
  }

  /* ---------------- 数据拉取与状态归一化 ---------------- */

  function normalizeMemberStatusPayload(member, data, opts) {
    const baseState = createDefaultState(member);
    const options = opts || {};

    if (options.parseError) {
      baseState.parseError = true;
      return baseState;
    }

    if (options.missingAsOffline) {
      baseState.status = 'offline';
      baseState.notFound = true;
      baseState.task = member.force_offline ? '备用席位，暂未接入' : '';
      return baseState;
    }

    if (!data || typeof data !== 'object' || Array.isArray(data)) {
      if (options.notFound) {
        baseState.notFound = true;
      } else {
        baseState.parseError = true;
      }
      return baseState;
    }

    if (typeof data.model === 'string') {
      baseState.model = data.model.trim();
    }
    if (typeof data.task === 'string') {
      baseState.task = data.task.trim();
    }
    if (typeof data.updated_at === 'string') {
      baseState.updated_at = data.updated_at.trim();
    }

    if (member.force_offline) {
      baseState.status = 'offline';
      if (!baseState.task) {
        baseState.task = '备用席位，暂未接入';
      }
    } else if (typeof data.status === 'string' && VALID_STATUSES.has(data.status)) {
      baseState.status = data.status;
    } else {
      baseState.status = 'idle';
    }

    return baseState;
  }

  async function fetchMemberState(member, timestamp) {
    const url = getStatusUrl(member.id, timestamp);
    const res = await fetchJsonWithTimeout(url, { cache: 'no-store' });

    if (res.parseError) {
      return {
        state: normalizeMemberStatusPayload(member, null, { parseError: true }),
        networkError: false,
      };
    }
    if (!res.ok) {
      return {
        state: normalizeMemberStatusPayload(member, null, { notFound: true }),
        networkError: res.status === 0,
      };
    }

    return {
      state: normalizeMemberStatusPayload(member, res.data, {}),
      networkError: false,
    };
  }

  async function fetchCloudBatch() {
    if (!runtimeConfig.api_base) {
      setConnectionNotice('云端模式未配置 api_base');
      return { ok: false, stopPolling: true, networkError: false };
    }

    const token = readStoredToken();
    if (!token) {
      showCloudAuthPanel('请输入看板访问口令', false);
      return { ok: false, stopPolling: true, networkError: false };
    }

    const res = await fetchJsonWithTimeout(`${runtimeConfig.api_base}/status`, {
      cache: 'no-store',
      headers: {
        Authorization: `Bearer ${token}`,
      },
    });

    if (res.status === 401 || res.status === 403) {
      clearStoredToken();
      setConnectionNotice('');
      showCloudAuthPanel('口令无效', true);
      return { ok: false, stopPolling: true, networkError: false };
    }

    if (!res.ok || res.parseError || !res.data || typeof res.data !== 'object' || Array.isArray(res.data)) {
      return { ok: false, stopPolling: false, networkError: true };
    }

    const payload = res.data;
    const itemsMap =
      payload.items && typeof payload.items === 'object' && !Array.isArray(payload.items)
        ? payload.items
        : payload;

    const states = characters.map((member) => {
      const hasEntry = Object.prototype.hasOwnProperty.call(itemsMap, member.id);
      const item = hasEntry ? itemsMap[member.id] : null;
      if (!hasEntry || !item || typeof item !== 'object' || Array.isArray(item)) {
        return normalizeMemberStatusPayload(member, null, { missingAsOffline: true });
      }
      return normalizeMemberStatusPayload(member, item, {});
    });

    hideCloudAuthPanel();
    return { ok: true, states, stopPolling: false, networkError: false };
  }

  /* ---------------- 界面增量更新 ---------------- */

  function setStatusClass(el, status) {
    for (const s of VALID_STATUSES) {
      el.classList.remove(`status-${s}`);
    }
    el.classList.add(`status-${status}`);
  }

  function updateActorAndCard(member, state) {
    const meta = STATUS_META[state.status] || STATUS_META.idle;
    const actor = actorById.get(member.id);
    const stale = isStateStale(state);
    const staleTime = stale ? formatUpdatedAtCompact(state.updated_at) : '';

    if (actor) {
      const isOffline = state.status === 'offline';
      actor.seatRef.root.classList.toggle('is-stale', stale);
      if (actor.seatRef.nameplate) {
        actor.seatRef.nameplate.classList.toggle('is-stale', stale);
      }
      setStatusClass(actor.seatRef.root, state.status);
      actor.seatRef.root.classList.toggle('is-offline', isOffline);
      if (actor.seatRef.nameplate) {
        actor.seatRef.nameplate.classList.toggle('is-offline', isOffline);
      }

      actor.seatRef.root.setAttribute(
        'aria-label',
        `${member.name}，${member.role}，状态：${meta.label}${stale ? `（${Stale.STALE_LABEL}，最后更新 ${staleTime}）` : ''}${state.task ? `，当前任务：${state.task}` : ''}`
      );
      const staleSuffix = stale ? `【${Stale.STALE_LABEL}，最后更新 ${staleTime}】` : '';
      actor.seatRef.root.title = state.task
        ? `${member.name}（${meta.icon} ${meta.label}）${staleSuffix}：${state.task}`
        : `${member.name}（${meta.icon} ${meta.label}）${staleSuffix}`;

      const prevStatus = actor.prevSyncedStatus;
      actor.prevSyncedStatus = state.status;
      syncActorBehavior(actor, prevStatus, state.status);
    }

    const card = cardRefs.get(member.id);
    if (card) {
      setStatusClass(card.root, state.status);
      setStatusClass(card.statusDot, state.status);
      card.root.classList.toggle('is-stale', stale);
      card.staleTag.hidden = !stale;
      card.staleTag.textContent = stale ? `${Stale.STALE_LABEL} · ${staleTime}` : '';
      card.staleTag.title = stale ? Stale.staleTitle() : '';
      card.statusIcon.textContent = meta.icon;
      card.statusText.textContent = meta.label;
      if (state.task) {
        card.taskPreview.textContent = state.task;
      } else if (state.status === 'offline') {
        card.taskPreview.textContent = '备用席位，暂未接入';
      } else {
        card.taskPreview.textContent = '暂无当前任务';
      }
    }
  }

  /* ---------------- 需要你关注区块 ---------------- */

  function isAttentionStatus(status) {
    return status === 'blocked' || status === 'billing' || status === 'waiting';
  }

  function renderAttentionSection() {
    const attentionItems = [];

    for (const member of characters) {
      const state = stateById.get(member.id);
      if (state && isAttentionStatus(state.status)) {
        attentionItems.push({ member, state });
      }
    }

    attentionItems.sort((a, b) => {
      const pa = ATTENTION_PRIORITY[a.state.status] ?? 99;
      const pb = ATTENTION_PRIORITY[b.state.status] ?? 99;
      return pa - pb;
    });

    dom.attentionCount.textContent = `${attentionItems.length} 项`;

    if (attentionItems.length > 0) {
      dom.attentionJump.hidden = false;
      dom.attentionJumpText.textContent = `待关注 ${attentionItems.length}`;
    } else {
      dom.attentionJump.hidden = true;
    }

    dom.attentionList.textContent = '';

    if (attentionItems.length === 0) {
      const emptyEl = document.createElement('div');
      emptyEl.className = 'attention-empty';
      emptyEl.textContent = '暂无';
      dom.attentionList.appendChild(emptyEl);
      return;
    }

    const fragment = document.createDocumentFragment();
    for (const { member, state } of attentionItems) {
      const meta = STATUS_META[state.status] || STATUS_META.idle;

      const itemBtn = document.createElement('button');
      itemBtn.type = 'button';
      const attentionStale = isStateStale(state);
      itemBtn.className = `attention-card status-${state.status}${attentionStale ? ' is-stale' : ''}`;
      itemBtn.addEventListener('click', () => openModal(member.id, itemBtn));

      const left = document.createElement('div');
      left.className = 'attention-left';

      const avatarWrap = document.createElement('div');
      avatarWrap.className = 'attention-avatar';
      avatarWrap.appendChild(createAvatarContent(member, 'card-avatar-img'));

      const info = document.createElement('div');
      info.className = 'attention-info';

      const metaRow = document.createElement('div');
      metaRow.className = 'attention-meta';

      const nameEl = document.createElement('span');
      nameEl.className = 'attention-name';
      nameEl.textContent = member.name;

      const roleEl = document.createElement('span');
      roleEl.className = 'attention-role';
      roleEl.textContent = member.role;

      metaRow.appendChild(nameEl);
      metaRow.appendChild(roleEl);

      const taskEl = document.createElement('p');
      taskEl.className = 'attention-task';
      if (state.task) {
        taskEl.textContent = state.task;
      } else if (state.status === 'blocked') {
        taskEl.textContent = '任务受阻，请点击查看详情';
      } else if (state.status === 'billing') {
        taskEl.textContent = '欠费或额度用尽，请尽快充值';
      } else {
        taskEl.textContent = '等待你的确认';
      }

      info.appendChild(metaRow);
      info.appendChild(taskEl);

      left.appendChild(avatarWrap);
      left.appendChild(info);

      const right = document.createElement('div');
      right.className = 'attention-right';

      const pill = document.createElement('span');
      pill.className = `status-pill status-${state.status}`;

      const pillDot = document.createElement('span');
      pillDot.className = `status-dot status-${state.status}`;
      pillDot.setAttribute('aria-hidden', 'true');

      const pillText = document.createElement('span');
      pillText.textContent = `${meta.icon} ${meta.label}`;

      pill.appendChild(pillDot);
      pill.appendChild(pillText);
      right.appendChild(pill);

      const compactTime = formatUpdatedAtCompact(state.updated_at);
      if (compactTime) {
        const timeEl = document.createElement('span');
        timeEl.className = 'attention-time';
        timeEl.textContent = compactTime;
        right.appendChild(timeEl);
      }
      if (attentionStale) {
        const staleEl = document.createElement('span');
        staleEl.className = 'stale-tag';
        staleEl.textContent = Stale.STALE_LABEL;
        staleEl.title = Stale.staleTitle();
        right.appendChild(staleEl);
      }

      itemBtn.appendChild(left);
      itemBtn.appendChild(right);
      fragment.appendChild(itemBtn);
    }

    dom.attentionList.appendChild(fragment);
  }

  function updateHudSummary(now) {
    let runningCount = 0;
    let attentionCount = 0;

    for (const member of characters) {
      const state = stateById.get(member.id);
      if (!state) continue;
      if (state.status === 'running') runningCount += 1;
      if (isAttentionStatus(state.status)) attentionCount += 1;
    }

    dom.hudClock.textContent = `北京时间 ${formatBeijingShort(now)}`;
    if (attentionCount > 0) {
      dom.hudSummary.textContent = `进行中 ${runningCount} · 待关注 ${attentionCount}`;
    } else {
      dom.hudSummary.textContent = `进行中 ${runningCount} · 运行平稳`;
    }
  }

  /* ---------------- 详情弹窗（一律 textContent） ---------------- */

  function renderModalContent(memberId) {
    const member = characterById.get(memberId);
    const state = stateById.get(memberId);
    if (!member || !state) return;

    const meta = STATUS_META[state.status] || STATUS_META.idle;

    setStatusClass(dom.modalAccentBar, state.status);
    setStatusClass(dom.modalStatusPill, state.status);
    setStatusClass(dom.modalStatusDot, state.status);

    dom.modalAvatarWrap.textContent = '';
    dom.modalAvatarWrap.appendChild(createAvatarContent(member, 'card-avatar-img'));

    dom.modalName.textContent = member.name;
    dom.modalLeadBadge.hidden = !member.is_lead;
    dom.modalRole.textContent = member.role;
    dom.modalStatusText.textContent = `${meta.icon} ${meta.label}`;

    if (state.task) {
      dom.modalTask.textContent = state.task;
    } else if (state.status === 'offline') {
      dom.modalTask.textContent = '备用席位，暂未接入';
    } else {
      dom.modalTask.textContent = '暂无当前任务';
    }

    dom.modalModel.textContent = state.model || '—';
    dom.modalUpdatedAt.textContent = isStateStale(state)
      ? `${formatUpdatedAt(state.updated_at)} · ${Stale.STALE_LABEL}（超过 ${Stale.STALE_AFTER_HOURS} 小时未更新）`
      : formatUpdatedAt(state.updated_at);
    dom.modalSource.textContent = getStatusSourceLabel(member.id);

    if (state.parseError) {
      dom.modalParseWarning.hidden = false;
      dom.modalParseWarning.textContent = member.force_offline
        ? `提示：状态文件 JSON 解析失败；${member.name} 席位固定显示为“未接入”。`
        : '提示：状态文件 JSON 解析失败，当前已按“空闲”状态显示。';
    } else {
      dom.modalParseWarning.hidden = true;
      dom.modalParseWarning.textContent = '';
    }
  }

  function openModal(memberId, triggerEl) {
    activeModalId = memberId;
    lastTriggerEl = triggerEl || document.activeElement;
    renderModalContent(memberId);
    dom.modalBackdrop.hidden = false;
    document.body.style.overflow = 'hidden';
    dom.modalDialog.focus();
  }

  function closeModal() {
    if (dom.modalBackdrop.hidden) return;
    dom.modalBackdrop.hidden = true;
    document.body.style.overflow = '';
    activeModalId = null;
    if (lastTriggerEl && typeof lastTriggerEl.focus === 'function') {
      lastTriggerEl.focus();
    }
    lastTriggerEl = null;
  }

  function bindModalEvents() {
    dom.modalCloseBtn.addEventListener('click', closeModal);

    dom.modalBackdrop.addEventListener('click', (event) => {
      if (event.target === dom.modalBackdrop) {
        closeModal();
      }
    });

    document.addEventListener('keydown', (event) => {
      if (event.key === 'Escape' && !dom.modalBackdrop.hidden) {
        closeModal();
      }
    });
  }

  /* ---------------- 可见性与减弱动态监听 ---------------- */

  function initMotionAndVisibilityHandlers() {
    const mq =
      typeof window.matchMedia === 'function'
        ? window.matchMedia('(prefers-reduced-motion: reduce)')
        : null;

    const applyReducedMotion = (reduced) => {
      prefersReducedMotion = Boolean(reduced);
      if (prefersReducedMotion) {
        stopWalkLoop();
        for (const actor of actorById.values()) {
          cancelTimer(`depart:${actor.member.id}`);
          if (actor.mode !== 'seated') {
            snapActorToSeat(actor);
          }
        }
      }
    };

    if (mq) {
      applyReducedMotion(mq.matches);
      if (typeof mq.addEventListener === 'function') {
        mq.addEventListener('change', (e) => applyReducedMotion(e.matches));
      } else if (typeof mq.addListener === 'function') {
        mq.addListener((e) => applyReducedMotion(e.matches));
      }
    }

    const onVisibilityChange = () => {
      isPageHidden = document.hidden;
      if (dom.officeStage) {
        dom.officeStage.classList.toggle('is-paused', isPageHidden);
      }

      if (isPageHidden) {
        stopWalkLoop();
        pauseAllTimers();
        clearPollTimer();
      } else {
        resumeAllTimers();
        if (activeWalkers.size > 0 && !prefersReducedMotion) {
          ensureWalkLoop();
        }
        if (!awaitingCloudAuth && characters.length > 0) {
          currentBackoffMs = 0;
          clearPollTimer();
          refreshAll();
        }
      }
    };

    document.addEventListener('visibilitychange', onVisibilityChange);
    if (dom.officeStage) {
      dom.officeStage.classList.toggle('is-paused', isPageHidden);
    }
  }

  /* ---------------- 轮询调度（隐藏停止 + 退避重试最长 60 秒） ---------------- */

  function clearPollTimer() {
    if (pollTimerId !== null) {
      window.clearTimeout(pollTimerId);
      pollTimerId = null;
    }
  }

  function scheduleNextPoll(delayMs) {
    clearPollTimer();
    if (isPageHidden || awaitingCloudAuth || characters.length === 0) {
      return;
    }
    const safeDelay = Math.max(1000, Math.round(delayMs || runtimeConfig.poll_interval_ms));
    pollTimerId = window.setTimeout(() => {
      pollTimerId = null;
      if (!isPageHidden && !awaitingCloudAuth) {
        refreshAll();
      }
    }, safeDelay);
  }

  function nextBackoffDelayMs() {
    const base = Math.max(runtimeConfig.poll_interval_ms, DEFAULT_POLL_INTERVAL_MS);
    if (currentBackoffMs <= 0) {
      currentBackoffMs = Math.min(MAX_BACKOFF_MS, base * 2);
    } else {
      currentBackoffMs = Math.min(MAX_BACKOFF_MS, currentBackoffMs * 2);
    }
    return currentBackoffMs;
  }

  function applyFetchedStates(results) {
    for (let i = 0; i < characters.length; i += 1) {
      const member = characters[i];
      const nextState = results[i];
      stateById.set(member.id, nextState);
      updateActorAndCard(member, nextState);
    }

    maybeStartDemoWalk();
    renderAttentionSection();
    document.dispatchEvent(new CustomEvent('office:states'));

    const now = new Date();
    dom.lastRefreshTime.textContent = formatBeijingClock(now);
    dom.lastRefreshTime.title = `北京时间 ${formatBeijingFull(now)}`;
    dom.lastRefreshTime.dateTime = now.toISOString();
    updateHudSummary(now);

    if (activeModalId) {
      renderModalContent(activeModalId);
    }
  }

  async function refreshAll() {
    if (isPolling || characters.length === 0) return;
    clearPollTimer();
    isPolling = true;
    dom.refreshBtn.disabled = true;

    let shouldSchedule = !isPageHidden;
    let nextDelay = runtimeConfig.poll_interval_ms;

    try {
      if (effectiveMode === 'cloud') {
        const batch = await fetchCloudBatch();
        if (batch.ok) {
          currentBackoffMs = 0;
          setConnectionNotice('');
          applyFetchedStates(batch.states);
        } else if (batch.stopPolling) {
          shouldSchedule = false;
        } else if (batch.networkError) {
          setConnectionNotice('连接失败，稍后重试');
          nextDelay = nextBackoffDelayMs();
        }
      } else {
        const timestamp = Date.now();
        const fetched = await Promise.all(
          characters.map((member) => fetchMemberState(member, timestamp))
        );
        const allNetworkFailed = fetched.length > 0 && fetched.every((r) => r.networkError);
        if (allNetworkFailed) {
          setConnectionNotice('连接失败，稍后重试');
          nextDelay = nextBackoffDelayMs();
        } else {
          currentBackoffMs = 0;
          setConnectionNotice('');
          applyFetchedStates(fetched.map((r) => r.state));
        }
      }
    } finally {
      isPolling = false;
      dom.refreshBtn.disabled = false;
      if (shouldSchedule && !isPageHidden && !awaitingCloudAuth) {
        scheduleNextPoll(nextDelay);
      }
    }
  }

  /* ---------------- ?debug_grid=1 调试图层 ---------------- */

  function initDebugGridOverlay() {
    if (!isDebugGrid || !walkGrid || !dom.officeStage) return;
    const canvas = document.createElement('canvas');
    canvas.className = 'walk-debug-grid';
    canvas.width = sceneWidth;
    canvas.height = sceneHeight;
    canvas.setAttribute('aria-hidden', 'true');
    dom.officeStage.appendChild(canvas);
    debugGridCanvas = canvas;

    // 静态底层：障碍格（红）+ 门（绿框）+ 坐位离座短段（青）+ 点位（紫）
    const base = document.createElement('canvas');
    base.width = sceneWidth;
    base.height = sceneHeight;
    const ctx = base.getContext('2d');
    const cell = walkGrid.cell;
    ctx.fillStyle = 'rgba(220, 40, 40, 0.30)';
    for (let r = 0; r < walkGrid.rows; r += 1) {
      for (let c = 0; c < walkGrid.cols; c += 1) {
        if (!walkGrid.isCellWalkable(c, r)) ctx.fillRect(c * cell, r * cell, cell, cell);
      }
    }
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.10)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    for (let c = 0; c <= walkGrid.cols; c += 4) {
      ctx.moveTo(c * cell + 0.5, 0);
      ctx.lineTo(c * cell + 0.5, sceneHeight);
    }
    for (let r = 0; r <= walkGrid.rows; r += 4) {
      ctx.moveTo(0, r * cell + 0.5);
      ctx.lineTo(sceneWidth, r * cell + 0.5);
    }
    ctx.stroke();
    ctx.strokeStyle = 'rgba(60, 230, 120, 0.95)';
    ctx.lineWidth = 2;
    for (const rect of Object.values(walkGridData.doors || {})) {
      ctx.strokeRect(rect[0], rect[1], rect[2] - rect[0], rect[3] - rect[1]);
    }
    ctx.strokeStyle = 'rgba(40, 220, 255, 0.95)';
    for (const a of Object.values(walkGridData.anchors || {})) {
      ctx.beginPath();
      ctx.moveTo(a.xy[0], a.xy[1]);
      ctx.lineTo(a.exit[0], a.exit[1]);
      ctx.stroke();
    }
    ctx.fillStyle = 'rgba(200, 90, 255, 0.95)';
    for (const node of graphNodes.values()) {
      ctx.beginPath();
      ctx.arc(node.xy[0], node.xy[1], 4, 0, Math.PI * 2);
      ctx.fill();
    }
    debugGridBase = base;
    drawDebugGrid();
    window.setInterval(drawDebugGrid, 250);
  }

  function drawDebugGrid() {
    if (!debugGridCanvas || !debugGridBase) return;
    const ctx = debugGridCanvas.getContext('2d');
    ctx.clearRect(0, 0, debugGridCanvas.width, debugGridCanvas.height);
    ctx.drawImage(debugGridBase, 0, 0);
    ctx.lineWidth = 3;
    ctx.lineJoin = 'round';
    for (const actor of actorById.values()) {
      if (actor.mode !== 'walking' || !Array.isArray(actor.routePoints)) continue;
      const pts = actor.routePoints;
      ctx.strokeStyle = 'rgba(255, 214, 40, 0.95)';
      ctx.beginPath();
      ctx.moveTo(pts[0].x, pts[0].y);
      for (const p of pts.slice(1)) ctx.lineTo(p.x, p.y);
      ctx.stroke();
      ctx.fillStyle = 'rgba(255, 214, 40, 0.95)';
      for (const p of pts) {
        ctx.beginPath();
        ctx.arc(p.x, p.y, 3.5, 0, Math.PI * 2);
        ctx.fill();
      }
      ctx.fillStyle = 'rgba(255, 255, 255, 0.95)';
      ctx.beginPath();
      ctx.arc(actor.x, actor.y, 5, 0, Math.PI * 2);
      ctx.fill();
    }
  }

  /* ---------------- 启动入口 ---------------- */

  function ingestConfig(cfg) {
    configData = cfg;
    if (cfg.scene) {
      if (Number(cfg.scene.width) > 0) sceneWidth = Number(cfg.scene.width);
      if (Number(cfg.scene.height) > 0) sceneHeight = Number(cfg.scene.height);
      if (Number(cfg.scene.walk_bbox_height_px) > 0) {
        walkBboxHeightPx = Number(cfg.scene.walk_bbox_height_px);
      }
      if (Number(cfg.scene.rest_bbox_height_px) > 0) {
        restBboxHeightPx = Number(cfg.scene.rest_bbox_height_px);
      }
      if (Array.isArray(cfg.scene.rest_hip_frac) && cfg.scene.rest_hip_frac.length >= 2) {
        restHipFrac = [Number(cfg.scene.rest_hip_frac[0]), Number(cfg.scene.rest_hip_frac[1])];
      }
    }

    characters = Array.isArray(cfg.characters) ? cfg.characters : [];
    characterById.clear();
    for (const char of characters) {
      if (char && char.id) {
        characterById.set(char.id, char);
      }
    }

    seats = Array.isArray(cfg.seats) ? cfg.seats : [];
    seatById.clear();
    seatByOccupant.clear();
    for (const seat of seats) {
      if (!seat || !seat.id) continue;
      seatById.set(seat.id, seat);
      if (seat.occupant) {
        seatByOccupant.set(seat.occupant, seat);
      }
    }

    loungeSpots = Array.isArray(cfg.lounge_spots) ? cfg.lounge_spots : [];
    buildPoiNodes(cfg.path_graph);
  }


  /* ---------------- PWA：Service Worker 与 Web Push 通知 ---------------- */

  const SW_URL = './sw.js';
  let pushBusy = false;
  let pushHintTimer = null;

  function canUseServiceWorker() {
    return 'serviceWorker' in navigator && window.isSecureContext === true;
  }

  function registerServiceWorker() {
    if (!canUseServiceWorker()) return Promise.resolve(null);
    return navigator.serviceWorker.register(SW_URL, { scope: './' }).catch(() => null);
  }

  function isIosDevice() {
    const ua = navigator.userAgent || '';
    return /iPad|iPhone|iPod/.test(ua) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  }

  function isStandaloneDisplay() {
    return (
      (typeof window.matchMedia === 'function' && window.matchMedia('(display-mode: standalone)').matches) ||
      navigator.standalone === true
    );
  }

  function isPushSupported() {
    return canUseServiceWorker() && 'PushManager' in window && 'Notification' in window;
  }

  function showPushHint(message, isError, autoHideMs) {
    if (!dom.pushHint || !dom.pushHintText) return;
    if (pushHintTimer !== null) {
      window.clearTimeout(pushHintTimer);
      pushHintTimer = null;
    }
    dom.pushHintText.textContent = message;
    dom.pushHint.classList.toggle('is-error', Boolean(isError));
    dom.pushHint.hidden = false;
    if (autoHideMs) {
      pushHintTimer = window.setTimeout(hidePushHint, autoHideMs);
    }
  }

  function hidePushHint() {
    if (pushHintTimer !== null) {
      window.clearTimeout(pushHintTimer);
      pushHintTimer = null;
    }
    if (dom.pushHint) dom.pushHint.hidden = true;
  }

  function setPushButton(subscribed, label) {
    const btn = dom.pushToggleBtn;
    if (!btn) return;
    btn.setAttribute('aria-pressed', subscribed ? 'true' : 'false');
    btn.textContent = label || (subscribed ? '关闭通知' : '开启通知');
  }

  function base64UrlToBytes(value) {
    const clean = String(value || '').trim().replace(/-/g, '+').replace(/_/g, '/');
    const padded = clean + '='.repeat((4 - (clean.length % 4)) % 4);
    const bin = window.atob(padded);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i += 1) out[i] = bin.charCodeAt(i);
    return out;
  }

  function sameBytes(a, b) {
    if (!a || !b || a.byteLength !== b.byteLength) return false;
    const x = new Uint8Array(a);
    const y = new Uint8Array(b);
    for (let i = 0; i < x.length; i += 1) {
      if (x[i] !== y[i]) return false;
    }
    return true;
  }

  async function getPushRegistration() {
    const existing = await navigator.serviceWorker.getRegistration('./');
    if (existing) return existing;
    await registerServiceWorker();
    return navigator.serviceWorker.ready;
  }

  async function resolveVapidPublicKey() {
    if (runtimeConfig.vapid_public_key) return runtimeConfig.vapid_public_key;
    const res = await fetchJsonWithTimeout(`${runtimeConfig.api_base}/push/public-key`, { cache: 'no-store' });
    if (res.ok && res.data && typeof res.data.publicKey === 'string' && res.data.publicKey) {
      return res.data.publicKey;
    }
    return '';
  }

  async function postPushApi(path, token, body) {
    return fetchJsonWithTimeout(`${runtimeConfig.api_base}${path}`, {
      method: 'POST',
      cache: 'no-store',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
    });
  }

  function handlePushUnauthorized() {
    clearStoredToken();
    showCloudAuthPanel('口令无效，请重新输入后再开启通知', true);
  }

  async function enablePush() {
    const token = readStoredToken();
    if (!token) {
      showCloudAuthPanel('请先输入看板访问口令，再开启通知', false);
      return;
    }
    const permission = await Notification.requestPermission();
    if (permission !== 'granted') {
      showPushHint('没有通知权限：请在浏览器或系统设置里允许本站通知', true);
      return;
    }
    const publicKey = await resolveVapidPublicKey();
    if (!publicKey) {
      showPushHint('云端还没配置推送公钥（VAPID），请稍后再试', true);
      return;
    }
    let keyBytes;
    try {
      keyBytes = base64UrlToBytes(publicKey);
    } catch (_err) {
      keyBytes = null;
    }
    if (!keyBytes || keyBytes.length !== 65) {
      showPushHint('推送公钥格式不正确，请联系管理员', true);
      return;
    }

    const reg = await getPushRegistration();
    let sub = await reg.pushManager.getSubscription();
    if (sub && sub.options && sub.options.applicationServerKey && !sameBytes(sub.options.applicationServerKey, keyBytes)) {
      await sub.unsubscribe();
      sub = null;
    }
    if (!sub) {
      sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: keyBytes });
    }

    const res = await postPushApi('/push/subscribe', token, sub.toJSON());
    if (res.status === 401 || res.status === 403) {
      await sub.unsubscribe().catch(() => {});
      if (res.status === 401) handlePushUnauthorized();
      else showPushHint('当前网址不在云端白名单内，无法开启通知', true);
      setPushButton(false);
      return;
    }
    if (!res.ok) {
      await sub.unsubscribe().catch(() => {});
      const reason = res.status === 409 ? '订阅数量已达上限' : `服务器返回 ${res.status || '网络错误'}`;
      showPushHint(`开启通知失败：${reason}`, true);
      setPushButton(false);
      return;
    }
    setPushButton(true);
    showPushHint('已开启通知：有人卡住、等待确认或欠费时会提醒你', false, 6000);
  }

  async function disablePush() {
    const reg = await navigator.serviceWorker.getRegistration('./');
    const sub = reg ? await reg.pushManager.getSubscription() : null;
    if (sub) {
      const token = readStoredToken();
      if (token) {
        const res = await postPushApi('/push/unsubscribe', token, { endpoint: sub.endpoint });
        if (res.status === 401) handlePushUnauthorized();
      }
      await sub.unsubscribe().catch(() => {});
    }
    setPushButton(false);
    showPushHint('已关闭通知', false, 4000);
  }

  async function onPushToggleClick() {
    if (pushBusy) return;
    if (isIosDevice() && !isStandaloneDisplay()) {
      showPushHint('iPhone/iPad 需先在 Safari 点“分享 → 添加到主屏幕”，再从主屏幕图标打开后开启通知（需 iOS 16.4 及以上）', false);
      return;
    }
    if (!isPushSupported()) {
      showPushHint('当前浏览器不支持网页推送通知', true);
      return;
    }
    pushBusy = true;
    const btn = dom.pushToggleBtn;
    const wasOn = btn && btn.getAttribute('aria-pressed') === 'true';
    if (btn) btn.disabled = true;
    try {
      if (wasOn) {
        await disablePush();
      } else {
        await enablePush();
      }
    } catch (_err) {
      showPushHint(wasOn ? '关闭通知失败，请稍后重试' : '开启通知失败，请稍后重试', true);
    } finally {
      pushBusy = false;
      if (btn) btn.disabled = false;
    }
  }

  async function initPushUI() {
    const btn = dom.pushToggleBtn;
    if (dom.pushHintClose) dom.pushHintClose.addEventListener('click', hidePushHint);
    if (!btn) return;
    // 只在云端模式提供通知（本地/示例模式没有 Worker 可订阅）
    if (effectiveMode !== 'cloud') {
      btn.hidden = true;
      return;
    }
    btn.hidden = false;
    btn.addEventListener('click', onPushToggleClick);
    if (isIosDevice() && !isStandaloneDisplay()) {
      setPushButton(false);
      btn.title = 'iPhone 需先添加到主屏幕，并从主屏幕打开';
      return;
    }
    if (!isPushSupported()) {
      setPushButton(false, '通知不可用');
      btn.disabled = true;
      btn.title = '当前浏览器不支持网页推送通知';
      return;
    }
    try {
      const reg = await navigator.serviceWorker.getRegistration('./');
      const sub = reg ? await reg.pushManager.getSubscription() : null;
      setPushButton(Boolean(sub && Notification.permission === 'granted'));
    } catch (_err) {
      setPushButton(false);
    }
  }

  // 业务工作台（workbench.js）只通过这个只读桥拿模式、api_base、口令、Bot 头像与状态
  window.OfficeBridge = {
    mode: () => effectiveMode,
    nowMs,
    whenReady: () => runtimeReadyPromise,
    apiBase: () => runtimeConfig.api_base,
    token: () => readStoredToken(),
    setQuotaEditorOpen: (open) => {
      quotaEditorOpen = Boolean(open);
      syncClearTokenButton();
    },
    needAuth: () => showCloudAuthPanel('请输入看板访问口令', false),
    authFailed: () => {
      clearStoredToken();
      showCloudAuthPanel('口令无效', true);
    },
    bots: () => {
      const out = {};
      for (const m of characters) {
        const st = stateById.get(m.id);
        out[m.id] = { name: m.name, status: st ? st.status : 'idle' };
      }
      return out;
    },
    avatarEl: (id) => {
      const m = characters.find((c) => c.id === id);
      if (!m) return null;
      return createAvatarContent(m, 'wb-avatar-img');
    },
  };

  async function init() {
    bindModalEvents();
    bindCloudAuthEvents();
    initMotionAndVisibilityHandlers();

    let runtimeRes, cfgRes, manifestRes, walkGridRes, walkCyclesRes;
    try {
      [runtimeRes, cfgRes, manifestRes, walkGridRes, walkCyclesRes] = await Promise.all([
        fetchJsonWithTimeout(RUNTIME_CONFIG_URL, { cache: 'no-cache' }),
        fetchJsonWithTimeout(CONFIG_URL, { cache: 'no-cache' }),
        fetchJsonWithTimeout(MANIFEST_URL, { cache: 'no-cache' }),
        fetchJsonWithTimeout(WALK_GRID_URL, { cache: 'no-cache' }),
        fetchJsonWithTimeout(WALK_CYCLES_URL, { cache: 'no-cache' }),
      ]);
      initWalkGrid(walkGridRes.ok ? walkGridRes.data : null);
      walkCyclesById =
        walkCyclesRes.ok && walkCyclesRes.data && walkCyclesRes.data.characters
          ? walkCyclesRes.data.characters
          : {};

      resolveRuntimeConfig(runtimeRes.ok ? runtimeRes.data : null);
    } finally {
      // 无论 runtime.json 成败，都要解开工作台的等待，避免它误走本地模式。
      markRuntimeReady();
    }
    initModeUI();
    initPushUI();

    if (manifestRes.ok && manifestRes.data && typeof manifestRes.data === 'object') {
      manifestData = manifestRes.data;
    }

    if (!cfgRes.ok || !cfgRes.data || typeof cfgRes.data !== 'object') {
      dom.hudSummary.textContent = '配置文件 config/characters.json 加载失败';
      return;
    }

    ingestConfig(cfgRes.data);
    initOfficeBackground();
    buildInitialViews();
    initSceneResizeObserver();
    initDebugGridOverlay();

    dom.refreshBtn.addEventListener('click', () => {
      currentBackoffMs = 0;
      clearPollTimer();
      refreshAll();
    });

    if (!isPageHidden) {
      await refreshAll();
    }

    window.addEventListener('beforeunload', () => {
      stopWalkLoop();
      clearPollTimer();
      for (const key of Array.from(managedTimers.keys())) {
        cancelTimer(key);
      }
    });
  }

  // 页面加载完再注册 SW，避免和首屏资源抢带宽
  if (document.readyState === 'complete') {
    registerServiceWorker();
  } else {
    window.addEventListener('load', () => {
      registerServiceWorker();
    });
  }

  init();
})();
