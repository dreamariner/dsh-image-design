// Tag: read-only capsule badge（源自 DSH 官方 ui-primitives，类名 duc- 化）。
//
// 上游来源：packages/client/ui-primitives/src/Tag.tsx @ dsh v0.2.2-rc.1 (66491b05e3)
// 色调枚举与 data-tone 属性选择器机制照抄官方实现。
//
// ⚠ 本仓侧改动（2026-11-29 起，issue 043）：新增 color prop 自定义 accent 色。
// 上游只有固定 tone 枚举；本仓在 inline style 设 --dsh-tag-accent 并打 data-custom
// 标记，CSS 走状态色调同款 tint 公式（文字本色 + 10% 同色薄染）。DSH 升级 re-diff
// 时保留本仓这一层（跟进说明见 docs/wiki/05-DSH升级SOP.md「四之一」，偏离已登记）。
// ── 用法（生成物，勿手改：改 docs/wiki/demos/ 后跑 pnpm skill:usage）
//   import { Tag } from './tag.tsx'
//   <Tag tone="success">已完成</Tag>
//   <Tag tone="danger">失败</Tag>
//   props：tone / color / className / children
// ────────────────────────────────────────────────────────────────────────

import type { CSSProperties, ReactNode } from 'react'
import clsx from 'clsx'
import { css } from './tag-css.ts'

/** Palette selector; each tone names one shipped appearance. */
export type TagTone =
  /** Hairline outline on tertiary text: the read-only default. */
  | 'outline'
  /** Inverted fill: one tag per group that names the current selection. */
  | 'solid'
  /** Platform-gray fill: a neutral fact with no status meaning. */
  | 'neutral'
  /** Text only, no fill: a fact stated more quietly than `neutral`. */
  | 'quiet'
  /** Tinted green: a healthy or enabled state. */
  | 'success'
  /** Tinted blue: informational classification, not health. */
  | 'info'
  /** Tinted amber: attention needed, not yet a failure. */
  | 'warning'
  /** Tinted red: a failure. */
  | 'danger'

/**
 * Render a read-only tag.
 * @param props.tone - which palette to use (default `outline`).
 * @param props.color - 自定义 accent 色（任意 CSS 颜色值），存在时覆盖 tone 的配色：
 *   走状态色调同款 tint 公式（文字 = accent 本色、底色 = 10% 同色薄染），亮暗主题共用。
 *   选亮度中等的色，暗色主题下避免过暗色值；空串视为未提供。
 * @param props.className - extra class for layout placement.
 * @param props.children - the localized label, owned by the render site.
 * @returns the tag element.
 */
export function Tag({ tone = 'outline', color, className, children }: {
  tone?: TagTone
  color?: string | undefined
  // `| undefined` so a caller can forward an optional class straight through
  // under exactOptionalPropertyTypes (a CSS-module lookup is string|undefined).
  className?: string | undefined
  children?: ReactNode
}) {
  // 空串不启用：自定义属性解析失败会让整条声明静默丢弃，宁可回落 tone 配色。
  const accent = color !== undefined && color.trim() !== '' ? color : undefined
  return (
    <span
      className={clsx(css.tag, className)}
      data-tone={tone}
      data-custom={accent === undefined ? undefined : ''}
      style={accent === undefined ? undefined : ({ '--dsh-tag-accent': accent } as CSSProperties)}
    >{children}</span>
  )
}
