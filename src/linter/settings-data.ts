import {Options} from './rules';
import {NestedKeyOf} from './utils/nested-keyof';
import {NormalArrayFormats, QuoteCharacter, SpecialArrayFormats, TagSpecificArrayFormats} from './utils/yaml';

// CommonStyles are settings that are used in multiple places and thus need to be external to rules themselves to help facilitate their use
export type CommonStyles = {
  aliasArrayStyle: NormalArrayFormats | SpecialArrayFormats;
  tagArrayStyle: TagSpecificArrayFormats | NormalArrayFormats | SpecialArrayFormats;
  defaultArrayStyle: NormalArrayFormats;
  minimumNumberOfDollarSignsToBeAMathBlock: number;
  escapeCharacter: QuoteCharacter;
  removeUnnecessaryEscapeCharsForMultiLineArrays: boolean;
}

export enum AfterFileChangeLintTimes {
  Never = 'never',
  After5Seconds = 'after 5 seconds',
  After10Seconds = 'after 10 seconds',
  After15Seconds = 'after 15 seconds',
  After30Seconds = 'after 30 seconds',
  After1Minute = 'after 1 minute',
}

export type CustomReplace = { label: string; find: string; replace: string; flags: string; enabled: boolean; };
export type FileToIgnore = { label: string; match: string; flags: string; };

export interface LinterSettings {
  ruleConfigs: {
    [ruleName: string]: Options;
  };
  lintOnSave: boolean;
  displayChanged: boolean;
  enableDiffPreviewView: boolean;
  /**
   * 「清除空值属性」：打开笔记时删掉 frontmatter 里没有值的属性。
   * 默认关闭——它会改动文件内容，不适合默认替用户做主。
   */
  removeEmptyYamlProperties: boolean;
  /**
   * 修正微博话题格式（两个 `#` 夹着文字，如 `#话题#`）被误识别为标签。
   * 默认关闭：开启后仅在渲染 / 标签识别层面修正，不改写笔记内容。
   */
  fixWeiboTopics: boolean;
  /**
   * 标签管理里点了「眼睛」隐藏的标签（归一化、小写、不带 `#`）。
   * 拥有这些标签的文档会在核心文件列表与关系图谱中隐藏；默认空。
   */
  hiddenTags: string[];
  suppressLintAllFilesConfirmationModal?: boolean;
  suppressLintAllFilesInFolderConfirmationModal?: boolean;
  settingsConvertedToConfigKeyValues: boolean;
  textAreaSettingsConvertedToListItemSettings: boolean;
  defaultArrayStyleMovedToCommonStyles: boolean;
  recordLintOnSaveLogs: boolean;
  lintOnFileChange: boolean;
  displayLintOnFileChangeNotice: boolean;
  additionalFileExtensions: string[];
  foldersToIgnore: string[];
  filesToIgnore: FileToIgnore[];
  logLevel: string;
  customRegexes: CustomReplace[];
  commonStyles: CommonStyles;
}

export type LinterSettingsKeys = NestedKeyOf<LinterSettings>

export const DEFAULT_SETTINGS: Partial<LinterSettings> = {
  ruleConfigs: {},
  lintOnSave: false,
  recordLintOnSaveLogs: false,
  displayChanged: true,
  enableDiffPreviewView: true,
  removeEmptyYamlProperties: false,
  fixWeiboTopics: false,
  hiddenTags: [],
  suppressLintAllFilesConfirmationModal: false,
  suppressLintAllFilesInFolderConfirmationModal: false,
  lintOnFileChange: false,
  displayLintOnFileChangeNotice: false,
  settingsConvertedToConfigKeyValues: false,
  textAreaSettingsConvertedToListItemSettings: false,
  defaultArrayStyleMovedToCommonStyles: false,
  additionalFileExtensions: [],
  foldersToIgnore: [],
  filesToIgnore: [],
  logLevel: 'ERROR',
  customRegexes: [],
  commonStyles: {
    aliasArrayStyle: NormalArrayFormats.SingleLine,
    tagArrayStyle: NormalArrayFormats.SingleLine,
    defaultArrayStyle: NormalArrayFormats.SingleLine,
    minimumNumberOfDollarSignsToBeAMathBlock: 2,
    escapeCharacter: '"',
    removeUnnecessaryEscapeCharsForMultiLineArrays: false,
  },
};

/**
 * Moves the default array style from the Format YAML array rule to the common styles, since it is now used by more than one rule.
 * @param {LinterSettings} settings The settings to update
 * @return {boolean} Whether a change was made to the settings
 */
export function moveDefaultArrayStyleToCommonStyles(settings: LinterSettings): boolean {
  let updateMade = false;
  const formatYamlArraySettings = settings.ruleConfigs['format-yaml-array'] as {[key: string]: unknown} | undefined;
  if (formatYamlArraySettings != undefined && Object.hasOwn(formatYamlArraySettings, 'default-array-style')) {
    const value = formatYamlArraySettings['default-array-style'] as NormalArrayFormats;
    if (Object.values(NormalArrayFormats).includes(value)) {
      settings.commonStyles.defaultArrayStyle = value;
    }

    delete formatYamlArraySettings['default-array-style'];
    updateMade = true;
  }

  if (!Object.values(NormalArrayFormats).includes(settings.commonStyles.defaultArrayStyle)) {
    settings.commonStyles.defaultArrayStyle = NormalArrayFormats.SingleLine;
    updateMade = true;
  }

  return updateMade;
}
