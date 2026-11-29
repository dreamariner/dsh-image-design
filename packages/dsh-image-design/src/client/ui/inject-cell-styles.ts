// inject-cell-styles.ts — 分块去重注入助手（本仓实现层，复制进插件后零依赖）。
//
// 为什么需要（2026-11-29 起，issue 044）：
//   多个插件都用 dsh-ui-cell 时，每个插件都往宿主 document 注入自己的组件样式文本。
//   组件样式块带插件前缀，文本天然不同，重复注入是隔离的定价；但基础层（foundation.css）
//   与 rawStyles（katex.css / shiki.css）是**统一规范面**——所有插件手里的文本逐字节
//   相同，逐份注入纯属重复。本助手按「内容哈希 + 同文全文比对」去重：同一 document 里
//   相同文本只落地一份，跨插件共享。
//
// 规范面纪律（与去重配套，见 AGENTS.md 红线六）：
//   foundation.css 与 rawStyles 的副本**不许修改**（它们是统一规范，与官方 --dsw-*
//   token 同级）。插件要调整间距，在自己插件子树内覆盖同名变量（如根元素上设
//   --dsh-space-8）；注意 portal 到 body 的弹层不在子树内，取的是规范值。
//   改副本 = 改全页 = 辐射其它插件，是规范违例。
//
// 加载 / 卸载自包含（引用计数，044 修订，2026-11-29）：
//   injectCellStyles 返回**配对的 dispose**，一次 inject 配一次 dispose（React 的
//   useEffect 清理函数天然成对）。注册表按块计数：dispose 把所用块的计数减一，
//   计数归零才真正移除（缺省落点删 <style>，mount 的 remover 被调用）并出册。
//   共享块只要还有一个使用方就活着——谁的卸载都不会动别人还在用的块，
//   插件的加载与卸载因此互不影响；自己的独有块则随自己的卸载清干净。
//   双重 dispose 容错（计数钳在零，不抛错）；配对纪律破了（只注不放）只会留下
//   惰性冗余，不会伤到别人。
//
// 注册表为什么挂在 document 上（Symbol.for）：
//   每个插件手里都是自己复制的一份本模块，模块级的 Map 各自独立，共享不了；
//   Symbol.for 是跨模块副本的全局符号注册表，把 Map 挂在 document 对象上（按
//   document 分桶），同一页面的多份模块副本读写同一张表，跨插件去重与计数才
//   成立；多 frame 各自的 document 各自分桶，天然隔离，Map 随 document 回收。
//
// 哈希与碰撞：cyrb53（零依赖 53 位字符串哈希）；同 key 不同文（理论碰撞）时另开
//   槽位各自计数，宁重勿缺。混版本共存时（两个插件 dsh-ui-cell 版本不同，规范面
//   文本有差）两块都落地、按源序后者胜——与不去重时行为一致，去重不改变语义。

/** 53 位字符串哈希（cyrb53，零依赖，公有领域实现）。 */
function cyrb53(str: string, seed = 0): string {
  let h1 = 0xdeadbeef ^ seed
  let h2 = 0x41c6ce57 ^ seed
  for (let i = 0; i < str.length; i += 1) {
    const ch = str.charCodeAt(i)
    h1 = Math.imul(h1 ^ ch, 0x01010193)
    h2 = Math.imul(h2 ^ ch, 0x01010193)
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 0x21f0aaad)
  h1 = Math.imul(h1 ^ (h1 >>> 15), 0x735a2d97)
  h2 = Math.imul(h2 ^ (h2 >>> 15), 0x21f0aaad)
  h2 = Math.imul(h2 ^ (h2 >>> 13), 0x735a2d97)
  return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(16)
}

/** 注册表条目：一块的使用计数、全文（碰撞比对）、节点与 mount 清理器。 */
interface RegistryEntry {
  count: number
  text: string
  node: HTMLStyleElement | null
  mountRemover: (() => void) | null
}

/** 同一 document 的注册表：hash → 条目（跨模块副本经 Symbol.for 共享，按 document 分桶）。 */
const REGISTRY = Symbol.for('dsh-ui-cell.style-registry')

function registryOf(doc: Document): Map<string, RegistryEntry> {
  const holder = doc as unknown as { [REGISTRY]?: Map<string, RegistryEntry> }
  const existing = holder[REGISTRY]
  if (existing !== undefined) return existing
  const created = new Map<string, RegistryEntry>()
  holder[REGISTRY] = created
  return created
}

/** 理论哈希碰撞的兜底：同 key 不同文就另开槽位（宁重勿缺）。 */
function slotFor(registry: Map<string, RegistryEntry>, key: string, text: string): string {
  let slot = key
  let bump = 0
  for (;;) {
    const entry = registry.get(slot)
    if (entry === undefined || entry.text === text) return slot
    bump += 1
    slot = `${key}#${bump}`
  }
}

export interface InjectCellStylesOptions {
  /**
   * 自定义落点（panel-css 模式传它，把去重后的块拼进自己的注入器）。可返回
   * 一个 remover：计数归零时被调用，负责把这块从自己的注入器里撤掉；
   * 不返回则清理自理。
   */
  mount?: ((text: string, doc: Document) => void | (() => void)) | undefined
}

/**
 * 把样式块逐块注入 document，相同文本只落地一份（跨插件去重，引用计数持有）。
 * @param doc - 样式归属的 document（注册表按 document 分桶）。
 * @param chunks - 样式文本块；建议每个 css 模块的 styles 单独一块，粒度越细，
 *   跨插件共享越多（组件前缀块文本天然不同，不会被误去重）。
 * @param options.mount - 自定义落点；缺省向 doc.head 追加
 *   `<style data-dsh-ui-cell="hash前8位">`。
 * @returns 配对的 dispose：卸载时调用，把所用块计数减一，归零才真正移除。
 *   React 里直接作为 effect 清理函数：`useEffect(() => injectCellStyles(…), [])`。
 */
export function injectCellStyles(doc: Document, chunks: readonly string[], options?: InjectCellStylesOptions): () => void {
  const registry = registryOf(doc)
  const touched: string[] = []
  for (const text of chunks) {
    if (text.trim() === '') continue
    const key = slotFor(registry, cyrb53(text), text)
    const entry = registry.get(key)
    if (entry !== undefined) {
      entry.count += 1
    } else {
      let node: HTMLStyleElement | null = null
      let mountRemover: (() => void) | null = null
      if (options?.mount !== undefined) {
        const remover = options.mount(text, doc)
        mountRemover = typeof remover === 'function' ? remover : null
      } else {
        node = doc.createElement('style')
        node.setAttribute('data-dsh-ui-cell', key.slice(0, 8))
        node.textContent = text
        doc.head.append(node)
      }
      registry.set(key, { count: 1, text, node, mountRemover })
    }
    touched.push(key)
  }
  return () => {
    for (const key of touched) {
      const entry = registry.get(key)
      if (entry === undefined) continue // 双重 dispose 容错：钳在零，不抛错
      entry.count -= 1
      if (entry.count <= 0) {
        entry.node?.remove()
        entry.mountRemover?.()
        registry.delete(key)
      }
    }
  }
}
