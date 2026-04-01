const express  = require('express');
const multer   = require('multer');
const { v4: uuidv4 } = require('uuid');
const { PDFDocument, rgb, StandardFonts } = require('pdf-lib');
const path     = require('path');
const fs       = require('fs');

const app      = express();
const PORT     = process.env.PORT || 3000;
const BASE_URL = process.env.BASE_URL || `http://localhost:${PORT}`;

// ── Directories ───────────────────────────────────────────────────────────────
const DATA_DIR    = process.env.DATA_DIR || __dirname;
const UPLOADS_DIR = path.join(DATA_DIR, 'uploads');
if (!fs.existsSync(UPLOADS_DIR)) fs.mkdirSync(UPLOADS_DIR, { recursive: true });

// ── Database ──────────────────────────────────────────────────────────────────
const initSqlJs = require('sql.js');
const DB_PATH   = path.join(DATA_DIR, 'signflow.db');
let db;

async function initDB() {
  const SQL = await initSqlJs();
  db = fs.existsSync(DB_PATH)
    ? new SQL.Database(fs.readFileSync(DB_PATH))
    : new SQL.Database();
  db.run(`
    CREATE TABLE IF NOT EXISTS documents (
      id            TEXT PRIMARY KEY,
      name          TEXT NOT NULL,
      file_path     TEXT NOT NULL,
      original_path TEXT NOT NULL,
      created_at    TEXT DEFAULT (datetime('now'))
    );
    CREATE TABLE IF NOT EXISTS signers (
      id              TEXT PRIMARY KEY,
      document_id     TEXT NOT NULL,
      name            TEXT NOT NULL,
      email           TEXT,
      role            TEXT,
      row_index       INTEGER,
      token           TEXT UNIQUE NOT NULL,
      status          TEXT DEFAULT 'pending',
      signature       TEXT,
      signature_image TEXT,
      signed_at       TEXT
    );
  `);
  saveDB();
}

function saveDB() { fs.writeFileSync(DB_PATH, Buffer.from(db.export())); }
function dbAll(sql, p = []) {
  try {
    const s = db.prepare(sql); s.bind(p);
    const rows = []; while (s.step()) rows.push(s.getAsObject()); s.free();
    return rows;
  } catch { return []; }
}
function dbGet(sql, p = []) { return dbAll(sql, p)[0] || null; }
function dbRun(sql, p = []) { db.run(sql, p); saveDB(); }

// ── Middleware ────────────────────────────────────────────────────────────────
app.use(express.json({ limit: '50mb' }));
app.use(express.urlencoded({ extended: true }));
app.use(express.static(path.join(__dirname, 'public')));
app.use('/uploads', express.static(UPLOADS_DIR));

const storage = multer.diskStorage({
  destination: UPLOADS_DIR,
  filename: (req, file, cb) => cb(null, `${uuidv4()}-${file.originalname}`)
});
const upload      = multer({ storage, fileFilter: (req, file, cb) => cb(null, file.mimetype === 'application/pdf') });
const uploadMulti = multer({ storage, fileFilter: (req, file, cb) => cb(null, file.mimetype === 'application/pdf') });

// ── PDF Indexer ───────────────────────────────────────────────────────────────
// Extracts:
//   textItems: all text with x/y positions (merged per line)
//   boxes:     drawn rectangles that look like signature cells
async function indexPDF(pdfPath) {
  const pdfjsLib = require('pdfjs-dist/legacy/build/pdf.js');
  pdfjsLib.GlobalWorkerOptions.workerSrc = false;

  const data   = new Uint8Array(fs.readFileSync(pdfPath));
  const pdfDoc = await pdfjsLib.getDocument({
    data, useWorkerFetch: false, isEvalSupported: false, useSystemFonts: true
  }).promise;

  const rawText = [];
  const boxes   = [];

  for (let p = 1; p <= pdfDoc.numPages; p++) {
    const page = await pdfDoc.getPage(p);
    const vp   = page.getViewport({ scale: 1 });

    // ── Text ─────────────────────────────────────────────────────────────────
    const content = await page.getTextContent();
    for (const item of content.items) {
      if (!item.str || !item.str.trim()) continue;
      rawText.push({
        str: item.str.trim(),
        x: item.transform[4],
        y: item.transform[5],
        w: item.width || 0,
        pageIndex: p - 1,
        pageHeight: vp.height,
      });
    }

    // ── Drawn rectangles (signature boxes) ───────────────────────────────────
    try {
      const ops = await page.getOperatorList();
      const OPS = pdfjsLib.OPS;
      for (let i = 0; i < ops.fnArray.length; i++) {
        if (ops.fnArray[i] === OPS.rectangle) {
          const args = ops.argsArray[i];
          if (args && args.length === 4) {
            const [rx, ry, rw, rh] = args;
            // Keep boxes in signature-cell size range
            if (rw > 30 && rw < 350 && Math.abs(rh) > 5 && Math.abs(rh) < 50) {
              boxes.push({ x: rx, y: ry, w: rw, h: Math.abs(rh), pageIndex: p - 1 });
            }
          }
        }
      }
    } catch (e) { /* non-critical */ }
  }

  // ── Merge text items on the same line ─────────────────────────────────────
  const YTOL_MERGE = 3;
  const merged = [];
  const used   = new Set();

  for (let i = 0; i < rawText.length; i++) {
    if (used.has(i)) continue;
    const base = rawText[i];
    const line = rawText
      .map((it, idx) => ({ ...it, _idx: idx }))
      .filter(it => !used.has(it._idx) && it.pageIndex === base.pageIndex && Math.abs(it.y - base.y) < YTOL_MERGE)
      .sort((a, b) => a.x - b.x);
    for (const it of line) { merged.push(it); used.add(it._idx); }
    if (line.length > 1) {
      merged.push({
        str: line.map(it => it.str).join(' '),
        x: line[0].x, y: base.y,
        w: line.reduce((s, it) => s + (it.w || 0), 0),
        pageIndex: base.pageIndex,
        pageHeight: base.pageHeight,
        _merged: true,
      });
    }
  }

  return { textItems: merged, boxes };
}

// ── Keyword classifiers ───────────────────────────────────────────────────────
function normalise(str) {
  return str.toLowerCase().replace(/[^a-z0-9 ]/g, '').replace(/\s+/g, ' ').trim();
}

// Signature-area triggers — any of these near a role = signature goes there
const SIG_TRIGGERS = [
  'signed', 'signed:', 'signature', 'signature:', 'sign here',
  'signing space', 'sign below', 'sign off',
  'authorised by', 'authorized by',
  'approval sign', 'approval sign-off', 'approval sign off',
  'signatory', 'print name', 'name:',
];

// Date-field triggers — if found near signature, fill in the signed date
const DATE_TRIGGERS = [
  'date', 'date:', 'dated', 'date signed', 'signing date', 'date of signing',
];

function isSigTrigger(str)  { const n = normalise(str); return SIG_TRIGGERS.some(t => n === t || n.startsWith(t)); }
function isDateTrigger(str) { const n = normalise(str); return DATE_TRIGGERS.some(t => n === t || n.startsWith(t)); }
function isBlankArea(str)   { return /^[_\-\.]{4,}$/.test(str.trim()); }

// ── Signature Position Finder ─────────────────────────────────────────────────
// Indexes the PDF for: role text, sig triggers, drawn boxes, underscores, date fields.
// Priority:
//   1. Sig trigger keyword (Signed:, Signature:, Sign here, etc.) on same line
//   2. Drawn rectangle box on same line
//   3. Blank underscores on same line
//   4. Sig trigger on line below
//   5. Drawn rectangle below role
//   6. Blank underscores below role
//   7. Right of role text (last resort)
// Date: independently detected near the sig position and filled in separately.

function findSigPosition(textItems, boxes, role) {
  if (!role) return null;
  const normRole = normalise(role);
  const keywords = normRole.split(' ').filter(w => w.length > 3);
  if (keywords.length === 0) return null;

  function roleScore(str) {
    const n = normalise(str);
    return keywords.filter(k => n.includes(k)).length / keywords.length;
  }

  const candidates = textItems
    .map(item => ({ ...item, score: roleScore(item.str) }))
    .filter(item => item.score >= 0.5)
    .sort((a, b) => b.score - a.score);

  if (candidates.length === 0) return null;
  const roleItem = candidates[0];

  const YTOL = 8;
  const YROW = 22;

  const sameLine = textItems.filter(i =>
    i.pageIndex === roleItem.pageIndex && Math.abs(i.y - roleItem.y) < YTOL
  ).sort((a, b) => a.x - b.x);

  const belowItems = textItems.filter(i =>
    i.pageIndex === roleItem.pageIndex &&
    i.y < roleItem.y &&
    roleItem.y - i.y < YROW * 3
  ).sort((a, b) => b.y - a.y);

  // Boxes on same page, near the role row (same line or below)
  const nearBoxes = boxes.filter(b =>
    b.pageIndex === roleItem.pageIndex &&
    roleItem.y - (b.y + b.h) >= -YTOL &&
    roleItem.y - (b.y + b.h) < YROW * 4
  );

  // Find date field near anchorY — only returns if date keyword actually found
  function findDateNear(anchorY) {
    const nearby = textItems.filter(i =>
      i.pageIndex === roleItem.pageIndex &&
      i.y <= anchorY + YTOL &&
      anchorY - i.y < YROW * 4
    );
    const dt = nearby.find(i => isDateTrigger(i.str));
    if (!dt) return null;
    return { x: dt.x + (dt.w || dt.str.length * 4.5) + 6, y: dt.y };
  }

  function pos(x, y, boxH, boxW, anchorY) {
    return {
      pageIndex: roleItem.pageIndex,
      pageHeight: roleItem.pageHeight,
      x, y,
      boxH: boxH || 12,
      boxW: boxW || 80,
      datePos: findDateNear(anchorY != null ? anchorY : y),
    };
  }

  // ── 1. Sig trigger on same line ───────────────────────────────────────────
  const triggerSame = sameLine.find(i => isSigTrigger(i.str));
  if (triggerSame) return pos(triggerSame.x + 46, triggerSame.y - 6, 12, 80, triggerSame.y);

  // ── 2. Drawn box on same line (box top aligns with role row) ─────────────
  const boxSame = nearBoxes.find(b => Math.abs((b.y + b.h) - roleItem.y) < YTOL * 2);
  if (boxSame) return pos(boxSame.x + 3, boxSame.y + boxSame.h * 0.25, boxSame.h * 0.65, boxSame.w - 6, roleItem.y);

  // ── 3. Underscores on same line ───────────────────────────────────────────
  const blankSame = sameLine.find(i => isBlankArea(i.str));
  if (blankSame) return pos(blankSame.x + 2, blankSame.y + 2, 12, 80, blankSame.y);

  // ── 4. Sig trigger on line below ──────────────────────────────────────────
  const triggerBelow = belowItems.find(i => isSigTrigger(i.str));
  if (triggerBelow) return pos(triggerBelow.x + 46, triggerBelow.y - 6, 12, 80, triggerBelow.y);

  // ── 5. Drawn box below role ───────────────────────────────────────────────
  const boxBelow = nearBoxes
    .filter(b => (b.y + b.h) < roleItem.y - 2 && roleItem.y - (b.y + b.h) < YROW * 3)
    .sort((a, b) => (roleItem.y - (a.y + a.h)) - (roleItem.y - (b.y + b.h)))[0];
  if (boxBelow) return pos(boxBelow.x + 3, boxBelow.y + boxBelow.h * 0.25, boxBelow.h * 0.65, boxBelow.w - 6, roleItem.y);

  // ── 6. Underscores below ──────────────────────────────────────────────────
  const blankBelow = belowItems.find(i => isBlankArea(i.str));
  if (blankBelow) return pos(blankBelow.x + 2, blankBelow.y + 2, 12, 80, blankBelow.y);

  // ── 7. Right of role text (last resort) ───────────────────────────────────
  const rightmostX = Math.max(...sameLine.map(i => i.x + (i.w || 0)));
  return pos(Math.min(rightmostX + 20, 595 * 0.6), roleItem.y - 6, 12, 80, roleItem.y);
}

// ── PDF Stamping ──────────────────────────────────────────────────────────────
const LINE_COLOR = rgb(0.4, 0.4, 0.4);
const BLACK      = rgb(0, 0, 0);
const GRAY       = rgb(0.5, 0.5, 0.5);

async function stampPDF(docId) {
  const doc     = dbGet('SELECT * FROM documents WHERE id = ?', [docId]);
  const signers = dbAll('SELECT * FROM signers WHERE document_id = ? ORDER BY row_index', [docId]);
  if (!doc) return;

  const origPath = path.join(UPLOADS_DIR, doc.original_path);
  const outPath  = path.join(UPLOADS_DIR, doc.file_path);

  // Index the PDF for text + boxes
  let textItems = [], boxes = [];
  try {
    const indexed = await indexPDF(origPath);
    textItems = indexed.textItems;
    boxes     = indexed.boxes;
  } catch (e) {
    console.warn('PDF indexing failed, using fallback:', e.message);
  }

  const pdfDoc  = await PDFDocument.load(fs.readFileSync(origPath));
  const regular = await pdfDoc.embedFont(StandardFonts.Helvetica);
  const bold    = await pdfDoc.embedFont(StandardFonts.HelveticaBold);
  const italic  = await pdfDoc.embedFont(StandardFonts.HelveticaOblique);
  const pages   = pdfDoc.getPages();
  const placed  = new Set();

  // ── Place each approved signer inline ────────────────────────────────────
  for (const s of signers) {
    if (s.status !== 'approved') continue;

    const sigPos = findSigPosition(textItems, boxes, s.role);
    if (!sigPos) continue;

    const page = pages[sigPos.pageIndex];
    const sigX = sigPos.x;
    const boxH = sigPos.boxH || 12;
    const boxW = sigPos.boxW || 80;

    if (s.signature_image && s.signature_image.startsWith('data:image/png;base64,')) {
      try {
        const img   = await pdfDoc.embedPng(Buffer.from(s.signature_image.replace('data:image/png;base64,', ''), 'base64'));
        const scale = boxH / img.height;
        const imgW  = Math.min(boxW, img.width * scale);
        page.drawImage(img, { x: sigX, y: sigPos.y - boxH + 6, width: imgW, height: boxH });
      } catch (e) {
        console.error('sig image embed error:', e.message);
        _drawTypedSig(page, italic, s.name, sigX, sigPos.y + 4, 10);
      }
    } else if (s.signature && s.signature !== '[drawn]') {
      _drawTypedSig(page, italic, s.signature, sigX, sigPos.y + 4, 10);
    } else {
      _drawTypedSig(page, italic, s.name, sigX, sigPos.y + 4, 10);
    }

    // Fill in date only if a date field was found in the PDF
    if (s.signed_at && sigPos.datePos) {
      const d = new Date(s.signed_at + 'Z').toLocaleDateString('en-US', {
        year: 'numeric', month: 'short', day: 'numeric'
      });
      page.drawText(d, { x: sigPos.datePos.x, y: sigPos.datePos.y, size: 7, font: regular, color: rgb(0.4, 0.4, 0.4) });
    }

    placed.add(s.id);
  }

  // ── Fallback: unplaced signers go to bottom of last page ──────────────────
  const unplaced = signers.filter(s => !placed.has(s.id));
  if (unplaced.length > 0) {
    const lastPage = pages[pages.length - 1];
    const { width } = lastPage.getSize();
    const margin = 48, lineW = width - margin * 2, blockH = 80;
    const startY = 20 + unplaced.length * blockH + 30;

    lastPage.drawLine({ start: { x: margin, y: startY }, end: { x: width - margin, y: startY }, thickness: 0.5, color: LINE_COLOR });
    lastPage.drawText('SIGNATURES', { x: margin, y: startY + 8, size: 7, font: bold, color: GRAY });

    for (const s of unplaced) {
      const idx    = unplaced.indexOf(s);
      const blockY = startY - 18 - idx * blockH;

      lastPage.drawText(s.name || 'Signatory', { x: margin, y: blockY, size: 9, font: bold, color: BLACK });
      if (s.role) lastPage.drawText(s.role, { x: margin, y: blockY - 13, size: 7, font: regular, color: GRAY });

      const statusText  = s.status === 'approved' ? '[Signed]' : '[Pending]';
      const statusColor = s.status === 'approved' ? rgb(0.1, 0.6, 0.3) : rgb(0.7, 0.4, 0);
      lastPage.drawText(statusText, {
        x: width - margin - bold.widthOfTextAtSize(statusText, 8),
        y: blockY, size: 8, font: bold, color: statusColor,
      });
      if (s.signed_at) {
        const d = new Date(s.signed_at + 'Z').toLocaleDateString('en-US', { year: 'numeric', month: 'short', day: 'numeric' });
        lastPage.drawText(d, { x: width - margin - regular.widthOfTextAtSize(d, 7), y: blockY - 13, size: 7, font: regular, color: GRAY });
      }

      const lineY = blockY - 30;
      lastPage.drawLine({ start: { x: margin, y: lineY }, end: { x: margin + lineW * 0.55, y: lineY }, thickness: 0.5, color: LINE_COLOR });

      if (s.status === 'approved') {
        if (s.signature_image && s.signature_image.startsWith('data:image/png;base64,')) {
          try {
            const img = await pdfDoc.embedPng(Buffer.from(s.signature_image.replace('data:image/png;base64,', ''), 'base64'));
            const maxH = 26, scale = maxH / img.height;
            lastPage.drawImage(img, { x: margin + 4, y: lineY + 2, width: Math.min(lineW * 0.5, img.width * scale), height: maxH });
          } catch (e) { console.error('fallback sig embed:', e.message); }
        } else if (s.signature && s.signature !== '[drawn]') {
          _drawTypedSig(lastPage, italic, s.signature, margin + 4, lineY + 3);
        }
      }
    }
  }

  // Footer
  const lastPage = pages[pages.length - 1];
  const now = new Date().toLocaleString('en-US', { timeZone: 'UTC' });
  lastPage.drawText(`SignFlow · ${now} UTC`, { x: 48, y: 8, size: 6, font: regular, color: rgb(0.75, 0.75, 0.75) });

  fs.writeFileSync(outPath, await pdfDoc.save());
}

function _drawTypedSig(page, font, text, x, y, maxSize = 10) {
  let fontSize = maxSize;
  while (font.widthOfTextAtSize(text, fontSize) > 78 && fontSize > 5) fontSize -= 0.5;
  page.drawText(text, { x, y, size: fontSize, font, color: rgb(0.05, 0.15, 0.45) });
}

// ── Routes ────────────────────────────────────────────────────────────────────

// POST /api/documents — single PDF
app.post('/api/documents', upload.single('pdf'), (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ error: 'PDF required' });
    let signers;
    try { signers = JSON.parse(req.body.signers); }
    catch { return res.status(400).json({ error: 'Invalid signers JSON' }); }
    if (!Array.isArray(signers) || signers.length === 0)
      return res.status(400).json({ error: 'At least one signer required' });

    const docId = uuidv4(), origFile = req.file.filename, signFile = `signed-${origFile}`;
    fs.copyFileSync(path.join(UPLOADS_DIR, origFile), path.join(UPLOADS_DIR, signFile));
    dbRun('INSERT INTO documents (id, name, file_path, original_path) VALUES (?, ?, ?, ?)',
      [docId, req.file.originalname, signFile, origFile]);

    const created = signers.map((s, i) => {
      const id = uuidv4(), token = uuidv4(), row = s.rowIndex !== undefined ? s.rowIndex : i;
      dbRun('INSERT INTO signers (id, document_id, name, email, role, row_index, token) VALUES (?, ?, ?, ?, ?, ?, ?)',
        [id, docId, s.name, s.email || '', s.role || '', row, token]);
      return { id, name: s.name, email: s.email || '', role: s.role || '', rowIndex: row, token, approvalLink: `${BASE_URL}/approve/${token}` };
    });

    stampPDF(docId).catch(console.error);
    res.json({ success: true, documentId: docId, signers: created });
  } catch (err) { console.error(err); res.status(500).json({ error: err.message }); }
});

// POST /api/documents/bulk — multiple PDFs, same signers
app.post('/api/documents/bulk', uploadMulti.array('pdfs', 50), (req, res) => {
  try {
    if (!req.files || req.files.length === 0)
      return res.status(400).json({ error: 'At least one PDF required' });
    let signers;
    try { signers = JSON.parse(req.body.signers); }
    catch { return res.status(400).json({ error: 'Invalid signers JSON' }); }
    if (!Array.isArray(signers) || signers.length === 0)
      return res.status(400).json({ error: 'At least one signer required' });

    const results = req.files.map(file => {
      const docId = uuidv4(), origFile = file.filename, signFile = `signed-${origFile}`;
      fs.copyFileSync(path.join(UPLOADS_DIR, origFile), path.join(UPLOADS_DIR, signFile));
      dbRun('INSERT INTO documents (id, name, file_path, original_path) VALUES (?, ?, ?, ?)',
        [docId, file.originalname, signFile, origFile]);

      const created = signers.map((s, i) => {
        const id = uuidv4(), token = uuidv4(), row = s.rowIndex !== undefined ? s.rowIndex : i;
        dbRun('INSERT INTO signers (id, document_id, name, email, role, row_index, token) VALUES (?, ?, ?, ?, ?, ?, ?)',
          [id, docId, s.name, s.email || '', s.role || '', row, token]);
        return { id, name: s.name, email: s.email || '', role: s.role || '', rowIndex: row, token, approvalLink: `${BASE_URL}/approve/${token}` };
      });

      stampPDF(docId).catch(console.error);
      return { documentId: docId, name: file.originalname, signers: created };
    });

    res.json({ success: true, documents: results });
  } catch (err) { console.error(err); res.status(500).json({ error: err.message }); }
});

// GET /api/documents
app.get('/api/documents', (req, res) => {
  const docs = dbAll('SELECT * FROM documents ORDER BY created_at DESC');
  res.json(docs.map(d => ({ ...d, signers: dbAll('SELECT * FROM signers WHERE document_id = ? ORDER BY row_index', [d.id]) })));
});

// GET /api/documents/:id
app.get('/api/documents/:id', (req, res) => {
  const doc = dbGet('SELECT * FROM documents WHERE id = ?', [req.params.id]);
  if (!doc) return res.status(404).json({ error: 'Not found' });
  res.json({ ...doc, signers: dbAll('SELECT * FROM signers WHERE document_id = ? ORDER BY row_index', [doc.id]) });
});

// GET /api/documents/:id/download
app.get('/api/documents/:id/download', async (req, res) => {
  const doc = dbGet('SELECT * FROM documents WHERE id = ?', [req.params.id]);
  if (!doc) return res.status(404).json({ error: 'Not found' });
  await stampPDF(req.params.id);
  const fp = path.join(UPLOADS_DIR, doc.file_path);
  if (!fs.existsSync(fp)) return res.status(404).json({ error: 'File missing' });
  res.download(fp, `signed-${doc.name.replace(/[^a-zA-Z0-9._-]/g, '_')}`);
});

// GET /api/documents/:id/view
app.get('/api/documents/:id/view', async (req, res) => {
  const doc = dbGet('SELECT * FROM documents WHERE id = ?', [req.params.id]);
  if (!doc) return res.status(404).send('Not found');
  await stampPDF(req.params.id);
  const fp = path.join(UPLOADS_DIR, doc.file_path);
  if (!fs.existsSync(fp)) return res.status(404).send('File missing');
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', `inline; filename="${doc.name}"`);
  res.setHeader('Content-Length', fs.statSync(fp).size);
  fs.createReadStream(fp).pipe(res);
});

// GET /api/approve/:token
app.get('/api/approve/:token', (req, res) => {
  const signer = dbGet('SELECT * FROM signers WHERE token = ?', [req.params.token]);
  if (!signer) return res.status(404).json({ error: 'Link not found' });
  if (signer.status === 'approved') return res.status(409).json({ error: 'already_signed' });
  const doc = dbGet('SELECT * FROM documents WHERE id = ?', [signer.document_id]);
  res.json({ signer, document: doc });
});

// POST /api/approve/:token
app.post('/api/approve/:token', async (req, res) => {
  try {
    const signer = dbGet('SELECT * FROM signers WHERE token = ?', [req.params.token]);
    if (!signer) return res.status(404).json({ error: 'Link not found' });
    if (signer.status === 'approved') return res.status(409).json({ error: 'already_signed' });
    const { signature, signatureImage } = req.body;
    if (!signature) return res.status(400).json({ error: 'Signature required' });
    dbRun(`UPDATE signers SET status='approved', signature=?, signature_image=?, signed_at=datetime('now') WHERE token=?`,
      [signature, signatureImage || null, req.params.token]);
    await stampPDF(signer.document_id);
    res.json({ success: true });
  } catch (err) { console.error(err); res.status(500).json({ error: err.message }); }
});

// SPA catch-all
app.get('/approve/:token', (req, res) =>
  res.sendFile(path.join(__dirname, 'public', 'index.html'))
);

// ── Start ─────────────────────────────────────────────────────────────────────
initDB().then(() => {
  app.listen(PORT, () => console.log(`\n✅  SignFlow → http://localhost:${PORT}\n`));
}).catch(err => { console.error(err); process.exit(1); });
