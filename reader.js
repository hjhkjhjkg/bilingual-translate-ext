// PDF 论文阅读:pdf.js 提取文本层 → 重建段落 → 渲染为普通文章
// 渲染完成后,content.js 的自动标亮/悬浮/收藏/翻译/朗读管线原样接管

(() => {
  pdfjsLib.GlobalWorkerOptions.workerSrc = 'pdfjs/pdf.worker.min.js';

  const article = document.getElementById('article');
  const statusEl = document.getElementById('rdStatus');
  const fileInput = document.getElementById('fileInput');

  const status = (t) => {
    statusEl.textContent = t;
  };

  // ---------- 段落重建 ----------

  // items -> 行:按 y 坐标(容差 2.5)归组,行内按 x 排序拼接
  function buildLines(items) {
    const rows = [];
    for (const it of items) {
      const str = it.str;
      if (!str || !str.trim()) continue;
      const x = it.transform[4];
      const y = it.transform[5];
      const h = Math.abs(it.transform[3]) || Math.abs(it.height) || 10;
      let row = rows.find((r) => Math.abs(r.y - y) < 2.5);
      if (!row) {
        row = { y, h, parts: [] };
        rows.push(row);
      }
      row.parts.push({ x, w: it.width || 0, str });
    }
    for (const row of rows) {
      row.parts.sort((a, b) => a.x - b.x);
      let text = '';
      let prevEnd = null;
      for (const p of row.parts) {
        if (prevEnd != null && p.x - prevEnd > 1.5 && !text.endsWith(' ')) text += ' ';
        text += p.str;
        prevEnd = p.x + p.w;
      }
      row.text = text.trim();
      row.x0 = row.parts[0].x;
      row.x1 = prevEnd;
    }
    return rows.filter((r) => r.text);
  }

  // 双栏检测:左右两簇行都占比足够时按"先左栏后右栏"排序
  function orderLines(lines, pageWidth) {
    const mid = pageWidth / 2;
    const left = [];
    const right = [];
    for (const l of lines) {
      if (l.x0 > mid * 0.95 && l.x1 < pageWidth * 1.05) right.push(l);
      else left.push(l);
    }
    const isTwoCol =
      right.length > lines.length * 0.25 &&
      left.length > lines.length * 0.25 &&
      left.every((l) => l.x1 < mid * 1.15);
    // PDF y 轴向上:同栏内从上到下 = y 从大到小
    const byY = (a, b) => b.y - a.y;
    if (isTwoCol) return [...left.sort(byY), ...right.sort(byY)];
    return lines.sort(byY);
  }

  // 行 -> 段:按行距突变分段,处理连字符断词,过滤页码等噪音
  function linesToParagraphs(lines) {
    const cleaned = lines.filter((l) => {
      if (/^\d{1,4}$/.test(l.text)) return false; // 纯页码
      return true;
    });
    if (!cleaned.length) return [];

    const gaps = [];
    for (let i = 1; i < cleaned.length; i++) {
      const g = cleaned[i - 1].y - cleaned[i].y;
      if (g > 0 && g < 60) gaps.push(g);
    }
    gaps.sort((a, b) => a - b);
    const medGap = gaps.length ? gaps[Math.floor(gaps.length / 2)] : 14;

    const paras = [];
    let cur = '';
    const push = () => {
      const t = cur.replace(/\s+/g, ' ').trim();
      if (t.length >= 2) paras.push(t);
      cur = '';
    };
    for (let i = 0; i < cleaned.length; i++) {
      const line = cleaned[i];
      if (i > 0) {
        const gap = cleaned[i - 1].y - line.y;
        // 行距突变(段间距)或跨栏跳转(gap 为负)=> 断段
        if (gap > medGap * 1.7 || gap <= 0) push();
      }
      if (cur.endsWith('-')) {
        cur = cur.slice(0, -1) + line.text; // 连字符断词拼回
      } else {
        cur += (cur ? ' ' : '') + line.text;
      }
    }
    push();
    return paras;
  }

  async function renderPdf(buf, name) {
    try {
      status(`解析中:${name}…`);
      const doc = await pdfjsLib.getDocument({ data: buf }).promise;
      article.innerHTML = '';
      document.title = name.replace(/\.pdf$/i, '') + ' · PDF 阅读';
      let totalParas = 0;

      for (let p = 1; p <= doc.numPages; p++) {
        const page = await doc.getPage(p);
        const tc = await page.getTextContent();
        const vp = page.getViewport({ scale: 1 });
        const lines = orderLines(buildLines(tc.items), vp.width);
        const paras = linesToParagraphs(lines);

        const mark = document.createElement('div');
        mark.className = 'rd-pagemark';
        mark.textContent = `— 第 ${p} / ${doc.numPages} 页 —`;
        article.appendChild(mark);

        for (const text of paras) {
          const el = document.createElement('p');
          el.textContent = text;
          article.appendChild(el);
          totalParas++;
        }
        status(`已解析 ${p}/${doc.numPages} 页…`);
      }
      status(
        `✅ ${name}:${doc.numPages} 页 · ${totalParas} 段。生词已自动标亮;Alt+T 双语翻译,Alt+R 整页朗读。`
      );
    } catch (err) {
      status('❌ 解析失败:' + (err && err.message ? err.message : err));
    }
  }

  function loadFile(f) {
    if (!f) return;
    if (!/\.pdf$/i.test(f.name) && f.type !== 'application/pdf') {
      status('请选择 PDF 文件');
      return;
    }
    f.arrayBuffer().then((buf) => renderPdf(buf, f.name));
  }

  document.getElementById('pickBtn').addEventListener('click', () => fileInput.click());
  fileInput.addEventListener('change', (e) => loadFile(e.target.files[0]));
  document.addEventListener('dragover', (e) => e.preventDefault());
  document.addEventListener('drop', (e) => {
    e.preventDefault();
    loadFile(e.dataTransfer.files && e.dataTransfer.files[0]);
  });

  // 供测试/自动化直接调用
  window.__renderPdf = renderPdf;
})();
