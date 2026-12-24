/**
 * 外显胶囊宽度的高水位线纯逻辑，从 React 组件里拆出来便于单测。
 *
 * 读数约 10Hz 刷新，数值位数、槽位内容（实时速度 ↔ 首字延迟 ↔ 平均速度）、`~` 前缀和
 * 千分位都会变。以按钮内容自然宽度为基准维护一个 `minWidth` 下限：
 *   - 出现更宽内容：立刻抬高（不管当前忙不忙）；
 *   - 变短：先不动。只有会话真正空闲（没有进行中的 step）时才启动收缩等待；
 *     仍在生成、等待首字或执行工具时，哪怕内容更短也维持高水位，不启动计时。
 *     这是为了不再出现「每个 step 的等待/工具阶段缩回去、开始吐字又弹回来」的来回跳宽；
 *   - 连续空闲且明显更短满 `PILL_SHRINK_HOLD_MS` 后只收缩一次，落到这段期间见过的
 *     最大自然宽度（而不是当下值，避免刚缩完又被抖动顶开）；等待期间重新忙起来或
 *     内容回到高水位附近就撤销等待。
 *
 * 字体、字号变化和超大数字都由实测自然宽度自动适配，不写死像素魔数。
 */

/** 胶囊按钮左右内边距之和（对应 PILL_STYLE 的 `padding: 1px 8px`）。 */
export const PILL_PADDING_X = 8 * 2

/** 会话连续空闲且内容明显更短满这么久，才收缩一次（毫秒）。 */
export const PILL_SHRINK_HOLD_MS = 3_000

/** 比高水位短不到这么多像素时不当作「明显更短」，避免亚像素取整引发无意义的收缩。 */
export const PILL_SHRINK_MIN_DELTA_PX = 4

export interface PillWidthState {
  /** 当前 minWidth 高水位（px，含左右内边距）；0 表示尚未测量。 */
  readonly width: number
  /** 本段「空闲且明显更短」开始的时间戳（与 `now` 同基准）；null 表示当前没有在等待收缩。 */
  readonly shorterSince: number | null
  /** 本段等待期间见过的最大自然宽度；到点收缩时落到它。 */
  readonly shorterMax: number
}

export const INITIAL_PILL_WIDTH_STATE: PillWidthState = {
  width: 0,
  shorterSince: null,
  shorterMax: 0,
}

export interface PillWidthUpdate {
  readonly state: PillWidthState
  /** 宽度需要改写时给出的新下限；undefined 表示宽度未变。 */
  readonly minWidth?: number
  /** 需要安排一次到点检查的时刻；undefined 表示没有等待中的收缩。 */
  readonly shrinkAt?: number
}

/**
 * 观察一次内容自然宽度，更新高水位与收缩等待。
 * @param state 上一次的状态。
 * @param naturalWidth 内容自然宽度（含按钮左右内边距）。
 * @param now 当前时间戳（毫秒），与 `shrinkAt` 用同一基准。
 * @param allowShrink 会话是否空闲到允许收缩（没有进行中的 step / 生成）。
 *   false 时只响应变宽，不启动收缩等待，已有等待也一并撤销。
 */
export function observePillWidth(
  state: PillWidthState,
  naturalWidth: number,
  now: number,
  allowShrink: boolean,
): PillWidthUpdate {
  if (naturalWidth > state.width) {
    // 更宽内容出现：立刻抬高，正在等待的收缩随之取消。
    return { state: { width: naturalWidth, shorterSince: null, shorterMax: 0 }, minWidth: naturalWidth }
  }
  if (state.width - naturalWidth >= PILL_SHRINK_MIN_DELTA_PX) {
    if (!allowShrink) {
      // 会话仍在进行（生成 / 等待首字 / 工具阶段）：维持高水位，不启动收缩倒计时。
      return state.shorterSince === null
        ? { state }
        : { state: { width: state.width, shorterSince: null, shorterMax: 0 } }
    }
    if (state.shorterSince === null) {
      // 空闲后刚开始变短：只记账并约好到点检查，不马上回缩。
      return {
        state: { width: state.width, shorterSince: now, shorterMax: naturalWidth },
        shrinkAt: now + PILL_SHRINK_HOLD_MS,
      }
    }
    // 等待期间更短内容的自然宽度可能起伏：记下最大值作为收缩目标，到点时刻保持不变。
    const shrinkAt = state.shorterSince + PILL_SHRINK_HOLD_MS
    return naturalWidth > state.shorterMax
      ? { state: { ...state, shorterMax: naturalWidth }, shrinkAt }
      : { state, shrinkAt }
  }
  // 回到高水位附近：撤销等待中的收缩。
  if (state.shorterSince !== null) {
    return { state: { width: state.width, shorterSince: null, shorterMax: 0 } }
  }
  return { state }
}

/**
 * 到点检查：连续空闲且明显更短已满保持期则收缩一次；未满则返回剩余等待时刻。
 * @param state 当前状态。
 * @param now 当前时间戳（毫秒）。
 * @param allowShrink 到点时是否仍处于空闲；若期间重新忙起来则只撤销等待、不收缩。
 */
export function shrinkPillWidth(state: PillWidthState, now: number, allowShrink: boolean): PillWidthUpdate {
  if (state.shorterSince === null) return { state }
  if (!allowShrink) return { state: { width: state.width, shorterSince: null, shorterMax: 0 } }
  const dueAt = state.shorterSince + PILL_SHRINK_HOLD_MS
  if (now < dueAt) return { state, shrinkAt: dueAt }
  const target = state.shorterMax
  if (target <= 0 || target >= state.width) {
    return { state: { width: state.width, shorterSince: null, shorterMax: 0 } }
  }
  return { state: { width: target, shorterSince: null, shorterMax: 0 }, minWidth: target }
}
