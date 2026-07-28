// 内容脚本:双语对照注入 + 词汇难度分级高亮

(() => {
  if (window.__biTransLoaded) return;
  window.__biTransLoaded = true;

  async function boot() {

  const BLOCK_SELECTOR =
    'p, h1, h2, h3, h4, h5, h6, li, blockquote, dd, dt, figcaption, td, th, caption, summary';
  const SKIP_TAGS = new Set([
    'SCRIPT', 'STYLE', 'NOSCRIPT', 'CODE', 'PRE', 'KBD', 'SAMP', 'TEXTAREA',
    'INPUT', 'SELECT', 'BUTTON', 'SVG', 'MATH', 'CANVAS', 'IFRAME'
  ]);

  const settings = {
    targetLang: 'zh-CN',
    highlightTiers: { t2: true, t3: true, t4: true }, // 默认高亮进阶及以上
    awl: true, // 学术/考纲词(AWL)专用高亮层
    bilingual: true,
    displayMode: 'always' // always | hover(遮罩) | smart(只翻译含高阶词的句子, i+1)
  };

  let translating = false;
  let translateGen = 0; // 取消令牌:stopAll 递增即中止进行中的整页翻译
  let extDisabled = false; // 总开关休眠:收到 ext-disable 后本页所有功能静默
  let wordTooltip = null;
  // 个人词汇状态(storage.local 持久化,onChanged 实时同步)
  let knownWords = {}; // 用户标记"我认识"的词(按 lemma 存),不再高亮
  let wordbookIdx = {}; // 生词本索引 lemma -> {due},用于全网复现高亮

  // ---------- 工具 ----------

  function getTier(word) {
    const w = word.toLowerCase();
    if (VOCAB_TIERS.t1.has(w)) return 't1';
    if (VOCAB_TIERS.t2.has(w)) return 't2';
    if (VOCAB_TIERS.t3.has(w)) return 't3';
    // 简单词形还原:复数/过去式/进行时归到原形
    for (const base of lemmaCandidates(w)) {
      if (VOCAB_TIERS.t1.has(base)) return 't1';
      if (VOCAB_TIERS.t2.has(base)) return 't2';
      if (VOCAB_TIERS.t3.has(base)) return 't3';
    }
    return 't4';
  }

  // 统一词形归一:studies/studied/study 归到同一个 key,
  // 生词本、已知词、AWL 匹配全链路用它,避免同一词族存成多张卡
  function lemmaOf(word) {
    const w = word.toLowerCase();
    const inAnyList = (x) =>
      VOCAB_TIERS.t1.has(x) || VOCAB_TIERS.t2.has(x) || VOCAB_TIERS.t3.has(x) ||
      (window.VOCAB_AWL && VOCAB_AWL.has(x));
    if (inAnyList(w)) return w;
    for (const base of lemmaCandidates(w)) {
      if (inAnyList(base)) return base;
    }
    return w;
  }

  function isAwl(word) {
    if (!window.VOCAB_AWL) return false;
    const w = word.toLowerCase();
    if (VOCAB_AWL.has(w)) return true;
    for (const base of lemmaCandidates(w)) {
      if (VOCAB_AWL.has(base)) return true;
    }
    return false;
  }

  // 注意:屈折形可能本身也在词频表里(websites 和 website 都在),
  // 所以除 lemmaOf 外还要遍历全部还原候选,才能命中按原形存的记录
  function personalHit(map, word) {
    const w = word.toLowerCase();
    if (map[w]) return map[w];
    const lm = lemmaOf(w);
    if (map[lm]) return map[lm];
    for (const base of lemmaCandidates(w)) {
      if (map[base]) return map[base];
    }
    return null;
  }

  function isKnown(word) {
    return !!personalHit(knownWords, word);
  }

  function savedEntry(word) {
    return personalHit(wordbookIdx, word);
  }

  // 加载并跟踪个人词汇状态
  function refreshPersonalSets(cb) {
    try {
      chrome.storage.local.get({ knownWords: {}, wordbook: {} }, (res) => {
        knownWords = res.knownWords || {};
        wordbookIdx = {};
        for (const [w, item] of Object.entries(res.wordbook || {})) {
          wordbookIdx[w] = { due: item && item.srs ? item.srs.due : 0 };
        }
        if (cb) cb();
      });
    } catch (e) {
      ctxDead = true;
      if (cb) cb();
    }
  }

  function lemmaCandidates(w) {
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

  // 扩展更新后,旧页面的内容脚本会变成"孤儿":chrome API 同步抛错。
  // 记录该状态,把静默失败变成给用户的明确提示(刷新页面即可恢复)。
  let ctxDead = false;

  function sendTranslate(text) {
    return new Promise((resolve) => {
      try {
        chrome.runtime.sendMessage(
          { type: 'translate', text, tl: settings.targetLang },
          (resp) => {
            if (chrome.runtime.lastError || !resp || !resp.ok) resolve(null);
            else resolve(resp.result);
          }
        );
      } catch (e) {
        ctxDead = true;
        resolve(null);
      }
    });
  }

  function isVisible(el) {
    const style = getComputedStyle(el);
    return style.display !== 'none' && style.visibility !== 'hidden';
  }

  // 深度查询:递归进入 open Shadow DOM(Web Components 站点的正文藏在 shadowRoot 里)
  function queryAllDeep(selector, scope) {
    const out = [];
    const visit = (root) => {
      out.push(...root.querySelectorAll(selector));
      for (const el of root.querySelectorAll('*')) {
        if (el.shadowRoot) visit(el.shadowRoot);
      }
    };
    const base = scope || document.body;
    if (base) visit(base);
    return out;
  }

  function blockQualifies(el, minLen) {
    if (el.closest('[data-bitrans]')) return false; // 跳过我们注入的译文
    if (SKIP_TAGS.has(el.tagName)) return false;
    if (el.isContentEditable) return false; // 跳过富文本编辑器,避免污染用户可编辑内容
    if (!isVisible(el)) return false;
    const text = el.innerText ? el.innerText.trim() : '';
    if (text.length < minLen) return false;
    if (!/[a-zA-Z]{2,}/.test(text)) return false; // 无字母内容跳过
    return true;
  }

  // 兜底:很多站点正文不用 <p> 而是裸 <div>——收集不含任何块级子元素的"叶子容器"
  // skipDone:翻译路径跳过已翻译的块;朗读/提取路径必须包含它们(否则翻译过的内容读不出)
  const CONTAINER_SELECTOR = 'div, section, article';
  function collectLeafDivs(exclude, skipDone, scope) {
    const out = [];
    for (const el of queryAllDeep(CONTAINER_SELECTOR, scope)) {
      if (exclude.has(el)) continue;
      if (skipDone && el.dataset.bitransDone) continue;
      // 含块级或容器子元素的不是叶子,内层会被单独收集
      if (el.querySelector(BLOCK_SELECTOR) || el.querySelector(CONTAINER_SELECTOR)) continue;
      if (!blockQualifies(el, 30)) continue; // 更高门槛,过滤按钮/菜单等短文本
      const text = el.innerText.trim();
      if ((text.match(/\s+/g) || []).length < 4) continue; // 少于 5 个词的不算正文
      out.push(el);
    }
    return out;
  }

  // 万能兜底:不认标签,按"渲染出来是块级"归组文本节点。
  // 覆盖 archive.ph 等重写过 DOM 的站点、自定义元素(<x-para>)、非标准结构。
  const BLOCKISH = new Set([
    'block', 'flex', 'grid', 'list-item', 'table-cell', 'table-caption', 'flow-root'
  ]);

  function universalCollect(existing, scope) {
    const existingArr = [...existing];
    const displayCache = new Map();
    const displayOf = (el) => {
      let d = displayCache.get(el);
      if (d === undefined) {
        d = getComputedStyle(el).display;
        displayCache.set(el, d);
      }
      return d;
    };

    const groups = new Map(); // 块级"归属"元素 -> 累计英文文本长度
    const base = scope || document.body;
    const roots = [base];
    for (const el of base.querySelectorAll('*')) {
      if (el.shadowRoot) roots.push(el.shadowRoot);
    }
    for (const root of roots) {
      const tw = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
        acceptNode(n) {
          if (!/[a-zA-Z]{3,}/.test(n.nodeValue)) return NodeFilter.FILTER_REJECT;
          const p = n.parentElement;
          if (!p || SKIP_TAGS.has(p.tagName)) return NodeFilter.FILTER_REJECT;
          if (p.isContentEditable) return NodeFilter.FILTER_REJECT;
          if (p.closest('[data-bitrans],[data-bitrans-ui],.bitrans-tooltip,.bitrans-readbar,.bitrans-subtitle,.bitrans-toast')) {
            return NodeFilter.FILTER_REJECT;
          }
          return NodeFilter.FILTER_ACCEPT;
        }
      });
      while (tw.nextNode()) {
        const node = tw.currentNode;
        let home = node.parentElement;
        while (home && home !== document.body && home !== root.host) {
          if (BLOCKISH.has(displayOf(home))) break;
          home = home.parentElement;
        }
        if (!home || home === document.body) continue;
        groups.set(home, (groups.get(home) || 0) + node.nodeValue.trim().length);
      }
    }

    const out = [];
    for (const [el, len] of groups) {
      if (len < 25) continue; // 过短的(按钮/标签)跳过
      if (existing.has(el)) continue;
      if (existingArr.some((b) => el.contains(b) || b.contains(el))) continue; // 与已收集块嵌套
      if (!isVisible(el)) continue;
      out.push(el);
    }
    // 组内嵌套只留最内层
    return out.filter((el) => !out.some((other) => other !== el && el.contains(other)));
  }

  // 收集需要翻译的块级元素(避免嵌套重复:li 里有 p 时只取内层)
  function collectBlocks() {
    const blocks = [];
    for (const el of queryAllDeep(BLOCK_SELECTOR)) {
      if (el.dataset.bitransDone) continue;
      if (el.querySelector(BLOCK_SELECTOR)) continue; // 有子块级元素则跳过外层
      if (!blockQualifies(el, 8)) continue;
      blocks.push(el);
    }
    blocks.push(...collectLeafDivs(new Set(blocks), true));
    blocks.push(
      ...universalCollect(new Set(blocks)).filter((el) => !el.dataset.bitransDone)
    );
    return blocks;
  }

  // ---------- 双语对照 ----------

  // 批量翻译:多段合并为一次请求(请求数约降 10 倍,避免免费接口限流)
  function sendTranslateBatch(texts) {
    return new Promise((resolve) => {
      try {
        chrome.runtime.sendMessage(
          { type: 'translate-batch', texts, tl: settings.targetLang },
          (resp) => {
            if (chrome.runtime.lastError || !resp || !resp.ok) resolve(null);
            else resolve(resp.results);
          }
        );
      } catch (e) {
        ctxDead = true;
        resolve(null);
      }
    });
  }

  function injectTranslation(el, text, translated) {
    if (!translated || translated.trim() === text) return;
    const node = document.createElement('div');
    node.setAttribute('data-bitrans', '1');
    node.className = 'bitrans-translation';
    if (settings.displayMode === 'hover') node.classList.add('bitrans-masked');
    node.textContent = translated;
    const speakBtn = document.createElement('span');
    speakBtn.className = 'bitrans-speak';
    speakBtn.textContent = '🔊';
    speakBtn.title = '朗读英文原文';
    speakBtn.addEventListener('click', (ev) => {
      ev.stopPropagation();
      stopReading(); // 单段朗读优先,先退出整页连读
      speak(text);
    });
    node.prepend(speakBtn);
    // 表格单元格内直接附加,其他情况插到元素之后
    if (el.tagName === 'TD' || el.tagName === 'TH' || el.tagName === 'LI') {
      el.appendChild(node);
    } else {
      el.insertAdjacentElement('afterend', node);
    }
  }

  async function translatePage() {
    if (translating) return;
    translating = true;
    const myGen = ++translateGen;
    const alive = () => translating && myGen === translateGen;
    try {
      const blocks = collectBlocks();
      // 先统一标记 + 标亮,再筛出需要翻译的
      const jobs = [];
      for (const el of blocks) {
        const text = el.innerText.trim().slice(0, 4500);
        el.dataset.bitransDone = '1';
        if (!el.dataset.bitransHl) {
          el.dataset.bitransHl = '1';
          highlightWords(el);
        }
        if (!settings.bilingual) continue;
        // 智能模式(i+1):不含高阶/生僻词的句子视为已可理解,不翻译
        if (settings.displayMode === 'smart' && !hasHardWord(text)) continue;
        jobs.push({ el, text });
      }

      // 按字符预算分组,一组一个批量请求
      const groups = [];
      let cur = [];
      let curLen = 0;
      for (const job of jobs) {
        if (cur.length >= 20 || (curLen + job.text.length > 2500 && cur.length)) {
          groups.push(cur);
          cur = [];
          curLen = 0;
        }
        cur.push(job);
        curLen += job.text.length;
      }
      if (cur.length) groups.push(cur);

      for (const group of groups) {
        if (!alive()) return; // 被一键停止中止
        let results = await sendTranslateBatch(group.map((j) => j.text));
        if (!alive()) return;
        if (!results) {
          // 批量失败:退回逐段(沿用单段双通道回退)
          results = [];
          for (const j of group) results.push(await sendTranslate(j.text));
        }
        group.forEach((j, i) => injectTranslation(j.el, j.text, results[i]));
      }
    } finally {
      if (myGen === translateGen) translating = false;
    }
  }

  function removeTranslations() {
    document.querySelectorAll('[data-bitrans]').forEach((n) => n.remove());
    document.querySelectorAll('[data-bitrans-done]').forEach((el) => {
      delete el.dataset.bitransDone;
    });
    document.querySelectorAll('[data-bitrans-hl]').forEach((el) => {
      delete el.dataset.bitransHl;
    });
    document.querySelectorAll('.bitrans-word').forEach((span) => {
      span.replaceWith(document.createTextNode(span.textContent));
    });
    document.body.normalize();
  }

  // ---------- 词汇高亮 ----------

  function highlightWords(rootEl) {
    const enabled = Object.entries(settings.highlightTiers)
      .filter(([, v]) => v)
      .map(([k]) => k);
    // 注意:即使难度档全关,已收藏词(复现高亮)和 AWL 层也要标出,所以不能整体提前返回

    const walker = document.createTreeWalker(rootEl, NodeFilter.SHOW_TEXT, {
      acceptNode(node) {
        const p = node.parentElement;
        if (!p || SKIP_TAGS.has(p.tagName)) return NodeFilter.FILTER_REJECT;
        if (p.isContentEditable) return NodeFilter.FILTER_REJECT; // 不碰可编辑区域
        if (p.closest('.bitrans-word,[data-bitrans]')) return NodeFilter.FILTER_REJECT;
        if (!/[a-zA-Z]{3,}/.test(node.nodeValue)) return NodeFilter.FILTER_REJECT;
        return NodeFilter.FILTER_ACCEPT;
      }
    });

    const textNodes = [];
    while (walker.nextNode()) textNodes.push(walker.currentNode);

    for (const node of textNodes) {
      const text = node.nodeValue;
      const re = /[a-zA-Z][a-zA-Z'-]{2,}/g;
      let match;
      let last = 0;
      const frag = document.createDocumentFragment();
      let changed = false;

      while ((match = re.exec(text)) !== null) {
        const word = match[0].replace(/^['-]+|['-]+$/g, '');
        if (word.length < 3) continue;
        const saved = savedEntry(word); // 已收藏:任何页面复现高亮(偶遇式复习)
        const awl = settings.awl && isAwl(word); // 学术/考纲词专属层
        const tier = getTier(word);
        if (isKnown(word) && !saved) continue; // 用户已认识:不再打扰
        if (!saved && !awl && !enabled.includes(tier)) continue;
        changed = true;
        if (match.index > last) {
          frag.appendChild(document.createTextNode(text.slice(last, match.index)));
        }
        const span = document.createElement('span');
        let cls = `bitrans-word bitrans-${tier}`;
        if (awl) cls += ' bitrans-awl';
        if (saved) {
          cls += ' bitrans-saved';
          if (saved.due && saved.due <= Date.now()) cls += ' bitrans-due';
        }
        span.className = cls;
        span.textContent = match[0];
        span.dataset.word = word.toLowerCase();
        frag.appendChild(span);
        last = match.index + match[0].length;
      }
      if (changed) {
        if (last < text.length) {
          frag.appendChild(document.createTextNode(text.slice(last)));
        }
        node.parentNode.replaceChild(frag, node);
      }
    }
  }

  // ---------- 一键朗读整页:自动逐段连读 + 当前段高亮 + 滚动跟随 ----------

  let reading = false;
  let readGen = 0; // 代际 token,防止旧循环复活
  let readBar = null;
  let readBarInfo = null;
  let readingEl = null;

  const sleepMs = (ms) => new Promise((r) => setTimeout(r, ms));

  // 取纯正文(剔除我们注入的译文/按钮)
  function blockText(el) {
    if (!el.querySelector('[data-bitrans]')) return (el.innerText || '').trim();
    const clone = el.cloneNode(true);
    clone.querySelectorAll('[data-bitrans]').forEach((n) => n.remove());
    return (clone.textContent || '').replace(/\s+/g, ' ').trim();
  }

  function setReadingHighlight(el) {
    clearReadingHighlight();
    readingEl = el;
    el.classList.add('bitrans-reading');
  }

  function clearReadingHighlight() {
    if (readingEl) {
      readingEl.classList.remove('bitrans-reading');
      readingEl = null;
    }
  }

  let readingPaused = false;
  let readJumpTo = null; // 请求跳到的段落下标
  let readCurIdx = -1;
  let readPauseBtn = null;
  // 本帧标识:广播 stop-reading 时用来跳过发起帧自己,避免刚起的朗读被自己停掉
  const frameNonce = Math.random().toString(36).slice(2);

  function sendTts(type) {
    try {
      chrome.runtime.sendMessage({ type }, () => chrome.runtime.lastError);
    } catch {}
  }

  function setReadPaused(p) {
    readingPaused = p;
    if (readPauseBtn) readPauseBtn.textContent = p ? '▶ 继续' : '⏸ 暂停';
    if (p) {
      sendTts('tts-pause');
      // 只碰本插件自己的本地语音,别把宿主网页的 Web Speech 也暂停了
      if (localSpeaking) { try { speechSynthesis.pause(); } catch {} }
    } else {
      sendTts('tts-resume');
      if (localSpeaking) { try { speechSynthesis.resume(); } catch {} }
    }
  }

  function requestReadJump(delta) {
    if (!reading) return;
    // 已有未处理的跳段请求时按它累加:400ms 内连点 ⏭⏭ 应前进两段而不是一段
    // 下限钳到 0:狂按 ⏮ 攒出大负数后再按 ⏭ 会显得"失灵"
    readJumpTo = Math.max(0, (readJumpTo != null ? readJumpTo : readCurIdx) + delta);
    if (readingPaused) setReadPaused(false);
    stopSpeak(); // 结束当前段,循环随即跳转
  }

  function showReadBar() {
    if (!readBar) {
      readBar = document.createElement('div');
      readBar.className = 'bitrans-readbar';
      readBar.setAttribute('data-bitrans-ui', '1');
      const prevBtn = document.createElement('button');
      prevBtn.className = 'rb-sec';
      prevBtn.textContent = '⏮';
      prevBtn.title = '上一段';
      prevBtn.addEventListener('click', () => requestReadJump(-1));
      readPauseBtn = document.createElement('button');
      readPauseBtn.className = 'rb-sec';
      readPauseBtn.textContent = '⏸ 暂停';
      readPauseBtn.addEventListener('click', () => setReadPaused(!readingPaused));
      const nextBtn = document.createElement('button');
      nextBtn.className = 'rb-sec';
      nextBtn.textContent = '⏭';
      nextBtn.title = '下一段';
      nextBtn.addEventListener('click', () => requestReadJump(1));
      const btn = document.createElement('button');
      btn.textContent = '⏹ 停止';
      btn.addEventListener('click', () => stopReading('朗读已停止'));
      readBarInfo = document.createElement('span');
      readBarInfo.className = 'bitrans-readbar-info';
      readBar.append(prevBtn, readPauseBtn, nextBtn, btn, readBarInfo);
      document.body.appendChild(readBar);
    }
    // 复位暂停态;未暂停时不走 setReadPaused,免得平白发一条 tts-resume 惊醒残留音频
    if (readingPaused) setReadPaused(false);
    else if (readPauseBtn) readPauseBtn.textContent = '⏸ 暂停';
    readBar.style.display = 'flex';
  }

  function hideReadBar() {
    if (readBar) readBar.style.display = 'none';
  }

  // 开读前让本页其他帧先停:顶层帧与 iframe 各起一个读循环时,会经由后台的
  // 抢占补发 ended 互相打醒形成乒乓(离屏播放器是全局单例)。发起帧凭 nonce 跳过自己
  function withOtherFramesStopped(fn) {
    try {
      chrome.runtime.sendMessage({ type: 'stop-other-frames', nonce: frameNonce }, () => {
        void chrome.runtime.lastError;
        fn();
      });
    } catch {
      fn();
    }
  }

  function stopReading(toastMsg) {
    if (!reading) return;
    reading = false;
    readGen++;
    readJumpTo = null;
    // 直接复位暂停态,不走 setReadPaused(false):那会发 tts-resume 把暂停中的音频惊醒一瞬,
    // 随后 stopSpeak 的 tts-stop 才停——用户会听到"蹦"一下
    readingPaused = false;
    if (readPauseBtn) readPauseBtn.textContent = '⏸ 暂停';
    clearReadingHighlight();
    hideReadBar();
    stopSpeak();
    if (toastMsg) showToast(toastMsg);
  }

  // 一键停止:中止朗读/整页翻译/单段发音,并收起所有浮层
  function stopAll(opts = {}) {
    const wasBusy =
      reading ||
      translating ||
      activeTtsReq != null ||
      // 只算本插件自己的本地语音:网页自己的 Web Speech 我们不停,也就不该谎报"已停止"
      (localSpeaking && typeof speechSynthesis !== 'undefined' && speechSynthesis.speaking);
    // 取消进行中的整页翻译
    translateGen++;
    translating = false;
    // 停朗读(内部会 stopSpeak)+ 停独立发音
    stopReading();
    stopSpeak();
    // 强制停止:普通 tts-stop 会被后台的归属校验拦掉(音频可能属于别的标签页),
    // 用户按下"一键停止"时要全局停——后台还会顺带让音频归属页的读循环也停下
    try {
      chrome.runtime.sendMessage({ type: 'tts-stop', force: true }, () => chrome.runtime.lastError);
    } catch {}
    // 收起浮层
    hideReadFromBtn();
    hideTooltip();
    if (opts.toast && wasBusy) showToast('⏹ 已停止');
    return wasBusy;
  }

  // opts: {blocks?, startIdx?, firstText?} —— 支持「从选中句子开始朗读」
  async function readPage(opts = {}) {
    if (reading) stopReading(); // 重新发起时从新位置重启
    reading = true;
    const myGen = ++readGen;
    const alive = () => reading && myGen === readGen;

    const blocks = opts.blocks || collectAllBlocks();
    if (!blocks.length) {
      reading = false;
      showToast('没有找到可朗读的正文');
      return;
    }
    const startIdx = Math.max(0, opts.startIdx || 0);
    showReadBar();
    for (let i = startIdx; i < blocks.length; i++) {
      if (!alive()) return;
      // readCurIdx 必须在闸门前更新:暂停等待期间按 ⏮/⏭ 是按"即将播的这段"为基准算目标
      readCurIdx = i;
      const el = blocks[i];
      let text = i === startIdx && opts.firstText ? opts.firstText : blockText(el);
      text = text.slice(0, 2000);
      if (!/[a-zA-Z]{2,}/.test(text)) continue;
      // 进度/高亮也在闸门前更新:暂停悬在段间时,视觉锚点要与 ⏮/⏭ 的基准一致
      if (readBarInfo) readBarInfo.textContent = `第 ${i + 1} / ${blocks.length} 段`;
      try {
        el.scrollIntoView({ behavior: 'smooth', block: 'center' });
      } catch {}
      setReadingHighlight(el);
      // 暂停闸门:上一段结束后恰好按了暂停时,不能继续推进下一段(跳段请求会先解除暂停)
      while (readingPaused && alive()) await sleepMs(200);
      if (!alive()) return;
      // 闸门放行后先消费跳段请求(暂停中按的 ⏮/⏭),否则会先把当前段播一遍才跳
      if (readJumpTo != null) {
        i = Math.max(startIdx, Math.min(blocks.length - 1, readJumpTo)) - 1;
        readJumpTo = null;
        continue;
      }
      // 单段最长等 90 秒(暂停期间不计时),防止意外事件丢失卡死整个循环
      {
        let spoken = false;
        // 双臂兜底:speak 理论上不 reject,但上下文失效等意外不能让整页连读每段干等 90 秒
        speak(text).then(
          (why) => {
            // 本段合成期间被别处抢播(superseded):没出过声,不能白丢——重试本段
            if (why === 'superseded' && readJumpTo == null) readJumpTo = i;
            spoken = true;
          },
          () => { spoken = true; }
        );
        let waited = 0;
        while (!spoken && waited < 90000 && alive()) {
          await sleepMs(400);
          if (!readingPaused) waited += 400;
        }
      }
      if (!alive()) return;
      // 处理 ⏮/⏭ 跳段请求
      if (readJumpTo != null) {
        i = Math.max(startIdx, Math.min(blocks.length - 1, readJumpTo)) - 1;
        readJumpTo = null;
      }
    }
    if (alive()) stopReading('✅ 整页朗读完毕');
  }

  // ---------- 从选中的句子开始朗读 ----------

  let readFromBtn = null;

  // 选区节点 → 所在正文块的下标(选在译文上时映射回原文块)
  function findBlockIndex(node, blocks) {
    let el = node && (node.nodeType === 1 ? node : node.parentElement);
    if (!el) return -1;
    const trans = el.closest && el.closest('[data-bitrans]');
    if (trans) el = trans.previousElementSibling || trans.parentElement;
    if (!el) return -1;
    for (let i = 0; i < blocks.length; i++) {
      if (blocks[i] === el || blocks[i].contains(el)) return i;
    }
    // 选在容器上:取其中第一个正文块
    for (let i = 0; i < blocks.length; i++) {
      if (el.contains(blocks[i])) return i;
    }
    return -1;
  }

  // 从块文本中定位选中内容所在句子的起点,返回该句起往后的文本
  function textFromSentence(blockEl, selText) {
    const full = blockText(blockEl);
    const norm = (s) => s.replace(/\s+/g, ' ');
    const fullN = norm(full);
    const probe = norm(selText).trim().slice(0, 60);
    const pos = probe ? fullN.indexOf(probe) : -1;
    if (pos <= 0) return full;
    let start = 0;
    const re = /[.!?]["')\]]*\s+/g;
    let m;
    while ((m = re.exec(fullN)) !== null) {
      const b = m.index + m[0].length;
      if (b <= pos) start = b;
      else break;
    }
    return fullN.slice(start);
  }

  function startReadingFrom(node, selText) {
    hideReadFromBtn();
    const blocks = collectAllBlocks();
    const idx = findBlockIndex(node, blocks);
    if (idx < 0) {
      showToast('请在正文段落中选择文字');
      return;
    }
    withOtherFramesStopped(() =>
      readPage({
        blocks,
        startIdx: idx,
        firstText: textFromSentence(blocks[idx], selText)
      })
    );
  }

  // ---------- 长难句切分(规则式:从属词/标点/括号定位边界 + 成分标签) ----------

  const SUB_LABEL = {
    which: '定语从句', who: '定语从句', whom: '定语从句', whose: '定语从句',
    that: '从句', where: '地点/定语', when: '时间状语', while: '时间/对比',
    although: '让步状语', though: '让步状语', because: '原因状语', since: '原因/时间',
    if: '条件状语', unless: '条件状语', whereas: '对比', after: '时间状语',
    before: '时间状语', as: '方式/原因', until: '时间状语', once: '时间状语',
    whether: '是否从句', than: '比较'
  };
  const PREPS = new Set(['in','on','at','with','by','for','under','over','through','despite','during','between','among','without','within','across','against','toward','towards','into','onto','from','about','via','amid','beyond']);
  const COORD = new Set(['and', 'but', 'or', 'yet', 'nor']);

  function chunkOneSentence(sentence) {
    const s = sentence.replace(/\s+/g, ' ').trim();
    const words = s.split(' ');
    if (words.length < 8) return null; // 短句不值得拆

    const chunks = [];
    let cur = [];
    let curIndent = 0;
    let parenDepth = 0;
    const flush = (forceParen) => {
      if (cur.length) chunks.push({ words: cur, indent: curIndent, paren: forceParen || parenDepth > 0 });
      cur = [];
    };
    const bare = (w) => w.toLowerCase().replace(/[^a-z'-]/g, '');

    for (let i = 0; i < words.length; i++) {
      const w = words[i];
      if (w.includes('(')) { flush(); parenDepth++; curIndent = 2; }
      const b = bare(w);
      // 从属词开启新块(前块至少 3 词,避免碎片)
      if (SUB_LABEL[b] && cur.length >= 2) { flush(); curIndent = parenDepth > 0 ? 2 : 1; }
    else if (COORD.has(b) && cur.length >= 4 && words.length - i >= 4) {
      flush();
      curIndent = parenDepth > 0 ? 2 : 0; // 并列分句与主干同层
    }
      cur.push(w);
      if (w.includes(')')) { parenDepth = Math.max(0, parenDepth - 1); flush(true); curIndent = 0; continue; }
      // 标点收尾断块
      if (/[,;:]$/.test(w) || /[—–]$/.test(w)) { flush(); curIndent = parenDepth > 0 ? 2 : 0; }
    }
    flush();

    // 合并过小的块(<3 词)到前块
    const merged = [];
    for (const c of chunks) {
      if (c.words.length < 3 && merged.length && merged[merged.length-1].paren === c.paren) {
        merged[merged.length - 1].words.push(...c.words);
      } else merged.push(c);
    }
    if (merged.length < 2) return null; // 拆不出层次

    // 打标签
    return merged.map((c, i) => {
      let label = '';
      let connector = '';
      const first = bare(c.words[0]);
      const second = c.words[1] ? bare(c.words[1]) : '';
      const head = ['and','but','or','so','yet'].includes(first) && SUB_LABEL[second] ? second : first;
      if (c.paren) label = '插入语';
      else if (SUB_LABEL[head]) { label = SUB_LABEL[head]; connector = head; }
      else if (COORD.has(first)) { label = '并列'; connector = first; }
    else if (PREPS.has(first)) label = '介词短语';
      else if (first === 'to') label = '不定式';
      else if (/ing$/.test(first) && first.length > 5) label = '分词短语';
      else if (i === 0) label = '主干';
      return { text: c.words.join(' '), label, connector, indent: c.indent };
    });
  }

  // 选区可能包含多个句子:逐句拆,拆不动的句子整句成块
  function chunkSentence(text) {
    const s = text.replace(/\s+/g, ' ').trim();
    const sentences = s.split(/(?<=[.!?])\s+(?=[A-Z"'(])/);
    const out = [];
    for (const sent of sentences) {
      const chunks = chunkOneSentence(sent);
      if (chunks) out.push(...chunks);
      else if (sentences.length > 1) {
        out.push({ text: sent, label: '整句', connector: '', indent: 0 });
      }
    }
    return out.length >= 2 ? out : null;
  }

  let selTransBubble = null; // 划词翻译气泡

  function showSelTranslation(x, y, text) {
    if (!selTransBubble) {
      selTransBubble = document.createElement('div');
      selTransBubble.className = 'bitrans-seltrans';
      selTransBubble.setAttribute('data-bitrans-ui', '1');
      document.body.appendChild(selTransBubble);
    }
    selTransBubble.textContent = text;
    selTransBubble.style.left = Math.max(4, Math.min(x, window.scrollX + window.innerWidth - 340)) + 'px';
    selTransBubble.style.top = y + 'px';
    selTransBubble.style.display = 'block';
  }

  function hideSelTranslation() {
    if (selTransBubble) selTransBubble.style.display = 'none';
  }

  // 长难句切分结果:分层块 + 逐块中文对照
  function showBreakdown(x, y, chunks, translations, fullTrans) {
    if (!selTransBubble) showSelTranslation(x, y, ''); // 确保容器存在
    const bubble = selTransBubble;
    bubble.innerHTML = '';

    if (fullTrans) {
      const head = document.createElement('div');
      head.className = 'bitrans-chunk-full';
      head.textContent = fullTrans;
      bubble.appendChild(head);
    }

    chunks.forEach((c, i) => {
      const row = document.createElement('div');
      row.className = 'bitrans-chunk';
      row.style.marginLeft = c.indent * 14 + 'px';

      const en = document.createElement('div');
      en.className = 'bitrans-chunk-en';
      if (c.label) {
        const badge = document.createElement('span');
        badge.className = 'bitrans-chunk-label';
        badge.textContent = c.label;
        en.appendChild(badge);
      }
      if (c.connector) {
        // 连接词加粗突出
        const re = new RegExp(`^(${c.connector})`, 'i');
        const m = c.text.match(re);
        if (m) {
          const b = document.createElement('b');
          b.textContent = m[1];
          en.appendChild(b);
          en.appendChild(document.createTextNode(c.text.slice(m[1].length)));
        } else {
          en.appendChild(document.createTextNode(c.text));
        }
      } else {
        en.appendChild(document.createTextNode(c.text));
      }
      row.appendChild(en);

      const zh = document.createElement('div');
      zh.className = 'bitrans-chunk-zh';
      zh.textContent = (translations && translations[i]) || '…';
      row.appendChild(zh);

      bubble.appendChild(row);
    });

    bubble.style.left = Math.max(4, Math.min(x, window.scrollX + window.innerWidth - 460)) + 'px';
    bubble.style.top = y + 'px';
    bubble.style.display = 'block';
  }

  function showReadFromBtn(x, y, node, selText) {
    if (!readFromBtn) {
      readFromBtn = document.createElement('div');
      readFromBtn.className = 'bitrans-readfrom';
      readFromBtn.setAttribute('data-bitrans-ui', '1');
      const readBtn = document.createElement('button');
      readBtn.textContent = '▶ 从这里朗读';
      const transBtn = document.createElement('button');
      transBtn.textContent = '译';
      const chunkBtn = document.createElement('button');
      chunkBtn.textContent = '✂ 拆句';
      // mousedown 阻止默认行为,避免点击瞬间选区被清除
      readFromBtn.addEventListener('mousedown', (e) => e.preventDefault());
      readBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        const info = readFromBtn._info;
        if (info) startReadingFrom(info.node, info.text);
      });
      transBtn.addEventListener('click', async (e) => {
        e.stopPropagation();
        const info = readFromBtn._info;
        if (!info) return;
        showSelTranslation(info.x, info.y, '翻译中…');
        const t = await sendTranslate(info.text.slice(0, 2000));
        showSelTranslation(
          info.x,
          info.y,
          t || (ctxDead ? '⚠️ 插件已更新,请刷新页面' : '⚠️ 翻译服务连接失败')
        );
      });
      chunkBtn.addEventListener('click', async (e) => {
        e.stopPropagation();
        const info = readFromBtn._info;
        if (!info) return;
        const sentence = info.text.slice(0, 1200);
        const chunks = chunkSentence(sentence);
        if (!chunks) {
          // 太短/无从句结构:退化为普通翻译,并说明原因
          showSelTranslation(info.x, info.y, 'ℹ️ 此句较短或无明显从句结构,已整句翻译:\n翻译中…');
          const t = await sendTranslate(sentence);
          showSelTranslation(
            info.x,
            info.y,
            'ℹ️ 此句较短或无明显从句结构,已整句翻译:\n' + (t || '⚠️ 翻译服务连接失败')
          );
          return;
        }
        showBreakdown(info.x, info.y, chunks, null, '切分翻译中…');
        // 一次批量请求:整句 + 各块
        const texts = [sentence, ...chunks.map((c) => c.text)];
        let results = await sendTranslateBatch(texts);
        if (!results) {
          showBreakdown(info.x, info.y, chunks, null,
            ctxDead ? '⚠️ 插件已更新,请刷新页面' : '⚠️ 翻译服务连接失败,以下仅显示英文切分');
          return;
        }
        showBreakdown(info.x, info.y, chunks, results.slice(1), results[0]);
      });
      const aiBtn = document.createElement('button');
      aiBtn.textContent = 'AI 解析';
      aiBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        const info = readFromBtn._info;
        if (!info) return;
        showSelTranslation(info.x, info.y, '🤖 AI 解析中…(约几秒)');
        try {
          chrome.runtime.sendMessage(
            { type: 'llm-analyze', text: info.text.slice(0, 1500) },
            (resp) => {
              if (chrome.runtime.lastError || !resp) {
                showSelTranslation(info.x, info.y, '⚠️ 后台无响应,请重试');
                return;
              }
              if (resp.ok) {
                showSelTranslation(info.x, info.y, resp.text);
              } else if (/NO_KEY/.test(resp.error || '')) {
                showSelTranslation(
                  info.x,
                  info.y,
                  '🤖 尚未配置 AI:点插件图标 → 底部「AI 增强」→ 填入 DeepSeek 或智谱的 Key 即可启用(约 1 分钟)'
                );
              } else {
                showSelTranslation(info.x, info.y, '⚠️ AI 调用失败:' + resp.error);
              }
            }
          );
        } catch (err) {
          ctxDead = true;
          showSelTranslation(info.x, info.y, '⚠️ 插件已更新,请刷新此网页');
        }
      });
      readFromBtn.append(readBtn, transBtn, chunkBtn, aiBtn);
      document.body.appendChild(readFromBtn);
    }
    readFromBtn._info = { node, text: selText, x, y: y + 34 };
    readFromBtn.style.left = Math.max(4, Math.min(x, window.scrollX + window.innerWidth - 180)) + 'px';
    readFromBtn.style.top = y + 'px';
    readFromBtn.style.display = 'flex';
  }

  function hideReadFromBtn() {
    if (readFromBtn) readFromBtn.style.display = 'none';
    hideSelTranslation();
  }

  // Esc 一键停止(只在有活动时接管,不 preventDefault,避免干扰网页自身的 Esc)
  document.addEventListener(
    'keydown',
    (e) => {
      if (e.key !== 'Escape' || extDisabled) return;
      const tag = e.target && e.target.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || (e.target && e.target.isContentEditable)) return;
      stopAll({ toast: true });
    },
    true
  );

  document.addEventListener('mouseup', (e) => {
    if (extDisabled) return;
    if (readFromBtn && (e.target === readFromBtn || readFromBtn.contains(e.target))) return;
    setTimeout(() => {
      const sel = window.getSelection();
      if (!sel || sel.isCollapsed) {
        hideReadFromBtn();
        return;
      }
      const text = sel.toString().trim();
      if (text.length < 2 || !/[a-zA-Z]{2,}/.test(text)) {
        hideReadFromBtn();
        return;
      }
      let range;
      try {
        range = sel.getRangeAt(0);
      } catch {
        hideReadFromBtn();
        return;
      }
      const startEl =
        range.startContainer.nodeType === 1
          ? range.startContainer
          : range.startContainer.parentElement;
      // 不给我们自己的 UI 弹按钮
      if (
        startEl &&
        startEl.closest &&
        startEl.closest('.bitrans-readbar, .bitrans-subtitle, .bitrans-toast, .bitrans-tooltip, .bitrans-readfrom, .bitrans-seltrans')
      ) {
        return;
      }
      const rect = range.getBoundingClientRect();
      showReadFromBtn(
        rect.left + window.scrollX,
        rect.bottom + window.scrollY + 6,
        range.startContainer,
        text
      );
    }, 0);
  });

  document.addEventListener('selectionchange', () => {
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed) hideReadFromBtn();
  });

  // ---------- 阅读测速(WPM):点开始→读→点结束,记录趋势 ----------

  let wpmState = null; // {startAt, words, bar, timer}

  function wpmDayKey(d) {
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  }

  function wpmWordCount() {
    const sel = window.getSelection();
    if (sel && !sel.isCollapsed) {
      const n = (sel.toString().match(/[a-zA-Z][a-zA-Z'-]*/g) || []).length;
      if (n >= 30) return { words: n, scope: '选区' };
    }
    let n = 0;
    for (const el of collectAllBlocks()) {
      n += (blockText(el).match(/[a-zA-Z][a-zA-Z'-]*/g) || []).length;
    }
    return { words: n, scope: '整页' };
  }

  function wpmStop(save) {
    if (!wpmState) return;
    clearInterval(wpmState.timer);
    const elapsed = Date.now() - wpmState.startAt;
    wpmState.bar.remove();
    const { words, scope } = wpmState;
    wpmState = null;
    if (!save) return;
    if (elapsed < 15000) {
      showToast('⏱ 时间太短,不记录');
      return;
    }
    const wpm = Math.round(words / (elapsed / 60000));
    const mm = Math.floor(elapsed / 60000);
    const ss = Math.floor((elapsed % 60000) / 1000);
    showToast(`⏱ ${scope} ${words} 词 / ${mm}分${ss}秒 = ${wpm} WPM(雅思阅读目标 ≥200)`);
    try {
      chrome.storage.local.get({ wpmLog: {} }, ({ wpmLog }) => {
        const k = wpmDayKey(new Date());
        wpmLog[k] = [...(wpmLog[k] || []), wpm].slice(-20);
        chrome.storage.local.set({ wpmLog });
      });
    } catch {}
  }

  function wpmToggle() {
    if (wpmState) {
      wpmStop(true);
      return;
    }
    const { words, scope } = wpmWordCount();
    if (words < 30) {
      showToast('正文太短,无法测速');
      return;
    }
    const bar = document.createElement('div');
    bar.className = 'bitrans-wpm';
    bar.setAttribute('data-bitrans-ui', '1');
    bar.title = '点击结束并记录';
    document.body.appendChild(bar);
    wpmState = { startAt: Date.now(), words, scope, bar, timer: null };
    const tick = () => {
      const el = Date.now() - wpmState.startAt;
      const mm = Math.floor(el / 60000);
      const ss = String(Math.floor((el % 60000) / 1000)).padStart(2, '0');
      bar.textContent = `⏱ ${mm}:${ss} · ${scope} ${words} 词 · 点此结束`;
    };
    tick();
    wpmState.timer = setInterval(tick, 1000);
    bar.addEventListener('click', () => wpmStop(true));
  }

  function hasHardWord(text) {
    const re = /[a-zA-Z][a-zA-Z'-]{2,}/g;
    let m;
    while ((m = re.exec(text)) !== null) {
      const w = m[0].replace(/^['-]+|['-]+$/g, '');
      if (w.length < 3) continue;
      const tier = getTier(w);
      if (tier === 't3' || tier === 't4') return true;
    }
    return false;
  }

  // ---------- 自动标亮:无需翻译页面,生词直接标亮、悬浮即译 ----------

  let autoHlObserver = null;
  let autoHlTimer = null;

  function autoHighlightScope(scope) {
    const blocks = collectAllBlocks(scope);
    // querySelectorAll 不含根自身:新增节点本身就是文本块时补上
    if (
      scope !== document.body &&
      scope.matches &&
      scope.matches(BLOCK_SELECTOR) &&
      !scope.querySelector(BLOCK_SELECTOR) &&
      blockQualifies(scope, 8)
    ) {
      blocks.push(scope);
    }
    for (const el of blocks) {
      if (el.dataset.bitransHl) continue;
      el.dataset.bitransHl = '1';
      highlightWords(el);
    }
  }

  function autoHighlightAll() {
    autoHighlightScope(document.body);
  }

  // 性能:观察者只对"新增的外部子树"做作用域标亮,不再每次全页重扫
  const OWN_UI_CLASS =
    /^bitrans-(word|translation|tooltip|toast|subtitle|readbar|readfrom|seltrans|speak)/;
  const pendingHlRoots = new Set();

  function flushAutoHighlight() {
    const roots = [...pendingHlRoots];
    pendingHlRoots.clear();
    for (const root of roots) {
      if (!root.isConnected) continue;
      autoHighlightScope(root);
    }
  }

  function enableAutoHighlight() {
    autoHighlightAll();
    if (!autoHlObserver) {
      autoHlObserver = new MutationObserver((muts) => {
        let added = false;
        for (const m of muts) {
          for (const n of m.addedNodes) {
            if (n.nodeType !== 1) continue; // 文本节点(我们自己的替换产物)忽略
            if (n.classList && [...n.classList].some((c) => OWN_UI_CLASS.test(c))) continue;
            if (n.hasAttribute && (n.hasAttribute('data-bitrans') || n.hasAttribute('data-bitrans-ui'))) continue;
            pendingHlRoots.add(n);
            added = true;
          }
        }
        if (!added) return;
        clearTimeout(autoHlTimer);
        autoHlTimer = setTimeout(flushAutoHighlight, 800);
      });
      autoHlObserver.observe(document.body, { childList: true, subtree: true });
    }
  }

  function disableAutoHighlight() {
    if (autoHlObserver) {
      autoHlObserver.disconnect();
      autoHlObserver = null;
    }
    clearTimeout(autoHlTimer);
    document.querySelectorAll('.bitrans-word').forEach((span) => {
      span.replaceWith(document.createTextNode(span.textContent));
    });
    document.querySelectorAll('[data-bitrans-hl]').forEach((el) => {
      delete el.dataset.bitransHl;
    });
    document.body.normalize();
  }

  // 初始:先载入个人词汇状态(已认识/生词本),再按设置自动标亮
  function bootAutoHighlight() {
    chrome.storage.sync.get(
      { autoHighlight: true, awl: true, highlightTiers: settings.highlightTiers },
      (cfg) => {
        Object.assign(settings.highlightTiers, cfg.highlightTiers);
        settings.awl = cfg.awl;
        refreshPersonalSets(() => {
          if (cfg.autoHighlight && !extDisabled) enableAutoHighlight();
        });
      }
    );
  }
  bootAutoHighlight();

  // 已标亮内容按最新个人状态/档位重刷
  function rehighlight() {
    if (autoHlObserver) {
      disableAutoHighlight();
      enableAutoHighlight();
    }
  }

  // 设置变更即时生效
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'local' && (changes.knownWords || changes.wordbook)) {
      // 已认识/生词本变化(本页或练习页操作)→ 重刷复现高亮
      refreshPersonalSets(rehighlight);
      return;
    }
    if (area !== 'sync') return;
    if (changes.highlightTiers) {
      Object.assign(settings.highlightTiers, changes.highlightTiers.newValue || {});
      rehighlight();
    }
    if (changes.awl) {
      settings.awl = !!changes.awl.newValue;
      rehighlight();
    }
    if (changes.autoHighlight) {
      if (changes.autoHighlight.newValue) enableAutoHighlight();
      else disableAutoHighlight();
    }
  });

  // 悬停单词显示释义
  const wordCache = new Map();
  let hoverTimer = null;

  // 离线词典查询(后台 ECDICT 裁剪版):0 网络、带音标和考纲标签
  const dictCache = new Map();

  function dictLookup(word) {
    if (dictCache.has(word)) return Promise.resolve(dictCache.get(word));
    return new Promise((resolve) => {
      try {
        chrome.runtime.sendMessage({ type: 'dict-lookup', word }, (resp) => {
          const entry =
            !chrome.runtime.lastError && resp && resp.ok ? resp.entry : null;
          dictCache.set(word, entry);
          resolve(entry);
        });
      } catch (e) {
        ctxDead = true;
        resolve(null);
      }
    });
  }

  const TAG_ZH = {
    zk: '中考', gk: '高考', cet4: '四级', cet6: '六级',
    ky: '考研', toefl: '托福', ielts: '雅思', gre: 'GRE'
  };

  function tagLabel(tag) {
    return (tag || '')
      .split(' ')
      .map((t) => TAG_ZH[t])
      .filter(Boolean)
      .join('/');
  }

  // Shadow DOM 内的事件 target 会被重定向到宿主,用 composedPath 拿真实目标
  function realTarget(e) {
    const t = e.composedPath ? e.composedPath()[0] : e.target;
    if (!t) return null;
    return t.nodeType === 1 ? t : t.parentElement;
  }

  document.addEventListener('mouseover', (e) => {
    if (extDisabled) return;
    const t = realTarget(e);
    const span = t && t.closest && t.closest('.bitrans-word');
    if (!span) return;
    clearTimeout(hoverTimer);
    hoverTimer = setTimeout(async () => {
      const word = span.dataset.word;
      // 1. 先查离线词典(0 网络,带音标/考纲标签)
      const dictE = await dictLookup(word);
      let def = null;
      let header = word;
      if (dictE && dictE.tr) {
        def = dictE.tr;
        if (dictE.ph) header += `  /${dictE.ph}/`;
        const tl = tagLabel(dictE.tag);
        if (tl) header += `  🎯${tl}`;
      } else {
        // 2. 词典未收录:在线翻译兜底
        def = wordCache.get(word);
        if (def == null) {
          def = await sendTranslate(word);
          if (def) wordCache.set(word, def); // 失败不缓存,下次悬浮可重试
        }
      }
      if (!def) {
        // 失败不再沉默:告诉用户原因和解法
        showTooltip(
          span,
          ctxDead
            ? '⚠️ 插件已更新,请刷新此网页后再用悬浮翻译'
            : '⚠️ 翻译服务连接失败,请检查网络后重试'
        );
        return;
      }
      const lemma = lemmaOf(word);
      const wb = await getWordbook();
      const wbKey = wb[lemma] ? lemma : word;
      const entry = wb[wbKey];
      // 已收藏词在新页面重逢:悄悄攒下新例句,供复习卡多语境轮换(上限 5 条)
      if (entry && span.classList.contains('bitrans-saved')) {
        try {
          const ctx = contextSentence(span);
          if (ctx && ctx.length > 20) {
            const pool = [entry.context, ...(entry.contexts || [])];
            const key = ctx.slice(0, 60);
            if (!pool.some((c) => (c || '').slice(0, 60) === key)) {
              entry.contexts = [...(entry.contexts || []), ctx].slice(-5);
              wb[wbKey] = entry;
              chrome.storage.local.set({ wordbook: wb });
            }
          }
        } catch {}
      }
      let hint;
      if (entry) {
        const due = entry.srs ? entry.srs.due : 0;
        const days = Math.ceil((due - Date.now()) / 86400000);
        hint =
          (due <= Date.now() ? '★ 已收藏 · 今日待复习' : `★ 已收藏 · ${days}天后复习`) +
          '(点击移除)';
      } else {
        hint = '☆ 点击收藏 · Shift+点击 = 我认识(不再标亮)';
      }
      if (isAwl(word)) header += ' 🎓';
      showTooltip(span, `${header}\n${def}\n${hint}`);
    }, 250);
  });

  document.addEventListener('mouseout', (e) => {
    const t = realTarget(e);
    if (t && t.closest && t.closest('.bitrans-word')) {
      clearTimeout(hoverTimer);
      hideTooltip();
    }
  });

  function showTooltip(anchor, text) {
    if (!wordTooltip) {
      wordTooltip = document.createElement('div');
      wordTooltip.className = 'bitrans-tooltip';
      document.body.appendChild(wordTooltip);
    }
    wordTooltip.textContent = text;
    const rect = anchor.getBoundingClientRect();
    wordTooltip.style.left = Math.max(4, rect.left + window.scrollX) + 'px';
    wordTooltip.style.top = rect.bottom + window.scrollY + 6 + 'px';
    wordTooltip.style.display = 'block';
  }

  function hideTooltip() {
    if (wordTooltip) wordTooltip.style.display = 'none';
  }

  // ---------- 生词本(点击高亮词收藏,供 SRS 复习) ----------

  function getWordbook() {
    return new Promise((resolve) => {
      try {
        chrome.storage.local.get({ wordbook: {} }, (res) => resolve(res.wordbook));
      } catch (e) {
        ctxDead = true;
        resolve({});
      }
    });
  }

  // 从单词所在块中提取语境句
  function contextSentence(span) {
    const block = span.closest(BLOCK_SELECTOR) || span.parentElement;
    if (!block) return '';
    const text = (block.innerText || '').replace(/\s+/g, ' ').trim();
    const word = span.dataset.word;
    for (const s of text.split(/(?<=[.!?])\s+/)) {
      if (new RegExp(`\\b${word}\\b`, 'i').test(s)) return s.trim().slice(0, 300);
    }
    return text.slice(0, 300);
  }

  document.addEventListener('click', async (e) => {
    if (extDisabled) return;
    const t = realTarget(e);
    const span = t && t.closest && t.closest('.bitrans-word');
    if (!span) return;
    // 链接里的单词不拦截点击,除非按住 Alt
    if (span.closest('a') && !e.altKey) return;
    e.preventDefault();
    e.stopPropagation();

    const word = span.dataset.word;
    const lemma = lemmaOf(word);
    if (ctxDead) {
      showToast('⚠️ 插件已更新,请刷新此网页后再操作');
      return;
    }
    try {
      // Shift+点击 = 标记"我认识",该词族从此不再高亮
      if (e.shiftKey) {
        knownWords[lemma] = 1;
        chrome.storage.local.set({ knownWords });
        showToast(`✓「${word}」已标记为认识,不再标亮(生词本里 Shift+点击可撤销)`);
        return;
      }
      const wb = await getWordbook();
      const key = wb[word] ? word : lemma; // 兼容旧数据(按原词形存的)
      if (wb[key]) {
        delete wb[key];
        chrome.storage.local.set({ wordbook: wb });
        showToast(`「${word}」已移出生词本`);
        return;
      }
      let meaning = wordCache.get(word);
      if (meaning == null) {
        const dictE = await dictLookup(word);
        if (dictE && dictE.tr) meaning = dictE.tr.split('\n')[0]; // 词典首行释义
      }
      if (meaning == null) {
        meaning = await sendTranslate(word);
        if (meaning) wordCache.set(word, meaning);
      }
      const tier = ['t1', 't2', 't3', 't4'].find((t) =>
        span.classList.contains('bitrans-' + t)
      ) || 't4';
      wb[lemma] = {
        word: lemma,
        form: word !== lemma ? word : undefined, // 记录页面上遇到的原词形
        tier,
        awl: isAwl(word) || undefined,
        meaning: meaning || '',
        context: contextSentence(span),
        url: location.href,
        addedAt: Date.now(),
        srs: { ease: 2.5, interval: 0, reps: 0, due: Date.now() }
      };
      chrome.storage.local.set({ wordbook: wb });
      showToast(`⭐「${word}」已加入生词本,可在练习中心复习`);
    } catch (err) {
      ctxDead = true;
      showToast('⚠️ 插件已更新,请刷新此网页后再收藏生词');
    }
  }, true);

  let toastEl = null;
  let toastTimer = null;

  function showToast(text) {
    if (!toastEl) {
      toastEl = document.createElement('div');
      toastEl.className = 'bitrans-toast';
      document.body.appendChild(toastEl);
    }
    toastEl.textContent = text;
    toastEl.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => toastEl.classList.remove('show'), 2200);
  }

  // ---------- 朗读(TTS):优先 Edge 神经语音,失败降级本地;带实时字幕 ----------

  let audioEl = null;
  let subtitleStop = null;
  let subtitleEl = null;
  let speakSeq = 0; // 代际 token:stopSpeak 递增,使在途的异步 TTS 回调作废
  let activeTtsReq = null; // 当前离屏播放的 requestId,过滤过期字幕事件
  let speakDone = null; // 当前 speak() Promise 的 resolver(整页连读靠它推进)
  let subtitleWanted = true;
  let fallbackWarned = false; // 神经语音回退提示,每页只弹一次
  let localSpeaking = false; // 本插件是否正在用本地语音(区别于网页自己的 speechSynthesis)

  function showPageSubtitle(word) {
    if (!word) {
      if (subtitleEl) subtitleEl.classList.remove('show');
      return;
    }
    if (!subtitleEl) {
      subtitleEl = document.createElement('div');
      subtitleEl.className = 'bitrans-subtitle';
      document.body.appendChild(subtitleEl);
    }
    subtitleEl.textContent = word;
    subtitleEl.classList.add('show');
  }

  function stopSpeak() {
    speakSeq++; // 作废所有在途的 speak() 回调
    // 仅当是本插件在用本地语音时才 cancel,避免掐断网页自己的 Web Speech 朗读
    if (localSpeaking) {
      speechSynthesis.cancel();
      localSpeaking = false;
    }
    if (subtitleStop) {
      subtitleStop();
      subtitleStop = null;
    }
    showPageSubtitle(null);
    if (audioEl) {
      audioEl.pause();
      audioEl = null;
    }
    // 无条件通知停止:即使 activeTtsReq 尚未就位(合成还在路上),也要让离屏清掉 paused 标志
    activeTtsReq = null;
    try {
      chrome.runtime.sendMessage({ type: 'tts-stop' }, () => chrome.runtime.lastError);
    } catch {}
    if (speakDone) {
      const d = speakDone;
      speakDone = null;
      d(); // 让等待播放结束的调用方(整页连读)立即返回
    }
  }

  function localSpeak(text, subtitleOn) {
    return new Promise((resolve) => {
      speechSynthesis.cancel();
      localSpeaking = true;
      const u = new SpeechSynthesisUtterance(text);
      u.lang = 'en-US';
      u.rate = 0.95;
      // 优先 macOS 增强/高级版语音(在系统设置下载后自动被选中),其次 Google 内置,最后任意英音
      const voices = speechSynthesis.getVoices().filter((v) => /^en/i.test(v.lang));
      const pref =
        voices.find((v) => /premium|enhanced|高级|增强/i.test(v.name)) ||
        voices.find((v) => /Google US English/i.test(v.name)) ||
        voices.find((v) => v.lang === 'en-US') ||
        voices[0];
      if (pref) u.voice = pref;
      if (subtitleOn && typeof BiSubtitle !== 'undefined') {
        const toWord = BiSubtitle.boundaryToWord(text);
        u.onboundary = (e) => {
          if (e.name && e.name !== 'word') return;
          showPageSubtitle(toWord(e.charIndex).w);
        };
      }
      const done = () => {
        localSpeaking = false; // 播完必须复位:否则 stopSpeak/暂停守卫会误伤网页自己的 Web Speech
        showPageSubtitle(null);
        resolve();
      };
      u.onend = done;
      u.onerror = done;
      speechSynthesis.speak(u);
      // 防御:全局 TTS 控制器可能残留 paused 态(cancel 不复位它),入队后强制恢复,否则永远不出声
      try { speechSynthesis.resume(); } catch {}
    });
  }

  // 朗读经离屏文档播放:不受网页 CSP(media-src 禁 data:)与自动播放策略限制
  // 返回 Promise,播放结束后 resolve(整页连读依赖这一点)
  function speak(text) {
    stopSpeak();
    const seq = speakSeq; // 本次调用的代际;stopSpeak/新的 speak 会使其过期
    return new Promise((resolve) => {
      const finish = (why) => {
        if (speakDone === finish) speakDone = null;
        resolve(why);
      };
      speakDone = finish;
      try {
        chrome.storage.sync.get(
          { ttsVoice: 'g:en-US', subtitleOn: true },
          ({ ttsVoice, subtitleOn }) => {
            if (seq !== speakSeq) return finish(); // 已被取代
            if (ttsVoice === 'local') {
              localSpeak(text, subtitleOn).then(finish);
              return;
            }
            subtitleWanted = subtitleOn;
            try {
              chrome.runtime.sendMessage(
                { type: 'tts-play', text: text.slice(0, 2000), voice: ttsVoice, rate: 0 },
                (resp) => {
                  if (seq !== speakSeq) {
                    // 已被取代:若离屏已开播,让它停下
                    if (resp && resp.ok) {
                      try {
                        chrome.runtime.sendMessage({ type: 'tts-stop' }, () => chrome.runtime.lastError);
                      } catch {}
                    }
                    finish();
                    return;
                  }
                  if (chrome.runtime.lastError || !resp || !resp.ok) {
                    if (resp && resp.superseded) {
                      finish('superseded'); // 后台已被更新的播放取代:结算并告知调用方(读循环会重试本段)
                      return;
                    }
                    localSpeak(text, subtitleOn).then(finish); // 合成/离屏失败,降级本地语音
                    return;
                  }
                  // 极短音频可能在本响应之前就已 ended(事件广播比 sendResponse 先到):直接结算
                  if (endedEarly.has(resp.requestId)) {
                    endedEarly.delete(resp.requestId);
                    finish();
                    return;
                  }
                  activeTtsReq = resp.requestId;
                  if (resp.fallback && !fallbackWarned) {
                    fallbackWarned = true;
                    showToast('⚠️ 所选神经语音连接失败(多为网络原因),已用 Google 语音代读');
                  }
                  // 播放结束由 tts-event 的 ended/error 触发 speakDone
                }
              );
            } catch {
              // 扩展被重载后上下文失效:降级本地语音,别让整页连读干等 90 秒
              localSpeak(text, subtitleOn).then(finish);
            }
          }
        );
      } catch {
        // storage 调用本身也会在上下文失效时同步抛:同样降级,speak 的 Promise 绝不能悬着
        localSpeak(text, true).then(finish);
      }
    });
  }

  // 极短音频的 ended 可能赶在 tts-play 响应回调之前到达,先记下来供回调补结算
  const endedEarly = new Set();

  // 离屏播放的逐词字幕事件
  chrome.runtime.onMessage.addListener((msg) => {
    if (msg.type !== 'tts-event') return;
    if (msg.requestId !== activeTtsReq) {
      // 只在本帧有在途 speak 时才记录(speakDone 挂着):tts-event 是全帧广播,
      // 闲置的 iframe 不该攒别帧播放的 ended,否则日后撞上同号 requestId 会误结算
      if (speakDone && msg.event !== 'word' && typeof msg.requestId === 'number') {
        endedEarly.add(msg.requestId);
        if (endedEarly.size > 30) endedEarly.delete(endedEarly.values().next().value); // 淘汰最老,别整锅端
      }
      return; // 过期播放的事件
    }
    if (msg.event === 'word') {
      if (subtitleWanted) showPageSubtitle(msg.word);
    } else {
      // ended / error
      activeTtsReq = null;
      showPageSubtitle(null);
      if (speakDone) {
        const d = speakDone;
        speakDone = null;
        d();
      }
    }
  });

  // ---------- 练习素材提取 ----------

  function extractPracticeData() {
    // 句子:从正文块中切分,取 4–30 个词的英文句子
    const sentences = [];
    const seen = new Set();
    for (const el of collectAllBlocks()) {
      const text = el.innerText.replace(/\s+/g, ' ').trim();
      for (const s of text.split(/(?<=[.!?])\s+(?=[A-Z"'(])/)) {
        const clean = s.trim();
        const wordCount = (clean.match(/[a-zA-Z][a-zA-Z'-]*/g) || []).length;
        if (wordCount < 4 || wordCount > 30) continue;
        if (!/^[A-Z"'(]/.test(clean)) continue;
        if (!/[.!?]$/.test(clean)) continue;
        const key = clean.toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        sentences.push(clean);
        if (sentences.length >= 60) break;
      }
      if (sentences.length >= 60) break;
    }

    // 生词:页面上出现的进阶及以上词汇,按难度排序
    const wordMap = new Map(); // word -> {tier, count}
    const re = /[a-zA-Z][a-zA-Z'-]{2,}/g;
    const bodyText = document.body.innerText || '';
    let m;
    while ((m = re.exec(bodyText)) !== null) {
      const w = m[0].replace(/^['-]+|['-]+$/g, '').toLowerCase();
      if (w.length < 3 || w.length > 20) continue;
      const tier = getTier(w);
      if (tier === 't1') continue;
      const cur = wordMap.get(w);
      if (cur) cur.count++;
      else wordMap.set(w, { tier, count: 1 });
    }
    const tierOrder = { t2: 0, t3: 1, t4: 2 };
    const words = [...wordMap.entries()]
      .map(([word, v]) => ({ word, tier: v.tier, count: v.count }))
      .sort((a, b) => tierOrder[b.tier] - tierOrder[a.tier] || b.count - a.count)
      .slice(0, 100);

    return { sentences, words, title: document.title, url: location.href };
  }

  // 与 collectBlocks 类似,但不跳过已翻译的块(提取素材用)
  function collectAllBlocks(scope) {
    const blocks = [];
    for (const el of queryAllDeep(BLOCK_SELECTOR, scope)) {
      if (el.querySelector(BLOCK_SELECTOR)) continue;
      if (!blockQualifies(el, 8)) continue; // 与翻译/标亮路径一致:标亮过的就要能读出来
      blocks.push(el);
    }
    blocks.push(...collectLeafDivs(new Set(blocks), false, scope));
    blocks.push(...universalCollect(new Set(blocks), scope));
    return blocks;
  }

  // ---------- 消息入口 ----------

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (msg.type === 'ext-disable') {
      // 总开关关闭:停活动、清标亮与译文、断观察者(内存彻底释放需刷新页面)
      extDisabled = true;
      wpmStop(false);
      stopAll();
      disableAutoHighlight();
      removeTranslations();
      if (window === window.top) sendResponse({ ok: true });
      return;
    }
    if (msg.type === 'ext-enable') {
      if (extDisabled) {
        extDisabled = false;
        bootAutoHighlight();
      }
      if (window === window.top) sendResponse({ ok: true });
      return;
    }
    if (extDisabled) {
      if (msg.type === 'ping' && window === window.top) sendResponse({ ok: true, disabled: true });
      return; // 休眠中:其余消息一律不响应
    }
    if (msg.type === 'stop-reading') {
      // 同页其他帧要开始朗读:本帧停下(发起帧凭 nonce 跳过自己)。
      // 只有真在忙的帧才动作:闲置帧也无条件 stopSpeak 会群发 tts-stop,
      // 若哪条晚于发起帧开播才送达后台,会误停刚起的播放
      if (msg.nonce !== frameNonce && (reading || activeTtsReq != null || localSpeaking)) {
        stopReading();
        stopSpeak();
      }
      return;
    }
    if (msg.type === 'start') {
      // 只顶层框架翻译:避免每个 iframe(广告/评论)各自翻译导致请求翻倍、多重响应
      if (window !== window.top) return;
      if (msg.settings) {
        Object.assign(settings, msg.settings);
        translatePage();
      } else {
        // 快捷键路径:弹窗没开,自己从存储读设置
        chrome.storage.sync.get(
          {
            targetLang: 'zh-CN',
            bilingual: true,
            displayMode: 'always',
            awl: true,
            highlightTiers: settings.highlightTiers
          },
          (cfg) => {
            settings.targetLang = cfg.targetLang;
            settings.bilingual = cfg.bilingual;
            settings.displayMode = cfg.displayMode;
            settings.awl = cfg.awl;
            Object.assign(settings.highlightTiers, cfg.highlightTiers);
            translatePage();
          }
        );
      }
      sendResponse({ ok: true });
    } else if (msg.type === 'read-page') {
      // 整页连读只由顶层框架执行,避免每个 iframe 各读各的;
      // 开读前也要停掉 iframe 里可能在跑的「从这里朗读」循环(对称于 startReadingFrom)
      if (window === window.top) {
        withOtherFramesStopped(() => readPage());
        sendResponse({ ok: true });
      }
    } else if (msg.type === 'wpm-toggle') {
      if (window === window.top) {
        wpmToggle();
        sendResponse({ ok: true, active: !!wpmState });
      }
    } else if (msg.type === 'stop-all') {
      // 每个框架各自停(iframe 里可能有划词朗读),但只顶层回响应,避免多重 sendResponse
      const wasBusy = stopAll({ toast: msg.toast });
      if (window === window.top) sendResponse({ ok: true, wasBusy });
    } else if (msg.type === 'reset') {
      stopAll();
      removeTranslations();
      sendResponse({ ok: true });
    } else if (msg.type === 'extract') {
      // 只由顶层框架提供素材,避免抓到广告/评论 iframe 的内容
      if (window === window.top) {
        sendResponse({ ok: true, data: extractPracticeData() });
      }
    } else if (msg.type === 'diagnose') {
      // 诊断:报告各阶段正文收集情况,定位"识别不了/读不出"卡在哪一环
      try {
        const std = [];
        for (const el of queryAllDeep(BLOCK_SELECTOR)) {
          if (el.querySelector(BLOCK_SELECTOR)) continue;
          if (!blockQualifies(el, 8)) continue;
          std.push(el);
        }
        const leaf = collectLeafDivs(new Set(std), false);
        const uni = universalCollect(new Set([...std, ...leaf]));
        const all = [...std, ...leaf, ...uni];
        const collectedLen = all.reduce((s, el) => s + (el.innerText || '').length, 0);
        sendResponse({
          ok: true,
          report: {
            frame: window === window.top ? 'top' : 'iframe',
            bodyTextLen: (document.body.innerText || '').length,
            standardBlocks: std.length,
            leafDivBlocks: leaf.length,
            universalBlocks: uni.length,
            collectedTextLen: collectedLen,
            highlighted: document.querySelectorAll('.bitrans-word').length,
            translated: document.querySelectorAll('.bitrans-translation').length,
            iframes: document.querySelectorAll('iframe').length,
            sample: all.slice(0, 2).map((el) =>
              (el.innerText || '').replace(/\s+/g, ' ').slice(0, 60)
            )
          }
        });
      } catch (err) {
        sendResponse({ ok: false, error: String(err) });
      }
    } else if (msg.type === 'ping') {
      sendResponse({ ok: true });
    }
  });

  } // end boot()

  // ---------- 总开关门控 ----------
  // 停用时:既不加载 10 万词词表,也不注册任何观察者/监听器(真正省内存)
  const bootStart = async () => {
    if (window.__biTransBooted) return;
    window.__biTransBooted = true;
    if (!window.VOCAB_TIERS) {
      try {
        await import(chrome.runtime.getURL('vocab.js'));
      } catch (e) {}
    }
    if (!window.VOCAB_TIERS) {
      // 词表加载失败的兜底:全部按生僻词处理,功能不崩
      window.VOCAB_TIERS = { t1: new Set(), t2: new Set(), t3: new Set() };
    }
    boot();
  };

  try {
    chrome.storage.local.get({ extEnabled: true }, ({ extEnabled }) => {
      if (extEnabled) {
        bootStart();
      } else {
        // 停用状态:只留一个极轻的"等待开启"监听
        chrome.storage.onChanged.addListener((ch, area) => {
          if (area === 'local' && ch.extEnabled && ch.extEnabled.newValue) {
            bootStart();
          }
        });
      }
    });
  } catch (e) {}
})();
