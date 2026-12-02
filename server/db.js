// Camada de dados — SQLite embutido do Node 22 (node:sqlite), sem dependências nativas.
const { DatabaseSync } = require('node:sqlite');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');

const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, '..', 'data');
fs.mkdirSync(DATA_DIR, { recursive: true });
fs.mkdirSync(path.join(DATA_DIR, 'courses'), { recursive: true });

const db = new DatabaseSync(path.join(DATA_DIR, 'scormhub.db'));
db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;');

db.exec(`
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL, email TEXT UNIQUE NOT NULL, password TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'admin', created_at TEXT DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS sessions (
  token TEXT PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at TEXT DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS apps (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, secret TEXT NOT NULL,
  is_management INTEGER DEFAULT 0, xapi_conversion INTEGER DEFAULT 1,
  created_at TEXT DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS courses (
  id TEXT PRIMARY KEY, app_id TEXT NOT NULL REFERENCES apps(id),
  title TEXT NOT NULL, description TEXT DEFAULT '',
  standard TEXT NOT NULL, version INTEGER NOT NULL DEFAULT 0,
  tags TEXT DEFAULT '[]', structure TEXT NOT NULL DEFAULT '{}',
  properties TEXT NOT NULL DEFAULT '{}', warnings TEXT DEFAULT '[]',
  move_regs TEXT DEFAULT 'always', source TEXT DEFAULT 'upload',
  created_at TEXT DEFAULT CURRENT_TIMESTAMP, updated_at TEXT DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS course_versions (
  course_id TEXT NOT NULL REFERENCES courses(id) ON DELETE CASCADE,
  version INTEGER NOT NULL, structure TEXT NOT NULL, created_at TEXT DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (course_id, version)
);
CREATE TABLE IF NOT EXISTS learners (
  id TEXT PRIMARY KEY, email TEXT UNIQUE NOT NULL, first_name TEXT DEFAULT '', last_name TEXT DEFAULT '',
  tags TEXT DEFAULT '[]', archived INTEGER DEFAULT 0, portal_token TEXT,
  created_at TEXT DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS registrations (
  id TEXT PRIMARY KEY,
  course_id TEXT NOT NULL REFERENCES courses(id) ON DELETE CASCADE,
  learner_id TEXT NOT NULL REFERENCES learners(id) ON DELETE CASCADE,
  app_id TEXT, version INTEGER DEFAULT 0, source TEXT DEFAULT 'direct', source_id TEXT,
  completion TEXT DEFAULT 'unknown', success TEXT DEFAULT 'unknown', score REAL,
  total_seconds REAL DEFAULT 0, attempts INTEGER DEFAULT 0,
  runtime TEXT NOT NULL DEFAULT '{}', globals TEXT NOT NULL DEFAULT '{}',
  is_sandbox INTEGER DEFAULT 0,
  first_access TEXT, last_access TEXT, completed_at TEXT,
  created_at TEXT DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS launches (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  registration_id TEXT NOT NULL REFERENCES registrations(id) ON DELETE CASCADE,
  launched_at TEXT DEFAULT CURRENT_TIMESTAMP, exited_at TEXT, seconds REAL DEFAULT 0,
  user_agent TEXT, log TEXT DEFAULT '[]'
);
CREATE TABLE IF NOT EXISTS dispatches (
  id TEXT PRIMARY KEY, course_id TEXT NOT NULL REFERENCES courses(id) ON DELETE CASCADE,
  name TEXT NOT NULL, destination TEXT DEFAULT '', enabled INTEGER DEFAULT 1,
  reg_cap INTEGER DEFAULT 0, expires_at TEXT, reg_count INTEGER DEFAULT 0,
  created_at TEXT DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS invitations (
  id TEXT PRIMARY KEY, course_id TEXT NOT NULL REFERENCES courses(id) ON DELETE CASCADE,
  subject TEXT NOT NULL, message TEXT DEFAULT '', is_public INTEGER DEFAULT 1,
  is_open INTEGER DEFAULT 1, reg_cap INTEGER DEFAULT 0, expires_at TEXT,
  tags TEXT DEFAULT '[]', created_at TEXT DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY AUTOINCREMENT, type TEXT NOT NULL, message TEXT NOT NULL,
  user_name TEXT, course_id TEXT, learner_id TEXT, created_at TEXT DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS statements (
  id TEXT PRIMARY KEY, app_id TEXT, actor TEXT, verb TEXT, object TEXT,
  body TEXT NOT NULL, stored TEXT DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS ai_jobs (
  id TEXT PRIMARY KEY, prompt TEXT NOT NULL, status TEXT DEFAULT 'draft',
  outline TEXT, course_id TEXT, error TEXT, created_at TEXT DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS settings ( key TEXT PRIMARY KEY, value TEXT );
CREATE INDEX IF NOT EXISTS idx_regs_course ON registrations(course_id);
CREATE INDEX IF NOT EXISTS idx_regs_learner ON registrations(learner_id);
`);

const id = (prefix = '') => prefix + crypto.randomBytes(9).toString('base64url');
const appKey = () => crypto.randomBytes(5).toString('hex').toUpperCase();

function hashPassword(pw) {
  const salt = crypto.randomBytes(16).toString('hex');
  const h = crypto.scryptSync(pw, salt, 64).toString('hex');
  return `${salt}:${h}`;
}
function verifyPassword(pw, stored) {
  const [salt, h] = String(stored).split(':');
  if (!salt || !h) return false;
  const test = crypto.scryptSync(pw, salt, 64);
  return crypto.timingSafeEqual(test, Buffer.from(h, 'hex'));
}

// Seed inicial: usuário admin + aplicação padrão
function seed() {
  const count = db.prepare('SELECT COUNT(*) c FROM users').get().c;
  if (!count) {
    const email = process.env.ADMIN_EMAIL || 'admin@scormhub.local';
    const pw = process.env.ADMIN_PASSWORD || 'admin123';
    db.prepare('INSERT INTO users (name,email,password) VALUES (?,?,?)').run(process.env.ADMIN_NAME || 'Administrador', email, hashPassword(pw));
    console.log(`[seed] admin criado: ${email} / ${pw}`);
  }
  const apps = db.prepare('SELECT COUNT(*) c FROM apps').get().c;
  if (!apps) {
    db.prepare('INSERT INTO apps (id,name,secret) VALUES (?,?,?)').run(appKey(), 'Aplicação Padrão', crypto.randomBytes(20).toString('hex'));
  }
}
seed();

const json = (s, fallback) => { try { return s ? JSON.parse(s) : fallback; } catch { return fallback; } };

function logEvent(type, message, extra = {}) {
  db.prepare('INSERT INTO events (type,message,user_name,course_id,learner_id) VALUES (?,?,?,?,?)')
    .run(type, message, extra.user || null, extra.courseId || null, extra.learnerId || null);
}

module.exports = { db, DATA_DIR, id, appKey, hashPassword, verifyPassword, json, logEvent };
