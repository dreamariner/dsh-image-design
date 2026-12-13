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
// value / options[].value / defaultValue 与原生 select 一致接受 number（内部按
// DOM 语义归一为 string 匹配，event.target.value 恒为 string，2026-11-30 补，
// 某消费端迁移实证 number 选项是常态）；options 新增 disabled 字段（原生 option 的
// disabled 同义）。ref 指向触发按钮，focus() 等焦点操作可用；原生 select 的
// .value 读取不再有意义。
//
// 级联子菜单（2026-12-03，issue 047）：options[].children 挂上子弹后，一级项
// 变成「可展开的父项」—— 鼠标悬停该项，子弹菜单贴着它的**右侧**展开（顶边对齐
// 那一行，经典级联菜单的落位），换一级项子弹跟着换，移出有 200ms 指针宽限
// （Menu 家族同款）。选子弹时 onChange 报 level 2 并带 parentValue；触发器显示的
// 仍是一级项的名字（值落在子弹上时回溯到它所属的一级项）。
//
// **值契约（2026-12-03 定，强制）**：级联下拉的 value / defaultValue 必须用路径
// 数组 `['一级值']` / `['一级值','子项值']`，传单值抛错；平铺下拉照旧传单值。
// 理由：单值在级联里无法区分层级，一级项与子项 id 撞号时只能猜，猜错的表现是
// 「触发器显示另一组的名字」。层级由消费端声明后，组件零猜测。
//
// 锚定 / 外点关闭 / composition / 焦点归还复用本仓的官方行为模块。
// ── 用法（生成物，勿手改：改 docs/wiki/demos/ 后跑 pnpm skill:usage）
//   import { Select } from './select.tsx'
//   <Select value={value} onChange={(event) => setValue(event.target.value)}
//   options={[{ value: 'all', label: '全部' }, …]} />
//   props：options / className / value / defaultValue / onChange / disabled / valueLabel
// ────────────────────────────────────────────────────────────────────────

import { forwardRef, useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from 'react'
import type { ButtonHTMLAttributes, KeyboardEvent as ReactKeyboardEvent } from 'react'
import { createPortal } from 'react-dom'
import clsx from 'clsx'
import { css } from './select-css.ts'
import { useAnchoredPosition } from './use-anchored-position.ts'
import { useDismissOnOutsidePointer } from './use-dismiss-on-outside-pointer.ts'
import { usePointerGrace } from './pointer-grace.ts'
import { observeComposition } from './keyboard-composition.ts'
import { focusWithoutRing } from './focus.ts'
import { IconChevronDownOutlineRegular, IconChevronRightOutlineRegular } from './icons.tsx'

/** 单个选项值：与原生 option 一致接受 number（DOM 语义：取值时恒为 string）。 */
export type SelectValue = string | number

/**
 * 选中值的**层级路径**：`['life']` = 一级项；`['life', 'rent']` = 「生活」下的「房租」。
 *
 * 级联下拉（选项挂了 children）**必须**用这个形态；平铺下拉也可以用（等价于单值）。
 * 层级写死在值里，选择就没有不确定性：组件不需要猜「这个 id 是哪一层的」，
 * 一级项与子项 id 撞号（消费端两套自增序列各走各的，如一级项 id 3 与子项 id 3 同号）
 * 也不会认错组。
 */
export type SelectValuePath = readonly [SelectValue] | readonly [SelectValue, SelectValue]

/** One option of a {@link Select}. */
export interface SelectOption {
  /** 与原生 option 一致接受 number（DOM 语义：取值时恒为 string，见 {@link SelectChangeEvent}）。 */
  value: SelectValue
  label: string
  /** 该项拒绝选中（原生 option 的 disabled 同义）：键盘走查跳过、点击无效。 */
  disabled?: boolean
  /**
   * 级联子项（2026-12-03）：给了就是**可展开的父项** —— 鼠标悬停该项时，
   * 二级菜单贴着它的**右侧**展开（经典级联菜单：悬停一级 → 二级在右）。
   * 子项被选中时 onChange 报 level 2，并带上所属一级项的值。
   *
   * ⚠ 挂了 children 即进入**级联契约**：`value` / `defaultValue` 必须传路径数组
   *   （`['一级值']` / `['一级值','子项值']`），传单值会抛错（层级无法推断）。
   */
  children?: readonly SelectChildOption[]
}

/** 级联的二级选项：悬停一级项后弹在它右侧的那组。 */
export interface SelectChildOption {
  /** 与原生 option 一致接受 number（DOM 语义：取值时恒为 string）。 */
  value: SelectValue
  label: string
  /** 该项拒绝选中：点击无效、键盘走查跳过。 */
  disabled?: boolean
}

/** 兼容原生 onChange 的事件形状：消费端读 event.target.value，代码不用改。
 *  target.value 恒为 string（DOM 语义），消费端要数字自己 Number()。
 *
 *  ⚠ 级联附加位（旧消费端不读它们，行为一字不变）：
 *    · level / parentValue：只描述「这次点了哪一层」，是**事件**信息，不是状态；
 *    · path：选中值的完整层级路径（`[一级值]` 或 `[一级值, 子项值]`）。
 *      **状态请存这个**，回传给 `value` 即无歧义；只存 target.value 会遇到
 *      一级项与子项 id 撞号时无法分辨层级的问题。
 */
export interface SelectChangeEvent {
  target: { value: string }
  /** 选中的层级：1 = 一级项；2 = 级联子项。 */
  level?: 1 | 2
  /** 级联子项所属的一级项的值（level 2 时有值）。 */
  parentValue?: string
  /** 选中值的层级路径；状态存这个，别存 target.value（见类型注释）。 */
  path?: SelectValuePath
}

export type SelectProps = {
  /** 选项列表；空列表时触发器不可展开，value 为空串是合法选项值。 */
  options: readonly SelectOption[]
  className?: string | undefined
  /**
   * 当前值。
   *   · **平铺下拉**（没有 children）：传单值（string | number），与原生 select 一致，
   *     内部按字符串语义匹配。也接受单元素路径数组（等价）。
   *   · **级联下拉**（任一选项挂了 children）：**必须**传路径数组
   *     （{@link SelectValuePath}）—— `['life']` 选一级项，`['life','rent']` 选它下面的子项。
   *     层级由消费端声明，一级项与子项 id 撞号也不会认错。传单值会抛错：
   *     单值在级联里必然有歧义，组件不猜。
   */
  value?: SelectValue | SelectValuePath | undefined
  /** 非受控初始值，形态约束同 {@link SelectProps.value}。 */
  defaultValue?: SelectValue | SelectValuePath | undefined
  onChange?: ((event: SelectChangeEvent) => void) | undefined
  disabled?: boolean | undefined
  /**
   * 触发器显示的文本（2026-12-03）：给了就用它，不给按选项标签算。
   * 级联场景常用 —— 值落在子弹上时，默认显示的是它所属的一级项的名字，
   * 消费端要显示「一级/二级」这种组合文本时用这个 prop 接管。
   */
  valueLabel?: string | undefined
} & Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'children' | 'onChange' | 'value' | 'defaultValue' | 'disabled' | 'type'>

/** The keys that walk the open listbox, per the WAI-ARIA listbox pattern. */
type WalkKey = 'ArrowDown' | 'ArrowUp' | 'Home' | 'End'

/** typeahead 连打窗口：超时后缓冲串清空，从当前项重新匹配。 */
const TYPEAHEAD_RESET_MS = 500

/** 子弹菜单与一级项之间的缝（与 Menu 家族 SUBMENU_GAP 同款）。 */
const CHILD_GAP = 4
/** 浮层离视口边缘的留白（与锚定钩子的 margin 同款）。 */
const VIEWPORT_MARGIN = 8

/** 解析后的选中态：命中的一级项下标 + 命中的子项下标（没选子项为 -1）。 */
export interface ResolvedSelection {
  /** 命中的一级项下标；没命中为 -1。 */
  topIndex: number
  /** 命中的子项下标（在该一级项的 children 里）；没选子项为 -1。 */
  childIndex: number
  /** 命中的一级项值（按字符串）；没命中为 undefined。 */
  topValue: string | undefined
  /** 命中的子项值（按字符串）；没选子项为 undefined。 */
  childValue: string | undefined
}

/** 空选中态：什么都没选中。 */
const NO_SELECTION: ResolvedSelection = { topIndex: -1, childIndex: -1, topValue: undefined, childValue: undefined }

/** 把任意形态的值规整成字符串数组（数组取前两位，多余忽略）。 */
function toPath(value: SelectValue | readonly SelectValue[] | undefined): string[] {
  if (value === undefined) return []
  if (Array.isArray(value)) return (value as readonly SelectValue[]).slice(0, 2).map(item => String(item))
  return [String(value as SelectValue)]
}

/** 把内部字符串路径转回对外的只读元组形态。 */
function toPathTuple(path: readonly string[]): SelectValuePath {
  return (path.length >= 2 ? [path[0] as string, path[1] as string] : [path[0] as string]) as unknown as SelectValuePath
}

/**
 * 把「值」解析成明确的选中态。
 *
 * **两种下拉，两套契约（2026-12-03 起强制区分）**：
 *
 * · **级联下拉**（任一选项挂了非空 children）：`value` **必须是路径数组**。
 *   `['a']` 只认一级项 a，`['a','b']` 只认 a 下面的子项 b。层级由消费端声明，
 *   组件零猜测 —— 一级项与子项 id 撞号（消费端两套自增序列各走各的）也不会认错。
 *   传单值直接抛错：单值在级联里必然有歧义（`'3'` 可能是某个一级项 3，也可能是某个一级项
 *   下的子项 3），猜哪一边都会在另一种用法下错到别的组，所以不允许。
 *
 * · **平铺下拉**（没有任何 children）：`value` 照旧传单值，与原生 select 一致。
 *   （也接受单元素路径数组，两者等价，等价于按一级项匹配。）
 *
 * ⚠ 判据必须是**原始入参是否为数组**，不能看规整后的长度：单值 '3' 与路径
 *   ['3'] 规整后都是长度 1，混为一谈会让 ['3'] 退化成单值语义（2026-12-03 实测踩到）。
 *
 * @param options - 一级选项列表。
 * @param value - 当前值：平铺下拉为单值，级联下拉必须是路径数组。
 * @returns 解析出的选中态；没命中或值为空返回 {@link NO_SELECTION}。
 * @throws 级联下拉给了单值时抛错（不做有歧义的猜测）。
 */
export function resolveValuePath(options: readonly SelectOption[], value: SelectValue | readonly SelectValue[] | undefined): ResolvedSelection {
  if (value === undefined) return NO_SELECTION
  const isPathForm = Array.isArray(value)
  const path = toPath(value)
  // 空值 = 未选择（'' 是 defaultValue 的默认值，也允许消费端用它表示「还没选」）
  if (path.length === 0 || path[0] === '') return NO_SELECTION

  // ── 路径形态：层级已声明，逐层精确匹配（平铺下拉也吃这个形态）──────────
  if (isPathForm) {
    const topWanted = path[0] as string
    const topIndex = options.findIndex(option => String(option.value) === topWanted && option.disabled !== true)
    if (topIndex < 0) return NO_SELECTION
    // 长度 1 的路径 = 只选了一级项，不看子项（这正是 ['3'] 不被子项 3 抢的原因）
    const childWanted = path[1]
    if (childWanted === undefined) {
      return { topIndex, childIndex: -1, topValue: topWanted, childValue: undefined }
    }
    const children = options[topIndex]?.children ?? []
    const childIndex = children.findIndex(childOption => String(childOption.value) === childWanted && childOption.disabled !== true)
    // 子项没命中时仍认这个一级项（值可能过期，至少高亮正确的组而不是乱跳到别的组）
    return { topIndex, childIndex, topValue: topWanted, childValue: childIndex >= 0 ? childWanted : undefined }
  }

  // ── 单值形态：只有平铺下拉允许 ──────────────────────────────────────
  const cascade = options.some(option => option.children !== undefined && option.children.length > 0)
  if (cascade) {
    throw new Error(
      '[select] 级联下拉（选项挂了 children）的 value 必须是路径数组：'
      + `一级项传 ['${String(value)}']，子项传 ['一级项值', '子项值']。`
      + `收到单值 ${JSON.stringify(value)} —— 单值在级联里无法区分层级（一级项与子项 id 可能撞号），不做猜测。`,
    )
  }
  const single = path[0] as string
  const topIndex = options.findIndex(option => String(option.value) === single && option.disabled !== true)
  return topIndex >= 0
    ? { topIndex, childIndex: -1, topValue: single, childValue: undefined }
    : NO_SELECTION
}

/**
 * 造一个「子弹面板落在 panelLeft」的锚点矩形。
 * 锚定钩子按 side=right 算 left = 锚点.right + gap，所以锚点.right 要先减去这道缝。
 * @param panelLeft - 子弹面板想要的左边缘（视口坐标）。
 * @param row - 被悬停那一行的矩形（顶边与它对齐，宽度只是拿来凑矩形的其余边）。
 * @returns 交给锚定钩子的锚点矩形。
 */
function anchorForPanelLeft(panelLeft: number, row: DOMRect): DOMRect {
  const right = panelLeft - CHILD_GAP
  return new DOMRect(right - row.width, row.top, row.width, row.height)
}

/**
 * 打开态的键盘走查：箭头跳到最近的可用项并环绕，Home / End 到首尾可用项
 * （对齐 SegmentedControl 的 WAI-ARIA tabs 标准，纵向键位）。
 */
function walkEnabled(options: readonly { disabled?: boolean | undefined }[], from: number, key: WalkKey): number {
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
  options, className, value: valueProp, defaultValue = '', onChange, disabled = false,
  valueLabel, ...rest
}, ref) {
  // 非受控态：**保留消费端给的原始形态**（单值 or 数组），而不是先转成数组 ——
  // 否则级联的「单值必须抛错」检查看不到原始形态（'life' 与 ['life'] 都会变成
  // 长度 1 的数组，2026-12-03 实测踩到）。用户点选后写入的永远是路径数组。
  const [uncontrolled, setUncontrolled] = useState<SelectValue | readonly SelectValue[]>(() => defaultValue)
  const selection = resolveValuePath(options, valueProp === undefined ? uncontrolled : valueProp)
  // 子项命中值（触发器回溯、aria-selected 都用它）：没选子项时为 undefined。
  const activeChildValue = selection.childValue
  // 展开态：组件自管（外点关闭 / Escape / 点触发器三条路径都经 setOpen）。
  const [open, setOpen] = useState(false)
  const [active, setActive] = useState(-1)
  // ── 级联（2026-12-03）─────────────────────────────────────────────────
  // child = 当前展开子菜单的一级项 + 它的屏幕矩形 + 子弹菜单该放哪边
  // （'right' 贴那一行右侧；右边放不下翻成 'left'，贴一级列表的左侧）；
  // childActive = 子菜单里的键盘激活项；childFocus = 是否要把焦点送进子菜单。
  const [child, setChild] = useState<{ option: SelectOption; index: number; rect: DOMRect } | null>(null)
  const [childActive, setChildActive] = useState(-1)
  const [childFocus, setChildFocus] = useState(false)
  const rootRef = useRef<HTMLSpanElement>(null)
  const panelRef = useRef<HTMLDivElement>(null)
  const childPanelRef = useRef<HTMLDivElement>(null)
  /** 子弹面板的外壳：外点判定把它算作「内部」（两项弹层 portal 到 body 后需要一个共同边界）。 */
  const portalRef = useRef<HTMLDivElement>(null)
  const triggerRef = useRef<HTMLButtonElement | null>(null)
  const typeBufferRef = useRef('')
  const typedAtRef = useRef(0)
  const compositionRef = useRef<ReturnType<typeof observeComposition> | null>(null)
  const listId = useId()

  // 开合瞬间定初始激活项：受控展开时外部把 open 置 true 也得算（不能只靠 openPopup）。
  // 依赖只挂 open：options / value 走 ref 读最新，消费端每次渲染换新数组也不会不停重置。
  const optionsRef = useRef(options)
  optionsRef.current = options
  // 解析结果走 ref 读最新：依赖只挂 open，消费端每次渲染换新数组也不会不停重置。
  const selectionRef = useRef(selection)
  selectionRef.current = selection
  useLayoutEffect(() => {
    if (!open) return
    const list = optionsRef.current
    const selectedIndex = selectionRef.current.topIndex
    setActive(selectedIndex >= 0 ? selectedIndex : list.findIndex(option => option.disabled !== true))
  }, [open])
  // 一级列表收起时子弹必须跟着收：外点 / 点触发器 / Escape 三条路径都会把 open
  // 置 false，若只在 commit 里收，悬停展开过的子弹会作为孤立浮层留在页面上
  // （2026-12-03 审计实测：点触发器收起后剩 1 个 listbox，Escape 收起后剩 1 个）。
  useLayoutEffect(() => {
    if (open) return
    setChild(null)
    setChildActive(-1)
  }, [open])

  // 触发器文案：命中的一级项标签（值落在子项上时显示它所属的一级项）。
  const selectedTop = selection.topIndex >= 0 ? options[selection.topIndex] : undefined
  // 消费端给了 valueLabel 就用它（级联场景要显示「一级/二级」这种组合文本）。
  const displayLabel = valueLabel ?? selectedTop?.label ?? ''
  const position = useAnchoredPosition({ open, anchorRef: rootRef, panelRef, side: 'bottom', align: 'start', gap: 4, margin: 8, minWidthFromAnchor: true })
  // 外点关闭只认 pointerdown：滚轮滚动不收起，弹层由锚定钩子实时跟随
  // （2026-11-29 决策：非模态 + 跟随重锚，与 combobox / popover 家族一致，见 issue 041）。
  // 两个弹层（一级列表 + 级联子弹）都挂在同一个 wrapper 里，所以这里把 wrapper
  // 当作「内部」交给钩子：只传 panelRef 的话，点子弹的 pointerdown 会被判成外点，
  // 整个下拉在 click 落下来之前就收了（2026-12-03 审计实测，真实鼠标序列点不中子弹）。
  useDismissOnOutsidePointer(rootRef, open, setOpen, portalRef)

  // ── 级联的子菜单 ──────────────────────────────────────────────────────
  const closeChild = useCallback((): void => {
    setChild(null)
    setChildActive(-1)
  }, [])
  // 指针从一级项移到右侧子菜单要跨一道缝：宽限 200ms 让它走得到（Menu 家族同款）。
  const { arm: armChildClose, cancel: cancelChildClose } = usePointerGrace(closeChild)
  // 子弹菜单的锚点：**每次定位都按当前几何现算**，不缓存判断结果。
  // 落位规则：默认贴被悬停那一行的右边（顶边对齐那一行）；右边放不下就整块
  // 挪到一级列表的左侧（右边缘贴列表左边缘，留一道缝）；两边都放不下才留在
  // 右边，由锚定钩子夹回视口内。
  //
  // ⚠ 为什么现算：侧滑面板入场有动画，悬停那一刻列表可能还在动，量到的行
  //  坐标是偏的（按它判断会误翻到左边）。锚定钩子每次重定位都会调这个回调，
  //  几何一变就重新判 —— 位置跟着列表走，不会停在错的一侧。
  const childAnchorRect = useCallback((): DOMRect | null => {
    if (child === null) return null
    // 悬停那行的当前矩形（列表在动就取最新的）
    const node = panelRef.current?.children[child.index]
    const row = node instanceof HTMLElement ? node.getBoundingClientRect() : child.rect
    const width = childPanelRef.current?.offsetWidth ?? 0
    const viewport = window.visualViewport?.width ?? window.innerWidth
    const list = panelRef.current?.getBoundingClientRect()
    const listLeft = list?.left ?? row.left
    const fitsRight = row.right + CHILD_GAP + width + VIEWPORT_MARGIN <= viewport
    if (fitsRight) return anchorForPanelLeft(row.right + CHILD_GAP, row)
    const fitsLeft = listLeft - CHILD_GAP - width - VIEWPORT_MARGIN >= 0
    if (!fitsLeft) return anchorForPanelLeft(row.right + CHILD_GAP, row)
    return anchorForPanelLeft(listLeft - CHILD_GAP - width, row)
  }, [child])
  const childPosition = useAnchoredPosition({
    open: child !== null,
    anchorRef: rootRef,
    panelRef: childPanelRef,
    side: 'right',
    align: 'start',
    gap: CHILD_GAP,
    margin: VIEWPORT_MARGIN,
    getAnchorRect: childAnchorRect,
  })
  // 子菜单的外点关闭：点它自己内部不算，点别处（含一级列表）收掉。
  useDismissOnOutsidePointer(childPanelRef, child !== null, closeChild, childPanelRef)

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

  // 键盘走进子菜单：把焦点送进子菜单的第一项（鼠标悬停不抢焦点）。
  useEffect(() => {
    if (child === null || !childFocus) return
    const first = childPanelRef.current?.querySelector<HTMLButtonElement>('button:not([aria-disabled="true"])')
    first?.focus()
    setChildFocus(false)
  }, [child, childFocus])

  // 转发的 ref 指向触发按钮；类型保持 HTMLSelectElement（消费端既有的 useRef 类型不断）。
  const setTriggerRef = (node: HTMLButtonElement | null): void => {
    triggerRef.current = node
    if (typeof ref === 'function') ref(node as unknown as HTMLSelectElement)
    else if (ref !== null) ref.current = node as unknown as HTMLSelectElement
  }

  const openPopup = (): void => {
    if (disabled || options.length === 0) return
    const selectedIndex = selection.topIndex
    const initial = selectedIndex >= 0 ? selectedIndex : options.findIndex(option => option.disabled !== true)
    setActive(initial)
    closeChild()
    setOpen(true)
  }

  const commit = (option: SelectOption): void => {
    if (option.disabled === true) return
    // 非受控态存路径形态：选一级项就是长度 1 的路径，层级从此不再靠猜。
    setUncontrolled([String(option.value)])
    // DOM 语义：原生 select 的 event.target.value 恒为 string，数字选项也按字符串出
    onChange?.({ target: { value: String(option.value) }, level: 1, path: [String(option.value)] })
    closeChild()
    setOpen(false)
    // 点击路径焦点会落在条目按钮（Chromium）上，弹层一收焦点就悬空；归还触发器。
    const trigger = triggerRef.current
    if (trigger !== null && document.activeElement !== trigger) focusWithoutRing(trigger, { preventScroll: true })
  }

  // ── 级联的动作 ────────────────────────────────────────────────────────
  /** 展开某个一级项的子菜单：矩形取那一行在屏幕上的位置（子菜单贴它右侧）。 */
  const openChildFor = (option: SelectOption, index: number, rect: DOMRect, focus: boolean): void => {
    cancelChildClose()
    setChild({ option, index, rect })
    const children = option.children ?? []
    // 只有这个一级项正是当前选中项的父项时，才把子项高亮到选中那一行。
    const isSelectedParent = String(option.value) === selection.topValue
    const selectedChild = isSelectedParent
      ? children.findIndex(childOption => String(childOption.value) === activeChildValue && childOption.disabled !== true)
      : -1
    setChildActive(selectedChild >= 0 ? selectedChild : children.findIndex(childOption => childOption.disabled !== true))
    if (focus) setChildFocus(true)
  }

  /** 键盘在一级列表里换了人：子菜单跟着换（该项没有子项就收掉）。 */
  const syncChildToActive = (index: number): void => {
    const option = options[index]
    if (option === undefined) return
    if (option.children === undefined || option.children.length === 0) {
      armChildClose()
      return
    }
    const node = panelRef.current?.children[index]
    if (!(node instanceof HTMLElement)) return
    openChildFor(option, index, node.getBoundingClientRect(), false)
  }

  /** 选中子项：一二级一起收，焦点归还触发器。 */
  const commitChild = (childOption: SelectChildOption, parent: SelectOption): void => {
    if (childOption.disabled === true) return
    const topValue = String(parent.value)
    const childValue = String(childOption.value)
    const path = toPathTuple([topValue, childValue])
    // 路径形态写入非受控态：下一次解析时层级是明写的，撞号也不会认错。
    setUncontrolled([topValue, childValue])
    onChange?.({
      target: { value: String(childOption.value) },
      level: 2,
      parentValue: String(parent.value),
      path,
    })
    closeChild()
    setOpen(false)
    const trigger = triggerRef.current
    if (trigger !== null && document.activeElement !== trigger) focusWithoutRing(trigger, { preventScroll: true })
  }

  /** 子菜单里的键盘走查：上下走位、Enter 选中、Esc / 左方向键退回一级。 */
  const handleChildKeyDown = (event: ReactKeyboardEvent<HTMLElement>): void => {
    if (child === null) return
    const children = child.option.children ?? []
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp' || event.key === 'Home' || event.key === 'End') {
      event.preventDefault()
      setChildActive(current => walkEnabled(children, current, event.key as WalkKey))
    } else if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault()
      const picked = children[childActive]
      if (picked !== undefined) commitChild(picked, child.option)
    } else if (event.key === 'Escape' || event.key === 'ArrowLeft') {
      event.preventDefault()
      closeChild()
      const trigger = triggerRef.current
      if (trigger !== null) focusWithoutRing(trigger, { preventScroll: true })
    }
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
      const next = walkEnabled(options, active, event.key as WalkKey)
      setActive(next)
      // 子菜单跟着走（经典级联：走查到谁，它的二级就开谁）
      syncChildToActive(next)
    } else if (event.key === 'ArrowRight') {
      // 右方向键：进子菜单（悬停展开的那一级）
      const option = options[active]
      if (option !== undefined && option.children !== undefined && option.children.length > 0) {
        event.preventDefault()
        const node = panelRef.current?.children[active]
        if (node instanceof HTMLElement) openChildFor(option, active, node.getBoundingClientRect(), true)
      }
    } else if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault()
      const option = options[active]
      if (option !== undefined) commit(option)
    } else if (event.key === 'Escape') {
      // preventDefault：modal-layer 的 bubble 监听看到 defaultPrevented 就让路，
      // 弹层在 Modal 内时 Escape 只关弹层不关 Modal（官方 Menu 的同款机制）。
      event.preventDefault()
      // 子菜单开着时 Escape 只关子菜单（焦点在子菜单里时走子菜单自己的处理）
      if (child !== null) { closeChild(); return }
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
        <span className={css.value}>{displayLabel}</span>
        <IconChevronDownOutlineRegular size={14} className={clsx(css.chevron, open && css.chevronOpen)} />
      </button>
      {/* 两个弹层一起 portal 到 body、装进同一个「无盒」容器（display: contents）：
          它是外点判定的「内部」边界。分成两个独立 portal 的话，点子弹的 pointerdown
          会被判成外点，整个下拉在 click 落下来之前就收了（2026-12-03 审计实测）；
          而把边界挂在子弹面板上又会在子弹收起后变 null，同样误判。
          display: contents 不生成盒子：不影响 fixed 定位，也不建层叠上下文。 */}
      {open && createPortal(
        <div ref={portalRef} style={{ display: 'contents' }}>
          <div ref={panelRef} id={listId} role="listbox" className={css.list}
            style={position ?? undefined} onKeyDown={handleKeyDown}>
            {options.map((option, index) => {
              const hasChildren = option.children !== undefined && option.children.length > 0
              // 选中态只看解析结果：一级行在「它是命中的一级项」时选中（值落在它
              // 某个子项上也算）；子项命中的情况由下面的 aria-haspopup 行与子弹
              // 面板各自表达。不再按值二次推导，撞号也不会误判到别的行。
              const optionSelected = index === selection.topIndex
              return (
                <button
                  key={option.value}
                  type="button"
                  role="option"
                  id={`${listId}-${index}`}
                  aria-selected={optionSelected}
                  aria-disabled={option.disabled === true || undefined}
                  aria-haspopup={hasChildren ? 'listbox' : undefined}
                  data-active={index === active || undefined}
                  className={clsx(css.option, hasChildren && css.optionParent)}
                  onMouseEnter={(event) => {
                    if (option.disabled === true) return
                    setActive(index)
                    // 悬停可展开的一级项：二级菜单贴着它的右侧开（经典级联）
                    if (hasChildren) openChildFor(option, index, event.currentTarget.getBoundingClientRect(), false)
                    else armChildClose()
                  }}
                  onMouseLeave={() => { if (hasChildren) armChildClose() }}
                  onClick={() => commit(option)}
                >
                  <span className={css.optionLabel}>{option.label}</span>
                  {hasChildren && <IconChevronRightOutlineRegular size={12} className={css.optionChevron} />}
                </button>
              )
            })}
          </div>
          {/* 级联二级菜单：贴着被悬停/激活的那一行的右侧，顶边对齐那一行 */}
          {child !== null && (
            <div
              ref={childPanelRef}
              role="listbox"
              aria-label={child.option.label}
              className={clsx(css.list, css.listChild)}
              style={childPosition ?? undefined}
              onMouseEnter={cancelChildClose}
              onMouseLeave={armChildClose}
              onKeyDown={handleChildKeyDown}
            >
              {child.option.children?.map((childOption, index) => (
                <button
                  key={childOption.value}
                  type="button"
                  role="option"
                  // 子项选中只看解析结果，且要求当前展开的一级项就是命中的那一组
                  // （展开别组时不该有子项显示选中）。
                  aria-selected={String(child.option.value) === selection.topValue
                    && String(childOption.value) === activeChildValue}
                  aria-disabled={childOption.disabled === true || undefined}
                  data-active={index === childActive || undefined}
                  className={css.option}
                  onMouseEnter={() => { if (childOption.disabled !== true) setChildActive(index) }}
                  onClick={() => commitChild(childOption, child.option)}
                >
                  {childOption.label}
                </button>
              ))}
            </div>
          )}
        </div>,
        document.body,
      )}
    </span>
  )
})
