// 离屏文档:代替内容脚本播放朗读音频
// 页面隐藏时 rAF 不触发,字幕同步依赖 syncAudioMarks 里的 timeupdate 驱动(约 4Hz)

let audio = null;
let stopSync = null;
// 暂停标志要落在离屏侧:pause 消息可能赶在下一段 play 之前到达(合成走网络,天然乱序),
// 没有这个标志,"暂停"会被随后开播的新音频静默吞掉
let paused = false;

function send(event, word, requestId) {
  try {
    chrome.runtime.sendMessage({ type: 'offscreen-event', event, word, requestId });
  } catch {}
}

function stopAll() {
  if (stopSync) {
    stopSync();
    stopSync = null;
  }
  if (audio) {
    audio.onended = null;
    audio.onerror = null;
    audio.pause();
    audio = null;
  }
  paused = false;
}

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg.type === 'offscreen-play') {
    // 同页连续播放(暂停恰逢下一段合成中)沿用暂停态;换归属页则一律清零,
    // 防止上一页残留的 paused 把新页的播放无声按死
    const wasPaused = paused; // stopAll 会清标志,先记住
    stopAll();
    paused = msg.keepPaused ? wasPaused : false;
    const id = msg.requestId;
    audio = new Audio(msg.dataUrl);
    const el = audio;
    const onWord = (_i, w) => send('word', w, id);
    if (msg.marks && msg.marks.length) {
      stopSync = BiSubtitle.syncAudioMarks(el, msg.marks, onWord);
    } else if (msg.text) {
      el.addEventListener(
        'loadedmetadata',
        () => {
          if (audio !== el) return; // 已被新的播放取代
          const marks = BiSubtitle.estimateWordMarks(msg.text, el.duration);
          if (marks.length) stopSync = BiSubtitle.syncAudioMarks(el, marks, onWord);
        },
        { once: true }
      );
    }
    el.onended = () => {
      send('ended', null, id);
      if (audio === el) stopAll();
    };
    el.onerror = () => {
      send('error', null, id);
      if (audio === el) stopAll(); // 与 onended 对称:清掉坏元素、字幕同步和 paused 残留
    };
    el.play().then(
      () => {
        // 期间收到过 pause:立刻按住,等 resume 再放
        if (paused && audio === el) el.pause();
        sendResponse({ ok: true });
      },
      (e) => sendResponse({ ok: false, error: String(e) })
    );
    return true; // 异步响应
  }
  if (msg.type === 'offscreen-pause') {
    paused = true;
    if (audio) audio.pause();
    sendResponse({ ok: true });
    return;
  }
  if (msg.type === 'offscreen-resume') {
    paused = false;
    if (audio) audio.play().catch(() => {});
    sendResponse({ ok: true });
    return;
  }
  if (msg.type === 'offscreen-stop') {
    stopAll();
    sendResponse({ ok: true });
  }
});
