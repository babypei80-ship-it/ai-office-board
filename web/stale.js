/* 状态“可能过期”判断：纯函数，浏览器（办公室 + 业务工作台）与 node 测试共用。
 * 规则（STATUS-SPEC）：running / waiting / waiting_user / blocked 的 updated_at 距“现在”严格超过
 * STALE_AFTER_HOURS 小时，只在界面上置灰并标注“可能过期”，不改状态值。
 * 时间戳缺失、不是 ISO 格式、或晚于 now（时钟漂移）时一律不提示（无法判断就不吓人）。
 * “现在”必须由调用方传入（now 注入），本文件不读真实时钟，方便测试。 */
(function (root, factory) {
  'use strict';
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.StaleCheck = factory();
  }
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  /** 阈值（小时）。只改这一处。 */
  const STALE_AFTER_HOURS = 6;
  const STALE_AFTER_MS = STALE_AFTER_HOURS * 60 * 60 * 1000;

  /** 会提示过期的状态名：办公室 Bot 用 running/waiting/blocked，工作台交接单用 running/waiting_user/blocked。 */
  const STALE_STATUSES = Object.freeze(['running', 'waiting', 'waiting_user', 'blocked']);

  /** ?sample=1 的“样例时钟”：样例数据里的时间都相对它写，保证演示里只有刻意放的几条过期。 */
  const SAMPLE_NOW_ISO = '2026-11-27T11:05:00+08:00';

  const ISO_PREFIX = /^\d{4}-\d{2}-\d{2}/;

  /** 返回毫秒时间戳；缺失或非法返回 NaN（不依赖宽松的 Date.parse，避免 "1" 被解析成 2001 年）。 */
  function parseTimestamp(value) {
    if (typeof value !== 'string') return NaN;
    const s = value.trim();
    if (!ISO_PREFIX.test(s)) return NaN;
    return Date.parse(s);
  }

  /** nowMs 必须是有限数字，否则视为不可判断。 */
  function isStale(status, updatedAt, nowMs) {
    if (!STALE_STATUSES.includes(status)) return false;
    if (typeof nowMs !== 'number' || !Number.isFinite(nowMs)) return false;
    const t = parseTimestamp(updatedAt);
    if (!Number.isFinite(t)) return false;
    return nowMs - t > STALE_AFTER_MS;
  }

  /** 样例模式的“现在”：样例时钟 + 页面已打开的时长。 */
  function sampleNowMs(elapsedMs) {
    const base = Date.parse(SAMPLE_NOW_ISO);
    const extra = typeof elapsedMs === 'number' && Number.isFinite(elapsedMs) && elapsedMs > 0 ? elapsedMs : 0;
    return base + extra;
  }

  const STALE_LABEL = '可能过期';

  function staleTitle() {
    return `已超过 ${STALE_AFTER_HOURS} 小时没有更新，状态可能已过期（仅提示，未改动状态）`;
  }

  return {
    STALE_AFTER_HOURS,
    STALE_AFTER_MS,
    STALE_STATUSES,
    SAMPLE_NOW_ISO,
    STALE_LABEL,
    parseTimestamp,
    isStale,
    sampleNowMs,
    staleTitle,
  };
});
