// Select: 自绘下拉（本仓自有组件，shadcn select 同构）。
//
// 041 起不再渲染原生 <select>：Windows / Linux 上展开的选项列表是页面外的系统控件，
// 页面 CSS 只有 select 自身 background、option 的 color、color-scheme 三个口子
// （039 / 040 两轮实测），弹层圆角、条目 hover、分组、开合动画永远做不了。
// 本实现把弹层搬回页面 DOM（portal 到 body，combobox 同款锚定），样式全可控，
// 平台差异问题从根上消失。原生 select 白送的行为按 WAI-ARIA listbox 模式手工补齐：
// 键盘走查（Arrow/Home/End 环绕、跳过 disabled，对齐 SegmentedControl 标准）、
// typeahead（挂 IME composition 守卫）、Escape 关闭且焦点归还触发器
// （preventDefault 让 modal-layer 的 Escape 让路，弹层在 Modal 内只关自己）。
//
// 兼容性：onChange 保持原生事件形状（event.target.value），消费端 drop-in 无需改写；
// options 新增 disabled 字段（原生 option 的 disabled 同义）。ref 指向触发按钮，
// focus() 等焦点操作可用；原生 select 的 .value 读取不再有意义。
// 锚定 / 外点关闭 / composition / 焦点归还复用本仓的官方行为模块。
// ── 用法（生成物，勿手改：改 docs/wiki/demos/ 后跑 pnpm skill:usage）
//   import { Select } from './select.tsx'
//   <Select value={value} onChange={(event) => setValue(event.target.value)}
//   options={[{ value: 'all', label: '全部' }, …]} />
//   props：options / className / value / defaultValue / onChange / disabled
// ────────────────────────────────────────────────────────────────────────

import { forwardRef, useEffect, useId, useRef, useState } from 'react'
import type { ButtonHTMLAttributes, KeyboardEvent as ReactKeyboardEvent } from 'react'
import { createPortal } from 'react-dom'
import clsx from 'clsx'
import { css } from './select-css.ts'
import { useAnchoredPosition } from './use-anchored-position.ts'
import { useDismissOnOutsidePointer } from './use-dismiss-on-outside-pointer.ts'
import { observeComposition } from './keyboard-composition.ts'
import { focusWithoutRing } from './focus.ts'
import { IconChevronDownOutlineRegular } from './icons.tsx'

/** One option of a {@link Select}. */
export interface SelectOption {
  value: string
  label: string
  /** 该项拒绝选中（原生 option 的 disabled 同义）：键盘走查跳过、点击无效。 */
  disabled?: boolean
}

/** 兼容原生 onChange 的事件形状：消费端读 event.target.value，代码不用改。 */
export interface SelectChangeEvent {
  target: { value: string }
}

export type SelectProps = {
  /** 选项列表；空列表时触发器不可展开，value 为空串是合法选项值。 */
  options: readonly SelectOption[]
  className?: string | undefined
  value?: string | undefined
  defaultValue?: string | undefined
  onChange?: ((event: SelectChangeEvent) => void) | undefined
  disabled?: boolean | undefined
} & Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'children' | 'onChange' | 'value' | 'defaultValue' | 'disabled' | 'type'>

/** The keys that walk the open listbox, per the WAI-ARIA listbox pattern. */
type WalkKey = 'ArrowDown' | 'ArrowUp' | 'Home' | 'End'

/** typeahead 连打窗口：超时后缓冲串清空，从当前项重新匹配。 */
const TYPEAHEAD_RESET_MS = 500

/**
 * 打开态的键盘走查：箭头跳到最近的可用项并环绕，Home / End 到首尾可用项
 * （对齐 SegmentedControl 的 WAI-ARIA tabs 标准，纵向键位）。
 */
function walkEnabled(options: readonly SelectOption[], from: number, key: WalkKey): number {
  const count = options.length
  if (key === 'Home') {
    for (let i = 0; i < count; i += 1) if (options[i]?.disabled !== true) return i
    return -1
  }
  if (key === 'End') {
    for (let i = count - 1; i >= 0; i -= 1) if (options[i]?.disabled !== true) return i
    return -1
  }
  const step = key === 'ArrowDown' ? 1 : -1
  for (let offset = 1; offset < count; offset += 1) {
    const index = (((from + step * offset) % count) + count) % count
    if (options[index]?.disabled !== true) return index
  }
  return from
}

/**
 * Render a self-drawn dropdown: the trigger is a combobox button, the option
 * list is a body-portaled listbox anchored under it.
 * @param props.options - the options to render, in display order.
 * @param props.value - the selected option's value; controlled when given.
 * @param props.defaultValue - the uncontrolled initial value.
 * @param props.onChange - called with a native-shaped event (`event.target.value`).
 * @param props.disabled - lock the trigger and keep the list closed.
 * @param ref - the trigger button; focus / blur 手工管理时可用.
 * @returns a wrapper span holding the trigger and its portaled option list.
 */
export const Select = forwardRef<HTMLSelectElement, SelectProps>(function Select({
  options, className, value: valueProp, defaultValue = '', onChange, disabled = false, ...rest
}, ref) {
  const [uncontrolled, setUncontrolled] = useState(defaultValue)
  const value = valueProp ?? uncontrolled
  const [open, setOpen] = useState(false)
  const [active, setActive] = useState(-1)
  const rootRef = useRef<HTMLSpanElement>(null)
  const panelRef = useRef<HTMLDivElement>(null)
  const triggerRef = useRef<HTMLButtonElement | null>(null)
  const typeBufferRef = useRef('')
  const typedAtRef = useRef(0)
  const compositionRef = useRef<ReturnType<typeof observeComposition> | null>(null)
  const listId = useId()

  const selected = options.find(option => option.value === value)
  const position = useAnchoredPosition({ open, anchorRef: rootRef, panelRef, side: 'bottom', align: 'start', gap: 4, margin: 8, minWidthFromAnchor: true })
  // 外点关闭只认 pointerdown：滚轮滚动不收起，弹层由锚定钩子实时跟随
  // （2026-11-29 决策：非模态 + 跟随重锚，与 combobox / popover 家族一致，见 issue 041）。
  useDismissOnOutsidePointer(rootRef, open, setOpen, panelRef)

  // IME composition 守卫：合成期间的 keydown（keyCode 229）不参与走查与 typeahead。
  useEffect(() => {
    if (!open) return
    compositionRef.current = observeComposition(document)
    return () => { compositionRef.current?.dispose(); compositionRef.current = null }
  }, [open])

  // 激活项跟随滚动：走查与 typeahead 跳转后保证可见（jsdom 没有 scrollIntoView，存在才调）。
  useEffect(() => {
    if (!open || active < 0) return
    const node = panelRef.current?.children[active]
    if (node instanceof HTMLElement && typeof node.scrollIntoView === 'function') node.scrollIntoView({ block: 'nearest' })
  }, [open, active])

  // 转发的 ref 指向触发按钮；类型保持 HTMLSelectElement（消费端既有的 useRef 类型不断）。
  const setTriggerRef = (node: HTMLButtonElement | null): void => {
    triggerRef.current = node
    if (typeof ref === 'function') ref(node as unknown as HTMLSelectElement)
    else if (ref !== null) ref.current = node as unknown as HTMLSelectElement
  }

  const openPopup = (): void => {
    if (disabled || options.length === 0) return
    const selectedIndex = options.findIndex(option => option.value === value && option.disabled !== true)
    const initial = selectedIndex >= 0 ? selectedIndex : options.findIndex(option => option.disabled !== true)
    setActive(initial)
    setOpen(true)
  }

  const commit = (option: SelectOption): void => {
    if (option.disabled === true) return
    setUncontrolled(option.value)
    onChange?.({ target: { value: option.value } })
    setOpen(false)
    // 点击路径焦点会落在条目按钮（Chromium）上，弹层一收焦点就悬空；归还触发器。
    const trigger = triggerRef.current
    if (trigger !== null && document.activeElement !== trigger) focusWithoutRing(trigger, { preventScroll: true })
  }

  const handleKeyDown = (event: ReactKeyboardEvent<HTMLElement>): void => {
    if (disabled) return
    if (compositionRef.current?.guards(event.nativeEvent) === true) return
    if (!open) {
      if (event.key === 'Enter' || event.key === ' ' || event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault()
        openPopup()
      }
      return
    }
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp' || event.key === 'Home' || event.key === 'End') {
      event.preventDefault()
      setActive(current => walkEnabled(options, current, event.key as WalkKey))
    } else if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault()
      const option = options[active]
      if (option !== undefined) commit(option)
    } else if (event.key === 'Escape') {
      // preventDefault：modal-layer 的 bubble 监听看到 defaultPrevented 就让路，
      // 弹层在 Modal 内时 Escape 只关弹层不关 Modal（官方 Menu 的同款机制）。
      event.preventDefault()
      setOpen(false)
    } else if (event.key === 'Tab') {
      setOpen(false) // 让焦点自然离开，弹层跟着收
    } else if (event.key.length === 1 && !event.ctrlKey && !event.metaKey && !event.altKey) {
      // typeahead：窗口内连打的字符拼起来，从当前项向后找首个以它开头的可用项。
      const now = Date.now()
      const buffer = (now - typedAtRef.current <= TYPEAHEAD_RESET_MS ? typeBufferRef.current : '') + event.key.toLowerCase()
      typeBufferRef.current = buffer
      typedAtRef.current = now
      const count = options.length
      for (let offset = 1; offset <= count; offset += 1) {
        const index = (((active + offset) % count) + count) % count
        const candidate = options[index]
        if (candidate !== undefined && candidate.disabled !== true && candidate.label.toLowerCase().startsWith(buffer)) {
          setActive(index)
          break
        }
      }
    }
  }

  return (
    <span ref={rootRef} className={clsx(css.wrap, disabled && css.disabled, className)}>
      <button
        {...rest}
        ref={setTriggerRef}
        type="button"
        role="combobox"
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={open ? listId : undefined}
        aria-activedescendant={open && active >= 0 ? `${listId}-${active}` : undefined}
        className={css.trigger}
        disabled={disabled}
        onClick={() => (open ? setOpen(false) : openPopup())}
        onKeyDown={handleKeyDown}
      >
        <span className={css.value}>{selected?.label ?? ''}</span>
        <IconChevronDownOutlineRegular size={14} className={clsx(css.chevron, open && css.chevronOpen)} />
      </button>
      {open && createPortal(
        <div ref={panelRef} id={listId} role="listbox" className={css.list}
          style={position ?? undefined} onKeyDown={handleKeyDown}>
          {options.map((option, index) => (
            <button
              key={option.value}
              type="button"
              role="option"
              id={`${listId}-${index}`}
              aria-selected={option.value === value}
              aria-disabled={option.disabled === true || undefined}
              data-active={index === active || undefined}
              className={css.option}
              onMouseEnter={() => { if (option.disabled !== true) setActive(index) }}
              onClick={() => commit(option)}
            >
              {option.label}
            </button>
          ))}
        </div>,
        document.body,
      )}
    </span>
  )
})
