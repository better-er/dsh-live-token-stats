import { describe, expect, it } from 'vitest'
import { formatDuration, formatTps } from '../src/client/LiveTokenStatsLine.tsx'
import {
  INITIAL_PILL_WIDTH_STATE,
  PILL_SHRINK_HOLD_MS,
  PILL_SHRINK_MIN_DELTA_PX,
  observePillWidth,
  shrinkPillWidth,
  type PillWidthState,
} from '../src/client/pillWidth.ts'

describe('formatTps 固定一位小数', () => {
  it('整数与整十数保留 .0，不再被吞掉', () => {
    expect(formatTps(53)).toBe('53.0')
    expect(formatTps(60)).toBe('60.0')
    expect(formatTps(0)).toBe('0.0')
  })

  it('小数按一位四舍五入', () => {
    expect(formatTps(53.04)).toBe('53.0')
    expect(formatTps(53.46)).toBe('53.5')
    expect(formatTps(99.9)).toBe('99.9')
  })

  it('100 上下不再切换取整规则，整数位变化只多一位', () => {
    expect(formatTps(99.9)).toBe('99.9')
    expect(formatTps(100)).toBe('100.0')
    expect(formatTps(123.44)).toBe('123.4')
  })

  it('非法值返回空串', () => {
    expect(formatTps(Number.NaN)).toBe('')
    expect(formatTps(-1)).toBe('')
    expect(formatTps(Number.POSITIVE_INFINITY)).toBe('')
  })
})

describe('formatDuration 秒级固定一位小数', () => {
  it('秒级始终带一位小数', () => {
    expect(formatDuration(0)).toBe('0.0s')
    expect(formatDuration(2_300)).toBe('2.3s')
    expect(formatDuration(45_000)).toBe('45.0s')
    expect(formatDuration(59_000)).toBe('59.0s')
  })

  it('满分钟继续用紧凑的 XmYs', () => {
    expect(formatDuration(60_000)).toBe('1m0s')
    expect(formatDuration(162_000)).toBe('2m42s')
  })

  it('非法值返回空串', () => {
    expect(formatDuration(Number.NaN)).toBe('')
    expect(formatDuration(-5)).toBe('')
  })
})

describe('胶囊宽度高水位线', () => {
  const raised = (width: number): PillWidthState => ({ width, shorterSince: null, shorterMax: 0 })
  const idleObserve = (state: PillWidthState, natural: number, now: number) => observePillWidth(state, natural, now, true)
  const busyObserve = (state: PillWidthState, natural: number, now: number) => observePillWidth(state, natural, now, false)

  it('首次测量立刻建立下限，之后没有变化就不返回新宽度', () => {
    const first = idleObserve(INITIAL_PILL_WIDTH_STATE, 200, 1_000)
    expect(first.minWidth).toBe(200)
    expect(first.shrinkAt).toBeUndefined()
    expect(first.state).toEqual(raised(200))

    const again = idleObserve(first.state, 200, 1_100)
    expect(again.minWidth).toBeUndefined()
    expect(again.shrinkAt).toBeUndefined()
    expect(again.state).toBe(first.state)
  })

  it('更宽内容立刻抬高，不等待', () => {
    const update = idleObserve(raised(200), 230, 1_000)
    expect(update.minWidth).toBe(230)
    expect(update.state).toEqual(raised(230))
    expect(update.shrinkAt).toBeUndefined()
  })

  it('空闲时变短不马上回缩：先记下开始时刻，到点后再收缩一次', () => {
    const first = idleObserve(raised(200), 150, 1_000)
    expect(first.minWidth).toBeUndefined()
    expect(first.state).toEqual({ width: 200, shorterSince: 1_000, shorterMax: 150 })
    expect(first.shrinkAt).toBe(1_000 + PILL_SHRINK_HOLD_MS)

    // 保持更短期间重复观察：宽度不动，到点时刻不变（定时器无需重排）。
    const again = idleObserve(first.state, 150, 2_000)
    expect(again.minWidth).toBeUndefined()
    expect(again.shrinkAt).toBe(1_000 + PILL_SHRINK_HOLD_MS)

    // 未到点：不收缩，只告诉调用方还差多少。
    const early = shrinkPillWidth(again.state, 1_000 + PILL_SHRINK_HOLD_MS - 1, true)
    expect(early.minWidth).toBeUndefined()
    expect(early.shrinkAt).toBe(1_000 + PILL_SHRINK_HOLD_MS)

    // 到点：收缩一次到更短内容的自然宽度，并清空等待状态。
    const done = shrinkPillWidth(again.state, 1_000 + PILL_SHRINK_HOLD_MS, true)
    expect(done.minWidth).toBe(150)
    expect(done.state).toEqual(raised(150))
    expect(done.shrinkAt).toBeUndefined()
  })

  it('等待期间更短内容起伏时，收缩目标取期间最大值而不是当下值', () => {
    const first = idleObserve(raised(220), 150, 1_000)
    const second = idleObserve(first.state, 180, 2_000)
    expect(second.state.shorterMax).toBe(180)
    expect(second.state.shorterSince).toBe(1_000)
    expect(second.shrinkAt).toBe(1_000 + PILL_SHRINK_HOLD_MS)

    const done = shrinkPillWidth(second.state, 1_000 + PILL_SHRINK_HOLD_MS, true)
    expect(done.minWidth).toBe(180)
  })

  it('内容回到高水位附近（差距不足阈值）就撤销等待中的收缩', () => {
    const first = idleObserve(raised(200), 150, 1_000)
    const back = idleObserve(first.state, 200 - (PILL_SHRINK_MIN_DELTA_PX - 1), 1_500)
    expect(back.state).toEqual(raised(200))
    expect(back.shrinkAt).toBeUndefined()
    expect(back.minWidth).toBeUndefined()

    // 已撤销后到点也不会收缩。
    const late = shrinkPillWidth(back.state, 1_000 + PILL_SHRINK_HOLD_MS + 100, true)
    expect(late.minWidth).toBeUndefined()
  })

  it('等待期间出现更宽内容则立刻抬高并取消收缩', () => {
    const first = idleObserve(raised(200), 150, 1_000)
    const grown = idleObserve(first.state, 240, 1_500)
    expect(grown.minWidth).toBe(240)
    expect(grown.state).toEqual(raised(240))
    expect(grown.shrinkAt).toBeUndefined()
    const late = shrinkPillWidth(grown.state, 1_000 + PILL_SHRINK_HOLD_MS + 100, true)
    expect(late.minWidth).toBeUndefined()
  })

  it('恰好在阈值处算明显更短，低于阈值不启动等待', () => {
    const below = idleObserve(raised(200), 200 - PILL_SHRINK_MIN_DELTA_PX + 1, 1_000)
    expect(below.state.shorterSince).toBeNull()
    expect(below.shrinkAt).toBeUndefined()

    const at = idleObserve(raised(200), 200 - PILL_SHRINK_MIN_DELTA_PX, 1_000)
    expect(at.state.shorterSince).toBe(1_000)
    expect(at.shrinkAt).toBe(1_000 + PILL_SHRINK_HOLD_MS)
  })

  it('收缩后更长的一段重新出现时，回到立即抬高', () => {
    let state = idleObserve(INITIAL_PILL_WIDTH_STATE, 216, 0).state
    state = shrinkPillWidth(idleObserve(state, 150, 100).state, 100 + PILL_SHRINK_HOLD_MS, true).state
    expect(state.width).toBe(150)
    const regrow = idleObserve(state, 216, 10_000)
    expect(regrow.minWidth).toBe(216)
    expect(regrow.state).toEqual(raised(216))
  })

  describe('会话仍忙时只抬高、不收缩', () => {
    it('生成中/等待首字/工具阶段内容变短：维持高水位，不启动等待', () => {
      const busy = busyObserve(raised(200), 150, 1_000)
      expect(busy.state).toEqual(raised(200))
      expect(busy.minWidth).toBeUndefined()
      expect(busy.shrinkAt).toBeUndefined()
    })

    it('忙时出现更宽内容照样立刻抬高', () => {
      const grown = busyObserve(raised(200), 240, 1_000)
      expect(grown.minWidth).toBe(240)
      expect(grown.state).toEqual(raised(240))
    })

    it('等待收缩期间重新忙起来：撤销等待，到点也不收缩', () => {
      const waiting = idleObserve(raised(200), 150, 1_000)
      expect(waiting.shrinkAt).toBeDefined()

      const busyAgain = busyObserve(waiting.state, 150, 1_500)
      expect(busyAgain.state).toEqual(raised(200))
      expect(busyAgain.shrinkAt).toBeUndefined()
      expect(busyAgain.minWidth).toBeUndefined()

      const late = shrinkPillWidth(busyAgain.state, 1_000 + PILL_SHRINK_HOLD_MS + 500, false)
      expect(late.minWidth).toBeUndefined()
      expect(late.state).toEqual(raised(200))
    })

    it('定时器到点时已重新忙：只撤销等待、不收缩', () => {
      const waiting = idleObserve(raised(200), 150, 1_000)
      const late = shrinkPillWidth(waiting.state, 1_000 + PILL_SHRINK_HOLD_MS + 1, false)
      expect(late.minWidth).toBeUndefined()
      expect(late.state).toEqual(raised(200))
    })

    it('每个 step 的等待/工具阶段都短于保持期：整轮期间宽度只升不缩', () => {
      // 开始吐字：从较窄的首字延迟态顶到实时速度态
      let state = busyObserve(raised(160), 200, 0).state
      expect(state.width).toBe(200)
      // 网络抖动导致 liveRate 过期，回退成首字延迟（变短），但仍在生成
      state = busyObserve(state, 150, 100).state
      expect(state).toEqual(raised(200))
      // 流恢复，实时速度回来
      state = busyObserve(state, 200, 200).state
      expect(state).toEqual(raised(200))
      // 进入工具阶段（step 未结束，仍算忙），内容换成较短的结算读数
      state = busyObserve(state, 170, 300).state
      expect(state).toEqual(raised(200))
      // 再进入下一步等待首字，仍然不收缩
      state = busyObserve(state, 140, 400).state
      expect(state).toEqual(raised(200))
      // 一轮真正结束、空闲满保持期后才收缩一次
      const idle = idleObserve(state, 140, 1_000)
      expect(idle.shrinkAt).toBe(1_000 + PILL_SHRINK_HOLD_MS)
      const done = shrinkPillWidth(idle.state, 1_000 + PILL_SHRINK_HOLD_MS, true)
      expect(done.minWidth).toBe(140)
    })
  })
})
