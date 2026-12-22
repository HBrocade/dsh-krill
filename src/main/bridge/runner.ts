/**
 * 一次性任务执行器：spawn `dsh --profile headless "<task>"`。
 *
 * headless 是官方的程序化入口：提交任务 → 等待静默 → 把最后一条非空
 * assistant 文本写 stdout → 退出码 0/1 → 不开监听端口。
 * 这正是「让外部工具把 dsh 当第二意见」需要的形态。
 */
import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync, statSync } from 'node:fs'
import { locateDsh } from '../backend/locate.ts'
import { log } from '../backend/log-ring.ts'
import { writeOverlay } from './headless-overlay.ts'

export interface RunRequest {
  prompt: string
  cwd?: string
  timeoutMs?: number
}

export interface RunResult {
  text: string
  exitCode: number
  durationMs: number
  /** 被超时掐掉的 */
  timedOut: boolean
  /** stderr 尾部，失败时给调用方一点线索 */
  stderrTail: string
}

/**
 * 校验工作目录。
 *
 * @param cwd - 请求里传的目录
 * @param allowedRoots - 白名单；**空数组表示不限制到特定根目录**，
 *   但仍要求目录真实存在。这个接口能在本机跑任务，目录必须校验。
 */
export function resolveCwd(cwd: string | undefined, allowedRoots: readonly string[]): string {
  if (cwd === undefined || cwd.trim() === '') return process.env['HOME'] ?? '/'
  const target = cwd.trim()
  if (!existsSync(target) || !statSync(target).isDirectory()) {
    throw new Error(`工作目录不存在或不是目录：${target}`)
  }
  if (allowedRoots.length === 0) return target
  const ok = allowedRoots.some((root) => {
    const r = root.endsWith('/') ? root : `${root}/`
    return target === root || target.startsWith(r)
  })
  if (!ok) {
    throw new Error(`工作目录不在白名单内：${target}（允许的根目录：${allowedRoots.join('、')}）`)
  }
  return target
}

const running = new Set<ChildProcess>()

export function inflightCount(): number { return running.size }

/** 退出时把还在跑的任务一并收掉，别留孤儿进程。 */
export function killAll(): void {
  for (const p of running) {
    try { p.kill('SIGTERM') } catch { /* 已退出 */ }
  }
}

/** stdout 缓冲上限：10MB，防止异常输出撑爆内存。 */
const MAX_STDOUT = 10 * 1024 * 1024

export function run(req: RunRequest, allowedRoots: readonly string[]): Promise<RunResult> {
  const located = locateDsh()
  if (located === null) throw new Error('找不到 dsh，无法执行任务')
  const task = req.prompt.trim()
  if (task === '') throw new Error('prompt 不能为空')

  const cwd = resolveCwd(req.cwd, allowedRoots)
  // 固定用 headless —— 一次性任务只有它合适，不做成可配置项徒增调用方负担
  const profile = 'headless'
  const timeoutMs = req.timeoutMs ?? 300_000
  // 凭据与模型跟着聊天走，见 headless-overlay.ts；
  // 双 `--` 分别终止 dsh 外层与 dsh-headless 内层 Commander 的选项解析，防止 prompt 被误判为参数或子命令
  const argv = [located.bin, '--profile', profile, '--patch', writeOverlay(), '--', '--', task]
  const started = Date.now()

  log(`桥接任务开始：profile=${profile} cwd=${cwd} 长度=${task.length}`)

  return new Promise((resolve, reject) => {
    const proc = spawn(
      located.nodeBin,
      [...located.nodeFlags, ...argv],
      {
        cwd,
        env: { ...process.env, ...(located.needsElectronAsNode ? { ELECTRON_RUN_AS_NODE: '1' } : {}) },
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      },
    )
    running.add(proc)

    let out = ''
    let outTruncated = false
    let err = ''
    // headless 的 stdout 只在退出时写一次最终答案，跑的过程中恒为 0 字节；
    // 推理增量是实时流进 stderr 的（`dsh: reasoning:` 段），进度要看 stderr 的动静
    let errBytes = 0
    let lastErrAt = 0
    let timedOut = false
    let settled = false
    let killTimer: NodeJS.Timeout | null = null
    const secs = (ms: number): string => String(Math.round(ms / 1000))
    const timer = setTimeout(() => {
      timedOut = true
      try { proc.kill('SIGTERM') } catch { /* 已退出 */ }
      // 宽限后强杀，避免卡死的任务永远占着并发额度
      killTimer = setTimeout(() => {
        if (proc.exitCode === null && proc.signalCode === null) {
          try { proc.kill('SIGKILL') } catch { /* 已退出 */ }
        }
      }, 5_000)
    }, timeoutMs)

    // 一次真实任务能跑七八分钟，中间一声不吭 —— 日志里加个心跳，
    // 否则「还在跑」和「卡死了」在事后完全分不出来。
    // 实测卡死的样子：上游只发 SSE 心跳注释、一个推理字都不吐，dsh 的空闲看门狗被心跳续着
    // 不触发，十分钟后回一个空答案 —— 这时「距上次输出」会一直涨
    const beat = setInterval(() => {
      const now = Date.now()
      log(`桥接任务进行中：已 ${secs(now - started)}s，推理输出 ${String(errBytes)} 字节，`
        + (lastErrAt === 0 ? '尚无输出' : `距上次输出 ${secs(now - lastErrAt)}s`))
    }, 60_000)

    const cleanup = (): void => {
      clearTimeout(timer)
      if (killTimer !== null) { clearTimeout(killTimer); killTimer = null }
      clearInterval(beat)
      running.delete(proc)
    }

    proc.stdout?.on('data', (d: Buffer) => {
      out += d.toString()
      if (out.length > MAX_STDOUT) {
        out = out.slice(-MAX_STDOUT)
        outTruncated = true
      }
    })
    proc.stderr?.on('data', (d: Buffer) => {
      errBytes += d.length
      lastErrAt = Date.now()
      err += d.toString()
      if (err.length > 8_000) err = err.slice(-8_000)
    })
    proc.on('error', (e) => {
      if (settled) return
      settled = true
      cleanup()
      reject(new Error(`无法启动 dsh：${e.message}`))
    })
    // 监听 close 而非 exit：确保 stdout/stderr 管道完全排空再返回，避免尾段输出被截断或变空
    proc.on('close', (code, signal) => {
      if (settled) return
      settled = true
      cleanup()
      const durationMs = Date.now() - started
      // 带上 signal：dsh 收到 SIGTERM 后是干净退出的（code=0），
      // 只看 code 会把「被掐断」误读成「成功」
      log(`桥接任务结束：code=${code ?? 'null'} signal=${signal ?? '无'} `
        + `用时 ${secs(durationMs)}s`
        + (timedOut ? `（超时被掐，上限 ${secs(timeoutMs)}s）` : ''))
      // headless 只在本轮有 assistant 文本时才往 stdout 写；全程只有推理和工具调用、
      // 最后一步又是空回答时，它照样以 0 退出
      if (code === 0 && !timedOut && out.trim() === '') {
        log('桥接任务没有文字回答：dsh 正常结束，但模型最后没给出文本（多半是上游返回了空回答）', 'stderr')
      }
      const text = outTruncated ? `[输出超过 10MB，已保留末尾部分]\n${out.trim()}` : out.trim()
      resolve({
        text,
        exitCode: code ?? -1,
        durationMs,
        timedOut,
        stderrTail: err.trim().slice(-2_000),
      })
    })
  })
}
