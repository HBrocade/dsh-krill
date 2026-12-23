/**
 * 全局自由悬浮看板娘「小磷」（运行在最顶层透明 `mascotView` 中）。
 *
 * 两种形态：
 *   · 自由全身态（`edge === null`）：完整 4 表情全身透明立绘，可拖到窗口任意位置，
 *     支持摸头/轻抚、戳一戳、连戳害羞、闲置 90s 打盹唤醒、鼠标视差与自定义换图
 *   · 贴边探头态（`edge !== null`）：拖到左 / 右 / 下边缘松手自动吸附，
 *     切换为只露出眼睛与扒边双手的「猫猫探头」形态；点击或拖离边缘即弹回全身
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import fullIdleUrl from '../assets/mascot/full-idle.webp'
import fullHappyUrl from '../assets/mascot/full-happy.webp'
import fullShyUrl from '../assets/mascot/full-shy.webp'
import fullSleepyUrl from '../assets/mascot/full-sleepy.webp'
import peekUrl from '../assets/mascot/peek.webp'
import {
  ALLOWED_IMAGE_TYPES,
  MAX_CUSTOM_IMAGE_BYTES,
  clearCustomMascot,
  loadCustomMascot,
  saveCustomMascot,
  type CustomMascot,
} from './mascot-store.ts'
import type { MascotEdge, MascotState } from '@shared/ipc'

type MascotMood = 'idle' | 'happy' | 'shy' | 'sleepy'
type MotionKind = 'none' | 'pat' | 'poke' | 'wiggle' | 'wake'

interface Particle {
  id: number
  char: string
  x: number
  y: number
  drift: number
  color: 'amber' | 'steel' | 'rose'
}

const FULL_SPRITES: Record<MascotMood, string> = {
  idle: fullIdleUrl,
  happy: fullHappyUrl,
  shy: fullShyUrl,
  sleepy: fullSleepyUrl,
}

const FULL_BODY_SIZE = { width: 164, height: 274 }
const PEEK_BOTTOM_SIZE = { width: 140, height: 104 }
const PEEK_SIDE_SIZE = { width: 104, height: 140 }

const FULL_BUBBLE_H = 78
const PEEK_BOTTOM_BUBBLE_H = 68

const IDLE_TO_SLEEP_MS = 90_000
const HAPPY_HOLD_MS = 3_200
const SHY_HOLD_MS = 2_800
const BUBBLE_HOLD_MS = 4_600
const HOVER_COOLDOWN_MS = 28_000
const PAT_COOLDOWN_MS = 1_800
const POKE_WINDOW_MS = 2_500
const DRAG_THRESHOLD_PX = 5

const PAT_LINES = [
  '唔……摸头的话，会有点开心呢。',
  '好软的节奏～今天也在认真干活呀。',
  '再多摸两下，灵感分给你一点哦。',
  '嗯～小鲸鱼发卡没歪吧？',
] as const

const POKE_LINES = [
  '欸，戳我干嘛呀？我在陪着你呢。',
  '轻一点啦，拖到边缘我可以扒边偷看哦。',
  '小磷在这里呀，随时都可以把我挪开。',
  '挡到东西的话，直接拖我去一边趴着吧～',
] as const

const SHY_LINES = [
  '呜……连着戳太多下会害羞的啦！',
  '停、停一下！再戳我要躲到边上去啦！',
  '呀！不是说了轻一点嘛……',
  '坏心眼……明明知道我躲不开的。',
] as const

const WAKE_LINES = [
  '唔……刚梦到发光的小鲸鱼了。',
  '啊！我没睡着，只是闭目养神！',
  '呼哇～你回来啦，继续一起吧。',
] as const

const PEEK_POP_LINES = [
  '呀！偷看被发现了～小磷出来陪你啦！',
  '被抓到了呢，其实一直在暗中观察哦～',
  '喵呜～扒边等你好久啦。',
  '嘿嘿，想我了吗？',
] as const

const HOVER_LINES = [
  '嗨～今天也要顺顺利利呀。',
  '拖我去窗口边缘试试看？',
  '累了就伸个懒腰活动一下肩膀吧。',
] as const

const TIP_LINES = [
  '小贴士：把我拖到左/右/下边缘，我会变成猫猫探头趴在边上哦。',
  '小贴士：点击顶栏余额数字可以隐藏或显示金额。',
  '小贴士：左侧导航栏可以收窄成图标轨道，腾出更多空间。',
  '小贴士：把图片直接拖到我身上就能换装，支持 GIF 动图！',
  '小贴士：连戳我身体三下会看到害羞小表情哦。',
  '小贴士：久坐记得喝口水，眨眨眼看看远处二十秒。',
] as const

function pickLine(pool: readonly string[], last: string | null): string {
  if (pool.length === 0) return ''
  const first = pool[0] ?? ''
  if (pool.length === 1) return first
  const candidates = last === null ? pool : pool.filter((s) => s !== last)
  const src = candidates.length > 0 ? candidates : pool
  return src[Math.floor(Math.random() * src.length)] ?? first
}

export function MascotOverlay(): React.JSX.Element {
  const [state, setState] = useState<MascotState>({
    visible: true,
    edge: null,
    bubbleBelow: false,
    snapHint: null,
  })
  const [mood, setMood] = useState<MascotMood>('idle')
  const [motion, setMotion] = useState<MotionKind>('none')
  const [bubble, setBubble] = useState<string | null>(null)
  const [custom, setCustom] = useState<CustomMascot | null>(null)
  const [particles, setParticles] = useState<Particle[]>([])
  const [isDragging, setIsDragging] = useState(false)
  const [fileDragging, setFileDragging] = useState(false)

  const charRef = useRef<HTMLDivElement | null>(null)
  const fileInputRef = useRef<HTMLInputElement | null>(null)
  const fileDragDepthRef = useRef(0)

  const sleepTimerRef = useRef<number | null>(null)
  const moodTimerRef = useRef<number | null>(null)
  const bubbleTimerRef = useRef<number | null>(null)
  const motionTimerRef = useRef<number | null>(null)
  const particleTimersRef = useRef<number[]>([])
  const nextParticleIdRef = useRef(1)

  const stateRef = useRef(state)
  const moodRef = useRef(mood)
  const lastLineRef = useRef<string | null>(null)
  const lastHoverAtRef = useRef(0)
  const lastPatAtRef = useRef(0)
  const patMoveRef = useRef<{ lastX: number | null; dist: number }>({ lastX: null, dist: 0 })
  const pokeTimesRef = useRef<number[]>([])
  const pokeTipToggleRef = useRef(false)
  const rafRef = useRef<number | null>(null)

  const dragRef = useRef<{
    active: boolean
    moved: boolean
    pointerId: number
    downX: number
    downY: number
    lastDx: number
    lastDy: number
    zone: 'head' | 'body'
  } | null>(null)

  stateRef.current = state
  moodRef.current = mood

  const clearTimer = (ref: { current: number | null }): void => {
    if (ref.current !== null) {
      window.clearTimeout(ref.current)
      ref.current = null
    }
  }

  const clearAllTimers = useCallback((): void => {
    clearTimer(sleepTimerRef)
    clearTimer(moodTimerRef)
    clearTimer(bubbleTimerRef)
    clearTimer(motionTimerRef)
    for (const id of particleTimersRef.current) window.clearTimeout(id)
    particleTimersRef.current = []
    if (rafRef.current !== null) {
      window.cancelAnimationFrame(rafRef.current)
      rafRef.current = null
    }
  }, [])

  const showBubble = useCallback((text: string, durationMs = BUBBLE_HOLD_MS): void => {
    if (stateRef.current.edge === 'left' || stateRef.current.edge === 'right') return
    lastLineRef.current = text
    setBubble(text)
    clearTimer(bubbleTimerRef)
    bubbleTimerRef.current = window.setTimeout(() => {
      setBubble(null)
      bubbleTimerRef.current = null
    }, durationMs)
  }, [])

  const resetSleepTimer = useCallback((): void => {
    clearTimer(sleepTimerRef)
    if (!stateRef.current.visible || stateRef.current.edge !== null || moodRef.current === 'sleepy') return
    sleepTimerRef.current = window.setTimeout(() => {
      sleepTimerRef.current = null
      clearTimer(moodTimerRef)
      setMood('sleepy')
      moodRef.current = 'sleepy'
      setBubble(null)
    }, IDLE_TO_SLEEP_MS)
  }, [])

  const triggerMotion = useCallback((kind: MotionKind, ms: number): void => {
    clearTimer(motionTimerRef)
    setMotion('none')
    motionTimerRef.current = window.setTimeout(() => {
      setMotion(kind)
      motionTimerRef.current = window.setTimeout(() => {
        setMotion('none')
        motionTimerRef.current = null
      }, ms)
    }, 16)
  }, [])

  const setTempMood = useCallback((next: 'happy' | 'shy', holdMs: number): void => {
    clearTimer(moodTimerRef)
    setMood(next)
    moodRef.current = next
    resetSleepTimer()
    moodTimerRef.current = window.setTimeout(() => {
      setMood('idle')
      moodRef.current = 'idle'
      moodTimerRef.current = null
      resetSleepTimer()
    }, holdMs)
  }, [resetSleepTimer])

  const spawnParticles = useCallback((chars: readonly string[], centerX: number, centerY: number): void => {
    const palette: ReadonlyArray<Particle['color']> = ['amber', 'steel', 'rose']
    const batch: Particle[] = chars.map((char, idx) => ({
      id: nextParticleIdRef.current++,
      char,
      x: centerX + (idx - (chars.length - 1) / 2) * 20 + (Math.random() - 0.5) * 8,
      y: centerY + (Math.random() - 0.5) * 6,
      drift: (Math.random() - 0.5) * 22,
      color: palette[idx % palette.length] ?? 'amber',
    }))
    setParticles((prev) => [...prev.slice(-8), ...batch])
    const ids = new Set(batch.map((p) => p.id))
    const timer = window.setTimeout(() => {
      setParticles((prev) => prev.filter((p) => !ids.has(p.id)))
      particleTimersRef.current = particleTimersRef.current.filter((t) => t !== timer)
    }, 1_100)
    particleTimersRef.current.push(timer)
  }, [])

  // 预加载全部 5 张素材 + 恢复自定义图 + 订阅主进程状态
  useEffect(() => {
    for (const src of [...Object.values(FULL_SPRITES), peekUrl]) {
      const img = new Image()
      img.src = src
    }
    let alive = true
    void loadCustomMascot().then((saved) => {
      if (alive && saved !== null) setCustom(saved)
    })
    void window.dsh['mascot:state']().then((st) => {
      if (alive) setState(st)
    })
    const off = window.dsh.on('mascot:changed', (st) => {
      setState(st)
    })
    return () => {
      alive = false
      off()
      clearAllTimers()
    }
  }, [clearAllTimers])

  // 同步当前角色尺寸 + 气泡扩展区给主进程（紧贴矩形，零鼠标穿透问题）
  useEffect(() => {
    if (isDragging) return
    const edge = state.edge
    if (edge === 'left' || edge === 'right') {
      void window.dsh['mascot:setLayout']({ ...PEEK_SIDE_SIZE, bubbleHeight: 0 })
      return
    }
    if (edge === 'bottom') {
      void window.dsh['mascot:setLayout']({
        ...PEEK_BOTTOM_SIZE,
        bubbleHeight: bubble !== null ? PEEK_BOTTOM_BUBBLE_H : 0,
      })
      return
    }
    void window.dsh['mascot:setLayout']({
      ...FULL_BODY_SIZE,
      bubbleHeight: bubble !== null ? FULL_BUBBLE_H : 0,
    })
  }, [state.edge, bubble, isDragging])

  // 可见性或贴边状态改变时维护闲置打盹计时
  useEffect(() => {
    if (!state.visible || state.edge !== null) {
      clearTimer(sleepTimerRef)
      if (state.edge === 'left' || state.edge === 'right') {
        clearTimer(bubbleTimerRef)
        setBubble(null)
      }
      return
    }
    resetSleepTimer()
  }, [state.visible, state.edge, resetSleepTimer])

  const wakeIfSleeping = useCallback((silent = false): boolean => {
    if (moodRef.current !== 'sleepy') return false
    setMood('idle')
    moodRef.current = 'idle'
    triggerMotion('wake', 460)
    resetSleepTimer()
    if (!silent) showBubble(pickLine(WAKE_LINES, lastLineRef.current))
    return true
  }, [triggerMotion, resetSleepTimer, showBubble])

  const doPat = useCallback((): void => {
    const now = Date.now()
    if (now - lastPatAtRef.current < 420) return
    lastPatAtRef.current = now
    setTempMood('happy', HAPPY_HOLD_MS)
    triggerMotion('pat', 520)
    spawnParticles(['♥', '✦', '♥'], 50, 16)
    showBubble(pickLine(PAT_LINES, lastLineRef.current))
  }, [setTempMood, triggerMotion, spawnParticles, showBubble])

  const handleCharClick = useCallback((zone: 'head' | 'body'): void => {
    const curEdge = stateRef.current.edge
    if (curEdge !== null) {
      // 贴边探头态点击 → 弹回全身并俏皮冒泡
      void window.dsh['mascot:popOut']().then((next) => {
        setState(next)
        stateRef.current = next
        setTempMood('happy', 2_600)
        triggerMotion('wake', 480)
        spawnParticles(['✦', '♥'], 50, 18)
        showBubble(pickLine(PEEK_POP_LINES, lastLineRef.current), 4_200)
      })
      return
    }

    if (zone === 'head') {
      doPat()
      return
    }

    if (wakeIfSleeping(false)) return
    const now = Date.now()
    const recent = pokeTimesRef.current.filter((t) => now - t <= POKE_WINDOW_MS)
    recent.push(now)
    pokeTimesRef.current = recent
    if (recent.length >= 3) {
      pokeTimesRef.current = []
      setTempMood('shy', SHY_HOLD_MS)
      triggerMotion('wiggle', 560)
      spawnParticles(['!', '✦'], 52, 26)
      showBubble(pickLine(SHY_LINES, lastLineRef.current))
      return
    }
    resetSleepTimer()
    triggerMotion('poke', 380)
    spawnParticles(['✦'], 50, 42)
    const showTip = pokeTipToggleRef.current
    pokeTipToggleRef.current = !showTip
    showBubble(pickLine(showTip ? TIP_LINES : POKE_LINES, lastLineRef.current))
  }, [doPat, wakeIfSleeping, setTempMood, triggerMotion, spawnParticles, showBubble, resetSleepTimer])

  const handleStagePointerDown = (ev: React.PointerEvent<HTMLDivElement>): void => {
    if (ev.button !== 0) return
    const target = ev.target as HTMLElement | null
    if (target?.closest('.mo-tools') !== null || target?.closest('.mo-bubble') !== null) return

    const el = charRef.current
    if (el === null) return
    const r = el.getBoundingClientRect()
    const relY = r.height > 0 ? (ev.clientY - r.top) / r.height : 0.5
    const zone: 'head' | 'body' = relY < 0.36 ? 'head' : 'body'

    ev.currentTarget.setPointerCapture(ev.pointerId)
    dragRef.current = {
      active: true,
      moved: false,
      pointerId: ev.pointerId,
      downX: ev.screenX,
      downY: ev.screenY,
      lastDx: 0,
      lastDy: 0,
      zone,
    }
  }

  const handleStagePointerMove = (ev: React.PointerEvent<HTMLDivElement>): void => {
    const d = dragRef.current
    if (d !== null && d.active && d.pointerId === ev.pointerId) {
      const dx = ev.screenX - d.downX
      const dy = ev.screenY - d.downY
      d.lastDx = dx
      d.lastDy = dy

      if (!d.moved) {
        if (Math.hypot(dx, dy) < DRAG_THRESHOLD_PX) return
        d.moved = true
        setIsDragging(true)
        clearTimer(bubbleTimerRef)
        setBubble(null)
        void window.dsh['mascot:dragStart']()
      }

      if (rafRef.current === null) {
        rafRef.current = window.requestAnimationFrame(() => {
          rafRef.current = null
          const cur = dragRef.current
          if (cur === null || !cur.moved) return
          void window.dsh['mascot:dragMove']({ dx: cur.lastDx, dy: cur.lastDy }).then((st) => {
            setState(st)
          })
        })
      }
      return
    }

    // 非拖拽态：轻量视差 + 头部轻抚摸头
    const el = charRef.current
    if (el === null || stateRef.current.edge !== null) return
    const r = el.getBoundingClientRect()
    if (r.width === 0 || r.height === 0) return
    const mx = Math.max(-1, Math.min(1, ((ev.clientX - r.left) / r.width - 0.5) * 2))
    const my = Math.max(-1, Math.min(1, ((ev.clientY - r.top) / r.height - 0.5) * 2))
    el.style.setProperty('--mx', mx.toFixed(3))
    el.style.setProperty('--my', my.toFixed(3))

    const relY = (ev.clientY - r.top) / r.height
    if (ev.buttons === 0 && relY >= 0 && relY < 0.34) {
      const pm = patMoveRef.current
      if (pm.lastX === null) {
        pm.lastX = ev.clientX
      } else {
        const moveDx = Math.abs(ev.clientX - pm.lastX)
        pm.lastX = ev.clientX
        if (moveDx <= 60) {
          pm.dist += moveDx
          if (pm.dist >= 90 && Date.now() - lastPatAtRef.current >= PAT_COOLDOWN_MS) {
            pm.dist = 0
            doPat()
          }
        }
      }
    } else {
      patMoveRef.current = { lastX: null, dist: 0 }
    }
  }

  const finishPointer = (ev: React.PointerEvent<HTMLDivElement>, cancelled: boolean): void => {
    const d = dragRef.current
    if (d === null || d.pointerId !== ev.pointerId) return
    try { ev.currentTarget.releasePointerCapture(ev.pointerId) } catch { /* 指针已释放时忽略 */ }
    dragRef.current = null

    if (d.moved) {
      if (rafRef.current !== null) {
        window.cancelAnimationFrame(rafRef.current)
        rafRef.current = null
      }
      const prevEdge = stateRef.current.edge
      void window.dsh['mascot:dragEnd']({ dx: d.lastDx, dy: d.lastDy }).then((next) => {
        setState(next)
        stateRef.current = next
        setIsDragging(false)
        if (prevEdge !== null && next.edge === null) {
          triggerMotion('wake', 420)
          resetSleepTimer()
        } else if (next.edge === null) {
          resetSleepTimer()
        }
      }).catch(() => {
        setIsDragging(false)
      })
      return
    }

    if (!cancelled) handleCharClick(d.zone)
  }

  const handleStagePointerEnter = (): void => {
    if (stateRef.current.edge !== null) return
    if (moodRef.current === 'sleepy') {
      wakeIfSleeping(false)
      return
    }
    const now = Date.now()
    if (!isDragging && now - lastHoverAtRef.current >= HOVER_COOLDOWN_MS && bubble === null) {
      lastHoverAtRef.current = now
      resetSleepTimer()
      showBubble(pickLine(HOVER_LINES, lastLineRef.current), 3_800)
    }
  }

  const handleStagePointerLeave = (): void => {
    patMoveRef.current = { lastX: null, dist: 0 }
    const el = charRef.current
    if (el !== null) {
      el.style.setProperty('--mx', '0')
      el.style.setProperty('--my', '0')
    }
  }

  const handleSnap = (edge: MascotEdge): void => {
    clearTimer(bubbleTimerRef)
    setBubble(null)
    void window.dsh['mascot:snapToEdge'](edge).then(setState)
  }

  const handleHide = (): void => {
    clearAllTimers()
    setBubble(null)
    void window.dsh['mascot:setVisible'](false).then(setState)
  }

  const applyImageFile = (file: File): void => {
    if (!ALLOWED_IMAGE_TYPES.has(file.type)) {
      showBubble('不支持这种格式哦，请选 PNG / WebP / GIF / JPEG / AVIF。', 4_500)
      return
    }
    if (file.size > MAX_CUSTOM_IMAGE_BYTES) {
      showBubble('图片有点大呢（上限 8 MB），换一张轻一点的吧。', 4_500)
      return
    }
    const reader = new FileReader()
    reader.onload = () => {
      if (typeof reader.result !== 'string') return
      const next: CustomMascot = { dataUrl: reader.result, name: file.name }
      setCustom(next)
      void saveCustomMascot(next)
      setTempMood('happy', HAPPY_HOLD_MS)
      triggerMotion('wake', 440)
      spawnParticles(['✦', '♥', '✦'], 50, 22)
      showBubble('哇～换上新立绘啦！', 4_000)
    }
    reader.readAsDataURL(file)
  }

  const handleFileChange = (ev: React.ChangeEvent<HTMLInputElement>): void => {
    const file = ev.target.files?.[0]
    ev.target.value = ''
    if (file !== undefined) applyImageFile(file)
  }

  const handleRestore = (): void => {
    setCustom(null)
    void clearCustomMascot()
    setTempMood('happy', 2_400)
    triggerMotion('wake', 420)
    showBubble('小磷回来啦～', 3_200)
  }

  const isFileDrag = (ev: React.DragEvent): boolean =>
    Array.from(ev.dataTransfer.types).includes('Files')

  const handleDragEnter = (ev: React.DragEvent<HTMLDivElement>): void => {
    if (!isFileDrag(ev)) return
    ev.preventDefault()
    fileDragDepthRef.current += 1
    setFileDragging(true)
  }

  const handleDragOver = (ev: React.DragEvent<HTMLDivElement>): void => {
    if (!isFileDrag(ev)) return
    ev.preventDefault()
    ev.dataTransfer.dropEffect = 'copy'
  }

  const handleDragLeave = (ev: React.DragEvent<HTMLDivElement>): void => {
    if (!isFileDrag(ev)) return
    ev.preventDefault()
    fileDragDepthRef.current = Math.max(0, fileDragDepthRef.current - 1)
    if (fileDragDepthRef.current === 0) setFileDragging(false)
  }

  const handleDrop = (ev: React.DragEvent<HTMLDivElement>): void => {
    ev.preventDefault()
    fileDragDepthRef.current = 0
    setFileDragging(false)
    const file = ev.dataTransfer.files[0]
    if (file !== undefined) applyImageFile(file)
  }

  const edge = state.edge
  const isPeek = edge !== null
  const isSidePeek = edge === 'left' || edge === 'right'
  const showBubbleEl = bubble !== null && !isSidePeek && !isDragging
  const activeSrc = isPeek
    ? peekUrl
    : custom !== null
      ? custom.dataUrl
      : FULL_SPRITES[mood]

  const rootCls = [
    'mo-root',
    isPeek ? `is-peek edge-${edge}` : 'is-full',
    state.bubbleBelow ? 'bubble-below' : 'bubble-above',
    isDragging ? 'is-dragging' : '',
    state.snapHint !== null ? `snap-${state.snapHint}` : '',
  ].filter(Boolean).join(' ')

  return (
    <div
      className={rootCls}
      onDragEnter={handleDragEnter}
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
    >
      {state.snapHint !== null ? <div className={`mo-snap-hint hint-${state.snapHint}`} aria-hidden /> : null}

      {showBubbleEl ? (
        <div className={`mo-bubble-slot${state.bubbleBelow ? ' below' : ' above'}`}>
          <button
            className="mo-bubble"
            onClick={() => {
              resetSleepTimer()
              showBubble(pickLine(TIP_LINES, lastLineRef.current), 5_000)
            }}
            title="点击换一条小贴士"
          >
            {bubble}
          </button>
        </div>
      ) : null}

      <div
        className={`mo-stage${isPeek ? ` peek-${edge}` : ''}`}
        ref={charRef}
        onPointerDown={handleStagePointerDown}
        onPointerMove={handleStagePointerMove}
        onPointerUp={(ev) => { finishPointer(ev, false) }}
        onPointerCancel={(ev) => { finishPointer(ev, true) }}
        onPointerEnter={handleStagePointerEnter}
        onPointerLeave={handleStagePointerLeave}
      >
        {!isPeek && !isDragging ? (
          <div className="mo-tools">
            <button className="mo-tool-btn" onClick={() => { handleSnap('right') }} title="贴到右侧扒边">
              趴边
            </button>
            <button className="mo-tool-btn" onClick={() => { fileInputRef.current?.click() }} title="更换本地图片（也可直接拖入）">
              换图
            </button>
            {custom !== null ? (
              <button className="mo-tool-btn" onClick={handleRestore} title="恢复默认全身立绘">
                恢复
              </button>
            ) : null}
            <button className="mo-tool-btn" onClick={handleHide} title="暂时隐藏看板娘（可在顶栏重新打开）">
              隐藏
            </button>
          </div>
        ) : null}

        {!isPeek && mood === 'sleepy' ? (
          <div className="mo-zzz" aria-hidden>
            <span className="z1">z</span>
            <span className="z2">z</span>
            <span className="z3">Z</span>
          </div>
        ) : null}

        <div className="mo-particles" aria-hidden>
          {particles.map((p) => (
            <span
              key={p.id}
              className={`mascot-particle p-${p.color}`}
              style={{
                left: `${p.x}%`,
                top: `${p.y}%`,
                ['--dx' as string]: `${p.drift}px`,
              }}
            >
              {p.char}
            </span>
          ))}
        </div>

        <div className={`mo-figure mood-${mood} motion-${motion}${isPeek ? ` peek-fig-${edge}` : ''}`}>
          <img
            className={`mo-img${isPeek ? ` peek-img peek-img-${edge}` : ' full-img'}${!isPeek && custom !== null ? ' custom' : ''}`}
            src={activeSrc}
            alt="小磷"
            draggable={false}
          />
        </div>
      </div>

      <input
        ref={fileInputRef}
        type="file"
        accept="image/png,image/webp,image/gif,image/jpeg,image/avif"
        style={{ display: 'none' }}
        onChange={handleFileChange}
      />

      {fileDragging ? (
        <div className="mo-drop-mask" aria-hidden>
          <span>松手换图</span>
        </div>
      ) : null}
    </div>
  )
}
