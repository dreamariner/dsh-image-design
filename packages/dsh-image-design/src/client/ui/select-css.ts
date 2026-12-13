// select 样式（由 dsh-ui-cell add 生成，勿手改）。
// 源：dsh-ui-cell/src/select.css @ img- 前缀 + 组件名段（keyframes 同规则改名）。
// 第三方插件的 client 构建无 CSS 管线，样式走运行时 <style> 注入（见插件的 panel-css 约定）。
// 源里的 :global(...) 外壳已剥掉（运行期注入的纯 CSS 不认这个伪类，内层契约类名原样保留）。

/** 类名表：键是原类名，值是加前缀与组件名段后的最终类名。 */
export const css: Record<string, string> = {
  'wrap': 'img-select-wrap',
  'disabled': 'img-select-disabled',
  'trigger': 'img-select-trigger',
  'value': 'img-select-value',
  'chevron': 'img-select-chevron',
  'chevronOpen': 'img-select-chevronOpen',
  'list': 'img-select-list',
  'option': 'img-select-option',
  'optionLabel': 'img-select-optionLabel',
  'optionParent': 'img-select-optionParent',
  'optionChevron': 'img-select-optionChevron',
  'listChild': 'img-select-listChild',
}

/** 样式文本（注入 <style> 用）。 */
export const styles = "/* Select: 自绘下拉（本仓自有，041 起弹层 portal 到 body，样式全可控）。\n   收拢态规格对齐 Input（32px 高、layer-1 底、radius-md），展开态规格对齐 combobox\n   （layer-2 面板、lv2 阴影、条目 hover / 选中态）。 */\n\n.img-select-wrap {\n  display: inline-flex;\n}\n\n.img-select-disabled {\n  opacity: 0.4;\n  pointer-events: none;\n}\n\n/* 触发器是 combobox 按钮：外观与旧版 native select 一致（chevron 收进 flex 流，\n   离右边框 8px、与文字间隔 6px，几何与 014 时代的组合值方案等价但不再需要例外登记）。\n   width:100% 铺满包裹层：包裹层 shrink-to-fit 时二者同宽（无感），\n   消费端把包裹层撑宽时（如 config-field 的 .selectStretch）触发器跟着铺满\n   （旧 native select 同款行为，041 验收实测补回）。 */\n.img-select-trigger {\n  display: inline-flex;\n  width: 100%;\n  align-items: center;\n  gap: var(--dsh-space-6);\n  box-sizing: border-box;\n  height: 32px;\n  padding: 0 var(--dsh-space-8);\n  border: 0.5px solid var(--dsw-alias-border-l4);\n  border-radius: var(--dsw-radius-md);\n  background: var(--dsw-alias-bg-layer-1);\n  outline: none;\n  cursor: pointer;\n  font: var(--dsw-font-s-14);\n  color: var(--dsw-alias-label-primary);\n  text-align: left;\n}\n\n/* 焦点指示走边框色（与 input / combobox 同款），不用 UA outline。 */\n.img-select-wrap:focus-within .img-select-trigger {\n  border-color: var(--dsw-alias-state-business-primary);\n}\n\n.img-select-value {\n  flex: 1 1 0;\n  min-width: 0;\n  overflow: hidden;\n  text-overflow: ellipsis;\n  white-space: nowrap;\n}\n\n.img-select-chevron {\n  flex: none;\n  color: var(--dsw-alias-label-tertiary);\n  transition: transform var(--ds-transition-duration-fast) var(--ds-ease-in-out);\n}\n\n.img-select-chevronOpen {\n  transform: rotate(180deg);\n}\n\n/* 弹层是页面内的普通 DOM：portal 到 body，宿主面板的 overflow / z-index 都裁不到它。 */\n.img-select-list {\n  position: fixed;\n  z-index: 1100;\n  box-sizing: border-box;\n  max-height: var(--dsh-anchored-max-height, 320px);\n  /* 宽度也受视口约束（锚定钩子按视口算出这个上限）：子弹菜单翻到边缘时\n     不会被切掉右边一截（2026-12-03 补，之前只约束了高度）。 */\n  max-width: var(--dsh-anchored-max-width, none);\n  overflow: auto;\n  padding: var(--dsh-space-4);\n  border: 0.5px solid var(--dsw-alias-border-l4);\n  border-radius: var(--dsw-radius-md);\n  background: var(--dsw-alias-bg-layer-2);\n  box-shadow: var(--dsw-shadow-lv2);\n  animation: img-select-select-in var(--ds-transition-duration-fast) var(--ds-ease-in-out);\n}\n\n@keyframes img-select-select-in {\n  from {\n    opacity: 0;\n  }\n}\n\n@media (prefers-reduced-motion: reduce) {\n  .img-select-chevron {\n    transition: none;\n  }\n\n  .img-select-list {\n    animation: none;\n  }\n}\n\n.img-select-option {\n  display: block;\n  width: 100%;\n  padding: var(--dsh-space-6) var(--dsh-space-8);\n  border: none;\n  border-radius: var(--dsw-radius-sm);\n  background: transparent;\n  cursor: pointer;\n  text-align: left;\n  font: var(--dsw-font-s-14);\n  color: var(--dsw-alias-label-primary);\n}\n\n/* 条目文字：单行省略（级联项右侧要放箭头，文字得能自己收缩）。 */\n.img-select-optionLabel {\n  display: block;\n  min-width: 0;\n  overflow: hidden;\n  text-overflow: ellipsis;\n  white-space: nowrap;\n}\n\n/* 级联：可展开的一级项 —— 文字占位、右侧留一个箭头，提示它右边还有一层。 */\n.img-select-optionParent {\n  display: flex;\n  align-items: center;\n  justify-content: space-between;\n  gap: var(--dsh-space-8);\n}\n\n.img-select-optionParent .img-select-optionLabel {\n  flex: 1 1 0;\n}\n\n.img-select-optionChevron {\n  flex: none;\n  color: var(--dsw-alias-label-tertiary);\n}\n\n/* 级联二级菜单：同款面板，贴在被悬停那一行的右边（层级在一级列表之上）。 */\n.img-select-listChild {\n  z-index: 1101;\n}\n\n/* 悬停与键盘激活同底色；选中项不吃这两态（红线 10：避免「白字压浅底」的脏中间态）。 */\n.img-select-option:hover:not([aria-selected='true']),\n.img-select-option[data-active]:not([aria-selected='true']) {\n  background: var(--dsw-alias-interactive-bg-hover);\n}\n\n.img-select-option[aria-selected='true'] {\n  color: var(--dsw-alias-brand-primary);\n  font-weight: 500;\n}\n\n.img-select-option[aria-disabled='true'] {\n  opacity: 0.4;\n  cursor: not-allowed;\n}\n"
