"use strict";
/* Boi Onubad — free English book -> Bangla translator.
   Everything runs in the browser. Books are stored in IndexedDB on this device.
   Engines: Chrome built-in Translator (on-device, unlimited), Google Translate
   free web endpoint, MyMemory free API (daily limit). */

const $ = (id) => document.getElementById(id);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const words = (s) => (String(s).trim().match(/\S+/g) || []).length;

/* ---------------- text chunking (paragraph -> sentence aware) ---------------- */
function splitSentences(text) {
  const parts = String(text).match(/[^.!?…]+[.!?…]+["')\]]*\s*|[^.!?…]+$/g);
  return parts ? parts.map((p) => p.trim()).filter(Boolean) : [text];
}
function chunkText(text, maxChars) {
  const paras = String(text).replace(/\r\n/g, "\n").split(/\n{2,}/).map((p) => p.replace(/\s*\n\s*/g, " ").trim()).filter(Boolean);
  const chunks = [];
  let cur = "";
  const push = () => { if (cur.trim()) chunks.push(cur.trim()); cur = ""; };
  for (const para of paras) {
    if (para.length > maxChars) {
      push();
      let piece = "";
      for (const sent of splitSentences(para)) {
        if (sent.length > maxChars) { // very long sentence: hard split on spaces
          if (piece) { chunks.push(piece.trim()); piece = ""; }
          let rest = sent;
          while (rest.length > maxChars) {
            let cut = rest.lastIndexOf(" ", maxChars);
            if (cut < maxChars * 0.4) cut = maxChars;
            chunks.push(rest.slice(0, cut).trim());
            rest = rest.slice(cut).trim();
          }
          if (rest) piece = rest;
        } else if ((piece + " " + sent).trim().length > maxChars) {
          chunks.push(piece.trim()); piece = sent;
        } else piece = (piece + " " + sent).trim();
      }
      if (piece.trim()) chunks.push(piece.trim());
    } else if ((cur + "\n\n" + para).trim().length > maxChars) {
      push(); cur = para;
    } else {
      cur = cur ? cur + "\n\n" + para : para;
    }
  }
  push();
  return chunks.length ? chunks : [String(text).trim()];
}

/* ---------------- IndexedDB book store ---------------- */
const DB = {
  db: null,
  open() {
    return new Promise((res, rej) => {
      if (DB.db) return res(DB.db);
      const req = indexedDB.open("boi-onubad", 1);
      req.onupgradeneeded = () => req.result.createObjectStore("books", { keyPath: "id" });
      req.onsuccess = () => { DB.db = req.result; res(DB.db); };
      req.onerror = () => rej(req.error);
    });
  },
  async tx(mode, fn) {
    const db = await DB.open();
    return new Promise((res, rej) => {
      const t = db.transaction("books", mode);
      const out = fn(t.objectStore("books"));
      t.oncomplete = () => res(out && out.result !== undefined ? out.result : undefined);
      t.onerror = () => rej(t.error);
    });
  },
  save(book) { return DB.tx("readwrite", (s) => s.put(book)); },
  async all() { return (await DB.tx("readonly", (s) => s.getAll())) || []; },
  remove(id) { return DB.tx("readwrite", (s) => s.delete(id)); },
};

/* ---------------- state ---------------- */
let book = null;            // {id,title,created,pages:[{n,en,bn,status,engine}]}
let currentPage = 1;
let running = false, pauseRequested = false;
let chromeTranslator = null, chromeState = "unknown"; // available|downloadable|downloading|unavailable|unsupported
let wakeLock = null;
let lastPdfFile = null; // kept in memory only, for OCR of scanned pages
let ocrRunning = false;

function newBook(title, pageTexts) {
  return {
    id: "b" + Date.now().toString(36),
    title: title || "Untitled book",
    created: new Date().toISOString(),
    pages: pageTexts.map((en, i) => ({ n: i + 1, en: en.trim(), bn: "", status: en.trim() ? "pending" : "empty", engine: "" })),
  };
}
const doneCount = () => book.pages.filter((p) => p.status === "done").length;

/* ---------------- engines ---------------- */
async function checkChrome() {
  if (!("Translator" in self)) { chromeState = "unsupported"; return chromeState; }
  try {
    chromeState = await Translator.availability({ sourceLanguage: "en", targetLanguage: "bn" });
  } catch (e) { chromeState = "unavailable"; }
  return chromeState;
}
async function getChromeTranslator(onProgress) {
  if (chromeTranslator) return chromeTranslator;
  chromeTranslator = await Translator.create({
    sourceLanguage: "en", targetLanguage: "bn",
    monitor(m) {
      m.addEventListener("downloadprogress", (e) => {
        if (onProgress) onProgress(Math.round((e.loaded || 0) * 100));
      });
    },
  });
  chromeState = "available";
  return chromeTranslator;
}
async function translateChrome(text) {
  const t = await getChromeTranslator((pct) => setProgress("Downloading Bengali language pack… " + pct + "% (one time only)"));
  return t.translate(text);
}
async function translateGoogle(text) {
  const url = "https://translate.googleapis.com/translate_a/single?client=gtx&sl=en&tl=bn&dt=t&q=" + encodeURIComponent(text);
  const res = await fetch(url);
  if (res.status === 429) throw new Error("RATE_LIMIT");
  if (!res.ok) throw new Error("Google Translate error " + res.status);
  const data = await res.json();
  const out = (data[0] || []).map((seg) => seg[0]).join("");
  if (!out) throw new Error("Google Translate returned nothing");
  return out;
}
async function translateMyMemory(text) {
  const email = $("mmEmail").value.trim();
  const pieces = chunkText(text, 420);
  const out = [];
  for (const piece of pieces) {
    let url = "https://api.mymemory.translated.net/get?q=" + encodeURIComponent(piece) + "&langpair=en|bn";
    if (email) url += "&de=" + encodeURIComponent(email);
    const res = await fetch(url);
    const data = await res.json().catch(() => null);
    const translated = data && data.responseData && data.responseData.translatedText;
    if (!translated || (data && data.quotaFinished) || /YOU USED ALL AVAILABLE|QUERY LENGTH LIMIT|INVALID EMAIL/i.test(translated)) {
      throw new Error("MYMEMORY_QUOTA");
    }
    out.push(translated);
    await sleep(250);
  }
  return out.join(" ");
}

/* glossary: protect terms with placeholders, restore Bangla after */
function parseGlossary() {
  return $("glossary").value.split("\n").map((l) => l.split("=")).filter((p) => p.length === 2 && p[0].trim() && p[1].trim())
    .map((p) => ({ en: p[0].trim(), bn: p[1].trim() }));
}
function protect(text, glossary) {
  let out = text;
  glossary.forEach((g, i) => {
    out = out.replace(new RegExp(g.en.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "gi"), " ⟦" + i + "⟧ ");
  });
  return out;
}
function restore(text, glossary) {
  let out = text;
  glossary.forEach((g, i) => {
    out = out.replace(new RegExp("⟦\\s*" + i + "\\s*⟧", "g"), g.bn);
  });
  return out.replace(/\s+([।,;:!?])/g, "$1").trim();
}

async function translateChunk(text, enginePref, glossary) {
  const protectedText = protect(text, glossary);
  const order = enginePref === "auto"
    ? (["available", "downloadable", "downloading"].includes(chromeState) ? ["chrome", "google", "mymemory"] : ["google", "mymemory"])
    : [enginePref];
  let lastErr = null;
  for (const engine of order) {
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        let out;
        if (engine === "chrome") out = await translateChrome(protectedText);
        else if (engine === "google") out = await translateGoogle(protectedText);
        else out = await translateMyMemory(protectedText);
        return { text: restore(out, glossary), engine };
      } catch (e) {
        lastErr = e;
        if (String(e.message) === "MYMEMORY_QUOTA") break; // retrying won't help today
        await sleep(attempt * (String(e.message) === "RATE_LIMIT" ? 8000 : 1500));
      }
    }
    if (enginePref !== "auto") break;
  }
  throw lastErr || new Error("Translation failed");
}

/* ---------------- file reading ---------------- */
async function readPDF(file) {
  if (!window.pdfjsLib) throw new Error("PDF reader failed to load — check internet and reload.");
  pdfjsLib.GlobalWorkerOptions.workerSrc = "https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js";
  const pdf = await pdfjsLib.getDocument({ data: await file.arrayBuffer() }).promise;
  const pages = [];
  for (let i = 1; i <= pdf.numPages; i++) {
    setLoad("Reading PDF page " + i + " / " + pdf.numPages + "…");
    const page = await pdf.getPage(i);
    const tc = await page.getTextContent();
    let text = "", lastY = null;
    for (const item of tc.items) {
      const y = item.transform ? Math.round(item.transform[5]) : null;
      if (lastY !== null && y !== null && Math.abs(y - lastY) > 2) text += "\n";
      text += item.str + (item.hasEOL ? "\n" : " ");
      lastY = y;
    }
    text = text.replace(/-\n(?=[a-z])/g, "").replace(/[ \t]+/g, " ")
      .replace(/\n{3,}/g, "\n\n").replace(/([^\n])\n(?=[a-z0-9(])/g, "$1 ").trim();
    pages.push(text);
  }
  return pages;
}
function xmlText(xml, tag) {
  const m = xml.match(new RegExp("<[^>]*" + tag + "[^>]*>([^<]*)</", "i"));
  return m ? m[1].trim() : "";
}
async function readEPUB(file) {
  const zip = await JSZip.loadAsync(file);
  const container = await zip.file("META-INF/container.xml").async("string");
  const opfPath = (container.match(/full-path="([^"]+)"/) || [])[1];
  if (!opfPath) throw new Error("This EPUB has no package file.");
  const opf = await zip.file(opfPath).async("string");
  const base = opfPath.includes("/") ? opfPath.slice(0, opfPath.lastIndexOf("/") + 1) : "";
  const manifest = {};
  for (const m of opf.matchAll(/<item[^>]+id="([^"]+)"[^>]+href="([^"]+)"/g)) manifest[m[1]] = m[2];
  for (const m of opf.matchAll(/<item[^>]+href="([^"]+)"[^>]+id="([^"]+)"/g)) manifest[m[2]] = m[1];
  const spine = [...opf.matchAll(/<itemref[^>]+idref="([^"]+)"/g)].map((m) => manifest[m[1]]).filter(Boolean);
  const title = xmlText(opf, "title");
  const pages = [];
  for (const href of spine) {
    const path = base + decodeURIComponent(href.split("#")[0]);
    const entry = zip.file(path) || zip.file(decodeURIComponent(href.split("#")[0]));
    if (!entry) continue;
    const html = await entry.async("string");
    const doc = new DOMParser().parseFromString(html, "text/html");
    doc.querySelectorAll("script,style").forEach((n) => n.remove());
    const blocks = [...doc.querySelectorAll("h1,h2,h3,h4,p,li,blockquote")].map((n) => n.textContent.trim()).filter(Boolean);
    const text = blocks.length ? blocks.join("\n\n") : (doc.body ? doc.body.textContent.trim() : "");
    // split long chapters into page-sized units so progress/resume stays granular
    if (text.length > 4500) pages.push(...chunkText(text, 3500)); else if (text) pages.push(text);
  }
  return { title, pages };
}
async function readDOCX(file) {
  const zip = await JSZip.loadAsync(file);
  const xml = await zip.file("word/document.xml").async("string");
  const paras = xml.split(/<\/w:p>/).map((p) =>
    [...p.matchAll(/<w:t[^>]*>([^<]*)<\/w:t>/g)].map((m) => m[1]).join("")).filter((p) => p.trim());
  return chunkText(paras.join("\n\n"), 3500);
}
function textToPages(text) {
  const byFormFeed = text.split(/\f+/).map((p) => p.trim()).filter(Boolean);
  if (byFormFeed.length > 3) return byFormFeed;
  return chunkText(text, 3500);
}

/* ---------------- UI helpers ---------------- */
function setLoad(msg, cls) { const el = $("loadMsg"); el.textContent = msg; el.className = "msg " + (cls || ""); }
function setProgress(msg, cls) { const el = $("progressText"); el.textContent = msg; el.className = "msg " + (cls || ""); }

function refreshBookUI() {
  if (!book) return;
  const totalWords = book.pages.reduce((a, p) => a + words(p.en), 0);
  const done = doneCount();
  $("translateCard").hidden = false;
  $("readCard").hidden = false;
  $("bookInfo").innerHTML = "<strong>" + esc(book.title) + "</strong> — " + book.pages.length + " pages · ~" +
    totalWords.toLocaleString() + " English words · <strong>" + done + " pages translated</strong>" +
    (book.pages.some((p) => p.status === "empty") ? " · " + book.pages.filter((p) => p.status === "empty").length + " empty/scanned pages" : "");
  $("pageFrom").max = book.pages.length; $("pageTo").max = book.pages.length;
  if (+$("pageTo").value < 1 || +$("pageTo").value > book.pages.length || $("pageTo").dataset.touched !== "1") $("pageTo").value = book.pages.length;
  $("pageTotal").textContent = "/ " + book.pages.length;
  $("retryBtn").hidden = !book.pages.some((p) => p.status === "error");
  const emptyCount = book.pages.filter((p) => p.status === "empty").length;
  $("ocrBtn").hidden = !emptyCount;
  $("ocrNote").hidden = !emptyCount;
  if (emptyCount) $("ocrBtn").textContent = "🔍 OCR " + emptyCount + " empty/scanned page" + (emptyCount === 1 ? "" : "s");
  updateStats(0, 0, null);
  renderReader();
}
function updateStats(chunksDone, chunksTotal, etaSec) {
  if (!book) return;
  const done = doneCount();
  const pct = book.pages.length ? Math.round((done / book.pages.length) * 100) : 0;
  $("bar").style.width = pct + "%";
  const bnWords = book.pages.reduce((a, p) => a + words(p.bn), 0);
  $("stats").innerHTML =
    "<div><b>" + done + " / " + book.pages.length + "</b><span>pages translated</span></div>" +
    "<div><b>" + pct + "%</b><span>complete</span></div>" +
    "<div><b>" + bnWords.toLocaleString() + "</b><span>Bangla words so far</span></div>" +
    (chunksTotal ? "<div><b>" + chunksDone + " / " + chunksTotal + "</b><span>chunks this run</span></div>" : "") +
    (etaSec !== null && etaSec !== undefined && isFinite(etaSec) ? "<div><b>~" + fmtEta(etaSec) + "</b><span>time left (estimate)</span></div>" : "");
}
function fmtEta(sec) {
  if (sec < 90) return Math.round(sec) + " sec";
  if (sec < 5400) return Math.round(sec / 60) + " min";
  return (sec / 3600).toFixed(1) + " hours";
}
function parasHtml(text, cls) {
  return text.split(/\n{2,}/).map((p) => '<p class="' + (cls || "") + '">' + esc(p) + "</p>").join("");
}
function renderReader() {
  if (!book) return;
  currentPage = Math.min(Math.max(1, currentPage), book.pages.length);
  $("pageJump").value = currentPage;
  const page = book.pages[currentPage - 1];
  const mode = $("viewMode").value;
  const bnHtml = page.bn ? parasHtml(page.bn) : '<p class="pending">' +
    (page.status === "error" ? "Translation failed for this page — use “Retry failed pages”." :
     page.status === "empty" ? "No text found on this page (scanned image?). Use the OCR button in Step 2 to read it." : "Not translated yet.") + "</p>";
  let html = "<h4>Page " + page.n + (page.engine ? " · engine: " + esc(page.engine) : "") + "</h4>";
  if (mode === "bn") html += bnHtml;
  else if (mode === "en") html += parasHtml(page.en, "en");
  else html += '<div class="cols"><div>' + parasHtml(page.en, "en") + "</div><div>" + bnHtml + "</div></div>";
  $("reader").innerHTML = html;
}
async function refreshLibrary() {
  const books = (await DB.all()).sort((a, b) => b.created.localeCompare(a.created));
  $("libraryBox").hidden = !books.length;
  $("library").innerHTML = books.map((b) => {
    const done = b.pages.filter((p) => p.status === "done").length;
    return "<li><div><strong>" + esc(b.title) + "</strong><small>" + b.pages.length + " pages · " + done +
      " translated · " + new Date(b.created).toLocaleDateString() + '</small></div><span>' +
      '<button class="btn ghost small" data-open="' + b.id + '">Open</button> ' +
      '<button class="btn ghost small" data-del="' + b.id + '">Delete</button></span></li>';
  }).join("");
  $("library").querySelectorAll("[data-open]").forEach((btn) => btn.onclick = async () => {
    book = (await DB.all()).find((b) => b.id === btn.dataset.open); lastPdfFile = null;
    currentPage = 1; $("pageTo").dataset.touched = ""; refreshBookUI();
    setLoad("Opened “" + book.title + "” — " + doneCount() + " pages already translated. Press Start to continue where you left off.", "ok");
    $("translateCard").scrollIntoView({ behavior: "smooth" });
  });
  $("library").querySelectorAll("[data-del]").forEach((btn) => btn.onclick = async () => {
    if (!confirm("Delete this saved book and its translation from this browser?")) return;
    await DB.remove(btn.dataset.del);
    if (book && book.id === btn.dataset.del) { book = null; $("translateCard").hidden = true; $("readCard").hidden = true; }
    refreshLibrary();
  });
}

/* ---------------- translation run ---------------- */
async function runTranslation(onlyFailed) {
  if (!book || running) return;
  const from = Math.max(1, +$("pageFrom").value || 1);
  const to = Math.min(book.pages.length, +$("pageTo").value || book.pages.length);
  const targets = book.pages.filter((p) =>
    p.n >= from && p.n <= to && p.en.trim() &&
    (onlyFailed ? p.status === "error" : p.status !== "done"));
  if (!targets.length) { setProgress("Nothing to translate in pages " + from + "–" + to + " — already done. 🎉", "ok"); return; }

  running = true; pauseRequested = false;
  $("startBtn").disabled = true; $("pauseBtn").hidden = false; $("retryBtn").hidden = true;
  localStorage.setItem("boi-engine", $("engine").value);
  localStorage.setItem("boi-mm-email", $("mmEmail").value.trim());
  localStorage.setItem("boi-glossary", $("glossary").value);
  try { wakeLock = await navigator.wakeLock.request("screen"); } catch (e) { /* optional */ }

  const enginePref = $("engine").value;
  const delay = +$("delay").value;
  const glossary = parseGlossary();
  const maxChars = enginePref === "mymemory" ? 420 : 900;
  const jobs = [];
  for (const page of targets) for (const chunk of chunkText(page.en, maxChars)) jobs.push({ page, chunk });
  const pageParts = new Map(targets.map((p) => [p.n, []]));
  const pageEngines = new Map();
  const started = Date.now();
  let doneChunks = 0, failedPages = new Set();

  setProgress("Translating " + targets.length + " pages (" + jobs.length + " chunks)…");
  for (const job of jobs) {
    if (pauseRequested) break;
    if (failedPages.has(job.page.n)) { doneChunks++; continue; }
    try {
      const { text, engine } = await translateChunk(job.chunk, enginePref, glossary);
      pageParts.get(job.page.n).push(text);
      pageEngines.set(job.page.n, engine);
    } catch (e) {
      failedPages.add(job.page.n);
      job.page.status = "error";
      const quota = String(e.message) === "MYMEMORY_QUOTA";
      setProgress(quota
        ? "Free MyMemory daily limit reached. Your progress is saved — continue tomorrow, add an email above for a bigger limit, or use desktop Chrome's on-device engine."
        : "Page " + job.page.n + " failed (" + e.message + "). Continuing with other pages; retry failed pages later.", "err");
      if (quota && enginePref === "mymemory") { doneChunks++; break; }
    }
    doneChunks++;
    // page finished? save immediately so a crash/close loses nothing
    const pageJobsLeft = jobs.slice(doneChunks).some((j) => j.page.n === job.page.n);
    if (!pageJobsLeft && !failedPages.has(job.page.n)) {
      job.page.bn = pageParts.get(job.page.n).join("\n\n");
      job.page.status = "done";
      job.page.engine = pageEngines.get(job.page.n) || "";
      await DB.save(book);
      if (currentPage === job.page.n) renderReader();
    }
    const elapsed = (Date.now() - started) / 1000;
    const eta = doneChunks ? (elapsed / doneChunks) * (jobs.length - doneChunks) : null;
    updateStats(doneChunks, jobs.length, eta);
    if (!pauseRequested) setProgress("Translating… page " + job.page.n + " · chunk " + doneChunks + "/" + jobs.length +
      " · " + doneCount() + "/" + book.pages.length + " pages done. Progress auto-saves after every page.");
    if (delay && enginePref !== "chrome") await sleep(delay);
  }

  running = false;
  $("startBtn").disabled = false; $("pauseBtn").hidden = true;
  if (wakeLock) { try { await wakeLock.release(); } catch (e) {} wakeLock = null; }
  await DB.save(book);
  refreshBookUI(); refreshLibrary();
  if (pauseRequested) setProgress("Paused. " + doneCount() + "/" + book.pages.length + " pages done and saved — press Start anytime to resume.", "ok");
  else if (failedPages.size) setProgress("Finished this run with " + failedPages.size + " failed page(s). " + doneCount() + "/" + book.pages.length + " pages done. Use “Retry failed pages” (slower delay helps if rate-limited).", "err");
  else setProgress("Done! 🎉 " + doneCount() + "/" + book.pages.length + " pages translated. Read below or download the Bangla book.", "ok");
}

/* ---------------- export ---------------- */
function download(name, blob) {
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 4000);
}
const safeName = (s) => s.replace(/[^\w\- ]+/g, "").trim().replace(/\s+/g, "-").slice(0, 60) || "book";
function exportText(bilingual) {
  const parts = [book.title, "English → Bangla translation (Boi Onubad)", ""];
  for (const p of book.pages) {
    parts.push("\n——— Page " + p.n + " ———\n");
    if (bilingual) parts.push(p.en + "\n");
    parts.push(p.bn || "[not translated yet]");
  }
  return parts.join("\n");
}
/* Book-format export: cover + one sheet per original page (same order/count),
   book margins, justified Bangla, printed page numbers. Rendered by the
   browser so Bengali shaping (যুক্তাক্ষর) stays correct; Save-as-PDF from print. */
function exportBookHtml(b, paper) {
  paper = paper === "A5" ? "A5" : "A4";
  const done = b.pages.filter((p) => p.status === "done").length;
  const cssTitle = String(b.title).replace(/["\\<>]/g, "");
  const body = b.pages.map((p) => {
    const inner = p.bn
      ? p.bn.split(/\n{2,}/).map((x) => "<p>" + esc(x) + "</p>").join("")
      : '<div class="empty">[ এই পৃষ্ঠায় কোনো লেখা ছিল না ]<br><span>Original page ' + p.n +
        " was empty / scanned image, so it is kept blank to match the original page numbers.</span></div>";
    return '<section class="page"><h2>— পৃষ্ঠা ' + p.n + " —</h2>" + inner + "</section>";
  }).join("\n");
  return "<!DOCTYPE html><html lang=\"bn\"><head><meta charset=\"utf-8\"><title>" + esc(b.title) +
    " — বাংলা অনুবাদ</title>" +
    '<link rel="preconnect" href="https://fonts.googleapis.com">' +
    '<link href="https://fonts.googleapis.com/css2?family=Hind+Siliguri:wght@400;500;600;700&family=Fraunces:opsz,wght@9..144,700&display=swap" rel="stylesheet">' +
    "<style>" +
    "@page{size:" + paper + ";margin:22mm 18mm 20mm;" +
    '@bottom-center{content:counter(page);font-family:"Hind Siliguri",sans-serif;font-size:10pt;color:#777}' +
    '@top-center{content:"' + cssTitle + ' — বাংলা অনুবাদ";font-family:"Hind Siliguri",sans-serif;font-size:9pt;color:#999}}' +
    "@page:first{@top-center{content:none}@bottom-center{content:none}}" +
    "*{box-sizing:border-box}body{font-family:'Hind Siliguri','Noto Sans Bengali',sans-serif;color:#1d2420;margin:0}" +
    ".cover{height:" + (paper === "A5" ? "158mm" : "235mm") + ";display:flex;flex-direction:column;align-items:center;justify-content:center;text-align:center;border:3px double #065f46;border-radius:6px;padding:20mm 12mm;break-after:page}" +
    ".cover .orn{font-size:34pt;color:#c98a1b}.cover h1{font-family:Fraunces,'Hind Siliguri',serif;font-size:30pt;line-height:1.25;margin:8mm 0 4mm;color:#065f46}" +
    ".cover .sub{font-size:17pt;font-weight:600}.cover .meta{margin-top:12mm;color:#666;font-size:11.5pt;line-height:1.8}" +
    "section.page{break-after:page}section.page:last-child{break-after:auto}" +
    "section.page h2{text-align:center;color:#8a7a4d;font-size:10.5pt;font-weight:600;letter-spacing:.06em;margin:0 0 7mm}" +
    "section.page p{font-size:12.5pt;line-height:1.95;text-align:justify;margin:0 0 4.5mm;text-indent:1.6em}" +
    "section.page p:first-of-type{text-indent:0}" +
    ".empty{margin-top:35mm;text-align:center;color:#888;font-size:13pt;line-height:2;border:1.5px dashed #ccc;border-radius:8px;padding:10mm}" +
    ".empty span{font-size:10.5pt}" +
    "@media screen{body{max-width:780px;margin:30px auto;padding:0 20px}.cover{height:auto;min-height:70vh}section.page{border-bottom:1px solid #e7ddc8;padding:26px 0}}" +
    "</style></head><body>" +
    '<div class="cover"><div class="orn">অ</div><h1>' + esc(b.title) + '</h1>' +
    '<div class="sub">বাংলা অনুবাদ</div>' +
    '<div class="meta">মূল বইয়ের পৃষ্ঠা অনুযায়ী অনুবাদ<br>' + done + " / " + b.pages.length +
    " পৃষ্ঠা অনূদিত · Boi Onubad</div></div>" +
    body + "</body></html>";
}
function exportHtml() { return exportBookHtml(book, $("pdfPaper") ? $("pdfPaper").value : "A4"); }
function printBookPdf() {
  const html = exportBookHtml(book, $("pdfPaper").value);
  const w = window.open("", "_blank");
  if (!w) { // popup blocked: fall back to downloading the same book HTML
    download(safeName(book.title) + "-bangla-book.html", new Blob([html], { type: "text/html;charset=utf-8" }));
    $("exportMsg").textContent = "Popup was blocked, so the book HTML was downloaded instead — open it and press Ctrl+P → Save as PDF.";
    $("exportMsg").className = "msg err";
    return;
  }
  w.document.open();
  w.document.write(html.replace("</body>",
    "<script>window.addEventListener('load',function(){var go=function(){setTimeout(function(){window.print()},500)};" +
    "if(document.fonts&&document.fonts.ready){document.fonts.ready.then(go)}else{go()}});<\/script></body>"));
  w.document.close();
  $("exportMsg").textContent = "Print window opened — choose Destination: Save as PDF, paper " +
    $("pdfPaper").value + ", then Save. Your book will be cover + " + book.pages.length + " pages.";
  $("exportMsg").className = "msg ok";
}
async function exportEpub() {
  const zip = new JSZip();
  zip.file("mimetype", "application/epub+zip", { compression: "STORE" });
  zip.file("META-INF/container.xml",
    '<?xml version="1.0"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>');
  const perFile = 10, files = [];
  for (let i = 0; i < book.pages.length; i += perFile) {
    const slice = book.pages.slice(i, i + perFile);
    const name = "chap" + (files.length + 1) + ".xhtml";
    const body = slice.map((p) => "<h2>পৃষ্ঠা " + p.n + "</h2>" +
      (p.bn ? p.bn.split(/\n{2,}/).map((x) => "<p>" + esc(x) + "</p>").join("") : "<p><em>[not translated yet]</em></p>")).join("");
    zip.file("OEBPS/" + name,
      '<?xml version="1.0" encoding="utf-8"?><html xmlns="http://www.w3.org/1999/xhtml" lang="bn"><head><title>' +
      esc(book.title) + "</title></head><body>" + body + "</body></html>");
    files.push(name);
  }
  const manifest = files.map((f, i) => '<item id="c' + i + '" href="' + f + '" media-type="application/xhtml+xml"/>').join("");
  const spine = files.map((f, i) => '<itemref idref="c' + i + '"/>').join("");
  zip.file("OEBPS/content.opf",
    '<?xml version="1.0" encoding="utf-8"?><package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="uid">' +
    '<metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:identifier id="uid">urn:uuid:' + book.id +
    "</dc:identifier><dc:title>" + esc(book.title) + " — বাংলা অনুবাদ</dc:title><dc:language>bn</dc:language>" +
    '<meta property="dcterms:modified">' + new Date().toISOString().replace(/\.\d+Z$/, "Z") + "</meta></metadata>" +
    "<manifest>" + manifest + "</manifest><spine>" + spine + "</spine></package>");
  return zip.generateAsync({ type: "blob", mimeType: "application/epub+zip" });
}


/* ---------------- OCR for scanned pages (free, in-browser) ---------------- */
function cleanOcrText(text) {
  return String(text || "").replace(/\r\n/g, "\n").replace(/-\n(?=[a-z])/g, "")
    .replace(/[ \t]+/g, " ").replace(/\n{3,}/g, "\n\n").trim();
}
function loadScriptOnce(src) {
  return new Promise((res, rej) => {
    if (document.querySelector('script[src="' + src + '"]')) return res();
    const s = document.createElement("script");
    s.src = src; s.onload = res;
    s.onerror = () => rej(new Error("Could not download the OCR engine — check internet and try again."));
    document.head.appendChild(s);
  });
}
async function ocrEmptyPages(file) {
  if (!book || ocrRunning || running) return;
  const targets = book.pages.filter((p) => p.status === "empty");
  if (!targets.length) return;
  ocrRunning = true;
  $("ocrBtn").disabled = true; $("startBtn").disabled = true;
  let worker = null;
  try {
    if (!window.pdfjsLib) throw new Error("PDF reader failed to load — check internet and reload.");
    pdfjsLib.GlobalWorkerOptions.workerSrc = "https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js";
    const pdf = await pdfjsLib.getDocument({ data: await file.arrayBuffer() }).promise;
    if (pdf.numPages !== book.pages.length) {
      throw new Error("That PDF has " + pdf.numPages + " pages but this book has " + book.pages.length +
        " — please choose the same PDF you translated. Nothing was changed.");
    }
    setProgress("Loading free OCR engine (first time downloads a few MB, then it is cached)…");
    await loadScriptOnce("https://cdn.jsdelivr.net/npm/tesseract.js@5/dist/tesseract.min.js");
    worker = await Tesseract.createWorker("eng");
    let filled = 0, stillBlank = 0;
    for (let i = 0; i < targets.length; i++) {
      const p = targets[i];
      setProgress("OCR page " + p.n + " (" + (i + 1) + "/" + targets.length + ") — reading the scanned image…");
      const page = await pdf.getPage(p.n);
      const base = page.getViewport({ scale: 1 });
      const viewport = page.getViewport({ scale: Math.min(2.5, 2200 / base.width) });
      const canvas = document.createElement("canvas");
      canvas.width = Math.floor(viewport.width); canvas.height = Math.floor(viewport.height);
      const ctx = canvas.getContext("2d");
      ctx.fillStyle = "#ffffff"; ctx.fillRect(0, 0, canvas.width, canvas.height);
      await page.render({ canvasContext: ctx, viewport }).promise;
      const { data } = await worker.recognize(canvas);
      const text = cleanOcrText(data && data.text);
      if (words(text) > 3) { p.en = text; p.status = "pending"; p.engine = ""; filled++; }
      else stillBlank++;
      await DB.save(book); // save after every page, like translation
    }
    refreshBookUI(); refreshLibrary();
    setProgress(filled
      ? "OCR done ✅ Text found on " + filled + " page(s)" + (stillBlank ? "; " + stillBlank + " page(s) look truly blank/picture-only and stay blank" : "") +
        ". Now press ▶ Start translating — only the new pages will translate, your finished pages are skipped."
      : "OCR finished but found no readable English text on those pages — they may be blank or pictures only. Nothing was changed.",
      filled ? "ok" : "err");
  } catch (e) {
    setProgress("OCR stopped: " + e.message, "err");
  } finally {
    if (worker) { try { await worker.terminate(); } catch (e) {} }
    ocrRunning = false;
    $("ocrBtn").disabled = false; $("startBtn").disabled = false;
  }
}

/* ---------------- loading books ---------------- */
async function loadFile(file) {
  setLoad("Reading " + file.name + "…");
  try {
    const ext = file.name.split(".").pop().toLowerCase();
    let title = file.name.replace(/\.[^.]+$/, ""), pages;
    lastPdfFile = ext === "pdf" ? file : null;
    if (ext === "pdf") pages = await readPDF(file);
    else if (ext === "epub") { const r = await readEPUB(file); pages = r.pages; if (r.title) title = r.title; }
    else if (ext === "docx") pages = await readDOCX(file);
    else pages = textToPages(await file.text());
    pages = pages.map((p) => p.trim());
    const textPages = pages.filter((p) => words(p) > 3).length;
    if (!pages.length || (textPages === 0 && ext !== "pdf")) {
      setLoad("No readable text found in this file.", "err");
      return;
    }
    book = newBook(title, pages);
    currentPage = 1; $("pageTo").dataset.touched = "";
    await DB.save(book);
    refreshBookUI(); refreshLibrary();
    const totalWords = book.pages.reduce((a, p) => a + words(p.en), 0);
    setLoad(textPages === 0
      ? "Loaded “" + title + "”: " + pages.length + " scanned pages with no text layer. Press the 🔍 OCR button in Step 2 to read them free in your browser."
      : "Loaded “" + title + "”: " + pages.length + " pages, ~" + totalWords.toLocaleString() +
        " words. Saved in this browser. Now choose pages and press Start — try pages 1–5 first.", "ok");
    $("translateCard").scrollIntoView({ behavior: "smooth" });
  } catch (e) {
    setLoad("Could not read this file: " + e.message, "err");
  }
}

const SAMPLE = [
  "The old library stood at the end of a narrow street, where the morning light fell across rows of quiet shelves. Every book in that room had travelled farther than most people ever would. Some had crossed oceans in wooden boxes, others had survived fires, floods, and the slow hunger of insects. Yet when a reader opened one, the journey began again.\n\nMaya had come to the library to find a single answer. She carried a notebook, a pencil worn down to a stub, and a question she was almost afraid to ask. If knowledge could be locked inside a language she did not know, she wondered, how could it ever belong to her?",
  "The librarian smiled as if he had heard the question many times before. \"A book is not a wall,\" he said. \"It is a bridge that has not been built yet. Every translation is a plank, every reader is a builder.\" He placed a heavy English volume in her hands and told her not to fear its size. Four hundred pages, he explained, is only one page repeated with patience four hundred times.\n\nThat evening Maya translated the first page slowly, word by word. The sentences resisted her, then yielded, then suddenly sang. She understood that she did not need to finish the book in a day. She only needed a way to return tomorrow and continue from exactly where she had stopped.",
  "Weeks passed. The notebook filled with new words, and the words filled with meaning. Maya learned that a difficult chapter is only a crowd of small sentences, and that even the longest book becomes friendly when it is divided into pieces a person can carry. On the final evening she closed the volume and looked at her Bangla pages, stacked neatly beside it.\n\nThe bridge was built. On one side stood the author, speaking English across a hundred years. On the other side stood Maya, answering in Bangla. Between them, page by page, a whole world had learned to cross over."
];

/* ---------------- wiring ---------------- */
async function init() {
  // restore settings
  if (localStorage.getItem("boi-engine")) $("engine").value = localStorage.getItem("boi-engine");
  $("mmEmail").value = localStorage.getItem("boi-mm-email") || "";
  $("glossary").value = localStorage.getItem("boi-glossary") || "";

  const state = await checkChrome();
  const box = $("engineStatus");
  if (state === "available") box.innerHTML = "✅ <strong>Best engine ready:</strong> Chrome's on-device English → Bengali translator is available in this browser. Unlimited and free — a 400-page book is realistic here.";
  else if (state === "downloadable" || state === "downloading") box.innerHTML = "✅ <strong>Unlimited free engine found:</strong> Chrome can translate English → Bengali on this device. The first translation downloads the Bengali language pack once (internet needed), after that it is free, unlimited and private.";
  else {
    box.className = "engine-status warn";
    box.innerHTML = "⚠️ Chrome's on-device translator is <strong>not available in this browser</strong>, so online free engines will be used — they have daily limits and a 400-page book may take days. For the full book, open this page in <strong>desktop Chrome (version 138+)</strong>.";
  }
  updateEngineHint();

  const drop = $("drop"), fileInput = $("file");
  drop.onclick = () => fileInput.click();
  drop.onkeydown = (e) => { if (e.key === "Enter" || e.key === " ") fileInput.click(); };
  ["dragover", "dragenter"].forEach((ev) => drop.addEventListener(ev, (e) => { e.preventDefault(); drop.classList.add("over"); }));
  ["dragleave", "drop"].forEach((ev) => drop.addEventListener(ev, (e) => { e.preventDefault(); drop.classList.remove("over"); }));
  drop.addEventListener("drop", (e) => { const f = e.dataTransfer.files[0]; if (f) loadFile(f); });
  fileInput.onchange = () => { if (fileInput.files[0]) loadFile(fileInput.files[0]); };

  $("pasteBtn").onclick = async () => {
    const text = $("pasteText").value.trim();
    if (!text) { setLoad("Paste some English text first.", "err"); return; }
    lastPdfFile = null; book = newBook($("pasteTitle").value.trim() || "Pasted text", textToPages(text));
    currentPage = 1; $("pageTo").dataset.touched = "";
    await DB.save(book); refreshBookUI(); refreshLibrary();
    setLoad("Loaded " + book.pages.length + " page(s). Press Start to translate.", "ok");
  };
  $("sampleBtn").onclick = async () => {
    lastPdfFile = null; book = newBook("The Bridge of Pages (sample)", SAMPLE);
    currentPage = 1; $("pageTo").dataset.touched = "";
    await DB.save(book); refreshBookUI(); refreshLibrary();
    setLoad("Sample book loaded (3 pages). Press Start and watch it become Bangla.", "ok");
    $("translateCard").scrollIntoView({ behavior: "smooth" });
  };

  $("engine").onchange = updateEngineHint;
  $("pageTo").onchange = () => { $("pageTo").dataset.touched = "1"; };
  $("startBtn").onclick = () => runTranslation(false);
  $("retryBtn").onclick = () => runTranslation(true);
  $("pauseBtn").onclick = () => { pauseRequested = true; setProgress("Pausing after the current chunk…"); };
  $("ocrBtn").onclick = () => {
    if (lastPdfFile) ocrEmptyPages(lastPdfFile);
    else { setProgress("Choose the same PDF again so OCR can read its scanned pages — your translation stays untouched."); $("ocrFile").click(); }
  };
  $("ocrFile").onchange = () => { if ($("ocrFile").files[0]) { lastPdfFile = $("ocrFile").files[0]; ocrEmptyPages(lastPdfFile); $("ocrFile").value = ""; } };

  $("prevBtn").onclick = () => { currentPage--; renderReader(); };
  $("nextBtn").onclick = () => { currentPage++; renderReader(); };
  $("pageJump").onchange = () => { currentPage = +$("pageJump").value || 1; renderReader(); };
  $("viewMode").onchange = renderReader;
  let fontSize = 19;
  $("fontPlus").onclick = () => { fontSize = Math.min(30, fontSize + 1); $("reader").style.fontSize = fontSize + "px"; };
  $("fontMinus").onclick = () => { fontSize = Math.max(14, fontSize - 1); $("reader").style.fontSize = fontSize + "px"; };

  const needBook = () => { if (!book) { $("exportMsg").textContent = "Load a book first."; return false; } return true; };
  $("dlPdf").onclick = () => { if (needBook()) printBookPdf(); };
  $("dlBn").onclick = () => { if (needBook()) download(safeName(book.title) + "-bangla.txt", new Blob(["\ufeff" + exportText(false)], { type: "text/plain;charset=utf-8" })); };
  $("dlBoth").onclick = () => { if (needBook()) download(safeName(book.title) + "-english-bangla.txt", new Blob(["\ufeff" + exportText(true)], { type: "text/plain;charset=utf-8" })); };
  $("dlHtml").onclick = () => { if (needBook()) download(safeName(book.title) + "-bangla-book.html", new Blob([exportHtml()], { type: "text/html;charset=utf-8" })); };
  $("dlEpub").onclick = async () => { if (needBook()) download(safeName(book.title) + "-bangla.epub", await exportEpub()); };
  $("copyPage").onclick = async () => {
    if (!needBook()) return;
    const p = book.pages[currentPage - 1];
    await navigator.clipboard.writeText(p.bn || p.en);
    $("exportMsg").textContent = "Page " + p.n + " copied.";
    $("exportMsg").className = "msg ok";
  };

  refreshLibrary().catch(() => {});
}
function updateEngineHint() {
  const v = $("engine").value;
  $("engineHint").textContent =
    v === "chrome" ? (["available", "downloadable", "downloading"].includes(chromeState)
      ? "On-device, unlimited, private. Best for 400 pages."
      : "⚠️ Not available in this browser — use desktop Chrome 138+.")
    : v === "google" ? "Free web endpoint; may rate-limit on very long runs. Use slow delay if needed."
    : v === "mymemory" ? "Only ~5,000 chars/day free (~50,000 with email) — a few pages a day. Fallback only."
    : "Uses Chrome on-device if available, otherwise free online engines with automatic fallback.";
}
if (typeof document !== "undefined") document.addEventListener("DOMContentLoaded", init);
if (typeof module !== "undefined" && module.exports) module.exports = { chunkText, splitSentences, protect, restore, exportBookHtml, cleanOcrText };
