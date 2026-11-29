import { App } from 'obsidian';
import { filterListValues } from '../../utils/list-value-index';
import { TabCompleteSuggest } from './tab-complete-suggest';

/**
 * 列表型属性输入框的候选弹层。
 *
 * 候选项 = **全库其它笔记在该属性下已有的值**，顺序由调用方给（`ListValueIndex`
 * 已按最近添加排好），这里只做「排除本行已有值」和按输入过滤。按键语义
 * （Tab 补全不提交、Enter 确认原文、点击提交候选）由基类 `TabCompleteSuggest`
 * 统一提供。
 *
 * 不在这里排序：排序是业务规则（最近添加优先），放在 `list-value-index.ts` 里
 * 单测覆盖；这里一排序就会把那个顺序打乱。
 */
export class ListValueSuggest extends TabCompleteSuggest<string> {
  constructor(
    app: App,
    input: HTMLInputElement,
    /** 全库候选值，已排好序 */
    private readonly getValues: () => string[],
    /** 当前行已有的值，候选里要排除掉 */
    private readonly getExisting: () => string[],
    private readonly onPick: (value: string) => void,
    /** 候选项的显示文本；`tags` 要加回 `#` 前缀，其余原样 */
    private readonly renderValue: (value: string) => string = (value) => value
  ) {
    super(app, input);
  }

  renderSuggestion(value: string, el: HTMLElement): void {
    el.setText(this.renderValue(value));
  }

  protected commitCandidate(value: string): void {
    // 点击的候选与回车的原文最终都走同一个 addItem（见属性行的列表编辑器）；
    // 原文路径下输入框由 addItem 自己清空
    this.onPick(value);
  }

  protected commitTyped(text: string): void {
    this.onPick(text);
  }

  protected completeTextFor(value: string): string {
    return value;
  }

  protected collect(query: string): string[] {
    return filterListValues(this.getValues(), this.getExisting(), query).slice(0, 100);
  }
}
