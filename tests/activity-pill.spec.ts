import { describe, expect, it } from 'vitest'
import {
  applyActivityTpsPatch,
  computeAvgTpsWithTtft,
  findActivityTpsTextNode,
  formatActivityTps,
  restoreActivityTps,
  type SessionStatsLike,
} from '../src/client/patchActivityTps.ts'

/** 轻量 DOM 桩，仅覆盖 patchActivityTps 用到的最小 Node/Element 接口，无需引入 jsdom。 */
interface FakeNode {
  nodeType: number
  parentNode: FakeElement | null
  nextSibling: FakeNode | null
  previousSibling: FakeNode | null
  textContent: string | null
  remove(): void
}

class FakeText implements FakeNode {
  readonly nodeType = 3
  parentNode: FakeElement | null = null
  nextSibling: FakeNode | null = null
  previousSibling: FakeNode | null = null
  constructor(public data: string) {}
  get textContent(): string { return this.data }
  set textContent(value: string) { this.data = value }
  remove(): void { this.parentNode?.removeChild(this) }
}

class FakeElement implements FakeNode {
  readonly nodeType = 1
  parentNode: FakeElement | null = null
  nextSibling: FakeNode | null = null
  previousSibling: FakeNode | null = null
  readonly children: FakeNode[] = []
  readonly attrs = new Map<string, string>()
  readonly style: Record<string, string> = {}
  readonly ownerDocument: { createElement(tag: string): FakeElement }

  constructor(
    public readonly tagName: string,
    ownerDocument?: { createElement(tag: string): FakeElement },
  ) {
    this.ownerDocument = ownerDocument ?? {
      createElement: (tag: string) => new FakeElement(tag, this.ownerDocument),
    }
  }

  get firstChild(): FakeNode | null { return this.children[0] ?? null }

  get nextElementSibling(): FakeElement | null {
    let cur = this.nextSibling
    while (cur !== null) {
      if (cur.nodeType === 1) return cur as FakeElement
      cur = cur.nextSibling
    }
    return null
  }

  get textContent(): string {
    return this.children.map((c) => c.textContent ?? '').join('')
  }

  set textContent(value: string) {
    for (const child of [...this.children]) this.removeChild(child)
    if (value !== '') this.appendChild(new FakeText(value))
  }

  setAttribute(name: string, value: string): void { this.attrs.set(name, value) }
  getAttribute(name: string): string | null { return this.attrs.get(name) ?? null }

  appendChild<T extends FakeNode>(node: T): T {
    return this.insertBefore(node, null)
  }

  insertBefore<T extends FakeNode>(node: T, ref: FakeNode | null): T {
    if (node.parentNode !== null) node.parentNode.removeChild(node)
    const idx = ref === null ? this.children.length : this.children.indexOf(ref)
    if (idx === -1) throw new Error('Reference node not found')
    this.children.splice(idx, 0, node)
    node.parentNode = this
    this.relink()
    return node
  }

  removeChild(node: FakeNode): void {
    const idx = this.children.indexOf(node)
    if (idx === -1) return
    this.children.splice(idx, 1)
    node.parentNode = null
    node.previousSibling = null
    node.nextSibling = null
    this.relink()
  }

  remove(): void { this.parentNode?.removeChild(this) }

  private relink(): void {
    for (let i = 0; i < this.children.length; i += 1) {
      const cur = this.children[i]!
      cur.previousSibling = i > 0 ? this.children[i - 1]! : null
      cur.nextSibling = i + 1 < this.children.length ? this.children[i + 1]! : null
    }
  }

  private walk(out: FakeElement[]): void {
    for (const child of this.children) {
      if (child.nodeType === 1) {
        const el = child as FakeElement
        out.push(el)
        el.walk(out)
      }
    }
  }

  private matches(selector: string): boolean {
    if (selector === 'svg') return this.tagName === 'svg'
    if (selector === 'span[aria-hidden="true"]') {
      return this.tagName === 'span' && this.getAttribute('aria-hidden') === 'true'
    }
    const attrMatch = /^\[([^=\]]+)="([^"]*)"\]$/.exec(selector)
    if (attrMatch !== null) return this.getAttribute(attrMatch[1]!) === attrMatch[2]!
    return false
  }

  querySelector(selector: string): FakeElement | null {
    return this.querySelectorAll(selector)[0] ?? null
  }

  querySelectorAll(selector: string): FakeElement[] {
    const all: FakeElement[] = []
    this.walk(all)
    return all.filter((el) => el.matches(selector))
  }
}

function buildDetailedActivityPill(counts: string, speed: string | null): {
  root: FakeElement
  label: FakeElement
  speedText: FakeText | null
} {
  const root = new FakeElement('span')
  root.setAttribute('data-composer-stat', 'activity')
  const btn = root.appendChild(new FakeElement('button', root.ownerDocument))
  btn.appendChild(new FakeElement('svg', root.ownerDocument))
  const label = btn.appendChild(new FakeElement('span', root.ownerDocument))
  label.appendChild(new FakeText(counts))
  let speedText: FakeText | null = null
  if (speed !== null) {
    const sep = label.appendChild(new FakeElement('span', root.ownerDocument))
    sep.setAttribute('aria-hidden', 'true')
    sep.appendChild(new FakeText('·'))
    speedText = label.appendChild(new FakeText(speed))
  }
  return { root, label, speedText }
}

function buildCompactActivityPill(speed: string): {
  root: FakeElement
  label: FakeElement
  speedText: FakeText
} {
  const root = new FakeElement('span')
  root.setAttribute('data-composer-stat', 'activity')
  const pill = root.appendChild(new FakeElement('span', root.ownerDocument))
  pill.appendChild(new FakeElement('svg', root.ownerDocument))
  const label = pill.appendChild(new FakeElement('span', root.ownerDocument))
  const speedText = label.appendChild(new FakeText(speed))
  return { root, label, speedText }
}

describe('patchActivityTps math', () => {
  it('computes TTFT-included average speed and formats consistently with DSH', () => {
    const stats: SessionStatsLike = {
      ttftMs: 307_700,
      decodeMs: 348_300,
      decodeTokens: 77_671,
    }
    expect(formatActivityTps(computeAvgTpsWithTtft(stats)!)).toBe('118')
    expect(formatActivityTps(9.44)).toBe('9.4')
  })

  it('returns null when there are no decode samples', () => {
    expect(computeAvgTpsWithTtft({ ttftMs: 1_500, decodeMs: 0, decodeTokens: 0 })).toBeNull()
  })
})

describe('patchActivityTps DOM patching', () => {
  it('patches only the TPS segment in detailed mode, keeps counts intact, and restores cleanly', () => {
    const { root, label, speedText } = buildDetailedActivityPill('5 轮 181 步', '223 tok/s')
    const known = new WeakMap<Text, string>()

    applyActivityTpsPatch(root as unknown as Element, '118', known)

    expect(speedText?.data).toBe('')
    expect(label.textContent).toBe('5 轮 181 步·118 tok/s')
    const badge = root.querySelector('[data-dsh-lts-avg-tps="true"]')
    expect(badge?.textContent).toBe('118 tok/s')
    expect(badge?.style.color).toContain('color-mix')

    // 模拟 React 重渲染写回新的原生解码速度，再次同步应保留新单位并更新平均速度。
    speedText!.data = '225 tok/s'
    applyActivityTpsPatch(root as unknown as Element, '119', known)
    expect(speedText?.data).toBe('')
    expect(badge?.textContent).toBe('119 tok/s')

    // 卸载还原：恢复原始文本节点并移除标记 span。
    restoreActivityTps(root as unknown as Element, known)
    expect(speedText?.data).toBe('225 tok/s')
    expect(root.querySelector('[data-dsh-lts-avg-tps="true"]')).toBeNull()
    expect(label.textContent).toBe('5 轮 181 步·225 tok/s')
  })

  it('preserves localized units in compact mode', () => {
    const { root, label, speedText } = buildCompactActivityPill('223 jetons/s')
    const known = new WeakMap<Text, string>()

    applyActivityTpsPatch(root as unknown as Element, '118', known)

    expect(speedText.data).toBe('')
    expect(label.textContent).toBe('118 jetons/s')

    restoreActivityTps(root as unknown as Element, known)
    expect(speedText.data).toBe('223 jetons/s')
  })

  it('does not touch detailed pill when speed is absent', () => {
    const { root, label } = buildDetailedActivityPill('5 轮 181 步', null)
    const known = new WeakMap<Text, string>()

    expect(findActivityTpsTextNode(root as unknown as Element, known)).toBeNull()
    applyActivityTpsPatch(root as unknown as Element, '118', known)
    expect(label.textContent).toBe('5 轮 181 步')
    expect(root.querySelector('[data-dsh-lts-avg-tps="true"]')).toBeNull()
  })
})
