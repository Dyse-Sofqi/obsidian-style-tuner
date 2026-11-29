import { App } from 'obsidian';
import { filterListValues } from '../../utils/list-value-index';
import { TabCompleteSuggest } from './tab-complete-suggest';

/**
 * `tags` 输入框的候选面板：与列表值下拉同源的数据与过滤，但呈现为一片
 * **可换行的胶囊**（而非竖排下拉）——候选多时一眼可见全部，纵向更省空间。
 *
 * 交互与既定语义完全一致：
 * - 输入实时过滤（排除本行已有值，顺序由 `ListValueIndex` 给出：最近添加优先）；
 * - **Tab** 把选中的候选补全进输入框（不提交）；**Enter** 确认输入框原文；
 *   点击胶囊直接添加；Esc / 失焦 / 点外部关闭；
 * - **方向键移动选中**：右 / 下 = 下一个，左 / 上 = 上一个（与用户要求一致）。
 *   Up / Down 由基类 chooser 的 scope 处理（window 捕获阶段，先于元素监听）；
 *   Right / Left 未注册、会落回元素层，在这里转调 chooser 的 moveDown / moveUp。
 *
 * 面板宽度取输入框宽度（open 后写入内联样式，rAF 再校准一次——基类的重定位
 * 可能覆盖）。内部滚动：候选极多时面板自身限高滚动，不影响外层布局。
 */
export class TagPanelSuggest extends TabCompleteSuggest<string> {
  private readonly input: HTMLInputElement;

  constructor(
    app: App,
    input: HTMLInputElement,
    /** 全库候选值，已排好序（最近添加优先） */
    private readonly getValues: () => string[],
    /** 当前行已有的值，候选里要排除掉 */
    private readonly getExisting: () => string[],
    private readonly onPick: (tag: string) => void
  ) {
    super(app, input);
    this.input = input;

    // Right / Left 在面板内移动选中（chooser 未注册这两个键，落回元素层）。
    // 输入法组合中不劫持——方向键此时属于输入法自己的候选导航。
    input.addEventListener('keydown', (event) => {
      if (event.isComposing) return;
      if (!this.isPanelOpen) return;
      const chooser = (
        this as unknown as {
          suggestions?: {
            moveDown?: (event: KeyboardEvent) => unknown;
            moveUp?: (event: KeyboardEvent) => unknown;
          };
        }
      ).suggestions;
      if (!chooser) return;

      if (event.key === 'ArrowRight' || event.key === 'ArrowDown') {
        event.preventDefault();
        chooser.moveDown?.(event);
      } else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') {
        event.preventDefault();
        chooser.moveUp?.(event);
      }
    });
  }

  /** 弹层当前是否开着（基类记账；子类键盘导航要用）。 */
  protected get isPanelOpen(): boolean {
    return this.popupOpen;
  }

  /**
   * 窗口尺寸变化时跟随：重写宽度后，借基类自身的 autoReposition 通道重新定位
   * （它监听的是 scroll 而非 resize，且只在输入框 rect 变化时才动——这里派发一次
   * scroll 让它按新 rect 重算位置与窗口内钳制；没有变化时它静默，零开销）。
   */
  private readonly resizeHandler = (): void => {
    if (!this.popupOpen) return;
    const suggestEl = (this as unknown as { suggestEl?: HTMLElement }).suggestEl;
    if (suggestEl) suggestEl.style.width = `${this.panelWidth()}px`;
    const doc = (this.input as unknown as { doc?: Document }).doc ?? document;
    doc.dispatchEvent(new Event('scroll'));
  };

  close(): void {
    window.removeEventListener('resize', this.resizeHandler);
    super.close();
  }

  renderSuggestion(value: string, el: HTMLElement): void {
    // 带回 `#` 前缀，与核心属性面板里标签的观感一致
    el.setText(`#${value}`);
  }

  protected commitCandidate(value: string): void {
    this.onPick(value);
  }

  protected commitTyped(text: string): void {
    // Enter 确认原文：把输入框里的文字作为新值添加（与既定按键语义一致）
    this.onPick(text);
  }

  protected completeTextFor(value: string): string {
    return value;
  }

  protected collect(query: string): string[] {
    return filterListValues(this.getValues(), this.getExisting(), query).slice(0, 100);
  }

  /**
   * 面板宽度必须在 `super.open()` **之前**写入：基类的重定位按容器当时的
   * `offsetWidth` 计算 left 并做窗口内钳制——先开再改宽度，钳制会按旧宽度算，
   * 面板变宽后向右溢出窗口（「面板偏右」的根因）。
   */
  open(): void {
    const suggestEl = (this as unknown as { suggestEl?: HTMLElement }).suggestEl;
    if (suggestEl) suggestEl.style.width = `${this.panelWidth()}px`;

    super.open();
    if (!this.popupOpen) return;
    suggestEl?.addClass('style-tuner-tag-panel');
    window.addEventListener('resize', this.resizeHandler);
  }

  /** 面板宽度：对齐输入框（至少 320px），并钳制在窗口内留出边距。 */
  private panelWidth(): number {
    const width = this.input.getBoundingClientRect().width;
    return Math.min(Math.max(width, 320), window.innerWidth - 16);
  }
}
