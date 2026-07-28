// 后台 Service Worker:负责调用翻译接口(避免内容脚本跨域限制)

const cache = new Map(); // key: `${tl}:${text}` -> translation
const MAX_CACHE = 2000;

// 翻译缓存持久化:SW 约 30 秒空闲即被回收,内存缓存会清空;
// 落盘后重访同页不再重新翻译,大幅减少请求量(=减少 429 限流)
const cacheLoaded = (async () => {
  try {
    const res = await chrome.storage.local.get({ transCache: null });
    if (Array.isArray(res.transCache)) {
      for (const [k, v] of res.transCache) cache.set(k, v);
    }
  } catch {}
})();

let cacheSaveTimer = null;
function scheduleCacheSave() {
  if (cacheSaveTimer) return;
  cacheSaveTimer = setTimeout(() => {
    cacheSaveTimer = null;
    try {
      chrome.storage.local.set({ transCache: [...cache.entries()].slice(-1500) });
    } catch {}
  }, 3000);
}

function setCache(key, val) {
  if (cache.size >= MAX_CACHE) cache.delete(cache.keys().next().value);
  cache.set(key, val);
  scheduleCacheSave();
}

// ---------- 总开关:内容脚本动态注册(关闭时新页面零注入,真正省内存) ----------

const CONTENT_JS = ['subtitle.js', 'content.js']; // vocab.js 由 content.js 按需动态加载(省每帧内存)

async function applyEnabledState(enabled) {
  try {
    const existing = await chrome.scripting.getRegisteredContentScripts({
      ids: ['bitrans-main']
    }).catch(() => []);
    if (enabled) {
      if (!existing.length) {
        await chrome.scripting.registerContentScripts([
          {
            id: 'bitrans-main',
            matches: ['<all_urls>'],
            allFrames: true,
            js: CONTENT_JS,
            css: ['content.css'],
            runAt: 'document_idle',
            persistAcrossSessions: true
          }
        ]);
      }
      updateBadge();
      // 唤醒已休眠的旧页面
      const tabs = await chrome.tabs.query({});
      for (const t of tabs) {
        if (t.id != null) chrome.tabs.sendMessage(t.id, { type: 'ext-enable' }).catch(() => {});
      }
    } else {
      if (existing.length) {
        await chrome.scripting.unregisterContentScripts({ ids: ['bitrans-main'] });
      }
      chrome.action.setBadgeText({ text: 'off' });
      chrome.action.setBadgeBackgroundColor({ color: '#9e9e9e' });
      // 已注入页面:停止活动、清除标亮译文、断开观察者(彻底释放需刷新页面)
      const tabs = await chrome.tabs.query({});
      for (const t of tabs) {
        if (t.id != null) chrome.tabs.sendMessage(t.id, { type: 'ext-disable' }).catch(() => {});
      }
    }
  } catch (e) {}
}

// SW 每次启动都校准注册状态
(async () => {
  const { extEnabled } = await chrome.storage.local.get({ extEnabled: true });
  applyEnabledState(extEnabled);
})();

chrome.runtime.onInstalled.addListener(async () => {
  const { extEnabled } = await chrome.storage.local.get({ extEnabled: true });
  applyEnabledState(extEnabled);
});

async function googleTranslate(text, tl) {
  const url =
    'https://translate.googleapis.com/translate_a/single' +
    `?client=gtx&sl=auto&tl=${encodeURIComponent(tl)}&dt=t`;

  const resp = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8' },
    body: 'q=' + encodeURIComponent(text)
  });
  if (!resp.ok) throw new Error('HTTP ' + resp.status);

  const data = await resp.json(); // 限流时被重定向到验证页,这里解析失败即抛错
  // data[0] 是分段数组,每段 [译文, 原文, ...]
  return (data[0] || []).map((seg) => (seg && seg[0]) || '').join('');
}

// 必应翻译(Edge 浏览器同款免费接口):国内可直连,作为 Google 的备用通道
let bingToken = null;
let bingTokenAt = 0;
const BING_LANG = { 'zh-CN': 'zh-Hans', 'zh-TW': 'zh-Hant' };

async function bingAuth() {
  if (bingToken && Date.now() - bingTokenAt < 8 * 60 * 1000) return bingToken;
  const r = await fetch('https://edge.microsoft.com/translate/auth');
  if (!r.ok) throw new Error('bing auth HTTP ' + r.status);
  bingToken = await r.text();
  bingTokenAt = Date.now();
  return bingToken;
}

async function bingTranslate(text, tl) {
  const token = await bingAuth();
  const to = BING_LANG[tl] || tl;
  const r = await fetch(
    `https://api-edge.cognitive.microsofttranslator.com/translate?api-version=3.0&to=${encodeURIComponent(to)}`,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer ' + token
      },
      body: JSON.stringify([{ Text: text }])
    }
  );
  if (!r.ok) throw new Error('bing HTTP ' + r.status);
  const data = await r.json();
  return data[0].translations[0].text;
}

let googleDownUntil = 0; // Google 失败后的冷却期,期间直接走必应,不反复撞限流

// Edge 神经语音长期冷却:连续失败 3 次后 7 天内不再尝试(避免每句白等超时),
// 诊断按钮始终真实探测,一旦成功自动解除冷却
let edgeDownUntil = 0;
let edgeFails = 0;
const edgeStateLoaded = (async () => {
  try {
    const d = await chrome.storage.local.get({ edgeDownUntil: 0, edgeFails: 0 });
    edgeDownUntil = d.edgeDownUntil;
    edgeFails = d.edgeFails;
  } catch {}
})();

function recordEdgeResult(ok) {
  if (ok) {
    edgeFails = 0;
    edgeDownUntil = 0;
  } else {
    edgeFails++;
    if (edgeFails >= 3) edgeDownUntil = Date.now() + 7 * 24 * 3600 * 1000;
  }
  try {
    chrome.storage.local.set({ edgeFails, edgeDownUntil });
  } catch {}
}

async function translateText(text, tl) {
  await cacheLoaded;
  const key = `${tl}:${text}`;
  if (cache.has(key)) return cache.get(key);

  let translated = null;
  if (Date.now() > googleDownUntil) {
    try {
      translated = await googleTranslate(text, tl);
    } catch (e) {
      googleDownUntil = Date.now() + 5 * 60 * 1000;
    }
  }
  if (translated == null || translated === '') {
    translated = await bingTranslate(text, tl); // 双双失败才会抛错到调用方
  }

  setCache(key, translated);
  return translated;
}

// ---------- 批量翻译(多段一次请求,请求数约降 10 倍) ----------

async function googleTranslateMulti(texts, tl) {
  const url =
    'https://translate.googleapis.com/translate_a/t?client=dict-chrome-ex&sl=auto' +
    `&tl=${encodeURIComponent(tl)}`;
  const resp = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8' },
    body: texts.map((t) => 'q=' + encodeURIComponent(t)).join('&')
  });
  if (!resp.ok) throw new Error('HTTP ' + resp.status);
  const data = await resp.json();
  // 多条: [["译","en"],...];单条可能直接是 ["译","en"]
  if (texts.length === 1) {
    if (Array.isArray(data) && typeof data[0] === 'string') return [data[0]];
    if (Array.isArray(data) && Array.isArray(data[0])) return [data[0][0]];
    throw new Error('响应格式异常');
  }
  if (!Array.isArray(data) || data.length !== texts.length) throw new Error('响应条数不符');
  return data.map((item) => (Array.isArray(item) ? item[0] : String(item)));
}

async function bingTranslateMulti(texts, tl) {
  const token = await bingAuth();
  const to = BING_LANG[tl] || tl;
  const r = await fetch(
    `https://api-edge.cognitive.microsofttranslator.com/translate?api-version=3.0&to=${encodeURIComponent(to)}`,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer ' + token
      },
      body: JSON.stringify(texts.map((t) => ({ Text: t })))
    }
  );
  if (!r.ok) throw new Error('bing HTTP ' + r.status);
  const data = await r.json();
  return data.map((item) => item.translations[0].text);
}

async function translateBatch(texts, tl) {
  await cacheLoaded;
  const results = new Array(texts.length).fill(null);
  const misses = [];
  texts.forEach((t, i) => {
    const key = `${tl}:${t}`;
    if (cache.has(key)) results[i] = cache.get(key);
    else misses.push(i);
  });
  if (!misses.length) return results;

  const missTexts = misses.map((i) => texts[i]);
  let translated = null;
  if (Date.now() > googleDownUntil) {
    try {
      translated = await googleTranslateMulti(missTexts, tl);
    } catch (e) {
      googleDownUntil = Date.now() + 5 * 60 * 1000;
    }
  }
  if (!translated) translated = await bingTranslateMulti(missTexts, tl);

  translated.forEach((v, j) => {
    const i = misses[j];
    results[i] = v;
    setCache(`${tl}:${texts[i]}`, v);
  });
  return results;
}

// ---------- 离线词典(ECDICT 裁剪版:约3万词,音标+释义+考纲标签) ----------

let dictData = null;
let dictLoading = null;

function loadDict() {
  if (dictData) return Promise.resolve(dictData);
  if (!dictLoading) {
    dictLoading = fetch(chrome.runtime.getURL('dict.json'))
      .then((r) => r.json())
      .then((d) => {
        dictData = d;
        return d;
      })
      .catch((e) => {
        dictLoading = null;
        throw e;
      });
  }
  return dictLoading;
}

// 与 content.js 相同的简单词形还原规则
function dictLemmaCandidates(w) {
  const out = [];
  if (w.endsWith('ies') && w.length > 4) out.push(w.slice(0, -3) + 'y');
  if (w.endsWith('es') && w.length > 3) out.push(w.slice(0, -2));
  if (w.endsWith('s') && w.length > 3) out.push(w.slice(0, -1));
  if (w.endsWith('ing') && w.length > 5) {
    out.push(w.slice(0, -3), w.slice(0, -3) + 'e');
    if (w[w.length - 4] === w[w.length - 5]) out.push(w.slice(0, -4));
  }
  if (w.endsWith('ed') && w.length > 4) {
    out.push(w.slice(0, -2), w.slice(0, -1));
    if (w[w.length - 3] === w[w.length - 4]) out.push(w.slice(0, -3));
  }
  if (w.endsWith('ly') && w.length > 4) out.push(w.slice(0, -2));
  return out;
}

async function dictLookup(word) {
  const d = await loadDict();
  const w = String(word || '').toLowerCase();
  const hit = (x) => {
    const e = d[x];
    return e ? { word: x, ph: e[0], tr: e[1], tag: e[2] } : null;
  };
  let e = hit(w);
  if (e) return e;
  for (const c of dictLemmaCandidates(w)) {
    e = hit(c);
    if (e) return e;
  }
  return null;
}

// ---------- 可选 AI 增强(DeepSeek/智谱等 OpenAI 兼容接口,用户自备 Key) ----------

const LLM_PRESETS = {
  deepseek: { base: 'https://api.deepseek.com', model: 'deepseek-chat' },
  zhipu: { base: 'https://open.bigmodel.cn/api/paas/v4', model: 'glm-4-flash' }
};

async function llmConfig() {
  const d = await chrome.storage.local.get({
    llmProvider: 'deepseek',
    llmKey: '',
    llmBase: '',
    llmModel: ''
  });
  const preset = LLM_PRESETS[d.llmProvider] || {};
  return {
    key: (d.llmKey || '').trim(),
    base: ((d.llmBase || '').trim() || preset.base || '').replace(/\/+$/, ''),
    model: (d.llmModel || '').trim() || preset.model || ''
  };
}

async function llmChat(messages, maxTokens) {
  const cfg = await llmConfig();
  if (!cfg.key) throw new Error('NO_KEY');
  if (!cfg.base || !cfg.model) throw new Error('AI 配置不完整(缺 Base URL 或模型名)');
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), 40000);
  try {
    const r = await fetch(cfg.base + '/chat/completions', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer ' + cfg.key
      },
      body: JSON.stringify({
        model: cfg.model,
        messages,
        temperature: 0.3,
        max_tokens: maxTokens || 900
      }),
      signal: ac.signal
    });
    if (!r.ok) {
      const body = await r.text().catch(() => '');
      throw new Error(`HTTP ${r.status}${body ? ': ' + body.slice(0, 120) : ''}`);
    }
    const data = await r.json();
    const text =
      data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content;
    if (!text) throw new Error('AI 响应为空');
    return text.trim();
  } catch (e) {
    if (e && e.name === 'AbortError') throw new Error('AI 请求超时(40秒)');
    throw e;
  } finally {
    clearTimeout(timer);
  }
}

// ---------- Edge 神经网络语音合成(TTS) ----------

const TRUSTED_TOKEN = '6A5AA1D4EAFF4E9FB37E23D68491D6F4';
const EDGE_VERSION = '143.0.3650.75'; // 需与 Edge 现行版本大致同步,过旧会被 403
const EDGE_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) ' +
  'Chrome/143.0.0.0 Safari/537.36 Edg/143.0.0.0';
// 服务端校验 Origin 白名单,须伪装成 Edge 官方"大声朗读"扩展
const READALOUD_ORIGIN = 'chrome-extension://jdiccldimpdaibmpdkjnbmckianbfold';
const ttsCache = new Map(); // key -> dataUrl
const MAX_TTS_CACHE = 40;

// WebSocket 握手头无法在 JS 里直接设置,用 DNR 改写 Origin / UA
// 保存 Promise:SW 冷启动后第一次 Edge 合成须等规则生效,否则握手带错误 Origin 被 403
const dnrReady = chrome.declarativeNetRequest.updateSessionRules({
  removeRuleIds: [1, 2],
  addRules: [
    {
      id: 1,
      priority: 1,
      condition: {
        requestDomains: ['speech.platform.bing.com'],
        resourceTypes: ['websocket']
      },
      action: {
        type: 'modifyHeaders',
        requestHeaders: [
          { header: 'Origin', operation: 'set', value: READALOUD_ORIGIN },
          { header: 'User-Agent', operation: 'set', value: EDGE_UA }
        ]
      }
    }
  ]
});

// DNR 规则命中记录:onRuleMatchedDebug 仅未打包扩展可用(开发者模式安装正好满足)
// 这是"改写是否真的应用到了 WebSocket 握手"的决定性证据
let dnrHits = [];
try {
  if (chrome.declarativeNetRequest.onRuleMatchedDebug) {
    chrome.declarativeNetRequest.onRuleMatchedDebug.addListener((info) => {
      dnrHits.push({
        rule: info.rule.ruleId,
        type: info.request.type,
        at: Date.now()
      });
      if (dnrHits.length > 30) dnrHits = dnrHits.slice(-30);
    });
  }
} catch {}

function fetchTimeout(url, ms) {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), ms);
  return fetch(url, { signal: ac.signal }).finally(() => clearTimeout(timer));
}

// Edge 接口要求的时间签名:Windows 文件时间(1601 起,100ns)按 300 秒取整
async function secMsGec() {
  let ticks = BigInt(Math.floor(Date.now() / 1000) + 11644473600);
  ticks -= ticks % 300n;
  const str = (ticks * 10000000n).toString() + TRUSTED_TOKEN;
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(str));
  return [...new Uint8Array(buf)]
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('')
    .toUpperCase();
}

const uuid = () => crypto.randomUUID().replace(/-/g, '');

const xmlEscape = (s) =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
   .replace(/"/g, '&quot;').replace(/'/g, '&apos;');

function edgeSynthesize(text, voice, ratePct) {
  return new Promise((resolve, reject) => {
    Promise.all([secMsGec(), dnrReady.catch(() => {})]).then(([gec]) => {
      const url =
        'wss://speech.platform.bing.com/consumer/speech/synthesize/readaloud/edge/v1' +
        `?TrustedClientToken=${TRUSTED_TOKEN}&Sec-MS-GEC=${gec}` +
        `&Sec-MS-GEC-Version=1-${EDGE_VERSION}&ConnectionId=${uuid()}`;
      const ws = new WebSocket(url);
      ws.binaryType = 'arraybuffer';
      const chunks = [];
      const marks = []; // 逐词时间戳 {t,d,w}(秒),供实时字幕
      const timer = setTimeout(() => {
        try { ws.close(); } catch {}
        reject(new Error('TTS 超时'));
      }, 7000); // 超时短一点,失败快速回退到 Google

      ws.onopen = () => {
        const ts = new Date().toString();
        ws.send(
          `X-Timestamp:${ts}\r\nContent-Type:application/json; charset=utf-8\r\nPath:speech.config\r\n\r\n` +
          '{"context":{"synthesis":{"audio":{"metadataoptions":' +
          '{"sentenceBoundaryEnabled":"false","wordBoundaryEnabled":"true"},' +
          '"outputFormat":"audio-24khz-48kbitrate-mono-mp3"}}}}'
        );
        const rateStr = (ratePct >= 0 ? '+' : '') + ratePct + '%';
        const ssml =
          `<speak version='1.0' xmlns='http://www.w3.org/2001/10/synthesis' xml:lang='en-US'>` +
          `<voice name='${voice}'><prosody pitch='+0Hz' rate='${rateStr}' volume='+0%'>` +
          xmlEscape(text) +
          `</prosody></voice></speak>`;
        ws.send(
          `X-RequestId:${uuid()}\r\nContent-Type:application/ssml+xml\r\nX-Timestamp:${ts}\r\nPath:ssml\r\n\r\n${ssml}`
        );
      };

      ws.onmessage = (ev) => {
        if (typeof ev.data === 'string') {
          if (ev.data.includes('Path:audio.metadata')) {
            try {
              const json = ev.data.slice(ev.data.indexOf('\r\n\r\n') + 4);
              for (const m of JSON.parse(json).Metadata || []) {
                if (m.Type === 'WordBoundary') {
                  marks.push({
                    t: m.Data.Offset / 1e7,
                    d: m.Data.Duration / 1e7,
                    w: m.Data.text.Text
                  });
                }
              }
            } catch {}
          }
          if (ev.data.includes('Path:turn.end')) {
            clearTimeout(timer);
            ws.close();
            if (!chunks.length) reject(new Error('无音频数据'));
            else resolve({ chunks, marks });
          }
        } else {
          const view = new DataView(ev.data);
          const headerLen = view.getUint16(0);
          const header = new TextDecoder().decode(ev.data.slice(2, 2 + headerLen));
          if (header.includes('Path:audio')) {
            chunks.push(new Uint8Array(ev.data.slice(2 + headerLen)));
          }
        }
      };

      let wsErrored = false;
      ws.onerror = () => {
        wsErrored = true;
      };
      // onerror 后必触发 onclose;在这里带上关闭码,403 拒绝通常表现为 1006
      ws.onclose = (ev) => {
        clearTimeout(timer);
        reject(
          new Error(
            `Edge WS 关闭 code=${ev.code}` + (wsErrored ? '(握手被拒,多为 Origin 校验或网络代理问题)' : '')
          )
        );
      };
    }, reject);
  });
}

// ---------- Google 翻译 TTS(稳定回退:简单 GET,无需签名/改头) ----------

// 按 ≤200 字符在词边界切分(Google TTS 单次长度限制)
function splitForGoogle(text, max = 200) {
  const parts = [];
  let rest = text.trim();
  while (rest.length > max) {
    let cut = rest.lastIndexOf(' ', max);
    if (cut < max * 0.5) cut = max; // 没有合适空格就硬切
    parts.push(rest.slice(0, cut));
    rest = rest.slice(cut).trim();
  }
  if (rest) parts.push(rest);
  return parts;
}

async function googleSynthesize(text, langTag, ratePct) {
  const tl = langTag || 'en-US';
  // ratePct<0 时放慢(0.24–1.0);正常语速不加该参数
  const speed = ratePct < 0 ? Math.max(0.24, Math.min(1, 1 + ratePct / 100)) : null;
  const speedParam = speed ? `&ttsspeed=${speed.toFixed(2)}` : '';
  const parts = splitForGoogle(text);
  const chunks = [];
  for (let i = 0; i < parts.length; i++) {
    const url =
      'https://translate.google.com/translate_tts?ie=UTF-8&client=tw-ob' +
      `&tl=${encodeURIComponent(tl)}&total=${parts.length}&idx=${i}` +
      `&textlen=${parts[i].length}${speedParam}&q=${encodeURIComponent(parts[i])}`;
    const resp = await fetch(url, { headers: { Referer: 'https://translate.google.com/' } });
    if (!resp.ok) throw new Error('Google TTS HTTP ' + resp.status);
    chunks.push(new Uint8Array(await resp.arrayBuffer()));
  }
  return chunks;
}

function chunksToDataUrl(chunks) {
  let bin = '';
  for (const chunk of chunks) {
    for (let i = 0; i < chunk.length; i += 8192) {
      bin += String.fromCharCode(...chunk.subarray(i, i + 8192));
    }
  }
  return 'data:audio/mp3;base64,' + btoa(bin);
}

// voice 约定:'g:en-US' / 'g:en-GB' => Google;其余 => Edge 神经语音(失败自动回退 Google)
// 返回 {dataUrl, marks}:marks 为逐词时间戳(Edge 才有,Google 为 null,由前端估算)
async function ttsToDataUrl(text, voice, ratePct) {
  const v = voice || 'g:en-US';
  const key = `${v}|${ratePct}|${text}`;
  if (ttsCache.has(key)) return ttsCache.get(key);

  let chunks;
  let marks = null;
  let engine = 'google';
  let fallback = false; // 用户选了神经语音但连不上,回退到了 Google
  if (v.startsWith('g:')) {
    chunks = await googleSynthesize(text, v.slice(2), ratePct);
  } else {
    await edgeStateLoaded;
    if (Date.now() < edgeDownUntil) {
      // 冷却期:环境已确认连不上 Edge,不再白等超时,直接 Google
      const langTag = /en-GB/i.test(v) ? 'en-GB' : 'en-US';
      chunks = await googleSynthesize(text, langTag, ratePct);
      fallback = true;
    } else {
      // 先试 Edge 神经语音,任何失败都回退到 Google(自然音),而非本地机械音
      try {
        const r = await edgeSynthesize(text, v, ratePct);
        chunks = r.chunks;
        marks = r.marks && r.marks.length ? r.marks : null;
        engine = 'edge';
        recordEdgeResult(true);
      } catch (e) {
        recordEdgeResult(false);
        const langTag = /en-GB/i.test(v) ? 'en-GB' : 'en-US';
        chunks = await googleSynthesize(text, langTag, ratePct);
        fallback = true;
      }
    }
  }

  const result = { dataUrl: chunksToDataUrl(chunks), marks, engine, fallback };
  if (ttsCache.size >= MAX_TTS_CACHE) {
    ttsCache.delete(ttsCache.keys().next().value);
  }
  ttsCache.set(key, result);
  return result;
}

// ---------- 离屏音频播放(规避网页 CSP 与自动播放限制) ----------

let ttsTabId = null; // 最新朗读请求(含合成中)的来源标签页——归属校验用
// requestId 以启动时刻打底:Service Worker 闲置回收后重启,编号必须仍比上一轮大,
// 否则内容脚本 endedEarly 补漏集合里的陈旧编号会与新请求撞车、误结算
let ttsReqId = Date.now();
let activeReqId = null; // 当前正在离屏播放的 requestId
let activeTab = null; // 正在播放的音频归属标签页(事件转发/抢占补发的目标)
let pausedAtReq = null; // 暂停指令落地时的请求代际:决定随后开播的音频要不要保持暂停

// 归属标签页关闭:停掉孤儿音频并清空归属,免得死 tab 的 id 一直拦别页的停止指令
chrome.tabs.onRemoved.addListener((closedId) => {
  if (closedId === activeTab || closedId === ttsTabId) {
    activeReqId = null;
    activeTab = null;
    if (closedId === ttsTabId) ttsTabId = null;
    pausedAtReq = null;
    ttsReqId++; // 该页合成在途的请求一并作废
    chrome.runtime.sendMessage({ type: 'offscreen-stop' }).catch(() => {});
  }
});

async function ensureOffscreen() {
  if (chrome.offscreen.hasDocument && (await chrome.offscreen.hasDocument())) return;
  try {
    await chrome.offscreen.createDocument({
      url: 'offscreen.html',
      reasons: ['AUDIO_PLAYBACK'],
      justification: '在扩展上下文中播放朗读音频,规避网页 CSP 与自动播放限制'
    });
  } catch (e) {
    if (!String(e).includes('offscreen')) throw e; // 已存在则忽略
  }
}

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg.type === 'translate') {
    translateText(msg.text, msg.tl || 'zh-CN')
      .then((result) => sendResponse({ ok: true, result }))
      .catch((err) => sendResponse({ ok: false, error: String(err) }));
    return true; // 异步响应
  }
  if (msg.type === 'set-enabled') {
    chrome.storage.local.set({ extEnabled: !!msg.enabled });
    applyEnabledState(!!msg.enabled).then(() => sendResponse({ ok: true }));
    return true;
  }
  if (msg.type === 'dict-lookup') {
    dictLookup(msg.word)
      .then((entry) => sendResponse({ ok: true, entry }))
      .catch((err) => sendResponse({ ok: false, error: String(err) }));
    return true;
  }
  if (msg.type === 'llm-analyze') {
    llmChat(
      [
        {
          role: 'system',
          content:
            '你是英语语法讲解老师,面向备考雅思的中国学习者。对用户给出的英文句子:1)给出自然流畅的中文翻译;2)拆解句子主干与各从句/短语成分(标注成分类型);3)指出1-3个值得积累的词组或搭配。用简洁中文分行输出,不用markdown标题和星号。'
        },
        { role: 'user', content: String(msg.text || '').slice(0, 1500) }
      ],
      900
    )
      .then((text) => sendResponse({ ok: true, text }))
      .catch((err) => sendResponse({ ok: false, error: String((err && err.message) || err) }));
    return true;
  }
  if (msg.type === 'llm-review') {
    llmChat(
      [
        {
          role: 'system',
          content:
            '你是雅思写作老师。学生看中文句子后凭记忆写出英文(回译练习)。请:1)指出学生英文的语法或用词错误(若有);2)对比参考原句点评差距;3)给一个更地道的表达。简洁中文分行输出,不用markdown。'
        },
        {
          role: 'user',
          content: `中文:${msg.chinese}\n学生英文:${msg.english}\n参考原句:${msg.reference}`.slice(0, 2000)
        }
      ],
      700
    )
      .then((text) => sendResponse({ ok: true, text }))
      .catch((err) => sendResponse({ ok: false, error: String((err && err.message) || err) }));
    return true;
  }
  if (msg.type === 'llm-example') {
    llmChat(
      [
        {
          role: 'system',
          content:
            '为备考雅思的学习者用指定单词造 2 个学术风格例句。输出恰好两行,每行格式:英文例句 —— 中文翻译。不要编号、不要多余说明。'
        },
        { role: 'user', content: `单词:${msg.word}(释义:${msg.meaning || ''})`.slice(0, 300) }
      ],
      400
    )
      .then((text) => sendResponse({ ok: true, text }))
      .catch((err) => sendResponse({ ok: false, error: String((err && err.message) || err) }));
    return true;
  }
  if (msg.type === 'llm-part2') {
    llmChat(
      [
        {
          role: 'system',
          content:
            '你是雅思口语考官。考生完成了 Part 2 独白,给你题目和语音转写(转写可能有识别误差,评价时聚焦内容与表达)。请:1)按流利度与连贯、词汇资源、语法多样性三项各给一句点评;2)给出估算分数区间(如 5.5-6.0);3)给 3 条最有用的具体改进建议(含可替换的更高级表达)。简洁中文分行,不用 markdown。'
        },
        {
          role: 'user',
          content: `题目:${msg.topic}\n转写:${msg.transcript}`.slice(0, 3000)
        }
      ],
      800
    )
      .then((text) => sendResponse({ ok: true, text }))
      .catch((err) => sendResponse({ ok: false, error: String((err && err.message) || err) }));
    return true;
  }
  if (msg.type === 'llm-test') {
    llmChat([{ role: 'user', content: '请回复:连接成功' }], 20)
      .then((text) => sendResponse({ ok: true, text }))
      .catch((err) => sendResponse({ ok: false, error: String((err && err.message) || err) }));
    return true;
  }
  if (msg.type === 'translate-batch') {
    translateBatch(msg.texts || [], msg.tl || 'zh-CN')
      .then((results) => sendResponse({ ok: true, results }))
      .catch((err) => sendResponse({ ok: false, error: String(err) }));
    return true;
  }
  if (msg.type === 'tts') {
    ttsToDataUrl(msg.text, msg.voice || 'g:en-US', msg.rate || 0)
      .then((r) =>
        sendResponse({
          ok: true,
          dataUrl: r.dataUrl,
          marks: r.marks,
          engine: r.engine,
          fallback: r.fallback
        })
      )
      .catch((err) => sendResponse({ ok: false, error: String(err) }));
    return true;
  }
  // 内容脚本朗读:合成 → 离屏播放,逐词事件经 offscreen-event 转发回标签页
  if (msg.type === 'tts-play') {
    const tabId = typeof (_sender.tab && _sender.tab.id) === 'number' ? _sender.tab.id : null;
    // 请求时即分配编号并转移归属:合成期间(可长达数秒)发来的暂停/停止要能对上归属校验
    const myReq = ++ttsReqId;
    ttsTabId = tabId;
    (async () => {
      try {
        const r = await ttsToDataUrl(msg.text, msg.voice || 'g:en-US', msg.rate || 0);
        await ensureOffscreen();
        // 代际检查:合成期间又来了更新的播放请求(命中缓存的会先合成完)或收到了停止,
        // 本次已过期——绝不能再去抢播,否则慢合成完成后会掐掉正在播的新音频
        if (myReq !== ttsReqId) {
          sendResponse({ ok: false, superseded: true });
          return;
        }
        // 抢占旧播放:先给旧来源补发一个 ended,让它的 speakDone 立即结算,
        // 否则被抢占的整页连读会干等 sleepMs(90000) 超时才推进(卡约 90 秒/段)
        if (activeReqId != null && activeTab != null) {
          chrome.tabs
            .sendMessage(activeTab, { type: 'tts-event', event: 'ended', requestId: activeReqId })
            .catch(() => {});
        }
        activeReqId = myReq;
        activeTab = tabId;
        const resp = await chrome.runtime.sendMessage({
          type: 'offscreen-play',
          dataUrl: r.dataUrl,
          marks: r.marks,
          text: msg.text,
          requestId: myReq,
          // 暂停只有发生在本次请求注册之后才算数(同页"暂停恰逢下一段合成中"的场景);
          // 更早的暂停属于上一轮播放的残留,一律清零,防止把新播放无声按死
          keepPaused: pausedAtReq != null && pausedAtReq >= myReq
        });
        if (resp && resp.ok) {
          sendResponse({ ok: true, requestId: myReq, engine: r.engine, fallback: r.fallback });
        } else {
          sendResponse({ ok: false, error: (resp && resp.error) || '离屏播放失败' });
        }
      } catch (err) {
        sendResponse({ ok: false, error: String(err) });
      }
    })();
    return true;
  }
  // 暂停/恢复/停止只认音频归属标签页:别的标签页(各自的朗读条/悬停发音)不能隔空操控;
  // force(用户按"一键停止")例外——全局停,并让音频归属页的读循环也停下。
  // 后台不知道归属时(SW 刚被回收重启)放行:无人可保护就别拦,拦了会把恢复/清理全卡死
  if (msg.type === 'tts-pause' || msg.type === 'tts-resume' || msg.type === 'tts-stop') {
    const tabId = _sender.tab && _sender.tab.id;
    const owner =
      tabId == null ||
      (ttsTabId == null && activeTab == null) ||
      tabId === ttsTabId ||
      tabId === activeTab;
    if (!owner && !msg.force) {
      sendResponse({ ok: true, ignored: true });
      return;
    }
    if (msg.type === 'tts-pause') pausedAtReq = ttsReqId;
    if (msg.type === 'tts-resume') pausedAtReq = null;
    if (msg.type === 'tts-stop') {
      const prevActiveTab = activeTab;
      const prevOwnerTab = ttsTabId;
      activeReqId = null;
      activeTab = null;
      pausedAtReq = null;
      ttsReqId++; // 作废合成在途的请求:停止时正在合成的那段不得落地开播
      // 跨页强制停止:音频归属页(在播或合成中)的读循环还在跑,不通知它的话下一段又会开播
      const target = prevActiveTab != null ? prevActiveTab : prevOwnerTab;
      if (msg.force && target != null && target !== tabId) {
        chrome.tabs.sendMessage(target, { type: 'stop-all' }).catch(() => {});
      }
    }
    const fwd =
      msg.type === 'tts-pause' ? 'offscreen-pause' : msg.type === 'tts-resume' ? 'offscreen-resume' : 'offscreen-stop';
    chrome.runtime.sendMessage({ type: fwd }).catch(() => {});
    sendResponse({ ok: true });
    return;
  }
  // 帧间协调:iframe 里点「从这里朗读」前,先让本页所有其他帧停下(nonce 让发起帧跳过自己)
  if (msg.type === 'stop-other-frames') {
    const tabId = _sender.tab && _sender.tab.id;
    if (tabId == null) {
      sendResponse({ ok: false });
      return;
    }
    chrome.tabs.sendMessage(tabId, { type: 'stop-reading', nonce: msg.nonce }, () => {
      void chrome.runtime.lastError; // 各帧不必响应
      sendResponse({ ok: true });
    });
    return true;
  }
  if (msg.type === 'offscreen-event') {
    // 事件路由到"正在播的音频"归属页,而非"最新请求"页——两者在合成窗口期可能不同
    const target = activeTab != null ? activeTab : ttsTabId;
    if (msg.event !== 'word' && msg.requestId === activeReqId) {
      activeReqId = null; // 本次播放已结束/出错
      activeTab = null;
    }
    if (target != null) {
      chrome.tabs
        .sendMessage(target, {
          type: 'tts-event',
          event: msg.event,
          word: msg.word,
          requestId: msg.requestId
        })
        .catch(() => {});
    }
    return;
  }

  // 后台自检:实测各服务连通性,供弹窗诊断展示
  if (msg.type === 'diag-bg') {
    (async () => {
      const report = {
        chrome: (navigator.userAgent.match(/Chrome\/[\d.]+/) || ['?'])[0]
      };
      try {
        const rules = await chrome.declarativeNetRequest.getSessionRules();
        report.dnr = rules.some((r) => r.id === 1) ? '已注册' : `未注册(共${rules.length}条)`;
      } catch (e) {
        report.dnr = '查询失败: ' + String(e);
      }
      // 微软语音域普通 HTTPS 可达性(与 WSS 结果对照,区分代理拦截层)
      try {
        const gec = await secMsGec();
        const r = await fetchTimeout(
          'https://speech.platform.bing.com/consumer/speech/synthesize/readaloud/voices/list' +
            `?trustedclienttoken=${TRUSTED_TOKEN}&Sec-MS-GEC=${gec}&Sec-MS-GEC-Version=1-${EDGE_VERSION}`,
          8000
        );
        report.msHttps = r.ok ? `✅ 通 (HTTP ${r.status})` : `❌ HTTP ${r.status}`;
      } catch (e) {
        report.msHttps = '❌ ' + String((e && e.message) || e);
      }
      const hitsBefore = dnrHits.length;
      try {
        const t0 = Date.now();
        await edgeSynthesize('Hello there.', 'en-US-AriaNeural', 0);
        report.edge = `✅ 通 (${Date.now() - t0}ms)`;
        recordEdgeResult(true); // 环境恢复则解除冷却
      } catch (e) {
        report.edge = '❌ ' + String((e && e.message) || e);
      }
      // 决定性证据:本次 WS 握手是否命中了改写规则
      if (!chrome.declarativeNetRequest.onRuleMatchedDebug) {
        report.dnrWsHit = '不可用(需 declarativeNetRequestFeedback 权限 + 开发者模式)';
      } else {
        const wsHit = dnrHits
          .slice(hitsBefore)
          .find((h) => h.rule === 1 && h.type === 'websocket');
        report.dnrWsHit = wsHit
          ? '✅ WS 握手已命中改写规则'
          : '❌ WS 握手未命中改写规则';
      }
      // 自动结论:把所有信号翻译成下一步行动
      if (report.edge.startsWith('✅')) {
        report.conclusion = '🎉 Edge 神经语音已可用,去弹窗试听 Aria/Ava';
      } else if (report.dnrWsHit.startsWith('❌')) {
        report.conclusion =
          '你的 Chrome 未把头改写应用到 WebSocket(浏览器行为差异,插件侧无法绕过)。建议:声音就用 Google 美音,或下载 macOS 增强语音(系统设置→辅助功能→朗读内容)后选"本地"';
      } else if (report.dnrWsHit.startsWith('✅') && report.msHttps.startsWith('✅')) {
        report.conclusion =
          '改写已命中 WS 握手、HTTPS 也通,仍被拒 ⇒ 结论落在代理/网络层:代理出口 IP 被微软语音端点限制,或代理未正确转发 WebSocket。行动(二选一):①把代理彻底关闭(TUN/增强模式也要关)后重测;②代理规则加一行 DOMAIN-SUFFIX,speech.platform.bing.com,DIRECT 并重载配置后重测。若两者都试过仍 1006,则微软在封代理段 IP,建议放弃 Edge 语音,用 Google 美音/macOS 增强语音';
      } else if (report.msHttps.startsWith('✅')) {
        report.conclusion =
          '改写已生效、HTTPS 也通,但 WSS 被拒——几乎可确定是代理层:代理出口 IP 被微软限制或代理不支持 WSS。行动:①把代理整个关掉再点一次诊断对比;②或在代理规则中把 speech.platform.bing.com 设为直连(DIRECT)';
      } else {
        report.conclusion =
          '到微软语音域的 HTTPS 也不通,网络层整体不可达。行动:检查代理/防火墙对 speech.platform.bing.com 的拦截,关代理重测';
      }
      try {
        await googleSynthesize('Hello.', 'en-US', 0);
        report.googleTts = '✅ 通';
      } catch (e) {
        report.googleTts = '❌ ' + String((e && e.message) || e);
      }
      try {
        await bingTranslate('Hello.', 'zh-CN');
        report.bingTrans = '✅ 通';
      } catch (e) {
        report.bingTrans = '❌ ' + String((e && e.message) || e);
      }
      try {
        await googleTranslate('Hello.', 'zh-CN');
        report.googleTrans = '✅ 通';
      } catch (e) {
        report.googleTrans = '❌ ' + String((e && e.message) || e);
      }
      sendResponse({ ok: true, report });
    })();
    return true;
  }

  // 打开练习中心:先关掉旧的练习页,避免新旧页面混杂
  if (msg.type === 'open-practice') {
    (async () => {
      try {
        const { practiceTabId } = await chrome.storage.session.get('practiceTabId');
        if (practiceTabId != null) {
          try { await chrome.tabs.remove(practiceTabId); } catch {}
        }
        const tab = await chrome.tabs.create({ url: chrome.runtime.getURL('practice.html') });
        await chrome.storage.session.set({ practiceTabId: tab.id });
        sendResponse({ ok: true });
      } catch (err) {
        sendResponse({ ok: false, error: String(err) });
      }
    })();
    return true;
  }
});


// ---------- 工具栏角标:今日待复习词数(习惯触发器) ----------

async function updateBadge() {
  try {
    const { extEnabled } = await chrome.storage.local.get({ extEnabled: true });
    if (!extEnabled) {
      chrome.action.setBadgeText({ text: 'off' });
      chrome.action.setBadgeBackgroundColor({ color: '#9e9e9e' });
      return;
    }
    const { wordbook } = await chrome.storage.local.get({ wordbook: {} });
    const due = Object.values(wordbook).filter(
      (w) => w && w.srs && w.srs.due <= Date.now()
    ).length;
    chrome.action.setBadgeText({ text: due > 0 ? String(due) : '' });
    chrome.action.setBadgeBackgroundColor({ color: '#d32f2f' });
  } catch {}
}

updateBadge();
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && changes.wordbook) updateBadge();
});
chrome.alarms.create('badge-refresh', { periodInMinutes: 30 });
chrome.alarms.onAlarm.addListener((a) => {
  if (a.name === 'badge-refresh') updateBadge();
});

// ---------- 全局快捷键 ----------

chrome.commands.onCommand.addListener(async (cmd) => {
  const { extEnabled } = await chrome.storage.local.get({ extEnabled: true });
  if (!extEnabled && cmd !== 'open-practice') return; // 停用时页面命令不响应
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  const url = (tab && tab.url) || '';
  // 普通网页,或插件自己的 PDF 阅读页,都能收翻译/朗读/停止消息
  const isWebPage =
    /^https?:/.test(url) || url.startsWith(chrome.runtime.getURL('pdf.html'));
  if (cmd === 'translate-page' && isWebPage) {
    chrome.tabs.sendMessage(tab.id, { type: 'start' }).catch(() => {});
  } else if (cmd === 'read-page' && isWebPage) {
    chrome.tabs.sendMessage(tab.id, { type: 'read-page' }).catch(() => {});
  } else if (cmd === 'stop-all' && isWebPage) {
    chrome.tabs.sendMessage(tab.id, { type: 'stop-all', toast: true }).catch(() => {});
  } else if (cmd === 'open-practice') {
    // 尽量带上当前页素材再打开练习中心
    if (isWebPage) {
      try {
        const resp = await chrome.tabs.sendMessage(tab.id, { type: 'extract' });
        if (resp && resp.ok) await chrome.storage.local.set({ practiceData: resp.data });
      } catch {}
    }
    const { practiceTabId } = await chrome.storage.session.get('practiceTabId');
    if (practiceTabId != null) {
      try { await chrome.tabs.remove(practiceTabId); } catch {}
    }
    const t = await chrome.tabs.create({ url: chrome.runtime.getURL('practice.html') });
    await chrome.storage.session.set({ practiceTabId: t.id });
  }
});
