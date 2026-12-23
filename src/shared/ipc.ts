/**
 * 主进程 ↔ 渲染层的类型化 IPC 契约 —— 唯一真源。
 *
 * preload 按 `INVOKE_CHANNELS` / `EVENT_CHANNELS` 逐个白名单暴露，
 * **不透传裸 `ipcRenderer.invoke`**：渲染层跑的是我们自己的界面没错，
 * 但它同进程树里还挂着 dsh 的 SPA，透传等于把主进程能力敞开给整个页面。
 */

// ─────────────────────────────────────────────────────────────────────────────
// 通用
// ─────────────────────────────────────────────────────────────────────────────

/** 一次可能失败的操作的统一结果。失败走 ok:false，不抛到渲染层。 */
export type OpResult<T = void> =
  | { ok: true; value: T }
  | { ok: false; error: string; detail?: string }

export interface AppInfo {
  version: string
  platform: NodeJS.Platform
  arch: string
  /** 桌面端自身的日志目录，面板上「打开日志目录」用 */
  logDir: string
  userData: string
}

/** 渲染层上报的内容区矩形，主进程据此摆放承载 dsh SPA 的 WebContentsView。 */
export interface Rect { x: number; y: number; width: number; height: number }

// ─────────────────────────────────────────────────────────────────────────────
// 全局自由悬浮看板娘（顶层透明 WebContentsView）
// ─────────────────────────────────────────────────────────────────────────────

/** 看板娘允许贴边吸附的窗口边缘（顶部是工具栏与红绿灯，不吸附）。 */
export type MascotEdge = 'left' | 'right' | 'bottom'

export interface MascotState {
  visible: boolean
  /** 贴边态所在边；null 表示自由全身悬浮态 */
  edge: MascotEdge | null
  /** 气泡是否应改在角色下方展开（靠窗顶空间不足时） */
  bubbleBelow: boolean
  /** 拖拽进入吸边感应区时的目标边，供渲染层给出发光提示 */
  snapHint: MascotEdge | null
}

export interface MascotLayoutSize {
  /** 角色本体矩形宽高（不含气泡区） */
  width: number
  height: number
  /** 当前需要向上或向下额外扩展的气泡区高度；无气泡传 0 */
  bubbleHeight: number
}

// ─────────────────────────────────────────────────────────────────────────────
// 后端（dsh web 子进程）
// ─────────────────────────────────────────────────────────────────────────────

export type BackendPhase =
  | 'idle'        // 尚未启动
  | 'locating'    // 正在定位 dsh
  | 'starting'    // 已 spawn，等待就绪
  | 'ready'       // HTTP 200，可用
  | 'restarting'
  | 'crashed'     // 异常退出且已放弃自动重启
  | 'failed'      // 启动失败

export interface BackendStatus {
  phase: BackendPhase
  /** 就绪后的 http://127.0.0.1:<port>，未就绪为 null */
  url: string | null
  port: number | null
  /** 正在使用的 dsh 入口路径与版本，用于更新中心比对 */
  dshBin: string | null
  dshVersion: string | null
  /** 从哪来的：内嵌资源 / 环境变量 / PATH / 用户升级目录 */
  dshSource: 'embedded' | 'env' | 'path' | 'userdata' | null
  pid: number | null
  restarts: number
  /** 失败或崩溃时的说明，phase 正常时为 null */
  message: string | null
}

export type LogLevel = 'app' | 'stdout' | 'stderr'

export interface LogLine {
  /** 单调递增序号，渲染层据此去重与增量拉取 */
  seq: number
  ts: number
  level: LogLevel
  text: string
}

// ─────────────────────────────────────────────────────────────────────────────
// 更新中心
// ─────────────────────────────────────────────────────────────────────────────

export interface CliUpdate {
  current: string | null
  latest: string | null
  upgradable: boolean
  /** 检查失败时的原因（网络等），成功为 null */
  error: string | null
  /**
   * 升级是否正在进行。
   *
   * 这个状态必须住在主进程：放在面板组件里的话，切一次 tab 组件重挂载就丢了，
   * 按钮变回可点 —— 再点一次就是第二个 npm 往同一个 prefix 写，两个进程互相踩。
   */
  upgrading: boolean
  /** 升级的最新一行输出。npm 装几分钟不出声，面板会像卡死。 */
  upgradeStep: string | null
  /**
   * 升级会连带覆盖掉的代码级补丁（mod → 被打补丁的包）。
   *
   * 非空时升级需要二次确认：npm 覆盖整棵树，这些补丁一并没；补丁是按当前版本
   * 写的，新版本未必贴得上。贴不上的 mod 会在升级后被自动停用（否则它 import
   * 补丁加进去的导出，后端直接起不来）。
   */
  atRiskPatches: Array<{ plugin: string; package: string }>
}

/**
 * 一个包的来源，决定它能不能、该不该独立升级：
 *   registry —— profile 依赖里从 npm 装的，可独立比对与升级
 *   local    —— file: / link: / git 来源，registry 上查不到
 *   runtime  —— 随 dsh 运行时自带（在 bundles 里但不在 dependencies），
 *               版本跟着 dsh 走，单独升级没有意义
 */
export type PluginSource = 'registry' | 'local' | 'runtime'

export interface PluginUpdate {
  name: string
  profile: string
  source: PluginSource
  current: string | null
  latest: string | null
  upgradable: boolean
  /** 是否在 dsh.profile.bundles 层叠里 */
  inBundles: boolean
  error: string | null
}

export interface SourceRepoUpdate {
  /** 本地仓库路径；不存在时 exists:false，其余字段无意义 */
  path: string
  exists: boolean
  branch: string | null
  behind: number
  ahead: number
  /** 有本地未推提交时为 true —— 决定了我们绝不自动 rebase */
  dirty: boolean
  error: string | null
}

export interface AppUpdate {
  /** 未配置发布渠道时 configured:false，面板显示「未配置」而非报错 */
  configured: boolean
  current: string
  latest: string | null
  status: 'idle' | 'checking' | 'available' | 'downloading' | 'downloaded' | 'error'
  progressPercent: number | null
  error: string | null
}

/**
 * 升级 dsh 运行时时给 npm 的网络参数。
 *
 * 两项都留空就是「照 ~/.npmrc 办」—— 默认行为，也是大多数人该有的行为。
 * 单独开出来是因为日常开发的 npm 配置未必适合拉一棵 300MB 的树。
 */
export interface NpmConfig {
  /** registry 地址；留空 = 用 npm 自己的配置 */
  registry: string
  /** 留空 = 用 npm 自己的配置；`off` = 显式直连；其他 = 代理地址 */
  proxy: string
}

/** 一项外部命令的检测结果。 */
export interface EnvTool {
  id: 'node' | 'npm' | 'git' | 'patch'
  label: string
  /** 这项用来干什么 —— 缺了到底影响什么，得说清楚 */
  purpose: string
  path: string | null
  version: string | null
  ok: boolean
  /** Krill 能不能代装 */
  fixable: boolean
  /** 缺失时怎么办；正常时可能有补充说明 */
  hint: string | null
}

export interface EnvReport {
  platform: string
  arch: string
  tools: EnvTool[]
  /** 真正挡路的那些（缺了会让功能直接失败，而不是少一项） */
  blocking: string[]
}

/** 一个模型在某个范围内的 token 用量。数字全部来自 provider 响应，精确。 */
export interface ModelUsage {
  model: string
  /**
   * 供应商路由名。必须显示 —— 会话里可能混用不同供应商（实测有 `opencode-go/hy3`
   * 和 `deepseek-official/deepseek-v4-pro` 出现在同一批会话里），而余额只反映
   * DeepSeek 那一家。不标出来会让人把别家的 token 也算进 DeepSeek 的账。
   */
  provider: string
  /**
   * 是不是 DeepSeek 官方路由。
   *
   * 必须按 provider 判，不能看模型名 —— 实测本机会话里 `deepseek-v4-flash` 和
   * `deepseek-v4-pro` 在 `deepseek-official` 和 `opencode-go` 两个供应商下都出现过。
   * 只有官方那条走的是 DeepSeek 账户余额，别家的 token 与那个余额毫无关系。
   */
  official: boolean
  /** 有多少次带用量的请求 */
  calls: number
  /** 已减掉缓存命中部分 —— DeepSeek 的 prompt_tokens 是含缓存的，dsh 做了扣减 */
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  reasoningTokens: number
}

export interface SessionUsage {
  id: string
  /** 会话所属工作目录（编码过的目录名） */
  workspace: string
  updatedAt: number
  firstEventAt: number | null
  lastEventAt: number | null
  models: ModelUsage[]
  totals: ModelUsage
}

/**
 * 账户余额。
 *
 * DeepSeek 只有这一个和钱有关的端点，**没有花费查询接口** —— 花费只能靠两次
 * 余额相减，见 usage/balance.ts 上的说明。
 */
export interface BalanceInfo {
  available: boolean
  currency: string
  total: number
  granted: number
  toppedUp: number
  /** 查询时刻，用于算差值 */
  at: number
}

/**
 * 一个会话的计费状态。
 *
 * 每个会话记住自己「第一次被看到时的余额」，之后的差值就是这个会话开着的期间
 * 账户少掉的钱。
 *
 * **它不是精确的会话成本**：余额是账户级的，同一时间另一个会话、桥接任务、
 * 或者别的工具在用同一个账号，花的钱都会算进来。当作「这段时间账户少了多少」
 * 看才对。界面上要把这句说清楚，不能让它看着像一笔账。
 */
export interface SessionBilling {
  sessionId: string
  currency: string
  /** 首次看到这个会话时的余额 */
  openingBalance: number
  /** 最近一次查到的余额 */
  latestBalance: number
  /** openingBalance - latestBalance；为正表示这期间账户少了这么多 */
  spent: number
  openedAt: number
  updatedAt: number
}

export interface UsageReport {
  current: SessionUsage | null
  recent: SessionUsage[]
  balance: BalanceInfo | null
  /** 当前会话的计费状态；没查过余额、或当前会话没走官方路由时为 null */
  billing: SessionBilling | null
  /** 记着计费状态的会话数 —— 界面用不到，排查「清理有没有生效」时有用 */
  trackedSessions: number
  /** 没配 DeepSeek 凭据时为 false，界面据此说明为什么没有余额 */
  hasApiKey: boolean
  /**
   * 当前会话有没有用过 DeepSeek 官方路由。
   *
   * 为 false 时不显示计费面板 —— 这次会话一分钱也没走 DeepSeek 账户，
   * 摆个余额在那儿只会让人以为两者相关。
   */
  usesOfficial: boolean
  /** 只统计官方路由的合计；没用过官方模型时为 null */
  officialTotals: ModelUsage | null
  error: string | null
}

/** 识图配置，落在 dsh 的 `~/.dsh/settings.yaml` 的 `vision:` 段。 */
export interface VisionConfig {
  enabled: boolean
  /** 目前只有 `ollama-vision` 一条通道 */
  provider: string
  /** Ollama 里的模型名，例如 `qwen3.8:27b-q6` */
  model: string
}

export interface VisionModel {
  name: string
  /** Ollama 上报的 capabilities 里有没有 vision —— 没有的选了也用不了 */
  vision: boolean
}

export interface VisionState {
  config: VisionConfig
  ollamaRunning: boolean
  models: VisionModel[]
  /** 配了一个本机没有的模型 —— 404 就是这么来的 */
  modelMissing: boolean
  /** 配的模型存在但不支持识图 */
  modelNotVision: boolean
}

// ─────────────────────────────────────────────────────────────────────────────
// 模型目录
// ─────────────────────────────────────────────────────────────────────────────

/** dsh 从 pi-ai 接出来的三种线协议。 */
export type CatalogApi = 'anthropic-messages' | 'openai-completions' | 'openai-responses'

/**
 * 一个「供应商线上有、已装目录里没有」的模型。
 *
 * 除 id 外的每一项都是**推来的**，不是官方目录记的。所以界面必须让人看见
 * 每一条的来源，并且能逐个勾选 —— 推错了协议的模型不是少个功能，是发一次请求
 * 报一次错。
 */
export interface CatalogCandidate {
  id: string
  name: string
  api: CatalogApi
  /**
   * 协议是怎么定的：
   *   models-dev —— 按 models.dev 记的 SDK 包名推（拿 pi-ai 对了一遍，19 个里对 15 个）
   *   route      —— 沿用它已经被写进的那条路线
   *   family     —— 自定义路线上按模型名族推（`claude-*` → Anthropic），网关级 SDK 名太笼统时用
   *   fallback   —— models.dev 上也没有这个模型，按网关通用入口当 Chat Completions
   */
  apiSource: 'models-dev' | 'route' | 'fallback' | 'family'
  contextWindow: number
  maxTokens: number
  input: Array<'text' | 'image'>
  /** 思考档位 → 线上写法；没有可选档位时为 null */
  reasoningEfforts: Record<string, string | null> | null
  /**
   * models.dev 说它会推理，却没给出任何可选档位。
   *
   * 这种模型补进来之后会被 dsh 当成不推理的 —— 打开推理的唯一字段
   * (`reasoningEfforts`) 要求至少一个 off 以外的档位，而我们没有档位可填。
   * 模型该怎么想还是怎么想，只是选择器上不会有思考档位可调。
   */
  reasonsWithoutLevels: boolean
  /** 从同协议的兄弟条目抄来的 compat 开关 */
  compat: Record<string, string | boolean>
  /** models.dev 上有没有这条记录 —— 没有的话容量数字全是兜底值 */
  described: boolean
  /**
   * 实测结果 —— 按 dsh 的真实用法（带工具定义）向供应商打过一发。
   *
   *   ok          能用
   *   no-tools    能聊，但带工具就失败。dsh 每次调用都带工具，所以等于不能用
   *   unavailable 供应商列了它，实际调不通（上游 Unsupported model、preview 期不可用…）
   *   forbidden   账号没权限，通常要去供应商后台开通
   *   unknown     探测本身没打通，别据此下结论
   *
   * 这一项不能省：`GET /models` 列的是网关知道的型号，不是你现在跑得通的型号。
   * 实测 opencode-go 线上 29 个里有 5 个用不了。
   */
  probe: 'ok' | 'no-tools' | 'unavailable' | 'forbidden' | 'unknown'
  /** 供应商自己的说法，原样截断；没有则为 null */
  probeDetail: string | null
}

/**
 * 穿梭框里一个**已经存在**的模型 —— 目录自带的，或已经被补进配置的。
 *
 * 只带 id / 名字 / 协议：目录自带那些的完整元数据本来就在 pi-ai 里、
 * 补进去那些的留在 `settings.yaml` 里，两边都已是既成事实，
 * 再解析一层只是给已经落地的东西重算一次。要推断的细节在 {@link CatalogCandidate}。
 */
export interface CatalogModelRef {
  id: string
  name: string
  api: CatalogApi
  /**
   * 实测结果，含义同 {@link CatalogCandidate.probe}；`null` = 没测过。
   *
   * **目录自带的不测**：那份目录是 pi-ai 筛过的（它只收支持 tool calling 的模型），
   * 而每发探测都要算进供应商限额，为别人已经筛过的东西再烧一遍额度不划算。
   * **已经补进配置的要测**：那些是我们担保放进去的，出了事得能指出是哪一个。
   */
  probe: 'ok' | 'no-tools' | 'unavailable' | 'forbidden' | 'unknown' | null
  probeDetail: string | null
}

/** 一条已配置的供应商路线的目录状态。 */
export interface CatalogRoute {
  id: string
  displayName: string
  /** 配了 key 才去刷；没配的话列出来也选不了 */
  hasKey: boolean
  apiKeyEnv: string | null
  /**
   * 这条路线在 pi-ai 内置目录里有没有对应的供应商。
   *
   * 为 false 是**正常状态**，不是失败：那是用户自己声明的路线（本机 Ollama 之类），
   * 模型本来就全写在配置里，没有「目录落后」这回事。摘要里必须和「查失败」分开说 ——
   * 都写成「未查成」的话，用户会去排查一个根本不存在的故障。
   */
  inCatalog: boolean
  /** 已装 pi-ai 目录里这条路线自带的模型 */
  catalog: CatalogModelRef[]
  /**
   * 其中当前真正在服务的。
   *
   * 原路线没写 `models:` 时等于 {@link catalog} 全部 —— 那也是**唯一**能跟随
   * 目录更新的状态。一旦写了清单，这条路线就钉死在清单上了。
   */
  catalogKept: string[]
  /**
   * 原路线写了 `modelOverrides`。
   *
   * 它与 `models` 互斥，所以有它就没法去掉目录里的模型 —— 界面得直说，
   * 不能等写下去被 dsh 拒了才让人发现。
   */
  hasModelOverrides: boolean
  /** 已装 pi-ai 目录里收了几个 */
  installedCount: number
  /** 供应商线上现在有几个 */
  liveCount: number
  /** 已经被补进配置的那些（目录外） */
  declared: CatalogModelRef[]
  candidates: CatalogCandidate[]
  /** 这条路线没查成的原因；正常为 null */
  error: string | null
}

export interface CatalogReport {
  checkedAt: number | null
  checking: boolean
  /** 定位到 dsh 在用的那份 pi-ai 了吗 */
  available: boolean
  /** 已装 pi-ai 版本 —— 用来解释「为什么会缺」 */
  piAiVersion: string | null
  routes: CatalogRoute[]
  error: string | null
}

export interface UpdateReport {
  checkedAt: number | null
  checking: boolean
  cli: CliUpdate
  plugins: PluginUpdate[]
  sourceRepo: SourceRepoUpdate
  app: AppUpdate
}

// ─────────────────────────────────────────────────────────────────────────────
// 插件
// ─────────────────────────────────────────────────────────────────────────────

/** 一个包当前所处的安装通道。两条通道对同一个包互斥 —— 同时存在会造重复 loader id。 */
export type PluginChannel = 'official' | 'injected' | 'both' | 'none'

/**
 * 一处代码级补丁的状态。
 *
 * 有些插件光靠挂载做不到，需要改宿主自己的代码（识图就是例子）。
 * 这类插件必须在面板上**显式标出来** —— 用户有权知道装一个插件会改动
 * 宿主的哪些包。
 */
export interface CorePatchInfo {
  package: string
  /** 作者针对哪个版本写的 —— 仅供展示与判断陈旧度，不是门禁 */
  authoredFor: string
  /** 作者声明的适用范围 */
  appliesTo: string
  /** 实际装的版本 */
  installedVersion: string | null
  /** 装的正是作者写补丁时那个版本 */
  exactMatch: boolean
  /** 落在作者声明的适用范围内 */
  inRange: boolean
  /** 补丁当前是否已应用在运行时上（靠回读探针判断，不靠记账） */
  applied: boolean
  reason: string | null
}

export interface PluginEntry {
  name: string
  version: string | null
  description: string | null
  profile: string
  channel: PluginChannel
  /** 声明了 dsh.bundle.patch，即会加入 profile 的层叠 */
  isBundle: boolean
  /** 声明了 dsh.client，即带浏览器半边 UI */
  hasClient: boolean
  /** 带 client 却没构建出 lib/client.js —— 装上也不会有 UI，要显式提示 */
  clientBundleMissing: boolean
  /** 注入器报告的运行时活跃状态；拿不到为 null（不等于 false） */
  active: boolean | null
  /** 已标记卸载、等待重启生效 */
  pendingRemoval: boolean
  /** patch 里被 disabled */
  disabled: boolean
  /** 本地目录（桌面端自管的插件解压目录） */
  dir: string | null
  /** 该插件携带的代码级补丁；空数组表示它只做挂载、不碰宿主代码 */
  corePatches: CorePatchInfo[]
}

export interface PluginsState {
  /** 注入器在不在。不在则热更新通道不可用，只能走官方装配 + 重启 */
  injectorAvailable: boolean
  /** 有条目被标记卸载/禁用，等待重启 */
  restartRequired: boolean
  entries: PluginEntry[]
  /** cordis.patch.yml 体检结果 */
  patchHealth: PatchHealth
}

export interface PatchHealth {
  profile: string
  path: string
  /** 重复的 loader entry id —— 会让 dsh 启动即崩，最高优先级 */
  duplicateIds: string[]
  /** 指向已不存在的包的 disabled 条目 */
  orphanDisabled: string[]
  /** YAML 解析失败（例如出现两个顶层值） */
  parseError: string | null
}

/** 安装后的识别闭环：文件落盘不等于 dsh 认到了，逐步验并如实报卡在哪。 */
export interface RecognitionStep {
  step: 'resolvable' | 'injector-active' | 'inventory-active' | 'capability'
  label: string
  ok: boolean
  /** 未执行（例如上一步就断了，或该步不适用） */
  skipped: boolean
  detail: string | null
}

export interface InstallOutcome {
  name: string | null
  channel: PluginChannel
  steps: RecognitionStep[]
  /** 全链路通过 */
  recognized: boolean
}

// ─────────────────────────────────────────────────────────────────────────────
// 插件检索
// ─────────────────────────────────────────────────────────────────────────────

/**
 * 一条可以拿来问话的供应商路线。
 *
 * 和 {@link CatalogRoute} 不是一回事：那边关心「目录里缺哪些模型」，
 * 这边只关心「能不能往它发一次 chat completions」—— 所以要 baseUrl 推得出来、
 * 模型列得出来，缺 key 的也列（本机 Ollama 那种路线本来就不要票，
 * 有 key 才带票，没有就匿名发）。
 */
export interface DiscoverRoute {
  id: string
  displayName: string
  hasKey: boolean
  /** 可选模型 id：配置里写死的 + 已装目录里那条路线自带的 */
  models: string[]
}

/** 模型在一次检索里给出的一个插件。全部字段都出自模型，**没有一项被核实过**。 */
export interface DiscoverHit {
  /** 包名。模型可能编造 —— 界面必须让人能核对而不是直接装 */
  name: string
  summary: string
  /** 建议的安装 spec（通常就是包名）；模型没给为 null */
  install: string | null
  homepage: string | null
  /** 模型自报的把握。low 的那些多半是它拼出来的名字 */
  confidence: 'high' | 'medium' | 'low'
  note: string | null
}

/** 一次检索的存档。落在桌面端自己的 userData 里，不进 ~/.dsh。 */
export interface DiscoverRecord {
  id: string
  ts: number
  query: string
  routeId: string
  model: string
  hits: DiscoverHit[]
  /**
   * 模型回的原文。
   *
   * 一直留着：结构化解析是按约定的 JSON 抠的，模型不按约定回时 {@link hits}
   * 会是空的，那时原文是**唯一**还能看的东西 —— 也是「复制」真正复制的内容。
   */
  raw: string
  /** 这条检索失败的原因（网络、鉴权、模型拒答）；正常为 null */
  error: string | null
}

export interface DiscoverState {
  routes: DiscoverRoute[]
  /** 本地已保存的检索，新的在前 */
  records: DiscoverRecord[]
  searching: boolean
  /** 存档文件路径，面板上要显示「存在哪儿」 */
  storePath: string
  error: string | null
}

// ─────────────────────────────────────────────────────────────────────────────
// 对外桥接接口
// ─────────────────────────────────────────────────────────────────────────────

/**
 * 桥接配置 —— 刻意只有一个开关。
 *
 * 端口、超时、并发、目录范围都用固定默认值，不做成用户可调项：
 * 这个接口的定位是「直接用 app 正在用的那套」，多一个旋钮就多一处
 * 要解释、要出错的地方。token 自动生成并嵌进接入命令，用户不用看见。
 */
export interface BridgeConfig {
  enabled: boolean
  /**
   * 监听端口。`0` = 随机。
   *
   * 默认给一个固定端口，因为主要用法是直接 curl —— 端口每次都变的话，
   * 每次调用前都得先去查一遍，HTTP 这条路就没有「直接调」的意义了。
   */
  port: number
  /**
   * 是否强制 Bearer token。
   *
   * 默认关。服务只绑回环，本机调用不必带票。
   *
   * 关掉它并非没有代价：这个端点等于在本机执行任意任务（dsh 会读文件、跑 bash、
   * 改代码）。真正的风险不是外网 —— 绑回环已经挡住了 —— 而是**本机的浏览器页面**，
   * 网页可以往 127.0.0.1 发 POST。所以即使不要 token，服务端仍然强制
   * `Content-Type: application/json`（触发 CORS 预检，浏览器发不出来）并拒绝
   * 任何带 `Origin` 头的请求（curl 和 CLI 都不带）。需要更强的隔离就把这项打开。
   */
  requireToken: boolean
  /**
   * 一次任务的超时上限（毫秒）。
   *
   * 默认 900 秒。原来是 300 秒 —— 实测一次真实的代码审查任务跑了 434 秒才出结果，
   * 另一次 843 字符的任务正好卡在 300 秒被掐掉。对着一个真实仓库读文件、跑 git、
   * 多轮工具调用，五分钟根本不够。
   */
  timeoutMs: number
}

export interface BridgeStatus {
  running: boolean
  port: number | null
  /** 当前 token，面板可查看与轮换 */
  token: string
  inflight: number
  totalServed: number
  lastError: string | null
  /** 给 Claude Code 的接入命令，面板一键复制 */
  mcpCommand: string
  /** 当前在用的模型描述 —— 取自聊天用的 web profile，桥接任务跟着它走，调用方无需指定 */
  model: string
  /** 固定不变的运行参数，仅供面板只读展示 */
  limits: { timeoutMs: number; maxConcurrent: number }
}

// ─────────────────────────────────────────────────────────────────────────────
// 通道定义
// ─────────────────────────────────────────────────────────────────────────────

/** 请求/响应型通道：渲染层 invoke，主进程 handle。 */
export interface InvokeMap {
  'app:info': () => AppInfo
  'app:openLogDir': () => OpResult
  'app:openExternal': (url: string) => OpResult

  'view:setBounds': (rect: Rect) => void
  'view:setVisible': (visible: boolean) => void
  'view:reload': () => void

  'mascot:state': () => MascotState
  'mascot:setVisible': (visible: boolean) => MascotState
  'mascot:setLayout': (size: MascotLayoutSize) => MascotState
  'mascot:dragStart': () => void
  'mascot:dragMove': (args: { dx: number; dy: number }) => MascotState
  'mascot:dragEnd': (args: { dx: number; dy: number }) => MascotState
  'mascot:popOut': () => MascotState
  'mascot:snapToEdge': (edge: MascotEdge) => MascotState

  'backend:status': () => BackendStatus
  'backend:restart': () => OpResult
  'backend:stop': () => OpResult

  'log:tail': (limit: number) => LogLine[]

  'update:state': () => UpdateReport
  'update:check': () => OpResult<UpdateReport>
  'update:upgradeCli': (args: { confirm: boolean }) => OpResult<string>
  'vision:state': () => VisionState
  'vision:setConfig': (next: VisionConfig) => OpResult<VisionState>
  'catalog:state': () => CatalogReport
  'catalog:refresh': (args: { force: boolean }) => OpResult<CatalogReport>
  'catalog:apply': (args: { routeId: string; modelIds: string[] }) => OpResult<number>
  'catalog:clear': (args: { routeId: string }) => OpResult<number>
  'usage:state': () => UsageReport
  'usage:refresh': () => OpResult<UsageReport>
  'env:check': () => EnvReport
  'env:installNode': () => OpResult<string>
  'env:removeNode': () => OpResult
  'update:npmConfig': () => NpmConfig
  'update:setNpmConfig': (patch: Partial<NpmConfig>) => OpResult<NpmConfig>
  'update:pullSourceRepo': () => OpResult<string>
  'update:appDownload': () => OpResult
  'update:appInstall': () => OpResult

  'plugins:state': () => PluginsState
  'plugins:refresh': () => OpResult<PluginsState>
  'plugins:install': (args: { spec: string; channel: 'injected' | 'official' }) => OpResult<InstallOutcome>
  'plugins:uninstall': (args: { name: string; profile?: string }) => OpResult<string>
  'plugins:setDisabled': (args: { name: string; disabled: boolean; profile?: string }) => OpResult<string>
  'plugins:patchDoctor': (args: { fix: boolean }) => OpResult<PatchHealth>

  'discover:state': () => DiscoverState
  'discover:reload': () => OpResult<DiscoverState>
  'discover:search': (args: { routeId: string; model: string; query: string }) => OpResult<DiscoverRecord>
  'discover:remove': (args: { id: string }) => OpResult<DiscoverState>
  'discover:openStore': () => OpResult


  'bridge:status': () => BridgeStatus
  'bridge:config': () => BridgeConfig
  'bridge:setConfig': (patch: Partial<BridgeConfig>) => OpResult<BridgeConfig>
  'bridge:rotateToken': () => OpResult<string>
}

/** 主进程主动推给渲染层的事件。 */
export interface EventMap {
  'backend:changed': BackendStatus
  'log:line': LogLine
  'update:changed': UpdateReport
  'plugins:changed': PluginsState
  'bridge:changed': BridgeStatus
  'catalog:changed': CatalogReport
  'discover:changed': DiscoverState
  /** 会话切换、或当前会话有新消息落盘时推送 */
  'usage:changed': UsageReport
  /** 看板娘可见性、贴边状态或吸附提示变更 */
  'mascot:changed': MascotState
  /** 主进程要求渲染层切到某个面板（托盘菜单点击等） */
  'nav:goto': { panel: string }
}

export const INVOKE_CHANNELS = [
  'app:info', 'app:openLogDir', 'app:openExternal',
  'view:setBounds', 'view:setVisible', 'view:reload',
  'mascot:state', 'mascot:setVisible', 'mascot:setLayout',
  'mascot:dragStart', 'mascot:dragMove', 'mascot:dragEnd',
  'mascot:popOut', 'mascot:snapToEdge',
  'backend:status', 'backend:restart', 'backend:stop',
  'log:tail',
  'update:state', 'update:check', 'update:upgradeCli', 'update:pullSourceRepo',
  'update:npmConfig', 'update:setNpmConfig',
  'env:check', 'env:installNode', 'env:removeNode',
  'usage:state', 'usage:refresh',
  'catalog:state', 'catalog:refresh', 'catalog:apply', 'catalog:clear',
  'vision:state', 'vision:setConfig',
  'update:appDownload', 'update:appInstall',
  'plugins:state', 'plugins:refresh', 'plugins:install', 'plugins:uninstall',
  'plugins:setDisabled', 'plugins:patchDoctor',
  'discover:state', 'discover:reload', 'discover:search', 'discover:remove', 'discover:openStore',
  'bridge:status', 'bridge:config', 'bridge:setConfig', 'bridge:rotateToken',
] as const satisfies ReadonlyArray<keyof InvokeMap>

export const EVENT_CHANNELS = [
  'backend:changed', 'log:line', 'update:changed',
  'plugins:changed', 'bridge:changed', 'nav:goto', 'usage:changed', 'catalog:changed',
  'discover:changed', 'mascot:changed',
] as const satisfies ReadonlyArray<keyof EventMap>

/** preload 在 window.dsh 上暴露的形状。 */
export type DshBridgeApi = {
  [K in keyof InvokeMap]: (...args: Parameters<InvokeMap[K]>) => Promise<ReturnType<InvokeMap[K]>>
} & {
  on<K extends keyof EventMap>(channel: K, listener: (payload: EventMap[K]) => void): () => void
}
