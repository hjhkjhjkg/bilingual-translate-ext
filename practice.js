const $ = (id) => document.getElementById(id);

let data = { sentences: [], words: [], title: '', url: '' };
let lsIdx = 0;
let spIdx = 0;
const transCache = new Map();
// 生词本状态提前声明,避免初始化早期调用时进入 TDZ
let wordbook = {};
let rvQueue = [];
let rvCur = null;

// ---------- 初始化 ----------

chrome.storage.local.get('practiceData', (res) => {
  if (res.practiceData) data = res.practiceData;
  $('source').textContent = data.title
    ? `素材来源:${data.title}`
    : '未找到练习素材,请先在网页上点击插件 →「口语·听力练习」';
  loadWordbook(() => {
    renderListening();
    renderSpeaking();
    renderVocab();
    updateDueBadge();
    checkBackupReminder();
  });
});

// 标签页切换
document.querySelectorAll('.tab').forEach((tab) => {
  tab.addEventListener('click', () => {
    if (tab.classList.contains('active')) {
      // 误触当前标签不打断录音/倒计时,但保留"重点刷新数据"的既有语义
      if (tab.dataset.tab === 'review') loadWordbook(refreshReview);
      if (tab.dataset.tab === 'stats') loadWordbook(renderStats);
      return;
    }
    document.querySelectorAll('.tab').forEach((t) => t.classList.remove('active'));
    document.querySelectorAll('.panel').forEach((p) => p.classList.remove('active'));
    tab.classList.add('active');
    $('panel-' + tab.dataset.tab).classList.add('active');
    stopShadowing();
    stopSpeak();
    if (typeof p2StopRec === 'function') p2StopRec(false);
    // 口语跟读的录音也要停:否则切走后麦克风仍开着,回来按钮还会"失灵"
    // 只判 recognition 非空:start() 后 onstart 回调前(如麦克风授权框弹出期间)recognizing 还是 false
    if (recognition) { try { recognition.abort ? recognition.abort() : recognition.stop(); } catch {} }
    if (tab.dataset.tab === 'review') loadWordbook(refreshReview);
    if (tab.dataset.tab === 'backtrans') renderBacktrans();
    if (tab.dataset.tab === 'stats') loadWordbook(renderStats);
  });
});

// 语速
$('rate').addEventListener('input', () => {
  $('rateVal').textContent = $('rate').value + 'x';
});

// 声音选择(与弹窗设置同步)
chrome.storage.sync.get({ ttsVoice: 'g:en-US' }, ({ ttsVoice }) => {
  $('voice').value = ttsVoice;
  if (!$('voice').value) $('voice').value = 'g:en-US';
});
$('voice').addEventListener('change', () => {
  chrome.storage.sync.set({ ttsVoice: $('voice').value });
});

// 实时字幕开关(与弹窗设置同步)
chrome.storage.sync.get({ subtitleOn: true }, ({ subtitleOn }) => {
  $('subtitleToggle').checked = subtitleOn;
});
$('subtitleToggle').addEventListener('change', () => {
  chrome.storage.sync.set({ subtitleOn: $('subtitleToggle').checked });
  if (!$('subtitleToggle').checked) showSubtitleWord(null);
});

// 弹窗里改了设置,练习页即时跟进(否则这里读到的还是旧下拉值)
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'sync') return;
  if (changes.ttsVoice && changes.ttsVoice.newValue) {
    $('voice').value = changes.ttsVoice.newValue;
  }
  if (changes.subtitleOn) {
    $('subtitleToggle').checked = !!changes.subtitleOn.newValue;
    if (!changes.subtitleOn.newValue) showSubtitleWord(null);
  }
});

// 神经语音连不上回退 Google 时,给出明确提示(否则"换声音没反应")
let fallbackWarned = false;
let pToast = null;
let pToastTimer = null;

function practiceToast(text) {
  if (!pToast) {
    pToast = document.createElement('div');
    pToast.className = 'p-toast';
    document.body.appendChild(pToast);
  }
  pToast.textContent = text;
  pToast.classList.add('show');
  clearTimeout(pToastTimer);
  pToastTimer = setTimeout(() => pToast.classList.remove('show'), 4000);
}

// ---------- 朗读:优先 Edge 神经语音,失败降级本地;支持实时字幕 ----------

let audioEl = null;
let subtitleStop = null; // 当前字幕同步循环的停止函数
let speakSeq = 0; // 代际 token:stopSpeak 递增,使在途的异步 TTS 回调作废

function subtitleEnabled() {
  return $('subtitleToggle').checked;
}

function showSubtitleWord(word) {
  const bar = $('subtitleBar');
  if (!word || !subtitleEnabled()) {
    bar.classList.add('hidden');
    $('subtitleWord').textContent = '';
    return;
  }
  $('subtitleWord').textContent = word;
  bar.classList.remove('hidden');
}

function stopSpeak() {
  speakSeq++; // 作废所有在途的 speak() 回调
  speechSynthesis.cancel();
  if (subtitleStop) {
    subtitleStop();
    subtitleStop = null;
  }
  showSubtitleWord(null);
  if (audioEl) {
    audioEl.pause();
    if (audioEl._resolve) audioEl._resolve(); // 让等待播放结束的 Promise 立即返回
    audioEl = null;
  }
}

function localSpeak(text, onWord) {
  return new Promise((resolve) => {
    speechSynthesis.cancel();
    const u = new SpeechSynthesisUtterance(text);
    u.lang = 'en-US';
    u.rate = parseFloat($('rate').value);
    // 优先 macOS 增强/高级版语音(在系统设置下载后自动被选中),其次 Google 内置,最后任意英音
    const voices = speechSynthesis.getVoices().filter((v) => /^en/i.test(v.lang));
    const pref =
      voices.find((v) => /premium|enhanced|高级|增强/i.test(v.name)) ||
      voices.find((v) => /Google US English/i.test(v.name)) ||
      voices.find((v) => v.lang === 'en-US') ||
      voices[0];
    if (pref) u.voice = pref;
    if (onWord) {
      const toWord = BiSubtitle.boundaryToWord(text);
      u.onboundary = (e) => {
        if (e.name && e.name !== 'word') return;
        const { idx, w } = toWord(e.charIndex);
        onWord(idx, w);
      };
    }
    const done = () => {
      if (onWord) onWord(-1, null);
      resolve();
    };
    u.onend = done;
    u.onerror = done;
    speechSynthesis.speak(u);
  });
}

// 返回 Promise,播放结束后 resolve(影子跟读依赖这一点)
// onWordExtra(idx, word):额外的逐词回调(口语面板句内高亮用)
function speak(text, onWordExtra) {
  stopSpeak();
  const seq = speakSeq; // 本次调用的代际;stopSpeak/新的 speak 会使其过期
  const singleWord = !/\s/.test(text.trim()); // 朗读单个单词时不弹字幕条(词已在界面上)
  const handleWord = (idx, w) => {
    if (!singleWord) showSubtitleWord(w);
    if (onWordExtra) onWordExtra(idx, w);
  };
  const voice = $('voice').value;
  if (voice === 'local') return localSpeak(text, handleWord);
  const ratePct = Math.round((parseFloat($('rate').value) - 1) * 100);
  return new Promise((resolve) => {
    chrome.runtime.sendMessage(
      { type: 'tts', text: text.slice(0, 2000), voice, rate: ratePct },
      (resp) => {
        if (seq !== speakSeq) {
          resolve(); // 已被更新的播放/停止取代:丢弃,不创建孤儿音频
          return;
        }
        if (chrome.runtime.lastError || !resp || !resp.ok) {
          localSpeak(text, handleWord).then(resolve);
          return;
        }
        if (resp.fallback && !fallbackWarned) {
          fallbackWarned = true;
          practiceToast('⚠️ 所选神经语音连接失败(多为网络原因),已用 Google 语音代读');
        }
        const el = new Audio(resp.dataUrl);
        audioEl = el;
        el._resolve = resolve;
        const finish = () => {
          handleWord(-1, null);
          resolve();
        };
        el.onended = finish;
        el.onerror = finish;
        // 字幕时间轴:Edge 返回精确逐词时间戳;Google 无则按词长估算
        if (resp.marks && resp.marks.length) {
          subtitleStop = BiSubtitle.syncAudioMarks(el, resp.marks, handleWord);
        } else {
          el.addEventListener(
            'loadedmetadata',
            () => {
              if (seq !== speakSeq) return; // 已被取代
              const marks = BiSubtitle.estimateWordMarks(text, el.duration);
              if (marks.length) {
                subtitleStop = BiSubtitle.syncAudioMarks(el, marks, handleWord);
              }
            },
            { once: true }
          );
        }
        el.play().catch(() => {
          if (seq !== speakSeq) { resolve(); return; }
          localSpeak(text, handleWord).then(resolve);
        });
      }
    );
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function translate(text) {
  if (transCache.has(text)) return Promise.resolve(transCache.get(text));
  return new Promise((resolve) => {
    chrome.runtime.sendMessage({ type: 'translate', text, tl: 'zh-CN' }, (resp) => {
      const r = resp && resp.ok ? resp.result : null;
      if (r) transCache.set(text, r);
      resolve(r);
    });
  });
}

function normWords(s) {
  return (s.toLowerCase().match(/[a-z][a-z'-]*/g) || []);
}

// 基于 LCS 的逐词 diff:返回 [{word, type: ok|miss|extra}]
function diffWords(refWords, hypWords) {
  const n = refWords.length;
  const m = hypWords.length;
  const dp = Array.from({ length: n + 1 }, () => new Array(m + 1).fill(0));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i][j] =
        refWords[i] === hypWords[j]
          ? dp[i + 1][j + 1] + 1
          : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }
  const out = [];
  let i = 0, j = 0;
  while (i < n && j < m) {
    if (refWords[i] === hypWords[j]) {
      out.push({ word: refWords[i], type: 'ok' }); i++; j++;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      out.push({ word: refWords[i], type: 'miss' }); i++;
    } else {
      out.push({ word: hypWords[j], type: 'extra' }); j++;
    }
  }
  while (i < n) out.push({ word: refWords[i++], type: 'miss' });
  while (j < m) out.push({ word: hypWords[j++], type: 'extra' });
  return out;
}

function renderDiff(container, ref, hyp, label) {
  const refW = normWords(ref);
  const hypW = normWords(hyp);
  const diff = diffWords(refW, hypW);
  const okCount = diff.filter((d) => d.type === 'ok').length;
  const score = refW.length ? Math.round((okCount / refW.length) * 100) : 0;

  container.innerHTML = '';
  const scoreEl = document.createElement('span');
  scoreEl.className = 'score';
  scoreEl.textContent = `${label}:${score} 分(${okCount}/${refW.length} 词正确)`;
  scoreEl.style.color = score >= 80 ? '#2e7d32' : score >= 50 ? '#f57f17' : '#c62828';
  container.appendChild(scoreEl);

  for (const d of diff) {
    const span = document.createElement('span');
    span.textContent = d.word + ' ';
    span.className = d.type === 'ok' ? 'w-ok' : d.type === 'miss' ? 'w-miss' : 'w-extra';
    if (d.type === 'miss') span.title = '漏掉/错误的词';
    if (d.type === 'extra') span.title = '多余的词';
    container.appendChild(span);
  }
  return score;
}

// ---------- 听力听写 ----------

let lsMode = 'dictation'; // dictation | cloze(雅思填空)

chrome.storage.local.get({ lsMode: 'dictation' }, ({ lsMode: m }) => {
  lsMode = m;
  const radio = document.querySelector(`input[name="lsMode"][value="${m}"]`);
  if (radio) radio.checked = true;
  renderListening();
});
document.querySelectorAll('input[name="lsMode"]').forEach((r) => {
  r.addEventListener('change', () => {
    lsMode = r.value;
    chrome.storage.local.set({ lsMode });
    renderListening();
  });
});

// 选出要挖空的词下标:优先长词,2-4 个,不重复
function pickClozeTargets(tokens) {
  const norm = (t) => t.toLowerCase().replace(/[^a-z'-]/g, '');
  const cand = tokens
    .map((t, i) => ({ i, w: norm(t) }))
    .filter((x) => x.w.length >= 5);
  cand.sort((a, b) => b.w.length - a.w.length);
  const n = Math.min(4, Math.max(2, Math.floor(tokens.length / 8)));
  const chosen = [];
  const used = new Set();
  for (const c of cand) {
    if (used.has(c.w)) continue;
    used.add(c.w);
    chosen.push(c);
    if (chosen.length >= n) break;
  }
  return chosen.sort((a, b) => a.i - b.i);
}

function renderCloze(sentence) {
  const area = $('lsClozeArea');
  area.innerHTML = '';
  const tokens = sentence.split(/\s+/);
  const targets = pickClozeTargets(tokens);
  if (targets.length < 2) {
    area.textContent = '(此句太短,无法出填空题,请用整句听写)';
    return;
  }
  const targetIdx = new Map(targets.map((t) => [t.i, t.w]));
  tokens.forEach((tok, i) => {
    if (targetIdx.has(i)) {
      const inp = document.createElement('input');
      inp.className = 'cz-input';
      inp.dataset.answer = targetIdx.get(i);
      inp.size = Math.max(4, targetIdx.get(i).length);
      inp.autocomplete = 'off';
      area.append(inp, ' ');
    } else {
      area.append(tok + ' ');
    }
  });
}

function checkCloze() {
  const inputs = [...document.querySelectorAll('#lsClozeArea .cz-input')];
  if (!inputs.length) { showAnswer(); return; } // 句子太短没出题:至少显示原文和译文
  let ok = 0;
  for (const inp of inputs) {
    const val = inp.value.toLowerCase().replace(/[^a-z'-]/g, '');
    const hit = val === inp.dataset.answer;
    inp.classList.toggle('cz-ok', hit);
    inp.classList.toggle('cz-bad', !hit);
    if (hit) ok++;
    else inp.title = '正确答案:' + inp.dataset.answer;
  }
  const el = $('lsResult');
  el.innerHTML = '';
  const score = document.createElement('span');
  score.className = 'score';
  const pct = Math.round((ok / inputs.length) * 100);
  score.textContent = `填空得分:${pct} 分(${ok}/${inputs.length} 空正确)`;
  score.style.color = pct >= 80 ? '#2e7d32' : pct >= 50 ? '#f57f17' : '#c62828';
  el.appendChild(score);
  showAnswer();
}

function renderListening() {
  const total = data.sentences.length;
  $('lsProgress').textContent = total ? `第 ${lsIdx + 1} / ${total} 句` : '没有可用句子';
  $('lsInput').value = '';
  $('lsResult').innerHTML = '';
  $('lsAnswer').classList.add('hidden');
  $('lsAnswer').textContent = '';
  $('lsTrans').textContent = '';
  const cloze = lsMode === 'cloze';
  $('lsInput').classList.toggle('hidden', cloze);
  $('lsClozeArea').classList.toggle('hidden', !cloze);
  const s = data.sentences[lsIdx];
  if (cloze && s) renderCloze(s);
  else $('lsClozeArea').innerHTML = '';
}

const NO_SENTENCE_HINT =
  '没有练习句子。请打开一个英文网页,点插件图标 →「🎤 口语·听力练习」重新提取素材。';

$('lsPlay').addEventListener('click', () => {
  const s = data.sentences[lsIdx];
  if (s) speak(s);
  else $('lsResult').textContent = NO_SENTENCE_HINT;
});
$('lsReplay').addEventListener('click', () => $('lsPlay').click());

$('lsCheck').addEventListener('click', () => {
  const s = data.sentences[lsIdx];
  if (!s) return;
  if (lsMode === 'cloze') {
    checkCloze();
    return;
  }
  renderDiff($('lsResult'), s, $('lsInput').value, '听写得分');
  showAnswer();
});

$('lsShow').addEventListener('click', showAnswer);

async function showAnswer() {
  const s = data.sentences[lsIdx];
  if (!s) return;
  $('lsAnswer').textContent = s;
  $('lsAnswer').classList.remove('hidden');
  const t = await translate(s);
  if (t) $('lsTrans').textContent = '译文:' + t;
}

$('lsPrev').addEventListener('click', () => {
  stopSpeak();
  if (lsIdx > 0) { lsIdx--; renderListening(); }
});
$('lsNext').addEventListener('click', () => {
  stopSpeak();
  if (lsIdx < data.sentences.length - 1) { lsIdx++; renderListening(); }
});

// ---------- 口语跟读 ----------

let recognition = null;
let recognizing = false;

let spKaraoke = null; // 当前句的逐词高亮回调

// 把句子拆成词 span,返回逐词高亮回调(供实时字幕联动)
function buildKaraoke(s) {
  const el = $('spSentence');
  el.innerHTML = '';
  const tokens = s.match(/\S+/g) || [];
  const spans = tokens.map((tok) => {
    const span = document.createElement('span');
    span.className = 'sp-word';
    span.textContent = tok;
    el.append(span, ' ');
    return span;
  });
  const norm = (x) => (x || '').toLowerCase().replace(/[^a-z0-9']/g, '');
  let cursor = 0;
  return (idx, w) => {
    spans.forEach((sp) => sp.classList.remove('sp-current'));
    if (w == null) {
      cursor = 0;
      return;
    }
    const nw = norm(w);
    // 估算时间轴的 idx 与 token 一一对应,直接命中;Edge 分词可能不同,顺序向后匹配
    if (idx >= 0 && idx < spans.length && norm(tokens[idx]).includes(nw)) {
      spans[idx].classList.add('sp-current');
      cursor = idx + 1;
      return;
    }
    for (let j = cursor; j < Math.min(spans.length, cursor + 4); j++) {
      if (nw && norm(tokens[j]).includes(nw)) {
        spans[j].classList.add('sp-current');
        cursor = j + 1;
        return;
      }
    }
  };
}

async function renderSpeaking() {
  const total = data.sentences.length;
  $('spProgress').textContent = total ? `第 ${spIdx + 1} / ${total} 句` : '没有可用句子';
  const s = data.sentences[spIdx] || '';
  spKaraoke = s ? buildKaraoke(s) : null;
  $('spResult').innerHTML = '';
  $('spStatus').textContent = '';
  $('spTrans').textContent = '';
  if (s) {
    const t = await translate(s);
    if (t) $('spTrans').textContent = t;
  }
}

$('spDemo').addEventListener('click', () => {
  stopShadowing();
  const s = data.sentences[spIdx];
  if (s) speak(s, spKaraoke);
  else $('spStatus').textContent = NO_SENTENCE_HINT;
});

$('spRecord').addEventListener('click', () => {
  stopShadowing();
  if (!data.sentences[spIdx] && !recognizing) {
    $('spStatus').textContent = NO_SENTENCE_HINT;
    return;
  }
  if (recognizing) {
    recognition.stop();
    return;
  }
  const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
  if (!SR) {
    $('spStatus').textContent = '当前浏览器不支持语音识别(需要 Chrome)';
    return;
  }
  stopSpeak(); // 录音前停止播放,避免示范音被录进去
  recognition = new SR();
  recognition.lang = 'en-US';
  recognition.interimResults = true;
  recognition.continuous = false;
  recognition.maxAlternatives = 1;

  let finalText = '';
  recognition.onstart = () => {
    recognizing = true;
    $('spRecord').textContent = '⏹ 停止';
    $('spRecord').classList.add('recording');
    $('spStatus').textContent = '正在聆听,请朗读上面的句子…';
  };
  recognition.onresult = (e) => {
    let interim = '';
    for (const res of e.results) {
      if (res.isFinal) finalText += res[0].transcript + ' ';
      else interim += res[0].transcript;
    }
    $('spStatus').textContent = '识别中:' + (finalText + interim);
  };
  recognition.onerror = (e) => {
    $('spStatus').textContent =
      e.error === 'not-allowed'
        ? '麦克风权限被拒绝,请在地址栏左侧允许麦克风'
        : '识别出错:' + e.error;
  };
  recognition.onend = () => {
    recognizing = false;
    $('spRecord').textContent = '🎤 开始跟读';
    $('spRecord').classList.remove('recording');
    const s = data.sentences[spIdx];
    if (s && finalText.trim()) {
      $('spStatus').textContent = '你说的是:' + finalText.trim();
      renderDiff($('spResult'), s, finalText, '发音得分');
    } else if (!finalText.trim() && !$('spStatus').textContent.includes('错')) {
      $('spStatus').textContent = '没有听到声音,请再试一次';
    }
  };
  recognition.start();
});

$('spPrev').addEventListener('click', () => {
  stopShadowing();
  stopSpeak();
  if (spIdx > 0) { spIdx--; renderSpeaking(); }
});
$('spNext').addEventListener('click', () => {
  stopShadowing();
  stopSpeak();
  if (spIdx < data.sentences.length - 1) { spIdx++; renderSpeaking(); }
});

// ---------- 影子跟读(Shadowing):播一句 → 留白复述 → 自动下一句 ----------

let shadowing = false;
let shadowGen = 0; // 代际 token:防止旧循环在不可取消的 sleep 后借新循环的 shadowing=true 复活

function stopShadowing() {
  if (!shadowing) return;
  shadowing = false;
  shadowGen++;
  $('spShadow').textContent = '🌊 影子跟读';
  $('spShadow').classList.remove('shadowing');
}

$('spShadow').addEventListener('click', async () => {
  if (shadowing) {
    stopShadowing();
    stopSpeak();
    $('spStatus').textContent = '影子跟读已停止';
    return;
  }
  if (!data.sentences.length) {
    $('spStatus').textContent = NO_SENTENCE_HINT;
    return;
  }
  shadowing = true;
  const myGen = ++shadowGen; // 本轮循环的身份
  const alive = () => shadowing && myGen === shadowGen;
  $('spShadow').textContent = '⏹ 停止跟读';
  $('spShadow').classList.add('shadowing');

  while (alive()) {
    await renderSpeaking();
    if (!alive()) break;
    const s = data.sentences[spIdx];
    $('spStatus').textContent = '👂 仔细听…';
    const t0 = Date.now();
    await speak(s, spKaraoke);
    if (!alive()) break;
    const dur = Date.now() - t0;
    $('spStatus').textContent = '🗣 你的回合:出声复述这句话!';
    await sleep(Math.max(2000, dur * 1.15 + 600)); // 留白 ≈ 原句时长,供复述
    if (!alive()) break;
    if (spIdx >= data.sentences.length - 1) break;
    spIdx++;
  }
  if (alive()) {
    stopShadowing();
    $('spStatus').textContent = '🎉 全部句子跟读完毕!';
  }
});

// ---------- 生词本复习(SM-2 间隔重复) ----------

function loadWordbook(cb) {
  chrome.storage.local.get({ wordbook: {} }, (res) => {
    wordbook = res.wordbook;
    if (cb) cb();
  });
}

const saveWordbook = () => chrome.storage.local.set({ wordbook });

// 评分 → 下次间隔(天)与熟悉度
function nextInterval(srs, g) {
  let ease = srs.ease;
  let interval;
  if (srs.reps === 0) interval = 1;
  else if (srs.reps === 1) interval = 3;
  else interval = Math.round(srs.interval * ease);
  if (g === 1) { ease = Math.max(1.3, ease - 0.15); interval = Math.max(1, Math.round(interval * 0.5)); }
  if (g === 3) { ease = Math.min(2.8, ease + 0.1); interval = Math.round(interval * 1.3); }
  return { interval, ease };
}

const fmtDays = (d) => (d >= 1 ? `${d}天后` : '今天');

const DAILY_REVIEW_CAP = 100; // 每日复习上限:中断几天后到期洪峰逐日均摊,守住习惯
let rvCapped = false;
let rvBacklog = 0;

function refreshReview() {
  const now = Date.now();
  const all = Object.values(wordbook);
  const due = all.filter((w) => w.srs.due <= now).sort((a, b) => a.srs.due - b.srs.due);
  chrome.storage.local.get({ reviewLog: {} }, ({ reviewLog }) => {
    const doneToday = reviewLog[dayKey(new Date())] || 0;
    const remaining = Math.max(0, DAILY_REVIEW_CAP - doneToday);
    rvCapped = due.length > remaining;
    rvBacklog = Math.max(0, due.length - remaining);
    rvQueue = due.slice(0, remaining);

    const badge = $('dueBadge');
    if (rvQueue.length) {
      badge.textContent = rvQueue.length;
      badge.classList.remove('hidden');
    } else {
      badge.classList.add('hidden');
    }
    $('rvStats').textContent =
      `生词本共 ${all.length} 个 · 今日待复习 ${rvQueue.length} 个` +
      `(已复习 ${doneToday}/${DAILY_REVIEW_CAP}` +
      (rvBacklog ? ` · 积压 ${rvBacklog}` : '') +
      ')';
    nextCard();
    renderAllWords();
    renderKnownWords();
    repairEmptyMeanings(all);
  });
}

// 已标记"我认识"的词:展示并支持撤销
function renderKnownWords() {
  const list = $('rvKnownList');
  if (!list) return;
  chrome.storage.local.get({ knownWords: {} }, ({ knownWords }) => {
    list.innerHTML = '';
    const words = Object.keys(knownWords).sort();
    if (!words.length) {
      list.innerHTML = '<p class="hint">还没有。在网页上 Shift+点击高亮词即可标记。</p>';
      return;
    }
    for (const w of words) {
      const chip = document.createElement('span');
      chip.className = 'known-chip';
      chip.textContent = w + ' ';
      const del = document.createElement('button');
      del.textContent = '✕';
      del.title = '撤销,恢复高亮';
      del.addEventListener('click', () => {
        // 重新读一次再删:避免用旧快照整体覆盖,抹掉此后在网页上新标记的词
        chrome.storage.local.get({ knownWords: {} }, ({ knownWords: fresh }) => {
          delete fresh[w];
          chrome.storage.local.set({ knownWords: fresh });
        });
        chip.remove();
      });
      chip.appendChild(del);
      list.appendChild(chip);
    }
  });
}

// 网络失败时入库的空释义,打开练习页时自动补查(每次最多 15 个)
let repairing = false;
async function repairEmptyMeanings(all) {
  if (repairing) return;
  const empty = all.filter((w) => !w.meaning).slice(0, 15);
  if (!empty.length) return;
  repairing = true;
  let fixed = 0;
  for (const item of empty) {
    const t = await translate(item.word);
    if (t) {
      item.meaning = t;
      wordbook[item.word] = item;
      fixed++;
    }
  }
  if (fixed) {
    saveWordbook();
    practiceToast(`已自动补全 ${fixed} 个缺失的释义`);
  }
  repairing = false;
}

function clozeParts(sentence, word) {
  if (!sentence || !word) return null;
  // 词可能来自导入的 JSON,含正则元字符(如 c++)时必须转义,否则这里抛异常打断整个渲染;
  // \b 只在词首/尾是字母数字时才成立("c++" 尾部加 \b 永远匹配不上),按字符决定加不加
  const w = String(word);
  const safe = w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const head = /^[a-zA-Z0-9_]/.test(w) ? '\\b' : '';
  // ≤2 字母的短词不吃派生尾巴:\ban[a-z]*\b 会把 and/any/answer 全挖掉,整句变筛子
  const tail = /[a-zA-Z0-9_]$/.test(w) ? (w.length > 2 ? '[a-z]*\\b' : '\\b') : '';
  const re = new RegExp(`${head}${safe}${tail}`, 'gi');
  if (!re.test(sentence)) return null;
  return sentence.split(new RegExp(`${head}${safe}${tail}`, 'gi'));
}

let spellMode = false;
let rvCurCtx = ''; // 本卡实际使用的语境句(多语境轮换)

chrome.storage.local.get({ spellMode: false }, ({ spellMode: m }) => {
  spellMode = m;
  $('rvSpellMode').checked = m;
});
$('rvSpellMode').addEventListener('change', () => {
  spellMode = $('rvSpellMode').checked;
  chrome.storage.local.set({ spellMode });
  nextCard(); // 立即按新模式重渲染当前卡
});

function nextCard() {
  rvCur = rvQueue.length ? rvQueue[0] : null;
  $('rvCard').classList.toggle('hidden', !rvCur);
  $('rvEmpty').classList.toggle('hidden', !!rvCur);
  if (!rvCur) {
    $('rvEmpty').textContent = Object.keys(wordbook).length
      ? rvCapped
        ? `💪 今日复习已达上限(${DAILY_REVIEW_CAP} 个),积压的 ${rvBacklog} 个明天继续——匀着来才守得住连续天数 🔥`
        : '🎉 当前没有到期的生词。间隔重复的要义就是到点再复习,先去读点别的吧!'
      : '生词本是空的。在网页上点击高亮单词、或在「页面生词」点 ⭐ 即可收藏。';
    return;
  }
  $('rvMeaning').textContent = rvCur.meaning || '(无释义)';
  const clozeEl = $('rvCloze');
  clozeEl.innerHTML = '';
  // 多语境轮换:主语境 + 网页重逢攒下的例句,按复习次数轮换,避免背死一句
  const ctxPool = [rvCur.context, ...(rvCur.contexts || [])].filter(
    (c) => c && clozeParts(c, rvCur.word)
  );
  rvCurCtx = ctxPool.length
    ? ctxPool[((rvCur.srs && rvCur.srs.reps) || 0) % ctxPool.length]
    : rvCur.context;
  const parts = clozeParts(rvCurCtx, rvCur.word);
  if (parts) {
    parts.forEach((part, i) => {
      clozeEl.append(part);
      if (i < parts.length - 1) {
        const b = document.createElement('span');
        b.className = 'blank';
        b.textContent = '______';
        clozeEl.append(b);
      }
    });
  }
  $('rvBack').classList.add('hidden');
  $('rvRevealRow').classList.toggle('hidden', spellMode);
  $('rvSpellRow').classList.toggle('hidden', !spellMode);
  $('rvGradeRow').classList.add('hidden');
  $('rvAiExOut').textContent = '';
  if (spellMode) {
    const inp = $('rvSpellInput');
    inp.value = '';
    inp.classList.remove('cz-ok', 'cz-bad');
    setTimeout(() => inp.focus(), 50);
  }
}

// 拼写检查:精确判分,自动高亮建议评分;空输入=想不起来,直接亮答案并建议"忘记"
function checkSpelling() {
  if (!rvCur) return;
  const inp = $('rvSpellInput');
  const val = inp.value.toLowerCase().replace(/[^a-z'-]/g, '');
  const hit = !!val && val === rvCur.word.toLowerCase();
  inp.classList.toggle('cz-ok', hit);
  inp.classList.toggle('cz-bad', !hit);
  inp.blur(); // 释放焦点,1-4 评分键可用
  revealCard();
  // 高亮建议评分:对了→记得,错了→忘记(仍由用户最终选择)
  document.querySelectorAll('#rvGradeRow .grade').forEach((b) => b.classList.remove('suggest'));
  const suggestBtn = document.querySelector(`#rvGradeRow [data-g="${hit ? 2 : 0}"]`);
  if (suggestBtn) suggestBtn.classList.add('suggest');
}

$('rvSpellCheck').addEventListener('click', checkSpelling);

function revealCard() {
  if (!rvCur) return;
  $('rvWord').textContent = rvCur.word;
  $('rvContext').textContent = rvCurCtx || rvCur.context || '';
  $('rvBack').classList.remove('hidden');
  $('rvRevealRow').classList.add('hidden');
  $('rvSpellRow').classList.add('hidden');
  $('rvGradeRow').classList.remove('hidden');
  $('pv0').textContent = '5分钟后';
  $('pv1').textContent = fmtDays(nextInterval(rvCur.srs, 1).interval);
  $('pv2').textContent = fmtDays(nextInterval(rvCur.srs, 2).interval);
  $('pv3').textContent = fmtDays(nextInterval(rvCur.srs, 3).interval);
  speak(rvCur.word);
}

$('rvReveal').addEventListener('click', revealCard);

// AI 例句:生成两个学术例句,第一句自动进多语境池
$('rvAiEx').addEventListener('click', () => {
  if (!rvCur) return;
  const cur = rvCur; // 快照:回调可能在用户评分切卡后才到,不能写进别的词
  const out = $('rvAiExOut');
  out.textContent = '🤖 生成中…';
  chrome.runtime.sendMessage(
    { type: 'llm-example', word: cur.word, meaning: cur.meaning },
    (resp) => {
      const stale = rvCur !== cur; // 已切到别的卡:不再动界面,但仍可入库
      if (chrome.runtime.lastError || !resp) {
        if (!stale) out.textContent = '⚠️ 后台无响应';
        return;
      }
      if (!resp.ok) {
        if (!stale) {
          out.textContent = /NO_KEY/.test(resp.error || '')
            ? '🤖 未配置 AI:插件弹窗底部「AI 增强」填入 Key 即可'
            : '⚠️ ' + resp.error;
        }
        return;
      }
      if (!stale) out.textContent = resp.text;
      // 第一行英文部分收进该词自己的语境池(供以后挖空轮换)。
      // 合并进 wordbook 里的现存条目而非回写快照:回调期间可能已重新 loadWordbook/评过分,
      // 整体回写快照会回滚评分;条目已被删除则不复活
      const firstEn = (resp.text.split('\n')[0] || '').split('——')[0].trim();
      const entry = wordbook[cur.word];
      if (entry && firstEn && clozeParts(firstEn, cur.word)) {
        const pool = [entry.context, ...(entry.contexts || [])];
        if (!pool.some((c) => (c || '').slice(0, 60) === firstEn.slice(0, 60))) {
          entry.contexts = [...(entry.contexts || []), firstEn].slice(-5);
          saveWordbook();
        }
      }
    }
  );
});

$('rvSpeak').addEventListener('click', () => rvCur && speak(rvCur.word));

$('rvGradeRow').querySelectorAll('button').forEach((btn) => {
  btn.addEventListener('click', () => {
    if (!rvCur) return;
    const g = +btn.dataset.g;
    const s = rvCur.srs;
    rvQueue.shift();
    if (g === 0) {
      s.reps = 0;
      s.interval = 0;
      s.ease = Math.max(1.3, s.ease - 0.2);
      s.due = Date.now() + 5 * 60 * 1000;
      rvQueue.push(rvCur); // 本轮稍后再考一次
    } else {
      const { interval, ease } = nextInterval(s, g);
      s.interval = interval;
      s.ease = ease;
      s.reps++;
      s.due = Date.now() + interval * 86400000;
    }
    wordbook[rvCur.word] = rvCur;
    saveWordbook();
    logReviewToday();
    $('rvStats').textContent =
      `生词本共 ${Object.keys(wordbook).length} 个 · 待复习 ${rvQueue.length} 个`;
    const badge = $('dueBadge');
    if (rvQueue.length) badge.textContent = rvQueue.length;
    else badge.classList.add('hidden');
    nextCard();
  });
});

function renderAllWords() {
  const list = $('rvList');
  list.innerHTML = '';
  const tierNames = { t1: '基础', t2: '进阶', t3: '高阶', t4: '生僻' };
  const items = Object.values(wordbook).sort((a, b) => a.srs.due - b.srs.due);
  for (const item of items) {
    const row = document.createElement('div');
    row.className = 'vocab-item';

    const speakBtn = document.createElement('button');
    speakBtn.className = 'speak';
    speakBtn.textContent = '🔊';
    speakBtn.addEventListener('click', () => speak(item.word));

    const wordEl = document.createElement('span');
    wordEl.className = 'word';
    wordEl.textContent = item.word;

    const badge = document.createElement('span');
    badge.className = 'badge ' + item.tier;
    badge.textContent = tierNames[item.tier] || '';

    const meaning = document.createElement('span');
    meaning.className = 'meaning';
    meaning.textContent = item.meaning || '';

    const due = document.createElement('span');
    due.className = 'due-info';
    const days = Math.ceil((item.srs.due - Date.now()) / 86400000);
    due.textContent = item.srs.due <= Date.now() ? '待复习' : `${days}天后`;

    const del = document.createElement('button');
    del.className = 'del';
    del.textContent = '✕';
    del.title = '删除';
    del.addEventListener('click', () => {
      delete wordbook[item.word];
      saveWordbook();
      refreshReview();
    });

    row.append(speakBtn, wordEl, badge, meaning, due, del);
    list.appendChild(row);
  }
}

// ---------- 页面生词 ----------

function renderVocab() {
  const list = $('vocabList');
  list.innerHTML = '';
  if (!data.words.length) {
    list.innerHTML = '<p class="hint">本页没有提取到进阶以上词汇。</p>';
    return;
  }
  const tierNames = { t2: '进阶', t3: '高阶', t4: '生僻' };
  for (const item of data.words) {
    const row = document.createElement('div');
    row.className = 'vocab-item';

    const speakBtn = document.createElement('button');
    speakBtn.className = 'speak';
    speakBtn.textContent = '🔊';
    speakBtn.addEventListener('click', () => speak(item.word));

    const wordEl = document.createElement('span');
    wordEl.className = 'word';
    wordEl.textContent = item.word;
    wordEl.title = '点击查看释义';

    const badge = document.createElement('span');
    badge.className = 'badge ' + item.tier;
    badge.textContent = tierNames[item.tier];

    const meaning = document.createElement('span');
    meaning.className = 'meaning';

    wordEl.addEventListener('click', async () => {
      meaning.textContent = '…';
      const t = await translate(item.word);
      meaning.textContent = t || '查询失败';
    });

    const star = document.createElement('button');
    star.className = 'star';
    star.title = '加入/移出生词本';
    const syncStar = () => { star.textContent = wordbook[item.word] ? '⭐' : '☆'; };
    syncStar();
    star.addEventListener('click', async () => {
      if (wordbook[item.word]) {
        delete wordbook[item.word];
        saveWordbook();
      } else {
        let m = meaning.textContent && meaning.textContent !== '…'
          ? meaning.textContent
          : await translate(item.word);
        // 从页面句子里找一句含该词的作语境
        const ctx = (data.sentences.find((s) =>
          new RegExp(`\\b${item.word}\\b`, 'i').test(s)) || '').slice(0, 300);
        wordbook[item.word] = {
          word: item.word,
          tier: item.tier,
          meaning: m || '',
          context: ctx,
          url: data.url || '',
          addedAt: Date.now(),
          srs: { ease: 2.5, interval: 0, reps: 0, due: Date.now() }
        };
        saveWordbook();
      }
      syncStar();
      updateDueBadge();
    });

    row.append(speakBtn, wordEl, badge, meaning, star);
    list.appendChild(row);
  }
}

function updateDueBadge() {
  const now = Date.now();
  const due = Object.values(wordbook).filter((w) => w.srs.due <= now).length;
  const badge = $('dueBadge');
  if (due) { badge.textContent = due; badge.classList.remove('hidden'); }
  else badge.classList.add('hidden');
}

// ---------- 生词本导出 / 导入 ----------

function downloadFile(filename, content, mime) {
  const blob = new Blob([content], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function stamp() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}`;
}

$('rvExportJson').addEventListener('click', () => {
  const words = Object.values(wordbook);
  if (!words.length) return;
  const payload = { format: 'bilingual-translate-wordbook', version: 1, exportedAt: Date.now(), words };
  downloadFile(`生词本-${stamp()}.json`, JSON.stringify(payload, null, 2), 'application/json');
  chrome.storage.local.set({ lastBackupAt: Date.now() });
});

// 备份提醒:词攒多了又久未导出,提示一次
function checkBackupReminder() {
  chrome.storage.local.get({ lastBackupAt: 0 }, ({ lastBackupAt }) => {
    const count = Object.keys(wordbook).length;
    if (count < 20) return;
    const days = lastBackupAt ? Math.floor((Date.now() - lastBackupAt) / 86400000) : Infinity;
    if (days >= 7) {
      practiceToast(
        lastBackupAt
          ? `💾 生词本已 ${days} 天未备份(${count} 词),建议到「生词复习」页导出 JSON`
          : `💾 生词本已有 ${count} 词但从未备份,建议到「生词复习」页导出 JSON`
      );
    }
  });
}

$('rvExportCsv').addEventListener('click', () => {
  const words = Object.values(wordbook);
  if (!words.length) return;
  // Anki:正面=单词,背面=释义+例句;字段用引号包裹,内部引号转义
  const esc = (s) => `"${String(s || '').replace(/"/g, '""')}"`;
  const rows = words.map((w) => {
    const back = w.meaning + (w.context ? `<br><br><i>${w.context}</i>` : '');
    return [esc(w.word), esc(back), esc(w.tier)].join(',');
  });
  const csv = '﻿' + rows.join('\n'); // BOM 保证中文在 Excel/Anki 不乱码
  downloadFile(`生词本-anki-${stamp()}.csv`, csv, 'text/csv');
});

$('rvImport').addEventListener('click', () => $('rvImportFile').click());

$('rvImportFile').addEventListener('change', (e) => {
  const file = e.target.files[0];
  if (!file) return;
  const reader = new FileReader();
  reader.onload = () => {
    try {
      const parsed = JSON.parse(reader.result);
      const incoming = Array.isArray(parsed) ? parsed : parsed.words;
      if (!Array.isArray(incoming)) throw new Error('格式不符');
      let added = 0;
      let merged = 0;
      const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
      const staged = {}; // 先攒后提交:中途某条抛错时不能让半截数据留在生词本里
      for (const w of incoming) {
        if (!w || typeof w.word !== 'string' || !w.word) continue;
        const key = w.word.toLowerCase();
        const old = wordbook[key];
        // contexts/awl 必须保留:多语境轮换池和学术词统计都靠它们,白名单漏掉=导入即丢
        const ctxs = (Array.isArray(w.contexts) ? w.contexts : [])
          .filter((c) => typeof c === 'string' && c)
          .slice(-5);
        const item = {
          word: key,
          tier: w.tier || 't4',
          meaning: w.meaning || '',
          context: w.context || '',
          contexts: ctxs.length ? ctxs : (old && old.contexts) || [],
          awl: w.awl != null ? !!w.awl : !!(old && old.awl),
          url: w.url || '',
          addedAt: w.addedAt || Date.now(),
          // isFinite 而非 typeof(typeof NaN 也是 'number'),且双边夹逼:
          // 1e15 这类"有限但荒谬"的 due 同样会让词永远不到期(静默失联)
          srs: w.srs &&
            Number.isFinite(w.srs.due) &&
            Number.isFinite(w.srs.ease) &&
            Number.isFinite(w.srs.interval) &&
            Number.isFinite(w.srs.reps)
            ? {
                due: clamp(w.srs.due, 0, Date.now() + 5 * 365 * 86400000),
                ease: clamp(w.srs.ease, 1.3, 2.8),
                interval: clamp(w.srs.interval, 0, 365),
                reps: clamp(Math.round(w.srs.reps), 0, 10000)
              }
            : { ease: 2.5, interval: 0, reps: 0, due: Date.now() }
        };
        if (old) merged++; else added++;
        staged[key] = item;
      }
      Object.assign(wordbook, staged);
      saveWordbook();
      refreshReview();
      $('rvStats').textContent =
        `导入完成:新增 ${added} 个,更新 ${merged} 个 · 生词本共 ${Object.keys(wordbook).length} 个`;
    } catch (err) {
      $('rvStats').textContent = '导入失败:文件不是有效的生词本 JSON';
    }
    e.target.value = '';
  };
  reader.readAsText(file);
});


// ---------- 键盘操作:复习不碰鼠标 ----------
document.addEventListener('keydown', (e) => {
  const tag = e.target && e.target.tagName;
  const typing = tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT';

  // Esc:一键停止朗读/影子跟读
  if (e.key === 'Escape') {
    stopShadowing();
    stopSpeak();
    return;
  }

  const reviewActive = document.getElementById('panel-review').classList.contains('active');
  const listeningActive = document.getElementById('panel-listening').classList.contains('active');

  // 拼写输入框:回车=检查
  if (e.target && e.target.id === 'rvSpellInput' && e.key === 'Enter') {
    e.preventDefault();
    checkSpelling();
    return;
  }
  // 听力填空输入:回车=批改
  if (e.target && e.target.classList && e.target.classList.contains('cz-input') && e.key === 'Enter') {
    e.preventDefault();
    $('lsCheck').click();
    return;
  }

  if (reviewActive && !typing) {
    if (e.code === 'Space') {
      e.preventDefault();
      if (!$('rvRevealRow').classList.contains('hidden')) $('rvReveal').click();
      return;
    }
    if (['1', '2', '3', '4'].includes(e.key) && !$('rvGradeRow').classList.contains('hidden')) {
      e.preventDefault();
      const btn = document.querySelector(`#rvGradeRow [data-g="${+e.key - 1}"]`);
      if (btn) btn.click();
      return;
    }
  }

  const backtransActive = document.getElementById('panel-backtrans').classList.contains('active');
  if (backtransActive && (e.ctrlKey || e.metaKey) && e.key === 'Enter') {
    e.preventDefault();
    $('btCheck').click();
    return;
  }

  if (listeningActive) {
    // 输入框里:Ctrl/Cmd+Enter 批改;框外:空格播放、方向键切句
    if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
      e.preventDefault();
      $('lsCheck').click();
      return;
    }
    if (!typing) {
      if (e.code === 'Space') {
        e.preventDefault();
        $('lsPlay').click();
      } else if (e.key === 'ArrowRight') {
        $('lsNext').click();
      } else if (e.key === 'ArrowLeft') {
        $('lsPrev').click();
      }
    }
  }
});


// ---------- 回译练习:看中文写英文(输出假说) ----------

let btIdx = 0;

async function renderBacktrans() {
  const total = data.sentences.length;
  $('btProgress').textContent = total ? `第 ${btIdx + 1} / ${total} 句` : '没有可用句子';
  $('btInput').value = '';
  $('btResult').innerHTML = '';
  $('btAnswer').classList.add('hidden');
  $('btAnswer').textContent = '';
  const s = data.sentences[btIdx];
  if (!s) {
    $('btChinese').textContent = '';
    return;
  }
  $('btChinese').textContent = '翻译中…';
  const t = await translate(s);
  $('btChinese').textContent = t || '(翻译失败,请切下一句重试)';
}

function btReveal() {
  const s = data.sentences[btIdx];
  if (!s) return;
  $('btAnswer').textContent = s;
  $('btAnswer').classList.remove('hidden');
}

$('btCheck').addEventListener('click', () => {
  const s = data.sentences[btIdx];
  if (!s) return;
  renderDiff($('btResult'), s, $('btInput').value, '回译得分');
  btReveal();
});
$('btAi').addEventListener('click', () => {
  const s = data.sentences[btIdx];
  if (!s) return;
  const user = $('btInput').value.trim();
  if (!user) {
    practiceToast('先写英文再点 AI 点评');
    return;
  }
  $('btResult').style.whiteSpace = 'pre-line';
  $('btResult').textContent = '🤖 AI 点评中…(约几秒)';
  chrome.runtime.sendMessage(
    { type: 'llm-review', chinese: $('btChinese').textContent, english: user, reference: s },
    (resp) => {
      if (chrome.runtime.lastError || !resp) {
        $('btResult').textContent = '⚠️ 后台无响应,请重试';
        return;
      }
      if (resp.ok) {
        $('btResult').textContent = resp.text;
        btReveal();
      } else if (/NO_KEY/.test(resp.error || '')) {
        $('btResult').textContent = '';
        practiceToast('🤖 未配置 AI:插件弹窗底部「AI 增强」填入 Key 即可启用');
      } else {
        $('btResult').textContent = '⚠️ AI 调用失败:' + resp.error;
      }
    }
  );
});

$('btShow').addEventListener('click', btReveal);
$('btSpeakBtn').addEventListener('click', () => {
  const s = data.sentences[btIdx];
  if (s) speak(s);
});
$('btPrev').addEventListener('click', () => {
  stopSpeak();
  if (btIdx > 0) { btIdx--; renderBacktrans(); }
});
$('btNext').addEventListener('click', () => {
  stopSpeak();
  if (btIdx < data.sentences.length - 1) { btIdx++; renderBacktrans(); }
});

// ---------- 学习统计 ----------

function dayKey(d) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

// 每完成一次复习评分,记入当天计数(连续天数的数据源)
// 读-改-写串行化:键盘连按 1-4 快速刷卡时,并发回调会互相覆盖导致少计
let reviewLogChain = Promise.resolve();
function logReviewToday() {
  const k = dayKey(new Date());
  reviewLogChain = reviewLogChain
    .then(
      () =>
        new Promise((res) => {
          // 回调体也要包住:storage 出错时回调收到 undefined,解构抛错的话 res 永不调用,
          // Promise 悬空、整条链此后所有计数静默卡死
          try {
            chrome.storage.local.get({ reviewLog: {} }, (data) => {
              try {
                const reviewLog = (data && data.reviewLog) || {};
                reviewLog[k] = (reviewLog[k] || 0) + 1;
                chrome.storage.local.set({ reviewLog }, () => {
                  void chrome.runtime.lastError;
                  res();
                });
              } catch {
                res();
              }
            });
          } catch {
            res(); // 扩展重载后上下文失效:本次丢弃,但链要自愈,后续计数不能全废
          }
        })
    )
    .catch(() => {});
}

function renderStats() {
  chrome.storage.local.get({ knownWords: {}, reviewLog: {}, wpmLog: {} }, ({ knownWords, reviewLog, wpmLog }) => {
    const all = Object.values(wordbook);
    const now = Date.now();
    const mastered = all.filter((w) => w.srs && w.srs.interval >= 21).length;
    const learning = all.filter((w) => w.srs && w.srs.reps > 0 && w.srs.interval < 21).length;
    const fresh = all.filter((w) => !w.srs || w.srs.reps === 0).length;
    const due = all.filter((w) => w.srs && w.srs.due <= now).length;
    const awlCount = all.filter((w) => w.awl).length;

    // 连续复习天数(今天没复习则从昨天起算,不打断连击)
    let streak = 0;
    const d = new Date();
    if (!reviewLog[dayKey(d)]) d.setDate(d.getDate() - 1);
    while (reviewLog[dayKey(d)]) {
      streak++;
      d.setDate(d.getDate() - 1);
    }
    const todayCount = reviewLog[dayKey(new Date())] || 0;

    const tiles = [
      ['生词本', all.length, ''],
      ['已掌握', mastered, '间隔≥21天'],
      ['学习中', learning, ''],
      ['新词', fresh, '未复习过'],
      ['今日已复习', todayCount, ''],
      ['待复习', due, ''],
      ['🔥 连续天数', streak, '每天至少复习1个'],
      ['🎓 学术词', awlCount, 'AWL'],
      ['✓ 已认识', Object.keys(knownWords).length, '不再标亮'],
      (() => {
        const all = Object.values(wpmLog).flat();
        const recent = all.slice(-10);
        const avg = recent.length
          ? Math.round(recent.reduce((a, b) => a + b, 0) / recent.length)
          : 0;
        return ['⏱ 阅读速度', avg ? avg + ' WPM' : '—', avg ? `近${recent.length}次均值 · 目标≥200` : '弹窗「阅读测速」开测'];
      })()
    ];
    const tilesEl = $('statTiles');
    tilesEl.innerHTML = '';
    for (const [label, value, note] of tiles) {
      const t = document.createElement('div');
      t.className = 'stat-tile';
      t.innerHTML = `<div class="stat-value">${value}</div><div class="stat-label">${label}</div>` +
        (note ? `<div class="stat-note">${note}</div>` : '');
      tilesEl.appendChild(t);
    }

    // 生词本构成条形
    const barsEl = $('statBars');
    barsEl.innerHTML = '';
    const total = all.length || 1;
    const groups = [
      ['进阶 t2', all.filter((w) => w.tier === 't2').length, '#f5a623'],
      ['高阶 t3', all.filter((w) => w.tier === 't3').length, '#e64a19'],
      ['生僻 t4', all.filter((w) => w.tier === 't4').length, '#7b1fa2'],
      ['🎓 学术词', awlCount, '#1565c0']
    ];
    for (const [label, count, color] of groups) {
      const row = document.createElement('div');
      row.className = 'stat-bar-row';
      const pct = Math.round((count / total) * 100);
      row.innerHTML =
        `<span class="stat-bar-label">${label}</span>` +
        `<span class="stat-bar-track"><span class="stat-bar-fill" style="width:${pct}%;background:${color}"></span></span>` +
        `<span class="stat-bar-count">${count}</span>`;
      barsEl.appendChild(row);
    }
  });
}


// ---------- 雅思口语 Part 2:抽题 → 准备 → 2 分钟独白 → 流利度分析 ----------

const P2_TOPICS = [
  { t: 'Describe a book you have recently read.', p: ['what the book was', 'why you decided to read it', 'what it was about', 'and explain whether you would recommend it to others'] },
  { t: 'Describe a person who has influenced you.', p: ['who this person is', 'how you know them', 'what they have done', 'and explain why they influenced you'] },
  { t: 'Describe a place you would like to visit.', p: ['where it is', 'how you learned about it', 'what you would do there', 'and explain why you want to go'] },
  { t: 'Describe a skill you would like to learn.', p: ['what the skill is', 'why you want to learn it', 'how you would learn it', 'and explain how it would help you'] },
  { t: 'Describe an important decision you have made.', p: ['what the decision was', 'when you made it', 'what the result was', 'and explain why it was important'] },
  { t: 'Describe a piece of technology you find useful.', p: ['what it is', 'how often you use it', 'what you use it for', 'and explain why it is useful'] },
  { t: 'Describe a memorable journey you have taken.', p: ['where you went', 'who you travelled with', 'what happened', 'and explain why it was memorable'] },
  { t: 'Describe a subject you enjoyed studying.', p: ['what the subject was', 'when and where you studied it', 'what it involved', 'and explain why you enjoyed it'] },
  { t: 'Describe a goal you hope to achieve.', p: ['what the goal is', 'when you set it', 'what you are doing to achieve it', 'and explain why it matters to you'] },
  { t: 'Describe a piece of good news you received.', p: ['what the news was', 'how you received it', 'who you shared it with', 'and explain why it was good news'] }
];

let p2Cur = null;
let p2CountTimer = null;
let p2Rec = null;
let p2Recording = false;
let p2Final = '';
let p2StartAt = 0;
let p2EndAt = 0; // 停录时冻结,避免事后点 AI 点评把时长算大
let p2Session = 0; // 作答会话代际:换题/新录音后,旧识别器迟到的收尾结果凭它作废
let p2ShowPending = false; // 停录已展示指标,等识别器 flush 最后一段定稿后需要重渲染

function p2StopTimers() {
  clearInterval(p2CountTimer);
  p2CountTimer = null;
}

function p2StopRec(showResult) {
  p2StopTimers();
  if (p2Recording && !p2EndAt) p2EndAt = Date.now();
  p2Recording = false;
  if (p2Rec) {
    try { p2Rec.stop(); } catch {}
    p2Rec = null;
  }
  $('p2RecBtn').textContent = '🎤 开始作答(2分钟)';
  $('p2RecBtn').classList.remove('recording');
  p2ShowPending = !!showResult;
  if (showResult) p2ShowMetrics();
}

$('p2Draw').addEventListener('click', () => {
  p2StopRec(false);
  // 清掉上一题的作答状态并作废旧识别器:stop() 之后还会异步 flush 一段定稿,
  // 不作废的话旧答案残段会写回 p2Final,配着新题目被送去 AI 点评
  p2Session++;
  p2ShowPending = false;
  p2Final = '';
  p2StartAt = 0;
  p2EndAt = 0;
  p2Cur = P2_TOPICS[Math.floor(Math.random() * P2_TOPICS.length)];
  $('p2Topic').textContent = p2Cur.t;
  const ul = $('p2Points');
  ul.innerHTML = '';
  ['You should say:', ...p2Cur.p].forEach((x, i) => {
    const li = document.createElement('li');
    li.textContent = x;
    if (i === 0) li.style.listStyle = 'none';
    ul.appendChild(li);
  });
  $('p2Timer').textContent = '';
  $('p2Transcript').classList.add('hidden');
  $('p2Metrics').textContent = '';
});

$('p2Prep').addEventListener('click', () => {
  if (!p2Cur) { practiceToast('先抽题'); return; }
  // 作答中不允许开准备倒计时:两者共用定时器,会清掉 2 分钟自动停止的看门狗
  if (p2Recording) { practiceToast('正在作答,先点「提前结束」'); return; }
  p2StopTimers();
  let left = 60;
  $('p2Timer').textContent = `⏳ 准备中:${left} 秒(可在纸上写提纲)`;
  p2CountTimer = setInterval(() => {
    left--;
    if (left <= 0) {
      p2StopTimers();
      $('p2Timer').textContent = '⏰ 准备结束,点「开始作答」!';
      speak('Please start speaking now.');
    } else {
      $('p2Timer').textContent = `⏳ 准备中:${left} 秒`;
    }
  }, 1000);
});

$('p2RecBtn').addEventListener('click', () => {
  if (p2Recording) { p2StopRec(true); return; }
  if (!p2Cur) { practiceToast('先抽题'); return; }
  const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
  if (!SR) { $('p2Timer').textContent = '当前浏览器不支持语音识别'; return; }
  stopSpeak();
  p2StopTimers();
  p2Session++;
  p2ShowPending = false;
  p2Final = '';
  p2StartAt = Date.now();
  p2EndAt = 0;
  p2Recording = true;
  $('p2RecBtn').textContent = '⏹ 提前结束';
  $('p2RecBtn').classList.add('recording');
  $('p2Transcript').classList.add('hidden');
  $('p2Metrics').textContent = '';
  $('p2Timer').textContent = '🎤 剩余 120 秒,请开始作答…';

  const mySession = p2Session;
  let srErrs = 0; // 连续失败计数:识别服务出错时避免无退避的重启风暴
  let srSilence = 0; // 连续 no-speech 计数:静音设备下也不能无限重建识别器
  let p2Live = ''; // 最近一次识别预览(定稿+暂定),倒计时刷新时复用,避免闪烁
  const startRec = () => {
    const rec = new SR();
    p2Rec = rec;
    rec.lang = 'en-US';
    rec.continuous = true;
    rec.interimResults = true;
    rec.onresult = (e) => {
      if (mySession !== p2Session) return; // 已换题/新录音:旧识别器迟到的结果作废
      srErrs = 0;
      srSilence = 0;
      let interim = '';
      for (let i = e.resultIndex; i < e.results.length; i++) {
        if (e.results[i].isFinal) p2Final += e.results[i][0].transcript + ' ';
        else interim += e.results[i][0].transcript;
      }
      p2Live = p2Final + interim;
      if (!p2Recording) {
        // 停录后的收尾定稿:并入文本;指标已展示过则用补全后的文本重渲染,
        // 保证屏上指标与之后 AI 点评用的是同一份 transcript
        if (p2ShowPending) p2ShowMetrics();
        return;
      }
      const left = Math.max(0, 120 - Math.floor((Date.now() - p2StartAt) / 1000));
      $('p2Timer').textContent = `🎤 剩余 ${left} 秒 | ${p2Live.slice(-60)}`;
    };
    rec.onerror = (e) => {
      if (mySession !== p2Session) return;
      if (e.error === 'not-allowed' || e.error === 'service-not-allowed' || e.error === 'audio-capture') {
        $('p2Timer').textContent =
          e.error === 'audio-capture' ? '没有可用的麦克风,请检查设备' : '麦克风权限被拒绝,请在地址栏左侧允许';
        p2StopRec(false);
        return;
      }
      if (e.error === 'no-speech') {
        // 停顿思考属正常,阈值放宽;但麦克风被系统静音时会高频复发,也不能无限重建
        if (++srSilence >= 8) {
          $('p2Timer').textContent = '一直没有听到声音,请检查麦克风是否被静音';
          p2StopRec(p2Final.trim().length > 0);
        }
        return;
      }
      // network / aborted 等:计数,连续 3 次仍无识别结果就放弃,不再无限重启
      if (++srErrs >= 3) {
        $('p2Timer').textContent = '语音识别连续失败(网络原因?),已停止';
        p2StopRec(p2Final.trim().length > 0);
      }
    };
    rec.onend = () => {
      // 浏览器会在静默后自动断开:未到时且仍在作答则续接
      if (mySession === p2Session && p2Recording && Date.now() - p2StartAt < 120000) startRec();
    };
    try {
      rec.start();
    } catch {
      // 与旧实例释放麦克风撞车等场景:不能让界面停在"正在录"而实际没人听
      p2StopRec(p2Final.trim().length > 0);
      $('p2Timer').textContent = '录音启动失败,请重试';
    }
  };
  startRec();

  p2CountTimer = setInterval(() => {
    const left = 120 - Math.floor((Date.now() - p2StartAt) / 1000);
    if (left <= 0) { p2StopRec(true); return; }
    // 静默期 onresult 不来,倒计时也要走字;复用最近预览避免与 onresult 抢着闪烁
    const tail = p2Live ? ` | ${p2Live.slice(-60)}` : ',请继续…';
    $('p2Timer').textContent = `🎤 剩余 ${left} 秒${tail}`;
  }, 1000);
});

function p2ShowMetrics() {
  const durSec = Math.max(1, Math.round(((p2EndAt || Date.now()) - p2StartAt) / 1000));
  const words = normWords(p2Final);
  if (!words.length) {
    $('p2Metrics').textContent = '没有识别到内容,请检查麦克风后再试。';
    return;
  }
  const wpm = Math.round(words.length / (durSec / 60));
  const fillers = (p2Final.match(/\b(um+|uh+|er+|erm|hmm)\b/gi) || []).length;
  const unique = new Set(words).size;
  const ttr = Math.round((unique / words.length) * 100);
  const longWords = words.filter((w) => w.length >= 7).length;
  const wpmNote = wpm >= 120 && wpm <= 170 ? '✅ 语速理想' : wpm < 120 ? '偏慢(目标 120-170)' : '偏快,注意清晰度';
  $('p2Transcript').textContent = p2Final.trim();
  $('p2Transcript').classList.remove('hidden');
  $('p2Metrics').textContent =
    `时长 ${Math.floor(durSec / 60)}分${durSec % 60}秒 · ${words.length} 词\n` +
    `语速:${wpm} WPM(${wpmNote})\n` +
    `填充词(um/uh/er):${fillers} 次${fillers > 5 ? ' — 偏多,试着用停顿代替' : ''}\n` +
    `词汇多样性:${ttr}%(不同词 ${unique} 个)· 长词(≥7字母):${longWords} 个`;
}

$('p2AiBtn').addEventListener('click', () => {
  if (!p2Cur || !p2Final.trim()) { practiceToast('先完成一次作答'); return; }
  const mySession = p2Session; // 换题/新录音后,迟到的点评一律作废,不许贴到新题下面
  p2ShowPending = false; // 之后迟到的识别 flush 只并入文本,不再重刷界面盖掉点评/进度提示
  $('p2Metrics').textContent = '🤖 AI 考官点评中…(约十秒)';
  chrome.runtime.sendMessage(
    { type: 'llm-part2', topic: p2Cur.t, transcript: p2Final.trim() },
    (resp) => {
      if (mySession !== p2Session) return;
      if (chrome.runtime.lastError || !resp) { $('p2Metrics').textContent = '⚠️ 后台无响应'; return; }
      if (!resp.ok) {
        $('p2Metrics').textContent = /NO_KEY/.test(resp.error || '')
          ? '🤖 未配置 AI:插件弹窗底部「AI 增强」填入 Key 即可'
          : '⚠️ ' + resp.error;
        return;
      }
      p2ShowMetrics();
      $('p2Metrics').textContent += '\n\n——— AI 考官点评 ———\n' + resp.text;
    }
  );
});
