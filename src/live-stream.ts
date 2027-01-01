/**
 * dsh-live-token-stats 的实时主机→客户端流。
 *
 * 官方会话事件投影管线被刻意设计为「结算式」：数值是对已提交 `SessionEvent` 的纯折叠，从日志重放而来，没有开放的缝隙能把外部计算且墙钟实时的数据推进去，浏览器投影位置只接受折叠驱动的 key。
 * 实时 token 吞吐本质是在途、墙钟量，不是可重放的折叠。
 *
 * 于是本模块打开自己的纯插件通道，不改 DSH 源码，因此可在任何环境安装分发：
 *
 *   host：  `ctx.on('llm/stream', ...)` 拦截原始逐块 adapter 流，正是官方不变量包装的同一条瀑布流。对每个 text / reasoning / tool-call 参数片段，按会话 `options.sessionId` 累计一个滑动窗口 token 速率。
 *   host：  经 `mountRpcChannel` 自注册 `/dsh-live-token-stats` 前缀路由，提供每个会话最新的实时快照。
 *   client：每秒轮询该 RPC 端点数次并渲染。
 *
 * 这是可分发插件能达到的「基线式近实时」：RPC 拉取限速在约 4/s。
 * 无需注册帧类型，无需运行时补丁。
 *
 * @module dsh-live-token-stats/live-stream
 */

import { appendFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
// 副作用类型导入：从 connection 包的主机入口引入主机 `ctx.connection` 即 HostConnectionHandle 的声明合并。
import '@deepseek-ai/dsh-client-connection'
import type { RpcChannelHandler } from './rpc-channel.ts'
import { transportError } from '@deepseek-ai/dsh-client-connection'
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'
import { estimateTextTokens, type EstimatorSpec } from './estimator.ts'
import { DsmlToolCallFormatter } from './tokenizer/dsml.ts'
import {
  EMPTY_INCREMENTAL,
  incrementalFeed,
  incrementalTotal,
  type IncrementalState,
} from './tokenizer/incremental.ts'
import { EMPTY_UNESCAPE, unescapeFeed, type UnescapeState } from './tokenizer/unescape.ts'
import { mountRpcChannel } from './rpc-channel.ts'
import type { SessionEvent, SessionId } from '@deepseek-ai/dsh-session'
import type { SessionPersistence } from '@deepseek-ai/dsh-session-persistence'
import {
  deltaText,
  estimateAssistantMessage,
  findLastAssistantMessage,
  isDeltaChunk,
  setCompactStreamDebug,
  toolNameTokenCount,
  type SettledEstimate,
} from './settle.ts'

/**
 * 停顿判定阈值毫秒。
 * 相邻 delta 样本间隔达到该值才算「停顿/卡住」并计入累计停顿 stallMs，低于阈值的毫秒级批处理间隙视为正常推流节奏。
 */
const STALL_GRACE_MS = 300

// --- 诊断日志，临时插桩：定位「估算 vs 官方 usage 偏差不为 0」，验证后移除 ---

/**
 * 诊断日志落盘位置：~/.dsh/dsh-live-token-stats-debug.jsonl。
 * 每行一个 JSON 记录，即一次 llm/stream 流一行，字段见 {@link StreamDebugLog}。
 * 仅落盘，不向控制台输出以避开每流一行刷屏，写入失败仍上报控制台。
 */
const DEBUG_LOG_PATH = join(homedir(), '.dsh', 'dsh-live-token-stats-debug.jsonl')

/** 写一行诊断日志。日志 IO 绝不能影响主流程；异常必须留痕以便定位。 */
function debugLog(record: Record<string, unknown>): void {
  let line: string
  try {
    line = JSON.stringify(record)
  } catch (err) {
    console.error('[dsh-live-token-stats] 诊断日志序列化失败，已忽略:', err)
    return
  }
  try {
    appendFileSync(DEBUG_LOG_PATH, `${line}\n`)
  } catch (err) {
    console.error('[dsh-live-token-stats] 诊断日志写入失败，已忽略:', err)
  }
}

/** 一次 llm/stream 流的诊断统计，拦截器内自维护，独立于 tracker 的速率口径。 */
interface StreamDebugStats {
  /** 该会话内第几次流，工具循环会触发多次。 */
  seq: number
  /** GenerateOptions.model，可能缺省。 */
  model: string | undefined
  /** 三类 delta 的字符数，同投影 deltaText 口径。 */
  chars: { text: number; reasoning: number; tool: number }
  /** 本流的 BPE 增量切分状态，连续中文时 total 差分才有意义。 */
  inc: IncrementalState
  /** 本流的 tool-call 反转义悬空尾部，与 tracker 和投影同口径。 */
  esc: UnescapeState
  /** 本流第一次出现 usage chunk 时的 BPE 累计，流内无 usage 时为 null。 */
  bpeAtUsage: number | null
  /** 流内最后一个 usage.outputTokens，流内无 usage 时为 null。 */
  usageOutput: number | null
  /** 官方 usage 拆分的推理 token 数，provider 未报告时为 null。 */
  usageReasoning: number | null
  /** 本流每个工具调用的 name/id/参数累计字符，用于回归消息外壳结构费用。 */
  tools: { name: string | null; id: string | null; argsChars: number }[]
  /** 块 index 到 tools 数组下标的映射，运行时态不落日志。 */
  toolByIdx: Map<number, number>
  /** 本流逐 delta 完整序列，含内容与每帧 ISO 时间，供离线对照官方计费口径。 */
  frames: { t: string; ty: string; i: number; n?: string; id?: string; c: string }[]
}

/** 一个会话的滑动窗口速率单元。 */
interface RateCell {
  /** 窗口内的 token 样本，按到达时刻排序，超窗样本由 snapshot 滑出。 */
  samples: { time: number; tokens: number }[]
  /** 最后一次折叠某个 delta 的墙钟毫秒，仅供客户端衰减提示。 */
  updatedAt: number
  /** 本 step 起点，即拦截器记录到 llm/stream 事件的时刻，约等于请求发出时刻。 */
  stepStartAt: number
  /** 累计停顿毫秒，相邻 delta 间隔达 STALL_GRACE_MS 的段落之和。 */
  stallMs: number
  /** 最近一次有 token 样本的时刻，0 表示本 step 尚无样本，用于算进行中的停顿。 */
  lastSampleAt: number
  /** 本会话当前存活的 llm/stream 数；0 表示无流在生成，此时冻结停顿并令 generating 为 false。 */
  activeStreams: number
  /** 该会话的 BPE 增量切分状态，reasoning、`</think>`、正文与 DSML 还原文本共用同一条流。 */
  inc: IncrementalState
  /** bpe 模式下 tool-call 的流式 DSML 纯文本还原器，与整段结算同口径。 */
  dsml: DsmlToolCallFormatter
  /** bpe 模式下本 step 是否已收到过非空 reasoning-delta。 */
  seenReasoning: boolean
  /** bpe 模式下思考结束符 `</think>` 是否已喂入 cell.inc，本 step 至多一次。 */
  thinkClosed: boolean
  /** density 模式下 tool-call 参数反转义的悬空尾部。 */
  esc: UnescapeState
  /** density 模式下已计入 name token 的工具调用 id，同一调用跨帧只计一次。 */
  nameCountedIds: Set<string>
  /** 本 step 累计估算输出 token，含已滑出窗口的样本，因此与 samples 不同步。 */
  totalTokens: number
  /** 官方 usage 上报的输出 token；存在时优先于估算。 */
  usageOutputTokens?: number
  /** 本 step 首个 token 样本的墙钟毫秒，0 表示尚无样本。 */
  firstSampleAt: number
}

/** 提供给客户端、针对某个会话的实时快照。 */
export interface LiveTokenSnapshot {
  /**
   * 实时速度 tok/s：窗口内累计 token 除以跨度。
   * 跨度取自 step 开始流逝时间与窗口定值的较小值，即刚开始时含首字延迟随窗口滑动爬升，首字延迟摊完且流逝超过窗口后固定为窗口定值。
   * 超窗无样本则无值。
   */
  tokensPerSecond?: number
  /** 最新折叠样本的墙钟 epoch 毫秒，客户端从这里开始衰减。 */
  updatedAt: number
  /** 累计停顿毫秒，含生成中正在进行的当前停顿，间隔达 STALL_GRACE_MS 才计；流结束后冻结，不再累加工具执行等非生成时间。 */
  stallMs: number
  /** 距上一次 delta 样本的毫秒数，0 表示刚有数据，用于观察当前卡了多久。 */
  sinceLastMs: number
  /** 该 step 的模型生成是否仍在进行；流结束后为 false，客户端据此切到空闲态而非继续显示生成中。 */
  generating: boolean
  /** 本 step 累计输出 token：官方 usage 已到则用实际值，否则为估算。 */
  outputTokens?: number
  /** outputTokens 是否为官方 usage 实际值。 */
  exact?: boolean
  /** 首 token 相对 step 起点的延迟毫秒，尚未出首字时缺省。 */
  firstTokenDelayMs?: number
  /** 本 step 已流逝毫秒。 */
  elapsedMs?: number
  /** 本 step 全程平均速度 tok/s，含首字延迟与停顿。 */
  avgTokensPerSecond?: number
  /** 最近一次结算步骤的本地整段估算与官方 usage，由 host 按需计算并缓存。 */
  settledEstimate?: SettledEstimate
}

const INITIAL_RATE_CELL = (): RateCell => ({
  samples: [],
  updatedAt: 0,
  stepStartAt: 0,
  stallMs: 0,
  lastSampleAt: 0,
  activeStreams: 0,
  inc: { ...EMPTY_INCREMENTAL },
  dsml: new DsmlToolCallFormatter(),
  seenReasoning: false,
  thinkClosed: false,
  esc: { ...EMPTY_UNESCAPE },
  nameCountedIds: new Set<string>(),
  totalTokens: 0,
  firstSampleAt: 0,
})

/**
 * 实时的每会话 token 速率追踪器。
 * 单线程即单一主机进程，`llm/stream` 按请求串行，因此映射无需加锁。
 */
export class LiveTokenRateTracker {
  private readonly cells = new Map<string, RateCell>()

  constructor(private readonly spec: Readonly<EstimatorSpec>) {}

  /** 把一个 adapter chunk 折叠进其会话的速率单元。相对流本身为纯函数。 */
  fold(sessionId: string | undefined, chunk: StreamChunk, timeMs: number): void {
    if (sessionId === undefined) return
    // 官方 usage：记下实际输出 token，作为本 step 的精确值覆盖估算。
    if (chunk.type === 'usage' && chunk.usage && typeof chunk.usage.outputTokens === 'number') {
      let usageCell = this.cells.get(sessionId)
      if (usageCell === undefined) {
        usageCell = INITIAL_RATE_CELL()
        this.cells.set(sessionId, usageCell)
      }
      if (this.spec.tokenizerMode === 'bpe') this.flushDsmlClose(usageCell)
      usageCell.usageOutputTokens = chunk.usage.outputTokens
      return
    }
    if (!isDeltaChunk(chunk)) return
    const text = deltaText(chunk)
    let cell = this.cells.get(sessionId)

    if (this.spec.tokenizerMode === 'bpe') {
      if (cell === undefined) {
        cell = INITIAL_RATE_CELL()
        this.cells.set(sessionId, cell)
      }
      let feedText = ''
      if (chunk.type === 'tool-call-delta') {
        const piece = cell.dsml.feed(String(chunk.id ?? ''), chunk.name, text)
        if (piece.length > 0) {
          if (cell.seenReasoning && !cell.thinkClosed) {
            cell.thinkClosed = true
            feedText = '</think>' + piece
          } else {
            feedText = piece
          }
        }
      } else if (text.length > 0) {
        if (chunk.type === 'reasoning-delta') {
          cell.seenReasoning = true
          feedText = text
        } else {
          if (cell.seenReasoning && !cell.thinkClosed) {
            cell.thinkClosed = true
            feedText = '</think>' + text
          } else {
            feedText = text
          }
        }
      }
      if (feedText.length === 0) return
      // 停顿累计：相邻 delta 间隔达到阈值才算「卡住」，整个间隔计入累计停顿。
      if (cell.lastSampleAt > 0 && timeMs - cell.lastSampleAt >= STALL_GRACE_MS) {
        cell.stallMs += timeMs - cell.lastSampleAt
      }
      const r = incrementalFeed(cell.inc, feedText)
      const tokensAdded = incrementalTotal(r.state) - incrementalTotal(cell.inc)
      cell.inc = r.state
      if (cell.firstSampleAt === 0) cell.firstSampleAt = timeMs
      cell.totalTokens += tokensAdded
      cell.samples.push({ time: timeMs, tokens: tokensAdded })
      cell.lastSampleAt = timeMs
      return
    }

    // density 模式工具名 token 每个调用只计一次：DSH 的 llm/stream 对同一工具调用的每个 delta 帧都携带 name，
    // 逐帧累加会把 name 重复计数，按工具调用 id 去重，仅首次出现计入。
    let nameTokens = 0
    if (chunk.type === 'tool-call-delta') {
      const id = chunk.id
      const name = chunk.name
      if (typeof name === 'string' && name.length > 0 && (cell === undefined || !cell.nameCountedIds.has(id))) {
        nameTokens = toolNameTokenCount(name, this.spec)
      }
      if (nameTokens > 0 && cell !== undefined) cell.nameCountedIds.add(id)
    }
    if (text.length === 0 && nameTokens === 0) return
    if (cell === undefined) {
      cell = INITIAL_RATE_CELL()
      this.cells.set(sessionId, cell)
      if (nameTokens > 0 && chunk.type === 'tool-call-delta') cell.nameCountedIds.add(chunk.id)
    }
    // 停顿累计：相邻 delta 间隔达到阈值才算「卡住」，整个间隔计入累计停顿。
    if (cell.lastSampleAt > 0 && timeMs - cell.lastSampleAt >= STALL_GRACE_MS) {
      cell.stallMs += timeMs - cell.lastSampleAt
    }
    let tokensAdded = nameTokens
    // 工具参数先反转义再计数：官方按解码后的实际内容计费，delta 是 JSON 转义原文，跨帧悬空尾部在 cell.esc 上。
    let esc = cell.esc
    let countText = text
    if (chunk.type === 'tool-call-delta' && text.length > 0) {
      const r = unescapeFeed(esc, text)
      countText = r.text
      esc = r.state
    }
    if (countText.length > 0) {
      tokensAdded += estimateTextTokens(countText, this.spec)
    }
    cell.esc = esc
    if (cell.firstSampleAt === 0) cell.firstSampleAt = timeMs
    cell.totalTokens += tokensAdded
    cell.samples.push({ time: timeMs, tokens: tokensAdded })
    cell.lastSampleAt = timeMs
  }

  /** 若全部已开始的工具调用均已闭合，补入容器闭标签 `</｜DSML｜ calls>` 到增量 BPE 通道。 */
  private flushDsmlClose(cell: RateCell): void {
    const tail = cell.dsml.closeContainer()
    if (tail.length === 0) return
    const r = incrementalFeed(cell.inc, tail)
    const added = incrementalTotal(r.state) - incrementalTotal(cell.inc)
    cell.inc = r.state
    cell.totalTokens += added
  }

  /**
   * 每次主对话 llm/stream 拦截到就调用。带 purpose 的辅助请求已在拦截器入口过滤。
   * 这里仍保留存活流计数作为生成态判定，并对未按契约填写 purpose 的并存流兜底：
   * 首条流从 0 起算并全量重置 cell，后续并存流只递增计数，计数归零才视为生成结束。
   * startAt 为拦截时刻，TTFT 由此起算。
   */
  beginStep(sessionId: string, startAt: number): void {
    let cell = this.cells.get(sessionId)
    const fresh = cell === undefined || cell.activeStreams === 0
    if (cell === undefined) {
      cell = INITIAL_RATE_CELL()
      this.cells.set(sessionId, cell)
    }
    if (fresh) {
      cell.samples = []
      cell.stepStartAt = startAt
      cell.stallMs = 0
      cell.lastSampleAt = 0
      cell.totalTokens = 0
      cell.usageOutputTokens = undefined
      cell.firstSampleAt = 0
      cell.inc = { ...EMPTY_INCREMENTAL }
      cell.dsml = new DsmlToolCallFormatter()
      cell.seenReasoning = false
      cell.thinkClosed = false
      cell.esc = { ...EMPTY_UNESCAPE }
      cell.nameCountedIds = new Set<string>()
    }
    cell.activeStreams += 1
  }

  /**
   * 标记本 step 的 llm/stream 已结束。
   * 生成结束后浏览器仍在轮询，若保持「生成中」状态会把工具执行等非生成时间误计入进行中的停顿，
   * 因此流结束后 `snapshot` 冻结累计停顿，不再累加 idle 时间。
   */
  endStep(sessionId: string): void {
    const cell = this.cells.get(sessionId)
    if (cell === undefined) return
    cell.activeStreams = Math.max(0, cell.activeStreams - 1)
    if (cell.activeStreams === 0 && this.spec.tokenizerMode === 'bpe') {
      this.flushDsmlClose(cell)
    }
  }

  /**
   * 按 `asOf` 时刻给单元做实时速率快照，`asOf` 缺省为 `Date.now()`。
   * 跨度恒 ≤ 窗口大小：开始阶段取 step 开始后的流逝时间，首字延迟随窗口滑动爬升，流逝超过窗口后固定为窗口定值。
   * 停顿超窗后无样本，速率不外发，数学上未定义，客户端显示 0 兜底；stallMs 同步计入进行中的停顿。
   */
  snapshot(sessionId: string, asOf: number = Date.now()): LiveTokenSnapshot {
    const cell = this.cells.get(sessionId)
    // 该会话从未被拦到流：没有在生成，避免界面误入等待首字态。
    if (cell === undefined) return { updatedAt: 0, stallMs: 0, sinceLastMs: 0, generating: false, outputTokens: 0, exact: false }
    const idleMs = cell.lastSampleAt > 0 ? Math.max(0, asOf - cell.lastSampleAt) : 0
    // 流结束后即工具执行等非生成时间，不再累加进行中的停顿，只保留生成期内已累计的部分。
    const stallMs = cell.stallMs + (cell.activeStreams > 0 && idleMs >= STALL_GRACE_MS ? idleMs : 0)
    // 超窗样本逐批滑出窗口，长停顿后窗口内不再有样本。
    const window = this.spec.rateWindowMs
    const cutoff = asOf - window
    let samples = cell.samples
    while (samples.length > 0 && samples[0].time < cutoff) samples = samples.slice(1)
    cell.samples = samples
    cell.updatedAt = asOf
    let rate: number | undefined
    if (samples.length > 0) {
      // 分母取流逝时间与窗口的较小值，下限 50ms 防同批突发除零；未 beginStep 时回退旧口径。
      const elapsedMs = cell.stepStartAt > 0 ? Math.max(0, asOf - cell.stepStartAt) : asOf - samples[0].time
      const spanMs = Math.max(50, Math.min(elapsedMs, window))
      const total = samples.reduce((acc, s) => acc + s.tokens, 0)
      rate = total / (spanMs / 1000)
    }
    const outputTokens = cell.usageOutputTokens ?? cell.totalTokens
    const elapsedMs = cell.stepStartAt > 0 ? Math.max(0, asOf - cell.stepStartAt) : 0
    const out: LiveTokenSnapshot = {
      updatedAt: asOf,
      stallMs,
      sinceLastMs: idleMs,
      generating: cell.activeStreams > 0,
      outputTokens,
      exact: cell.usageOutputTokens !== undefined,
    }
    if (rate !== undefined) out.tokensPerSecond = rate
    if (cell.firstSampleAt > 0 && cell.stepStartAt > 0) out.firstTokenDelayMs = Math.max(0, cell.firstSampleAt - cell.stepStartAt)
    if (elapsedMs > 0) out.elapsedMs = elapsedMs
    if (elapsedMs > 0 && outputTokens > 0) out.avgTokensPerSecond = outputTokens / (elapsedMs / 1000)
    return out
  }

  /** 丢弃一个会话的单元，例如 turn/end 或不再需要时。 */
  reset(sessionId: string): void {
    this.cells.delete(sessionId)
  }
}

/** 结算估算来源：按会话给出最后一条 assistant/message 的估算。 */
export interface SettleSource {
  get(sessionId: string, signal?: AbortSignal): Promise<SettledEstimate | undefined>
}

/**
 * 取持久化服务，类型来自 @deepseek-ai/dsh-session-persistence 的 Context 声明合并。
 * 该服务的公开面只有 create/open/flush/stat/list，没有 inspect；读日志必须走 open 的只读句柄。
 */
function persistenceOf(ctx: Context): SessionPersistence | undefined {
  return ctx.get('sessionPersistence')
}

/**
 * 按 id 从持久化读一次完整事件日志。
 * 只读句柄不取写所有权，可与运行中的写句柄并存；句柄无论成败都必须显式关闭。
 * @param ctx - 主机插件上下文。
 * 有意不接收客户端 signal：读取结果按会话共享给并发轮询，绑上某一个请求的 signal 会让该请求断开后连带作废缓存。
 * @param sessionId - 目标会话。
 * @returns 该会话已持久化的全部事件。
 */
async function readStoredEvents(
  ctx: Context,
  sessionId: string,
): Promise<readonly SessionEvent[]> {
  const persistence = persistenceOf(ctx)
  if (persistence === undefined) throw new Error('sessionPersistence 服务缺席，无法读取冷会话 ' + sessionId)
  // 会话 id 在公开面是品牌化的 SessionId；这里是插件自带的字符串，断言即可，不引入运行时的品牌构造器。
  const handle = await persistence.open(sessionId as SessionId, 'read')
  try {
    const result = await handle.read(undefined, undefined)
    return result.events
  } finally {
    await handle.close()
  }
}

/** 冷读失败后的退避起点毫秒，连续失败按 2 的幂翻倍。 */
const COLD_BACKOFF_BASE_MS = 10_000
/** 冷读失败退避的上限毫秒。 */
const COLD_BACKOFF_MAX_MS = 300_000
/** 按会话记账的缓存上限，超过后淘汰最早插入的会话，避免长驻会话不断累积。 */
const MAX_TRACKED_SESSIONS = 32

/** 把一张按会话记账的表控制在容量上限内，淘汰最早插入且不是当前会话的项。 */
function trimTracked<T>(map: Map<string, T>, keep: string): void {
  while (map.size > MAX_TRACKED_SESSIONS) {
    const oldest = map.keys().next().value
    if (oldest === undefined || oldest === keep) return
    map.delete(oldest)
  }
}

/** 判定错误是否为请求断开产生的 abort，这类错误不触发退避重试。 */
function isAbortError(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as { name?: unknown }).name === 'AbortError'
}

/** 把共享读取与本次请求的 signal 关联：请求断开时调用者立即返回，底层读取继续完成并留给后续轮询复用。 */
function abortable<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (signal === undefined) return promise
  if (signal.aborted) return Promise.reject(new DOMException('aborted', 'AbortError'))
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => reject(new DOMException('aborted', 'AbortError'))
    signal.addEventListener('abort', onAbort, { once: true })
    const settle = (): void => signal.removeEventListener('abort', onAbort)
    promise.then(resolve, reject).then(settle, settle)
  })
}

/**
 * 结算估算读取器：对每个会话只对最后一条 assistant/message 算一次，按它的 seq 缓存。
 * 活跃会话用 ctx.sessions 的同步快照，冷会话用 sessionPersistence 的只读句柄异步读一次；
 * 因此冷读重放不再经过投影的逐帧分词，估算只在真正需要时算一次。
 * 冷读成功结果按会话缓存，会话一旦重新出现在 ctx.sessions 就作废该缓存，避免移出 store 后再冷读命中旧日志。
 * 冷读失败退避重试，避免空闲轮询对读不到的会话持续刷告警；三张按会话记账的表都设容量上限，超出后淘汰最早的会话。
 * @param ctx - 主机插件上下文。
 * @param spec - 已解析的估算器 spec。
 * @returns 供 RPC 快照调用的读取器。
 */
export function createSettleSource(ctx: Context, spec: Readonly<EstimatorSpec>): SettleSource {
  const cache = new Map<string, { asOfSeq: number; value: SettledEstimate }>()
  const coldLoads = new Map<string, Promise<readonly SessionEvent[]>>()
  const coldFailures = new Map<string, { count: number; until: number }>()

  const estimateFrom = (sessionId: string, events: readonly SessionEvent[]): SettledEstimate | undefined => {
    const found = findLastAssistantMessage(events)
    if (found === undefined) return undefined
    const hit = cache.get(sessionId)
    if (hit !== undefined && hit.asOfSeq === found.seq) return hit.value
    const value = estimateAssistantMessage(found.data, spec)
    cache.set(sessionId, { asOfSeq: found.seq, value })
    trimTracked(cache, sessionId)
    return value
  }

  /** 记一次冷读失败，连续失败按 10 秒起步指数退避，上限 5 分钟。 */
  const recordFailure = (sessionId: string): number => {
    const count = (coldFailures.get(sessionId)?.count ?? 0) + 1
    const delay = Math.min(COLD_BACKOFF_BASE_MS * 2 ** (count - 1), COLD_BACKOFF_MAX_MS)
    coldFailures.set(sessionId, { count, until: Date.now() + delay })
    trimTracked(coldFailures, sessionId)
    return count
  }

  return {
    async get(sessionId: string, signal?: AbortSignal): Promise<SettledEstimate | undefined> {
      // 活跃会话的 Session 只有 snapshotEvents()/ownEvents()/eventAt()，没有 events 属性，这里取全量快照。
      const live = ctx.get('sessions')?.get(sessionId as SessionId)
      if (live !== undefined) {
        // 会话转活跃即作废冷读缓存与退避：此后日志由快照给出，再被移出 store 时也必须重新读。
        coldLoads.delete(sessionId)
        coldFailures.delete(sessionId)
        return estimateFrom(sessionId, live.snapshotEvents())
      }

      const backoff = coldFailures.get(sessionId)
      if (backoff !== undefined && backoff.until > Date.now()) return undefined

      let pending = coldLoads.get(sessionId)
      if (pending === undefined) {
        // 读取不绑 signal，结果按会话共享；本请求的断开交由 abortable 单独处理，不会连带作废缓存。
        const attempt = readStoredEvents(ctx, sessionId)
        coldLoads.set(sessionId, attempt)
        trimTracked(coldLoads, sessionId)
        // 只把失败项从缓存摘掉，让退避后的下一次轮询重新尝试；日志与返回值统一由下面的 await 分支处理。
        void attempt.catch(() => {
          if (coldLoads.get(sessionId) === attempt) coldLoads.delete(sessionId)
        })
        pending = attempt
      }
      try {
        const events = await abortable(pending, signal)
        coldFailures.delete(sessionId)
        return estimateFrom(sessionId, events)
      } catch (error) {
        // 请求断开不算冷读失败：不记退避也不告警，底层读取会继续完成并留给后续轮询复用。
        if (isAbortError(error)) return undefined
        console.warn(
          '[dsh-live-token-stats] 冷会话 ' + sessionId + ' 的结算估算读取失败，连续第 '
          + String(recordFailure(sessionId)) + ' 次，已按退避稍后重试：',
          error,
        )
        return undefined
      }
    },
  }
}

/**
 * 构建由追踪器支撑的 RPC 通道处理器。
 * `endpoint` 为 `snapshot`、载荷含 `{ sessionId }` 时返回该会话的实时速率与结算估算。
 */
export function createLiveStreamRpcHandler(
  tracker: LiveTokenRateTracker,
  settle: SettleSource,
): RpcChannelHandler {
  return async (endpoint, payload, signal) => {
    if (endpoint !== 'snapshot') {
      return transportError(new Error(`unknown endpoint ${endpoint}`))
    }
    const sessionId = (payload as { sessionId?: unknown }).sessionId
    if (typeof sessionId !== 'string' || sessionId.length === 0) {
      return transportError(new Error('missing sessionId'))
    }
    const value = tracker.snapshot(sessionId)
    const settledEstimate = await settle.get(sessionId, signal)
    return { ok: true, value: settledEstimate === undefined ? value : { ...value, settledEstimate } }
  }
}

/**
 * 安装主机端：拦截 `llm/stream` 并挂载 RPC 通道。
 * @param ctx - 主机插件上下文，与 `apply` 用的是同一个上下文。
 * @param spec - 已解析的估算器 spec。
 * @param debug - 诊断日志开关，默认关；开启时把每流完整 delta 序列与官方 usage 对照记录到 ~/.dsh/dsh-live-token-stats-debug.jsonl，关闭时拦截器零额外开销。
 * @returns 追踪器供测试与善后使用，以及一个销毁器。
 */
export function installHostLiveStream(
  ctx: Context,
  spec: Readonly<EstimatorSpec>,
  debug = false,
): { tracker: LiveTokenRateTracker; dispose: () => void } {
  const tracker = new LiveTokenRateTracker(spec)
  // 投影里的紧凑流展开沿用同一个 debug 开关，上游改记录格式时能在日志里看到。
  setCompactStreamDebug(debug)

  // 前插：让我们先于不变量校验器看到 chunk，无论顺序都无害。
  const streamSeq = new Map<string, number>()
  const offStream = ctx.on(
    'llm/stream',
    (options: GenerateOptions, next: () => AsyncIterable<StreamChunk>) => {
      // 跳过带 purpose 的辅助请求，如自动起标题，避免与同会话主对话流混算。
      if (options.sessionId === undefined || (options as { purpose?: unknown }).purpose !== undefined) {
        return next()
      }
      const sessionId = String(options.sessionId)
      // 拦截到 llm/stream 的时刻约等于请求发出时刻，作为本 step 起点与 TTFT 起算点。
      tracker.beginStep(sessionId, Date.now())
      return (async function* () {
        const seq = (streamSeq.get(sessionId) ?? 0) + 1
        streamSeq.set(sessionId, seq)
        const d: StreamDebugStats | null = debug
          ? {
            seq,
            model: (options as { model?: string }).model,
            chars: { text: 0, reasoning: 0, tool: 0 },
            inc: { ...EMPTY_INCREMENTAL },
            esc: { ...EMPTY_UNESCAPE },
            bpeAtUsage: null,
            usageOutput: null,
            usageReasoning: null,
            tools: [],
            toolByIdx: new Map<number, number>(),
            frames: [],
          }
          : null
        try {
          for await (const chunk of next()) {
            // timeMs：adapter 的 chunk 不带时间戳；用墙钟，让客户端渲染的速率随真实时间自然衰减。
            const now = Date.now()
            tracker.fold(String(sessionId), chunk, now)
            // —— 诊断统计，与 fold 同一数据源，独立切分一遍，仅 debug 开启时运行——
            if (d !== null) {
              if (chunk.type === 'text-delta' || chunk.type === 'reasoning-delta' || chunk.type === 'tool-call-delta') {
                const frame: { t: string; ty: string; i: number; n?: string; id?: string; c: string } = {
                  t: new Date(now).toISOString(),
                  ty: chunk.type,
                  i: chunk.index,
                  c: deltaText(chunk),
                }
                if (chunk.type === 'tool-call-delta') {
                  if (chunk.name !== undefined) frame.n = chunk.name
                  frame.id = String(chunk.id)
                  let pos = d.toolByIdx.get(chunk.index)
                  if (pos === undefined) {
                    pos = d.tools.length
                    d.toolByIdx.set(chunk.index, pos)
                    d.tools.push({ name: chunk.name ?? null, id: chunk.id, argsChars: chunk.argumentsDelta.length })
                  } else {
                    const t = d.tools[pos]
                    if (t.name === null && chunk.name !== undefined) t.name = chunk.name
                    t.argsChars += chunk.argumentsDelta.length
                  }
                  // 仅当确实带内容才入 frames，空参数的首帧 name 也保留
                  if (chunk.argumentsDelta.length > 0 || chunk.name !== undefined) d.frames.push(frame)
                } else {
                  d.frames.push(frame)
                }
                const text = deltaText(chunk)
                if (text.length > 0) {
                  if (chunk.type === 'text-delta') d.chars.text += text.length
                  else if (chunk.type === 'reasoning-delta') d.chars.reasoning += text.length
                  else d.chars.tool += text.length
                  // 与 tracker/投影同口径：工具参数反转义后再计数，frames 保留原始 delta 供离线对照
                  const unesc = chunk.type === 'tool-call-delta' ? unescapeFeed(d.esc, text) : null
                  if (unesc !== null) {
                    d.esc = unesc.state
                    d.inc = incrementalFeed(d.inc, unesc.text).state
                  } else {
                    d.inc = incrementalFeed(d.inc, text).state
                  }
                }
              } else if (chunk.type === 'usage' && chunk.usage && typeof chunk.usage.outputTokens === 'number') {
                d.usageOutput = chunk.usage.outputTokens
                d.usageReasoning = chunk.usage.reasoningTokens ?? null
                if (d.bpeAtUsage === null) d.bpeAtUsage = incrementalTotal(d.inc)
              }
            }
            yield chunk
          }
        } finally {
          // 流结束：本流 BPE 总计数 + 构成 + 官方 usage + 完整 delta 序列一行落盘。
          if (d !== null) {
            debugLog({
              ev: 'stream',
              ts: new Date().toISOString(),
              tsMs: Date.now(),
              session: sessionId.slice(0, 12),
              seq,
              model: d.model,
              chars: d.chars,
              bpe: incrementalTotal(d.inc),
              // usage 提前到达而流还有后续 delta 时 bpeAtUsage < bpe，投影 exact 后会忽略剩余 delta。
              bpeAtUsage: d.bpeAtUsage,
              usageOutput: d.usageOutput,
              usageReasoning: d.usageReasoning,
              tools: d.tools,
              frames: d.frames,
              mode: spec.tokenizerMode,
            })
          }
          // 正常结束、抛错中断、消费者提前 return，三种收尾都必须归还这条流计数。
          // 只写在正常路径上时，被停止打断的流永不归还，activeStreams 不归零，快照一直报
          // generating，客户端卡在生成中，停止之后的空闲时间被无限计入「已停顿」。
          tracker.endStep(String(sessionId))
        }
      })()
    },
    { global: true, prepend: true },
  )

  // 在共享连接传输上挂载客户端拉取用的 RPC 通道。
  // dsh 0.1.5 的 connection.rpc.handle 在登记路由时解析 webServer 会抛 without inject，改为插件自注册通道。
  const settle = createSettleSource(ctx, spec)
  mountRpcChannel(ctx, '/dsh-live-token-stats', createLiveStreamRpcHandler(tracker, settle))

  return {
    tracker,
    dispose: () => {
      offStream()
    },
  }
}

/** 重新导出估算器 spec 类型供测试使用。 */
export type { EstimatorSpec as LiveStreamEstimatorSpec } from './estimator.ts'
