/**
 * DeepSeek 原生 DSML 工具调用协议的流式纯文本还原器。
 *
 * OpenAI 兼容网关把模型原生生成的 DSML 标签剥离并转译为 JSON 格式的 tool-call-delta。
 * 本模块对照 Hugging Face 官方 `deepseek-ai/DeepSeek-V4.1-Flash-1214` 的 `chat_template.jinja`，
 * 以单遍 O(N) 流式状态机识别顶层 JSON 键值并还原为官方 `<｜DSML｜ calls>` / `invoke` / `parameter` 原文片段。
 * 本模块不做独立分词，还原出的文本交由调用方与 reasoning、`</think>`、正文共用同一分词通道，
 * 从而完整保留跨标签与跨段边界的 BPE 合并。非合法 JSON 参数自动回退到反转义原文，不抛错。
 *
 * @module dsh-live-token-stats/tokenizer/dsml
 */

import { tokenCount } from './bpe.ts'
import { EMPTY_UNESCAPE, unescapeFeed, type UnescapeState } from './unescape.ts'

type Phase = 'open' | 'key-or-end' | 'key' | 'colon' | 'val' | 'str' | 'compound' | 'prim' | 'after' | 'done' | 'fallback'

interface CallState {
  name: string
  opened: boolean
  closed: boolean
  hasParam: boolean
  phase: Phase
  keyBuf: string
  /** 当前引号字符串或回退模式的流式反转义状态。 */
  esc: UnescapeState
  /** 当前引号字符串末尾连续反斜杠计数，跨帧判断引号是否被转义。 */
  bsRun: number
  nestDepth: number
  nestInStr: boolean
  nestEsc: boolean
}

function skipWs(s: string, i: number): number {
  while (i < s.length && (s[i] === ' ' || s[i] === '\t' || s[i] === '\n' || s[i] === '\r')) i += 1
  return i
}

/** 扫描 JSON 引号字符串直到遇到未转义 `"` 或串尾，跨帧维护末尾连续反斜杠计数。 */
function scanJsonString(s: string, start: number, bsRun: number): { end: number; closed: boolean; bsRun: number } {
  let i = start
  while (i < s.length) {
    const ch = s[i]
    if (ch === '"' && bsRun % 2 === 0) return { end: i, closed: true, bsRun: 0 }
    bsRun = ch === '\\' ? bsRun + 1 : 0
    i += 1
  }
  return { end: i, closed: false, bsRun }
}

/**
 * 一次模型输出的 DSML 工具调用纯文本还原器。
 * 逐帧吐出还原后的官方 DSML 文本片段，供实时通道与结算态送入同一 BPE 分词流。
 */
export class DsmlToolCallFormatter {
  private containerOpened = false
  private containerClosed = false
  private readonly calls = new Map<string, CallState>()

  /** 喂入一帧 tool-call-delta，返回本帧新还原出的 DSML 文本片段。 */
  feed(id: string, name: string | undefined, argumentsDelta: string): string {
    let out = ''
    let call = this.calls.get(id)
    if (call === undefined) {
      call = {
        name: typeof name === 'string' ? name : '',
        opened: false,
        closed: false,
        hasParam: false,
        phase: 'open',
        keyBuf: '',
        esc: { ...EMPTY_UNESCAPE },
        bsRun: 0,
        nestDepth: 0,
        nestInStr: false,
        nestEsc: false,
      }
      this.calls.set(id, call)
    } else if (call.name.length === 0 && typeof name === 'string' && name.length > 0) {
      call.name = name
    }

    if (!this.containerOpened && (call.name.length > 0 || argumentsDelta.length > 0)) {
      this.containerOpened = true
      out += '\n\n<｜DSML｜ calls>\n'
    }
    if (!call.opened && call.name.length > 0) {
      call.opened = true
      out += `<｜DSML｜ invoke name="${call.name}">\n`
    }
    if (argumentsDelta.length > 0) out += this.feedArgs(call, argumentsDelta)
    return out
  }

  /**
   * 仅当容器已打开、尚未闭合、且全部已开始的工具调用均已完整闭合时，输出容器闭标签 `</｜DSML｜ calls>`。
   * 工具调用在中途被打断时返回空串，绝不虚构模型尚未生成的闭合标签，保证实时与结算口径一致。
   */
  closeContainer(): string {
    if (!this.containerOpened || this.containerClosed || this.calls.size === 0) return ''
    for (const call of this.calls.values()) {
      if (!call.closed) return ''
    }
    this.containerClosed = true
    return '</｜DSML｜ calls>'
  }

  private closeParam(call: CallState): string {
    let out = ''
    if (call.esc.tail.length > 0) {
      out += call.esc.tail
      call.esc = { ...EMPTY_UNESCAPE }
    }
    call.bsRun = 0
    return out + '</｜DSML｜ parameter>\n'
  }

  private closeInvoke(call: CallState): string {
    call.phase = 'done'
    if (call.closed) return ''
    call.closed = true
    return call.hasParam ? '</｜DSML｜ invoke>\n' : '\n</｜DSML｜ invoke>\n'
  }

  private fallback(call: CallState, text: string): string {
    if (call.phase !== 'fallback') {
      call.phase = 'fallback'
      call.esc = { ...EMPTY_UNESCAPE }
      call.bsRun = 0
    }
    if (text.length === 0) return ''
    const r = unescapeFeed(call.esc, text)
    call.esc = r.state
    return r.text
  }

  private feedArgs(call: CallState, delta: string): string {
    if (call.phase === 'fallback') return this.fallback(call, delta)
    let out = ''
    let i = 0
    while (i < delta.length) {
      if (call.phase === 'done') return out
      if (call.phase === 'open' || call.phase === 'key-or-end' || call.phase === 'colon' || call.phase === 'val' || call.phase === 'after') {
        i = skipWs(delta, i)
        if (i >= delta.length) return out
        const ch = delta[i]
        if (call.phase === 'open') {
          if (ch !== '{') return out + this.fallback(call, delta.slice(i))
          call.phase = 'key-or-end'
          i += 1
        } else if (call.phase === 'key-or-end') {
          if (ch === ',') { i += 1 }
          else if (ch === '}') { out += this.closeInvoke(call); i += 1 }
          else if (ch === '"') {
            call.phase = 'key'
            call.keyBuf = ''
            call.esc = { ...EMPTY_UNESCAPE }
            call.bsRun = 0
            i += 1
          } else return out + this.fallback(call, delta.slice(i))
        } else if (call.phase === 'colon') {
          if (ch !== ':') return out + this.fallback(call, delta.slice(i))
          call.phase = 'val'
          i += 1
        } else if (call.phase === 'val') {
          call.hasParam = true
          if (ch === '"') {
            out += `<｜DSML｜ parameter name="${call.keyBuf}" string="true">`
            call.esc = { ...EMPTY_UNESCAPE }
            call.bsRun = 0
            call.phase = 'str'
            i += 1
          } else if (ch === '{' || ch === '[') {
            out += `<｜DSML｜ parameter name="${call.keyBuf}" string="false">${ch}`
            call.nestDepth = 1
            call.nestInStr = false
            call.nestEsc = false
            call.phase = 'compound'
            i += 1
          } else {
            out += `<｜DSML｜ parameter name="${call.keyBuf}" string="false">`
            call.phase = 'prim'
          }
        } else {
          if (ch === ',') { call.phase = 'key-or-end'; i += 1 }
          else if (ch === '}') { out += this.closeInvoke(call); i += 1 }
          else return out + this.fallback(call, delta.slice(i))
        }
        continue
      }

      if (call.phase === 'key' || call.phase === 'str') {
        const isKey = call.phase === 'key'
        const scan = scanJsonString(delta, i, call.bsRun)
        call.bsRun = scan.bsRun
        if (scan.end > i) {
          const r = unescapeFeed(call.esc, delta.slice(i, scan.end))
          call.esc = r.state
          if (isKey) call.keyBuf += r.text
          else out += r.text
        }
        i = scan.end
        if (scan.closed) {
          if (isKey) {
            if (call.esc.tail.length > 0) {
              call.keyBuf += call.esc.tail
              call.esc = { ...EMPTY_UNESCAPE }
            }
            call.phase = 'colon'
          } else {
            out += this.closeParam(call)
            call.phase = 'after'
          }
          i += 1
        }
        continue
      }

      if (call.phase === 'compound') {
        const start = i
        let closed = false
        while (i < delta.length) {
          const ch = delta[i]
          if (call.nestInStr) {
            if (call.nestEsc) call.nestEsc = false
            else if (ch === '\\') call.nestEsc = true
            else if (ch === '"') call.nestInStr = false
          } else if (ch === '"') {
            call.nestInStr = true
          } else if (ch === '{' || ch === '[') {
            call.nestDepth += 1
          } else if (ch === '}' || ch === ']') {
            call.nestDepth -= 1
            if (call.nestDepth === 0) { i += 1; closed = true; break }
          }
          i += 1
        }
        if (i > start) out += delta.slice(start, i)
        if (closed) { out += this.closeParam(call); call.phase = 'after' }
        continue
      }

      // prim：数字、布尔、null 等非字符串基础值，遇逗号、右花括号或空白结束。
      const start = i
      let ended: string | null = null
      while (i < delta.length) {
        const ch = delta[i]
        if (ch === ',' || ch === '}' || ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r') {
          ended = ch
          break
        }
        i += 1
      }
      if (i > start) out += delta.slice(start, i)
      if (ended !== null) {
        out += this.closeParam(call)
        if (ended === ',') call.phase = 'key-or-end'
        else if (ended === '}') out += this.closeInvoke(call)
        else call.phase = 'after'
        i += 1
      }
    }
    return out
  }
}

/** 整段还原一组工具调用的 DSML 文本并一次性分词计数。 */
export function dsmlToolCallsTokenCount(
  calls: readonly { id: string; name?: string; argumentsDelta: string }[],
): number {
  const fmt = new DsmlToolCallFormatter()
  let text = ''
  for (const call of calls) text += fmt.feed(call.id, call.name, call.argumentsDelta)
  text += fmt.closeContainer()
  return text.length > 0 ? tokenCount(text) : 0
}
