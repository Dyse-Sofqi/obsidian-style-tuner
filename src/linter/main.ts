import { App, Editor, EventRef, MarkdownView, Menu, Notice, Plugin, TAbstractFile, TFile, TFolder, WorkspaceLeaf, addIcon, htmlToMarkdown, EditorSelection, EditorChange, normalizePath, MarkdownFileInfo, debounce, Debouncer, getLanguage } from 'obsidian';
import type { Command, PluginManifest } from 'obsidian';
import { Options, RuleType, getDisabledRules, ruleTypeToRules, rules, sortRules } from './rules';
import DiffMatchPatch from 'diff-match-patch';
import dedent from 'ts-dedent';
import { stripCr } from './utils/strings';
import { normalizeYamlAttributeEntries } from './utils/yaml-attributes';
import { removeEmptyYamlProperties } from './utils/empty-yaml-properties';
import { setWeiboTopicFixEnabled } from './utils/weibo-topics';
import { normalizeHiddenTags, normalizeTagName } from './utils/hidden-tags';
import { diffToEditorChanges } from './utils/editor-changes';
import { logInfo, logError, logDebug, setLogLevel, logWarn, setCollectLogs, clearLogs, convertNumberToLogLevel } from './utils/logger';
import { moment } from 'obsidian';
import './rules-registry';
import { iconInfo } from './ui/icons';
import { createRunLinterRulesOptions, RulesRunner } from './rules-runner';
import { LinterError } from './linter-error';
import { LintConfirmationModal } from './ui/modals/lint-confirmation-modal';
import { SettingTab } from './ui/settings';
import { escapeRegExp, urlRegex, wordSplitterRegex } from './utils/regex';
import { getTextInLanguage, LanguageStringKey, setLanguage } from './lang/helpers';
import { RuleAliasSuggest } from './cm6/rule-alias-suggester';
import { AfterFileChangeLintTimes, DEFAULT_SETTINGS, LinterSettings, moveDefaultArrayStyleToCommonStyles } from './settings-data';
import { DiffPreviewView, diffPreviewViewType } from './ui/views/diff-preview-view';
import { PropertiesView, propertiesViewType } from './ui/views/properties-view';

// https://github.com/liamcain/obsidian-calendar-ui/blob/03ceecbf6d88ef260dadf223ee5e483d98d24ffc/src/localization.ts#L20-L43
const langToMomentLocale = {
  'en': 'en-gb',
  'zh': 'zh-cn',
  'zh-TW': 'zh-tw',
  'ru': 'ru',
  'ko': 'ko',
  'it': 'it',
  'id': 'id',
  'ro': 'ro',
  'pt-BR': 'pt-br',
  'cz': 'cs',
  'da': 'da',
  'de': 'de',
  'es': 'es',
  'fr': 'fr',
  'no': 'nn',
  'pl': 'pl',
  'pt': 'pt',
  'tr': 'tr',
  'hi': 'hi',
  'nl': 'nl',
  'ar': 'ar',
  'ja': 'ja',
};

const userClickTimeout = 0;
const previewLintFileCommandId = 'preview-lint-file';

type FileChangeUpdateInfo = {
  debounceFn: Debouncer<[TFile, Editor], Promise<void>>,
  isRunning: boolean
  originalText: string
  markdownInfo: MarkdownView | MarkdownFileInfo
}

/**
 * Linter core, ported from obsidian-linter (https://github.com/platers/obsidian-linter)
 * by Victor Tao, MIT licensed (see ./LICENSE in this directory).
 *
 * In this plugin the linter no longer runs as its own Obsidian plugin: it is a
 * component hosted by the Style Tuner plugin. All Plugin lifecycle APIs
 * (commands, events, views, editor suggests, the settings tab and data
 * storage) are delegated to the host plugin, and linter settings live in their
 * own `data-linter.json` file inside the plugin directory so they never mix
 * with the style settings stored in `data.json`.
 */
export default class LinterPlugin {
  app: App;
  manifest: PluginManifest;
  private host: Plugin;
  settings: LinterSettings;
  settingsTab: SettingTab;
  private eventRefs: EventRef[] = [];
  private momentLocale: string;
  private isEnabled: boolean = true;
  private rulesRunner = new RulesRunner();
  private lastActiveFile: TFile;
  private overridePaste: boolean = false;
  private originalSaveCallback?: (checking: boolean) => boolean | void = null;
  private activeFileChangeDebouncer: Map<string, FileChangeUpdateInfo> = new Map();
  private diffPreviewCommandsRegistered = false;
  /**
   * loadSettings() 期间补齐了多少缺失的规则默认值。补齐本身发生在加载时
   * （赶在任何监听器注册之前），这里只记录结果，供
   * makeSureSettingsFilledInAndCleanupSettings() 决定要不要落盘。
   */
  private ruleDefaultsFilledOnLoad = false;
  private saveSettingsDebounce = debounce(async (settings: LinterSettings) => {
    await this.saveData(settings);
  }, 5000);

  constructor(host: Plugin) {
    this.host = host;
    this.app = host.app;
    // A distinct id/name keeps the linter settings tab from colliding with the
    // style settings tab of the host plugin; `dir` stays the real plugin
    // directory so `data-linter.json` lands next to `data.json`.
    this.manifest = { ...host.manifest, id: host.manifest.id + '-linter', name: 'Linter' };
  }

  private get dataFilePath(): string {
    return normalizePath(`${this.manifest.dir}/data-linter.json`);
  }

  async loadData(): Promise<unknown> {
    try {
      return JSON.parse(await this.app.vault.adapter.read(this.dataFilePath));
    } catch {
      return null;
    }
  }

  async saveData(data: unknown): Promise<void> {
    const dir = this.manifest.dir;
    if (dir && !(await this.app.vault.adapter.exists(dir))) {
      await this.app.vault.adapter.mkdir(dir);
    }
    await this.app.vault.adapter.write(this.dataFilePath, JSON.stringify(data, null, 2));
  }

  addCommand(command: Command): Command {
    return this.host.addCommand(command);
  }

  removeCommand(commandId: string): void {
    // Go through the host, exactly like addCommand: Obsidian namespaces command
    // ids with the *registering* plugin's id, which here is the host
    // (`style-tuner`), not this facade's own `style-tuner-linter`. Building the
    // id from this.manifest.id looked up a command that never existed, so
    // removeDiffPreviewCommands() silently failed to unregister the preview
    // command when the diff-preview setting was switched off.
    this.host.removeCommand(commandId);
  }

  registerEvent(eventRef: EventRef): void {
    this.host.registerEvent(eventRef);
  }

  registerView(type: string, viewCreator: (leaf: WorkspaceLeaf) => any): void {
    this.host.registerView(type, viewCreator);
  }

  registerEditorSuggest(editorSuggest: any): void {
    this.host.registerEditorSuggest(editorSuggest);
  }

  addSettingTab(settingTab: any): void {
    this.host.addSettingTab(settingTab);
  }

  async onload() {
    sortRules();

    setLanguage(getLanguage());
    logInfo(getTextInLanguage('logs.plugin-load'));

    this.isEnabled = true;

    for (const key in iconInfo) {
      const svg = iconInfo[key];
      addIcon(svg.id, svg.source);
    }

    await this.loadSettings();

    this.addCommands();
    this.registerView(diffPreviewViewType, (leaf) => new DiffPreviewView(leaf));
    this.registerView(propertiesViewType, (leaf) => new PropertiesView(leaf, this));
    this.updateDiffPreviewViewStatus();

    this.registerEventsAndSaveCallback();

    this.registerEditorSuggest(new RuleAliasSuggest(this));

    if (!this.settings.textAreaSettingsConvertedToListItemSettings) {
      if (await this.moveTextAreaSettingsToListItemSettings()) {
        await this.saveSettings();
      }
    }

    // settings that still use the setting names as keys get migrated once the layout is ready
    if (this.settings.settingsConvertedToConfigKeyValues && !this.settings.defaultArrayStyleMovedToCommonStyles) {
      await this.moveDefaultArrayStyleToCommonStyles();
    }

    // Linter 的全部设置项由 Style Tuner 面板的「格式化 / YAML规范 /
    // 内容规范（含粘贴类规则） / 空行规范 / 自定义规范」标签页承接，
    // 不再注册独立的「Linter」设置页；settingsTab 仅作为定义与
    // 控件绑定的宿主（getFormatDefinitions 等 + onFormatChange）。
    this.settingsTab = new SettingTab(this.app, this);
  }

  async onunload(): Promise<void> {
    logInfo(getTextInLanguage('logs.plugin-unload'));
    this.isEnabled = false;

    // 防抖窗口（5 秒）里还没落盘的设置改动，卸载前立即写出
    await this.saveSettingsDebounce.run();

    for (const eventRef of this.eventRefs) {
      this.app.workspace.offref(eventRef);
    }

    const saveCommandDefinition = this.app.commands?.commands?.[
      'editor:save-file'
    ];
    if (saveCommandDefinition && saveCommandDefinition.checkCallback && this.originalSaveCallback) {
      saveCommandDefinition.checkCallback = this.originalSaveCallback;
    }
  }

  async loadSettings() {
    const data = await this.loadData() as Record<string, unknown> | null;
    // data-linter.json written before custom commands were removed may still
    // carry the removed lintCommands array; drop it so it is not saved back.
    delete data?.lintCommands;
    this.settings = Object.assign({}, DEFAULT_SETTINGS, data) as LinterSettings;
    // 微博话题修正默认关闭；设置同步到各纯逻辑模块（规则忽略区、标签索引共用）
    setWeiboTopicFixEnabled(this.settings.fixWeiboTopics === true);
    // `Object.assign` is shallow: a saved `ruleConfigs` replaces
    // `DEFAULT_SETTINGS.ruleConfigs` wholesale, so rules added after that file
    // was written have no entry at all. Fill the gaps here, before any listener
    // is registered in onload() — the editor-change handler used to run against
    // a half-filled `ruleConfigs` during the startup window and threw.
    this.ruleDefaultsFilledOnLoad = this.fillInMissingRuleDefaults();
    // 「插入 YAML 属性」的条目由「整行文本」改成了 {键名, 属性类型, 默认值}，
    // 旧数据在这里就地迁移成新格式（迁移结果同样交给上面的标志决定是否落盘）。
    this.ruleDefaultsFilledOnLoad =
      this.migrateYamlAttributeEntries() || this.ruleDefaultsFilledOnLoad;
    if (typeof this.settings.enableDiffPreviewView !== 'boolean') {
      this.settings.enableDiffPreviewView = true;
    }
    if (typeof this.settings.logLevel === 'number') {
      this.settings.logLevel = convertNumberToLogLevel(this.settings.logLevel);
    }

    setLogLevel(this.settings.logLevel);
    await this.setOrUpdateMomentInstance();

    this.updatePasteOverrideStatus();
  }

  updateDiffPreviewViewStatus() {
    if (this.settings.enableDiffPreviewView) {
      this.registerDiffPreviewCommands();
      return;
    }

    this.removeDiffPreviewCommands();
    this.app.workspace.detachLeavesOfType(diffPreviewViewType);
  }

  /** 「标签」设置里的开关变化：通知宿主刷新阅读 / 实时预览与已打开的属性视图。 */
  onWeiboTopicFixChanged(): void {
    const host = this.host as unknown as { refreshWeiboTopicFix?: () => void };
    host.refreshWeiboTopicFix?.();
  }

  /** 标签管理里当前被隐藏（眼睛关闭）的标签，已归一化去重。 */
  getHiddenTags(): string[] {
    return normalizeHiddenTags(this.settings.hiddenTags);
  }

  /** 某个标签当前是否处于隐藏状态（大小写不敏感精确匹配）。 */
  isTagHidden(tag: string): boolean {
    return this.getHiddenTags().includes(normalizeTagName(tag));
  }

  /** 隐藏 / 显示使用某标签的文档：写设置、落盘并通知宿主刷新文件列表与图谱。 */
  async setTagHidden(tag: string, hidden: boolean): Promise<void> {
    const normalized = normalizeTagName(tag);
    if (!normalized) return;
    const current = this.getHiddenTags();
    const next = new Set(current);
    if (hidden) next.add(normalized);
    else next.delete(normalized);
    const nextList = [...next];
    if (nextList.length === current.length && next.has(normalized) === current.includes(normalized)) {
      return;
    }
    this.settings.hiddenTags = nextList;
    await this.saveSettingsNow();
    this.onHiddenTagsChanged();
  }

  /** 标签被批量重命名后，把隐藏列表里的旧名迁移到新名（可含子标签）。 */
  async renameHiddenTag(oldTag: string, newTag: string, includeSubtree: boolean): Promise<void> {
    const oldLower = normalizeTagName(oldTag);
    const newLower = normalizeTagName(newTag);
    if (!oldLower || !newLower) return;
    const current = this.getHiddenTags();
    let changed = false;
    const next = current.map((hidden) => {
      if (hidden === oldLower) {
        changed = true;
        return newLower;
      }
      if (includeSubtree && hidden.startsWith(`${oldLower}/`)) {
        changed = true;
        return `${newLower}${hidden.slice(oldLower.length)}`;
      }
      return hidden;
    });
    if (!changed) return;
    this.settings.hiddenTags = normalizeHiddenTags(next);
    await this.saveSettingsNow();
    this.onHiddenTagsChanged();
  }

  /** 标签被批量删除后，把对应的隐藏项一并移除（可含子标签）。 */
  async removeHiddenTag(tag: string, includeSubtree: boolean): Promise<void> {
    const lower = normalizeTagName(tag);
    if (!lower) return;
    const current = this.getHiddenTags();
    const next = current.filter(
      (hidden) =>
        hidden !== lower &&
        !(includeSubtree && hidden.startsWith(`${lower}/`))
    );
    if (next.length === current.length) return;
    this.settings.hiddenTags = next;
    await this.saveSettingsNow();
    this.onHiddenTagsChanged();
  }

  private onHiddenTagsChanged(): void {
    const host = this.host as unknown as { refreshHiddenTagFiles?: () => void };
    host.refreshHiddenTagFiles?.();
  }

  async saveSettings() {
    void this.saveSettingsDebounce(this.settings);

    this.updatePasteOverrideStatus();
    this.updateDiffPreviewViewStatus();
    // 「要插入的键」改过之后，已打开的属性视图要重读这份标准属性清单
    this.refreshPropertiesViews();
  }

  /**
   * 立即落盘并等写完（跳过 5 秒防抖）。
   *
   * 标签管理的眼睛开关、标签重命名 / 删除时的隐藏项迁移都是离散动作：
   * 用户点完可能马上重启 Obsidian，走防抖会丢掉最后一次状态。
   */
  async saveSettingsNow() {
    this.saveSettingsDebounce.cancel();
    await this.saveData(this.settings);

    this.updatePasteOverrideStatus();
    this.updateDiffPreviewViewStatus();
    this.refreshPropertiesViews();
  }

  addCommands() {
    this.addCommand({
      id: 'lint-file',
      name: getTextInLanguage('commands.lint-file.name'),
      editorCheckCallback: (checking, editor, ctx) => {
        if (checking) {
          return this.isMarkdownFile(ctx.file) && editor.cm != null;
        }

        void this.runLinterEditor(editor);
      },
      icon: iconInfo.file.id,
    });

    this.addCommand({
      id: 'lint-file-unless-ignored',
      name: getTextInLanguage('commands.lint-file-unless-ignored.name'),
      editorCheckCallback: (checking, editor, ctx) => {
        if (checking) {
          return this.isMarkdownFile(ctx.file);
        }

        if (!this.shouldIgnoreFile(ctx.file) && editor.cm) {
          void this.runLinterEditor(editor);
        }
      },
      icon: iconInfo.file.id,
    });

    this.addCommand({
      id: 'lint-all-files',
      name: getTextInLanguage('commands.lint-all-files.name'),
      icon: iconInfo.vault.id,
      callback: () => {
        if (this.settings.suppressLintAllFilesConfirmationModal) {
          void this.runLinterAllFiles(this.app);
          return;
        }

        const startMessage = getTextInLanguage('commands.lint-all-files.start-message');
        const submitBtnText = getTextInLanguage('commands.lint-all-files.submit-button-text');
        const submitBtnNoticeText = getTextInLanguage('commands.lint-all-files.submit-button-notice-text');
        new LintConfirmationModal(this.app, startMessage, submitBtnText, submitBtnNoticeText, () => {
          return this.runLinterAllFiles(this.app);
        }, async () => {
          this.settings.suppressLintAllFilesConfirmationModal = true;
          await this.saveSettings();
        }).open();
      },
    });

    this.addCommand({
      id: 'lint-all-files-in-folder',
      name: getTextInLanguage('commands.lint-all-files-in-folder.name'),
      icon: iconInfo.folder.id,
      editorCheckCallback: (checking: boolean, _, ctx) => {
        if (checking) {
          if (ctx && ctx.file && ctx.file instanceof TFile && ctx.file.parent) {
            return !ctx.file.parent.isRoot();
          }

          return false;
        }

        this.createFolderLintModal(ctx.file.parent);
      },
    });

    this.addCommand({
      id: 'paste-as-plain-text',
      name: getTextInLanguage('commands.paste-as-plain-text.name'),
      editorCheckCallback: (checking, editor) => {
        if (checking) {
          return this.overridePaste;
        }

        void this.pasteAsPlainText(editor);
      },
    });

    this.addCommand({
      id: 'ignore-folder',
      name: getTextInLanguage('commands.ignore-folder.name'),
      icon: iconInfo.ignoreFolder.id,
      editorCheckCallback: (checking: boolean, _, ctx) => {
        if (checking) {
          if (ctx && ctx.file && ctx.file instanceof TFile && ctx.file.parent) {
            return !ctx.file.parent.isRoot() && !this.settings.foldersToIgnore.includes(ctx.file.parent.path);
          }

          return false;
        }

        void this.addFolderToIgnoreList(ctx.file.parent);
      },
    });

    this.addCommand({
      id: 'ignore-file',
      name: getTextInLanguage('commands.ignore-file.name'),
      editorCheckCallback: (checking, _, ctx) => {
        if (checking && ctx.file) {
          return this.isMarkdownFile(ctx.file) && !this.shouldIgnoreFile(ctx.file);
        }

        void this.addFileToIgnoreList(ctx.file);
      },
      icon: iconInfo.ignoreFile.id,
    });

    this.registerDiffPreviewCommands();

    this.addCommand({
      id: 'open-properties-view',
      name: getTextInLanguage('commands.open-properties-view.name'),
      callback: () => {
        void this.activatePropertiesView();
      },
      icon: 'lucide-info',
    });
  }

  /**
   * 打开（或聚焦）侧边栏「属性」视图。
   *
   * 与差异预览一样复用右侧栏的空叶：没有可用的空叶时退回新建分屏，保证命令
   * 在任何布局下都能真的把视图显示出来。
   */
  async activatePropertiesView(): Promise<void> {
    const existing = this.app.workspace.getLeavesOfType(propertiesViewType)[0];
    if (existing) {
      await this.app.workspace.revealLeaf(existing);
      return;
    }

    const leaf =
      this.app.workspace.getRightLeaf(false) ?? this.app.workspace.getLeaf('split');
    await leaf.setViewState({ type: propertiesViewType, active: true });
    await this.app.workspace.revealLeaf(leaf);
  }

  /** 设置变化后让已打开的属性视图重读「要插入的键」。 */
  private refreshPropertiesViews(): void {
    for (const leaf of this.app.workspace.getLeavesOfType(propertiesViewType)) {
      const view = leaf.view;
      if (view instanceof PropertiesView) view.refreshConfig();
    }
  }

  registerDiffPreviewCommands() {
    if (this.diffPreviewCommandsRegistered || !this.settings.enableDiffPreviewView) {
      return;
    }

    this.addCommand({
      id: previewLintFileCommandId,
      name: getTextInLanguage('commands.preview-lint-file.name'),
      editorCheckCallback: (checking, editor, ctx) => {
        if (checking) {
          return this.isMarkdownFile(ctx.file) && editor.cm != null;
        }

        void this.previewLinterEditor(editor);
      },
      icon: iconInfo.file.id,
    });

    this.diffPreviewCommandsRegistered = true;
  }

  removeDiffPreviewCommands() {
    if (!this.diffPreviewCommandsRegistered) {
      return;
    }

    this.removeCommand(previewLintFileCommandId);
    this.diffPreviewCommandsRegistered = false;
  }

  registerEventsAndSaveCallback() {
    let eventRef = this.app.workspace.on('editor-paste', async (clipboardEv: ClipboardEvent, editor: Editor) => {
      // do not paste if another handler has already handled pasting text as that would likely cause a
      // double pasting of the clipboard contents
      // also skip if no paste rules are enabled
      if (clipboardEv.defaultPrevented || !this.overridePaste) {
        return;
      }

      await this.modifyPasteEvent(clipboardEv, editor);
    });
    this.registerEvent(eventRef);
    this.eventRefs.push(eventRef);

    eventRef = this.app.workspace.on('file-menu', (menu, file, source) => this.onMenuOpenCallback(menu, file, source));
    this.registerEvent(eventRef);
    this.eventRefs.push(eventRef);

    this.lastActiveFile = this.app.workspace.getActiveFile();
    eventRef = this.app.workspace.on('active-leaf-change', () => this.onActiveLeafChange());
    this.registerEvent(eventRef);
    this.eventRefs.push(eventRef);

    // 「清除空值属性」按「打开」而不是「保存 / 切换」触发：它处理的是刚拿到的
    // 一份文档，越早删掉，用户看到的属性面板越干净。
    eventRef = this.app.workspace.on('file-open', (file) => {
      void this.removeEmptyYamlPropertiesOnOpen(file);
    });
    this.registerEvent(eventRef);
    this.eventRefs.push(eventRef);

    eventRef = this.app.workspace.on('editor-change', async (editor: Editor, info: MarkdownView | MarkdownFileInfo) => {
      if (this.getYamlTimestampUpdateTiming() == AfterFileChangeLintTimes.Never) {
        return;
      }

      if (this.shouldIgnoreFile(info.file) || !this.isMarkdownFile(info.file) || !editor.cm) {
        return;
      }

      if (this.activeFileChangeDebouncer.has(info.file.path)) {
        const activeFileChangeInfo = this.activeFileChangeDebouncer.get(info.file.path);
        if (!activeFileChangeInfo.isRunning) {
          this.activeFileChangeDebouncer.get(info.file.path).debounceFn(info.file, editor);
        }
      } else {
        const activeFileDebounceInfo = {
          debounceFn: this.createDebouncedFileUpdate(),
          isRunning: false,
          // we set this value as empty initially due to an issue where the await time to
          // read the file from the cache in some instances can allow another editor-change
          // to check if the same file we already intend to add is in the map before we set
          // the value in the map
          originalText: '',
          markdownInfo: info,
        };
        this.activeFileChangeDebouncer.set(info.file.path, activeFileDebounceInfo);
        // do not use editor because it already has the change, so if the user removes all changes
        // it would still make an update. We do this here due to a race condition in some situations.
        try {
          activeFileDebounceInfo.originalText = await this.app.vault.cachedRead(info.file);
        } catch (error) {
          // 这次读是异步的，期间文件可能已经被改名或删除（新建的「未命名」笔记保存后改名就是这样，
          // 控制台里会冒出一条 ENOENT 的未处理 Promise 拒绝）。读不到就放弃这一次更新。
          this.activeFileChangeDebouncer.delete(info.file.path);
          logWarn(`could not read '${info.file.path}' before the change lint, skipping it: ${error instanceof Error ? error.message : String(error)}`);
          return;
        }

        activeFileDebounceInfo.debounceFn(info.file, editor);
      }
    });
    this.registerEvent(eventRef);
    this.eventRefs.push(eventRef);

    this.app.workspace.onLayoutReady(async () => {
      await this.makeSureSettingsFilledInAndCleanupSettings();
      // 启动时恢复的那篇笔记不会走 `file-open`，这里补一次
      void this.removeEmptyYamlPropertiesOnOpen(this.app.workspace.getActiveFile());
    });

    // Source for save setting
    // https://github.com/hipstersmoothie/obsidian-plugin-prettier/blob/main/src/main.ts
    const saveCommandDefinition = this.app.commands?.commands?.[
      'editor:save-file'
    ];

    this.originalSaveCallback = saveCommandDefinition?.checkCallback?.bind(saveCommandDefinition);

    if (typeof this.originalSaveCallback === 'function') {
      saveCommandDefinition.checkCallback = (checking: boolean) => {
        if (checking) {
          return this.originalSaveCallback(checking);
        } else {
          this.originalSaveCallback(checking);
          if (this.settings.lintOnSave && this.isEnabled) {
            const editor = this.getEditor();
            if (editor) {
              const file = this.app.workspace.getActiveFile();
              if (!this.shouldIgnoreFile(file) && this.isMarkdownFile(file) && editor.cm) {
                void this.runLinterEditor(editor);
              }
            }
          }
        }
      };
    }

    // defines the vim command for saving a file and lets the linter run on save for it
    // accounts for https://github.com/platers/obsidian-linter/issues/19
    // guarded because CodeMirrorAdapter does not exist on mobile
    if (window.CodeMirrorAdapter?.commands) {
      window.CodeMirrorAdapter.commands.save = () => {
        this.app.commands.executeCommandById('editor:save-file');
      };
    }
  }

  onMenuOpenCallback(menu: Menu, file: TAbstractFile, _source: string) {
    if (file instanceof TFile && this.isMarkdownFile(file)) {
      if (!this.shouldIgnoreFile(file)) {
        menu.addItem((item) => {
          item.setIcon(iconInfo.file.id)
            .setTitle(getTextInLanguage('commands.lint-file-pop-up-menu-text.name'))
            .onClick(() => {
              const activeFile = this.app.workspace.getActiveFile();
              const editor = this.getEditor();
              if (activeFile === file && editor && editor.cm) {
                void this.runLinterEditor(editor);
              } else {
                void this.runLinterFile(file);
              }
            });
        });

        menu.addItem((item) => {
          item.setIcon(iconInfo.ignoreFile.id)
            .setTitle(getTextInLanguage('commands.ignore-file-pop-up-menu-text.name'))
            .onClick(() => {
              void this.addFileToIgnoreList(file);
            });
        });
      }
    } else if (file instanceof TFolder) {
      if (!this.settings.foldersToIgnore.includes(file.path)) {
        menu.addItem((item) => {
          item.setTitle(getTextInLanguage('commands.lint-folder-pop-up-menu-text.name'))
            .setIcon(iconInfo.folder.id)
            .onClick(() => this.createFolderLintModal(file));
        });

        menu.addItem((item) => {
          item.setTitle(getTextInLanguage('commands.ignore-folder-pop-up-menu-text.name'))
            .setIcon(iconInfo.ignoreFolder.id)
            .onClick(() => void this.addFolderToIgnoreList(file));
        });
      }
    }
  }

  async onActiveLeafChange() {
    if (!this.isEnabled) {
      return;
    }

    const currentActiveFile = this.app.workspace.getActiveFile();
    const lastActiveFileExists = this.lastActiveFile == null ? false : await this.app.vault.adapter.exists(this.lastActiveFile.path);
    if (!this.settings.lintOnFileChange || !lastActiveFileExists || this.lastActiveFile === currentActiveFile || !this.isMarkdownFile(this.lastActiveFile) || this.shouldIgnoreFile(this.lastActiveFile)) {
      this.lastActiveFile = currentActiveFile;
      return;
    }

    try {
      await this.runLinterFile(this.lastActiveFile, true);
    } catch (error) {
      this.handleLintError(this.lastActiveFile, error instanceof Error ? error : new Error(String(error)), getTextInLanguage('commands.lint-file.error-message') + ' \'{FILE_PATH}\'', false);
    } finally {
      this.lastActiveFile = currentActiveFile;
    }
  }

  /**
   * 「清除空值属性」：打开笔记时删掉 frontmatter 里没有值的属性。
   *
   * 走 `vault.process` 做原子读改写，而不是自己 read → 比较 → modify：
   * 它自带「内容没变就不写盘」的判断（只是打开看一眼的笔记不会因此被写一次），
   * 写入时还会把这次改动标记成本应用自己的写入，正在显示这篇笔记的编辑器
   * 不会弹出「文件已在别处被修改」。
   *
   * 真的删掉了键时按「格式化后显示消息」（`displayChanged`）弹一条 Notice：
   * 它和手动格式化一样会改文件，用户有权当场知道，而不是事后发现属性少了。
   * @param {TFile | null} file 刚打开的文档
   */
  async removeEmptyYamlPropertiesOnOpen(file: TFile | null) {
    if (!this.isEnabled || !this.settings.removeEmptyYamlProperties) {
      return;
    }

    if (!file || !this.isMarkdownFile(file) || this.shouldIgnoreFile(file)) {
      return;
    }

    let removedKeys: string[] = [];

    try {
      await this.app.vault.process(file, (text) => {
        const result = removeEmptyYamlProperties(text);
        if (result.removedKeys.length === 0) {
          return text;
        }

        // `disabled rules: all` 表示这篇笔记不想被自动改动，这个功能同样遵守。
        // 放在「确实有东西要删」之后判断：没有可删的键时压根不必去解析它。
        if (getDisabledRules(text)[1]) {
          return text;
        }

        removedKeys = result.removedKeys;
        return result.text;
      });
    } catch (error) {
      // 自动发生的行为不该弹 Notice 打断用户，留一条错误日志即可
      logError(`clear empty yaml properties failed for '${file.path}'`, error instanceof Error ? error : new Error(String(error)));
    }

    if (removedKeys.length > 0) {
      const message = getTextInLanguage('notice-text.empty-yaml-properties-cleared').replace('{KEYS}', removedKeys.join(', '));
      logDebug(message);

      // 与「格式化后显示消息」同一个开关：文档真的被改了，就该让用户知道
      if (this.settings.displayChanged) {
        new Notice(message);
      }
    }
  }

  shouldIgnoreFile(file: TFile): boolean {
    for (const folder of this.settings.foldersToIgnore) {
      // make sure that we check that the folder name is exactly at the start of the path
      // which prevent incorrect matches see https://github.com/platers/obsidian-linter/issues/1208
      if (folder.length > 0 && file.path.startsWith(normalizePath(folder) + '/')) {
        return true;
      }
    }

    for (const fileToIgnore of this.settings.filesToIgnore) {
      if (!fileToIgnore.match) {
        continue;
      }

      const fileNameRegex = new RegExp(`${fileToIgnore.match}`, fileToIgnore.flags);
      if (fileNameRegex.test(file.path)) {
        return true;
      }
    }

    return false;
  }

  isMarkdownFile(file: TFile): boolean {
    return file && (file.extension === 'md' || this.settings.additionalFileExtensions.includes(file.extension));
  }

  async runLinterFile(file: TFile, lintingLastActiveFile: boolean = false) {
    const oldText = stripCr(await this.app.vault.read(file));
    const newText = this.rulesRunner.lintText(createRunLinterRulesOptions(oldText, file, this.momentLocale, this.settings));

    if (this.noticeIfDocumentTooLargeToFormat(oldText.length)) {
      return;
    }

    if (oldText != newText) {
      await this.app.vault.modify(file, newText);

      if (lintingLastActiveFile) {
        const message = getTextInLanguage('logs.file-change-lint-message-start') + ' ' + this.lastActiveFile.path;
        if (this.settings.displayLintOnFileChangeNotice) {
          new Notice(message);
        }

        logInfo(message);
      }
    }
  }

  async runLinterAllFiles(app: App) {
    let numberOfErrors = 0;
    await Promise.all(app.vault.getMarkdownFiles().map(async (file) => {
      if (!this.shouldIgnoreFile(file)) {
        try {
          await this.runLinterFile(file);
        } catch (error) {
          this.handleLintError(file, error instanceof Error ? error : new Error(String(error)), getTextInLanguage('commands.lint-all-files.error-message') + ' \'{FILE_PATH}\'');

          numberOfErrors += 1;
        }
      }
    }));

    if (numberOfErrors === 0) {
      new Notice(getTextInLanguage('commands.lint-all-files.success-message'), userClickTimeout);
    } else {
      const errorMessage = numberOfErrors === 1 ? getTextInLanguage('commands.lint-all-files.errors-message-singular') : getTextInLanguage('commands.lint-all-files.errors-message-plural').replace('{NUM}', numberOfErrors.toString());
      new Notice(errorMessage, userClickTimeout);
    }
  }

  async runLinterAllFilesInFolder(folder: TFolder) {
    logInfo(getTextInLanguage('logs.folder-lint') + folder.name);

    let numberOfErrors = 0;
    let lintedFiles = 0;
    const filesInFolder = this.getAllFilesInFolder(folder);
    await Promise.all(filesInFolder.map(async (file) => {
      if (!this.shouldIgnoreFile(file)) {
        try {
          await this.runLinterFile(file);
        } catch (error) {
          this.handleLintError(file, error instanceof Error ? error : new Error(String(error)), getTextInLanguage('commands.lint-all-files-in-folder.error-message') + ' \'{FILE_PATH}\'');

          numberOfErrors += 1;
        }

        lintedFiles++;
      }
    }));

    if (numberOfErrors === 0) {
      new Notice(getTextInLanguage('commands.lint-all-files-in-folder.success-message').replace('{NUM}', lintedFiles.toString()).replace('{FOLDER_NAME}', folder.name), userClickTimeout);
    } else {
      const errorMessageText = numberOfErrors === 1 ? getTextInLanguage('commands.lint-all-files-in-folder.message-singular').replace('{NUM}', lintedFiles.toString()).replace('{FOLDER_NAME}', folder.name) :
        getTextInLanguage('commands.lint-all-files-in-folder.message-plural').replace('{FILE_COUNT}', lintedFiles.toString()).replace('{FOLDER_NAME}', folder.name).replace('{ERROR_COUNT}', numberOfErrors.toString());
      new Notice(errorMessageText, userClickTimeout);
    }
  }

  // handles the creation of the folder linting modal since this happens in multiple places and it should be consistent
  createFolderLintModal(folder: TFolder) {
    if (this.settings.suppressLintAllFilesInFolderConfirmationModal) {
      void this.runLinterAllFilesInFolder(folder);
      return;
    }

    const startMessage = getTextInLanguage('commands.lint-all-files-in-folder.start-message').replace('{FOLDER_NAME}', folder.name);
    const submitBtnText = getTextInLanguage('commands.lint-all-files-in-folder.submit-button-text').replace('{FOLDER_NAME}', folder.name);
    const submitBtnNoticeText = getTextInLanguage('commands.lint-all-files-in-folder.submit-button-notice-text').replace('{FOLDER_NAME}', folder.name);
    new LintConfirmationModal(this.app, startMessage, submitBtnText, submitBtnNoticeText, () => this.runLinterAllFilesInFolder(folder), async () => {
      this.settings.suppressLintAllFilesInFolderConfirmationModal = true;
      await this.saveSettings();
    }).open();
  }

  async runLinterEditor(editor: Editor) {
    setCollectLogs(this.settings.recordLintOnSaveLogs);
    clearLogs();

    logInfo(getTextInLanguage('logs.linter-run'));

    const file = this.app.workspace.getActiveFile();
    const oldText = stripCr(editor.getValue());
    let newText: string;
    try {
      newText = this.rulesRunner.lintText(createRunLinterRulesOptions(oldText, file, this.momentLocale, this.settings));
    } catch (error) {
      this.handleLintError(file, error instanceof Error ? error : new Error(String(error)), getTextInLanguage('commands.lint-file.error-message') + ' \'{FILE_PATH}\'', false);
      return;
    }

    if (this.noticeIfDocumentTooLargeToFormat(oldText.length)) {
      setCollectLogs(false);
      return;
    }

    this.applyEditorTextChange(oldText, newText, editor, file);

    setCollectLogs(false);
  }

  /**
   * 文档超过可格式化长度时，`lintText` 会原样返回文本。这里把原因告诉用户，
   * 否则「保存了但什么都没变」看起来就像格式化失效了。
   * @param {number} characterCount 被跳过的文档长度
   * @return {boolean} 是否跳过了格式化
   */
  private noticeIfDocumentTooLargeToFormat(characterCount: number): boolean {
    if (!this.rulesRunner.documentTooLargeToFormat) {
      return false;
    }

    const message = getTextInLanguage('logs.document-too-large-to-format').replace('{COUNT}', characterCount.toLocaleString());
    new Notice(message, userClickTimeout);

    return true;
  }

  async previewLinterEditor(editor: Editor) {
    setCollectLogs(this.settings.recordLintOnSaveLogs);
    clearLogs();

    logInfo(getTextInLanguage('logs.linter-run'));

    const file = this.app.workspace.getActiveFile();
    const oldText = stripCr(editor.getValue());
    let newText: string;
    try {
      newText = this.rulesRunner.lintText(createRunLinterRulesOptions(oldText, file, this.momentLocale, this.settings));
    } catch (error) {
      this.handleLintError(file, error instanceof Error ? error : new Error(String(error)), getTextInLanguage('commands.lint-file.error-message') + ' \'{FILE_PATH}\'', false);
      setCollectLogs(false);
      return;
    }

    if (this.noticeIfDocumentTooLargeToFormat(oldText.length)) {
      setCollectLogs(false);
      return;
    }

    void this.openDiffPreview(getTextInLanguage('notice-text.lint-preview-title'), oldText, newText, editor, file);
    setCollectLogs(false);
  }

  private async openDiffPreview(title: string, oldText: string, newText: string, editor: Editor, file: TFile) {
    if (!this.settings.enableDiffPreviewView) {
      return;
    }

    const leaf = await this.getDiffPreviewLeaf();
    const view = leaf.view as DiffPreviewView;
    view.setPreview({
      title,
      oldText,
      newText,
      applyAction: () => {
        this.applyEditorTextChange(oldText, newText, editor, file);
      },
    });
    await this.app.workspace.revealLeaf(leaf);
  }

  private applyEditorTextChange(oldText: string, newText: string, editor: Editor, file: TFile) {
    const changes = this.updateEditor(oldText, newText, editor);
    const charsAdded = changes.map((change) => change[0] == DiffMatchPatch.DIFF_INSERT ? change[1].length : 0).reduce((a, b) => a + b, 0);
    const charsRemoved = changes.map((change) => change[0] == DiffMatchPatch.DIFF_DELETE ? change[1].length : 0).reduce((a, b) => a + b, 0);

    this.displayChangedMessage(charsAdded, charsRemoved);

    if (charsAdded || charsRemoved) {
      this.updateFileDebouncerText(file, newText);
    }
  }

  private async getDiffPreviewLeaf(): Promise<WorkspaceLeaf> {
    let leaf = this.app.workspace.getLeavesOfType(diffPreviewViewType)[0];
    if (!leaf) {
      leaf = this.app.workspace.getRightLeaf(false) ?? this.app.workspace.getLeaf('split');
      await leaf.setViewState({ type: diffPreviewViewType, active: true });
    }

    return leaf;
  }

  // based on https://github.com/liamcain/obsidian-calendar-ui/blob/03ceecbf6d88ef260dadf223ee5e483d98d24ffc/src/localization.ts#L85-L109
  async setOrUpdateMomentInstance() {
    const obsidianLang: string = getLanguage() || 'en';
    const systemLang = navigator.language?.toLowerCase();

    let momentLocale = langToMomentLocale[obsidianLang as keyof typeof langToMomentLocale];

    if (systemLang.startsWith(obsidianLang)) {
      // If the system locale is more specific (en-gb vs en), use the system locale.
      momentLocale = systemLang;
    }

    this.momentLocale = momentLocale;
    const oldLocale = moment.locale();
    const currentLocale = moment.locale(momentLocale);
    logDebug(getTextInLanguage('logs.moment-locale-not-found').replace('{MOMENT_LOCALE}', momentLocale).replace('{CURRENT_LOCALE}', currentLocale));

    moment.locale(oldLocale);
  }

  /**
   * 补齐 `ruleConfigs` 里缺失的规则条目与缺失的选项键。
   *
   * `loadSettings()` 用 `Object.assign` 浅合并 data-linter.json，保存时还没有
   * 某条规则（或某个选项）的话，对应的键就不会出现。这里在 loadSettings 阶段
   * 就补齐，保证 onload 注册 editor-change 等监听时 `ruleConfigs` 已经是完整的
   * ——此前补齐只发生在 onLayoutReady 的 makeSureSettingsFilledInAndCleanupSettings，
   * 启动窗口内读缺失键会抛 TypeError。
   *
   * @return {boolean} 是否有默认值被补上（供调用方决定是否落盘）
   */
  private fillInMissingRuleDefaults(): boolean {
    let updateMade = false;
    for (const rule of rules) {
      const ruleDefaults = rule.getDefaultOptions();
      if (!this.settings.ruleConfigs[rule.alias]) {
        this.settings.ruleConfigs[rule.alias] = ruleDefaults;
        updateMade = true;
        continue;
      }

      // make sure new/empty settings on a rule that exists get filled in with their default value as well
      for (const key of Object.keys(ruleDefaults)) {
        if (!Object.hasOwn(this.settings.ruleConfigs[rule.alias], key)) {
          this.settings.ruleConfigs[rule.alias][key] = ruleDefaults[key];
          updateMade = true;
        }
      }
    }

    return updateMade;
  }

  /**
   * 把「插入 YAML 属性」的条目从旧的「一整行文本」（`'aliases: '`）迁到
   * `{键名, 属性类型, 默认值}`。
   *
   * 就地替换 `ruleConfigs` 里那份数组：列表界面的增删与拖拽排序都靠这个引用，
   * 换数组会让排序落不进磁盘（`normalizeYamlAttributeEntries` 只在真的需要迁移
   * 时才返回新数组，正是为此）。
   *
   * @return {boolean} 是否发生了迁移（供调用方决定是否落盘）
   */
  private migrateYamlAttributeEntries(): boolean {
    const ruleConfigs = this.settings.ruleConfigs;
    const config = ruleConfigs['insert-yaml-attributes'] as Record<string, unknown> | undefined;
    if (!config || config['text-to-insert'] === undefined) {
      return false;
    }

    const migrated = normalizeYamlAttributeEntries(config['text-to-insert']);
    if (migrated === config['text-to-insert']) {
      return false;
    }

    config['text-to-insert'] = migrated;
    return true;
  }

  private async makeSureSettingsFilledInAndCleanupSettings() {
    let updateMade = false;

    // migrate settings over to the new format if they are using the now deprecated format that uses
    // actual settings names for the key in the json
    if (!this.settings.settingsConvertedToConfigKeyValues) {
      updateMade = await this.moveConfigValuesToKeyBasedFormat();
    }

    if (!this.settings.textAreaSettingsConvertedToListItemSettings) {
      updateMade = await this.moveTextAreaSettingsToListItemSettings();
    }

    if (!this.settings.defaultArrayStyleMovedToCommonStyles) {
      updateMade = await this.moveDefaultArrayStyleToCommonStyles() || updateMade;
    }

    // check for and fix invalid settings
    let noticeText = 'Obsidian Linter:';
    let conflictingRulePresent = false;
    if (this.settings.ruleConfigs['header-increment'] && this.settings.ruleConfigs['header-increment'].enabled && this.settings.ruleConfigs['header-increment']['start-at-h2'] &&
      this.settings.ruleConfigs['file-name-heading'] && this.settings.ruleConfigs['file-name-heading'].enabled
    ) {
      this.settings.ruleConfigs['header-increment']['start-at-h2'] = false;
      updateMade = true;
      conflictingRulePresent = true;

      noticeText += '\n' + getTextInLanguage('disabled-conflicting-rule-notice').replace('{NAME_1}', getTextInLanguage('rules.header-increment.start-at-h2.name')).replace('{NAME_2}', getTextInLanguage('rules.file-name-heading.name'));
    }

    if (this.settings.ruleConfigs['paragraph-blank-lines'] && this.settings.ruleConfigs['paragraph-blank-lines'].enabled &&
      this.settings.ruleConfigs['two-spaces-between-lines-with-content'] && this.settings.ruleConfigs['two-spaces-between-lines-with-content'].enabled
    ) {
      this.settings.ruleConfigs['paragraph-blank-lines'].enabled = false;
      updateMade = true;

      if (conflictingRulePresent) {
        noticeText += '\n';
      }
      conflictingRulePresent = true;

      noticeText += '\n' + getTextInLanguage('disabled-conflicting-rule-notice').replace('{NAME_1}', getTextInLanguage('rules.paragraph-blank-lines.name')).replace('{NAME_2}', getTextInLanguage('rules.two-spaces-between-lines-with-content.name'));
    }

    if (conflictingRulePresent) {
      new Notice(noticeText, userClickTimeout);
    }

    // the defaults were already filled in during loadSettings(); only the flag
    // is left to decide whether the result has to be written back to disk.
    // `||=` rather than `=`: the conflicting-rule fixes above may already have
    // set updateMade, and that must not be dropped.
    updateMade = updateMade || this.ruleDefaultsFilledOnLoad;
    this.ruleDefaultsFilledOnLoad = false;

    // make sure that all custom replacements have the enabled property
    for (const customReplace of this.settings.customRegexes) {
      if (!Object.hasOwn(customReplace, 'enabled')) {
        customReplace.enabled = true;
        updateMade = true;
      }
    }

    if (updateMade) {
      await this.saveSettings();
    }
  }

  /**
   * 「YAML 时间戳」规则里「文件内容更新时」的触发时机。
   *
   * 直接读 `ruleConfigs['yaml-timestamp']['update-on-file-contents-updated']`
   * 会在该规则条目缺失时抛 `TypeError: Cannot read properties of undefined`：
   * `loadSettings()` 对 data-linter.json 是浅合并，保存该文件时若还没有
   * `yaml-timestamp` 条目，这个键就会缺失；而 editor-change 监听注册于
   * onload 阶段，早于 onLayoutReady 里才执行的默认值补齐，启动窗口内一编辑
   * 文本就会命中。这里把两处读取收敛成一次安全读取，缺失时按「不触发」算。
   */
  private getYamlTimestampUpdateTiming(): AfterFileChangeLintTimes {
    return this.settings.ruleConfigs['yaml-timestamp']?.['update-on-file-contents-updated'] ?? AfterFileChangeLintTimes.Never;
  }

  private createDebouncedFileUpdate(): Debouncer<[TFile, Editor], Promise<void>> {
    let delay = 5000;
    switch (this.getYamlTimestampUpdateTiming()) {
      case AfterFileChangeLintTimes.After10Seconds:
        delay = 10000;
        break;
      case AfterFileChangeLintTimes.After15Seconds:
        delay = 15000;
        break;
      case AfterFileChangeLintTimes.After30Seconds:
        delay = 30000;
        break;
      case AfterFileChangeLintTimes.After1Minute:
        delay = 60000;
        break;
    }

    return debounce(
      async (file: TFile, editor: Editor) => {
        if (!this.activeFileChangeDebouncer.has(file.path)) {
          logWarn(getTextInLanguage('logs.file-change-yaml-lint-warning'));
          return;
        }

        const activeFileChangeInfo = this.activeFileChangeDebouncer.get(file.path);
        activeFileChangeInfo.isRunning = true;

        const editorValue = stripCr(editor.getValue());
        const cachedValue = stripCr(await this.app.vault.cachedRead(file));
        const editorIsWholeFile = editorValue === cachedValue;

        let oldText = '';
        if (editorIsWholeFile) {
          oldText = editorValue;

          let newText: string;
          if (oldText != activeFileChangeInfo.originalText) {
            logInfo(getTextInLanguage('logs.file-change-yaml-lint-run'));
            try {
              newText = this.rulesRunner.runYAMLTimestampByItself(createRunLinterRulesOptions(oldText, file, this.momentLocale, this.settings));
            } catch (error) {
              this.handleLintError(file, error instanceof Error ? error : new Error(String(error)), getTextInLanguage('commands.lint-file.error-message') + ' \'{FILE_PATH}\'', false);
              return;
            }

            if (activeFileChangeInfo.markdownInfo instanceof MarkdownView) {
              const markdownInfo = activeFileChangeInfo.markdownInfo;
              const state = markdownInfo.getState();
              if (state.mode === "source") {
                this.updateEditor(oldText, newText, editor);
              } else {
                await this.app.vault.process(file, () => newText);
              }
            }
          } else {
            logInfo(getTextInLanguage('logs.file-change-yaml-lint-skipped'));
          }
        } else {
          oldText = cachedValue;
          if (oldText != activeFileChangeInfo.originalText) {
            logInfo(getTextInLanguage('logs.file-change-yaml-lint-run'));

            await this.app.vault.process(file, (data: string) => {
              logInfo(getTextInLanguage('logs.file-change-yaml-lint-run'));
              try {
                return this.rulesRunner.runYAMLTimestampByItself(createRunLinterRulesOptions(oldText, file, this.momentLocale, this.settings));
              } catch (error) {
                this.handleLintError(file, error instanceof Error ? error : new Error(String(error)), getTextInLanguage('commands.lint-file.error-message') + ' \'{FILE_PATH}\'', false);
                return data;
              }
            });
          } else {
            logInfo(getTextInLanguage('logs.file-change-yaml-lint-skipped'));
          }
        }

        this.activeFileChangeDebouncer.delete(file.path);
        activeFileChangeInfo.isRunning = false;
      },
      delay,
      true,
    );
  }

  private updateEditor(oldText: string, newText: string, editor: Editor): DiffMatchPatch.Diff[] {
    const dmp = new DiffMatchPatch.diff_match_patch();
    const changes = dmp.diff_main(oldText, newText);
    // Batched offsets refer to the pre-transaction document; serialized line endings can invalidate that basis.
    const docLength = editor.cm.state.doc.length;
    if (oldText.length !== docLength) {
      editor.cm.dispatch({ changes: { from: 0, to: docLength, insert: newText }, filter: false });
    } else {
      const editorChanges = diffToEditorChanges(changes);
      if (editorChanges.length > 0) {
        // Bypass the transaction filter that prevents editor.replaceRange from working in Live Preview.
        editor.cm.dispatch({ changes: editorChanges, filter: false });
      }
    }

    return changes;
  }

  private displayChangedMessage(charsAdded: number, charsRemoved: number) {
    if (this.settings.displayChanged) {
      const message = dedent`
        ${charsAdded} ${getTextInLanguage('notice-text.characters-added')}
        ${charsRemoved} ${getTextInLanguage('notice-text.characters-removed')}
      `;
      new Notice(message);
    }
  }

  private handleLintError(file: TFile, error: Error, logErrorStringTemplate: string, useLogTemplateInNotice: boolean = true) {
    const errorMessage = logErrorStringTemplate.replace('{FILE_PATH}', file.path);
    const seeConsoleText = getTextInLanguage('logs.see-console');

    if (error instanceof LinterError) {
      if (useLogTemplateInNotice) {
        new Notice(`${errorMessage} ${error.message}.\n${seeConsoleText}`, userClickTimeout);
      } else {
        new Notice(`${error.message}.\n${seeConsoleText}`, userClickTimeout);
      }
    } else {
      new Notice(`${getTextInLanguage('logs.unknown-error')} ${seeConsoleText}`, userClickTimeout);
    }

    logError(errorMessage, error);
  }

  // based on https://github.com/chrisgrieser/obsidian-smarter-paste/blob/master/main.ts#L43-L79
  // INFO: to inspect clipboard content types, use https://evercoder.github.io/clipboard-inspector/
  async modifyPasteEvent(clipboardEv: ClipboardEvent, editor: Editor): Promise<void> {
    // abort when pane isn't markdown editor
    if (!editor) return;
    // abort when clipboard contains an image (or is empty)
    // check for plain text, since 'getData("text/html")' ignores plain-text
    const plainClipboard = clipboardEv.clipboardData.getData('text/plain');
    if (!plainClipboard) return;

    // Abort when clipboard has URL, to prevent conflict with the plugins
    // Auto Title Link & Paste URL into Selection
    // because otherwise having 2 URLs cause Obsidian-breaking conflict.
    // Note: it looks like those two plugins look for an exact match for a URL,
    // so we will too.
    const text = plainClipboard.trim();
    // fixes https://github.com/platers/obsidian-linter/issues/1446
    // for some reason when you run a global regex on a string it keeps track
    // of how far it got in that string the last time it ran on it. Hence
    // pasting the same string 2 times results in 1 match and 1 non-match.
    // Resetting last index handles this issue.
    urlRegex.lastIndex = 0;
    if (urlRegex.test(text)) {
      logWarn(getTextInLanguage('logs.paste-link-warning'));
      return;
    }

    // prevent default pasting & abort when not successful
    clipboardEv.stopPropagation();
    clipboardEv.preventDefault();
    if (!clipboardEv.defaultPrevented) return;

    // use Turndown via Obsidian API to emulate "Auto Convert HTML" setting
    const convertHtmlEnabled = this.app.vault.getConfig('autoConvertHtml');
    const htmlClipText = clipboardEv.clipboardData.getData('text/html');
    // make sure that we skip handling Obsidian editor based html copied text as the plaintext is the way it will be pasted as as opposed
    // to what is created by converting the provided HTML to markdown
    // see https://github.com/platers/obsidian-linter/issues/1471
    let clipboardText = htmlClipText && convertHtmlEnabled && htmlClipText.indexOf('<!-- obsidian -->') === -1 ? htmlToMarkdown(htmlClipText) : plainClipboard;

    // if everything went well, run clipboard modifications (passing in current line and text to paste)
    const cursorSelections = editor.listSelections();
    if (cursorSelections.length === 1) {
      const cursorSelection = cursorSelections[0];
      clipboardText = this.rulesRunner.runPasteLint(this.getLineContent(editor, cursorSelection),
        editor.getSelection() ?? '',
        createRunLinterRulesOptions(clipboardText, null, this.momentLocale, this.settings),
      );

      editor.replaceSelection(clipboardText);
    } else {
      this.handleMultiCursorPaste(editor, cursorSelections, clipboardText);
    }
  }

  /**
   * Goes ahead and makes sure that each cursor has the proper paste value and only gets that text pasted there instead of at each cursor.
   * @param {Editor} editor - The codemirror editor where the content is located.
   * @param {EditorSelection[]} cursorSelections - The cursor selections made by the user.
   * @param {string} clipboardText - The clipboard text that is to be pasted, but first needs to be converted to the proper paste value for each cursor.
   */
  handleMultiCursorPaste(editor: Editor, cursorSelections: EditorSelection[], clipboardText: string) {
    const pasteContentPerCursor = this.convertContentIntoProperPasteContent(cursorSelections, clipboardText);
    const editorChange: EditorChange[] = [];

    cursorSelections.forEach((cursorSelection: EditorSelection, index: number) => {
      clipboardText = this.rulesRunner.runPasteLint(this.getLineContent(editor, cursorSelection), editor.getRange(cursorSelection.anchor, cursorSelection.head) ?? '', createRunLinterRulesOptions(pasteContentPerCursor[index], null, this.momentLocale, this.settings));
      editorChange.push({
        text: clipboardText,
        from: cursorSelection.anchor,
        to: cursorSelection.head,
      });
    });

    // make sure that they are considered one change so that undo will only need to happen once for a multicursor paste
    editor.transaction({
      changes: editorChange,
    });
  }

  /**
   * Divvies up the clipboard text between the multiple cursors and makes sure they either have the whole clipboard text or an even amount of lines from the the clipboard text.
   * @param {EditorSelection[]} cursorSelections - The cursor selections made by the user.
   * @param {string} clipboardText - The clipboard text that is to be pasted, but first needs to be converted to the proper paste value for each cursor.
   * @return {string[]} The content to paste at each cursor which is either the clipboard text or an even division of the clipboard text if there is a multiple
   * of the amount of cursors that is equal to the amount of lines clipboard text.
   */
  convertContentIntoProperPasteContent(cursorSelections: EditorSelection[], clipboardText: string): string[] {
    const clipboardLines = clipboardText.split('\n');
    const contentToPasteForEachCursor: string[] = [];
    if (clipboardLines.length % cursorSelections.length !== 0) {
      for (let index = 0; index < cursorSelections.length; index++) {
        contentToPasteForEachCursor.push(clipboardText);
      }
    } else {
      const numberOfLinesPerCursorSelection = clipboardLines.length / cursorSelections.length;
      let contentToPasteForCursorSelection = '';
      for (let index = 0; index < clipboardLines.length; index++) {
        contentToPasteForCursorSelection += clipboardLines[index];

        // if we are the last index or if the next index should start the next cursor selection paste content, add the cursor selection content to its proper location
        if (index + 1 === cursorSelections.length || ((index + 1) % numberOfLinesPerCursorSelection === 0)) {
          contentToPasteForEachCursor.push(contentToPasteForCursorSelection);
          contentToPasteForCursorSelection = '';
        }
      }
    }

    return contentToPasteForEachCursor;
  }

  async pasteAsPlainText(editor: Editor): Promise<void> {
    const clipboardContent = await navigator.clipboard.readText();
    if (!clipboardContent) {
      new Notice(getTextInLanguage('notice-text.empty-clipboard'), userClickTimeout);
      return;
    }

    editor.replaceSelection(clipboardContent);
  }

  /**
   * Gets the current markdown editor if it exists {@link https://github.com/chrisgrieser/obsidian-smarter-paste/blob/master/main.ts#L37-L41|Obsidian Smarter Paste Source}
   * @return {Editor} Returns the current codemirror editor if there is an active view of type markdown or null if there is not one.
   */
  private getEditor(): Editor {
    const activeLeaf = this.app.workspace.getActiveViewOfType(MarkdownView);
    if (!activeLeaf) return null;
    return activeLeaf.editor;
  }

  /**
   * Makes sure to get the whole line where the cursor is at even if a selection is made.
   * @param {Editor} editor - The codemirror editor where the content is located.
   * @param {EditorSelection} selection - The codemirror editor selection where a cursor is at.
   * @return {string} The current line contents in the editor (i.e. the line where the cursor is)
   */
  private getLineContent(editor: Editor, selection: EditorSelection): string {
    return editor.getLine(selection.anchor.line);
  }

  private async moveConfigValuesToKeyBasedFormat(): Promise<boolean> {
    setLanguage('en');

    let updateMade = false;
    for (const rule of rules) {
      const ruleName = getTextInLanguage('rules.' + rule.alias + '.name' as LanguageStringKey);
      const ruleSettings = this.settings.ruleConfigs[ruleName];
      if (ruleSettings != undefined) {
        const ruleDescription = getTextInLanguage('rules.' + rule.alias + '.description' as LanguageStringKey);
        // move description config value to new setting location
        const newSettingValues: Options = {
          enabled: ruleSettings[ruleDescription] as boolean | undefined ?? false,
        };

        // move option config values to new setting location
        for (const option of rule.options) {
          // skip the description of the setting
          if (option.configKey === 'enabled') {
            continue;
          }

          const configKeyName = getTextInLanguage('rules.' + rule.alias + '.' + option.configKey + '.name' as LanguageStringKey);
          newSettingValues[option.configKey] = (ruleSettings[configKeyName] as unknown) ?? option.defaultValue;
        }

        this.settings.ruleConfigs[rule.alias] = newSettingValues;
        delete this.settings.ruleConfigs[ruleName];

        updateMade = true;
      }
    }

    this.settings.settingsConvertedToConfigKeyValues = true;
    await this.saveSettings();

    setLanguage(getLanguage());

    return updateMade;
  }

  private async moveTextAreaSettingsToListItemSettings(): Promise<boolean> {
    const defaultSplitter = /\n/;
    const textAreaToListItemMigrations: { ruleName: string, key: string, splitter: RegExp }[] = [
      {
        ruleName: 'capitalize-headings',
        key: 'ignore-words',
        splitter: wordSplitterRegex,
      },
      {
        ruleName: 'capitalize-headings',
        key: 'lowercase-words',
        splitter: wordSplitterRegex,
      },
      {
        ruleName: 'dedupe-yaml-array-values',
        key: 'ignore-keys',
        splitter: wordSplitterRegex,
      },
      {
        ruleName: 'force-yaml-escape',
        key: 'force-yaml-escape-keys',
        splitter: defaultSplitter,
      },
      {
        ruleName: 'format-yaml-array',
        key: 'force-multi-line-array-style',
        splitter: defaultSplitter,
      },
      {
        ruleName: 'format-yaml-array',
        key: 'force-single-line-array-style',
        splitter: defaultSplitter,
      },
      {
        ruleName: 'insert-yaml-attributes',
        key: 'text-to-insert',
        splitter: defaultSplitter,
      },
      {
        ruleName: 'move-tags-to-yaml',
        key: 'tags-to-ignore',
        splitter: defaultSplitter,
      },
      {
        ruleName: 'remove-yaml-keys',
        key: 'yaml-keys-to-remove',
        splitter: defaultSplitter,
      },
      {
        ruleName: 'sort-yaml-array-values',
        key: 'ignore-keys',
        splitter: defaultSplitter,
      },
      {
        ruleName: 'sort-yaml-array-values',
        key: 'ignore-keys',
        splitter: defaultSplitter,
      },
      {
        ruleName: 'yaml-key-sort',
        key: 'yaml-key-priority-sort-order',
        splitter: defaultSplitter,
      },
    ];

    let updateMade = false;
    for (const migration of textAreaToListItemMigrations) {
      const ruleSettings = this.settings.ruleConfigs[migration.ruleName];
      if (ruleSettings == undefined) {
        continue;
      }

      const value = (ruleSettings as { [k: string]: string })[migration.key];
      if (typeof value === 'string') {
        const replacementValue = value.split(migration.splitter);

        this.settings.ruleConfigs[migration.ruleName][migration.key] = replacementValue.length === 1 && replacementValue[0].trim() === '' ? [] : replacementValue;

        updateMade = true;
      }
    }

    this.settings.textAreaSettingsConvertedToListItemSettings = true;
    await this.saveSettings();

    return updateMade;
  }

  private async moveDefaultArrayStyleToCommonStyles(): Promise<boolean> {
    const updateMade = moveDefaultArrayStyleToCommonStyles(this.settings);

    this.settings.defaultArrayStyleMovedToCommonStyles = true;
    await this.saveSettings();

    return updateMade;
  }

  private getAllFilesInFolder(startingFolder: TFolder): TFile[] {
    const filesInFolder = [] as TFile[];
    const foldersToIterateOver = [startingFolder] as TFolder[];
    for (const folder of foldersToIterateOver) {
      for (const child of folder.children) {
        if (child instanceof TFile && this.isMarkdownFile(child)) {
          filesInFolder.push(child);
        } else if (child instanceof TFolder) {
          foldersToIterateOver.push(child);
        }
      }
    }

    return filesInFolder;
  }

  private updatePasteOverrideStatus() {
    for (const rule of ruleTypeToRules.get(RuleType.PASTE)) {
      if (rule.getOptions(this.settings)?.enabled) {
        this.overridePaste = true;
        return;
      }
    }

    this.overridePaste = false;
  }

  private updateFileDebouncerText(file: TFile, newText: string) {
    if (this.activeFileChangeDebouncer.has(file.path)) {
      this.activeFileChangeDebouncer.get(file.path).originalText = newText;
    }
  }

  private async addFileToIgnoreList(file: TFile) {
    this.settings.filesToIgnore.push({
      match: '^' + escapeRegExp(file.path) + '$',
      flags: '',
      label: '',
    });

    await this.saveSettings();
  }

  private async addFolderToIgnoreList(folder: TFolder) {
    this.settings.foldersToIgnore.push(folder.path);

    await this.saveSettings();
  }
}
