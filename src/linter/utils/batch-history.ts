/**
 * 批量操作的历史（撤回 / 重做）。
 *
 * 「属性管理」与「标签管理」的批量操作会改写全库文件与插件配置，这里用
 * **操作快照**支持撤回：每条记录存受影响文件的全文前后形态，属性操作另存
 * 配置与 types.json 的前后状态。撤回 / 重做就是把对应一侧写回去（写前的
 * 内容比对在调用方做——用户后续编辑过的文件跳过，绝不覆盖）。
 *
 * 本模块是纯逻辑（不 import obsidian），只管栈：LIFO、新操作清空重做、
 * 超限丢最旧。快照的采集与写回在批量函数与视图里。
 */

/** 一篇受影响文件的全文前后快照。 */
export interface BatchFileSnapshot {
  path: string;
  /** 操作前的文件全文 */
  before: string;
  /** 操作后的文件全文（与 before 相同的文件不会进记录） */
  after: string;
}

/**
 * 属性操作前后的配置快照点。
 *
 * 三份数组都**恒存在**（键缺失时记空数组）：读侧对「键不存在」与「空数组」的
 * 处理完全等价（`getEntries` / `getDisplayNames` / `getPriorityKeys`），而
 * undefined 过不了 JSON 深拷贝——记空数组两头都省事。
 */
export interface BatchSettingsPoint {
  /** 「要插入的键」条目（`text-to-insert`） */
  textToInsert: unknown[];
  /** 「属性显示名」映射（`property-display-names`） */
  displayNames: unknown[];
  /** 「YAML 键优先级排序」列表（`yaml-key-priority-sort-order`） */
  priorityKeys: unknown[];
}

export type BatchOperationKind = 'tag-rename' | 'tag-delete' | 'property-rename' | 'property-delete';

/** 一次批量操作的完整快照，撤回 / 重做的最小单元。 */
export interface BatchOperationRecord {
  kind: BatchOperationKind;
  /** 人可读的操作说明（按钮悬停提示与完成通知用），如「重命名属性 name → memo」 */
  label: string;
  files: BatchFileSnapshot[];
  /** 属性操作才有：配置三份数组的前后状态 */
  settings?: { before: BatchSettingsPoint; after: BatchSettingsPoint };
  /** 属性操作才有：types.json 整份数据的前后状态（API 不可用时缺省） */
  typesData?: { before: unknown; after: unknown };
}

/** 历史栈的容量上限：超出丢最旧（会话内存历史，20 条足够回头）。 */
export const BATCH_HISTORY_LIMIT = 20;

export class BatchHistory {
  private undoStack: BatchOperationRecord[] = [];
  private redoStack: BatchOperationRecord[] = [];

  /** 新的批量操作完成：入撤销栈（超限丢最旧），重做栈作废（分叉了）。 */
  record(operation: BatchOperationRecord): void {
    this.undoStack.push(operation);
    if (this.undoStack.length > BATCH_HISTORY_LIMIT) this.undoStack.shift();
    this.redoStack = [];
  }

  get canUndo(): boolean {
    return this.undoStack.length > 0;
  }

  get canRedo(): boolean {
    return this.redoStack.length > 0;
  }

  peekUndo(): BatchOperationRecord | null {
    return this.undoStack[this.undoStack.length - 1] ?? null;
  }

  peekRedo(): BatchOperationRecord | null {
    return this.redoStack[this.redoStack.length - 1] ?? null;
  }

  /** 取出栈顶记录供撤回；应用成功后由调用方 `recordRedo` 送进重做栈。 */
  takeUndo(): BatchOperationRecord | null {
    return this.undoStack.pop() ?? null;
  }

  /** 取出栈顶记录供重做；应用成功后由调用方 `recordUndo` 送回撤销栈。 */
  takeRedo(): BatchOperationRecord | null {
    return this.redoStack.pop() ?? null;
  }

  recordRedo(operation: BatchOperationRecord): void {
    this.redoStack.push(operation);
  }

  recordUndo(operation: BatchOperationRecord): void {
    this.undoStack.push(operation);
  }
}
