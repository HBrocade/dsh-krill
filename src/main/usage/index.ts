/**
 * 用量与余额的编排。
 *
 * 两个数据源、两种性质，刻意不混在一起：
 *   · token 明细 —— 从磁盘上的会话日志投影，**精确**，零估算
 *   · 余额 —— 问 DeepSeek，**精确**；两次之间的差就是这段时间的真实花费
 *
 * 不算「这次会话花了多少钱」。那需要一张 三模型 × 三类 token × 峰谷两时段
 * 的价目表，还得跟住调价 —— 维护不住的东西不该做成看起来精确的数字。
 */
import { log } from '../backend/log-ring.ts'
import * as project from './project.ts'
import { fetchBalance, hasApiKey } from './balance.ts'
import * as billing from './billing.ts'
import { activeSessionId, onChange as onSessionChange } from '../window/active-session.ts'
import { watch as watchFile, type FSWatcher } from 'node:fs'
import type { BalanceInfo, ModelUsage, UsageReport } from '@shared/ipc'

/** 最近一次查到的余额。按会话的记账在 billing.ts 里，这里只留「账户此刻多少钱」。 */
let latest: BalanceInfo | null = null
let lastError: string | null = null

/** 只把官方路由的部分加起来 —— 余额只反映这一部分。 */
function officialOnly(cur: UsageReport['current']): ModelUsage | null {
  const official = cur?.models.filter((m) => m.official) ?? []
  if (official.length === 0) return null
  return official.reduce((t, m) => ({
    model: 'DeepSeek 官方合计',
    provider: project.OFFICIAL_PROVIDER,
    official: true,
    calls: t.calls + m.calls,
    inputTokens: t.inputTokens + m.inputTokens,
    outputTokens: t.outputTokens + m.outputTokens,
    cacheReadTokens: t.cacheReadTokens + m.cacheReadTokens,
    reasoningTokens: t.reasoningTokens + m.reasoningTokens,
  }), {
    model: 'DeepSeek 官方合计', provider: project.OFFICIAL_PROVIDER, official: true,
    calls: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, reasoningTokens: 0,
  })
}

function assemble(): UsageReport {
  const current = project.current(activeSessionId())
  const officialTotals = officialOnly(current)
  const billingId = activeSessionId() ?? (officialTotals !== null ? current?.id ?? null : null)
  return {
    current,
    recent: [],
    balance: latest,
    billing: billing.get(billingId),
    trackedSessions: billing.count(),
    hasApiKey: hasApiKey(),
    usesOfficial: officialTotals !== null,
    officialTotals,
    error: lastError,
  }
}

/** 只读本地会话日志，不发任何网络请求 —— 面板打开时调这个。 */
export function state(): UsageReport {
  try {
    return assemble()
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e)
    log(`用量投影失败：${msg}`, 'stderr')
    return {
      current: null, recent: [], balance: latest,
      billing: null, trackedSessions: billing.count(), hasApiKey: hasApiKey(),
      usesOfficial: false, officialTotals: null, error: msg,
    }
  }
}

/**
 * 手动刷新：重新投影本地日志，并**查一次余额**。
 *
 * 只在用户点刷新时才发网络请求，不做轮询 —— 平白多出的定时外发请求，
 * 既没必要，也让人不放心。
 */
export async function refresh(): Promise<UsageReport> {
  lastError = null
  try {
    const next = await fetchBalance()
    latest = next
    // 只给走过官方路由的会话记账 —— 别家路由的消耗根本不经这个账户
    const cur = project.current(activeSessionId())
    if (cur?.models.some((m) => m.official) === true) {
      billing.record(activeSessionId() ?? cur.id, next)
    }
  } catch (e) {
    lastError = e instanceof Error ? e.message : String(e)
    log(`余额查询失败：${lastError}`, 'stderr')
  }
  return assemble()
}

// ─────────────────────────────────────────────────────────────────────────────
// 变更推送
// ─────────────────────────────────────────────────────────────────────────────

const subscribers = new Set<(r: UsageReport) => void>()
let watcher: FSWatcher | null = null
let watching: string | null = null
let debounce: NodeJS.Timeout | null = null
let retryTimer: NodeJS.Timeout | null = null

function clearRetry(): void {
  if (retryTimer !== null) {
    clearTimeout(retryTimer)
    retryTimer = null
  }
}

/** 订阅用量变化：会话切换、或当前会话有新内容落盘时触发。 */
export function onChanged(fn: (r: UsageReport) => void): () => void {
  subscribers.add(fn)
  return () => { subscribers.delete(fn) }
}

function emit(): void {
  const r = state()
  for (const fn of subscribers) {
    try { fn(r) } catch { /* 单个订阅者出错不影响其他 */ }
  }
}

/**
 * 合并连续变更后再推。
 *
 * 流式回答时日志一直在追加，每个 chunk 推一次的话界面会疯狂重绘，
 * 而中间那些状态没人看得清。等安静 600ms 再算一次就够。
 */
function schedule(): void {
  if (debounce !== null) clearTimeout(debounce)
  debounce = setTimeout(() => { debounce = null; emit() }, 600)
}

/** 把文件监听切到某个会话上；新会话日志尚未落盘时做有限次退避重试。 */
function rewatch(sessionId: string | null, attempt = 0): void {
  if (attempt === 0) clearRetry()
  const file = sessionId === null ? null : project.findById(sessionId)
  const path = file?.path ?? null
  if (path !== null && path === watching) return
  if (path === null) {
    watcher?.close()
    watcher = null
    watching = null
    if (sessionId !== null && attempt < 15) {
      retryTimer = setTimeout(() => {
        retryTimer = null
        rewatch(sessionId, attempt + 1)
      }, 1_000)
      retryTimer.unref?.()
    }
    return
  }
  watcher?.close()
  watcher = null
  watching = path
  try {
    // 只听当前这一个文件，不听整棵 sessions 目录 —— 那底下几十个会话，全听是浪费
    watcher = watchFile(path, () => { schedule() })
    if (attempt > 0) emit()
  } catch (e) {
    log(`监听会话日志失败：${e instanceof Error ? e.message : String(e)}`, 'stderr')
  }
}

/**
 * 启动监听。
 *
 * 会话切换时**立刻**推一次，不等文件变化 —— 切过去看的是历史用量，
 * 那个文件可能根本不会再被写。
 */
/** 定期清理的句柄。 */
let sweeper: NodeJS.Timeout | null = null

/**
 * 清掉已经不存在的会话留下的东西。
 *
 * 会话能在界面上删除或归档。留着它的账不只是占内存 —— 万一同一个 id 被重新用到，
 * 还会给出一个横跨很久的、毫无意义的差值。
 */
export function sweep(): void {
  const gone = billing.prune((id) => project.findById(id) !== null)
  const acc = project.pruneAccumulated()
  if (gone > 0 || acc > 0) log(`用量清理：计费记录 ${String(gone)} 条、累加状态 ${String(acc)} 份`)
}

export function start(): void {
  onSessionChange((id) => {
    rewatch(id)
    emit()
  })
  rewatch(activeSessionId())
  // 十分钟一次就够：会话不会频繁消失，扫一遍也只是列目录加比对
  sweeper = setInterval(sweep, 10 * 60_000)
}

/** 退出时收掉监听，别留 fd。 */
export function stop(): void {
  clearRetry()
  if (sweeper !== null) { clearInterval(sweeper); sweeper = null }
  if (debounce !== null) { clearTimeout(debounce); debounce = null }
  watcher?.close()
  watcher = null
  watching = null
}
