/**
 * 主进程入口：生命周期、单实例、装配、IPC 收口。
 */
import { app, ipcMain, shell, BrowserWindow, nativeImage } from 'electron'
import { join } from 'node:path'
import { existsSync } from 'node:fs'
import { log, openLog, closeLog, tail, onLine, logDir } from './backend/log-ring.ts'
import * as backend from './backend/supervisor.ts'
import {
  createWindow, attachApp, detachApp, setAppBounds, setAppVisible,
  reloadApp, focusWindow, getShellContents, getWindow, captureViews, waitAppLoaded,
} from './window/shell-window.ts'
import { createTray, refreshTray, setUpdateReport } from './window/tray.ts'
import * as mascot from './window/mascot-view.ts'
import * as updates from './update/index.ts'
import * as plugins from './plugins/index.ts'
import * as bridge from './bridge/server.ts'
import { loadConfig, saveConfig } from './config/store.ts'
import * as envCheck from './env/check.ts'
import * as usage from './usage/index.ts'
import * as visionConfig from './vision/config.ts'
import * as catalog from './catalog/index.ts'
import * as discover from './discover/index.ts'
import { installNode, removeNode } from './env/install-node.ts'
import type { AppInfo, OpResult, Rect } from '@shared/ipc'

const SMOKE = process.argv.includes('--smoke-test')
/** --capture=<前缀>：把两个 view 各抓一张 PNG 后退出（开发期验证渲染用） */
const CAPTURE = process.argv.find((a) => a.startsWith('--capture='))?.slice('--capture='.length) ?? null
/** --dev-bridge：本次运行强制启用桥接接口（开发期验证用，不改配置文件） */
const DEV_BRIDGE = process.argv.includes('--dev-bridge')
/** --dev-install=<路径>：跑一次真实安装流程后退出（开发期验证用） */
const DEV_INSTALL = process.argv.find((a) => a.startsWith('--dev-install='))?.slice('--dev-install='.length) ?? null
/** --dev-channel=injected|official：配合 --dev-install 选安装通道，缺省热注入 */
const DEV_CHANNEL = process.argv.find((a) => a.startsWith('--dev-channel='))?.slice('--dev-channel='.length) === 'official'
  ? 'official' as const
  : 'injected' as const
/** --dev-uninstall=<包名>：跑一次真实卸载流程后退出（开发期验证四处清理用） */
const DEV_UNINSTALL = process.argv.find((a) => a.startsWith('--dev-uninstall='))?.slice('--dev-uninstall='.length) ?? null
/** --panel=<id>：抓图前先切到指定面板，用来验证某个面板的渲染 */
const PANEL = process.argv.find((a) => a.startsWith('--panel='))?.slice('--panel='.length) ?? null
/** --capture-delay=<毫秒>：抓图前等多久，等异步数据（如更新检查）落地 */
const CAPTURE_DELAY = Number(process.argv.find((a) => a.startsWith('--capture-delay='))?.slice('--capture-delay='.length) ?? '3000')

function openMainWindow(): void {
  createWindow()
  const s = backend.getStatus()
  if (s.url !== null) attachApp(s.url)
  focusWindow()
}

// ─── 单实例 ──────────────────────────────────────────────────────────────────
if (!app.requestSingleInstanceLock()) {
  app.quit()
} else {
  app.on('second-instance', openMainWindow)
  void main()
}

function ok<T>(value: T): OpResult<T> { return { ok: true, value } }
function fail(error: string, detail?: string): OpResult<never> {
  return detail === undefined ? { ok: false, error } : { ok: false, error, detail }
}

/** 把可能抛的操作统一收成 OpResult，渲染层永远不用 try/catch。 */
async function guard<T>(fn: () => Promise<T> | T): Promise<OpResult<T>> {
  try { return ok(await fn()) } catch (e) {
    return fail(e instanceof Error ? e.message : String(e))
  }
}

function registerIpc(): void {
  ipcMain.handle('app:info', (): AppInfo => ({
    version: app.getVersion(),
    platform: process.platform,
    arch: process.arch,
    logDir: logDir(),
    userData: app.getPath('userData'),
  }))
  ipcMain.handle('app:openLogDir', () => guard(async () => { await shell.openPath(logDir()) }))
  ipcMain.handle('app:openExternal', (_e, url: string) => guard(async () => {
    // 只放行 http(s)：渲染层传进来的字符串不该有能力打开本地文件或自定义协议
    const u = new URL(url)
    if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error(`拒绝打开非 http(s) 链接：${u.protocol}`)
    await shell.openExternal(url)
  }))

  ipcMain.handle('view:setBounds', (_e, rect: Rect) => { setAppBounds(rect) })
  ipcMain.handle('view:setVisible', (_e, visible: boolean) => { setAppVisible(visible) })
  ipcMain.handle('view:reload', () => { reloadApp() })

  ipcMain.handle('mascot:state', () => mascot.getMascotState())
  ipcMain.handle('mascot:setVisible', (_e, visible: boolean) => mascot.setMascotVisible(visible))
  ipcMain.handle('mascot:setLayout', (_e, size: Parameters<typeof mascot.setMascotLayout>[0]) => mascot.setMascotLayout(size))
  ipcMain.handle('mascot:dragStart', () => { mascot.dragStart() })
  ipcMain.handle('mascot:dragMove', (_e, args: { dx: number; dy: number }) => mascot.dragMove(args))
  ipcMain.handle('mascot:dragEnd', (_e, args: { dx: number; dy: number }) => mascot.dragEnd(args))
  ipcMain.handle('mascot:popOut', () => mascot.popOutMascot())
  ipcMain.handle('mascot:snapToEdge', (_e, edge: Parameters<typeof mascot.snapMascotToEdge>[0]) => mascot.snapMascotToEdge(edge))

  ipcMain.handle('backend:status', () => backend.getStatus())
  ipcMain.handle('backend:restart', () => guard(async () => {
    const url = await backend.restart()
    attachApp(url)
  }))
  ipcMain.handle('backend:stop', () => guard(() => { backend.stop(); detachApp() }))

  ipcMain.handle('log:tail', (_e, limit: number) => tail(limit))

  ipcMain.handle('update:state', () => updates.getReport())
  ipcMain.handle('update:check', () => guard(() => updates.checkAll({ force: true, reason: '面板手动' })))
  ipcMain.handle('update:upgradeCli', (_e, args: { confirm: boolean }) => guard(() => updates.upgradeCli(args)))
  ipcMain.handle('update:pullSourceRepo', () => guard(() => updates.pullSourceRepo()))
  ipcMain.handle('vision:state', () => visionConfig.state())
  ipcMain.handle('vision:setConfig', (_e, next: Parameters<typeof visionConfig.writeConfig>[0]) =>
    guard(async () => { visionConfig.writeConfig(next); return visionConfig.state() }))
  ipcMain.handle('catalog:state', () => catalog.getReport())
  ipcMain.handle('catalog:refresh', (_e, a: { force: boolean }) => guard(() => catalog.refresh({ force: a.force })))
  ipcMain.handle('catalog:apply', (_e, a: { routeId: string; modelIds: string[] }) => guard(() => catalog.apply(a)))
  ipcMain.handle('catalog:clear', (_e, a: { routeId: string }) => guard(() => catalog.clear(a)))
  ipcMain.handle('usage:state', () => usage.state())
  ipcMain.handle('usage:refresh', () => guard(() => usage.refresh()))
  ipcMain.handle('env:check', () => envCheck.inspect())
  ipcMain.handle('env:installNode', () => guard(() => installNode((line) => {
    log(line, 'app')
  })))
  ipcMain.handle('env:removeNode', () => guard(() => { removeNode() }))
  ipcMain.handle('update:npmConfig', () => {
    const c = loadConfig()
    return { registry: c.npmRegistry, proxy: c.npmProxy }
  })
  ipcMain.handle('update:setNpmConfig', (_e, p: Partial<{ registry: string; proxy: string }>) => guard(() => {
    const next = saveConfig({
      ...(p.registry === undefined ? {} : { npmRegistry: p.registry.trim() }),
      ...(p.proxy === undefined ? {} : { npmProxy: p.proxy.trim() }),
    })
    return { registry: next.npmRegistry, proxy: next.npmProxy }
  }))
  ipcMain.handle('update:appDownload', () => guard(() => updates.downloadApp()))
  ipcMain.handle('update:appInstall', () => guard(() => updates.installApp()))

  ipcMain.handle('plugins:state', () => plugins.getState())
  ipcMain.handle('plugins:refresh', () => guard(() => plugins.refresh()))
  ipcMain.handle('plugins:install', (_e, a: { spec: string; channel: 'injected' | 'official' }) =>
    guard(() => plugins.install(a)))
  ipcMain.handle('plugins:uninstall', (_e, a: { name: string; profile?: string }) =>
    guard(() => plugins.uninstall(a)))
  ipcMain.handle('plugins:setDisabled', (_e, a: { name: string; disabled: boolean; profile?: string }) =>
    guard(() => plugins.setDisabled(a)))
  ipcMain.handle('plugins:patchDoctor', (_e, a: { fix: boolean }) => guard(() => plugins.patchDoctor(a)))

  ipcMain.handle('discover:state', () => discover.getState())
  ipcMain.handle('discover:reload', () => guard(() => discover.reload()))
  ipcMain.handle('discover:search', (_e, a: { routeId: string; model: string; query: string }) =>
    guard(() => discover.search(a)))
  ipcMain.handle('discover:remove', (_e, a: { id: string }) => guard(() => discover.remove(a)))
  ipcMain.handle('discover:openStore', () => guard(() => discover.revealStore()))

  ipcMain.handle('bridge:status', () => bridge.status())
  ipcMain.handle('bridge:config', () => loadConfig().bridge)
  ipcMain.handle('bridge:setConfig', (_e, patch: Partial<import('@shared/ipc').BridgeConfig>) =>
    guard(async () => {
      const next = saveConfig({ bridge: { ...loadConfig().bridge, ...patch } })
      await bridge.reconcile()
      return next.bridge
    }))
  ipcMain.handle('bridge:rotateToken', () => guard(() => bridge.rotateToken()))
}

/**
 * 开发模式下把 Dock 图标换成我们自己的。
 *
 * 打包后 Dock 读的是 .app 里的 icon.icns，没问题；但 `electron .` 直接跑时，
 * Dock 显示的是 Electron 二进制自带的原子图标 —— 开发期看着像另一个 App。
 * macOS 允许运行时覆盖，这里补上，让开发态和打包态看起来一致。
 */
function applyDockIcon(): void {
  if (process.platform !== 'darwin' || app.isPackaged) return
  const iconPath = join(app.getAppPath(), 'build', 'icon.png')
  if (!existsSync(iconPath)) {
    log(`跳过 Dock 图标：找不到 ${iconPath}（先跑 npm run icons）`)
    return
  }
  const image = nativeImage.createFromPath(iconPath)
  if (image.isEmpty()) {
    log(`跳过 Dock 图标：${iconPath} 解码失败`, 'stderr')
    return
  }
  app.dock?.setIcon(image)
  log('已设置开发态 Dock 图标')
}

async function main(): Promise<void> {
  await app.whenReady()
  openLog()
  log(`=== Krill v${app.getVersion()} 启动（${process.platform}/${process.arch}）===`)

  applyDockIcon()

  const cfg = loadConfig()
  log(`配置：更新间隔 ${cfg.updateIntervalHours}h，桥接接口 ${cfg.bridge.enabled ? '已启用' : '已关闭'}`)

  registerIpc()
  createWindow()
  createTray()

  // 后端状态与日志实时推给外壳；ready 时统一重挂 SPA 并刷新插件清单
  backend.onStatus((s) => {
    getShellContents()?.send('backend:changed', s)
    refreshTray()
    if (s.phase === 'ready' && s.url !== null) {
      if (getWindow() !== null) attachApp(s.url)
      plugins.onBackendRestarted()
      void plugins.refresh()
    }
  })
  onLine((line) => { getShellContents()?.send('log:line', line) })

  updates.onChange((r) => {
    getShellContents()?.send('update:changed', r)
    setUpdateReport(r)
  })

  // 用量：会话切换、或当前会话有新内容落盘时推给界面 —— 右栏据此即时刷新
  // 模型目录：拿 supervisor 当前用的那份 dsh 去定位 pi-ai —— 内嵌 / 升级副本 /
  // 用户自己装的三种来源下，目录在哪并不一样，只有 supervisor 知道用的是哪份
  catalog.bindLocator(() => backend.getStatus().dshBin)
  catalog.onChange((r) => { getShellContents()?.send('catalog:changed', r) })
  discover.onChange((s) => { getShellContents()?.send('discover:changed', s) })
  usage.onChanged((r) => { getShellContents()?.send('usage:changed', r) })
  usage.start()
  updates.start()

  plugins.onChange((s) => { getShellContents()?.send('plugins:changed', s) })
  bridge.onChange(() => { getShellContents()?.send('bridge:changed', bridge.status()) })
  // 配置里开着才起 —— 默认关闭，这个接口能在本机执行任务
  if (cfg.bridge.enabled || DEV_BRIDGE) {
    // --dev-bridge 只影响本次运行，**不写用户配置** ——
    // 之前它会把 enabled 落盘成 true，验证完还留着，等于替用户打开了一个
    // 默认应该关闭的接口
    if (DEV_BRIDGE) bridge.forceEnable()
    void bridge.start().then((s) => {
      log(`桥接接口已就绪：http://127.0.0.1:${String(s.port)}`)
    }).catch((e: unknown) => {
      log(`桥接接口自动启动失败：${e instanceof Error ? e.message : String(e)}`, 'stderr')
    })
  }

  try {
    const url = await backend.start()
    log(`后端就绪：${url}`)
    attachApp(url)
    if (SMOKE) {
      await waitAppLoaded(15_000)
      log('SMOKE_TEST_PASS：后端就绪且页面加载完成')
      setTimeout(() => app.quit(), 1_000)
    }
    if (DEV_INSTALL !== null) {
      setTimeout(() => {
        void plugins.install({ spec: DEV_INSTALL, channel: DEV_CHANNEL })
          .then((o) => {
            log(`DEV_INSTALL 结果：${o.name ?? '?'} recognized=${String(o.recognized)}`)
            for (const st of o.steps) {
              log(`  ${st.skipped ? '—' : st.ok ? '✓' : '✗'} ${st.label}：${st.detail ?? ''}`)
            }
          })
          .catch((e: unknown) => { log(`DEV_INSTALL 失败：${String(e)}`, 'stderr') })
          .finally(() => { setTimeout(() => app.quit(), 1_500) })
      }, 3_000)
    }
    if (DEV_UNINSTALL !== null) {
      setTimeout(() => {
        void plugins.uninstall({ name: DEV_UNINSTALL })
          .then((msg) => { log(`DEV_UNINSTALL 结果：\n${msg}`) })
          .catch((e: unknown) => { log(`DEV_UNINSTALL 失败：${String(e)}`, 'stderr') })
          .finally(() => { setTimeout(() => app.quit(), 1_000) })
      }, 3_000)
    }
    if (CAPTURE !== null) {
      if (PANEL !== null) getShellContents()?.send('nav:goto', { panel: PANEL })
      // 抓图模式下立刻跑一轮，不等 20s 定时器 —— 等太久显示器会休眠，
      // 届时 capturePage 会报 "Current display surface not available for capture"
      void updates.checkAll({ reason: '抓图模式预热' })
      // 等一帧渲染完再抓，否则可能抓到还没上色的空白
      setTimeout(() => {
        void captureViews(CAPTURE).then((files) => {
          for (const f of files) log(`已抓图：${f}`)
          app.quit()
        }).catch((e: unknown) => {
          log(`抓图失败：${String(e)}`, 'stderr')
          app.quit()
        })
      }, Number.isFinite(CAPTURE_DELAY) ? CAPTURE_DELAY : 3_000)
    }
  } catch (e) {
    // 起不来也要留着窗口 —— 外壳会显示失败原因与日志，比一个错误弹窗有用得多
    log(`后端启动失败：${e instanceof Error ? e.message : String(e)}`, 'stderr')
    if (SMOKE) {
      log('SMOKE_TEST_FAIL：后端未能就绪', 'stderr')
      setTimeout(() => app.exit(1), 1_000)
    }
  }

  app.on('activate', () => {
    if (getWindow() === null && BrowserWindow.getAllWindows().length === 0) {
      openMainWindow()
      return
    }
    focusWindow()
  })
}

app.on('before-quit', () => {
  backend.markQuitting()
  backend.stop('quit')
  bridge.stop()
})

// macOS：关窗不退出，后端继续在后台跑、会话不断，点 Dock 图标秒开。
// 其它平台沿用惯例：窗口全关即退出。
app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit()
})

app.on('will-quit', () => {
  updates.stop()
  usage.stop()
  closeLog()
})

process.on('uncaughtException', (err) => {
  log(`主进程未捕获异常：${err.stack ?? err.message}`, 'stderr')
})
