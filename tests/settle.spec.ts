import { describe, expect, it } from 'vitest'
import { ESTIMATOR_DEFAULTS, type EstimatorSpec } from '../src/estimator.ts'
import { estimateAssistantMessage, findLastAssistantMessage, isDeltaChunk } from '../src/settle.ts'
import { tokenCount } from '../src/tokenizer/bpe.ts'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import type { StreamChunk } from '@deepseek-ai/dsh-llm'

const BPE: Readonly<EstimatorSpec> = { ...ESTIMATOR_DEFAULTS, tokenizerMode: 'bpe' }
const DENSITY: Readonly<EstimatorSpec> = { ...ESTIMATOR_DEFAULTS, tokenizerMode: 'density' }

describe('estimateAssistantMessage', () => {
  it('跨帧文本整段一次切分', () => {
    const r = estimateAssistantMessage({
      stream: [{ type: 'text-chunks', time0: 1010, index: 0, dt: [10], texts: ['发展', '中国特色社会主义'] }],
    }, BPE)
    expect(r.estimated).toBe(tokenCount('发展中国特色社会主义'))
    expect(r.exact).toBe(false)
    expect(r.actual).toBeUndefined()
  })

  it('工具调用按原生 DSML 协议还原计数，参数值经反转义', () => {
    const stream = [{
      type: 'tool-call-chunks', time0: 1000, index: 0, dt: [1],
      id: 'call-1', name: 'write', args: ['{"content": "a\\nb"}'],
    }]
    const r = estimateAssistantMessage({ stream }, BPE)
    expect(r.estimated).toBe(tokenCount(
      '\n\n<｜DSML｜ calls>\n<｜DSML｜ invoke name="write">\n<｜DSML｜ parameter name="content" string="true">a\nb</｜DSML｜ parameter>\n</｜DSML｜ invoke>\n</｜DSML｜ calls>',
    ))
  })

  it('同一调用多帧只计一次 invoke 与 name', () => {
    const stream = [{
      type: 'tool-call-chunks', time0: 1000, index: 0, dt: [1, 1, 1],
      id: 'call-1', name: 'write', args: ['{"a"', ':1', '}'],
    }]
    const r = estimateAssistantMessage({ stream }, BPE)
    expect(r.estimated).toBe(tokenCount(
      '\n\n<｜DSML｜ calls>\n<｜DSML｜ invoke name="write">\n<｜DSML｜ parameter name="a" string="false">1</｜DSML｜ parameter>\n</｜DSML｜ invoke>\n</｜DSML｜ calls>',
    ))
  })

  it('多个同名调用共用一个容器并各计一次 invoke', () => {
    const stream = [
      { type: 'tool-call-chunks', time0: 1000, index: 0, dt: [1], id: 'call-1', name: 'write', args: ['{"a":1}'] },
      { type: 'tool-call-chunks', time0: 2000, index: 1, dt: [1], id: 'call-2', name: 'write', args: ['{"b":2}'] },
    ]
    const r = estimateAssistantMessage({ stream }, BPE)
    expect(r.estimated).toBe(tokenCount(
      '\n\n<｜DSML｜ calls>\n'
      + '<｜DSML｜ invoke name="write">\n<｜DSML｜ parameter name="a" string="false">1</｜DSML｜ parameter>\n</｜DSML｜ invoke>\n'
      + '<｜DSML｜ invoke name="write">\n<｜DSML｜ parameter name="b" string="false">2</｜DSML｜ parameter>\n</｜DSML｜ invoke>\n'
      + '</｜DSML｜ calls>',
    ))
  })

  it('正文句号后接工具调用保留跨段 BPE 合并', () => {
    const stream = [
      { type: 'text-chunks', time0: 1000, index: 0, dt: [], texts: ['中文。'] },
      { type: 'tool-call-chunks', time0: 1010, index: 1, dt: [], id: 'c1', name: 'read', args: ['{"a":1}'] },
    ]
    const r = estimateAssistantMessage({ stream }, BPE)
    expect(r.estimated).toBe(tokenCount(
      '中文。\n\n<｜DSML｜ calls>\n<｜DSML｜ invoke name="read">\n<｜DSML｜ parameter name="a" string="false">1</｜DSML｜ parameter>\n</｜DSML｜ invoke>\n</｜DSML｜ calls>',
    ))
  })

  it('usage 取实际值并置 exact，流内 usage 同样识别', () => {
    const r = estimateAssistantMessage({
      stream: [
        { type: 'text-chunks', time0: 1010, index: 0, dt: [], texts: ['hi'] },
        { type: 'chunk', time: 1020, chunk: { type: 'usage', usage: { inputTokens: 0, outputTokens: 42 } } },
      ],
    }, BPE)
    expect(r.estimated).toBe(tokenCount('hi'))
    expect(r.actual).toBe(42)
    expect(r.exact).toBe(true)
  })

  it('思考结束后切到正文或工具调用时补计 </think>，仅含思考中断时不误计', () => {
    const withText = estimateAssistantMessage({
      stream: [
        { type: 'reasoning-chunks', time0: 1000, index: 0, dt: [], texts: ['先想一下'] },
        { type: 'text-chunks', time0: 1010, index: 1, dt: [], texts: ['好了'] },
      ],
    }, BPE)
    expect(withText.estimated).toBe(tokenCount('先想一下') + tokenCount('</think>') + tokenCount('好了'))

    const reasoningOnly = estimateAssistantMessage({
      stream: [
        { type: 'reasoning-chunks', time0: 1000, index: 0, dt: [], texts: ['中途被打断'] },
      ],
    }, BPE)
    expect(reasoningOnly.estimated).toBe(tokenCount('中途被打断'))
  })

  it('density 模式逐段累加不取整，与实时通道同口径', () => {
    const r = estimateAssistantMessage({
      stream: [{ type: 'text-chunks', time0: 1010, index: 0, dt: [10], texts: ['hello', ' world'] }],
    }, DENSITY)
    // 两段 5*0.3 与 6*0.3 直接累加为 3.3，不再逐段舍入成 2 与 2
    expect(r.estimated).toBeCloseTo(3.3)
  })
})

describe('findLastAssistantMessage', () => {
  it('取最后一条并带 seq', () => {
    const events = [
      { type: 'assistant/message', data: { stream: [] }, time: 1, seq: 3 },
      { type: 'step/end', data: { turn: 0, step: 0 }, time: 2, seq: 4 },
      { type: 'assistant/message', data: { stream: [] }, time: 3, seq: 7 },
      { type: 'step/end', data: { turn: 1, step: 1 }, time: 4, seq: 8 },
    ] as unknown as SessionEvent[]
    expect(findLastAssistantMessage(events)?.seq).toBe(7)
  })

  it('没有 assistant/message 返回 undefined', () => {
    expect(findLastAssistantMessage([])).toBeUndefined()
  })
})

describe('isDeltaChunk', () => {
  it('空文本与空参数且无 name 的增量不计，语义对齐官方 isTokenDelta', () => {
    expect(isDeltaChunk({ type: 'text-delta', index: 0, text: '' } as StreamChunk)).toBe(false)
    expect(isDeltaChunk({ type: 'reasoning-delta', index: 0, text: 'x' } as StreamChunk)).toBe(true)
    expect(isDeltaChunk({ type: 'tool-call-delta', index: 0, id: 'a', argumentsDelta: '' } as StreamChunk)).toBe(false)
    expect(isDeltaChunk({ type: 'tool-call-delta', index: 0, id: 'a', argumentsDelta: '', name: 'read' } as StreamChunk)).toBe(true)
    expect(isDeltaChunk({ type: 'usage', usage: { inputTokens: 0, outputTokens: 1 } } as StreamChunk)).toBe(false)
  })
})
