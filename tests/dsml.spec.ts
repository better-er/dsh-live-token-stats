/**
 * DeepSeek 原生 DSML 工具调用纯文本还原器的单元测试。
 *
 * 验证五件事：
 * 1. 单工具单参、多参、空对象、非字符串与嵌套 JSON 还原出的文本与官方 chat_template.jinja 逐字符一致；
 * 2. 跨边界 BPE 合并如空串参数、尾随空格、嵌套对象均与整段官方文本 tokenCount 精确相等；
 * 3. 多工具并行共用一个 calls 容器且直接与整段官方文本 tokenCount 对拍；
 * 4. 流式逐字符切分与整段一次性还原逐字符一致，含跨帧转义引号、连续反斜杠、嵌套括号；
 * 5. 中途打断的未闭合 JSON 不虚构闭标签，非法 JSON 安全回退到反转义原文。
 *
 * @module dsh-live-token-stats/tests/dsml
 */

import { describe, expect, it } from 'vitest'
import { tokenCount } from '../src/tokenizer/bpe.ts'
import { DsmlToolCallFormatter, dsmlToolCallsTokenCount } from '../src/tokenizer/dsml.ts'

describe('DsmlToolCallFormatter', () => {
  it('单工具单字符串参数精确还原官方 DSML 标签与反转义内容', () => {
    const args = '{"file_path": "C:\\\\tmp\\\\a.txt"}'
    const actual = dsmlToolCallsTokenCount([{ id: 'call-1', name: 'read', argumentsDelta: args }])
    const expected = tokenCount(
      '\n\n<｜DSML｜ calls>\n'
      + '<｜DSML｜ invoke name="read">\n'
      + '<｜DSML｜ parameter name="file_path" string="true">C:\\tmp\\a.txt</｜DSML｜ parameter>\n'
      + '</｜DSML｜ invoke>\n'
      + '</｜DSML｜ calls>',
    )
    expect(actual).toBe(expected)
  })

  it('空参数对象按官方模板保留空行并只计容器与 invoke 开闭标签', () => {
    const actual = dsmlToolCallsTokenCount([{ id: 'call-1', name: 'load_deps', argumentsDelta: '{}' }])
    const expected = tokenCount(
      '\n\n<｜DSML｜ calls>\n'
      + '<｜DSML｜ invoke name="load_deps">\n\n'
      + '</｜DSML｜ invoke>\n'
      + '</｜DSML｜ calls>',
    )
    expect(actual).toBe(expected)

    const trailingSpace = dsmlToolCallsTokenCount([{ id: 'call-2', name: 'read ', argumentsDelta: '{}' }])
    expect(trailingSpace).toBe(tokenCount('\n\n<｜DSML｜ calls>\n<｜DSML｜ invoke name="read ">\n\n</｜DSML｜ invoke>\n</｜DSML｜ calls>'))
  })

  it('空串参数、尾随空格与嵌套对象完整保留跨标签 BPE 合并', () => {
    const cases: { args: string; expectedText: string }[] = [
      {
        args: '{"a":""}',
        expectedText: '\n\n<｜DSML｜ calls>\n<｜DSML｜ invoke name="x">\n<｜DSML｜ parameter name="a" string="true"></｜DSML｜ parameter>\n</｜DSML｜ invoke>\n</｜DSML｜ calls>',
      },
      {
        args: '{"a":"x "}',
        expectedText: '\n\n<｜DSML｜ calls>\n<｜DSML｜ invoke name="x">\n<｜DSML｜ parameter name="a" string="true">x </｜DSML｜ parameter>\n</｜DSML｜ invoke>\n</｜DSML｜ calls>',
      },
      {
        args: '{"a":{"a":1}}',
        expectedText: '\n\n<｜DSML｜ calls>\n<｜DSML｜ invoke name="x">\n<｜DSML｜ parameter name="a" string="false">{"a":1}</｜DSML｜ parameter>\n</｜DSML｜ invoke>\n</｜DSML｜ calls>',
      },
    ]
    for (const c of cases) {
      expect(dsmlToolCallsTokenCount([{ id: 'c', name: 'x', argumentsDelta: c.args }])).toBe(tokenCount(c.expectedText))
    }
  })

  it('非字符串参数按 string="false" 计价，嵌套对象与数组保持原始 JSON 不二次反转义', () => {
    const args = '{"limit": 50, "recursive": true, "filters": ["a\\nb", {"k": "v\\"1"}]}'
    const actual = dsmlToolCallsTokenCount([{ id: 'call-1', name: 'search', argumentsDelta: args }])
    const expected = tokenCount(
      '\n\n<｜DSML｜ calls>\n'
      + '<｜DSML｜ invoke name="search">\n'
      + '<｜DSML｜ parameter name="limit" string="false">50</｜DSML｜ parameter>\n'
      + '<｜DSML｜ parameter name="recursive" string="false">true</｜DSML｜ parameter>\n'
      + '<｜DSML｜ parameter name="filters" string="false">["a\\nb", {"k": "v\\"1"}]</｜DSML｜ parameter>\n'
      + '</｜DSML｜ invoke>\n'
      + '</｜DSML｜ calls>',
    )
    expect(actual).toBe(expected)
  })

  it('多工具并行共用一个 calls 容器，直接与整段官方 DSML 文本对拍', () => {
    const actual = dsmlToolCallsTokenCount([
      { id: 'c1', name: 'read', argumentsDelta: '{"file_path": "a.ts"}' },
      { id: 'c2', name: 'read', argumentsDelta: '{"file_path": "b.ts"}' },
    ])
    const expected = tokenCount(
      '\n\n<｜DSML｜ calls>\n'
      + '<｜DSML｜ invoke name="read">\n'
      + '<｜DSML｜ parameter name="file_path" string="true">a.ts</｜DSML｜ parameter>\n'
      + '</｜DSML｜ invoke>\n'
      + '<｜DSML｜ invoke name="read">\n'
      + '<｜DSML｜ parameter name="file_path" string="true">b.ts</｜DSML｜ parameter>\n'
      + '</｜DSML｜ invoke>\n'
      + '</｜DSML｜ calls>',
    )
    expect(actual).toBe(expected)
  })

  it('流式逐字符喂入与整段一次性还原逐字符一致，含跨帧转义与反斜杠歧义', () => {
    const args = '{"code": "const s = \\"a\\\\\\nb\\";\\nconsole.log(\\"\\u4f60\\u597d\\");", "timeout": 30, "meta": {"arr": [1, "x\\"y"]}}'
    const wholeFmt = new DsmlToolCallFormatter()
    const whole = wholeFmt.feed('c1', 'run_code', args) + wholeFmt.closeContainer()

    const streamFmt = new DsmlToolCallFormatter()
    let streamed = ''
    for (let i = 0; i < args.length; i += 1) {
      streamed += streamFmt.feed('c1', 'run_code', args[i])
    }
    streamed += streamFmt.closeContainer()
    expect(streamed).toBe(whole)
    expect(tokenCount(streamed)).toBe(dsmlToolCallsTokenCount([{ id: 'c1', name: 'run_code', argumentsDelta: args }]))
  })

  it('中途打断的未闭合参数不虚构闭标签', () => {
    const fmt = new DsmlToolCallFormatter()
    const partial = fmt.feed('c1', 'read', '{"a": 1')
    expect(fmt.closeContainer()).toBe('')
    expect(partial).toBe('\n\n<｜DSML｜ calls>\n<｜DSML｜ invoke name="read">\n<｜DSML｜ parameter name="a" string="false">1')
  })

  it('非法 JSON 参数安全回退到反转义原文，不抛错', () => {
    const fmt = new DsmlToolCallFormatter()
    const text = fmt.feed('c1', 'custom', 'not-a-json\\nvalue')
    expect(text).toContain('not-a-json\nvalue')
    expect(fmt.closeContainer()).toBe('')
  })
})
