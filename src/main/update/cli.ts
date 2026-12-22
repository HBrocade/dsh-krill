/**
 * dsh CLI 的版本检测与一键升级。
 *
 * 升级装到 **userData** 而不是 app bundle：`.app/Contents/Resources` 在签名后只读，
 * 往那儿写会失败。locate.ts 的优先级里 userData 排在内嵌之前，正是为了让升级生效。
 */
import { spawn } from 'node:child_process'
import {
  mkdirSync, readdirSync, rmSync, renameSync, existsSync, readFileSync, writeFileSync, copyFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'
import { fetchVersions } from './registry.ts'
import { embeddedVersion, userDshRoot, readDshVersion, locateDsh, which } from '../backend/locate.ts'
import { log } from '../backend/log-ring.ts'
import { loadConfig } from '../config/store.ts'
import { isUpgrade } from '@shared/semver'
import type { CliUpdate } from '@shared/ipc'

const PKG = '@deepseek-ai/dsh'

/** 当前实际在用的版本：优先读正在运行的那份，回落到内嵌出厂版本。 */
export function currentVersion(): string | null {
  const located = locateDsh()
  if (located?.version != null) return located.version
  return readDshVersion(userDshRoot()) ?? embeddedVersion()
}

/**
 * 只产出「查出来的事实」。`upgrading` / `upgradeStep` 是主进程持有的瞬时状态，
 * 不能由一次检查覆盖 —— 定时检查完全可能落在一次升级进行到一半的时候。
 * atRiskPatches 同理：那是扫本地补丁状态得来的，和 registry 查询无关。
 */
export type CliFacts = Omit<CliUpdate, 'upgrading' | 'upgradeStep' | 'atRiskPatches'>

export async function check(options: { force?: boolean } = {}): Promise<CliFacts> {
  const current = currentVersion()
  try {
    const { latest, taggedLatest } = await fetchVersions(PKG, options)
    if (taggedLatest !== null && latest !== null && taggedLatest !== latest) {
      log(`注意：${PKG} 的 registry latest 标签是 ${taggedLatest}，实际最新是 ${latest} —— 按后者判断`)
    }
    return {
      current,
      latest,
      upgradable: current !== null && latest !== null && isUpgrade(current, latest),
      error: null,
    }
  } catch (e) {
    return { current, latest: null, upgradable: false, error: e instanceof Error ? e.message : String(e) }
  }
}

/**
 * 把指定版本装进 userData/dsh。
 * @returns 装完后实际读到的版本号
 * @throws npm 失败时抛，带上 npm 的输出尾部
 */
/**
 * 按配置准备 npm 的网络参数。
 *
 * 代理这件事只有一条路走得通，实测结论（用户 .npmrc 里放一个死代理，看能不能装上）：
 *   --noproxy='*'                失败 —— 盖不住
 *   --proxy= --https-proxy=      失败 —— 空值被当成没设，落回 .npmrc
 *   npm_config_proxy= 等环境变量  失败 —— 同上
 *   --userconfig <另一份 npmrc>   成功
 *
 * 所以走临时 npmrc：把用户那份原样抄过来、**只滤掉代理相关的行**，再按需要追加
 * registry。这样 token、scope 映射之类的配置都还在，只有代理被摘掉 ——
 * 直接塞一份空的 npmrc 会把私有源的认证一起弄丢。
 *
 * @returns 额外的 npm 参数；不需要动网络配置时为空数组
 */
function networkArgs(rcPath: string): { args: string[]; rcFile: string | null } {
  const cfg = loadConfig()
  const registry = cfg.npmRegistry.trim()
  const proxy = cfg.npmProxy.trim()
  if (registry === '' && proxy === '') return { args: [], rcFile: null }   // 照 ~/.npmrc 办

  // 只在用户**明确**要改代理时才动代理行。
  // 之前这里无条件过滤，结果只填了 registry 也把 .npmrc 里的代理摘掉了 ——
  // 而「代理留空」的约定是「照 ~/.npmrc 办」，等于悄悄改了用户没要求改的东西。
  const overridesProxy = proxy !== ''
  const lines: string[] = []
  try {
    const userRc = readFileSync(join(homedir(), '.npmrc'), 'utf8')
    for (const line of userRc.split('\n')) {
      if (overridesProxy
        && (/^\s*(https?-)?proxy\s*=/i.test(line) || /^\s*noproxy\s*=/i.test(line))) continue
      if (registry !== '' && /^\s*registry\s*=/i.test(line)) continue
      lines.push(line)
    }
  } catch { /* 没有用户 npmrc，从空的开始 */ }

  if (registry !== '') {
    lines.push(`registry=${registry}`)
    log(`npm registry：${registry}`)
  }
  if (proxy.toLowerCase() === 'off') {
    log('npm 代理：显式直连（临时 npmrc 里已摘掉代理行）')
  } else if (proxy !== '') {
    lines.push(`proxy=${proxy}`, `https-proxy=${proxy}`)
    log(`npm 代理：${proxy}`)
  }

  // 临时 npmrc 可能包含私有源 token，必须放在 staging 外且设为 0600，安装结束即删
  writeFileSync(rcPath, `${lines.join('\n')}\n`, { encoding: 'utf8', mode: 0o600 })
  return { args: ['--userconfig', rcPath], rcFile: rcPath }
}

/**
 * 把暂存树换成正式的那棵，保留旧树路径供启动验证失败时回滚。
 * 若第二次 rename 失败，立即把旧树原地还原。
 */
function swapIn(staging: string): string | null {
  const live = userDshRoot()
  const retired = existsSync(live) ? `${live}.old-${String(Date.now())}` : null
  if (retired !== null) renameSync(live, retired)
  try {
    renameSync(staging, live)
  } catch (e) {
    if (retired !== null && existsSync(retired) && !existsSync(live)) {
      try { renameSync(retired, live) } catch { /* 保留 retired 供人工恢复 */ }
    }
    throw e
  }
  return retired
}

/** 新运行时启动验证通过后删除旧树。 */
export function commitSwap(retired: string | null): void {
  if (retired === null || !existsSync(retired)) return
  try {
    rmSync(retired, { recursive: true, force: true })
  } catch (e) {
    log(`旧运行时没删掉，可手动清理 ${retired}：${e instanceof Error ? e.message : String(e)}`, 'stderr')
  }
}

/** 新运行时启动失败时回滚到旧树；首次升级失败时移除失败副本以回退内嵌/系统运行时。 */
export function rollbackSwap(retired: string | null): void {
  const live = userDshRoot()
  if (retired === null) {
    if (!existsSync(live)) return
    const failed = `${live}.failed-${String(Date.now())}`
    try {
      renameSync(live, failed)
      try { rmSync(failed, { recursive: true, force: true }) } catch { /* 忽略 */ }
      log(`已移除首次升级失败的运行时副本，回退到内嵌/系统运行时`, 'stderr')
    } catch (e) {
      log(`移除首次升级失败的运行时副本失败，请手动删除 ${live}：${e instanceof Error ? e.message : String(e)}`, 'stderr')
    }
    return
  }
  if (!existsSync(retired)) {
    log(`回滚失败：找不到旧运行时备份 ${retired}`, 'stderr')
    return
  }
  const failed = `${live}.failed-${String(Date.now())}`
  try {
    if (existsSync(live)) renameSync(live, failed)
    renameSync(retired, live)
    log(`已将运行时回滚至升级前版本（失败版本保留于 ${failed}）`, 'stderr')
    try { rmSync(failed, { recursive: true, force: true }) } catch { /* 忽略 */ }
  } catch (e) {
    log(`回滚运行时失败，请手动将 ${retired} 恢复为 ${live}：${e instanceof Error ? e.message : String(e)}`, 'stderr')
  }
}

/**
 * 装到旁边再整体替换，**绝不就地改写正在用的那棵树**。
 *
 * 就地装的实测后果：npm 用「重命名成 .xxx-随机后缀 再换上新的」来替换每个包，
 * 而后端正跑在这棵树上、文件被占着，中途炸出
 *   ENOTEMPTY: rename 'node_modules/accepts' -> 'node_modules/.accepts-9IgAtCyr'
 * 留下 152 个孤儿临时目录、丢了一整个包，后端直接起不来。
 *
 * 还有第二个理由：就地装等于「在旧树上求解依赖」，npm 会保留所有仍满足版本范围的包。
 * 降级时尤其致命 —— 实测 rc.8 → rc.7 只把顶层元包降了回去，子包全留在 rc.8，
 * 装出一棵混合树。空目录里装才能得到那个版本**确切**的树。
 */
function stagingRoot(): string { return `${userDshRoot()}.next` }

/** 下一次 install 强制全量（增量装出混合树时置位）。 */
let fullReinstallNext = false

/**
 * 把暂存目录准备好。
 *
 * @param seed true = 先把现有运行时克隆过去，让 npm 只改动差异；false = 空目录全量装
 *
 * 克隆用 `cp -c`（APFS clonefile，写时复制）：实测 306MB 用时 6 秒、磁盘几乎不增。
 * 不这么做的话每次升级都是全量 —— 从零解析 1300 多个包的元数据、下载整整 300MB，
 * 而 rc.7 到 rc.8 之间大部分包压根没变。
 *
 * 非 APFS 卷退回普通 `cp -R`：多花点时间和空间，仍然远比全量下载便宜。
 */
function runCopy(args: readonly string[]): Promise<boolean> {
  return new Promise((resolve) => {
    const p = spawn('cp', [...args], { stdio: 'ignore', windowsHide: true })
    p.on('error', () => resolve(false))
    p.on('close', (code) => resolve(code === 0))
  })
}

async function prepareStaging(seed: boolean, onOutput?: (line: string) => void): Promise<boolean> {
  const staging = stagingRoot()
  rmSync(staging, { recursive: true, force: true })
  mkdirSync(staging, { recursive: true })
  if (!seed) return false

  const live = userDshRoot()
  const liveModules = join(live, 'node_modules')
  if (!existsSync(liveModules)) return false

  const dest = join(staging, 'node_modules')
  onOutput?.('正在克隆现有运行时（写时复制，不占额外空间）…')
  let ok = await runCopy(['-c', '-R', liveModules, dest])
  if (!ok) {
    onOutput?.('该卷不支持写时复制，改用普通复制…')
    ok = await runCopy(['-R', liveModules, dest])
  }
  if (!ok) {
    rmSync(dest, { recursive: true, force: true })
    log('克隆现有运行时失败，改为全量安装', 'stderr')
    return false
  }
  // 有 package.json / lock 的话一并带上，npm 才知道现在这棵树是什么
  for (const f of ['package.json', 'package-lock.json']) {
    const src = join(live, f)
    if (existsSync(src)) copyFileSync(src, join(staging, f))
  }
  return true
}

/**
 * 校验树里 dsh 家族的版本是否整齐。
 *
 * 增量安装的代价：npm 在已有的树上求解，会**保留所有仍满足版本范围的包**。
 * 升级时通常无害，降级时致命 —— 实测 rc.8 → rc.7 只把顶层元包降了回去，
 * 子包全留在 rc.8。所以装完必须回读核对，不齐就退回全量重来。
 *
 * 只查 `@deepseek-ai/dsh*`：同一批发布，版本号必然一致。
 * cordis、schemastery 这些有自己的版本线，不能一起比。
 */
function familyVersionsMatch(root: string, want: string): boolean {
  const scope = join(root, 'node_modules', '@deepseek-ai')
  let names: string[]
  try { names = readdirSync(scope) } catch { return false }
  for (const n of names) {
    if (!n.startsWith('dsh')) continue
    try {
      const pkg = JSON.parse(readFileSync(join(scope, n, 'package.json'), 'utf8')) as { version?: unknown }
      if (typeof pkg.version === 'string' && pkg.version !== want) {
        log(`增量安装后版本不齐：@deepseek-ai/${n} 是 ${pkg.version}，期望 ${want}`, 'stderr')
        return false
      }
    } catch { /* 读不到就跳过，下面 bin.js 那道校验会兜住 */ }
  }
  return true
}

/**
 * 认出「其实是断网」的 ETARGET。
 *
 * npm 连不上 registry 时不直说：重试用完就回落到本地缓存里那份旧 packument，
 * 新版本不在里面，于是报 ETARGET「No matching version found」—— 看起来像版本不存在。
 * 实测日志：三次 `attempt N failed with ECONNREFUSED`，接一条 `GET 200 … (cache stale)`，
 * 而当时是 .npmrc 里的本机代理没开；版本检测走的是主进程直连，所以照样查得到新版本。
 */
function explainFailure(tail: string[]): string | null {
  const text = tail.join('\n')
  const net = /failed with (ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENOTFOUND|EAI_AGAIN)/.exec(text)
  if (net === null || !/\bETARGET\b/.test(text)) return null
  return `npm 连不上 registry（${net[1]}），只能拿本地旧缓存凑数，所以看不到新版本 —— 版本本身是存在的。`
    + (net[1] === 'ECONNREFUSED'
      ? '多半是代理没开：~/.npmrc 或下方「代理」里配的地址拒绝连接。开好代理再试，或把代理设成 off 直连。'
      : '检查网络或代理后再试。')
}

export async function install(
  version: string,
  onOutput?: (line: string) => void,
): Promise<{ version: string; retired: string | null }> {
  const target = stagingRoot()
  const seeded = await prepareStaging(!fullReinstallNext, onOutput)
  fullReinstallNext = false
  // 临时 npmrc 写在 staging 之外并使用唯一文件名，避免被 swapIn 带入或递归重装时互相覆盖
  const net = networkArgs(`${target}.${String(Date.now())}-${Math.random().toString(16).slice(2, 8)}.npmrc`)
  const args = [
    'install', '--prefix', target, '--no-audit', '--no-fund', '--no-save',
    '--loglevel=http',
    '--fetch-retry-mintimeout=2000',
    '--fetch-retry-maxtimeout=15000',
    ...net.args,
    '--omit', 'dev', `${PKG}@${version}`,
  ]
  log(`升级 dsh → ${version}（装入 ${target}）`)

  try {
    return await new Promise<{ version: string; retired: string | null }>((resolve, reject) => {
      // 必须用解析出的绝对路径；并把所在 bin 目录前置到 PATH，
      // 否则代装的 npm（#!/usr/bin/env node）在无系统 Node 的机器上会直接 ENOENT
      const npm = which('npm')
      if (npm === null) {
        reject(new Error(
          '找不到 npm。升级 dsh 运行时需要它 —— 请确认已装 Node.js，'
          + '且 npm 在登录 shell 的 PATH 里（App 会从登录 shell 读一次 PATH）。',
        ))
        return
      }
      const npmEnv = {
        ...process.env,
        PATH: `${dirname(npm)}${delimiter}${process.env.PATH ?? ''}`,
      }
      const proc = spawn(npm, args, { env: npmEnv, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
      const startedAt = Date.now()
      const tail: string[] = []
      let lastLineAt = Date.now()
      let fetched = 0
      const remember = (chunk: Buffer): void => {
        const text = chunk.toString()
        for (const line of text.split('\n')) {
          if (line.trim() === '') continue
          lastLineAt = Date.now()
          tail.push(line)
          if (tail.length > 40) tail.shift()
          if (line.startsWith('npm http')) {
            fetched += 1
          } else {
            onOutput?.(line)
            log(line, 'stdout')
          }
        }
      }
      proc.stdout?.on('data', remember)
      proc.stderr?.on('data', remember)

      const nodeModules = join(target, 'node_modules')
      const beat = setInterval(() => {
        const secs = Math.round((Date.now() - startedAt) / 1000)
        const mmss = `${String(Math.floor(secs / 60))}:${String(secs % 60).padStart(2, '0')}`
        let written = 0
        try { written = readdirSync(nodeModules).length } catch { /* 解析阶段还没建出来 */ }
        const quiet = Date.now() - lastLineAt > 8_000 ? '（当前请求较慢，正在重试…）' : ''
        onOutput?.(written > 0
          ? `正在落盘… ${String(written)} 个包 · 已用时 ${mmss}`
          : `正在解析依赖… 已请求 ${String(fetched)} 个包的元数据 · 已用时 ${mmss}${quiet}`)
      }, 1_000)

      const done = (): void => { clearInterval(beat) }
      proc.on('error', (err) => { done(); reject(new Error(`无法启动 npm：${err.message}`)) })
      // 监听 close 而非 exit：确保 tail 读完整再做失败原因诊断
      proc.on('close', (code) => {
        done()
        if (code !== 0) {
          const hint = explainFailure(tail)
          reject(new Error(`${hint === null ? '' : `${hint}\n\n`}npm 退出码 ${code}。最后几行：\n${tail.slice(-8).join('\n')}`))
          return
        }
        const got = readDshVersion(target)
        if (got === null) {
          reject(new Error(`装完了但在 ${target} 读不到版本号，安装可能不完整`))
          return
        }
        // 换上去之前先确认入口在 —— 半棵树换上去比装失败更难查
        if (!existsSync(join(target, 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js'))) {
          reject(new Error(`暂存目录里没有 lib/bin.js，安装不完整，已保留现场：${target}`))
          return
        }
        // 增量装出混合树的话，重来一次全量的
        if (seeded && !familyVersionsMatch(target, got)) {
          onOutput?.('增量安装后版本不齐，改用全量重装…')
          log('增量安装后版本不齐，改为全量重装')
          fullReinstallNext = true
          install(version, onOutput).then(resolve).catch(reject)
          return
        }
        try {
          onOutput?.('正在替换运行时…')
          const retired = swapIn(target)
          log(`dsh 已暂存换入 ${got}，等待重启验证`)
          resolve({ version: got, retired })
        } catch (e) {
          reject(new Error(`新版本装好了但替换失败：${e instanceof Error ? e.message : String(e)}`))
        }
      })
    })
  } finally {
    if (net.rcFile !== null) rmSync(net.rcFile, { force: true })
  }
}

/** userData 里那份升级副本的版本（没装过为 null），面板用来区分「出厂版」与「已升级」。 */
export function upgradedVersion(): string | null {
  return readDshVersion(userDshRoot())
}

/** 出厂内嵌版本，仅供面板显示对照。 */
export function factoryVersion(): string | null {
  return embeddedVersion()
}

export function userDataDshPath(): string {
  return userDshRoot()
}

