/**
 * 轻量改写原生 `conversation.composer.dock` 中 `activity` 胶囊外显的 TPS 文本：
 * - 不接管槽位、不复制原生组件与 CSS，完全保留原生胶囊样式、Tooltip、设置同步与点击后的详情面板；
 * - 仅在同一 `[data-composer-dock]` 内定位原生 `[data-composer-stat="activity"]` 的速度文本节点，
 *   将其替换为计入 TTFT 的全会话平均速度 `decodeTokens / (decodeMs + ttftMs)` 并以蓝灰混合色轻微区分；
 * - 不移走或包裹 React 持有的文本节点（仅置空其 `data` 并在其后插入同级 `<span>`），
 *   卸载或无数据时原样还原文本节点并移除标记元素，避免与 React 协调冲突。
 *
 * @module dsh-live-token-stats/client/patchActivityTps
 */

import { useEffect, useRef } from 'react'
import type { RefObject } from 'react'

/** 会话统计投影中计算含 TTFT 平均速度所需的最小字段集。 */
export interface SessionStatsLike {
  readonly ttftMs: number
  readonly decodeMs: number
  readonly decodeTokens: number
}

const AVG_TPS_ATTR = 'data-dsh-lts-avg-tps'
const AVG_TPS_COLOR = 'color-mix(in srgb, currentColor 60%, var(--dsw-alias-state-business-primary))'
const NUMBER_RE = /\d+(?:\.\d+)?/

/**
 * 计算计入 TTFT 的全会话平均输出速度，单位 tok/s，公式为 `decodeTokens / ((decodeMs + ttftMs) / 1000)`。
 * 无有效解码样本时返回 null。
 */
export function computeAvgTpsWithTtft(stats: SessionStatsLike): number | null {
  const totalMs = stats.decodeMs + stats.ttftMs
  if (totalMs <= 0 || (stats.decodeMs <= 0 && stats.decodeTokens <= 0)) return null
  return stats.decodeTokens / (totalMs / 1_000)
}

/** 对齐原生 `formatTokensPerSecond`：>= 10 取整，10 以下保留一位小数。 */
export function formatActivityTps(tps: number): string {
  const clamped = Math.max(0, tps)
  return clamped >= 10 ? String(Math.round(clamped)) : String(Math.round(clamped * 10) / 10)
}

/**
 * 在原生 `[data-composer-stat="activity"]` 中定位承载 TPS 的文本节点。
 * - Detailed 模式下位于分隔符 `·`（`span[aria-hidden="true"]`）之后；
 * - Compact 模式下位于图标 `<svg>` 后的标签容器内，且文本含数字与 `/`（兼容各语言单位，如 `tok/s`、`jetons/s`、`ток/с`）。
 */
export function findActivityTpsTextNode(
  activityEl: Element,
  knownOriginals: WeakMap<Text, string>,
): Text | null {
  for (const el of activityEl.querySelectorAll('span[aria-hidden="true"]')) {
    if (el.textContent?.trim() === '·') {
      const next = el.nextSibling
      if (next !== null && next.nodeType === 3) return next as Text
    }
  }
  const svg = activityEl.querySelector('svg')
  const label = svg?.nextElementSibling
  if (label === null || label === undefined) return null
  for (let child = label.firstChild; child !== null; child = child.nextSibling) {
    if (child.nodeType !== 3) continue
    const textNode = child as Text
    if (knownOriginals.has(textNode)) return textNode
    if (NUMBER_RE.test(textNode.data) && textNode.data.includes('/')) return textNode
  }
  return null
}

function isAvgTpsSpan(node: Node | null): node is HTMLSpanElement {
  return node !== null && node.nodeType === 1 && (node as Element).getAttribute(AVG_TPS_ATTR) === 'true'
}

/** 还原被改写的原生 TPS 文本节点并移除插入的标记 `<span>`。 */
export function restoreActivityTps(
  activityEl: Element | null,
  knownOriginals: WeakMap<Text, string>,
): void {
  if (activityEl === null) return
  for (const span of activityEl.querySelectorAll(`[${AVG_TPS_ATTR}="true"]`)) {
    const prev = span.previousSibling
    if (prev !== null && prev.nodeType === 3) {
      const original = knownOriginals.get(prev as Text)
      if (original !== undefined && (prev as Text).data === '') {
        ;(prev as Text).data = original
      }
    }
    span.remove()
  }
}

/**
 * 将 `activityEl` 中外显的 TPS 文本改写为 `avgTpsStr`（保留原生语言单位），
 * 若 `avgTpsStr` 为 null 或未找到速度文本节点则还原。
 */
export function applyActivityTpsPatch(
  activityEl: Element | null,
  avgTpsStr: string | null,
  knownOriginals: WeakMap<Text, string>,
): void {
  if (activityEl === null) return
  if (avgTpsStr === null) {
    restoreActivityTps(activityEl, knownOriginals)
    return
  }
  const textNode = findActivityTpsTextNode(activityEl, knownOriginals)
  if (textNode === null) {
    restoreActivityTps(activityEl, knownOriginals)
    return
  }
  if (textNode.data !== '') {
    knownOriginals.set(textNode, textNode.data)
  }
  const original = knownOriginals.get(textNode)
  if (original === undefined || !NUMBER_RE.test(original)) return

  const replaced = original.replace(NUMBER_RE, avgTpsStr)
  if (textNode.data !== '') textNode.data = ''

  let span: HTMLSpanElement
  if (isAvgTpsSpan(textNode.nextSibling)) {
    span = textNode.nextSibling
  } else {
    const doc = activityEl.ownerDocument
    span = doc.createElement('span')
    span.setAttribute(AVG_TPS_ATTR, 'true')
    span.style.color = AVG_TPS_COLOR
    textNode.parentNode?.insertBefore(span, textNode.nextSibling)
  }
  if (span.textContent !== replaced) {
    span.textContent = replaced
  }
}

/**
 * 监听同一 `[data-composer-dock]` 下的原生 `activity` 胶囊，将其外显 TPS 改写为含 TTFT 平均速度。
 * 忽略本插件自身节点（`containerRef`）的流式高频变更，仅响应原生胶囊的变化，卸载时自动还原。
 */
export function usePatchActivityTps(
  containerRef: RefObject<HTMLElement | null>,
  stats: SessionStatsLike | undefined,
): void {
  const avgTps = stats !== undefined ? computeAvgTpsWithTtft(stats) : null
  const avgTpsStr = avgTps !== null ? formatActivityTps(avgTps) : null
  const avgRef = useRef<string | null>(avgTpsStr)
  avgRef.current = avgTpsStr

  const syncRef = useRef<(() => void) | null>(null)

  useEffect(() => {
    const container = containerRef.current
    if (container === null || typeof MutationObserver === 'undefined') return
    const dock = container.closest('[data-composer-dock]')
    if (dock === null) return

    const knownOriginals = new WeakMap<Text, string>()
    let patching = false

    const sync = (): void => {
      if (patching) return
      patching = true
      try {
        const activityEl = dock.querySelector('[data-composer-stat="activity"]')
        applyActivityTpsPatch(activityEl, avgRef.current, knownOriginals)
      } finally {
        patching = false
      }
    }

    syncRef.current = sync
    sync()

    const observer = new MutationObserver((records) => {
      if (patching) return
      // 跳过本插件自身 10Hz 流式读数带来的 DOM 变更。
      if (records.every((record) => container.contains(record.target))) return
      sync()
    })
    observer.observe(dock, { childList: true, subtree: true, characterData: true })

    return () => {
      syncRef.current = null
      observer.disconnect()
      const activityEl = dock.querySelector('[data-composer-stat="activity"]')
      restoreActivityTps(activityEl, knownOriginals)
    }
  }, [containerRef])

  useEffect(() => {
    syncRef.current?.()
  }, [avgTpsStr])
}
