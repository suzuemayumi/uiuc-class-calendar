/* Reads schedule PDFs that contain no text, only drawn shapes or images of it.
 * "Microsoft Print to PDF" on Windows makes these. Each page is drawn onto a canvas and
 * read with Tesseract.js, all inside the browser tab. Loaded only when needed.
 *
 * readPages(doc, onProgress) -> pages in the shape UIUCCal.pdfPagesToText expects. */
import Tesseract from './vendor/tesseract/tesseract.esm.min.js';

const here = f => new URL('vendor/tesseract/' + f, import.meta.url).href;
const SCALE = 4;          // about 290 dpi
const MAX_SIDE = 5000;    // keeps the canvas within what phones allow

// The table's borders touch the text and get read as letters, so paint them white.
// Any straight dark run much longer than a letter is a border.
function eraseRules(ctx, w, h, minRun) {
  const img = ctx.getImageData(0, 0, w, h);
  const px = img.data;
  const dark = new Uint8Array(w * h);
  for (let i = 0; i < w * h; i++) dark[i] = (px[i * 4] + px[i * 4 + 1] + px[i * 4 + 2]) < 690 ? 1 : 0;
  const wipe = i => { px[i * 4] = px[i * 4 + 1] = px[i * 4 + 2] = 255; };
  const scan = (outer, inner, at) => {
    for (let a = 0; a < outer; a++) {
      let run = 0;
      for (let b = 0; b <= inner; b++) {
        if (b < inner && dark[at(a, b)]) { run++; continue; }
        if (run >= minRun) for (let k = b - run; k < b; k++) wipe(at(a, k));
        run = 0;
      }
    }
  };
  scan(w, h, (x, y) => y * w + x);
  scan(h, w, (y, x) => y * w + x);
  ctx.putImageData(img, 0, 0);
}


const wordsOf = data => {
  const out = [];
  (data.blocks || []).forEach(b => b.paragraphs.forEach(p => p.lines.forEach(l => {
    const base = (l.baseline.y0 + l.baseline.y1) / 2;
    l.words.forEach(w => out.push({ str: w.text, x0: w.bbox.x0, x1: w.bbox.x1, base, conf: w.confidence }));
  })));
  return out;
};

// The header row: Title | Course Details | Credit Hours | CRN | Meeting Times
const HEADS = { title: /^Title$/i, course: /^Course$/i, credits: /^Credit$/i, crn: /^CRN$/i, meet: /^Meeting$/i };
function findHeader(words, scale) {
  const near = (a, b) => Math.abs(a.base - b.base) < 24 * scale;
  for (const crn of words.filter(w => HEADS.crn.test(clean(w.str)))) {
    const cols = Object.keys(HEADS).map(key => {
      const w = words.find(o => HEADS[key].test(clean(o.str)) && near(o, crn));
      return w && { key, x: w.x0 };
    });
    if (cols.every(Boolean) && cols.every((c, i) => !i || c.x > cols[i - 1].x)) return { cols, bottom: crn.base };
  }
  return null;
}
const clean = s => s.replace(/(?:^[|[\](){}_.,:;'‘’"“”-]+)|(?:[|[\](){}_:;'‘’"“”-]+$)/g, '');

// Undo look-alike mix-ups where the format says what a character must be: "1B 247 ALL" is "IB 247 AL1".
const toLetters = s => s.replace(/0/g, 'O').replace(/1/g, 'I').replace(/5/g, 'S').replace(/8/g, 'B');
const toDigits = s => s.replace(/[OQ]/g, '0').replace(/[Il|]/g, '1').replace(/S/g, '5').replace(/B/g, '8');
function tidyCourse(line) {
  line = line.replace(/(\d{3} [A-Z0-9]{1,4}) .$/, '$1');   // a speck of border read as a letter
  const m = /^([A-Z0-9]{2,4}?) ?([0-9OQIl|SB]{3}) ([A-Z0-9]{1,4})$/.exec(line);
  return m ? toLetters(m[1]) + ' ' + toDigits(m[2]) + ' ' + m[3].replace(/^([A-Z])L[LIl]$/, '$1L1') : line;
}

const CELL = {
  // One entry per column: the characters it can hold, and a tidy-up for each line read from it.
  title: { tidy: s => s.replace(/(^| )[Il|]{1,3}(?= |$)/g, m => m.replace(/[l|]/g, 'I')).replace(/\bTechnig/g, 'Techniq') },
  course: { chars: 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789 ', tidy: tidyCourse },
  credits: { chars: '0123456789.' },
  crn: { chars: '0123456789' },
  meet: { tidy: s => s.replace(/^[|[\]] ?/, '')
    .replace(/(\d{2}) ?[:.;] ?(\d{2}) ?([AP]M)/g, '$1:$2 $3').replace(/([AP]M) ?[-–—~] ?(?=\d)/g, '$1 - ') }
};

export async function readPages(doc, onProgress) {
  const count = Math.min(doc.numPages, 6);
  const STEPS = 6;   // the whole page once, then each of the five columns
  let done = 0;
  const step = () => onProgress(Math.min(1, ++done / (count * STEPS)));
  const worker = await Tesseract.createWorker('eng', 1, {
    workerPath: here('worker.min.js'),
    corePath: here('tesseract-core-simd-lstm.wasm.js'),
    langPath: here('').replace(/\/$/, ''),
    workerBlobURL: false
  });
  const read = async (canvas, chars) => {
    // 6 = one block of text
    await worker.setParameters({ tessedit_pageseg_mode: '6', user_defined_dpi: '290', tessedit_char_whitelist: chars || '' });
    return wordsOf((await worker.recognize(canvas, {}, { blocks: true, text: false })).data);
  };
  try {
    const pages = [];
    let cols = null;
    for (let n = 1; n <= count; n++) {
      const page = await doc.getPage(n);
      const base = page.getViewport({ scale: 1 });
      const scale = Math.min(SCALE, MAX_SIDE / Math.max(base.width, base.height));
      const view = page.getViewport({ scale });
      const canvas = document.createElement('canvas');
      canvas.width = Math.ceil(view.width);
      canvas.height = Math.ceil(view.height);
      const ctx = canvas.getContext('2d', { willReadFrequently: true });
      await page.render({ canvasContext: ctx, viewport: view, background: '#fff' }).promise;
      eraseRules(ctx, canvas.width, canvas.height, Math.round(18 * scale));

      const item = (str, x0, x1, y) => ({ str, x: x0 / scale, w: (x1 - x0) / scale, h: 8, y: base.height - y / scale });
      const words = await read(canvas);
      step();
      const head = findHeader(words, scale);
      if (head) cols = head.cols;
      const top = head ? head.bottom + 3 * scale : 0;
      // Stop above the web address a browser prints at the foot of the page.
      const foot = words.filter(w => /https?:\/|\.edu\/|(?:\/print$)/.test(w.str) && w.base > top + 20 * scale).map(w => w.base);
      const end = Math.round(foot.length ? Math.min(...foot) - 10 * scale : canvas.height);
      const items = words.filter(w => !cols || w.base <= top).map(w => item(clean(w.str), w.x0, w.x1, w.base));

      // Read each column by itself, so neighbouring cells can't run together.
      for (let c = 0; cols && c < cols.length; c++) {
        const col = cols[c];
        const pad = 10 * scale;
        const x = Math.max(0, Math.round(col.x - 2 * scale));
        const right = c + 1 < cols.length ? Math.round(cols[c + 1].x - 2 * scale) : canvas.width;
        const cut = document.createElement('canvas');
        cut.width = right - x + 2 * pad;
        cut.height = Math.max(1, end - Math.round(top)) + 2 * pad;
        const cx = cut.getContext('2d');
        cx.fillStyle = '#fff';
        cx.fillRect(0, 0, cut.width, cut.height);
        cx.drawImage(canvas, x, Math.round(top), right - x, cut.height - 2 * pad, pad, pad, right - x, cut.height - 2 * pad);
        const rows = new Map();
        const cells = (await read(cut, CELL[col.key].chars)).filter(w => {
          if (col.key !== 'course') return true;
          // S, O and B are easily taken for 5, 0 and 8. If the first reading of the page saw the digit, use it.
          const left = w.x0 - pad + x, y = w.base - pad + Math.round(top);
          const other = words.find(o => Math.abs(o.base - y) < 4 * scale && Math.abs(o.x0 - left) < 4 * scale);
          if (other && /\d/.test(other.str) && toDigits(clean(other.str)) === toDigits(w.str)) {
            w.str = [...w.str].map((ch, i) => /\d/.test(clean(other.str)[i]) ? clean(other.str)[i] : ch).join('');
          }
          return w.str.length > 1 || w.conf > 5;   // not a speck of border
        });
        cells.forEach(w => rows.set(w.base, (rows.get(w.base) || []).concat(w)));
        rows.forEach((ws, y) => {
          const text = ws.map(w => w.str).join(' ');
          const str = CELL[col.key].tidy ? CELL[col.key].tidy(text) : text;
          if (str.trim()) items.push(item(str, ws[0].x0 - pad + x, ws[ws.length - 1].x1 - pad + x, y - pad + Math.round(top)));
        });
        cut.width = cut.height = 0;
        step();
      }
      canvas.width = canvas.height = 0;
      pages.push({ height: base.height, items: items.filter(i => i.str) });
    }
    return pages;
  } finally {
    worker.terminate();
  }
}
