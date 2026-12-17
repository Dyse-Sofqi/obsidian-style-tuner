export const zh = {
	// General / shared
	'Default:': '默认：',
	'Error:': '错误：',
	'Restore default': '恢复默认',
	'Export settings': '导出设置',
	'Reset all settings to default': '将全部设置恢复默认',

	// Settings markup (settings tab + standalone view)
	'No style settings found': '未找到任何样式设置',
	'Style settings configured by theme and plugin authors will show up here. You can also create your own configuration by creating a CSS snippet in your vault. ':
		'主题和插件作者配置的样式设置会显示在这里。你也可以在仓库中创建一个 CSS 片段，编写自己的样式设置配置。 ',
	'Click here for details and examples.': '点击这里查看详细说明与示例。',
	Import: '导入',
	Export: '导出',
	'All settings': '全部设置',
	'Search Style Tuner...': '搜索 Style Tuner…',
	'Option focus': '选项聚焦',
	'When you expand a heading, unrelated headings fold automatically, leaving only the current option and its parent chain open. Not applied while searching.':
		'展开一个标题层级时，自动折叠其余无关标题，只保留当前项与它的上级链展开；样式搜索进行时不介入。',

	// Errors
	'missing default light value, or value is not in a valid color format':
		'缺少默认的浅色模式色值，或该色值没有采用一个有效的颜色格式',
	'missing default dark value, or value is not in a valid color format':
		'缺少默认的深色模式色值，或该色值没有采用一个有效的颜色格式',
	'missing default value, or value is not in a valid color format':
		'缺少默认色值，或该色值没有采用一个有效的颜色格式',
	'missing default value': '缺少默认色值',

	// Export modal
	'Export settings for:': '导出设置：',
	'Copy to clipboard': '复制到剪贴板',
	'Copied to clipboard': '已复制到剪贴板',
	'Copy to clipboard failed': '复制失败，已选中内容，请按 Ctrl+C 手动复制',
	Download: '下载',

	// Import modal
	'Import style setting': '导入样式设置',
	'Import an entire or partial configuration. Warning: this may override existing settings':
		'导入完整或部分配置。注意：这可能会覆盖现有设置',
	'Error importing config': '导入配置出错',
	'Error importing style settings:': '导入样式设置时出错：',
	'Error importing style settings: config is empty':
		'导入样式设置时出错：配置为空',
	'Import from file': '从文件导入',
	'Paste config here...': '在此粘贴配置…',
	Save: '保存',

	// Export modal section picker
	Sections: '区块',
	'All customized values of the checked sections.':
		'已勾选区块的全部自定义值。',
	'Uncheck all': '全部取消勾选',
	'Check all': '全部勾选',
	'Only checked sections are included in the exported configuration.':
		'仅已勾选的区块会包含在导出的配置中。',
	Active: '当前启用',
	'Source disabled': '来源未启用',
	'{{checked}} of {{total}} selected': '已选 {{checked}} / {{total}}',

	// Heading (themed color defaults + section export title separator)
	'Default (light): ': '默认（浅色）：',
	'Default (dark): ': '默认（深色）：',
	'>': '／',
	'{{count}} Results': '{{count}} 项结果',

	// Commands
	'Show Style Tuner view': '打开 Style Tuner 视图',
	// 左功能区里指向 Obsidian 内置命令的按钮
	'Reload Obsidian': '重新加载 Obsidian',
	'Toggle light/dark mode': '切换浅色/深色模式',

	// Appearance (color mode / theme / CSS snippets)
	'Style Settings': '样式设置',
	'YAML Rules': 'YAML规范',
	'Content Rules': '内容规范',
	'Blank-line Rules': '空行规范',
	'Custom Rules': '自定义规范',
	Tags: '标签',
	Format: '格式化',
	Delete: '删除',
	'Move up': '上移',
	'Move down': '下移',
	'Drag to reorder': '拖拽排序',
	'CSS Snippets': 'CSS 片段',
	'Color mode': '颜色模式',
	Theme: '主题',
	'Default theme': '默认主题',
	System: '跟随系统',
	Light: '亮色',
	Dark: '深色',
	'{{count}} CSS snippets': '{{count}} 个 CSS 片段',
	'No CSS snippets found': '未找到 CSS 片段',
	'Add CSS files to the snippets folder of your vault to manage them here. ':
		'在库的 snippets 文件夹中添加 CSS 文件，即可在此启停管理。 ',
	Refresh: '刷新',
	'Open snippets folder': '打开样式代码片段文件夹',
	'Failed to open the snippets folder': '打开样式代码片段文件夹失败',
	'Failed to change appearance': '外观设置更改失败',
};
