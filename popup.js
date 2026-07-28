const $ = (id) => document.getElementById(id);
const statusEl = $('status');

const DEFAULTS = {
  targetLang: 'zh-CN',
  bilingual: true,
  displayMode: 'always',
  ttsVoice: 'g:en-US',
  subtitleOn: true,
  autoHighlight: true,
  awl: true,
  highlightTiers: { t1: false, t2: true, t3: true, t4: true }
};

// 载入已保存设置
chrome.storage.sync.get(DEFAULTS, (cfg) => {
  $('targetLang').value = cfg.targetLang;
  $('bilingual').checked = cfg.bilingual;
  $('displayMode').value = cfg.displayMode;
  $('ttsVoice').value = cfg.ttsVoice;
  $('subtitleOn').checked = cfg.subtitleOn;
  $('autoHighlight').checked = cfg.autoHighlight;
  $('awl').checked = cfg.awl;
  for (const t of ['t1', 't2', 't3', 't4']) {
    $(t).checked = !!cfg.highlightTiers[t];
  }
});

function readSettings() {
  return {
    targetLang: $('targetLang').value,
    bilingual: $('bilingual').checked,
    displayMode: $('displayMode').value,
    ttsVoice: $('ttsVoice').value,
    subtitleOn: $('subtitleOn').checked,
    autoHighlight: $('autoHighlight').checked,
    awl: $('awl').checked,
    highlightTiers: {
      t1: $('t1').checked,
      t2: $('t2').checked,
      t3: $('t3').checked,
      t4: $('t4').checked
    }
  };
}

// 勾选"显示译文"才显示模式选择
function syncDisplayModeVisibility() {
  $('displayMode').style.display = $('bilingual').checked ? '' : 'none';
}
$('bilingual').addEventListener('change', syncDisplayModeVisibility);
chrome.storage.sync.get(DEFAULTS, syncDisplayModeVisibility);

function saveSettings() {
  chrome.storage.sync.set(readSettings());
}

document.querySelectorAll('input, select').forEach((el) => {
  el.addEventListener('change', saveSettings);
});

// ---------- 总开关 ----------
chrome.storage.local.get({ extEnabled: true }, ({ extEnabled }) => {
  $('extEnabled').checked = extEnabled;
  syncMasterUi(extEnabled);
});

function syncMasterUi(on) {
  $('masterLabel').textContent = on ? '已启用' : '已停用(省内存中)';
  $('masterRow').style.background = on ? '#e8f5e9' : '#eceff1';
  for (const id of ['btnTranslate', 'btnRead', 'btnStop', 'btnPractice', 'btnDiag']) {
    $(id).style.opacity = on ? '' : '0.45';
  }
}

$('extEnabled').addEventListener('change', () => {
  const on = $('extEnabled').checked;
  syncMasterUi(on);
  statusEl.textContent = '切换中…';
  chrome.runtime.sendMessage({ type: 'set-enabled', enabled: on }, () => {
    statusEl.textContent = on
      ? '✅ 已启用:新打开/刷新的页面生效,已开页面已唤醒'
      : '💤 已停用:新页面零注入;已开页面已清理休眠,刷新后彻底释放内存';
  });
});

function masterOff() {
  if (!$('extEnabled').checked) {
    statusEl.textContent = '插件已停用,先打开顶部开关';
    return true;
  }
  return false;
}

async function getActiveTab() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  return tab;
}

// http(s) 网页,或插件自己的 PDF 阅读页,都支持翻译/朗读/提取
function tabSupported(tab) {
  if (!tab || !tab.url) return false;
  if (/^https?:/.test(tab.url)) return true;
  return tab.url.startsWith(chrome.runtime.getURL('pdf.html'));
}

async function sendToTab(tab, msg) {
  try {
    return await chrome.tabs.sendMessage(tab.id, msg);
  } catch {
    // 内容脚本尚未注入(如安装后未刷新的页面),动态注入后重试
    try {
      await chrome.scripting.executeScript({
        target: { tabId: tab.id, allFrames: true },
        files: ['subtitle.js', 'content.js']
      });
      await chrome.scripting.insertCSS({
        target: { tabId: tab.id, allFrames: true },
        files: ['content.css']
      });
      return await chrome.tabs.sendMessage(tab.id, msg);
    } catch (e) {
      return null;
    }
  }
}

$('btnTranslate').addEventListener('click', async () => {
  if (masterOff()) return;
  const tab = await getActiveTab();
  if (!tabSupported(tab)) {
    statusEl.textContent = '当前页面不支持翻译';
    return;
  }
  statusEl.textContent = '翻译中…';
  const resp = await sendToTab(tab, { type: 'start', settings: readSettings() });
  statusEl.textContent = resp
    ? '已开始翻译,请查看页面'
    : '无法运行。若刚更新过插件,请刷新此网页后重试';
});

$('btnRead').addEventListener('click', async () => {
  if (masterOff()) return;
  const tab = await getActiveTab();
  if (!tabSupported(tab)) {
    statusEl.textContent = '当前页面不支持朗读';
    return;
  }
  statusEl.textContent = '开始朗读…';
  const resp = await sendToTab(tab, { type: 'read-page' });
  statusEl.textContent = resp
    ? '正在连读整页,页面右下角可停止'
    : '无法运行。若刚更新过插件,请刷新此网页后重试';
});

$('btnPractice').addEventListener('click', async () => {
  if (masterOff()) return;
  const tab = await getActiveTab();
  if (!tabSupported(tab)) {
    statusEl.textContent = '当前页面不支持提取素材';
    return;
  }
  statusEl.textContent = '正在提取练习素材…';
  const resp = await sendToTab(tab, { type: 'extract' });
  if (!resp || !resp.ok) {
    statusEl.textContent = '无法提取素材。若刚更新过插件,请刷新此网页后重试';
    return;
  }
  await chrome.storage.local.set({ practiceData: resp.data });
  chrome.runtime.sendMessage({ type: 'open-practice' });
});

// 试听:立即听到当前所选声音,并显示实际使用的引擎(回答"切换有没有生效")
const PREVIEW_TEXT = 'The quick brown fox jumps over the lazy dog.';
let previewAudio = null;

$('btnPreview').addEventListener('click', () => {
  const voice = $('ttsVoice').value;
  if (previewAudio) {
    previewAudio.pause();
    previewAudio = null;
  }
  speechSynthesis.cancel();
  if (voice === 'local') {
    const u = new SpeechSynthesisUtterance(PREVIEW_TEXT);
    u.lang = 'en-US';
    speechSynthesis.speak(u);
    statusEl.textContent = '正在试听:本地浏览器语音';
    return;
  }
  statusEl.textContent = '合成中…';
  chrome.runtime.sendMessage({ type: 'tts', text: PREVIEW_TEXT, voice, rate: 0 }, (resp) => {
    if (chrome.runtime.lastError || !resp || !resp.ok) {
      statusEl.textContent = '合成失败:' + ((resp && resp.error) || '后台无响应');
      return;
    }
    previewAudio = new Audio(resp.dataUrl);
    previewAudio.play();
    statusEl.textContent = resp.fallback
      ? '⚠️ 该神经语音连接失败(网络原因),已用 Google 代读'
      : resp.engine === 'edge'
        ? '✅ 正在试听:Edge 神经语音'
        : '✅ 正在试听:Google 语音';
  });
});

$('btnStop').addEventListener('click', async () => {
  if (masterOff()) return;
  const tab = await getActiveTab();
  if (!tabSupported(tab)) {
    statusEl.textContent = '当前页面无可停止的任务';
    return;
  }
  const resp = await sendToTab(tab, { type: 'stop-all' });
  statusEl.textContent = resp
    ? (resp.wasBusy ? '⏹ 已停止朗读/翻译' : '当前没有进行中的任务')
    : '无法运行。若刚更新过插件,请刷新此网页后重试';
});

$('btnPdf').addEventListener('click', () => {
  chrome.tabs.create({ url: chrome.runtime.getURL('pdf.html') });
});

// ---------- 精读 / 泛读 一键预设 ----------
function applyPreset(name) {
  if (name === 'intensive') {
    $('autoHighlight').checked = true;
    $('awl').checked = true;
    $('t1').checked = false; $('t2').checked = true; $('t3').checked = true; $('t4').checked = true;
    $('bilingual').checked = true;
    $('displayMode').value = 'always';
  } else {
    $('autoHighlight').checked = true;
    $('awl').checked = true;
    $('t1').checked = false; $('t2').checked = false; $('t3').checked = false; $('t4').checked = true;
    $('bilingual').checked = true;
    $('displayMode').value = 'smart';
  }
  syncDisplayModeVisibility();
  saveSettings(); // content 侧 onChanged 即时生效(标亮档位/AWL)
  statusEl.textContent = name === 'intensive'
    ? '📖 精读:全难度标亮 + 直接显示译文'
    : '🏃 泛读:只标生僻词 + 智能翻译(i+1),练速度';
}
$('presetIntensive').addEventListener('click', () => applyPreset('intensive'));
$('presetExtensive').addEventListener('click', () => applyPreset('extensive'));

$('btnWpm').addEventListener('click', async () => {
  if (masterOff()) return;
  const tab = await getActiveTab();
  if (!tabSupported(tab)) {
    statusEl.textContent = '当前页面不支持测速';
    return;
  }
  const resp = await sendToTab(tab, { type: 'wpm-toggle' });
  statusEl.textContent = resp
    ? (resp.active ? '⏱ 计时开始,读完点页面上的计时条结束' : '⏱ 已结束并记录(见练习中心「统计」)')
    : '无法运行。若刚更新过插件,请刷新此网页后重试';
});

// ---------- AI 增强配置(存 storage.local,不同步) ----------
const LLM_PRESET_UI = {
  deepseek: { base: 'https://api.deepseek.com', model: 'deepseek-chat' },
  zhipu: { base: 'https://open.bigmodel.cn/api/paas/v4', model: 'glm-4-flash' }
};

chrome.storage.local.get(
  { llmProvider: 'deepseek', llmKey: '', llmBase: '', llmModel: '' },
  (cfg) => {
    $('llmProvider').value = cfg.llmProvider;
    $('llmKey').value = cfg.llmKey;
    $('llmBase').value = cfg.llmBase;
    $('llmModel').value = cfg.llmModel;
    syncLlmPlaceholders();
  }
);

function syncLlmPlaceholders() {
  const p = LLM_PRESET_UI[$('llmProvider').value];
  $('llmBase').placeholder = p ? `默认:${p.base}` : 'Base URL(必填)';
  $('llmModel').placeholder = p ? `默认:${p.model}` : '模型名(必填)';
}

function saveLlm() {
  chrome.storage.local.set({
    llmProvider: $('llmProvider').value,
    llmKey: $('llmKey').value.trim(),
    llmBase: $('llmBase').value.trim(),
    llmModel: $('llmModel').value.trim()
  });
}

for (const id of ['llmProvider', 'llmKey', 'llmBase', 'llmModel']) {
  $(id).addEventListener('change', () => {
    if (id === 'llmProvider') syncLlmPlaceholders();
    saveLlm();
  });
}

$('btnLlmTest').addEventListener('click', () => {
  saveLlm();
  if (!$('llmKey').value.trim()) {
    statusEl.textContent = '请先填入 API Key';
    return;
  }
  statusEl.textContent = '🤖 测试中…';
  chrome.runtime.sendMessage({ type: 'llm-test' }, (resp) => {
    if (chrome.runtime.lastError || !resp) {
      statusEl.textContent = '后台无响应';
      return;
    }
    statusEl.textContent = resp.ok
      ? '✅ AI 连接成功:' + resp.text.slice(0, 20)
      : '❌ ' + resp.error;
  });
});

$('btnDiag').addEventListener('click', async () => {
  if (masterOff()) return;
  const tab = await getActiveTab();
  const out = $('diagOut');
  if (!tabSupported(tab)) {
    statusEl.textContent = '当前页面不支持诊断';
    return;
  }
  statusEl.textContent = '诊断中…';
  const resp = await sendToTab(tab, { type: 'diagnose' });
  out.style.display = 'block';
  if (!resp || !resp.ok) {
    out.textContent = '内容脚本无响应(若刚更新过插件,请刷新此网页后重试)';
    statusEl.textContent = '';
    return;
  }
  const r = resp.report;
  out.textContent =
    `页面文本量: ${r.bodyTextLen}\n` +
    `标准块: ${r.standardBlocks} · 叶子div: ${r.leafDivBlocks} · 万能兜底: ${r.universalBlocks}\n` +
    `已收集文本: ${r.collectedTextLen} (${r.bodyTextLen ? Math.round((r.collectedTextLen / r.bodyTextLen) * 100) : 0}%)\n` +
    `已标亮词: ${r.highlighted} · 已注入译文: ${r.translated} · iframe数: ${r.iframes}\n` +
    `样本: ${(r.sample || []).join(' ⏐ ') || '(无)'}\n` +
    `——— 后台服务实测中… ———`;
  statusEl.textContent = '正在实测各服务连通性(约 10 秒)…';
  chrome.runtime.sendMessage({ type: 'diag-bg' }, (bg) => {
    const base = out.textContent.replace('——— 后台服务实测中… ———', '');
    if (chrome.runtime.lastError || !bg || !bg.ok) {
      out.textContent = base + '——— 后台自检失败 ———';
    } else {
      const b = bg.report;
      out.textContent =
        base +
        `——— 后台服务(${b.chrome}) ———\n` +
        `Edge神经语音: ${b.edge}\n` +
        `DNR改写规则: ${b.dnr}\n` +
        `DNR-WS命中: ${b.dnrWsHit}\n` +
        `微软域HTTPS: ${b.msHttps}\n` +
        `Google语音: ${b.googleTts}\n` +
        `Google翻译: ${b.googleTrans}\n` +
        `必应翻译: ${b.bingTrans}\n` +
        `📋 结论: ${b.conclusion}`;
    }
    statusEl.textContent = '诊断完成,把上面结果发给开发者即可定位问题';
  });
});

$('btnReset').addEventListener('click', async () => {
  const tab = await getActiveTab();
  if (!tab) return;
  await sendToTab(tab, { type: 'reset' });
  statusEl.textContent = '已还原';
});
