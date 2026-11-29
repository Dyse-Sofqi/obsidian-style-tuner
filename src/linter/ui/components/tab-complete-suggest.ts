import { AbstractInputSuggest, App } from 'obsidian';

/**
 * 「Tab 补全、Enter 确认原文」的输入候选弹层基类。
 *
 * 属性标签页里所有下拉候选（列表值的 `ListValueSuggest`、添加属性的
 * `PropertyKeySuggest`）共用这一套按键语义：
 *
 * - **Tab**：把高亮候选补全进输入框，**不提交**——补全是可继续编辑的草稿，
 *   弹层保持打开，还能方向键换人再补全；
 * - **Enter**：确认**输入框里的原文**，哪怕弹层正开着也不选候选；
 * - **鼠标点击候选**：行为不变，仍是提交候选本身。
 *
 * ## 为什么 Enter 在 `selectSuggestion` 里分流、Tab 却在 keydown 里拦
 *
 * Obsidian 的 keymap 挂在 **window 捕获阶段**（`addEventListener("keydown", …,
 * true)`），弹层 scope 注册过的键永远先于任何元素级监听，从下面拦不住：
 *
 * - **Enter 注册过**（`useSelectedItem` → `selectSuggestion`，原始事件一并传
 *   过来）→ 只能在 `selectSuggestion` 里按 `evt.key` 识别回车，把原文交给子类；
 *   该注册返回 `false`，事件随后继续落到元素层——输入框里已被清空，子类自己的
 *   Enter 处理会拿到空串、自然空转，不会双重提交。
 * - **Tab 没注册** → 按键落回元素层，在这里 `preventDefault` 拦下（否则它的
 *   默认行为是把焦点切走），改做补全。
 *
 * 空候选不弹的守卫也在这里统一：聚焦 / 点击路径不检查候选数量，直接 `open()`
 * 会挂一个空容器——看起来就是光标下方一个白色小圆点（与 `ListValueSuggest`
 * 原来的修复同款，收编进基类）。
 *
 * ⚠️ 开合记账的访问器**不能叫 `isOpen`**：基类构造函数第一句就给自己的内部字段
 * 赋值（`this.isOpen = false`），子类若定义同名只读 getter，赋值沿原型链撞上它，
 * 严格模式下直接抛 `TypeError`——构造中断，视图后续初始化全部不执行。TS 查不出
 * 这个冲突：`isOpen` 不在公开类型定义里。
 */
export abstract class TabCompleteSuggest<T> extends AbstractInputSuggest<T> {
  protected popupOpen = false;

  constructor(app: App, input: HTMLInputElement) {
    super(app, input);

    // Tab 补全：弹层开着时把高亮候选写回输入框，不提交、不关弹层。
    // 带修饰键的 Tab（Shift+Tab 反向切焦点等）与 IME 组合中的 Tab 不劫持。
    input.addEventListener('keydown', (event) => {
      if (event.key !== 'Tab' || event.isComposing) return;
      if (event.shiftKey || event.ctrlKey || event.altKey || event.metaKey) return;
      if (!this.popupOpen) return;

      const selected = this.selectedValue();
      if (selected === null) return;

      event.preventDefault();
      this.setValue(this.completeTextFor(selected));
    });
  }

  /**
   * 覆盖所有 open 路径（输入 / 聚焦 / 点击）。没有候选就不弹；已经弹着则收起。
   *
   * 这里按 `getValue()` 现算一次，而不是信任 `getSuggestions()` 的返回值：内部是
   * 把 `setSuggestions(...)` 和 `open()` 分开调用的，点击路径可能先 open 再算
   * 候选，靠它自己的状态判断不可靠。收起走 `this.close()` 而不是 `super.close()`：
   * 记账也要撤掉。
   */
  open(): void {
    if (this.collect(this.getValue()).length === 0) {
      this.close();
      return;
    }
    super.open();
    this.popupOpen = true;
  }

  close(): void {
    this.popupOpen = false;
    super.close();
  }

  protected getSuggestions(query: string): T[] {
    return this.collect(query);
  }

  selectSuggestion(value: T, evt: MouseEvent | KeyboardEvent): void {
    if (evt instanceof KeyboardEvent && evt.key === 'Enter') {
      // 回车确认原文：此刻输入框里还是用户敲的内容，候选只是看着，不动它
      const typed = this.getValue();
      this.close();
      this.commitTyped(typed);
      return;
    }

    this.commitCandidate(value);
    this.setValue('');
    this.close();
  }

  /**
   * 选择器的高亮候选；候选为空时为 `null`。
   *
   * 选择器是基类的内部字段（公开类型定义里没有），按项目约定运行时探测：
   * 形状对不上就当没有高亮项，Tab 退化为默认的焦点切换。
   */
  protected selectedValue(): T | null {
    const chooser = (
      this as unknown as { suggestions?: { getSelectedValue?: () => T | null } }
    ).suggestions;
    try {
      return chooser?.getSelectedValue?.() ?? null;
    } catch {
      return null;
    }
  }

  /** 当前输入下的候选，已按业务规则排好序、截好数量。 */
  protected abstract collect(query: string): T[];

  /** 鼠标点击候选：收下候选本身；基类随后会清空输入框并收起弹层。 */
  protected abstract commitCandidate(value: T): void;

  /**
   * 键盘回车：收下输入框原文（与候选类型未必相同，所以和 `commitCandidate`
   * 分开）。提交后输入框的清理由子类自理——基类在原文路径下不动输入框。
   */
  protected abstract commitTyped(text: string): void;

  /** 高亮候选补全进输入框的文本（Tab 用）。 */
  protected abstract completeTextFor(value: T): string;
}
