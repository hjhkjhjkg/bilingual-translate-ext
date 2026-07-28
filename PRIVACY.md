# 隐私政策 / Privacy Policy

**双语对照翻译 · 词汇分级**(以下简称"本扩展")

最后更新:2026-07-29

## 中文

### 数据收集

本扩展**不收集、不上传、不出售任何个人数据**。没有分析统计、没有广告、没有追踪器、没有开发者服务器。

### 本地存储

以下数据仅保存在你自己的浏览器中(`chrome.storage.local` / `chrome.storage.sync`),卸载扩展即全部删除:

- 生词本、复习记录(SRS 进度)、已认识词列表
- 学习统计(复习天数、阅读速度记录)
- 扩展设置(目标语言、朗读声音、高亮偏好等)
- 翻译结果缓存(仅为减少重复请求)
- 你自行填写的 AI 服务 API Key(仅存本机,不参与浏览器同步)

### 发送给第三方服务的数据

实现功能所必需的最少数据会发送给以下服务,发送内容仅限**待翻译/朗读的网页文本**:

| 服务 | 用途 | 何时发送 |
|---|---|---|
| Google 翻译(translate.googleapis.com) | 翻译、语音合成 | 你触发翻译/朗读时 |
| 微软翻译(edge.microsoft.com 等) | 翻译备用通道 | Google 不可用时 |
| DeepSeek / 智谱(可选) | AI 解析、例句、点评 | 仅当你自行配置了 API Key 并主动点击 AI 功能时 |
| 浏览器内置语音识别(Web Speech API) | 口语跟读、雅思 Part 2 录音转写 | 你主动点击录音按钮时(音频由浏览器厂商的语音服务处理) |

本扩展不会把你的生词本、浏览历史或任何标识信息发送给任何服务。

### 权限说明

- `storage`:保存上述本地数据
- `activeTab` / `scripting`:在你使用的页面上注入翻译与高亮功能(总开关关闭时完全不注入)
- `offscreen`:后台播放朗读音频
- `declarativeNetRequest`:为语音服务请求设置必要的请求头
- `alarms`:定期更新工具栏角标上的待复习数量
- 各翻译/AI 域名的主机权限:仅用于上表所列的功能请求

## English

This extension does **not** collect, transmit, or sell any personal data. There are no analytics, no ads, no trackers, and no developer-operated servers.

All user data (vocabulary book, spaced-repetition progress, settings, translation cache, and any user-supplied AI API key) is stored locally in the browser via `chrome.storage` and is deleted when the extension is uninstalled.

The only data sent to third parties is the minimum required to perform the feature you invoke: web-page text you choose to translate or read aloud is sent to Google Translate (and Microsoft Translator as fallback); if — and only if — you configure your own API key, text you explicitly submit to AI features is sent to your chosen provider (DeepSeek or Zhipu); speech recognition for pronunciation practice uses the browser's built-in Web Speech API.

## 联系 / Contact

如有问题请在 GitHub 仓库提 Issue:https://github.com/hjhkjhjkg/bilingual-translate-ext/issues
