# Boi Onubad — Free English Book to Bangla Translator

**Live site:** https://azmiakhi25-cpu.github.io/english-book-to-bangla-translator/

Translate a whole English book to Bangla (বাংলা) free, in your browser — built for a
**400-page book**, not a paragraph.

## What it does

- Upload **PDF, EPUB, TXT, MD or DOCX** (or paste text), up to 400+ pages
- Translates **page by page** with progress, ETA and word counts
- **Pause / resume** anytime — progress auto-saves after every page in your browser
  (IndexedDB), so you can close the tab and continue tomorrow
- Translate a **page range** first (e.g. pages 1–5) to check quality
- **Glossary** for character names and technical terms that must always come out
  as your chosen Bangla
- Read **Bangla only** or **English + Bangla side by side**, adjustable text size
- Export a **book-format Bangla PDF** (cover page + one Bangla page per original
  page, same order and page count, book margins, page numbers, A4/A5 — via
  print → Save as PDF so Bengali shaping stays correct), plus Bangla TXT,
  bilingual TXT, book HTML, and **Bangla EPUB** for phone readers
- Keeps your screen awake during a long run

## How is it free for 400 pages?

The main engine is **Chrome's built-in Translator API** (Chrome 138+ on desktop),
which supports English → Bengali and runs **on your own computer**: no API key,
no per-word charge, no daily cap, and the book text is not sent to any server.
The first use downloads Chrome's Bengali language pack once.

If that engine is unavailable (other browsers, phones), the app falls back to free
online engines:

- **Google Translate** free web endpoint — much larger volume, but can rate-limit;
  use the built-in slow delay and pause/resume.
- **MyMemory** free API — only about 5,000 characters/day anonymously
  (~50,000/day if you add an email in the app), so it is a fallback for a few
  pages a day, not a whole book.

**Honest advice:** for a full 400-page book, open the site in desktop Chrome.

## Privacy

There is no server. Your book and its translation are stored only in your
browser on your device; nothing is uploaded to GitHub. If you use an online
fallback engine, text chunks are sent to that translation service — the Chrome
on-device engine avoids even that.

## Limits

- Scanned / image-only pages contain no text layer. Use the **🔍 OCR
  empty/scanned pages** button in Step 2: it reads those pages free inside your
  browser (Tesseract.js English, nothing uploaded, ~10–30 seconds per page),
  then Start translates only the recovered pages. Truly blank or picture-only
  pages stay blank.
- Machine translation is for reading and study. Edit before publishing, and only
  distribute a translation if you hold the rights to the book.

## Run it yourself

Static site — no build step. Open `index.html`, or serve the folder:

```bash
python3 -m http.server 8000
```

PDF reading uses pdf.js and EPUB/DOCX use JSZip, both from CDN.
