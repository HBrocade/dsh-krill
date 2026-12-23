/**
 * 顶层透明悬浮看板娘视图控制器（`mascotView`）。
 *
 * 挂在 `BaseWindow` 的最顶层（`appView` 之上），背景全透明（`#00000000`），
 * 尺寸**紧贴角色本体矩形**（展开气泡时才临时向上/向下扩展）：
 *   · 其余 95%+ 的窗口区域完全不在 view 内，零鼠标穿透 hack、不影响聊天区点击与滚轮
 *   · 不会像独立子 BrowserWindow 那样点击时让主窗口失焦（红绿灯变灰）
 *
 * 拖拽完全由渲染层按 `screenX/screenY` 差值上报，本模块夹紧在窗内并在松手时
 * 判定是否贴边吸附（左 / 右 / 下边缘），切换到猫猫探头形态。
 */
import { WebContentsView, type BaseWindow } from 'electron'
import { join } from 'node:path'
import { loadConfig, saveConfig, type MascotConfig } from '../config/store.ts'
import type { MascotEdge, MascotLayoutSize, MascotState } from '@shared/ipc'

/** 顶栏 UsageBar（48px）与左侧红绿灯拖拽区（50px）安全线，避免看板娘与窗口拖拽区重叠 */
const TOP_SAFE = 50
/** 距左 / 右 / 下边缘 <= 该像素时触发吸附贴边提示与吸附 */
const SNAP_THRESHOLD = 28
/** 从贴边弹回全身时相对边缘的内缩距离 */
const POP_OUT_GAP = 38

export const FULL_SIZE = { width: 164, height: 274 }
export const PEEK_BOTTOM_SIZE = { width: 140, height: 104 }
export const PEEK_SIDE_SIZE = { width: 104, height: 140 }

let winRef: BaseWindow | null = null
let mascotView: WebContentsView | null = null
let shellContentsGetter: (() => Electron.WebContents | null) | null = null

let cfg: MascotConfig = {
  visible: true,
  edge: null,
  rx: 0.96,
  ry: 0.96,
  edgePos: 0.72,
}

/** 角色本体在窗内的当前矩形（不含临时气泡扩展区） */
let charX = 0
let charY = 0
let charW = FULL_SIZE.width
let charH = FULL_SIZE.height
let bubbleHeight = 0
let bubbleBelow = false
let snapHint: MascotEdge | null = null

let dragOrigin: { x: number; y: number; w: number; h: number } | null = null

function clamp(v: number, min: number, max: number): number {
  if (max < min) return min
  return Math.max(min, Math.min(max, v))
}

function windowBounds(): { width: number; height: number } {
  if (winRef === null || winRef.isDestroyed()) return { width: 1280, height: 800 }
  const b = winRef.contentView.getBounds()
  return { width: Math.max(1, b.width), height: Math.max(1, b.height) }
}

function sizeForEdge(edge: MascotEdge | null): { width: number; height: number } {
  if (edge === 'bottom') return PEEK_BOTTOM_SIZE
  if (edge === 'left' || edge === 'right') return PEEK_SIDE_SIZE
  return FULL_SIZE
}

function emitState(): MascotState {
  const st = getMascotState()
  const shellWc = shellContentsGetter?.() ?? null
  if (shellWc !== null && !shellWc.isDestroyed()) {
    shellWc.send('mascot:changed', st)
  }
  if (mascotView !== null && !mascotView.webContents.isDestroyed()) {
    mascotView.webContents.send('mascot:changed', st)
  }
  return st
}

function persistConfig(): void {
  saveConfig({ mascot: { ...cfg } })
}

/** 从 `cfg`（相对比例与贴边状态）重新计算角色本体矩形 `(charX, charY, charW, charH)`。 */
function computeCharRectFromConfig(): void {
  const { width: winW, height: winH } = windowBounds()
  const sz = sizeForEdge(cfg.edge)
  charW = sz.width
  charH = sz.height

  if (cfg.edge === 'bottom') {
    const availW = Math.max(0, winW - charW)
    charX = Math.round(clamp(cfg.edgePos, 0, 1) * availW)
    charY = Math.round(Math.max(TOP_SAFE, winH - charH))
    return
  }
  if (cfg.edge === 'left') {
    const availH = Math.max(0, winH - TOP_SAFE - charH)
    charX = 0
    charY = Math.round(TOP_SAFE + clamp(cfg.edgePos, 0, 1) * availH)
    return
  }
  if (cfg.edge === 'right') {
    const availH = Math.max(0, winH - TOP_SAFE - charH)
    charX = Math.round(Math.max(0, winW - charW))
    charY = Math.round(TOP_SAFE + clamp(cfg.edgePos, 0, 1) * availH)
    return
  }

  // 自由全身态
  const availW = Math.max(0, winW - charW)
  const availH = Math.max(0, winH - TOP_SAFE - charH)
  charX = Math.round(clamp(cfg.rx, 0, 1) * availW)
  charY = Math.round(TOP_SAFE + clamp(cfg.ry, 0, 1) * availH)
}

/** 将角色本体矩形 + 气泡扩展区应用到 `mascotView.setBounds(...)`。 */
function applyViewBounds(): void {
  if (mascotView === null || winRef === null || winRef.isDestroyed()) return
  const { width: winW, height: winH } = windowBounds()

  // 非拖拽态尺寸始终以 cfg.edge 为准，并把贴边态坐标死死钉在对应边缘，
  // 杜绝任何过期布局消息把猫猫推离窗口边缘悬空。
  if (dragOrigin === null) {
    const sz = sizeForEdge(cfg.edge)
    charW = sz.width
    charH = sz.height
    if (cfg.edge === 'bottom') {
      charY = Math.max(TOP_SAFE, winH - charH)
    } else if (cfg.edge === 'right') {
      charX = Math.max(0, winW - charW)
    } else if (cfg.edge === 'left') {
      charX = 0
    }
  }

  const clampedX = Math.round(clamp(charX, 0, Math.max(0, winW - charW)))
  const clampedY = Math.round(clamp(charY, TOP_SAFE, Math.max(TOP_SAFE, winH - charH)))
  charX = clampedX
  charY = clampedY

  let vx = charX
  let vy = charY
  let vw = charW
  let vh = charH
  const bh = Math.max(0, Math.round(bubbleHeight))

  if (bh === 0 || cfg.edge === 'left' || cfg.edge === 'right') {
    bubbleBelow = false
  } else if (cfg.edge === 'bottom') {
    const expand = Math.min(bh, Math.max(0, charY - TOP_SAFE))
    vy = charY - expand
    vh = charH + expand
    bubbleBelow = false
  } else if (charY - bh >= TOP_SAFE) {
    // 自由态上方空间充足，气泡向上展开，角色脚底与位置 0 像素漂移
    vy = charY - bh
    vh = charH + bh
    bubbleBelow = false
  } else {
    // 靠近顶栏时改向下方展开
    const expand = Math.min(bh, Math.max(0, winH - (charY + charH)))
    vy = charY
    vh = charH + expand
    bubbleBelow = true
  }

  mascotView.setBounds({
    x: vx,
    y: vy,
    width: Math.max(1, vw),
    height: Math.max(1, vh),
  })
}

function nearestSnapEdge(x: number, y: number, w: number, h: number, winW: number, winH: number): MascotEdge | null {
  const dLeft = x
  const dRight = winW - (x + w)
  const dBottom = winH - (y + h)
  const minD = Math.min(dLeft, dRight, dBottom)
  if (minD > SNAP_THRESHOLD) return null
  if (minD === dBottom) return 'bottom'
  if (minD === dRight) return 'right'
  return 'left'
}

export function attachMascotView(
  win: BaseWindow,
  getShell: () => Electron.WebContents | null,
  fence: (v: WebContentsView) => void,
): WebContentsView {
  winRef = win
  shellContentsGetter = getShell
  cfg = { ...loadConfig().mascot }
  bubbleHeight = 0
  bubbleBelow = false
  snapHint = null
  dragOrigin = null

  mascotView = new WebContentsView({
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  })
  mascotView.setBackgroundColor('#00000000')
  win.contentView.addChildView(mascotView)

  const devUrl = process.env['ELECTRON_RENDERER_URL']
  if (devUrl !== undefined && devUrl !== '') {
    const u = new URL(devUrl)
    u.searchParams.set('view', 'mascot')
    void mascotView.webContents.loadURL(u.href)
  } else {
    void mascotView.webContents.loadFile(join(__dirname, '../renderer/index.html'), {
      query: { view: 'mascot' },
    })
  }
  fence(mascotView)

  computeCharRectFromConfig()
  applyViewBounds()
  mascotView.setVisible(cfg.visible)
  return mascotView
}

/** 确保 `mascotView` 始终处于 `appView` 之上的最顶层。 */
export function raiseMascotView(win: BaseWindow): void {
  if (mascotView === null || win.isDestroyed()) return
  win.contentView.addChildView(mascotView)
}

export function relayoutMascotView(_win: BaseWindow): void {
  if (mascotView === null || dragOrigin !== null) return
  computeCharRectFromConfig()
  applyViewBounds()
}

export function disposeMascotView(): void {
  winRef = null
  mascotView = null
  shellContentsGetter = null
  dragOrigin = null
  snapHint = null
  bubbleHeight = 0
}

export function getMascotView(): WebContentsView | null {
  return mascotView
}

export function getMascotState(): MascotState {
  return {
    visible: cfg.visible,
    edge: cfg.edge,
    bubbleBelow,
    snapHint,
  }
}

export function setMascotVisible(visible: boolean): MascotState {
  cfg = { ...cfg, visible }
  if (mascotView !== null) {
    mascotView.setVisible(visible)
    if (visible) {
      computeCharRectFromConfig()
      applyViewBounds()
    }
  }
  persistConfig()
  return emitState()
}

export function setMascotLayout(size: MascotLayoutSize): MascotState {
  if (dragOrigin !== null) return getMascotState()
  const prevBelow = bubbleBelow
  // 角色本体尺寸统一由主进程 sizeForEdge(cfg.edge) 权威决定，这里仅同步气泡扩展高度
  bubbleHeight = Number.isFinite(size.bubbleHeight) && size.bubbleHeight > 0
    ? Math.round(size.bubbleHeight)
    : 0
  applyViewBounds()
  if (prevBelow !== bubbleBelow) return emitState()
  return getMascotState()
}

export function dragStart(): void {
  bubbleHeight = 0
  bubbleBelow = false
  snapHint = null
  applyViewBounds()
  dragOrigin = { x: charX, y: charY, w: charW, h: charH }
}

export function dragMove(args: { dx: number; dy: number }): MascotState {
  if (dragOrigin === null) return getMascotState()
  const { width: winW, height: winH } = windowBounds()
  const nx = Math.round(clamp(dragOrigin.x + args.dx, 0, Math.max(0, winW - dragOrigin.w)))
  const ny = Math.round(clamp(dragOrigin.y + args.dy, TOP_SAFE, Math.max(TOP_SAFE, winH - dragOrigin.h)))
  charX = nx
  charY = ny
  charW = dragOrigin.w
  charH = dragOrigin.h
  applyViewBounds()

  const nextHint = nearestSnapEdge(nx, ny, dragOrigin.w, dragOrigin.h, winW, winH)
  if (nextHint !== snapHint) {
    snapHint = nextHint
    return emitState()
  }
  return getMascotState()
}

export function dragEnd(args: { dx: number; dy: number }): MascotState {
  if (dragOrigin === null) return getMascotState()
  const { width: winW, height: winH } = windowBounds()
  const nx = Math.round(clamp(dragOrigin.x + args.dx, 0, Math.max(0, winW - dragOrigin.w)))
  const ny = Math.round(clamp(dragOrigin.y + args.dy, TOP_SAFE, Math.max(TOP_SAFE, winH - dragOrigin.h)))
  const centerX = nx + dragOrigin.w / 2
  const centerY = ny + dragOrigin.h / 2
  const hitEdge = nearestSnapEdge(nx, ny, dragOrigin.w, dragOrigin.h, winW, winH)

  dragOrigin = null
  snapHint = null
  bubbleHeight = 0
  bubbleBelow = false

  if (hitEdge !== null) {
    const nextSz = sizeForEdge(hitEdge)
    let edgePos = 0.5
    if (hitEdge === 'bottom') {
      const availW = Math.max(1, winW - nextSz.width)
      edgePos = clamp((centerX - nextSz.width / 2) / availW, 0, 1)
    } else {
      const availH = Math.max(1, winH - TOP_SAFE - nextSz.height)
      edgePos = clamp((centerY - nextSz.height / 2 - TOP_SAFE) / availH, 0, 1)
    }
    cfg = { ...cfg, edge: hitEdge, edgePos }
  } else {
    const fx = clamp(centerX - FULL_SIZE.width / 2, 0, Math.max(0, winW - FULL_SIZE.width))
    const fy = clamp(centerY - FULL_SIZE.height / 2, TOP_SAFE, Math.max(TOP_SAFE, winH - FULL_SIZE.height))
    const availW = Math.max(1, winW - FULL_SIZE.width)
    const availH = Math.max(1, winH - TOP_SAFE - FULL_SIZE.height)
    cfg = {
      ...cfg,
      edge: null,
      rx: clamp(fx / availW, 0, 1),
      ry: clamp((fy - TOP_SAFE) / availH, 0, 1),
    }
  }

  computeCharRectFromConfig()
  applyViewBounds()
  persistConfig()
  return emitState()
}

export function popOutMascot(): MascotState {
  if (cfg.edge === null) return getMascotState()
  const { width: winW, height: winH } = windowBounds()
  const centerX = charX + charW / 2
  const centerY = charY + charH / 2
  let fx = centerX - FULL_SIZE.width / 2
  let fy = centerY - FULL_SIZE.height / 2

  if (cfg.edge === 'left') {
    fx = POP_OUT_GAP
  } else if (cfg.edge === 'right') {
    fx = winW - FULL_SIZE.width - POP_OUT_GAP
  } else {
    fy = winH - FULL_SIZE.height - POP_OUT_GAP
  }

  fx = clamp(fx, 0, Math.max(0, winW - FULL_SIZE.width))
  fy = clamp(fy, TOP_SAFE, Math.max(TOP_SAFE, winH - FULL_SIZE.height))

  const availW = Math.max(1, winW - FULL_SIZE.width)
  const availH = Math.max(1, winH - TOP_SAFE - FULL_SIZE.height)
  cfg = {
    ...cfg,
    edge: null,
    rx: clamp(fx / availW, 0, 1),
    ry: clamp((fy - TOP_SAFE) / availH, 0, 1),
  }
  bubbleHeight = 0
  bubbleBelow = false
  snapHint = null
  computeCharRectFromConfig()
  applyViewBounds()
  persistConfig()
  return emitState()
}

export function snapMascotToEdge(edge: MascotEdge): MascotState {
  const { width: winW, height: winH } = windowBounds()
  const centerX = charX + charW / 2
  const centerY = charY + charH / 2
  const nextSz = sizeForEdge(edge)
  let edgePos = 0.5
  if (edge === 'bottom') {
    const availW = Math.max(1, winW - nextSz.width)
    edgePos = clamp((centerX - nextSz.width / 2) / availW, 0, 1)
  } else {
    const availH = Math.max(1, winH - TOP_SAFE - nextSz.height)
    edgePos = clamp((centerY - nextSz.height / 2 - TOP_SAFE) / availH, 0, 1)
  }
  cfg = { ...cfg, edge, edgePos }
  bubbleHeight = 0
  bubbleBelow = false
  snapHint = null
  computeCharRectFromConfig()
  applyViewBounds()
  persistConfig()
  return emitState()
}
