import { ItemView, Menu, Notice, TFile, WorkspaceLeaf, getLanguage, setIcon } from 'obsidian';
import type LinterPlugin from '../../main';
import { getTextInLanguage, type LanguageStringKey } from '../../lang/helpers';
import { logWarn } from '../../utils/logger';
import {
  assignPropertyType,
  allVaultPropertyKeys,
  readPropertyType,
  removePropertyTypeRegistration,
} from '../../utils/property-types';
import { countPropertyNotes, deleteVaultProperty, renameVaultProperty } from '../../utils/property-batch';
import {
  BatchHistory,
  type BatchFileSnapshot,
  type BatchOperationRecord,
  type BatchSettingsPoint,
} from '../../utils/batch-history';
import {
  rankPropertyKeyOptions,
  resolvePropertyKeyCase,
  type PropertyKeyOption,
} from '../../utils/property-key-options';
import {
  applyPendingValues,
  buildPropertyRows,
  isBlankValue,
  resolvePropertyType,
  type PropertyRow,
} from '../../utils/properties-model';
import {
  readTimestampKeys,
  timestampTypeFor,
} from '../../utils/timestamp-format';
import {
  fixedPropertyTypeFor,
  isReservedPropertyKey,
  normalizeYamlAttributeEntries,
  type YamlAttributeEntry,
} from '../../utils/yaml-attributes';
import {
  createPropertyRow,
  openPropertyTypeMenu,
  type PropertyRowHandlers,
} from '../components/property-row';
import { ListValueSuggest } from '../components/list-value-suggest';
import { PropertyKeySuggest, propertyKeyIcon } from '../components/property-key-suggest';
import { ListValueIndex } from '../../utils/list-values';
import { deleteVaultTag, renameVaultTag, VaultTagIndex } from '../../utils/vault-tag-index';
import type { PropertyDisplayNameEntry } from '../../utils/yaml-attributes';
import { TagPanelSuggest } from '../components/tag-panel-suggest';
import { TagDeleteConfirmModal, TagRenameModal } from '../modals/tag-rename-modal';
import { PropertyDeleteConfirmModal, PropertyRenameModal } from '../modals/property-batch-modals';

/**
 * 侧边栏「属性」视图。
 *
 * 复刻 Obsidian 核心「属性列表」的用法（列属性、就地改值、加属性、删属性），
 * 但把两个来源并到一张表里：
 *
 * - **标准属性**：设置里「插入 YAML 属性」配置的键，文档没有也占一行；
 * - **文档属性**：当前笔记 frontmatter 里真实存在的键，含文档独有的那些。
 *
 * 于是每篇笔记都有一份共同的属性骨架（求同），又保留各自的额外属性（存异）。
 * 在视图里给「没有的键」填上值，等于一并完成「建键 + 赋值 + 落盘」——不用再去
 * 文档头部手写 YAML。
 *
 * 写入只走 `processFrontMatter`（视图里唯一的写入口），让 Obsidian 负责转义、
 * 排序与写盘，顺带把编辑器里的属性面板一起刷新。
 *
 * 为什么放在 linter 模块下：标准属性的来源（「要插入的键」）是 linter 的设置，
 * 视图类型与命令也经 linter 的宿主门面注册，放在一起可以避免跨模块传状态。
 */

export const propertiesViewType = 'style-tuner-properties';

/** 属性标签页里的页签：文档属性 / 属性管理 / 标签管理。 */
export type PropertiesViewTab = 'document' | 'manage' | 'tags';

/** 属性管理三列表格的排序列（表头点击筛选）。 */
type ManageSortColumn = 'key' | 'display' | 'count';

/** 页签定义：图标与文案。第一个是打开视图时的默认页签。 */
const VIEW_TABS: readonly {
  id: PropertiesViewTab;
  icon: string;
  labelKey: LanguageStringKey;
}[] = [
  { id: 'document', icon: 'lucide-info', labelKey: 'properties-view.tab-document' },
  { id: 'manage', icon: 'lucide-archive', labelKey: 'properties-view.tab-manage' },
  { id: 'tags', icon: 'lucide-tags', labelKey: 'properties-view.tab-tags' },
];

/** 值改动后的落盘延迟：连续敲字时只写最后一次。 */
const WRITE_DELAY = 400;
/** 元数据变化引起的重画延迟：Obsidian 一次改动常常连发多个 changed。 */
const RENDER_DELAY = 60;
/** 自己写盘后的一小段时间内忽略元数据变更，避免把自己刚画好的行又重画掉。 */
const WRITE_SUPPRESS = 800;

/**
 * 当前界面语言是不是英文。
 *
 * `getLanguage()` 给的是 Obsidian 自己的界面语言（`en` / `zh` / `zh-TW`…）。
 * 「属性译名」只在非英文界面下生效：英文界面里键名本身就是用户看得懂的名字，
 * 再套一层译名只会让人对不上 frontmatter。
 */
function isEnglishUi(): boolean {
  return getLanguage().toLowerCase().startsWith('en');
}

export class PropertiesView extends ItemView {
  private readonly plugin: LinterPlugin;

  private rowsEl: HTMLElement | null = null;
  private fileEl: HTMLElement | null = null;
  private emptyEl: HTMLElement | null = null;
  private addInputEl: HTMLInputElement | null = null;
  /** 底部「添加属性」的候选弹层；Enter 分流时要用它的开合状态。 */
  private addKeySuggest: PropertyKeySuggest | null = null;

  /** 当前页签（会话内记忆，不落盘；打开视图时停在文档属性）。 */
  private activeTab: PropertiesViewTab = 'document';
  /** 属性管理页签：是否隐藏使用次数为 0 的键（默认勾选，会话内记忆）。 */
  private hideZeroCount = true;
  /**
   * 属性管理表头的排序（会话内记忆；null = 默认排序）。
   *
   * 默认排序由 `rankPropertyKeyOptions` 给出（使用数高→低，键名次序兜底）；
   * 表头点击在「升序 → 降序 → 默认」间循环。
   */
  private manageSort: { column: ManageSortColumn; direction: 'asc' | 'desc' } | null = null;

  /** 属性管理译名单元格的防抖落盘计时器（整表一份，连打只存最后一次）。 */
  private displayNameSaveTimer: number | null = null;
  /** 正在编辑译名的那一行的键：列表重画（防抖落盘/元数据更新）后把焦点送回去。 */
  private manageFocusKey: string | null = null;
  /** 有译名改动还没被任何一次重画反映（编辑中 refreshConfig 被跳过时置脏）。 */
  private displayNameDirty = false;

  private tabButtons = new Map<PropertiesViewTab, HTMLElement>();
  private tabPanes = new Map<PropertiesViewTab, HTMLElement>();
  private manageListEl: HTMLElement | null = null;
  private tagsListEl: HTMLElement | null = null;

  /**
   * 批量操作历史（撤回 / 重做）：会话内内存，不落盘，视图关闭即丢弃。
   *
   * 属性管理与标签管理的四个批量操作共用一份——都是全库级别的改动，所以
   * 历史条不放进各自页签，而是放在页签栏正下方。
   */
  private readonly batchHistory = new BatchHistory();
  private historyBarEl: HTMLElement | null = null;
  private historyUndoBtn: HTMLButtonElement | null = null;
  private historyRedoBtn: HTMLButtonElement | null = null;
  /** 撤回 / 重做正在应用：防连点重入（同一条记录被应用两次）。 */
  private historyApplying = false;

  /**
   * 全库标签索引（按使用笔记数排序），元数据一变就失效。
   *
   * 延迟创建的理由同列表值索引：`this.app` 要等 `View` 挂载完成才可靠。
   */
  private tagsIndex: VaultTagIndex | null = null;

  private get vaultTagIndex(): VaultTagIndex {
    this.tagsIndex ??= new VaultTagIndex(this.app);
    return this.tagsIndex;
  }

  private currentFile: TFile | null = null;
  private extraKeys: string[] = [];

  private writeTimers = new Map<string, number>();
  private renderTimer: number | null = null;
  private statRenderTimer: number | null = null;
  /** 标签列表异步渲染的序号：并发重建时丢弃过期结果 */
  private tagsRenderGeneration = 0;
  private suppressUntil = 0;
  private needsRefresh = false;

  /**
   * 列表属性的全库候选值索引（按最近添加排序），元数据一变就失效。
   *
   * 延迟创建：`this.app` 要等 `View` 挂载完成才可靠，构造期取值有风险。
   */
  private listValues: ListValueIndex | null = null;

  private get listValueIndex(): ListValueIndex {
    this.listValues ??= new ListValueIndex(this.app);
    return this.listValues;
  }

  /**
   * 自己刚写下去、缓存可能还没跟上的值：键 → 值（空值表示该键已删）。
   *
   * 重画时叠在缓存之上，避免「删掉的列表项先复活再消失」的闪烁。
   */
  private pendingValues = new Map<string, unknown>();
  private pendingTimers = new Map<string, number>();

  constructor(leaf: WorkspaceLeaf, plugin: LinterPlugin) {
    super(leaf);
    this.plugin = plugin;
    this.navigation = false;
    // 与命令面板里「打开属性视图」用同一个图标：lucide `info`
    this.icon = 'lucide-info';
  }

  getViewType(): string {
    return propertiesViewType;
  }

  getDisplayText(): string {
    return getTextInLanguage('properties-view.title');
  }

  async onOpen(): Promise<void> {
    this.contentEl.empty();
    this.contentEl.addClass('style-tuner-properties-view');

    this.buildTabBar();
    this.buildHistoryBar();
    this.buildDocumentPane();
    this.buildManagePane();
    this.buildTagsPane();

    // 焦点离开视图时补一次延迟的重画（打字期间被抑制的刷新在这里生效）
    this.contentEl.addEventListener('focusout', () => {
      window.setTimeout(() => {
        if (this.needsRefresh && !this.hasFocus()) {
          this.needsRefresh = false;
          this.render();
        }
      }, 0);
    });

    this.registerViewEvents();
    this.syncFile();
    this.setActiveTab('document');
    this.render();
  }

  /** 标签栏：三个页签（文档属性 / 属性管理 / 标签管理）。 */
  private buildTabBar(): void {
    const bar = this.contentEl.createDiv('style-tuner-properties-tabs');
    for (const tab of VIEW_TABS) {
      const button = bar.createDiv('style-tuner-properties-tab');
      button.dataset.tab = tab.id;
      const icon = button.createSpan('style-tuner-properties-tab-icon');
      setIcon(icon, tab.icon);
      button.createSpan({
        cls: 'style-tuner-properties-tab-label',
        text: getTextInLanguage(tab.labelKey),
      });
      button.addEventListener('click', () => this.setActiveTab(tab.id));
      this.tabButtons.set(tab.id, button);
    }
  }

  /**
   * 批量操作历史条：撤回 / 重做两个图标按钮，页签栏正下方。
   *
   * 两个页签的批量操作共用一份历史（都是全库级别的改动），按钮不放进各自的
   * 页签；只在属性管理 / 标签管理页签显示——文档属性页签全是单文档操作，
   * 用不到它（见 refreshHistoryBar）。
   */
  private buildHistoryBar(): void {
    const bar = this.contentEl.createDiv('style-tuner-properties-history');
    this.historyBarEl = bar;

    this.historyUndoBtn = bar.createEl('button', {
      cls: 'style-tuner-properties-history-button',
      attr: { type: 'button', 'aria-label': getTextInLanguage('properties-view.history-undo') },
    });
    setIcon(this.historyUndoBtn, 'lucide-undo-2');
    this.historyUndoBtn.addEventListener('click', () => void this.undoBatch());

    this.historyRedoBtn = bar.createEl('button', {
      cls: 'style-tuner-properties-history-button',
      attr: { type: 'button', 'aria-label': getTextInLanguage('properties-view.history-redo') },
    });
    setIcon(this.historyRedoBtn, 'lucide-redo-2');
    this.historyRedoBtn.addEventListener('click', () => void this.redoBatch());

    this.refreshHistoryBar();
  }

  /** 刷新历史条的可见性（随页签）与两个按钮的可用态 / 悬停提示。 */
  private refreshHistoryBar(): void {
    if (!this.historyBarEl || !this.historyUndoBtn || !this.historyRedoBtn) return;

    // 文档属性页签不涉及批量操作：按钮条只在属性管理 / 标签管理里显示
    this.historyBarEl.toggle(this.activeTab !== 'document');

    const undoRecord = this.batchHistory.peekUndo();
    this.historyUndoBtn.disabled = !undoRecord || this.historyApplying;
    this.historyUndoBtn.title = undoRecord
      ? getTextInLanguage('properties-view.history-undo-tooltip').replace('{LABEL}', undoRecord.label)
      : getTextInLanguage('properties-view.history-undo');

    const redoRecord = this.batchHistory.peekRedo();
    this.historyRedoBtn.disabled = !redoRecord || this.historyApplying;
    this.historyRedoBtn.title = redoRecord
      ? getTextInLanguage('properties-view.history-redo-tooltip').replace('{LABEL}', redoRecord.label)
      : getTextInLanguage('properties-view.history-redo');
  }

  /**
   * 页签一「文档属性」：原有的整张属性表（跟随当前笔记）。
   *
   * 页眉只留文件路径——视图名与页签名都由标签栏承担，不再重复一个大标题。
   */
  private buildDocumentPane(): void {
    const pane = this.contentEl.createDiv('style-tuner-properties-pane');
    this.tabPanes.set('document', pane);

    const header = pane.createDiv('style-tuner-properties-header');
    this.fileEl = header.createDiv('style-tuner-properties-file');

    this.emptyEl = pane.createDiv('style-tuner-properties-empty');
    this.emptyEl.hide();

    this.rowsEl = pane.createDiv('style-tuner-properties-rows');

    const addRow = pane.createDiv('style-tuner-property-add');
    const addIcon = addRow.createSpan('style-tuner-property-add-icon');
    setIcon(addIcon, 'plus');
    this.addInputEl = addRow.createEl('input', {
      type: 'text',
      cls: 'style-tuner-property-add-input',
      attr: { placeholder: getTextInLanguage('properties-view.add-placeholder'), spellcheck: 'false' },
    });
    this.addInputEl.addEventListener('keydown', (event) => {
      if (event.key !== 'Enter') return;
      // 输入法组合中的 Enter 是「确认拼音」，不是提交
      if (event.isComposing) return;
      // 回车永远确认输入框原文（Tab 才补全候选，见 TabCompleteSuggest）。弹层
      // 开着时基类已在捕获阶段确认过一次并清空输入框，这里拿到空串自然空转；
      // 弹层没开时这里才是真正干活的那次
      event.preventDefault();
      this.addProperty(this.addInputEl?.value ?? '');
    });

    // 候选弹层：点进输入框列出库内其它笔记用过的属性键，键入时过滤；
    // 实例由 `AbstractInputSuggest` 内部的事件监听持有，无需自己留引用之外的挂载
    this.addKeySuggest = new PropertyKeySuggest(
      this.app,
      this.addInputEl,
      () => this.propertyKeyOptions(),
      (key) => this.addProperty(key)
    );
  }

  /**
   * 页签二「属性管理」：全库属性清单的三列表格。
   *
   * 「隐藏使用次数为 0」的复选框与三列的排序筛选都在表头上（见 renderManage），
   * 这里只建容器。
   */
  private buildManagePane(): void {
    const pane = this.contentEl.createDiv('style-tuner-properties-pane');
    this.tabPanes.set('manage', pane);

    // 专属类:三列表格的列宽只该作用于属性管理,标签管理仍是两列横向布局
    this.manageListEl = pane.createDiv('style-tuner-properties-stat-list style-tuner-properties-manage-list');
  }

  /** 页签三「标签管理」：全库标签清单。 */
  private buildTagsPane(): void {
    const pane = this.contentEl.createDiv('style-tuner-properties-pane');
    this.tabPanes.set('tags', pane);
    this.tagsListEl = pane.createDiv('style-tuner-properties-stat-list');
  }

  /** 切换页签：换高亮与可见面板，并刷新目标面板的列表。 */
  private setActiveTab(tab: PropertiesViewTab): void {
    this.activeTab = tab;

    for (const [id, button] of this.tabButtons) {
      button.toggleClass('is-active', id === tab);
    }
    for (const [id, pane] of this.tabPanes) {
      if (id === tab) pane.show();
      else pane.hide();
    }

    // 历史条跟着页签走：文档属性页签没有批量操作，不显示撤回 / 重做
    this.refreshHistoryBar();

    if (tab === 'manage') this.renderManage();
    else if (tab === 'tags') void this.renderTags();
  }

  async onClose(): Promise<void> {
    for (const timer of this.writeTimers.values()) window.clearTimeout(timer);
    this.writeTimers.clear();
    if (this.renderTimer !== null) window.clearTimeout(this.renderTimer);
    this.renderTimer = null;
    if (this.statRenderTimer !== null) window.clearTimeout(this.statRenderTimer);
    this.statRenderTimer = null;
    if (this.displayNameSaveTimer !== null) {
      // 关视图时还有没落盘的译名编辑：立即存，别丢字
      window.clearTimeout(this.displayNameSaveTimer);
      this.displayNameSaveTimer = null;
      void this.plugin.saveSettings();
    }
  }

  /**
   * 设置变化后让已打开的属性视图重读配置。
   *
   * 正在编辑译名时跳过：此刻的设置变化往往就是那次编辑本身（输入 → 防抖落盘 →
   * saveSettings → 回到这里），输入框里已经是最新状态，重建只会把焦点和输入法
   * 组合拆走（「输入一个字就被踢出编辑」就是它）。被跳过的刷新由 `displayNameDirty`
   * 记账，失焦补画时一并结算——文档页签的译名由此同步。
   */
  refreshConfig(): void {
    if (this.manageFocusKey && this.activeTab === 'manage') return;
    this.scheduleRender(0);
  }

  /**
   * 「标签」设置里微博话题修正开关切换：作废标签 / 候选索引并重画列表。
   * 已经打开着的标签管理页签要跟着刷新，否则会停留在旧口径。
   */
  onWeiboTopicFixChanged(): void {
    this.listValueIndex.invalidate();
    this.vaultTagIndex.invalidate();
    if (this.activeTab === 'manage' || this.activeTab === 'tags') {
      this.scheduleStatRender();
    }
  }

  private registerViewEvents(): void {
    this.registerEvent(this.app.workspace.on('active-leaf-change', () => this.syncFile()));
    this.registerEvent(this.app.workspace.on('file-open', () => this.syncFile()));
    this.registerEvent(
      this.app.metadataCache.on('changed', (file) => {
        // 任何一篇笔记变了都可能带来新的列表值 / 标签 / 属性使用数
        // → 三个候选索引整体作废（下次取时重建）
        this.listValueIndex.invalidate();
        this.vaultTagIndex.invalidate();

        // 统计列表跟着任何笔记的缓存更新收敛（见 scheduleStatRender 的说明）
        if (this.activeTab === 'manage' || this.activeTab === 'tags') {
          this.scheduleStatRender();
        }

        if (file !== this.currentFile) return;
        // 缓存跟上自己写下去的值后就撤掉那份乐观值；即使这次 changed 落在抑制
        // 窗口里也要先对账，否则乐观值会一直盖住缓存、拖到超时才失效。
        this.settlePendingValues(file);
        if (Date.now() < this.suppressUntil) return;
        // 正在这个视图里打字时不要整体重画，否则光标会被抽走
        if (this.hasFocus()) {
          this.needsRefresh = true;
          return;
        }
        this.scheduleRender(RENDER_DELAY);
      })
    );

    // 删文件 / 改名会让候选里的值、标签、属性使用数变化，同样作废。
    // 这两类事件在 `vault` 上（`metadataCache` 的类型定义里没有 rename）。
    this.registerEvent(
      this.app.vault.on('delete', () => {
        this.listValueIndex.invalidate();
        this.vaultTagIndex.invalidate();
      })
    );
    this.registerEvent(
      this.app.vault.on('rename', () => {
        this.listValueIndex.invalidate();
        this.vaultTagIndex.invalidate();
      })
    );
  }

  /**
   * 跟随当前活动笔记。
   *
   * 侧边栏获得焦点时 `getActiveFile()` 仍指向原来那篇笔记；只有它变成 `null`
   * 或非 Markdown 时才保持不动，避免点一下侧边栏就清空整张表。
   */
  private syncFile(): void {
    const active = this.app.workspace.getActiveFile();
    if (!active || active.extension !== 'md') return;
    if (active === this.currentFile) return;

    this.currentFile = active;
    this.extraKeys = [];
    // 乐观值是「这一篇」的，换文档就作废
    this.clearPendingValues();
    // 换文档 = 新的编辑上下文：不管此前停在属性管理还是标签管理（都是全库视角，
    // 与文档无关），切回文档属性，让这篇笔记的属性表立即可见。编辑中的译名改动
    // 由输入框 blur 的结算逻辑兜底，不会丢
    this.setActiveTab('document');
    this.render();
  }

  /**
   * 记下「我刚写下去、缓存还没跟上」的值。
   *
   * 写盘后 `metadataCache` 会滞后几十到几百毫秒，这期间任何重画都会读到旧值，
   * 把刚删掉的列表项「复活」一下再消失——就是胶囊删除时那一闪。
   * @param {string} key 属性键名
   * @param {unknown} value 刚写下去的值；空值表示这个键已经删掉
   */
  private rememberPending(key: string, value: unknown): void {
    this.pendingValues.set(key, value);

    const previous = this.pendingTimers.get(key);
    if (previous !== undefined) window.clearTimeout(previous);

    // 兜底：缓存一直没更新时，也别让这份乐观值长期盖住磁盘真值
    this.pendingTimers.set(
      key,
      window.setTimeout(() => {
        this.pendingTimers.delete(key);
        this.pendingValues.delete(key);
      }, WRITE_SUPPRESS * 2),
    );
  }

  /** 缓存已经跟上自己写入的值 → 撤掉该条乐观值（继续留着会盖住后续的其它修改）。 */
  private settlePendingValues(file: TFile): void {
    if (this.pendingValues.size === 0) return;

    const cached = this.app.metadataCache.getFileCache(file)?.frontmatter as
      | Record<string, unknown>
      | undefined;

    for (const [key, value] of [...this.pendingValues]) {
      const matches = isBlankValue(value)
        ? !cached || !Object.prototype.hasOwnProperty.call(cached, key)
        : !!cached && JSON.stringify(cached[key]) === JSON.stringify(value);

      if (!matches) continue;

      this.pendingValues.delete(key);
      const timer = this.pendingTimers.get(key);
      if (timer !== undefined) {
        window.clearTimeout(timer);
        this.pendingTimers.delete(key);
      }
    }
  }

  /** 撤掉单个键的乐观值（写盘失败时用）。 */
  private forgetPending(key: string): void {
    this.pendingValues.delete(key);
    const timer = this.pendingTimers.get(key);
    if (timer !== undefined) {
      window.clearTimeout(timer);
      this.pendingTimers.delete(key);
    }
  }

  private clearPendingValues(): void {
    for (const timer of this.pendingTimers.values()) window.clearTimeout(timer);
    this.pendingTimers.clear();
    this.pendingValues.clear();
  }

  private hasFocus(): boolean {
    const active = document.activeElement;
    return !!active && this.contentEl.contains(active);
  }

  private scheduleRender(delay = RENDER_DELAY): void {
    if (this.renderTimer !== null) window.clearTimeout(this.renderTimer);
    this.renderTimer = window.setTimeout(() => {
      this.renderTimer = null;
      this.render();
    }, delay);
  }

  /**
   * 统计列表（属性管理 / 标签管理）的防抖重画。
   *
   * 它们是纯文本，重画不抢焦点——所以**任何**笔记的缓存更新都值得跟一眼，不像
   * 文档页签那样只关心当前文件。关键场景：批量重命名后各文件的缓存逐个异步跟上，
   * 每次更新作废索引 + 安排一次重画，显示随事件流收敛到最终状态；批量刚结束时的
   * 立即重画反而会展示「一半新一半旧」的混合缓存（改十个标签显示 9 + 1 的残留
   * 就是它），靠这条链路自然修正。
   */
  private scheduleStatRender(): void {
    if (this.statRenderTimer !== null) window.clearTimeout(this.statRenderTimer);
    this.statRenderTimer = window.setTimeout(() => {
      this.statRenderTimer = null;
      if (this.activeTab === 'manage') this.renderManage();
      else if (this.activeTab === 'tags') void this.renderTags();
    }, RENDER_DELAY);
  }

  private getEntries(): YamlAttributeEntry[] {
    const config = this.plugin.settings?.ruleConfigs?.['insert-yaml-attributes'] as
      | { 'text-to-insert'?: unknown }
      | undefined;

    return normalizeYamlAttributeEntries(config?.['text-to-insert']);
  }

  /** 「YAML 键优先级排序」规则里配置的键（标签页行序与文档物理排序共用这份输入）。 */
  private getPriorityKeys(): string[] {
    const config = this.plugin.settings?.ruleConfigs?.['yaml-key-sort'] as
      | { 'yaml-key-priority-sort-order'?: unknown }
      | undefined;
    const raw = config?.['yaml-key-priority-sort-order'];
    return Array.isArray(raw) ? raw.map((key) => String(key)) : [];
  }

  /** 「属性显示名」映射（键名小写 → 显示名），译名解耦后的回退来源。 */
  private getDisplayNames(): Record<string, string> {
    const config = this.plugin.settings?.ruleConfigs?.['insert-yaml-attributes'] as
      | { 'property-display-names'?: unknown }
      | undefined;
    const raw = config?.['property-display-names'];
    if (!Array.isArray(raw)) return {};

    const map: Record<string, string> = {};
    for (const item of raw) {
      if (!item || typeof item !== 'object') continue;
      const record = item as { key?: unknown; name?: unknown };
      const key = typeof record.key === 'string' ? record.key.trim().toLowerCase() : '';
      const name = typeof record.name === 'string' ? record.name.trim() : '';
      if (key && name) map[key] = name;
    }
    return map;
  }

  private readFrontmatter(file: TFile): Record<string, unknown> | null {
    const frontmatter = this.app.metadataCache.getFileCache(file)?.frontmatter;
    if (!frontmatter && this.pendingValues.size === 0) return null;

    // `position` 是元数据缓存塞进去的定位信息，不是用户的属性
    const { position, ...rest } = (frontmatter ?? {}) as Record<string, unknown> & {
      position?: unknown;
    };
    void position;

    // 叠加「自己刚写下去」的值：缓存滞后时重画会看到旧值，删掉的列表项会先复活
    // 再消失（胶囊删除的那一闪就是它）
    return applyPendingValues(rest, this.pendingValues);
  }

  private render(): void {
    if (!this.rowsEl || !this.emptyEl) return;

    this.rowsEl.empty();
    this.emptyEl.hide();

    const file = this.currentFile;
    this.fileEl?.setText(file ? file.path : '');

    if (!file) {
      this.emptyEl.setText(getTextInLanguage('properties-view.empty'));
      this.emptyEl.show();
    } else {
      // 「YAML 时间戳」规则配置的 created / modified：类型与读写格式都以它为准
      const timestamps = readTimestampKeys(this.plugin.settings);
      const typeHints: Record<string, PropertyRow['type']> = {};
      for (const info of timestamps.values()) {
        typeHints[info.key] = timestampTypeFor(info.format);
      }

      const rows = buildPropertyRows({
        frontmatter: this.readFrontmatter(file),
        entries: this.getEntries(),
        registeredType: (key) => readPropertyType(this.app, key),
        extraKeys: this.extraKeys,
        typeHints,
        // 英文界面不翻译：键名本身就是英文，译名只会多一层隔阂。
        // 语言在会话内不会变，所以每次渲染现算一次即可。
        useLabels: !isEnglishUi(),
        priorityKeys: this.getPriorityKeys(),
        displayNames: this.getDisplayNames(),
      });

      if (rows.length === 0) {
        this.emptyEl.setText(getTextInLanguage('properties-view.no-properties'));
        this.emptyEl.show();
      }

      const handlers = this.rowHandlers();
      for (const row of rows) {
        this.rowsEl.appendChild(createPropertyRow(row, handlers, timestamps.get(row.key)));
      }
    }

    // 非文档页签的列表跟着元数据走：只在可见时刷新（切页签时会各自重画），
    // 藏在后台的不必白算
    if (this.activeTab === 'manage') this.renderManage();
    else if (this.activeTab === 'tags') void this.renderTags();
  }

  /**
   * 属性管理列表：三列表格（属性 / 译名 / 统计），全库出现过的属性键，
   * 按使用笔记数从高到低。
   *
   * 数据与「添加属性」的下拉候选同源（`allVaultPropertyKeys`），但**不做任何
   * 排除**——这里是全库清单，当前笔记有没有、是不是标准键都照列。使用次数为 0
   * 的键来自 types.json 里登记过、还没被任何笔记用到的条目，用复选框按需隐藏。
   * 译名列行内编辑「属性显示名」映射（与设置页同一份数据），单击属性列跳搜索。
   */
  private renderManage(): void {
    if (!this.manageListEl) return;
    // 先抄下焦点键再清空列表：正在聚焦的输入框被摘走时，浏览器可能补发 blur
    // 把 manageFocusKey 清掉——重画结束后的回焦点要用这份抄本，不能信活值
    const focusKey = this.manageFocusKey;
    this.manageListEl.empty();

    // 行类型与文档页签同一套解析（固定键 > 时间戳 hint > 标准条目 > types.json
    // 登记 > 按值推断）：两处图标才不会打架，类型菜单的勾选态也由此对齐。
    // 管理页没有单篇文档的值，推断一环传 undefined（落「文本」）
    const typeHints: Record<string, PropertyRow['type']> = {};
    for (const info of readTimestampKeys(this.plugin.settings).values()) {
      typeHints[info.key] = timestampTypeFor(info.format);
    }
    const entries = new Map(
      this.getEntries().map((entry) => [entry.key.toLowerCase(), entry])
    );

    const options = rankPropertyKeyOptions(
      allVaultPropertyKeys(this.app).map((info) => ({
        key: info.key,
        type: resolvePropertyType(
          info.key,
          entries.get(info.key.toLowerCase())?.type ?? null,
          typeHints[info.key] ?? null,
          undefined,
          (key) => readPropertyType(this.app, key)
        ),
        count: info.count,
      }))
    );
    const visible = this.hideZeroCount ? options.filter((option) => option.count !== 0) : options;

    if (visible.length === 0) {
      this.manageListEl.createDiv({
        cls: 'style-tuner-properties-stat-empty',
        text: getTextInLanguage('properties-view.manage-empty'),
      });
      return;
    }

    const displayNames = this.getDisplayNames();
    // 各键的生效译名（标准条目译名优先，映射回退）：排序与译名列共用同一来源
    const effectiveNames = new Map<string, string>();
    for (const option of visible) {
      const lowerKey = option.key.toLowerCase();
      effectiveNames.set(
        lowerKey,
        entries.get(lowerKey)?.label?.trim() || displayNames[lowerKey] || ''
      );
    }

    // 三列表格：属性 / 译名 / 统计，表头点击排序（统计列还带「隐藏 0 次」复选框）。
    // 译名列行内直接编辑「属性显示名」映射，与设置页里那份列表写的是同一份数据
    const header = this.manageListEl.createDiv('style-tuner-properties-table-header');
    this.buildManageSortHeader(
      header,
      'key',
      'style-tuner-property-stat-key',
      'properties-view.manage-col-property'
    );
    this.buildManageSortHeader(
      header,
      'display',
      'style-tuner-property-stat-display',
      'properties-view.manage-col-display'
    );

    // 统计列：从旧工具栏挪进来的「隐藏使用次数为 0」复选框 + 排序按钮
    const countHeader = header.createSpan('style-tuner-property-stat-count');
    const hideZero = countHeader.createEl('input', {
      type: 'checkbox',
      attr: { 'aria-label': getTextInLanguage('properties-view.manage-hide-zero') },
    });
    hideZero.checked = this.hideZeroCount;
    hideZero.title = getTextInLanguage('properties-view.manage-hide-zero');
    hideZero.addEventListener('change', () => {
      this.hideZeroCount = hideZero.checked;
      this.renderManage();
    });
    this.buildManageSortButton(countHeader, 'count', 'properties-view.manage-col-count');

    for (const option of this.sortManageOptions(visible, effectiveNames)) {
      const row = this.manageListEl.createDiv('style-tuner-properties-stat-row');
      row.addClass('is-clickable');
      row.dataset.key = option.key;

      // 属性列：图标 + 键名。图标与文档属性页签同一套——同一个 button 样式、
      // 同一个类型菜单，点击即可全库登记的属性类型；键名单击跳转搜索该属性，
      // 复刻原生「所有属性」面板的默认行为——`["key"]` 是属性存在性操作符，
      // 命中拥有该键的笔记
      const keyCell = row.createSpan('style-tuner-property-stat-key');
      const icon = keyCell.createEl('button', {
        cls: 'style-tuner-property-stat-icon style-tuner-property-icon',
        attr: { type: 'button' },
      });
      icon.title = getTextInLanguage('properties-view.change-type');
      setIcon(icon, propertyKeyIcon(option));
      icon.addEventListener('click', (event) => {
        event.preventDefault();
        event.stopPropagation();
        openPropertyTypeMenu(event, option.key, option.type, (key, type) =>
          void this.changeType(key, type)
        );
      });
      keyCell.createSpan({ cls: 'style-tuner-property-stat-name', text: option.key });
      row.addEventListener('click', () => this.openGlobalSearch(`["${option.key}"]`));

      // 右键：菜单提供重命名 / 删除（交互与标签管理一致）。Obsidian 固定属性的
      // 键名由核心写死，两个操作都不可用
      const isReserved = isReservedPropertyKey(option.key);
      const isTimestampKey = Object.keys(typeHints).some(
        (hintKey) => hintKey.toLowerCase() === option.key.toLowerCase()
      );
      const hasStandardEntry = entries.has(option.key.toLowerCase());
      row.addEventListener('contextmenu', (event) => {
        event.preventDefault();
        const menu = new Menu();
        menu.addItem((item) =>
          item
            .setTitle(getTextInLanguage('properties-view.property-menu-rename'))
            .setIcon('lucide-pencil')
            .setDisabled(isReserved)
            .onClick(() => {
              new PropertyRenameModal(
                this.app,
                option.key,
                countPropertyNotes(this.app, option.key),
                (candidate) =>
                  // 候选名与被重命名的键是同一个属性（只差大小写）时不叫「合并」
                  candidate === option.key.toLowerCase()
                    ? null
                    : countPropertyNotes(this.app, candidate),
                (newKey) => void this.renamePropertyEverywhere(option.key, newKey)
              ).open();
            })
        );
        menu.addItem((item) =>
          item
            .setTitle(getTextInLanguage('properties-view.property-menu-delete'))
            .setIcon('lucide-trash-2')
            .setDisabled(isReserved)
            .onClick(() => {
              new PropertyDeleteConfirmModal(
                this.app,
                option.key,
                countPropertyNotes(this.app, option.key),
                { hasStandardEntry, isTimestampKey },
                (removeStandardEntry) =>
                  void this.deletePropertyEverywhere(option.key, removeStandardEntry)
              ).open();
            })
        );
        menu.showAtMouseEvent(event);
      });

      // 译名列：显示**生效值**（与排序同源——标准键条目译名优先、映射回退，
      // 与文档页签的解析一致）；行内编辑写回对应来源
      const lowerKey = option.key.toLowerCase();
      const displayCell = row.createSpan('style-tuner-property-stat-display');
      const displayInput = displayCell.createEl('input', {
        type: 'text',
        cls: 'style-tuner-property-stat-input',
        attr: { spellcheck: 'false' },
      });
      displayInput.value = effectiveNames.get(lowerKey) ?? '';
      displayCell.addEventListener('click', (event) => event.stopPropagation());
      displayInput.addEventListener('focus', () => {
        this.manageFocusKey = option.key;
      });
      displayInput.addEventListener('blur', () => {
        if (this.manageFocusKey === option.key) this.manageFocusKey = null;
        // 编辑会话结束：编辑期间被 refreshConfig 跳过的刷新在这里结算——
        // 有未落盘的改动先立即存，再补一次重画让文档页签的译名同步
        if (this.displayNameDirty) {
          this.displayNameDirty = false;
          if (this.displayNameSaveTimer !== null) {
            window.clearTimeout(this.displayNameSaveTimer);
            this.displayNameSaveTimer = null;
            void this.plugin.saveSettings();
          }
          this.scheduleRender(0);
        }
      });
      displayInput.addEventListener('input', (event) => {
        // 输入法组合中的拼音中间态不写映射：一次重画就会拆散组合。
        // 注意 Chromium 在 compositionend 之后不会再补发 input 事件，
        // 提交落地靠下面的 compositionend / change 监听
        if ((event as InputEvent).isComposing) return;
        this.setDisplayName(option.key, displayInput.value);
      });
      displayInput.addEventListener('compositionend', () => {
        // 组合提交（中文 / 日文等输入法确认）：此刻 value 已是定稿
        this.setDisplayName(option.key, displayInput.value);
      });
      displayInput.addEventListener('change', () => {
        // 失焦兜底：把任何漏网的改动（含撤销后的清空）落进映射
        this.setDisplayName(option.key, displayInput.value);
      });
      displayInput.addEventListener('keydown', (event) => {
        if (event.key === 'Enter' && !event.isComposing) {
          event.preventDefault();
          displayInput.blur();
        }
      });

      row.createSpan({ cls: 'style-tuner-property-stat-count', text: String(option.count ?? 0) });
    }

    // 焦点保持：列表重画（防抖落盘触发 / 元数据更新）后回到正在编辑的那一行，
    // 光标停在原输入框末尾——长句修改不会被打断
    if (focusKey) {
      const input = this.manageListEl.querySelector<HTMLInputElement>(
        `.style-tuner-properties-stat-row[data-key="${CSS.escape(focusKey)}"] .style-tuner-property-stat-input`
      );
      if (input) {
        input.focus();
        const end = input.value.length;
        input.setSelectionRange(end, end);
      }
    }
  }

  /** 表头的排序单元格：保留列类（列宽由三列网格统一控制），内部是排序按钮。 */
  private buildManageSortHeader(
    header: HTMLElement,
    column: ManageSortColumn,
    columnClass: string,
    labelKey: LanguageStringKey
  ): void {
    this.buildManageSortButton(header.createSpan(columnClass), column, labelKey);
  }

  /** 排序按钮：列名 + 方向箭头（未排序时是上下双箭头），点击循环切换。 */
  private buildManageSortButton(
    cell: HTMLElement,
    column: ManageSortColumn,
    labelKey: LanguageStringKey
  ): void {
    const active = this.manageSort?.column === column ? this.manageSort.direction : null;

    const button = cell.createEl('button', {
      cls: 'style-tuner-manage-sort',
      attr: { type: 'button', 'aria-label': getTextInLanguage(labelKey) },
    });
    if (active) button.addClass('is-active');
    button.createSpan({ cls: 'style-tuner-manage-sort-label', text: getTextInLanguage(labelKey) });
    const icon = button.createSpan('style-tuner-manage-sort-icon');
    setIcon(
      icon,
      active === 'asc'
        ? 'lucide-chevron-up'
        : active === 'desc'
          ? 'lucide-chevron-down'
          : 'lucide-chevrons-up-down'
    );
    button.title = getTextInLanguage('properties-view.manage-sort-hint');
    button.addEventListener('click', () => this.cycleManageSort(column));
  }

  /** 表头点击循环：无排序 → 升序 → 降序 → 默认（使用数高→低）。 */
  private cycleManageSort(column: ManageSortColumn): void {
    const current = this.manageSort;
    if (!current || current.column !== column) {
      this.manageSort = { column, direction: 'asc' };
    } else if (current.direction === 'asc') {
      this.manageSort = { column, direction: 'desc' };
    } else {
      this.manageSort = null;
    }
    this.renderManage();
  }

  /**
   * 表头筛选：按当前排序列重排（默认排序原样返回——`rankPropertyKeyOptions`
   * 已按使用数高→低给出）。
   *
   * 名称类排序大小写不敏感、按数字语义比较（`tag2` 排在 `tag10` 前面）；
   * 译名的空值恒排最后，升序降序都不让空白行挡在最前。
   */
  private sortManageOptions(
    options: PropertyKeyOption[],
    effectiveNames: ReadonlyMap<string, string>
  ): PropertyKeyOption[] {
    if (!this.manageSort) return options;

    const { column, direction } = this.manageSort;
    const factor = direction === 'asc' ? 1 : -1;

    return [...options].sort((a, b) => {
      if (column === 'count') {
        return ((a.count ?? 0) - (b.count ?? 0)) * factor;
      }

      if (column === 'display') {
        const aName = effectiveNames.get(a.key.toLowerCase()) ?? '';
        const bName = effectiveNames.get(b.key.toLowerCase()) ?? '';
        if (!aName && bName) return 1;
        if (aName && !bName) return -1;
        if (!aName && !bName) return 0;
        return aName.localeCompare(bName, undefined, { sensitivity: 'base', numeric: true }) * factor;
      }

      return a.key.localeCompare(b.key, undefined, { sensitivity: 'base', numeric: true }) * factor;
    });
  }

  /**
   * 行内译名编辑：写回**该键生效的那份来源**（内存立即生效，重画不丢字），防抖落盘。
   *
   * 标准键写「要插入的键」条目的 `label`（清空则删字段——与表单「留空不写 label」
   * 一致，避免磁盘出现 `label: ""`）；非标准键写「属性显示名」映射（清空删映射）。
   * 显示时的解析（条目译名优先、映射回退）与此保持同一优先级。
   */
  private setDisplayName(key: string, rawName: string): void {
    const name = rawName.trim();
    const lower = key.toLowerCase();

    const ruleConfig = (this.plugin.settings.ruleConfigs['insert-yaml-attributes'] ??= {}) as
      Record<string, unknown>;
    const standardEntries = ((ruleConfig['text-to-insert'] ??= []) as YamlAttributeEntry[]);
    const standardEntry = standardEntries.find((entry) => entry.key.toLowerCase() === lower);

    if (standardEntry) {
      if (name) standardEntry.label = name;
      else delete standardEntry.label;
    } else {
      const list = ((ruleConfig['property-display-names'] ??= []) as PropertyDisplayNameEntry[]);
      const existing = list.find((entry) => entry.key.toLowerCase() === lower);
      if (name) {
        if (existing) existing.name = name;
        else list.push({ key, name });
      } else if (existing) {
        // 清空 = 删掉这条映射，回退到键名本身
        list.splice(list.indexOf(existing), 1);
      }
    }

    this.displayNameDirty = true;
    this.scheduleDisplayNameSave();
  }

  private scheduleDisplayNameSave(): void {
    if (this.displayNameSaveTimer !== null) window.clearTimeout(this.displayNameSaveTimer);
    this.displayNameSaveTimer = window.setTimeout(() => {
      this.displayNameSaveTimer = null;
      void this.plugin.saveSettings();
    }, WRITE_DELAY);
  }

  /** 标签管理列表：全库标签（frontmatter 与行内都算），按使用笔记数从高到低。 */
  private async renderTags(): Promise<void> {
    if (!this.tagsListEl) return;
    const generation = ++this.tagsRenderGeneration;

    let stats: Awaited<ReturnType<VaultTagIndex['get']>>;
    try {
      stats = await this.vaultTagIndex.get();
    } catch (error) {
      logWarn(`could not build the vault tag index: ${error instanceof Error ? error.message : String(error)}`);
      return;
    }
    if (generation !== this.tagsRenderGeneration) return;
    if (!this.tagsListEl) return;
    this.tagsListEl.empty();

    if (stats.length === 0) {
      this.tagsListEl.createDiv({
        cls: 'style-tuner-properties-stat-empty',
        text: getTextInLanguage('properties-view.tags-empty'),
      });
      return;
    }

    for (const stat of stats) {
      const hidden = this.plugin.isTagHidden(stat.tag);
      const row = this.tagsListEl.createDiv('style-tuner-properties-stat-row');
      row.addClass('is-clickable');
      row.toggleClass('is-tag-hidden', hidden);
      // 带 `#` 展示，与 Obsidian 标签面板的观感一致
      row.createSpan({ cls: 'style-tuner-property-stat-name', text: `#${stat.tag}` });
      row.createSpan({ cls: 'style-tuner-property-stat-count', text: String(stat.count) });
      // 图标开关列：眼睛 = 显示，眼睛带斜线 = 隐藏文档（点击切换）
      const visibilityButton = row.createEl('button', {
        cls: 'style-tuner-tag-visibility clickable-icon',
        attr: { type: 'button' },
      });
      this.applyTagVisibilityButton(visibilityButton, hidden);
      visibilityButton.addEventListener('click', (event) => {
        event.preventDefault();
        event.stopPropagation();
        // 现读当前状态再取反：连点两下也能正确切回，不依赖渲染时的闭包值
        void this.toggleTagHidden(
          stat.tag,
          !this.plugin.isTagHidden(stat.tag),
          visibilityButton
        );
      });

      // 单击：跳转搜索该标签（复刻文档属性里点标签的默认行为）
      row.addEventListener('click', () => this.openTagSearch(stat.tag));
      // 右键：菜单提供重命名 / 删除（参考 Tag Wrangler 的标签面板交互）
      row.addEventListener('contextmenu', (event) => {
        event.preventDefault();
        const menu = new Menu();
        menu.addItem((item) =>
          item
            .setTitle(getTextInLanguage('properties-view.tag-menu-rename'))
            .setIcon('lucide-pencil')
            .onClick(() => {
              new TagRenameModal(
                this.app,
                stat.tag,
                stat.count,
                (tag) => {
                  // 合并提示：目标名已是库里标签时给出它的现存笔记数（大小写不敏感）
                  const lower = tag.toLowerCase();
                  const existing = stats.find(
                    (candidate) => candidate.tag.toLowerCase() === lower
                  );
                  return existing ? existing.count : null;
                },
                (newTag, includeSubtree) => void this.renameTag(stat.tag, newTag, includeSubtree)
              ).open();
            })
        );
        menu.addItem((item) =>
          item
            .setTitle(getTextInLanguage('properties-view.tag-menu-delete'))
            .setIcon('lucide-trash-2')
            .onClick(() => {
              // 影响面计数按「含子标签」口径实时查询（确认弹窗内可切换）
              new TagDeleteConfirmModal(
                this.app,
                stat.tag,
                (includeSubtree) => this.countTagNotes(stat.tag, includeSubtree),
                (includeSubtree) => void this.deleteTag(stat.tag, includeSubtree)
              ).open();
            })
        );
        menu.showAtMouseEvent(event);
      });
    }
  }

  /** 按隐藏状态刷新那一行的图标、tooltip、无障碍属性与弱化样式。 */
  private applyTagVisibilityButton(button: HTMLElement, hidden: boolean): void {
    const label = getTextInLanguage(
      hidden ? 'properties-view.tag-visibility-show' : 'properties-view.tag-visibility-hide'
    );
    button.classList.toggle('is-hidden', hidden);
    button.setAttribute('aria-label', label);
    button.setAttribute('aria-pressed', hidden ? 'true' : 'false');
    button.setAttribute('data-hidden', hidden ? 'true' : 'false');
    button.setAttribute('title', label);
    setIcon(button, hidden ? 'eye-off' : 'eye');
    const row = button.closest<HTMLElement>('.style-tuner-properties-stat-row');
    row?.classList.toggle('is-tag-hidden', hidden);
  }

  /** 切换某个标签的显示 / 隐藏（隐藏后拥有该标签的文档从文件列表与关系图谱中隐去）。 */
  private async toggleTagHidden(
    tag: string,
    hidden: boolean,
    button: HTMLElement
  ): Promise<void> {
    try {
      await this.plugin.setTagHidden(tag, hidden);
    } catch (error) {
      logWarn(
        `could not toggle hidden state for tag "${tag}": ${
          error instanceof Error ? error.message : String(error)
        }`
      );
      return;
    }
    this.applyTagVisibilityButton(button, hidden);
  }

  /** 批量重命名标签：进度提示 + 完成/失败汇总，随后刷新索引与列表。 */
  private async renameTag(oldTag: string, newTag: string, includeSubtree: boolean): Promise<void> {
    let progressNotice: Notice | null = null;
    const result = await renameVaultTag(this.app, oldTag, newTag, {
      includeSubtree,
      onProgress: ({ done, total }) => {
        progressNotice ??= new Notice('', 0);
        progressNotice.setMessage(
          getTextInLanguage('properties-view.tag-rename-progress')
            .replace('{DONE}', String(done))
            .replace('{TOTAL}', String(total))
        );
      },
    });
    progressNotice?.hide();

    if (result.total === 0) {
      new Notice(getTextInLanguage('properties-view.tag-rename-none'));
      return;
    }

    // 批量重命名标签会同步更新 frontmatter 与正文行内
    this.vaultTagIndex.invalidate();
    this.listValueIndex.invalidate();

    // 批量写盘会触发一串 changed 逐个作废索引，统计列表靠 scheduleStatRender
    // 随事件流收敛到最终状态——这里不做立即重画：此刻缓存还是「一半新一半旧」，
    // 改十个标签显示 9 + 1 的残留就是它，靠这条链路自然修正。
    this.vaultTagIndex.invalidate();
    this.listValueIndex.invalidate();

    // 入历史：标签操作只动文件，无配置侧；撤回 / 重做按全文快照还原
    this.batchHistory.record({
      kind: 'tag-rename',
      label: this.batchLabel('properties-view.history-label-tag-rename', {
        FROM: `#${oldTag}`,
        TO: `#${newTag}`,
      }),
      files: result.snapshots,
    });
    this.refreshHistoryBar();

    const succeeded = result.done - result.failed;
    if (succeeded > 0) {
      // 隐藏列表跟着标签迁移，避免重命名后隐私文档重新露出来
      await this.plugin.renameHiddenTag(oldTag, newTag, includeSubtree);
      new Notice(
        getTextInLanguage('properties-view.tag-rename-done')
          .replace('{COUNT}', String(succeeded))
          .replace('{TAG}', newTag)
      );
    }
    if (result.failed > 0) {
      new Notice(
        getTextInLanguage('properties-view.tag-rename-failed').replace('{COUNT}', String(result.failed))
      );
    }
  }

  /** 受影响的笔记数（缓存口径，子树：标签本身或 `tag/…` 后代都算）。 */
  private countTagNotes(tag: string, includeSubtree = true): number {
    return this.vaultTagIndex.countFilesUsingTag(tag.toLowerCase(), includeSubtree);
  }

  /** 批量删除标签：进度提示 + 完成/失败汇总，随后刷新索引与列表。 */
  private async deleteTag(tag: string, includeSubtree: boolean): Promise<void> {
    let progressNotice: Notice | null = null;
    const result = await deleteVaultTag(this.app, tag, {
      includeSubtree,
      onProgress: ({ done, total }) => {
        progressNotice ??= new Notice('', 0);
        progressNotice.setMessage(
          getTextInLanguage('properties-view.tag-delete-progress')
            .replace('{DONE}', String(done))
            .replace('{TOTAL}', String(total))
        );
      },
    });
    progressNotice?.hide();

    if (result.total === 0) {
      new Notice(getTextInLanguage('properties-view.tag-rename-none'));
      return;
    }

    this.vaultTagIndex.invalidate();
    this.listValueIndex.invalidate();

    // 入历史：标签操作只动文件，无配置侧；撤回 / 重做按全文快照还原
    this.batchHistory.record({
      kind: 'tag-delete',
      label: this.batchLabel('properties-view.history-label-tag-delete', { TAG: `#${tag}` }),
      files: result.snapshots,
    });
    this.refreshHistoryBar();

    if (this.activeTab === 'tags') void this.renderTags();

    const succeeded = result.done - result.failed;
    if (succeeded > 0) {
      // 标签删掉了，隐藏项也没必要留着
      await this.plugin.removeHiddenTag(tag, includeSubtree);
      new Notice(
        getTextInLanguage('properties-view.tag-delete-done')
          .replace('{COUNT}', String(succeeded))
          .replace('{TAG}', tag)
      );
    }
    if (result.failed > 0) {
      new Notice(
        getTextInLanguage('properties-view.tag-delete-failed').replace('{COUNT}', String(result.failed))
      );
    }
  }

  /** 拼一条批量操作的说明文案（`{KEY}` 占位符逐个替换），入历史与通知都用它。 */
  private batchLabel(key: LanguageStringKey, params: Record<string, string>): string {
    let text = getTextInLanguage(key);
    for (const [param, value] of Object.entries(params)) {
      text = text.replace(`{${param}}`, value);
    }
    return text;
  }

  /** 配置快照点：三份数组的深拷贝（缺失记空数组——读侧行为与缺键等价）。 */
  private captureSettingsPoint(): BatchSettingsPoint {
    const cloneArray = (value: unknown): unknown[] =>
      Array.isArray(value) ? (JSON.parse(JSON.stringify(value)) as unknown[]) : [];

    const ruleConfig = this.plugin.settings.ruleConfigs['insert-yaml-attributes'] as
      | Record<string, unknown>
      | undefined;
    const sortConfig = this.plugin.settings.ruleConfigs['yaml-key-sort'] as
      | Record<string, unknown>
      | undefined;

    return {
      textToInsert: cloneArray(ruleConfig?.['text-to-insert']),
      displayNames: cloneArray(ruleConfig?.['property-display-names']),
      priorityKeys: cloneArray(sortConfig?.['yaml-key-priority-sort-order']),
    };
  }

  /** 把配置快照点写回设置（再克隆一次，避免快照与活数组互相串改）。 */
  private restoreSettingsPoint(point: BatchSettingsPoint): void {
    const cloneArray = (value: unknown): unknown[] =>
      Array.isArray(value) ? (JSON.parse(JSON.stringify(value)) as unknown[]) : [];

    const ruleConfig = (this.plugin.settings.ruleConfigs['insert-yaml-attributes'] ??= {}) as
      Record<string, unknown>;
    ruleConfig['text-to-insert'] = cloneArray(point.textToInsert);
    ruleConfig['property-display-names'] = cloneArray(point.displayNames);

    const sortConfig = (this.plugin.settings.ruleConfigs['yaml-key-sort'] ??= {}) as
      Record<string, unknown>;
    sortConfig['yaml-key-priority-sort-order'] = cloneArray(point.priorityKeys);

    void this.plugin.saveSettings();
  }

  /** 读 types.json 整份数据（能力探测，拿不到返回 undefined——记录里就缺省这一侧）。 */
  private async readTypesData(): Promise<unknown> {
    const vault = this.app.vault as unknown as {
      readConfigJson?: (name: string) => Promise<unknown>;
    };
    if (typeof vault.readConfigJson !== 'function') return undefined;
    try {
      return await vault.readConfigJson('types');
    } catch {
      return undefined;
    }
  }

  /** 把 types.json 整份写回（撤回 / 重做里类型登记侧的最后一步）。 */
  private async restoreTypesData(data: unknown): Promise<void> {
    const vault = this.app.vault as unknown as {
      writeConfigJson?: (name: string, data: unknown) => Promise<unknown>;
    };
    if (typeof vault.writeConfigJson !== 'function') return;
    try {
      await vault.writeConfigJson('types', data ?? {});
    } catch (error) {
      logWarn(
        `could not restore types.json: ${error instanceof Error ? error.message : String(error)}`
      );
    }
  }

  /**
   * 按快照逐篇还原文件：撤回要求当前内容等于 `after` 才写回 `before`，重做反之。
   *
   * 内容对不上 = 操作之后用户又编辑过这篇——**跳过并计数，绝不覆盖**；文件被
   * 删除 / 改名同样跳过。部分跳过不影响整体撤回（其余篇照常还原），已跳过的
   * 篇目重做时也由同一套比对兜着。
   */
  private async restoreBatchFiles(
    snapshots: BatchFileSnapshot[],
    direction: 'undo' | 'redo'
  ): Promise<{ restored: number; skipped: number }> {
    let restored = 0;
    let skipped = 0;

    for (const snapshot of snapshots) {
      const file = this.app.vault.getAbstractFileByPath(snapshot.path);
      if (!(file instanceof TFile)) {
        skipped += 1;
        continue;
      }

      const current = await this.app.vault.cachedRead(file);
      const expected = direction === 'undo' ? snapshot.after : snapshot.before;
      const target = direction === 'undo' ? snapshot.before : snapshot.after;
      if (current !== expected) {
        skipped += 1;
        continue;
      }
      if (current === target) continue;

      try {
        await this.app.vault.modify(file, target);
        restored += 1;
      } catch (error) {
        skipped += 1;
        logWarn(
          `could not restore "${file.path}" during batch ${direction}: ${
            error instanceof Error ? error.message : String(error)
          }`
        );
      }
    }

    return { restored, skipped };
  }

  /** 撤回最近一次批量操作（文件快照 + 属性操作的配置与类型登记）。 */
  private async undoBatch(): Promise<void> {
    if (this.historyApplying) return;
    const record = this.batchHistory.takeUndo();
    if (!record) return;

    this.historyApplying = true;
    this.refreshHistoryBar();
    try {
      await this.applyBatchRecord(record, 'undo');
      this.batchHistory.recordRedo(record);
    } finally {
      this.historyApplying = false;
      this.refreshHistoryBar();
    }
  }

  /** 重做最近一次被撤回的批量操作。 */
  private async redoBatch(): Promise<void> {
    if (this.historyApplying) return;
    const record = this.batchHistory.takeRedo();
    if (!record) return;

    this.historyApplying = true;
    this.refreshHistoryBar();
    try {
      await this.applyBatchRecord(record, 'redo');
      this.batchHistory.recordUndo(record);
    } finally {
      this.historyApplying = false;
      this.refreshHistoryBar();
    }
  }

  /** 应用一条操作记录的对应一侧，并作废候选索引、重画页签、给出通知。 */
  private async applyBatchRecord(
    record: BatchOperationRecord,
    direction: 'undo' | 'redo'
  ): Promise<void> {
    const { skipped } = await this.restoreBatchFiles(record.files, direction);

    if (record.settings) {
      this.restoreSettingsPoint(
        direction === 'undo' ? record.settings.before : record.settings.after
      );
    }
    if (record.typesData) {
      await this.restoreTypesData(
        direction === 'undo' ? record.typesData.before : record.typesData.after
      );
    }

    this.listValueIndex.invalidate();
    this.vaultTagIndex.invalidate();
    this.scheduleRender(0);
    this.scheduleStatRender();

    new Notice(
      getTextInLanguage(
        direction === 'undo' ? 'properties-view.history-undone' : 'properties-view.history-redone'
      ).replace('{LABEL}', record.label)
    );
    if (skipped > 0) {
      new Notice(
        getTextInLanguage('properties-view.history-skipped').replace('{COUNT}', String(skipped))
      );
    }
  }

  /** 全库批量重命名属性：进度提示 + 完成/失败汇总，随后迁移类型登记与配置引用。 */
  private async renamePropertyEverywhere(oldKey: string, newKey: string): Promise<void> {
    // 配置与类型登记的前态：文件批量不碰它们，但随后的迁移会，所以先抓下来
    const settingsBefore = this.captureSettingsPoint();
    const typesBefore = await this.readTypesData();

    let progressNotice: Notice | null = null;
    const result = await renameVaultProperty(this.app, oldKey, newKey, {
      onProgress: ({ done, total }) => {
        progressNotice ??= new Notice('', 0);
        progressNotice.setMessage(
          getTextInLanguage('properties-view.property-rename-progress')
            .replace('{DONE}', String(done))
            .replace('{TOTAL}', String(total))
        );
      },
    });
    progressNotice?.hide();

    if (result.total === 0) {
      new Notice(getTextInLanguage('properties-view.property-rename-none'));
      return;
    }

    // 类型登记迁移：旧键的登记移除，新键按原类型登记（旧键没登记过就只清旧的）
    const previousType = readPropertyType(this.app, oldKey);
    await removePropertyTypeRegistration(this.app, oldKey);
    if (previousType) await assignPropertyType(this.app, newKey, previousType);

    // 配置里的引用跟着键走：条目键名、显示名映射、优先级列表
    this.renameStandardReferences(oldKey, newKey);

    // 键名变了，列表值索引里挂在旧键下的候选整体作废
    this.listValueIndex.invalidate();
    this.scheduleStatRender();

    // 入历史：文件按全文快照还原，配置与类型登记按前后态写回
    const settingsAfter = this.captureSettingsPoint();
    const typesAfter = await this.readTypesData();
    const record: BatchOperationRecord = {
      kind: 'property-rename',
      label: this.batchLabel('properties-view.history-label-property-rename', {
        FROM: oldKey,
        TO: newKey,
      }),
      files: result.snapshots,
      settings: { before: settingsBefore, after: settingsAfter },
    };
    if (typesBefore !== undefined && typesAfter !== undefined) {
      record.typesData = { before: typesBefore, after: typesAfter };
    }
    this.batchHistory.record(record);
    this.refreshHistoryBar();

    const succeeded = result.done - result.failed;
    if (succeeded > 0) {
      new Notice(
        getTextInLanguage('properties-view.property-rename-done')
          .replace('{COUNT}', String(succeeded))
          .replace('{KEY}', newKey)
      );
    }
    if (result.failed > 0) {
      new Notice(
        getTextInLanguage('properties-view.property-rename-failed').replace('{COUNT}', String(result.failed))
      );
    }
  }

  /** 全库批量删除属性：进度提示 + 完成/失败汇总，随后清类型登记与（可选）配置引用。 */
  private async deletePropertyEverywhere(key: string, removeStandardEntry: boolean): Promise<void> {
    // 配置与类型登记的前态：文件批量不碰它们，但随后的清理会，所以先抓下来
    const settingsBefore = this.captureSettingsPoint();
    const typesBefore = await this.readTypesData();

    let progressNotice: Notice | null = null;
    const result = await deleteVaultProperty(this.app, key, {
      onProgress: ({ done, total }) => {
        progressNotice ??= new Notice('', 0);
        progressNotice.setMessage(
          getTextInLanguage('properties-view.property-delete-progress')
            .replace('{DONE}', String(done))
            .replace('{TOTAL}', String(total))
        );
      },
    });
    progressNotice?.hide();

    if (result.total === 0) {
      new Notice(getTextInLanguage('properties-view.property-delete-none'));
      return;
    }

    await removePropertyTypeRegistration(this.app, key);

    // 「要插入的键」等配置按确认弹窗里的选择处理：不勾时条目保留，lint 会按
    // 配置把键重新插回标准骨架
    if (removeStandardEntry) this.removeStandardReferences(key);

    this.listValueIndex.invalidate();
    this.scheduleStatRender();

    // 入历史：文件按全文快照还原，配置与类型登记按前后态写回
    const settingsAfter = this.captureSettingsPoint();
    const typesAfter = await this.readTypesData();
    const record: BatchOperationRecord = {
      kind: 'property-delete',
      label: this.batchLabel('properties-view.history-label-property-delete', { KEY: key }),
      files: result.snapshots,
      settings: { before: settingsBefore, after: settingsAfter },
    };
    if (typesBefore !== undefined && typesAfter !== undefined) {
      record.typesData = { before: typesBefore, after: typesAfter };
    }
    this.batchHistory.record(record);
    this.refreshHistoryBar();

    const succeeded = result.done - result.failed;
    if (succeeded > 0) {
      new Notice(
        getTextInLanguage('properties-view.property-delete-done')
          .replace('{COUNT}', String(succeeded))
          .replace('{KEY}', key)
      );
    }
    if (result.failed > 0) {
      new Notice(
        getTextInLanguage('properties-view.property-delete-failed').replace('{COUNT}', String(result.failed))
      );
    }
  }

  /**
   * 键名变更后同步配置里的引用：「要插入的键」条目、「属性显示名」映射、
   * 「YAML 键优先级排序」的优先级列表。内存立即生效，防抖落盘。
   *
   * 目标键已有引用时执行**「目标接纳源」**：目标条目 / 译名保持原样（缺译名 /
   * 默认值时补上源的），源条目移除。不然会出现两条同名条目，而源条目还占着
   * 原来的位置——文档页签取数组第一条、映射取后写入的，无论哪边都会让源配置
   * 顶掉目标，看起来就像「name 覆盖了 memo」而不是「memo 接纳 name」。
   */
  private renameStandardReferences(oldKey: string, newKey: string): void {
    const oldLower = oldKey.toLowerCase();
    const newLower = newKey.toLowerCase();

    const ruleConfig = (this.plugin.settings.ruleConfigs['insert-yaml-attributes'] ??= {}) as
      Record<string, unknown>;
    const standardEntries = ((ruleConfig['text-to-insert'] ??= []) as YamlAttributeEntry[]);
    const sourceIndex = standardEntries.findIndex(
      (entry) => entry.key.toLowerCase() === oldLower
    );
    if (sourceIndex >= 0) {
      const targetEntry = standardEntries.find(
        (entry, index) => index !== sourceIndex && entry.key.toLowerCase() === newLower
      );
      if (targetEntry) {
        // 目标缺译名 / 默认值时把源的补上（目标的身份不变），随后源条目移除
        const source = standardEntries[sourceIndex];
        if (!targetEntry.label && source.label) targetEntry.label = source.label;
        if (!targetEntry.value && source.value) targetEntry.value = source.value;
        standardEntries.splice(sourceIndex, 1);
      } else {
        const entry = standardEntries[sourceIndex];
        entry.key = newKey;
        // 落到的键可能是保留键（如并入 aliases）：条目类型对齐 Obsidian 固定值
        entry.type = fixedPropertyTypeFor(entry.key) ?? entry.type;
      }
    }

    const displayNames = ((ruleConfig['property-display-names'] ??= []) as PropertyDisplayNameEntry[]);
    const sourceMappingIndex = displayNames.findIndex(
      (mapping) => mapping.key.toLowerCase() === oldLower
    );
    if (sourceMappingIndex >= 0) {
      const hasTarget = displayNames.some(
        (mapping, index) =>
          index !== sourceMappingIndex && mapping.key.toLowerCase() === newLower
      );
      if (hasTarget) {
        // 目标已有译名：目标的为准，源的移除——映射按小写键取值，同名两条会互相覆盖
        displayNames.splice(sourceMappingIndex, 1);
      } else {
        displayNames[sourceMappingIndex].key = newKey;
      }
    }

    const sortConfig = (this.plugin.settings.ruleConfigs['yaml-key-sort'] ??= {}) as
      Record<string, unknown>;
    const priority = sortConfig['yaml-key-priority-sort-order'];
    if (Array.isArray(priority)) {
      // 列表项按小写剥冒号后匹配（与排序规则自己的规整一致）
      for (let index = priority.length - 1; index >= 0; index -= 1) {
        const item = String(priority[index]).trim().replace(/:$/, '').toLowerCase();
        if (item !== oldLower) continue;
        // 新键已在列表里：去掉旧键（避免同名项）；否则原位替换成新键名
        const hasNew = priority.some(
          (other, otherIndex) =>
            otherIndex !== index &&
            String(other).trim().replace(/:$/, '').toLowerCase() === newLower
        );
        if (hasNew) priority.splice(index, 1);
        else priority[index] = newKey;
      }
    }

    void this.plugin.saveSettings();
  }

  /**
   * 彻底移除属性时清掉配置里的引用：「要插入的键」条目、「属性显示名」映射、
   * 优先级列表（确认弹窗里勾了「同时移除」才会走到这里；只清文档时配置全保留）。
   */
  private removeStandardReferences(key: string): void {
    const lower = key.toLowerCase();

    const ruleConfig = (this.plugin.settings.ruleConfigs['insert-yaml-attributes'] ??= {}) as
      Record<string, unknown>;
    const standardEntries = ((ruleConfig['text-to-insert'] ??= []) as YamlAttributeEntry[]);
    for (let index = standardEntries.length - 1; index >= 0; index -= 1) {
      if (standardEntries[index].key.toLowerCase() === lower) standardEntries.splice(index, 1);
    }

    const displayNames = ((ruleConfig['property-display-names'] ??= []) as PropertyDisplayNameEntry[]);
    for (let index = displayNames.length - 1; index >= 0; index -= 1) {
      if (displayNames[index].key.toLowerCase() === lower) displayNames.splice(index, 1);
    }

    const sortConfig = (this.plugin.settings.ruleConfigs['yaml-key-sort'] ??= {}) as
      Record<string, unknown>;
    const priority = sortConfig['yaml-key-priority-sort-order'];
    if (Array.isArray(priority)) {
      for (let index = priority.length - 1; index >= 0; index -= 1) {
        const item = String(priority[index]).trim().replace(/:$/, '').toLowerCase();
        if (item === lower) priority.splice(index, 1);
      }
    }

    void this.plugin.saveSettings();
  }

  private rowHandlers(): PropertyRowHandlers {
    return {
      onValueChange: (key, value, immediate) => {
        if (immediate) {
          void this.writeProperty(key, value);
          return;
        }
        this.scheduleWrite(key, value);
      },
      onDelete: (key) => void this.deleteProperty(key),
      onTypeChange: (key, type) => void this.changeType(key, type),
      onTagClick: (tag) => this.openTagSearch(tag),
      attachValueSuggest: (key, input, getExisting, onPick) => {
        // `tags` 用胶囊面板（数据同源：全库已有值、最近添加优先，排除本行已有值）；
        // 其它列表属性保持竖排下拉。实例由弹层内部的事件监听持有，无需自己留引用；
        // 候选为空时两者都不弹容器（各自的 open 覆盖已处理）。
        const isTagKey = key.trim().toLowerCase() === 'tags';
        if (isTagKey) {
          new TagPanelSuggest(
            this.app,
            input,
            () => this.listValueIndex.get(key),
            getExisting,
            onPick
          );
          return;
        }
        new ListValueSuggest(
          this.app,
          input,
          () => this.listValueIndex.get(key),
          getExisting,
          onPick
        );
      },
    };
  }

  /** 打开核心搜索视图并填入查询词（`global-search` 无公开 API，能力探测 + 告警兜底）。 */
  private openGlobalSearch(query: string): void {
    const internal = (this.app as unknown as {
      internalPlugins?: {
        getPluginById?: (id: string) => unknown;
        plugins?: Record<string, unknown>;
      };
    }).internalPlugins;

    const plugin =
      (internal?.getPluginById?.('global-search') as { instance?: unknown } | null | undefined) ??
      (internal?.plugins?.['global-search'] as { instance?: unknown } | undefined);

    const instance = plugin?.instance as { openGlobalSearch?: (query: string) => void } | undefined;
    const open = instance?.openGlobalSearch;

    if (typeof open !== 'function') {
      logWarn('could not open the search view: the global search core plugin is not available');
      return;
    }

    open.call(instance, query);
  }

  /** 点标签跳去搜索 `tag:xxx`，复刻 Obsidian 的默认行为。 */
  private openTagSearch(tag: string): void {
    const query = tag.trim().startsWith('#') ? tag.trim() : `#${tag.trim()}`;
    this.openGlobalSearch(`tag:${query}`);
  }

  /**
   * 「添加属性」的候选键：库内其它笔记用过的键。
   *
   * 两类键不进候选——当前笔记已有的（那一行本来就在表上），和设置里「要插入的
   * 键」的标准键（它们在任何笔记里都常驻一行，不属于「要添加」的范围）。
   *
   * 每次现算：`getAllPropertyInfos` 是内存里的聚合，取一次只是几次查表，不值得
   * 为它再养一套缓存与失效逻辑。
   */
  private propertyKeyOptions(): PropertyKeyOption[] {
    const standard = new Set(this.getEntries().map((entry) => entry.key.toLowerCase()));
    const frontmatter = this.currentFile ? this.readFrontmatter(this.currentFile) : null;
    const present = new Set(Object.keys(frontmatter ?? {}).map((key) => key.toLowerCase()));

    const vault: PropertyKeyOption[] = [];
    for (const info of allVaultPropertyKeys(this.app)) {
      const lower = info.key.toLowerCase();
      if (standard.has(lower) || present.has(lower)) continue;
      vault.push({
        key: info.key,
        type: readPropertyType(this.app, info.key),
        count: info.count,
      });
    }

    return rankPropertyKeyOptions(vault);
  }

  private addProperty(rawKey: string): void {
    let key = rawKey.trim();
    if (!key || !this.currentFile) return;

    // 属性键在 Obsidian 里大小写不敏感：库里已有同名键就沿用它的写法，免得
    // frontmatter 里出现只差大小写的两份键（此时 addProperty 走的是「跳到已有行」）
    key = resolvePropertyKeyCase(this.readFrontmatter(this.currentFile), key);

    const frontmatter = this.readFrontmatter(this.currentFile);
    const known =
      this.getEntries().some((entry) => entry.key === key) ||
      this.extraKeys.includes(key) ||
      Object.prototype.hasOwnProperty.call(frontmatter ?? {}, key);

    if (!known) this.extraKeys.push(key);

    if (this.addInputEl) this.addInputEl.value = '';
    this.render();
    this.focusRowInput(key);
  }

  private focusRowInput(key: string): void {
    const selector = `.style-tuner-property[data-key="${CSS.escape(key)}"] input`;
    const input = this.rowsEl?.querySelector<HTMLInputElement>(selector);
    input?.focus();
  }

  private scheduleWrite(key: string, value: unknown): void {
    const existing = this.writeTimers.get(key);
    if (existing !== undefined) window.clearTimeout(existing);

    this.writeTimers.set(
      key,
      window.setTimeout(() => {
        this.writeTimers.delete(key);
        void this.writeProperty(key, value);
      }, WRITE_DELAY)
    );
  }

  private async writeProperty(key: string, value: unknown): Promise<void> {
    const file = this.currentFile;
    if (!file) return;

    this.suppressUntil = Date.now() + WRITE_SUPPRESS;
    // 先记下乐观值，再落盘：写盘到缓存更新之间若发生重画，读到的是这份新值，
    // 删掉的列表项不会先复活再消失。缓存跟上后由 settlePendingValues 撤掉。
    this.rememberPending(key, value);

    try {
      await this.app.fileManager.processFrontMatter(
        file,
        (frontmatter: Record<string, unknown>) => {
          if (isBlankValue(value)) {
            // 清空 = 回到未登记状态：键不该以空值留在 frontmatter 里
            delete frontmatter[key];
            return;
          }
          frontmatter[key] = value;
        }
      );
    } catch (error) {
      // 写盘失败：撤掉乐观值并重画，让行回到磁盘的真实状态（否则 pill 已被
      // 本地移除，和磁盘不一致）
      this.forgetPending(key);
      this.scheduleRender(0);
      logWarn(
        `could not save the property "${key}": ${
          error instanceof Error ? error.message : String(error)
        }`
      );
      return;
    }

    // 临时键一旦落盘，就已经是文档属性了，不再需要临时占位
    this.extraKeys = this.extraKeys.filter((extra) => extra !== key);

    // 自己写盘触发的那次 `changed` 被抑制窗口吞掉了，这里补一次对账：等窗口
    // 结束后按磁盘上的最终形态重画（用户还在输入时推迟到失焦，别把光标抽走）。
    if (this.hasFocus()) {
      this.needsRefresh = true;
    } else {
      this.scheduleRender(WRITE_SUPPRESS + 50);
    }
  }

  private async deleteProperty(key: string): Promise<void> {
    const pending = this.writeTimers.get(key);
    if (pending !== undefined) {
      window.clearTimeout(pending);
      this.writeTimers.delete(key);
    }

    const file = this.currentFile;
    const present = !!file && Object.prototype.hasOwnProperty.call(this.readFrontmatter(file) ?? {}, key);

    this.extraKeys = this.extraKeys.filter((extra) => extra !== key);

    // 只有文档里真的有这个键才需要写盘：否则会为一篇本来没有 frontmatter 的
    // 笔记凭空造出一个空的 `--- / ---` 块
    if (present) await this.writeProperty(key, null);

    // 标准键会被清空值后继续留在表里，文档独有键则整行消失，两种情况都要重画
    this.scheduleRender(0);
  }

  private async changeType(key: string, type: PropertyRow['type']): Promise<void> {
    // 先回写「要插入的键」的条目类型：标准键的条目类型在解析时优先于 types.json
    // 登记，不同步的话重画又回到旧类型，这次改动等于白做
    this.syncStandardEntryType(key, type);
    await assignPropertyType(this.app, key, type);
    this.scheduleRender(0);
  }

  /**
   * 把类型改动回写「要插入的键」里的同名条目（若有）。
   *
   * 双向联动的另一半：设置页保存条目时会顺手 `assignPropertyType` 登记
   * types.json（见 `YamlAttributeOption`），这里补上反方向——属性页签里改的
   * 类型也落回条目，设置页下次打开看到的就是最新值。
   *
   * 保留键跳过：类型由 Obsidian 写死，条目规整时也会被 `withFixedPropertyType`
   * 拉回去，改了也是白改。无条目或类型未变时不动设置，避免无谓的落盘。
   *
   * @return {boolean} 条目类型是否真的更新了
   */
  private syncStandardEntryType(key: string, type: PropertyRow['type']): boolean {
    if (isReservedPropertyKey(key)) return false;

    const ruleConfig = (this.plugin.settings.ruleConfigs['insert-yaml-attributes'] ??= {}) as
      Record<string, unknown>;
    const standardEntries = ((ruleConfig['text-to-insert'] ??= []) as YamlAttributeEntry[]);
    const entry = standardEntries.find(
      (candidate) => candidate.key.toLowerCase() === key.toLowerCase()
    );
    if (!entry || entry.type === type) return false;

    entry.type = type;
    // saveSettings 内部防抖落盘，并同步 refreshPropertiesViews → 两个页签一起重画
    void this.plugin.saveSettings();
    return true;
  }
}
