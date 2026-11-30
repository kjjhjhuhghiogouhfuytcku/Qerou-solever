const express = require('express');
const cors = require('cors');
const crypto = require('crypto');
const { Pool } = require('pg');

const app = express();
app.use(cors());
app.use(express.json({ limit: '200kb' }));

const REDIS_URL = process.env.UPSTASH_REDIS_REST_URL;
const REDIS_TOKEN = process.env.UPSTASH_REDIS_REST_TOKEN;
const AGENT_SECRET = process.env.AGENT_SECRET || '';
const QUEUE_KEY = 'qureo:jobs:queue';
const JOB_TTL = 600;

function requireConfig(res) {
  if (!REDIS_URL || !REDIS_TOKEN || AGENT_SECRET.length < 24) {
    res.status(503).json({
      error: 'إعدادات السيرفر ناقصة: أضف Upstash Redis وAGENT_SECRET (24 حرفاً على الأقل) في Vercel.'
    });
    return false;
  }
  return true;
}

async function redis(command, ...args) {
  const response = await fetch(REDIS_URL, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${REDIS_TOKEN}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify([command, ...args])
  });
  if (!response.ok) throw new Error(`Redis HTTP ${response.status}`);
  const payload = await response.json();
  if (payload.error) throw new Error(payload.error);
  return payload.result;
}

function keyForEncryption() {
  return crypto.createHash('sha256').update(AGENT_SECRET).digest();
}
function encrypt(value) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', keyForEncryption(), iv);
  const encrypted = Buffer.concat([
    cipher.update(JSON.stringify(value), 'utf8'),
    cipher.final()
  ]);
  return {
    iv: iv.toString('base64'),
    tag: cipher.getAuthTag().toString('base64'),
    data: encrypted.toString('base64')
  };
}
function decrypt(value) {
  const decipher = crypto.createDecipheriv(
    'aes-256-gcm',
    keyForEncryption(),
    Buffer.from(value.iv, 'base64')
  );
  decipher.setAuthTag(Buffer.from(value.tag, 'base64'));
  const plain = Buffer.concat([
    decipher.update(Buffer.from(value.data, 'base64')),
    decipher.final()
  ]).toString('utf8');
  return JSON.parse(plain);
}
function verifyAgent(req, res, next) {
  const supplied = (req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  const a = Buffer.from(supplied);
  const b = Buffer.from(AGENT_SECRET);
  if (!AGENT_SECRET || a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    return res.status(401).json({ error: 'Unauthorized' });
  }
  next();
}
async function enqueue(type, payload) {
  const id = crypto.randomUUID();
  const record = {
    id, type, status: 'queued', created_at: Date.now(),
    encrypted_payload: encrypt(payload)
  };
  await redis('SET', `qureo:job:${id}`, JSON.stringify(record), 'EX', JOB_TTL);
  await redis('LPUSH', QUEUE_KEY, id);
  return id;
}

app.get('/api/health', (req, res) => {
  res.json({ ok: true, app: 'QUREO Solver', mode: 'vercel-upstash-queue' });
});

app.post('/api/qureo/connect', async (req, res) => {
  if (!requireConfig(res)) return;
  const { student_id, password } = req.body || {};
  if (!String(student_id || '').trim() || !String(password || '')) {
    return res.status(400).json({ error: 'كود الطالب وكلمة المرور مطلوبان.' });
  }
  try {
    const job_id = await enqueue('login', {
      student_id: String(student_id).trim(),
      password: String(password)
    });
    res.status(202).json({ success: true, job_id });
  } catch (error) {
    console.error('enqueue login:', error.message);
    res.status(503).json({ error: 'تعذر إضافة المهمة. تحقق من إعدادات Redis.' });
  }
});

app.post('/api/qureo/solve', async (req, res) => {
  if (!requireConfig(res)) return;
  const { chapter_id, student_id, password } = req.body || {};
  if (!chapter_id || !String(student_id || '').trim() || !String(password || '')) {
    return res.status(400).json({ error: 'بيانات المهمة غير مكتملة.' });
  }
  try {
    const job_id = await enqueue('solve', {
      action: 'solve_chapter',
      chapter_id,
      student_id: String(student_id).trim(),
      password: String(password)
    });
    res.status(202).json({ success: true, job_id });
  } catch (error) {
    console.error('enqueue solve:', error.message);
    res.status(503).json({ error: 'تعذر إضافة المهمة. تحقق من إعدادات Redis.' });
  }
});

app.get('/api/jobs/:id', async (req, res) => {
  if (!requireConfig(res)) return;
  try {
    const raw = await redis('GET', `qureo:job:${req.params.id}`);
    if (!raw) return res.status(404).json({ error: 'انتهت صلاحية المهمة أو غير موجودة.' });
    const job = typeof raw === 'string' ? JSON.parse(raw) : raw;
    const response = { status: job.status };
    if (job.status === 'done' || job.status === 'failed') response.result = job.result;
    res.json(response);
  } catch (error) {
    res.status(503).json({ error: 'تعذر قراءة حالة المهمة.' });
  }
});

app.get('/api/agent/poll', verifyAgent, async (req, res) => {
  if (!requireConfig(res)) return;
  try {
    const id = await redis('RPOP', QUEUE_KEY);
    if (!id) return res.json({ job: null });
    const raw = await redis('GET', `qureo:job:${id}`);
    if (!raw) return res.json({ job: null });
    const record = typeof raw === 'string' ? JSON.parse(raw) : raw;
    if (record.status !== 'queued') return res.json({ job: null });
    const payload = decrypt(record.encrypted_payload);
    record.status = 'processing';
    record.started_at = Date.now();
    await redis('SET', `qureo:job:${id}`, JSON.stringify(record), 'EX', JOB_TTL);
    res.json({ job: { id, type: record.type, ...payload } });
  } catch (error) {
    console.error('agent poll:', error.message);
    res.status(503).json({ error: 'Poll failed' });
  }
});

app.post('/api/agent/result', verifyAgent, async (req, res) => {
  if (!requireConfig(res)) return;
  try {
    const { id, result } = req.body || {};
    if (!id) return res.status(400).json({ error: 'Missing job id' });
    const raw = await redis('GET', `qureo:job:${id}`);
    if (!raw) return res.status(404).json({ error: 'Job not found' });
    const record = typeof raw === 'string' ? JSON.parse(raw) : raw;
    record.status = result && result.ok ? 'done' : 'failed';
    record.result = result || { ok: false, error: 'Empty agent result' };
    record.encrypted_payload = null;
    record.finished_at = Date.now();
    await redis('SET', `qureo:job:${id}`, JSON.stringify(record), 'EX', JOB_TTL);
    res.json({ success: true });
  } catch (error) {
    console.error('agent result:', error.message);
    res.status(503).json({ error: 'Could not save result' });
  }
});

// Retain the existing PostgreSQL question/progress API when DATABASE_URL is configured.
let pool;
let schemaReady;
function db() {
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is not configured');
  if (!pool) pool = new Pool({
    connectionString: process.env.DATABASE_URL,
    ssl: { rejectUnauthorized: false },
    max: 2,
    idleTimeoutMillis: 10000,
    connectionTimeoutMillis: 10000
  });
  return pool;
}
async function initSchema() {
  if (!schemaReady) schemaReady = (async () => {
    const p = db();
    await p.query(`
      CREATE TABLE IF NOT EXISTS chapters (
        id SERIAL PRIMARY KEY, title TEXT NOT NULL, description TEXT,
        order_index INTEGER DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS questions (
        id SERIAL PRIMARY KEY, chapter_id INTEGER REFERENCES chapters(id),
        question_text TEXT NOT NULL, options_json TEXT NOT NULL,
        correct_answer TEXT NOT NULL, normalized_hash TEXT UNIQUE NOT NULL,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      );
      CREATE TABLE IF NOT EXISTS progress (
        id SERIAL PRIMARY KEY, chapter_id INTEGER UNIQUE REFERENCES chapters(id),
        completed_questions INTEGER DEFAULT 0, total_questions INTEGER DEFAULT 0,
        status TEXT DEFAULT 'In Progress', updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      );
    `);
    const count = await p.query('SELECT COUNT(*) AS n FROM chapters');
    if (Number(count.rows[0].n) === 0) {
      for (let i = 1; i <= 42; i++) {
        await p.query(
          'INSERT INTO chapters (title, description, order_index) VALUES ($1,$2,$3)',
          [`الفصل ${i}`, 'فصل تجريبي — أضف بياناته عند توفرها', i]
        );
      }
    }
  })();
  return schemaReady;
}
async function dbRoute(res, callback) {
  try {
    await initSchema();
    return await callback(db(), res);
  } catch (error) {
    console.error('database route:', error.message);
    if (!res.headersSent) res.status(503).json({ error: 'قاعدة البيانات غير متاحة. أضف DATABASE_URL صالحاً.' });
  }
}
app.get('/api/stats', (req, res) => dbRoute(res, async p => {
  const [q, c, done] = await Promise.all([
    p.query('SELECT COUNT(*)::int AS n FROM questions'),
    p.query('SELECT COUNT(*)::int AS n FROM chapters'),
    p.query("SELECT COUNT(*)::int AS n FROM progress WHERE status = 'Completed'")
  ]);
  res.json({ questions:q.rows[0].n, chapters:c.rows[0].n, completed:done.rows[0].n });
}));
app.get('/api/chapters', (req, res) => dbRoute(res, async p => {
  const r = await p.query('SELECT * FROM chapters ORDER BY order_index,id');
  res.json(r.rows);
}));
app.get('/api/progress', (req, res) => dbRoute(res, async p => {
  const r = await p.query('SELECT * FROM progress ORDER BY chapter_id');
  res.json(r.rows);
}));
app.post('/api/questions', (req, res) => dbRoute(res, async p => {
  const { chapter_id, question_text, options, correct_answer } = req.body || {};
  if (!String(question_text || '').trim() || !Array.isArray(options) || !String(correct_answer || '').trim()) {
    return res.status(400).json({ error: 'بيانات السؤال غير مكتملة.' });
  }
  const normalized = `${String(question_text).trim().toLowerCase()}|${options.map(x=>String(x).trim().toLowerCase()).sort().join('|')}`;
  const hash = crypto.createHash('sha256').update(normalized).digest('hex');
  await p.query(
    `INSERT INTO questions (chapter_id,question_text,options_json,correct_answer,normalized_hash)
     VALUES ($1,$2,$3,$4,$5) ON CONFLICT (normalized_hash) DO UPDATE
     SET correct_answer=EXCLUDED.correct_answer, options_json=EXCLUDED.options_json`,
    [chapter_id || null, question_text.trim(), JSON.stringify(options), correct_answer.trim(), hash]
  );
  res.json({ success: true });
}));
app.get('/api/questions/search', (req, res) => dbRoute(res, async p => {
  const q = String(req.query.q || '').trim();
  if (!q) return res.json([]);
  const r = await p.query(
    `SELECT id,chapter_id,question_text,options_json,correct_answer
     FROM questions WHERE question_text ILIKE $1 ORDER BY created_at DESC LIMIT 50`,
    [`%${q}%`]
  );
  res.json(r.rows.map(x => ({ ...x, options: JSON.parse(x.options_json || '[]') })));
}));

app.all('*', (req, res) => res.status(404).json({ error: 'Not found' }));
module.exports = app;
