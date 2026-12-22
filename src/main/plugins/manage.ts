/**
 * 插件的安装 / 卸载 / 禁用，以及安装后的识别闭环。
 *
 * 两条设计上的硬规矩：
 *
 *  1. **装可以热，卸不能热。** 安装默认走注入器的运行时注入（免重启）；
 *     卸载与禁用一律「标记 + 重启」—— 热卸载留残留（僵尸工具、webserver
 *     孤儿路由、profile patch 里永久累积的 disabled 条目），注入器作者自己
 *     在源码注释里记过这些坑。
 *  2. **「让 dsh 识别到」是安装的一部分。** 文件落盘、junction 建好都不等于
 *     dsh 认到了。装完自动跑识别闭环，失败时报出**卡在哪一步**，
 *     而不是笼统一句「安装失败」。
 */
import { spawn } from 'node:child_process'
import {
  existsSync, mkdirSync, readFileSync, writeFileSync, rmSync,
  statSync, lstatSync, symlinkSync, readlinkSync, readdirSync, realpathSync, renameSync,
} from 'node:fs'
import { join, basename, dirname, isAbsolute, resolve as resolvePath } from 'node:path'
import { homedir, tmpdir } from 'node:os'
import { stringify } from 'yaml'
import {
  assertInside, backupWithRetention, dshHome, isValidPackageName, writeFileAtomic,
} from '../config/dsh-home.ts'
import { locateDsh } from '../backend/locate.ts'
import { log } from '../backend/log-ring.ts'
import { profilesRoot, readManifest } from '../update/plugins.ts'
import * as injector from './injector.ts'
import * as patch from './patch.ts'
import * as corePatch from './core-patch.ts'
import * as routes from './routes.ts'
import { bundleInsertIds } from './patch-orphans.ts'
import { desktopPluginsRoot } from './inventory.ts'

/** 本地别名，避免和 inventory 的导出在下面混用时看不清来源 */
const desktopPluginsRootLocal = desktopPluginsRoot
import type { InstallOutcome, RecognitionStep, PluginChannel } from '@shared/ipc'

const DEFAULT_PROFILE = 'web'

// ─────────────────────────────────────────────────────────────────────────────
// dsh plugin 命令封装
// ─────────────────────────────────────────────────────────────────────────────

/**
 * 跑 `dsh plugin --profile <p> <args>`。
 *
 * 官方装配必须走它 —— 它是 pnpm 转发器，装完会按「已安装状态」回填
 * `dsh.profile.bundles`。自己改 manifest 会漏掉这步回填。
 */
export function runDshPlugin(
  profile: string,
  args: readonly string[],
  onOutput?: (line: string) => void,
): Promise<string> {
  const located = locateDsh()
  if (located === null) throw new Error('找不到 dsh，无法执行 plugin 命令')
  const argv = [located.bin, 'plugin', '--profile', profile, ...args]

  return new Promise((resolve, reject) => {
    const proc = spawn(
      located.nodeBin,
      [...located.nodeFlags, ...argv],
      {
        env: { ...process.env, ...(located.needsElectronAsNode ? { ELECTRON_RUN_AS_NODE: '1' } : {}) },
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      },
    )
    const tail: string[] = []
    const take = (chunk: Buffer): void => {
      for (const line of chunk.toString().split('\n')) {
        if (line.trim() === '') continue
        tail.push(line)
        if (tail.length > 60) tail.shift()
        onOutput?.(line)
        log(line, 'stdout')
      }
    }
    proc.stdout?.on('data', take)
    proc.stderr?.on('data', take)
    proc.on('error', (err) => { reject(new Error(`无法启动 dsh plugin：${err.message}`)) })
    proc.on('exit', (code) => {
      if (code === 0) resolve(tail.join('\n'))
      else reject(new Error(`dsh plugin 退出码 ${code}。最后几行：\n${tail.slice(-10).join('\n')}`))
    })
  })
}

// ─────────────────────────────────────────────────────────────────────────────
// 来源物化：把 spec 落成一个本地目录
// ─────────────────────────────────────────────────────────────────────────────

function isTarball(p: string): boolean {
  return /\.(tgz|tar\.gz)$/i.test(p)
}

/** 校验 tar 归档条目，阻止路径穿越与绝对路径成员。 */
function verifyTarEntries(file: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const proc = spawn('tar', ['-tzf', file], { windowsHide: true })
    let out = ''
    let err = ''
    proc.stdout?.on('data', (d: Buffer) => { out += d.toString() })
    proc.stderr?.on('data', (d: Buffer) => { err += d.toString() })
    proc.on('error', (e) => { reject(new Error(`校验归档失败：${e.message}`)) })
    proc.on('close', (code) => {
      if (code !== 0) {
        reject(new Error(`无法列出归档内容（退出码 ${String(code ?? -1)}）：${err.slice(0, 300)}`))
        return
      }
      for (const line of out.split('\n')) {
        const entry = line.trim()
        if (entry === '') continue
        if (entry.startsWith('/') || entry.startsWith('~') || entry.includes('\\')) {
          reject(new Error(`归档包含非法绝对或反斜杠路径：${entry}`))
          return
        }
        const segs = entry.split('/')
        if (segs.includes('..')) {
          reject(new Error(`归档包含路径穿越条目：${entry}`))
          return
        }
      }
      resolve()
    })
  })
}

/** 解压 tarball 到目标目录（先校验归档条目，再 strip 掉 npm 包惯例的 package/ 顶层）。 */
async function extractTarball(file: string, into: string): Promise<void> {
  await verifyTarEntries(file)
  mkdirSync(into, { recursive: true })
  return new Promise((resolve, reject) => {
    const proc = spawn('tar', ['-xzf', file, '-C', into, '--strip-components=1'], { windowsHide: true })
    let err = ''
    proc.stderr?.on('data', (d: Buffer) => { err += d.toString() })
    proc.on('error', (e) => { reject(new Error(`解压失败：${e.message}`)) })
    proc.on('close', (code) => {
      if (code === 0) resolve()
      else reject(new Error(`解压退出码 ${code}：${err.slice(0, 300)}`))
    })
  })
}

/** 把安装来源物化到独立暂存目录（本地目录插件原地引用），不提前覆盖现有版本。 */
async function stageSpec(spec: string): Promise<{ dir: string; isTemp: boolean }> {
  const trimmed = spec.trim()
  if (trimmed === '') throw new Error('安装来源不能为空')

  if (/^https?:\/\//i.test(trimmed)) {
    if (!isTarball(trimmed)) {
      throw new Error('目前只支持 .tgz 链接。GitHub 仓库请先下载 Release 里的 tgz，或克隆到本地后用目录安装。')
    }
    const res = await fetch(trimmed, { signal: AbortSignal.timeout(60_000) })
    if (!res.ok) throw new Error(`下载失败：HTTP ${res.status}`)
    const tmp = join(tmpdir(), `krill-plugin-${String(Date.now())}.tgz`)
    try {
      writeFileSync(tmp, Buffer.from(await res.arrayBuffer()))
      const staging = join(tmpdir(), `krill-unpack-${String(Date.now())}-${Math.random().toString(16).slice(2, 8)}`)
      await extractTarball(tmp, staging)
      return { dir: staging, isTemp: true }
    } finally {
      rmSync(tmp, { force: true })
    }
  }

  const expanded = trimmed.startsWith('~/') ? join(homedir(), trimmed.slice(2)) : trimmed
  const abs = isAbsolute(expanded) ? expanded : resolvePath(homedir(), expanded)
  if (!existsSync(abs)) throw new Error(`路径不存在：${abs}`)
  if (isTarball(abs)) {
    const staging = join(tmpdir(), `krill-unpack-${String(Date.now())}-${Math.random().toString(16).slice(2, 8)}`)
    await extractTarball(abs, staging)
    return { dir: staging, isTemp: true }
  }
  if (!statSync(abs).isDirectory()) throw new Error(`既不是目录也不是 .tgz：${abs}`)
  if (!existsSync(join(abs, 'package.json'))) {
    throw new Error(`${abs} 里没有 package.json，不像是一个插件包`)
  }
  // 本地目录直接用，不复制 —— 开发中的插件要能改完立刻重新注入
  return { dir: abs, isTemp: false }
}

/** 校验全部通过后，把暂存目录安全换入受管 `desktop-plugins/`，保留 prev 供失败回滚。 */
async function commitStaged(staging: string, name: string): Promise<{ dir: string; prev: string | null }> {
  if (!isValidPackageName(name)) throw new Error(`非法插件包名：${name}`)
  const root = desktopPluginsRoot()
  const target = assertInside(root, join(root, ...name.split('/')), '插件目标目录')
  mkdirSync(dirname(target), { recursive: true })
  const prev = existsSync(target) ? `${target}.prev-${String(Date.now())}` : null
  if (prev !== null) renameSync(target, prev)
  try {
    renameSync(staging, target)
  } catch {
    try {
      await new Promise<void>((res, rej) => {
        const p = spawn('cp', ['-R', staging, target], { windowsHide: true })
        p.on('close', (c) => { c === 0 ? res() : rej(new Error(`拷贝失败，退出码 ${String(c)}`)) })
        p.on('error', rej)
      })
      rmSync(staging, { recursive: true, force: true })
    } catch (e) {
      rmSync(target, { recursive: true, force: true })
      if (prev !== null && existsSync(prev)) renameSync(prev, target)
      throw e
    }
  }
  return { dir: target, prev }
}

/**
 * 把安装来源变成一个本地目录（保留导出供独立调用）。
 *
 * 支持：本地目录 / 本地 .tgz / http(s) 的 .tgz。
 * 下载与解压统一落到 `~/.dsh/desktop-plugins/<包名>/` —— 桌面端自管，不污染 profile。
 */
export async function materialize(spec: string): Promise<string> {
  const staged = await stageSpec(spec)
  if (!staged.isTemp) return staged.dir
  try {
    const name = readPackageName(staged.dir)
    const { dir, prev } = await commitStaged(staged.dir, name)
    if (prev !== null) rmSync(prev, { recursive: true, force: true })
    return dir
  } catch (e) {
    rmSync(staged.dir, { recursive: true, force: true })
    throw e
  }
}

/**
 * 给插件包挂一个指向 dsh 运行时 node_modules 的符号链接。
 *
 * 插件的产物 import 的是 `@deepseek-ai/cordis`、`@deepseek-ai/dsh-llm` 这些，
 * 而它自己没有依赖树。注入器建的是 junction，Node 解析符号链接时用**真实路径**，
 * 于是从插件包的原始位置往上找 —— 找不到任何 dsh 依赖。
 *
 * profile 的 node_modules 也救不了：那里的布局是别名铺平的
 * （`cordis` 这个目录里装的其实是 `@deepseek-ai/cordis`），
 * `@deepseek-ai/cordis` 这个说明符在那里根本不存在。
 *
 * 运行时那棵树才是正常布局，所以直接把整个 node_modules 链过来，
 * 一个链接解决全部依赖，也不必逐个解析 peerDependencies。
 */
function linkRuntimeDeps(pluginDir: string): void {
  const located = locateDsh()
  if (located === null) return
  const runtimeModules = resolvePath(dirname(located.bin), '..', '..', '..')
  const target = join(pluginDir, 'node_modules')
  try {
    const st = lstatSync(target)
    if (st.isSymbolicLink()) {
      if (readlinkSync(target) === runtimeModules) return
      rmSync(target, { force: true })
    } else {
      // 已有真实的 node_modules 目录就别碰 —— 那是插件自带的
      return
    }
  } catch { /* 不存在，往下建 */ }
  try {
    symlinkSync(runtimeModules, target, 'dir')
    log(`已为 ${pluginDir} 链接运行时依赖 → ${runtimeModules}`)
  } catch (e) {
    log(`链接运行时依赖失败：${e instanceof Error ? e.message : String(e)}`, 'stderr')
  }
}

/**
 * 列出 mod 内的子包（`<pack>/packages/*`）。
 *
 * 这是 pack-mod.mjs 打出来的 mod 布局：一个元包带若干真正的插件子包。
 */
function packSubPackages(packDir: string): Array<{ name: string; dir: string }> {
  const out: Array<{ name: string; dir: string }> = []
  const subs = join(packDir, 'packages')
  let names: string[]
  try {
    names = readdirSync(subs)
  } catch {
    return out // 没有 packages/ 就是单包 mod，正常
  }
  for (const n of names) {
    const dir = join(subs, n)
    try {
      if (!statSync(dir).isDirectory()) continue
      out.push({ name: readPackageName(dir), dir })
    } catch { /* 不是包，跳过 */ }
  }
  return out
}

/**
 * 把 mod 的子包链进 profile 的 node_modules。
 *
 * mod 的 `cordis.patch.yml` 里 loader entry 用的是**子包**的名字
 * （`@deepseek-ai/dsh-vision` 之类），但 pnpm 只会给元包建链接 ——
 * 子包不是任何东西的依赖，没人管它。dsh 起来按名字解析，直接
 * ERR_MODULE_NOT_FOUND。
 *
 * 为什么链到 profile 自己的 node_modules，而不是别处：它排在 dsh 维护的扁平回退目录
 * `$DSH_HOME/profiles/node_modules` **之前**。那个目录里可能留着同名的陈旧链接 ——
 * dsh 的 healProfilesModuleFallback 只维护自己依赖闭包内的名字，闭包外的旧链接
 * （比如上一个 app 装过的同名包）会一直留着。不链在 profile 里就盖不过它，
 * 表现是「装了新 mod，跑的还是旧代码」，且全程没有任何提示。
 */
function linkPackSubPackages(
  profile: string,
  packDir: string,
  onOutput?: (line: string) => void,
): void {
  const nmRoot = join(profilesRoot(), profile, 'node_modules')
  for (const sub of packSubPackages(packDir)) {
    if (!isValidPackageName(sub.name)) {
      throw new Error(`非法子包名：${sub.name}`)
    }
    const target = assertInside(nmRoot, join(nmRoot, ...sub.name.split('/')), '子包链接')
    mkdirSync(dirname(target), { recursive: true })
    try {
      const lst = lstatSync(target)
      if (!lst.isSymbolicLink()) {
        throw new Error(`子包目标 ${target} 是实体目录而非软链，拒绝覆盖`)
      }
      rmSync(target, { force: true })
    } catch (e) {
      if (e instanceof Error && e.message.includes('实体目录')) throw e
      /* 本来就没有 */
    }
    try {
      symlinkSync(sub.dir, target, 'dir')
      onOutput?.(`子包 ${sub.name} 已链入 ${profile} 的 node_modules`)
      log(`链接子包 ${sub.name} → ${sub.dir}`)
    } catch (e) {
      // 不静默：子包链不上，插件启动时才会以「找不到包」的形式炸出来，
      // 那时已经离现场很远了
      throw new Error(`子包 ${sub.name} 链接失败：${e instanceof Error ? e.message : String(e)}`)
    }
  }
}

/** 卸载时把子包链接一并清掉，否则下次装同名 mod 会撞上旧链接。 */
function removeSubPackageLinks(profile: string, packDir: string): [boolean, string] {
  const nmRoot = join(profilesRoot(), profile, 'node_modules')
  const subs = packSubPackages(packDir)
  if (subs.length === 0) return [true, '该 mod 没有子包']
  const removed: string[] = []
  for (const sub of subs) {
    if (!isValidPackageName(sub.name)) continue
    const p = assertInside(nmRoot, join(nmRoot, ...sub.name.split('/')), '子包链接')
    let isLink = false
    try { isLink = lstatSync(p).isSymbolicLink() } catch { continue }
    if (!isLink) continue
    rmSync(p, { force: true })
    removed.push(sub.name)
  }
  return [true, removed.length === 0 ? '子包链接不存在，跳过' : `已删除 ${removed.join('、')}`]
}

/** 解析已安装插件的真实目录：优先 profile node_modules（含本地开发软链），回退受管 desktop-plugins。 */
export function resolveInstalledPluginDir(profile: string, name: string): string | null {
  if (!isValidPackageName(name)) return null
  const nmRoot = join(profilesRoot(), profile, 'node_modules')
  const candidate = join(nmRoot, ...name.split('/'))
  try {
    const resolved = assertInside(nmRoot, candidate, '插件目录')
    const real = realpathSync(resolved)
    if (existsSync(join(real, 'package.json'))) return real
  } catch { /* 回退 desktop-plugins */ }
  try {
    const desktopDir = assertInside(
      desktopPluginsRootLocal(),
      join(desktopPluginsRootLocal(), ...name.split('/')),
      '托管插件目录',
    )
    if (existsSync(join(desktopDir, 'package.json'))) return desktopDir
  } catch { /* 不存在 */ }
  return null
}

function readPackageName(dir: string): string {
  try {
    const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as { name?: unknown }
    if (typeof pkg.name === 'string' && pkg.name !== '') {
      if (!isValidPackageName(pkg.name)) throw new Error(`非法包名：${pkg.name}`)
      return pkg.name
    }
  } catch (e) {
    if (e instanceof Error && e.message.startsWith('非法包名')) throw e
    /* 下面统一报错 */
  }
  throw new Error(`${dir}/package.json 读不到 name 字段`)
}

// ─────────────────────────────────────────────────────────────────────────────
// 识别闭环
// ─────────────────────────────────────────────────────────────────────────────

function step(
  id: RecognitionStep['step'], label: string,
  ok: boolean, detail: string | null, skipped = false,
): RecognitionStep {
  return { step: id, label, ok, skipped, detail }
}

/**
 * 装完验一遍 dsh 到底认没认到。
 *
 * 每一步都可能因为不同原因断，报出**具体哪一步**才有诊断价值 ——
 * 「装了但没反应」的成因太多（包名解析不到、patch 格式不对、
 * peerDeps 解析失败、client bundle 没构建），笼统报错等于没报。
 */
export async function verifyRecognition(
  name: string, dir: string, profile: string,
  channel: 'injected' | 'official' = 'injected',
): Promise<RecognitionStep[]> {
  const steps: RecognitionStep[] = []

  // 1. 能否从 profile 的 node_modules 解析到
  const nm = join(profilesRoot(), profile, 'node_modules', ...name.split('/'))
  const resolvable = existsSync(join(nm, 'package.json'))
  steps.push(step('resolvable', `${profile} 的 node_modules 里能解析到 ${name}`,
    resolvable, resolvable ? nm : `${nm} 不存在 —— junction / 链接没建成`))

  // 2. 装配态核对 —— 两条通道要查的东西完全不同：
  //    热注入看注入器的运行时清单；官方装配的包**本来就不该**在那份清单里
  //    （它只跟踪运行时注入的），拿它去查会把一次成功的安装判成失败。
  if (channel === 'official') {
    const manifest = readManifest(profile)
    const inBundles = manifest !== null && manifest.bundles.includes(name)
    steps.push(step('injector-active', `${profile} 的 dsh.profile.bundles 里已登记`,
      inBundles,
      inBundles
        ? '重启后端后由官方 loader 装配'
        : 'bundles 里没有它 —— dsh plugin add 可能没能回填层叠'))
  } else {
    try {
      const listed = await injector.list()
      const hit = listed.entries.find((e) => e.name === name || e.id === name)
      const active = hit?.active === true
      steps.push(step('injector-active', '注入器 /list 里存在且 active',
        active,
        hit === undefined
          ? '注入器清单里没有这个包 —— loader.create 可能失败了'
          : active ? null : 'fiber 未活跃，看注入器返回的错'))
    } catch (e) {
      steps.push(step('injector-active', '注入器 /list 里存在且 active',
        false, `注入器不可用：${e instanceof Error ? e.message : String(e)}`, true))
    }
  }

  // 3. 官方视角复核。pluginInventory 是 typert 生成的 Remote，不在 RpcMethodMap 里，
  //    走的是另一条 wire 通道，这里拿不到就跳过，不当作失败。
  steps.push(step('inventory-active', '官方 pluginInventory 复核',
    false, 'pluginInventory 是 Remote 通道，桌面端尚未接入，本步跳过', true))

  // 4. 能力级验证：有 client 半边的包，至少要能确认 client bundle 构建过；
  //    工具/UI 是否真的注册进去，需要一个会话级探针，尚未实现。
  // client 半边可能在 meta 包自己身上，也可能在 packages/ 下的子包里
  // （照官方结构，host 与 client 是两个包）。两处都要看。
  let capOk = true
  let capDetail: string | null = '无 client 声明，跳过 client bundle 检查；工具级探针尚未实现'
  const clientBearers: Array<{ name: string; dir: string }> = []
  const collect = (d: string): void => {
    try {
      const pkg = JSON.parse(readFileSync(join(d, 'package.json'), 'utf8')) as {
        name?: string; dsh?: { client?: unknown }
      }
      if (pkg.dsh?.client !== undefined && pkg.dsh.client !== null) {
        clientBearers.push({ name: pkg.name ?? d, dir: d })
      }
    } catch { /* 不是包目录 */ }
  }
  collect(dir)
  const subs = join(dir, 'packages')
  if (existsSync(subs)) {
    try {
      for (const e of readdirSync(subs, { withFileTypes: true })) {
        if (e.isDirectory()) collect(join(subs, e.name))
      }
    } catch { /* 读不到就算了 */ }
  }
  if (clientBearers.length > 0) {
    const missing = clientBearers.filter((b) => !existsSync(join(b.dir, 'lib', 'client.js')))
    capOk = missing.length === 0
    capDetail = capOk
      ? `${String(clientBearers.length)} 个 client bundle 就位：${clientBearers.map((b) => b.name).join('、')}`
      : `${missing.map((b) => b.name).join('、')} 声明了 dsh.client 却没有 lib/client.js`
        + ' —— 装上也不会有 UI，需要跑一次 client 构建'
  }
  steps.push(step('capability', '声明的能力确实就位', capOk, capDetail))

  return steps
}

// ─────────────────────────────────────────────────────────────────────────────
// 安装
// ─────────────────────────────────────────────────────────────────────────────

export async function install(
  args: { spec: string; channel: 'injected' | 'official'; profile?: string },
  onOutput?: (line: string) => void,
): Promise<InstallOutcome> {
  const profile = args.profile ?? DEFAULT_PROFILE
  const staged = await stageSpec(args.spec)
  let committed = false
  let prevDir: string | null = null
  let dir = staged.dir

  try {
    const name = readPackageName(staged.dir)
    log(`安装插件 ${name}（来源 ${staged.dir}，通道 ${args.channel}）`)

    // 先在暂存目录完成互斥与补丁兼容性检查 —— 不通过时绝不覆盖已有版本
    const manifest = readManifest(profile)
    const alreadyOfficial = manifest !== null && Object.hasOwn(manifest.dependencies, name)
    if (args.channel === 'injected' && alreadyOfficial) {
      throw new Error(
        `${name} 已经是官方装配态。两条通道对同一个包互斥 —— 同时存在会造出重复 `
        + 'loader entry id，dsh 启动即崩。要改走热注入，请先卸载官方装配态。',
      )
    }
    if (args.channel === 'official') {
      try {
        const listed = await injector.list()
        if (listed.entries.some((e) => e.name === name || e.id === name)) {
          throw new Error(
            `${name} 当前是运行时注入态。先重启后端让注入态清掉，再走官方装配 —— `
            + '两者并存会造出重复 loader entry id。',
          )
        }
      } catch (e) {
        if (e instanceof Error && e.message.includes('重复 loader')) throw e
        log('注入器不可用，跳过通道互斥核对')
      }
    }

    const dryPatches = await corePatch.canApply(staged.dir)
    const badDry = dryPatches.filter((r) => !r.ok)
    if (badDry.length > 0) {
      throw new Error(
        `${String(badDry.length)} 处代码级补丁干跑未通过，已中止安装（未改动现有插件与运行时）：\n`
        + badDry.map((r) => `  ${r.package}：${r.detail}`).join('\n'),
      )
    }

    if (staged.isTemp) {
      const res = await commitStaged(staged.dir, name)
      dir = res.dir
      prevDir = res.prev
      committed = true
    }

    let newlyPatched = false
    try {
      linkRuntimeDeps(dir)

      // 代码级补丁打在 dsh 运行时上（首次异步复制一份到 userData）。
      const patched = await corePatch.apply(dir, onOutput)
      const failed = patched.filter((r) => !r.ok)
      if (failed.length > 0) {
        throw new Error(
          `${String(failed.length)} 处代码级补丁未能应用，已中止安装：\n`
          + failed.map((r) => `  ${r.package}：${r.detail}`).join('\n'),
        )
      }
      newlyPatched = patched.some((p) => p.ok && !p.detail.includes('跳过'))
      if (patched.length > 0) {
        onOutput?.(`${String(patched.length)} 处代码级补丁已应用并校验通过，重启后端后生效`)
      }

      if (args.channel === 'injected') {
        const msg = await injector.inject(dir)
        onOutput?.(msg)
      } else {
        await runDshPlugin(profile, ['add', dir], onOutput)
      }

      // 必须在通道安装之后 —— 官方通道是 `dsh plugin add` 跑 pnpm，
      // pnpm 会重写 profile 的 node_modules，先链会被它抹掉
      linkPackSubPackages(profile, dir, onOutput)

      // 插件声明的路线写进 settings.yaml。放在通道安装之后：通道装失败就不该留下半套配置。
      routes.apply(dir, onOutput)

      if (prevDir !== null) {
        rmSync(prevDir, { recursive: true, force: true })
        prevDir = null
      }
    } catch (e) {
      // 安装后半段失败：先撤回本次新打的代码级补丁，再还原旧版本或清理全新托管目录
      if (newlyPatched) {
        try { await corePatch.revert(dir) } catch { /* 忽略 */ }
      }
      if (committed) {
        if (prevDir !== null && existsSync(prevDir)) {
          try {
            rmSync(dir, { recursive: true, force: true })
            renameSync(prevDir, dir)
            prevDir = null
          } catch { /* 保留 prev 现场供人工恢复 */ }
        } else {
          try { rmSync(dir, { recursive: true, force: true }) } catch { /* 忽略 */ }
        }
      }
      throw e
    }

    const steps = await verifyRecognition(name, dir, profile, args.channel)
    const recognized = steps.every((s) => s.ok || s.skipped)
    log(`安装收尾识别闭环：${recognized ? '全部通过' : '有步骤未通过'}`)
    for (const s of steps) {
      if (!s.ok && !s.skipped) log(`  未通过 · ${s.label}：${s.detail ?? '无详情'}`, 'stderr')
    }

    return { name, channel: args.channel as PluginChannel, steps, recognized }
  } finally {
    if (staged.isTemp && !committed) {
      rmSync(staged.dir, { recursive: true, force: true })
    }
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// 卸载：标记 + 五处清理 + 撤销代码级补丁 + 重启生效
// ─────────────────────────────────────────────────────────────────────────────

function injectorRegistryPath(): string {
  return join(dshHome(), 'super-injector', 'registry.json')
}

/**
 * 从注入器的持久化清单里移除条目（按精确字段或路径段匹配，避免子串误删）。
 *
 * **这是最容易漏的一处** —— 不清它，重启后注入器会自动把包恢复注入，
 * 表现成「卸载了又回来」。
 */
function removeFromInjectorRegistry(name: string): [boolean, string] {
  const file = injectorRegistryPath()
  if (!existsSync(file)) return [true, '注入器清单不存在，跳过']
  let doc: unknown
  try {
    doc = JSON.parse(readFileSync(file, 'utf8'))
  } catch (e) {
    return [false, `注入器清单解析失败，未改动：${e instanceof Error ? e.message : String(e)}`]
  }
  const backup = backupWithRetention(file, 'bak-reg')

  const matchesDir = (dirStr: string): boolean => {
    const norm = dirStr.replace(/\\/g, '/').replace(/\/+$/, '')
    return norm === name || norm.endsWith(`/${name}`)
  }

  const matches = (v: unknown): boolean => {
    if (typeof v === 'string') return v === name || matchesDir(v)
    if (v !== null && typeof v === 'object') {
      const o = v as Record<string, unknown>
      return o['name'] === name || o['id'] === name
        || (typeof o['dir'] === 'string' && matchesDir(o['dir']))
    }
    return false
  }

  let removed = 0
  if (Array.isArray(doc)) {
    const kept = doc.filter((e) => { const m = matches(e); if (m) removed += 1; return !m })
    writeFileAtomic(file, JSON.stringify(kept, null, 2))
  } else if (doc !== null && typeof doc === 'object') {
    const o = doc as Record<string, unknown>
    for (const key of Object.keys(o)) {
      if (Array.isArray(o[key])) {
        const arr = o[key] as unknown[]
        const kept = arr.filter((e) => { const m = matches(e); if (m) removed += 1; return !m })
        o[key] = kept
      } else if (matches(o[key]) || key === name) {
        delete o[key]; removed += 1
      }
    }
    writeFileAtomic(file, JSON.stringify(o, null, 2))
  } else {
    return [false, '注入器清单格式不认识，未改动']
  }
  return removed === 0
    ? [true, '注入器清单里没有该条目']
    : [true, `已移除 ${removed} 条（备份 ${backup ?? '无'}）`]
}

/**
 * 从 patch 里删掉该插件对应的全部条目（含 bundle insert id 与卸载残留的 disabled）。
 * @returns [是否成功, 说明]。**拒绝执行也算不成功** —— 报成成功会让用户
 *   以为清理干净了，重启后却发现条目还在。
 */
function removeFromPatch(profile: string, name: string, extraIds: readonly string[] = []): [boolean, string] {
  const file = patch.patchPath(profile)
  if (!existsSync(file)) return [true, 'patch 文件不存在，跳过']
  if (patch.hasCustomTags(readFileSync(file, 'utf8'))) {
    return [false, 'patch 含自定义 YAML 标签，拒绝自动改写 —— 请手动清理该 id 的条目']
  }
  let entries: patch.PatchEntry[]
  try { entries = patch.read(profile) } catch (e) {
    return [false, `patch 解析失败，未改动：${e instanceof Error ? e.message : String(e)}`]
  }
  const shortId = name.split('/').pop() ?? name
  const dropIds = new Set<string>([shortId, name, ...extraIds])
  const kept = entries.filter((e) => {
    const hitId = typeof e.id === 'string' && dropIds.has(e.id)
    const hitName = e.name === name
    return !hitId && !hitName
  })
  if (kept.length === entries.length) return [true, 'patch 里没有该条目']
  const backup = backupWithRetention(file, 'bak-patch')
  writeFileAtomic(file, kept.length === 0 ? '[]\n' : stringify(kept))
  return [true, `已删除 ${entries.length - kept.length} 条（备份 ${backup ?? '无'}）`]
}

/** 删掉 profile node_modules 里的链接/目录。 */
function removeNodeModulesLink(profile: string, name: string): [boolean, string] {
  if (!isValidPackageName(name)) return [false, `非法包名：${name}`]
  const nmRoot = join(profilesRoot(), profile, 'node_modules')
  const p = assertInside(nmRoot, join(nmRoot, ...name.split('/')), '插件链接')
  // 符号链接指向的目标可能已不存在，existsSync 会跟随链接而返回 false，
  // 所以用 lstatSync 判断「链接本身在不在」
  let present = false
  try { lstatSync(p); present = true } catch { present = false }
  if (!present) return [true, '链接不存在，跳过']
  rmSync(p, { recursive: true, force: true })
  return [true, `已删除 ${p}`]
}

/** 仅清理位于受管 `desktop-plugins/` 下的副本目录，绝不动用户的本地开发目录。 */
function removeManagedPluginDir(name: string): [boolean, string] {
  if (!isValidPackageName(name)) return [false, `非法包名：${name}`]
  const root = desktopPluginsRootLocal()
  const p = assertInside(root, join(root, ...name.split('/')), '托管插件目录')
  if (!existsSync(p)) return [true, '不在 desktop-plugins 托管目录里，跳过']
  rmSync(p, { recursive: true, force: true })
  return [true, `已删除托管副本 ${p}`]
}

export interface UninstallReport {
  name: string
  /** 每一处清理各自的结果，逐条如实报 */
  steps: Array<{ label: string; detail: string; ok: boolean }>
  restartRequired: true
}

/**
 * 卸载：只清持久化层，**不动运行中的 fiber**，然后要求重启。
 *
 * 明确不调注入器的热卸载 —— 那正是残留的来源。
 */
export async function uninstall(
  args: { name: string; profile?: string },
  onOutput?: (line: string) => void,
): Promise<UninstallReport> {
  const profile = args.profile ?? DEFAULT_PROFILE
  const { name } = args
  if (!isValidPackageName(name)) throw new Error(`非法插件包名：${name}`)
  log(`卸载插件 ${name}（profile=${profile}，标记 + 清理，重启后生效）`)
  const steps: UninstallReport['steps'] = []

  // 在 dsh plugin remove 删除软链之前先解析真实插件目录（兼容本地开发目录插件）
  const pluginDir = resolveInstalledPluginDir(profile, name)
  const extraPatchIds = pluginDir === null ? [] : bundleEntryIds(pluginDir)

  const manifest = readManifest(profile)
  if (manifest !== null && Object.hasOwn(manifest.dependencies, name)) {
    try {
      await runDshPlugin(profile, ['remove', name], onOutput)
      steps.push({ label: 'profile 依赖与 bundles', detail: 'dsh plugin remove 执行成功', ok: true })
    } catch (e) {
      steps.push({
        label: 'profile 依赖与 bundles',
        detail: e instanceof Error ? e.message : String(e), ok: false,
      })
    }
  } else {
    steps.push({ label: 'profile 依赖与 bundles', detail: '不在 dependencies 里，跳过', ok: true })
  }

  // 代码级补丁也要撤 —— 不撤的话宿主代码一直带着改动
  if (pluginDir !== null && existsSync(join(pluginDir, 'package.json'))) {
    try {
      const reverted = await corePatch.revert(pluginDir, onOutput)
      const bad = reverted.filter((r) => !r.ok)
      steps.push({
        label: '代码级补丁',
        detail: reverted.length === 0
          ? '该插件没有代码级补丁'
          : bad.length === 0
            ? `已撤销 ${String(reverted.length)} 处，重启后端后生效`
            : `${String(bad.length)}/${String(reverted.length)} 处撤销失败：`
              + bad.map((r) => `${r.package} ${r.detail}`).join('；'),
        ok: bad.length === 0,
      })
    } catch (e) {
      steps.push({ label: '代码级补丁', detail: e instanceof Error ? e.message : String(e), ok: false })
    }
    // 路线声明同理：插件走了，它写进 settings.yaml 的路线也该走
    try {
      const gone = routes.revert(pluginDir, onOutput)
      const removed = gone.filter((r) => r.detail.startsWith('已'))
      steps.push({
        label: '路线声明',
        detail: gone.length === 0
          ? '该插件没有声明路线'
          : removed.length === 0
            ? '声明的路线本来就不在 settings.yaml 里'
            : `已从 settings.yaml 移除 ${removed.map((r) => r.id).join('、')}`,
        ok: gone.every((r) => r.ok),
      })
    } catch (e) {
      steps.push({ label: '路线声明', detail: e instanceof Error ? e.message : String(e), ok: false })
    }
  }

  for (const [label, fn] of [
    ['注入器 registry.json', () => removeFromInjectorRegistry(name)],
    ['cordis.patch.yml 条目', () => removeFromPatch(profile, name, extraPatchIds)],
    ['node_modules 链接', () => removeNodeModulesLink(profile, name)],
    ['子包 node_modules 链接', () => pluginDir === null
      ? [true, '未找到插件目录，跳过'] as [boolean, string]
      : removeSubPackageLinks(profile, pluginDir)],
    ['托管目录副本', () => removeManagedPluginDir(name)],
  ] as const) {
    try {
      const [ok, detail] = fn()
      steps.push({ label, detail, ok })
    } catch (e) {
      steps.push({ label, detail: e instanceof Error ? e.message : String(e), ok: false })
    }
  }

  for (const s of steps) log(`  ${s.ok ? '✓' : '✗'} ${s.label}：${s.detail}`, s.ok ? 'app' : 'stderr')
  return { name, steps, restartRequired: true }
}

/**
 * 一个 mod 实际贡献的 loader entry id。
 *
 * **不能拿包名末段当 id。** bundle 型 mod 在自己的 cordis.patch.yml 里插的行用的是
 * 它承载的那些包的短名 —— dsh-vision-pack 插的是 `vision` 和 `ui-vision`，
 * 和包名毫无关系。按包名写 disabled 会写进一条谁也不匹配的条目：
 * 界面显示「已禁用」，实际毫无作用，而且这种失败不会报错。
 *
 * @returns 解析到的 entry id；不是 bundle 或读不出来时返回空数组，由调用方回退。
 */
function bundleEntryIds(pluginDir: string): string[] {
  let patchRel: string
  try {
    const pkg = JSON.parse(readFileSync(join(pluginDir, 'package.json'), 'utf8')) as {
      dsh?: { bundle?: { patch?: unknown } }
    }
    const p = pkg.dsh?.bundle?.patch
    if (typeof p !== 'string' || p === '') return []
    patchRel = p
  } catch { return [] }

  try {
    return bundleInsertIds(readFileSync(join(pluginDir, patchRel), 'utf8'))
  } catch { return [] }
}

/**
 * 直接按 entry id 写 / 清 disabled 标记。
 *
 * profile 自己的 patch 层排在所有 bundle 层之后，所以这里写的 disabled
 * 能盖住 bundle 插进来的行 —— 这是「停用一个 mod 但保留安装」的唯一可靠做法。
 */
export function setEntriesDisabled(profile: string, ids: readonly string[], disabled: boolean): void {
  if (ids.length === 0) return
  const file = patch.patchPath(profile)
  if (existsSync(file) && patch.hasCustomTags(readFileSync(file, 'utf8'))) {
    throw new Error('patch 含自定义 YAML 标签，拒绝自动改写 —— 请手动增删 disabled 条目')
  }
  const entries = patch.read(profile)
  for (const id of ids) {
    const idx = entries.findIndex((e) => e.id === id)
    if (disabled) {
      if (idx >= 0) entries[idx] = { ...entries[idx], disabled: true }
      else entries.push({ id, disabled: true })
    } else if (idx >= 0) {
      const e = entries[idx]!
      const rest = Object.keys(e).filter((k) => k !== 'id' && k !== 'disabled')
      if (rest.length === 0) entries.splice(idx, 1)
      else entries[idx] = { ...e, disabled: false }
    }
  }
  backupWithRetention(file, 'bak-patch')
  mkdirSync(join(profilesRoot(), profile), { recursive: true })
  writeFileAtomic(file, entries.length === 0 ? '[]\n' : stringify(entries))
  log(`${disabled ? '禁用' : '启用'} loader 条目：${ids.join('、')}（重启后生效）`)
}

/** 按包名找到 mod 目录 —— 卸载/停用时只拿得到名字。 */
export function pluginDirOf(name: string): string {
  return join(desktopPluginsRootLocal(), ...name.split('/'))
}

/** 禁用 / 启用：写 patch 的 disabled 标记，同样要重启生效。 */
export function setDisabled(args: { name: string; disabled: boolean; profile?: string }): string {
  const profile = args.profile ?? DEFAULT_PROFILE
  const file = patch.patchPath(profile)
  if (existsSync(file) && patch.hasCustomTags(readFileSync(file, 'utf8'))) {
    throw new Error('patch 含自定义 YAML 标签，拒绝自动改写 —— 请手动增删 disabled 条目')
  }
  // bundle 型 mod 用它自己 patch 里声明的 entry id（兼容本地目录软链插件）；拿不到才回退到包名末段
  const resolvedDir = resolveInstalledPluginDir(profile, args.name) ?? pluginDirOf(args.name)
  const declared = bundleEntryIds(resolvedDir)
  if (declared.length > 0) {
    setEntriesDisabled(profile, declared, args.disabled)
    return `${args.disabled ? '已禁用' : '已启用'} ${declared.join('、')}，重启后端后生效`
  }
  const shortId = args.name.split('/').pop() ?? args.name
  const entries = patch.read(profile)
  const idx = entries.findIndex((e) => e.id === shortId || e.id === args.name)

  if (args.disabled) {
    if (idx >= 0) entries[idx] = { ...entries[idx], disabled: true }
    else entries.push({ id: shortId, disabled: true })
  } else {
    if (idx < 0) return '本来就没有禁用条目'
    const e = entries[idx]!
    // 条目只是为了禁用而存在的话，整条删掉；带别的配置就只去掉 disabled
    const rest = Object.keys(e).filter((k) => k !== 'id' && k !== 'disabled')
    if (rest.length === 0) entries.splice(idx, 1)
    else entries[idx] = { ...e, disabled: false }
  }

  backupWithRetention(file, 'bak-patch')
  mkdirSync(join(profilesRoot(), profile), { recursive: true })
  writeFileAtomic(file, entries.length === 0 ? '[]\n' : stringify(entries))
  const verb = args.disabled ? '已禁用' : '已启用'
  log(`${verb} ${args.name}（重启后生效）`)
  return `${verb}，重启后端后生效`
}
