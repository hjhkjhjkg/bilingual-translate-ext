// 实时字幕共享模块:内容脚本与练习页共用
// 三种时间轴来源:Edge 逐词时间戳(精确)/ Google 按词长估算 / 本地语音 boundary 事件
(() => {
  const g = typeof window !== 'undefined' ? window : globalThis;
  if (g.BiSubtitle) return;

  const cleanWord = (s) =>
    (s || '').replace(/^[^A-Za-z0-9']+|[^A-Za-z0-9']+$/g, '') || (s || '');

  // Google TTS 无时间戳:按词长比例分配总时长,标点后加停顿权重
  function estimateWordMarks(text, totalDur) {
    const tokens = text.match(/\S+/g) || [];
    if (!tokens.length || !isFinite(totalDur) || totalDur <= 0) return [];
    const lead = Math.min(0.15, totalDur * 0.05);
    const tail = Math.min(0.25, totalDur * 0.08);
    const usable = Math.max(0.1, totalDur - lead - tail);
    const weights = tokens.map((tok) => {
      const letters = (tok.match(/[A-Za-z0-9']/g) || []).length || 1;
      const pause = /[,.;:!?)]["')]*$/.test(tok) ? 2.2 : 0;
      return letters + 1 + pause;
    });
    const total = weights.reduce((a, b) => a + b, 0);
    const marks = [];
    let t = lead;
    for (let i = 0; i < tokens.length; i++) {
      const d = (weights[i] / total) * usable;
      marks.push({ t, d, w: cleanWord(tokens[i]) });
      t += d;
    }
    return marks;
  }

  // 跟随 <audio> 播放进度逐词回调 onWord(index, word);word 为 null 表示清除
  // 双驱动:rAF(可见时丝滑)+ timeupdate(约 4Hz,页面隐藏/后台时仍触发)
  function syncAudioMarks(audio, marks, onWord) {
    let idx = -1;
    let raf = 0;
    let active = false;
    const tick = () => {
      const t = audio.currentTime;
      let ni = -1;
      for (let i = 0; i < marks.length; i++) {
        if (t >= marks[i].t - 0.02) ni = i;
        else break;
      }
      if (ni !== idx) {
        idx = ni;
        onWord(idx, idx >= 0 ? marks[idx].w : null);
      }
    };
    const frame = () => {
      if (!active) return;
      tick();
      raf = requestAnimationFrame(frame);
    };
    const start = () => {
      if (!active) {
        active = true;
        raf = requestAnimationFrame(frame);
      }
    };
    const onTimeUpdate = () => tick();
    // 挂起:暂停时只停 rAF 并隐藏当前词,保留监听——恢复播放后字幕继续
    const suspend = () => {
      active = false;
      cancelAnimationFrame(raf);
      idx = -1; // 重置游标,恢复播放的首个 tick 会立即重显当前词
      onWord(-1, null);
    };
    const halt = () => {
      active = false;
      cancelAnimationFrame(raf);
      audio.removeEventListener('timeupdate', onTimeUpdate);
      idx = -1;
      onWord(-1, null);
    };
    audio.addEventListener('playing', start);
    audio.addEventListener('timeupdate', onTimeUpdate);
    audio.addEventListener('pause', suspend);
    audio.addEventListener('ended', halt);
    if (!audio.paused) start(); // 已在播放时立即开始
    return halt;
  }

  // 本地 speechSynthesis:onboundary 的 charIndex → 词
  function boundaryToWord(text) {
    const tokens = text.match(/\S+/g) || [];
    const starts = [];
    let pos = 0;
    for (const tok of tokens) {
      const i = text.indexOf(tok, pos);
      starts.push(i);
      pos = i + tok.length;
    }
    return (charIndex) => {
      let idx = -1;
      for (let i = 0; i < starts.length; i++) {
        if (charIndex >= starts[i]) idx = i;
        else break;
      }
      return { idx, w: idx >= 0 ? cleanWord(tokens[idx]) : null };
    };
  }

  g.BiSubtitle = { estimateWordMarks, syncAudioMarks, boundaryToWord, cleanWord };
})();
