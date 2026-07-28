# Chrome Web Store 上架材料(复制粘贴用)

## 基本信息

- **名称**:双语对照翻译 · 词汇分级
- **类别**:教育(Education)/ 工具(Tools)均可,推荐 Education
- **语言**:中文(简体)
- **简短描述**(132 字符内):

```
网页双语对照翻译 + 词汇分级高亮 + SRS 生词复习 + 整页朗读 + 雅思听说读练习中心,把读网页变成学英语
```

## 详细描述

```
把每一个英文网页变成你的英语教材。面向成人二语习得(SLA)设计:间隔重复、主动回忆、可理解输入 i+1、影子跟读。

【阅读】
• 双语对照:逐段翻译,译文插入原文下方,不破坏排版;智能模式只翻译含高阶词的句子(i+1)
• 词汇分级高亮:基础/进阶/高阶/生僻四级 + 雅思学术词表(AWL)独立蓝色高亮
• 悬停释义:内置约 3 万词条离线词典,零网络即时出,含音标和考纲标签(雅思/托福/GRE/四六级/考研)
• 长难句切分:一键把长句拆成成分块,标注从句类型,逐块中文对照
• PDF 论文阅读:拖入本地 PDF,全套翻译/高亮/朗读功能可用
• 阅读测速:记录 WPM 趋势,对照雅思阅读 ≥200 词/分钟目标

【听力·口语】
• 整页朗读:自然人声连读全文,当前段落高亮跟随,实时字幕逐词显示,支持暂停/上一段/下一段
• 听力听写 + 雅思填空模式:播放句子,整句听写或只填关键词,逐词批改
• 口语跟读 + 影子跟读:录音后与原句逐词比对打分
• 雅思口语 Part 2:抽题 → 1 分钟准备 → 2 分钟录音,自动分析语速/填充词/词汇多样性

【记忆】
• 点击任意高亮词收藏进生词本(连同例句),SM-2 间隔重复算法排期复习
• 拼写模式、例句挖空、多语境轮换,收藏过的词在任何网页再出现时自动标出
• 学习统计:掌握度、连续复习天数、阅读速度趋势

【可选 AI 增强(自备 Key)】
配置 DeepSeek 或智谱 Key 后解锁:划词 AI 语法解析、回译 AI 点评、AI 例句生成、雅思 Part 2 AI 考官点评。

所有学习数据仅存本机,无账号、无广告、无追踪。开源:https://github.com/hjhkjhjkg/bilingual-translate-ext
```

## 权限用途说明(审核表单逐项填写)

| 权限 | 用途说明(填英文) |
|---|---|
| storage | Store the user's vocabulary book, spaced-repetition progress, settings and translation cache locally. |
| activeTab | Apply translation/highlighting to the page the user explicitly invokes the extension on. |
| scripting | Dynamically register the content script only when the master switch is on, so disabled state injects nothing and saves memory. |
| offscreen | Play text-to-speech audio in an offscreen document so it works on pages with restrictive CSP/autoplay policies. |
| declarativeNetRequest | Set required request headers for the speech synthesis service endpoints listed in host_permissions. |
| alarms | Periodically refresh the badge counter showing words due for review. |
| host permissions | Send only the text the user chooses to translate/read to Google/Microsoft translation & TTS endpoints; optional user-configured AI providers (DeepSeek/Zhipu). |

- **单一用途说明**:An English-learning reading assistant: bilingual page translation, vocabulary-graded highlighting, spaced-repetition review and listening/speaking practice.
- **是否使用远程代码**:No
- **数据使用声明**:全部勾 "No" —— 不收集任何用户数据;隐私政策 URL 填:
  `https://github.com/hjhkjhjkg/bilingual-translate-ext/blob/main/PRIVACY.md`

## 素材清单

- 图标 128×128:`icons/icon128.png`(上传商店用,已备好)
- 截图 1280×800(至少 1 张,最多 5 张):`store-assets/screenshot-*.png`
- 小型宣传图 440×280(可选):暂缺,可后补

## 上架流程(需要本人操作的部分)

1. 打开 https://chrome.google.com/webstore/devconsole ,用 Google 账号登录
2. 首次使用需支付 **5 美元一次性注册费**(需要一张支持外币的信用卡)
3. 点「新增项目」→ 上传 `bilingual-translate-ext-v1.0.0.zip`
4. 按上面的表格逐项填写商店信息、权限说明、隐私政策 URL
5. 可见性建议先选 **"不公开(Unlisted)"**——凭链接可安装,审核通过后随时可改公开
6. 提交审核。含宽泛主机权限的扩展一般 1~7 个工作日出结果;若被拒,按邮件里的理由修改后重交
