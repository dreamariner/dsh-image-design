// search-field 样式（由 dsh-ui-cell add 生成，勿手改）。
// 源：dsh-ui-cell/src/search-field.css @ img- 前缀 + 组件名段（keyframes 同规则改名）。
// 第三方插件的 client 构建无 CSS 管线，样式走运行时 <style> 注入（见插件的 panel-css 约定）。
// 源里的 :global(...) 外壳已剥掉（运行期注入的纯 CSS 不认这个伪类，内层契约类名原样保留）。

/** 类名表：键是原类名，值是加前缀与组件名段后的最终类名。 */
export const css: Record<string, string> = {
  'field': 'img-search-field-field',
  'leading': 'img-search-field-leading',
  'clear': 'img-search-field-clear',
  'input': 'img-search-field-input',
}

/** 样式文本（注入 <style> 用）。 */
export const styles = ".img-search-field-field {\n  flex: none;\n  display: flex;\n  align-items: center;\n  gap: 6px;\n  width: 100%;\n  height: calc(var(--dsh-search-field-height, 32px) + 3px + 0.5px);\n  margin: 0;\n  margin-block-end: 3px;\n  padding: 0 8px 3px;\n  box-sizing: border-box;\n  border-block-end: 0.5px solid var(--dsw-alias-border-l2);\n  background: transparent;\n  cursor: text;\n  color: var(--dsw-alias-label-tertiary);\n  overflow: hidden;\n}\n\n.img-search-field-leading,\n.img-search-field-clear {\n  flex: none;\n  display: inline-flex;\n  align-items: center;\n  justify-content: center;\n  border: none;\n  border-radius: var(--dsw-radius-sm);\n  padding: 0;\n  background: transparent;\n}\n\n.img-search-field-leading {\n  width: 14px;\n  color: var(--dsw-alias-menu-icon);\n}\n\n.img-search-field-clear {\n  cursor: pointer;\n  width: 24px;\n  height: 24px;\n  color: var(--dsw-alias-label-secondary);\n}\n\n.img-search-field-clear:focus-visible {\n  outline: var(--dsw-focus-ring-width) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary));\n  outline-offset: -2px;\n}\n\n@media (hover: hover) {\n  .img-search-field-clear:hover {\n    background: var(--dsw-alias-interactive-bg-hover);\n  }\n}\n\n.img-search-field-input {\n  flex: 1;\n  width: 0;\n  min-width: 0;\n  border: none;\n  outline: none;\n  background: transparent;\n  margin: 0;\n  padding: 0;\n  font-size: 13px;\n  line-height: 20px;\n  color: var(--dsw-alias-label-primary);\n}\n\n.img-search-field-input::placeholder {\n  color: var(--dsw-alias-label-tertiary);\n}\n\n@media (pointer: coarse) {\n  .img-search-field-input { font-size: 16px; }\n}\n"
