// ScormHub — servidor principal (Express). LMS/engine SCORM 1.2, 2004, xAPI e cmi5, dispatch, convites,
// relatórios, LRS xAPI, API REST para integrações e estúdio de criação de cursos com IA.
const express = require('express');
const cookieParser = require('cookie-parser');
const multer = require('multer');
const AdmZip = require('adm-zip');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { db, DATA_DIR, id, appKey, hashPassword, verifyPassword, json, logEvent } = require('./db');
const { parsePackage } = require('./scorm/manifest');
const { rollup, parse12Time, parseIsoDuration } = require('./scorm/rollup');
const { playerHtml } = require('./player');
const { generateOutline, refineSection } = require('./ai/generator');
const { buildPackage } = require('./ai/packager');

const PORT = process.env.PORT || 3000;
const BASE_URL = process.env.BASE_URL || `http://localhost:${PORT}`;
const PUBLIC = path.join(__dirname, '..', 'public');
const upload = multer({ dest: path.join(DATA_DIR, 'tmp'), limits: { fileSize: Number(process.env.MAX_UPLOAD_MB || 1024) * 1024 * 1024 } });

// ---------- utilidades ----------
function secret() {
  let s = db.prepare("SELECT value FROM settings WHERE key='secret'").get()?.value;
  if (!s) { s = crypto.randomBytes(32).toString('hex'); db.prepare("INSERT INTO settings (key,value) VALUES ('secret',?)").run(s); }
  return s;
}
const SECRET = process.env.SECRET || secret();
const sign = (v) => crypto.createHmac('sha256', SECRET).update(String(v)).digest('base64url').slice(0, 22);
const DEFAULT_PROPS = { showNavBar: true, showTree: true, showPrevNext: true, showFinish: true, choiceNav: true, autoAdvance: false, launchMode: 'frameset', autoCommitSeconds: 60, debug: false, relaxLimits: true };
const DEFAULT_BRAND = { name: 'ScormHub', color: '#1f3a52', accent: '#5cb85c', logoText: 'ScormHub' };
const getBrand = () => ({ ...DEFAULT_BRAND, ...json(db.prepare("SELECT value FROM settings WHERE key='brand'").get()?.value, {}) });
const nowIso = () => new Date().toISOString();
const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const defaultApp = () => db.prepare('SELECT * FROM apps ORDER BY created_at LIMIT 1').get();

function courseRow(c) {
  if (!c) return null;
  return { ...c, tags: json(c.tags, []), structure: json(c.structure, {}), properties: { ...DEFAULT_PROPS, ...json(c.properties, {}) }, warnings: json(c.warnings, []) };
}
function getCourse(cid) { return courseRow(db.prepare('SELECT * FROM courses WHERE id=?').get(cid)); }
function learnerName(l) { return `${l.first_name || ''} ${l.last_name || ''}`.trim() || l.email; }

function findOrCreateLearner({ email, firstName = '', lastName = '' }) {
  email = String(email || '').trim().toLowerCase();
  if (!email) throw new Error('E-mail obrigatório');
  let l = db.prepare('SELECT * FROM learners WHERE email=?').get(email);
  if (!l) {
    const lid = id('L');
    db.prepare('INSERT INTO learners (id,email,first_name,last_name,portal_token) VALUES (?,?,?,?,?)').run(lid, email, firstName, lastName, crypto.randomBytes(16).toString('base64url'));
    l = db.prepare('SELECT * FROM learners WHERE id=?').get(lid);
    logEvent('learner', `Novo aluno ${learnerName(l)}`, { learnerId: lid });
  }
  return l;
}
function findOrCreateRegistration(course, learner, { source = 'direct', sourceId = null, sandbox = 0 } = {}) {
  let r = db.prepare("SELECT * FROM registrations WHERE course_id=? AND learner_id=? AND COALESCE(source_id,'')=COALESCE(?,'') AND is_sandbox=?").get(course.id, learner.id, sourceId, sandbox);
  if (!r) {
    const rid = id('R');
    db.prepare('INSERT INTO registrations (id,course_id,learner_id,app_id,version,source,source_id,is_sandbox) VALUES (?,?,?,?,?,?,?,?)')
      .run(rid, course.id, learner.id, course.app_id, course.version, source, sourceId, sandbox);
    r = db.prepare('SELECT * FROM registrations WHERE id=?').get(rid);
    logEvent('registration', `Matrícula criada: ${learnerName(learner)} em '${course.title}'`, { courseId: course.id, learnerId: learner.id });
  }
  return r;
}
const launchUrl = (regId) => `${BASE_URL}/launch/${regId}?t=${sign(regId)}`;

function courseDir(cid, version) { return path.join(DATA_DIR, 'courses', cid, 'v' + version); }

function importZip(filePath, { appId, courseId, title, source = 'upload', user } = {}) {
  const existing = courseId ? getCourse(courseId) : null;
  const cid = existing ? existing.id : (courseId || id('C'));
  const version = existing ? existing.version + 1 : 0;
  const dir = courseDir(cid, version);
  fs.mkdirSync(dir, { recursive: true });
  try {
    const zip = new AdmZip(filePath);
    for (const e of zip.getEntries()) {
      const target = path.join(dir, e.entryName);
      if (!target.startsWith(dir + path.sep)) throw new Error('Pacote contém caminhos inválidos');
    }
    zip.extractAllTo(dir, true);
    const pkg = parsePackage(dir);
    const structure = { tree: pkg.tree, scos: pkg.scos, manifestFile: pkg.manifestFile, schemaversion: pkg.schemaversion, activityId: pkg.activityId || pkg.courseActivityId || null };
    if (existing) {
      db.prepare('UPDATE courses SET structure=?, version=?, warnings=?, standard=?, updated_at=? WHERE id=?').run(JSON.stringify(structure), version, JSON.stringify(pkg.warnings), pkg.standard, nowIso(), cid);
      if (existing.move_regs === 'always') db.prepare('UPDATE registrations SET version=? WHERE course_id=?').run(version, cid);
      logEvent('course', `Nova versão ${version} do curso '${existing.title}'`, { courseId: cid, user });
    } else {
      db.prepare('INSERT INTO courses (id,app_id,title,standard,version,structure,warnings,source,properties) VALUES (?,?,?,?,?,?,?,?,?)')
        .run(cid, appId || defaultApp().id, title || pkg.title, pkg.standard, version, JSON.stringify(structure), JSON.stringify(pkg.warnings), source, '{}');
      logEvent('course', `Curso importado: '${title || pkg.title}' (${pkg.standard})`, { courseId: cid, user });
    }
    db.prepare('INSERT OR REPLACE INTO course_versions (course_id,version,structure) VALUES (?,?,?)').run(cid, version, JSON.stringify(structure));
    return getCourse(cid);
  } catch (e) {
    fs.rmSync(dir, { recursive: true, force: true });
    throw e;
  } finally { fs.rm(filePath, { force: true }, () => {}); }
}

// ---------- xAPI: conversão SCORM → statements ----------
function emitStatement(appId, actorLearner, verb, course, extra = {}) {
  const app = db.prepare('SELECT * FROM apps WHERE id=?').get(appId);
  if (app && !app.xapi_conversion) return;
  const stmt = {
    id: crypto.randomUUID(), timestamp: nowIso(),
    actor: { objectType: 'Agent', name: learnerName(actorLearner), mbox: 'mailto:' + actorLearner.email },
    verb: { id: 'http://adlnet.gov/expapi/verbs/' + verb, display: { 'en-US': verb } },
    object: { objectType: 'Activity', id: `${BASE_URL}/courses/${course.id}`, definition: { name: { 'pt-BR': course.title }, type: 'http://adlnet.gov/expapi/activities/course' } },
    ...extra,
  };
  storeStatement(appId, stmt);
}
function storeStatement(appId, s) {
  s.id = s.id || crypto.randomUUID(); s.stored = nowIso(); s.timestamp = s.timestamp || s.stored;
  db.prepare('INSERT OR IGNORE INTO statements (id,app_id,actor,verb,object,body) VALUES (?,?,?,?,?,?)')
    .run(s.id, appId, JSON.stringify(s.actor || {}), s.verb?.id || '', s.object?.id || '', JSON.stringify(s));
  return s.id;
}

// ---------- runtime: gravação de dados do SCO e rollup ----------
function applyRuntime(reg, course, body) {
  const rt = json(reg.runtime, {});
  const globals = json(reg.globals, {});
  const scoId = String(body.scoId || '');
  if (!course.structure.scos.find((s) => s.id === scoId)) throw new Error('SCO desconhecido');
  const d = rt[scoId] || { cmi: {}, totalSeconds: 0, sessions: [] };
  const cmi = {};
  for (const [k, v] of Object.entries(body.cmi || {})) if (typeof k === 'string' && k.length < 255) cmi[k] = String(v ?? '').slice(0, 64000);
  d.cmi = cmi; d.attempted = true;
  d.sessions = d.sessions || [];
  if (body.terminated && body.sessionKey && !d.sessions.includes(body.sessionKey)) {
    const st = course.standard === 'scorm12' ? parse12Time(cmi['cmi.core.session_time']) : parseIsoDuration(cmi['cmi.session_time']);
    d.totalSeconds = (d.totalSeconds || 0) + (st || Math.min(Number(body.wallSeconds) || 0, 6 * 3600));
    d.sessions.push(body.sessionKey); d.sessions = d.sessions.slice(-30);
    d.terminated = true;
    const exit = cmi['cmi.core.exit'] ?? cmi['cmi.exit'] ?? '';
    d.suspended = exit === 'suspend';
    delete d.cmi['cmi.core.session_time']; delete d.cmi['cmi.session_time']; delete d.cmi['cmi.core.exit']; delete d.cmi['cmi.exit']; delete d.cmi['adl.nav.request'];
    d.sessionCount = (d.sessionCount || 0) + 1;
  }
  rt[scoId] = d;
  globals.lastScoId = scoId;
  const r = rollup(course, rt);
  const prev = { completion: reg.completion, success: reg.success };
  const completedAt = r.completion === 'completed' && !reg.completed_at ? nowIso() : reg.completed_at;
  db.prepare('UPDATE registrations SET runtime=?, globals=?, completion=?, success=?, score=?, total_seconds=?, last_access=?, first_access=COALESCE(first_access,?), completed_at=? WHERE id=?')
    .run(JSON.stringify(rt), JSON.stringify(globals), r.completion, r.success, r.score, r.totalSeconds, nowIso(), nowIso(), completedAt, reg.id);
  if (body.launchId) {
    const l = db.prepare('SELECT * FROM launches WHERE id=? AND registration_id=?').get(body.launchId, reg.id);
    if (l) {
      const log = json(l.log, []).concat(Array.isArray(body.log) ? body.log.slice(0, 200) : []).slice(-1000);
      db.prepare('UPDATE launches SET seconds=?, exited_at=?, log=? WHERE id=?').run(Math.max(l.seconds, Number(body.wallSeconds) || 0), body.terminated ? nowIso() : l.exited_at, JSON.stringify(log), l.id);
    }
  }
  if (!reg.is_sandbox) {
    const learner = db.prepare('SELECT * FROM learners WHERE id=?').get(reg.learner_id);
    if (prev.completion !== 'completed' && r.completion === 'completed') { emitStatement(course.app_id, learner, 'completed', course); logEvent('completion', `${learnerName(learner)} concluiu '${course.title}'`, { courseId: course.id, learnerId: learner.id }); }
    if (prev.success !== r.success && (r.success === 'passed' || r.success === 'failed')) emitStatement(course.app_id, learner, r.success, course, r.score != null ? { result: { score: { scaled: r.score / 100 }, success: r.success === 'passed' } } : {});
  }
  return r;
}

// ---------- app ----------
const app = express();
app.disable('x-powered-by');
app.set('trust proxy', true);
app.use(cookieParser());
app.use(express.json({ limit: '10mb', type: ['application/json', 'text/plain'] }));
app.use(express.urlencoded({ extended: true }));

function currentUser(req) {
  const t = req.cookies.sh_session;
  if (!t) return null;
  return db.prepare('SELECT u.id,u.name,u.email,u.role FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.token=?').get(t) || null;
}
function auth(req, res, next) { const u = currentUser(req); if (!u) return res.status(401).json({ error: 'Não autenticado' }); req.user = u; next(); }
const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch((e) => { console.error(e); res.status(e.status || 400).json({ error: e.message }); });

// ---- Autenticação
app.post('/api/auth/login', wrap((req, res) => {
  const u = db.prepare('SELECT * FROM users WHERE email=?').get(String(req.body.email || '').toLowerCase().trim());
  if (!u || !verifyPassword(String(req.body.password || ''), u.password)) return res.status(401).json({ error: 'E-mail ou senha inválidos' });
  const token = crypto.randomBytes(32).toString('base64url');
  db.prepare('INSERT INTO sessions (token,user_id) VALUES (?,?)').run(token, u.id);
  res.cookie('sh_session', token, { httpOnly: true, sameSite: 'lax', secure: BASE_URL.startsWith('https'), maxAge: 30 * 864e5 });
  logEvent('auth', 'Login', { user: u.name });
  res.json({ id: u.id, name: u.name, email: u.email, role: u.role });
}));
app.post('/api/auth/logout', (req, res) => { db.prepare('DELETE FROM sessions WHERE token=?').run(req.cookies.sh_session || ''); res.clearCookie('sh_session'); res.json({ ok: true }); });
app.get('/api/auth/me', auth, (req, res) => res.json({ ...req.user, brand: getBrand() }));
app.get('/api/brand', (req, res) => res.json(getBrand()));

// ---- Dashboard
app.get('/api/dashboard', auth, (req, res) => {
  const me = db.prepare('SELECT id FROM learners WHERE email=?').get(req.user.email);
  res.json({
    myTraining: me ? db.prepare('SELECT r.id,r.completion,r.success,r.score,r.total_seconds,c.title FROM registrations r JOIN courses c ON c.id=r.course_id WHERE r.learner_id=? ORDER BY r.last_access DESC LIMIT 5').all(me.id) : [],
    recentCourses: db.prepare('SELECT id,title,standard,created_at FROM courses ORDER BY updated_at DESC LIMIT 5').all(),
    recentLearners: db.prepare('SELECT l.id,l.first_name,l.last_name,l.email,MAX(r.last_access) la FROM learners l LEFT JOIN registrations r ON r.learner_id=l.id GROUP BY l.id ORDER BY la DESC LIMIT 5').all(),
    counts: { courses: db.prepare('SELECT COUNT(*) c FROM courses').get().c, learners: db.prepare('SELECT COUNT(*) c FROM learners WHERE archived=0').get().c, registrations: db.prepare('SELECT COUNT(*) c FROM registrations WHERE is_sandbox=0').get().c },
    activity: db.prepare('SELECT * FROM events ORDER BY id DESC LIMIT 8').all(),
  });
});

// ---- Biblioteca de cursos
app.get('/api/courses', auth, (req, res) => {
  const { q = '', by = 'title', sort = 'created_desc', tag = '' } = req.query;
  const order = { title: 'c.title ASC', title_desc: 'c.title DESC', created: 'c.created_at ASC', created_desc: 'c.created_at DESC' }[sort] || 'c.created_at DESC';
  let where = '1=1'; const args = [];
  if (q) { where += by === 'id' ? ' AND c.id LIKE ?' : by === 'tag' ? ' AND c.tags LIKE ?' : ' AND c.title LIKE ?'; args.push(`%${q}%`); }
  if (tag) { where += ' AND c.tags LIKE ?'; args.push(`%"${tag}"%`); }
  const rows = db.prepare(`SELECT c.*, (SELECT COUNT(*) FROM registrations r WHERE r.course_id=c.id AND r.is_sandbox=0) regs, (SELECT COUNT(*) FROM dispatches d WHERE d.course_id=c.id) dispatches FROM courses c WHERE ${where} ORDER BY ${order}`).all(...args);
  res.json(rows.map((r) => { const c = courseRow(r); delete c.structure; return { ...c, scoCount: json(r.structure, {}).scos?.length || 0 }; }));
});
app.post('/api/courses/import', auth, upload.single('file'), wrap((req, res) => {
  if (!req.file) throw new Error('Envie um arquivo .zip');
  const c = importZip(req.file.path, { courseId: req.body.courseId || undefined, title: req.body.title || undefined, appId: req.body.appId || undefined, user: req.user.name });
  res.json(c);
}));
app.post('/api/courses/import-url', auth, wrap(async (req, res) => {
  const r = await fetch(req.body.url); if (!r.ok) throw new Error('Não foi possível baixar o pacote: ' + r.status);
  const tmp = path.join(DATA_DIR, 'tmp', crypto.randomUUID() + '.zip'); fs.mkdirSync(path.dirname(tmp), { recursive: true });
  fs.writeFileSync(tmp, Buffer.from(await r.arrayBuffer()));
  res.json(importZip(tmp, { courseId: req.body.courseId, user: req.user.name }));
}));
app.get('/api/courses/:id', auth, (req, res) => {
  const c = getCourse(req.params.id); if (!c) return res.status(404).json({ error: 'Curso não encontrado' });
  c.versions = db.prepare('SELECT version,created_at FROM course_versions WHERE course_id=? ORDER BY version').all(c.id);
  c.registrations = db.prepare(`SELECT r.id,r.completion,r.success,r.score,r.total_seconds,r.last_access,r.source,l.email,l.first_name,l.last_name FROM registrations r JOIN learners l ON l.id=r.learner_id WHERE r.course_id=? AND r.is_sandbox=0 ORDER BY r.created_at DESC`).all(c.id);
  c.dispatches = db.prepare('SELECT * FROM dispatches WHERE course_id=?').all(c.id);
  c.invitations = db.prepare('SELECT * FROM invitations WHERE course_id=?').all(c.id);
  const me = findOrCreateLearner({ email: req.user.email, firstName: req.user.name.split(' ')[0], lastName: req.user.name.split(' ').slice(1).join(' ') });
  const sb = db.prepare('SELECT * FROM registrations WHERE course_id=? AND learner_id=? AND is_sandbox=1').get(c.id, me.id);
  c.sandbox = sb ? { id: sb.id, completion: sb.completion, success: sb.success, score: sb.score, total_seconds: sb.total_seconds, version: sb.version, launches: db.prepare('SELECT id,launched_at,exited_at,seconds FROM launches WHERE registration_id=? ORDER BY id DESC LIMIT 10').all(sb.id) } : null;
  res.json(c);
});
app.put('/api/courses/:id', auth, wrap((req, res) => {
  const c = getCourse(req.params.id); if (!c) throw new Error('Curso não encontrado');
  const b = req.body;
  db.prepare('UPDATE courses SET title=?, description=?, tags=?, properties=?, move_regs=?, updated_at=? WHERE id=?').run(
    b.title ?? c.title, b.description ?? c.description, JSON.stringify(b.tags ?? c.tags), JSON.stringify({ ...c.properties, ...(b.properties || {}) }), b.move_regs ?? c.move_regs, nowIso(), c.id);
  res.json(getCourse(c.id));
}));
app.delete('/api/courses/:id', auth, wrap((req, res) => {
  const c = getCourse(req.params.id); if (!c) throw new Error('Curso não encontrado');
  db.prepare('DELETE FROM courses WHERE id=?').run(c.id);
  fs.rmSync(path.join(DATA_DIR, 'courses', c.id), { recursive: true, force: true });
  logEvent('course', `Curso excluído: '${c.title}'`, { user: req.user.name });
  res.json({ ok: true });
}));
app.get('/api/courses/:id/export', auth, (req, res) => {
  const c = getCourse(req.params.id); if (!c) return res.status(404).end();
  const zip = new AdmZip(); zip.addLocalFolder(courseDir(c.id, req.query.version ?? c.version));
  res.set('Content-Disposition', `attachment; filename="${c.title.replace(/[^\w\-]+/g, '_')}.zip"`).type('application/zip').send(zip.toBuffer());
});
app.get('/api/courses/:id/manifest', auth, (req, res) => {
  const c = getCourse(req.params.id); if (!c) return res.status(404).end();
  res.type('text/xml').sendFile(path.join(courseDir(c.id, c.version), c.structure.manifestFile));
});
app.post('/api/courses/:id/sandbox', auth, wrap((req, res) => {
  const c = getCourse(req.params.id); if (!c) throw new Error('Curso não encontrado');
  const me = findOrCreateLearner({ email: req.user.email, firstName: req.user.name.split(' ')[0], lastName: req.user.name.split(' ').slice(1).join(' ') });
  const r = findOrCreateRegistration(c, me, { source: 'sandbox', sandbox: 1 });
  if (req.body.reset) db.prepare("UPDATE registrations SET runtime='{}',globals='{}',completion='unknown',success='unknown',score=NULL,total_seconds=0,completed_at=NULL,version=? WHERE id=?").run(c.version, r.id);
  if (req.body.resetGlobals) db.prepare("UPDATE registrations SET globals='{}' WHERE id=?").run(r.id);
  res.json({ registrationId: r.id, launchUrl: launchUrl(r.id) });
}));
app.get('/api/courses/:id/registrations.csv', auth, (req, res) => {
  const rows = db.prepare('SELECT l.email,l.first_name,l.last_name,r.completion,r.success,r.score,r.total_seconds,r.first_access,r.last_access,r.completed_at,r.source FROM registrations r JOIN learners l ON l.id=r.learner_id WHERE r.course_id=? AND r.is_sandbox=0').all(req.params.id);
  sendCsv(res, 'matriculas.csv', rows);
});
function sendCsv(res, name, rows) {
  const cols = rows.length ? Object.keys(rows[0]) : ['vazio'];
  const q = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
  res.set('Content-Disposition', `attachment; filename="${name}"`).type('text/csv').send('﻿' + [cols.join(';'), ...rows.map((r) => cols.map((c) => q(r[c])).join(';'))].join('\n'));
}

// ---- Conteúdo dos pacotes (servido na mesma origem do player para a API SCORM ser encontrada)
app.get('/content/:cid/:ver/*file', (req, res) => {
  const dir = courseDir(req.params.cid, Number(String(req.params.ver).replace(/^v/, '')) || 0);
  res.sendFile([].concat(req.params.file).join('/'), { root: dir, dotfiles: 'deny' }, (err) => { if (err && !res.headersSent) res.status(404).send('Arquivo não encontrado'); });
});

// ---- Alunos (People)
app.get('/api/learners', auth, (req, res) => {
  const { q = '', archived = '0' } = req.query;
  res.json(db.prepare(`SELECT l.*, (SELECT COUNT(*) FROM registrations r WHERE r.learner_id=l.id AND r.is_sandbox=0) regs, (SELECT MAX(last_access) FROM registrations r WHERE r.learner_id=l.id) last_access FROM learners l WHERE archived=? AND (email LIKE ? OR first_name LIKE ? OR last_name LIKE ?) ORDER BY first_name,last_name`)
    .all(Number(archived), `%${q}%`, `%${q}%`, `%${q}%`).map((l) => ({ ...l, tags: json(l.tags, []) })));
});
app.post('/api/learners', auth, wrap((req, res) => {
  const lines = req.body.bulk ? String(req.body.bulk).split(/\r?\n/).filter(Boolean) : null;
  if (lines) {
    const out = lines.map((ln) => { const [email, first = '', last = ''] = ln.split(/[;,\t]/).map((x) => x.trim()); return findOrCreateLearner({ email, firstName: first, lastName: last }); });
    return res.json(out);
  }
  if (db.prepare('SELECT 1 FROM learners WHERE email=?').get(String(req.body.email || '').toLowerCase())) throw new Error('Já existe um aluno com este e-mail');
  res.json(findOrCreateLearner({ email: req.body.email, firstName: req.body.firstName, lastName: req.body.lastName }));
}));
app.get('/api/learners/:id', auth, (req, res) => {
  const l = db.prepare('SELECT * FROM learners WHERE id=?').get(req.params.id); if (!l) return res.status(404).json({ error: 'Não encontrado' });
  l.tags = json(l.tags, []);
  l.registrations = db.prepare('SELECT r.id,r.completion,r.success,r.score,r.total_seconds,r.last_access,r.source,c.title,c.id course_id FROM registrations r JOIN courses c ON c.id=r.course_id WHERE r.learner_id=? AND r.is_sandbox=0').all(l.id);
  l.portalUrl = `${BASE_URL}/my/${l.portal_token}`;
  res.json(l);
});
app.put('/api/learners/:id', auth, wrap((req, res) => {
  const b = req.body;
  db.prepare('UPDATE learners SET first_name=COALESCE(?,first_name), last_name=COALESCE(?,last_name), tags=COALESCE(?,tags), archived=COALESCE(?,archived) WHERE id=?')
    .run(b.firstName ?? null, b.lastName ?? null, b.tags ? JSON.stringify(b.tags) : null, b.archived ?? null, req.params.id);
  res.json({ ok: true });
}));
app.delete('/api/learners/:id', auth, (req, res) => { db.prepare('DELETE FROM learners WHERE id=?').run(req.params.id); res.json({ ok: true }); });

// ---- Matrículas
app.post('/api/registrations', auth, wrap((req, res) => {
  const c = getCourse(req.body.courseId); if (!c) throw new Error('Curso não encontrado');
  const ids = req.body.learnerIds || (req.body.learnerId ? [req.body.learnerId] : []);
  const learners = ids.length ? ids.map((x) => db.prepare('SELECT * FROM learners WHERE id=?').get(x)).filter(Boolean) : [findOrCreateLearner(req.body.learner || {})];
  res.json(learners.map((l) => { const r = findOrCreateRegistration(c, l); return { id: r.id, learner: l.email, launchUrl: launchUrl(r.id) }; }));
}));
app.get('/api/registrations/:id', auth, (req, res) => {
  const r = db.prepare('SELECT * FROM registrations WHERE id=?').get(req.params.id); if (!r) return res.status(404).json({ error: 'Não encontrada' });
  const c = getCourse(r.course_id);
  r.runtime = json(r.runtime, {}); r.globals = json(r.globals, {});
  r.learner = db.prepare('SELECT * FROM learners WHERE id=?').get(r.learner_id);
  r.course = { id: c.id, title: c.title, standard: c.standard, scos: c.structure.scos };
  r.rollup = rollup(c, r.runtime);
  r.launches = db.prepare('SELECT * FROM launches WHERE registration_id=? ORDER BY id DESC').all(r.id).map((l) => ({ ...l, log: json(l.log, []) }));
  r.launchUrl = launchUrl(r.id);
  res.json(r);
});
app.post('/api/registrations/:id/reset', auth, (req, res) => {
  db.prepare("UPDATE registrations SET runtime='{}',globals='{}',completion='unknown',success='unknown',score=NULL,total_seconds=0,completed_at=NULL WHERE id=?").run(req.params.id);
  res.json({ ok: true });
});
app.delete('/api/registrations/:id', auth, (req, res) => { db.prepare('DELETE FROM registrations WHERE id=?').run(req.params.id); res.json({ ok: true }); });

// ---- Player / lançamento
function renderPlayer(res, req, reg, { mode = 'normal', exitUrl = null } = {}) {
  const course = getCourse(reg.course_id);
  if (!course) return res.status(404).send('Curso não encontrado');
  const version = Math.min(reg.version, course.version);
  const vStruct = json(db.prepare('SELECT structure FROM course_versions WHERE course_id=? AND version=?').get(course.id, version)?.structure, course.structure);
  const learner = db.prepare('SELECT * FROM learners WHERE id=?').get(reg.learner_id);
  let launch = { lastInsertRowid: 0 };
  if (mode !== 'preview') {
    launch = db.prepare('INSERT INTO launches (registration_id,user_agent) VALUES (?,?)').run(reg.id, String(req.headers['user-agent'] || '').slice(0, 250));
    db.prepare('UPDATE registrations SET attempts=attempts+1, last_access=?, first_access=COALESCE(first_access,?) WHERE id=?').run(nowIso(), nowIso(), reg.id);
  }
  const rt = json(reg.runtime, {});
  if (!reg.is_sandbox && mode !== 'preview') logEvent('launch', `${learnerName(learner)} iniciou '${course.title}'`, { courseId: course.id, learnerId: learner.id });
  const xapiAuth = 'Basic ' + Buffer.from(`reg:${reg.id}:${sign('x' + reg.id)}`).toString('base64');
  const actor = JSON.stringify({ objectType: 'Agent', name: learnerName(learner), mbox: 'mailto:' + learner.email });
  const cfg = {
    regId: reg.id, standard: course.standard, mode, exitUrl, launchId: Number(launch.lastInsertRowid),
    course: { id: course.id, title: course.title, tree: vStruct.tree, scos: vStruct.scos },
    runtime: rt, rollup: rollup({ ...course, structure: vStruct }, rt), lastScoId: json(reg.globals, {}).lastScoId,
    learner: { id: learner.email, firstName: learner.first_name, lastName: learner.last_name },
    properties: course.properties, contentBase: `/content/${course.id}/v${version}/`,
    runtimeUrl: `/rt/${reg.id}?t=${sign(reg.id)}`,
    xapi: { params: course.standard === 'cmi5'
      ? { endpoint: `${BASE_URL}/xapi/`, fetch: `${BASE_URL}/xapi/cmi5/fetch/${reg.id}?t=${sign(reg.id)}`, registration: reg.id, actor }
      : { endpoint: `${BASE_URL}/xapi/`, auth: xapiAuth, actor, registration: reg.id } },
  };
  res.set('Cache-Control', 'no-store').type('html').send(playerHtml(cfg, getBrand()));
}
app.get('/launch/:rid', (req, res) => {
  if (req.query.t !== sign(req.params.rid)) return res.status(403).send('Link de acesso inválido');
  const reg = db.prepare('SELECT * FROM registrations WHERE id=?').get(req.params.rid); if (!reg) return res.status(404).send('Matrícula não encontrada');
  const learner = db.prepare('SELECT portal_token FROM learners WHERE id=?').get(reg.learner_id);
  renderPlayer(res, req, reg, { mode: reg.is_sandbox ? 'sandbox' : 'normal', exitUrl: req.query.return || (reg.is_sandbox ? `/app/library/${reg.course_id}` : `/my/${learner.portal_token}`) });
});
app.get('/preview/:cid', auth, (req, res) => {
  const course = getCourse(req.params.cid); if (!course) return res.status(404).send('Curso não encontrado');
  const me = findOrCreateLearner({ email: req.user.email, firstName: req.user.name });
  renderPlayer(res, req, { id: 'preview', course_id: course.id, learner_id: me.id, version: Number(req.query.version ?? course.version), runtime: '{}', globals: '{}', is_sandbox: 1 }, { mode: 'preview', exitUrl: `/app/library/${course.id}` });
});
app.post('/rt/:rid', wrap((req, res) => {
  if (req.query.t !== sign(req.params.rid)) return res.status(403).json({ error: 'Token inválido' });
  const reg = db.prepare('SELECT * FROM registrations WHERE id=?').get(req.params.rid); if (!reg) return res.status(404).json({ error: 'Matrícula não encontrada' });
  const course = getCourse(reg.course_id);
  const vStruct = json(db.prepare('SELECT structure FROM course_versions WHERE course_id=? AND version=?').get(course.id, reg.version)?.structure, course.structure);
  const r = applyRuntime(reg, { ...course, structure: vStruct }, typeof req.body === 'string' ? JSON.parse(req.body) : req.body);
  res.json({ ok: true, rollup: r });
}));

// ---- Portal do aluno
app.get('/my/:token', (req, res) => {
  const l = db.prepare('SELECT * FROM learners WHERE portal_token=?').get(req.params.token); if (!l) return res.status(404).send('Portal não encontrado');
  const regs = db.prepare('SELECT r.*, c.title, c.description FROM registrations r JOIN courses c ON c.id=r.course_id WHERE r.learner_id=? AND r.is_sandbox=0 ORDER BY r.last_access DESC').all(l.id);
  const b = getBrand();
  const label = { completed: 'Concluído', incomplete: 'Em andamento', unknown: 'Não iniciado' };
  res.type('html').send(simplePage(b, `Meus treinamentos`, `<p class="muted">Olá, ${esc(learnerName(l))}.</p>
  ${regs.length ? regs.map((r) => { const pct = r.completion === 'completed' ? 100 : r.completion === 'incomplete' ? 50 : 0; return `<div class="item"><div style="flex:1"><b>${esc(r.title)}</b><div class="muted">${label[r.completion] || r.completion}${r.success !== 'unknown' ? ' · ' + (r.success === 'passed' ? 'Aprovado' : 'Reprovado') : ''}${r.score != null ? ' · Nota ' + Math.round(r.score) + '%' : ''}</div><div class="bar"><i style="width:${pct}%"></i></div></div><a class="btn" href="${launchUrl(r.id)}">${r.completion === 'unknown' ? 'Iniciar' : r.completion === 'completed' ? 'Revisar' : 'Continuar'}</a></div>`; }).join('') : '<p>Você ainda não tem treinamentos.</p>'}`));
});
function simplePage(b, title, body) {
  return `<!doctype html><html lang="pt-BR"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)} — ${esc(b.name)}</title>
<style>body{margin:0;font-family:Inter,system-ui,Segoe UI,Roboto,sans-serif;background:#f4f6f8;color:#1d2733}header{background:${b.color};color:#fff;padding:16px 22px;font-weight:700;font-size:18px}
.w{max-width:720px;margin:28px auto;padding:0 18px}.card{background:#fff;border-radius:12px;padding:24px;box-shadow:0 1px 3px rgba(0,0,0,.06)}h1{font-size:22px;margin:0 0 14px}
.muted{color:#6b7785;font-size:14px}.item{display:flex;gap:14px;align-items:center;padding:14px 0;border-top:1px solid #eef1f4}.bar{height:6px;background:#e9eef3;border-radius:3px;margin-top:8px;overflow:hidden}.bar i{display:block;height:100%;background:${b.accent}}
.btn{background:${b.accent};color:#fff;text-decoration:none;padding:9px 16px;border-radius:8px;border:0;font:inherit;cursor:pointer;white-space:nowrap}
input{width:100%;padding:11px 12px;border:1px solid #d6dde4;border-radius:8px;font:inherit;margin:6px 0 14px}label{font-size:14px;font-weight:600}.err{color:#c0392b}</style></head>
<body><header>${esc(b.logoText || b.name)}</header><div class="w"><div class="card"><h1>${esc(title)}</h1>${body}</div></div></body></html>`;
}

// ---- Convites (públicos: auto-matrícula por link; privados: matrícula direta de alunos)
app.get('/api/invitations', auth, (req, res) => {
  res.json(db.prepare(`SELECT i.*, c.title course_title, (SELECT COUNT(*) FROM registrations r WHERE r.source='invitation' AND r.source_id=i.id) reg_count FROM invitations i JOIN courses c ON c.id=i.course_id ORDER BY i.created_at DESC`).all()
    .map((i) => ({ ...i, tags: json(i.tags, []), url: `${BASE_URL}/i/${i.id}` })));
});
app.post('/api/invitations', auth, wrap((req, res) => {
  const c = getCourse(req.body.courseId); if (!c) throw new Error('Curso não encontrado');
  const iid = id('I');
  db.prepare('INSERT INTO invitations (id,course_id,subject,message,is_public,is_open,reg_cap,expires_at) VALUES (?,?,?,?,?,?,?,?)')
    .run(iid, c.id, req.body.subject || c.title, req.body.message || '', req.body.isPublic === false ? 0 : 1, 1, Number(req.body.regCap || 0), req.body.expiresAt || null);
  let links = [];
  if (req.body.learnerIds?.length) links = req.body.learnerIds.map((lid) => { const l = db.prepare('SELECT * FROM learners WHERE id=?').get(lid); const r = findOrCreateRegistration(c, l, { source: 'invitation', sourceId: iid }); return { email: l.email, name: learnerName(l), launchUrl: launchUrl(r.id) }; });
  logEvent('invitation', `Convite criado para '${c.title}'`, { courseId: c.id, user: req.user.name });
  res.json({ id: iid, url: `${BASE_URL}/i/${iid}`, links });
}));
app.put('/api/invitations/:id', auth, (req, res) => {
  const b = req.body;
  db.prepare('UPDATE invitations SET is_open=COALESCE(?,is_open), reg_cap=COALESCE(?,reg_cap), subject=COALESCE(?,subject), message=COALESCE(?,message), expires_at=COALESCE(?,expires_at) WHERE id=?')
    .run(b.isOpen == null ? null : Number(b.isOpen), b.regCap ?? null, b.subject ?? null, b.message ?? null, b.expiresAt ?? null, req.params.id);
  res.json({ ok: true });
});
app.delete('/api/invitations/:id', auth, (req, res) => { db.prepare('DELETE FROM invitations WHERE id=?').run(req.params.id); res.json({ ok: true }); });
function invitationGuard(inv) {
  if (!inv) return 'Convite não encontrado';
  if (!inv.is_open) return 'Este convite está fechado';
  if (inv.expires_at && new Date(inv.expires_at) < new Date()) return 'Este convite expirou';
  const n = db.prepare("SELECT COUNT(*) c FROM registrations WHERE source='invitation' AND source_id=?").get(inv.id).c;
  if (inv.reg_cap && n >= inv.reg_cap) return 'O limite de inscrições deste convite foi atingido';
  return null;
}
app.get('/i/:id', (req, res) => {
  const inv = db.prepare('SELECT i.*, c.title, c.description FROM invitations i JOIN courses c ON c.id=i.course_id WHERE i.id=?').get(req.params.id);
  const b = getBrand(); const err = invitationGuard(inv);
  if (err || !inv.is_public) return res.status(err ? 410 : 403).type('html').send(simplePage(b, 'Convite', `<p class="err">${esc(err || 'Convite privado')}</p>`));
  res.type('html').send(simplePage(b, inv.subject, `${inv.message ? `<p>${esc(inv.message)}</p>` : ''}<p class="muted">Curso: <b>${esc(inv.title)}</b></p>
  <form method="post"><label>Nome</label><input name="firstName" required><label>Sobrenome</label><input name="lastName"><label>E-mail</label><input name="email" type="email" required><button class="btn">Acessar treinamento</button></form>`));
});
app.post('/i/:id', (req, res) => {
  const inv = db.prepare('SELECT * FROM invitations WHERE id=?').get(req.params.id);
  const err = invitationGuard(inv);
  if (err || !inv.is_public) return res.status(410).type('html').send(simplePage(getBrand(), 'Convite', `<p class="err">${esc(err || 'Convite privado')}</p>`));
  try {
    const l = findOrCreateLearner(req.body);
    const r = findOrCreateRegistration(getCourse(inv.course_id), l, { source: 'invitation', sourceId: inv.id });
    res.redirect(launchUrl(r.id).replace(BASE_URL, ''));
  } catch (e) { res.status(400).type('html').send(simplePage(getBrand(), 'Convite', `<p class="err">${esc(e.message)}</p>`)); }
});

// ---- Dispatch (pacote proxy para rodar o curso em outro LMS, com controle centralizado)
app.get('/api/dispatches', auth, (req, res) => {
  res.json(db.prepare('SELECT d.*, c.title course_title, (SELECT COUNT(*) FROM registrations r WHERE r.source=\'dispatch\' AND r.source_id=d.id) regs FROM dispatches d JOIN courses c ON c.id=d.course_id ORDER BY d.created_at DESC').all());
});
app.post('/api/dispatches', auth, wrap((req, res) => {
  const c = getCourse(req.body.courseId); if (!c) throw new Error('Curso não encontrado');
  const did = id('D');
  db.prepare('INSERT INTO dispatches (id,course_id,name,destination,reg_cap,expires_at) VALUES (?,?,?,?,?,?)').run(did, c.id, req.body.name || c.title, req.body.destination || '', Number(req.body.regCap || 0), req.body.expiresAt || null);
  logEvent('dispatch', `Dispatch criado para '${c.title}' → ${req.body.destination || 'destino'}`, { courseId: c.id, user: req.user.name });
  res.json(db.prepare('SELECT * FROM dispatches WHERE id=?').get(did));
}));
app.put('/api/dispatches/:id', auth, (req, res) => {
  const b = req.body;
  db.prepare('UPDATE dispatches SET enabled=COALESCE(?,enabled), reg_cap=COALESCE(?,reg_cap), expires_at=COALESCE(?,expires_at), name=COALESCE(?,name), destination=COALESCE(?,destination) WHERE id=?')
    .run(b.enabled == null ? null : Number(b.enabled), b.regCap ?? null, b.expiresAt ?? null, b.name ?? null, b.destination ?? null, req.params.id);
  res.json({ ok: true });
});
app.delete('/api/dispatches/:id', auth, (req, res) => { db.prepare('DELETE FROM dispatches WHERE id=?').run(req.params.id); res.json({ ok: true }); });
app.get('/api/dispatches/:id/package', auth, (req, res) => {
  const d = db.prepare('SELECT d.*, c.title FROM dispatches d JOIN courses c ON c.id=d.course_id WHERE d.id=?').get(req.params.id); if (!d) return res.status(404).end();
  const zip = new AdmZip();
  const target = `${BASE_URL}/d/${d.id}/launch?sig=${sign('d' + d.id)}`;
  zip.addFile('imsmanifest.xml', Buffer.from(`<?xml version="1.0" encoding="UTF-8"?>
<manifest identifier="DISPATCH_${d.id}" version="1.0" xmlns="http://www.imsproject.org/xsd/imscp_rootv1p1p2" xmlns:adlcp="http://www.adlnet.org/xsd/adlcp_rootv1p2">
<metadata><schema>ADL SCORM</schema><schemaversion>1.2</schemaversion></metadata>
<organizations default="O1"><organization identifier="O1"><title>${esc(d.title)}</title><item identifier="I1" identifierref="R1"><title>${esc(d.title)}</title></item></organization></organizations>
<resources><resource identifier="R1" type="webcontent" adlcp:scormtype="sco" href="launch.html"><file href="launch.html"/></resource></resources></manifest>`));
  zip.addFile('launch.html', Buffer.from(dispatchLaunchHtml(target, d.title)));
  res.set('Content-Disposition', `attachment; filename="dispatch_${d.title.replace(/[^\w\-]+/g, '_')}.zip"`).type('application/zip').send(zip.toBuffer());
});
function dispatchLaunchHtml(target, title) {
  return `<!doctype html><html><head><meta charset="utf-8"><title>${esc(title)}</title><style>html,body,iframe{margin:0;width:100%;height:100%;border:0}</style></head><body>
<iframe id="f" allow="autoplay; fullscreen" allowfullscreen></iframe>
<script>
(function(){var api=null,v=null,origin=new URL(${JSON.stringify(target)}).origin,fin=false;
function find(w){for(var i=0;w&&i<12;i++){if(w.API_1484_11){v='2004';return w.API_1484_11}if(w.API){v='12';return w.API}if(w.parent===w)break;w=w.parent}return null}
api=find(window.parent)||(window.opener&&find(window.opener));
function g(k){return api?(v==='12'?api.LMSGetValue(k):api.GetValue(k)):''}function s(k,x){if(api)v==='12'?api.LMSSetValue(k,String(x)):api.SetValue(k,String(x))}
function c(){if(api)v==='12'?api.LMSCommit(''):api.Commit('')}
if(api){v==='12'?api.LMSInitialize(''):api.Initialize('')}
var lid=g(v==='12'?'cmi.core.student_id':'cmi.learner_id')||'anonimo',ln=g(v==='12'?'cmi.core.student_name':'cmi.learner_name')||'';
document.getElementById('f').src=${JSON.stringify(target)}+'&learner_id='+encodeURIComponent(lid)+'&learner_name='+encodeURIComponent(ln);
var start=Date.now();
window.addEventListener('message',function(e){if(e.origin!==origin||!e.data||e.data.type!=='scormhub:rollup')return;var r=e.data.rollup;
 if(v==='12'){if(r.score!=null){s('cmi.core.score.raw',Math.round(r.score));s('cmi.core.score.min',0);s('cmi.core.score.max',100)}
  s('cmi.core.lesson_status',r.success==='passed'?'passed':r.success==='failed'?'failed':r.completion==='completed'?'completed':'incomplete')}
 else{if(r.score!=null){s('cmi.score.scaled',(r.score/100).toFixed(2));s('cmi.score.raw',Math.round(r.score))}
  s('cmi.completion_status',r.completion==='completed'?'completed':'incomplete');if(r.success!=='unknown')s('cmi.success_status',r.success)}c()});
function finish(){if(fin||!api)return;fin=true;var sec=(Date.now()-start)/1000;
 if(v==='12'){var h=Math.floor(sec/3600),m=Math.floor(sec%3600/60),x=(sec%60).toFixed(2);s('cmi.core.session_time',('000'+h).slice(-4)+':'+('0'+m).slice(-2)+':'+(x<10?'0':'')+x);s('cmi.core.exit','suspend');c();api.LMSFinish('')}
 else{s('cmi.session_time','PT'+sec.toFixed(2)+'S');s('cmi.exit','suspend');c();api.Terminate('')}}
window.addEventListener('pagehide',finish);window.addEventListener('beforeunload',finish);})();
</script></body></html>`;
}
app.get('/d/:id/launch', (req, res) => {
  const b = getBrand();
  const d = db.prepare('SELECT * FROM dispatches WHERE id=?').get(req.params.id);
  if (!d || req.query.sig !== sign('d' + d.id)) return res.status(403).type('html').send(simplePage(b, 'Acesso negado', '<p class="err">Dispatch inválido.</p>'));
  if (!d.enabled) return res.status(403).type('html').send(simplePage(b, 'Indisponível', '<p class="err">Este conteúdo foi desativado pelo fornecedor.</p>'));
  if (d.expires_at && new Date(d.expires_at) < new Date()) return res.status(403).type('html').send(simplePage(b, 'Expirado', '<p class="err">O acesso a este conteúdo expirou.</p>'));
  const hostId = String(req.query.learner_id || 'anonimo').slice(0, 200);
  const [last = '', first = ''] = String(req.query.learner_name || '').split(',').map((x) => x.trim());
  const email = /@/.test(hostId) ? hostId : `${hostId.replace(/[^\w.\-]+/g, '_')}@${d.id.toLowerCase()}.dispatch`;
  const learner = findOrCreateLearner({ email, firstName: first || last, lastName: first ? last : '' });
  const existing = db.prepare("SELECT * FROM registrations WHERE course_id=? AND learner_id=? AND source='dispatch' AND source_id=?").get(d.course_id, learner.id, d.id);
  if (!existing) {
    const n = db.prepare("SELECT COUNT(*) c FROM registrations WHERE source='dispatch' AND source_id=?").get(d.id).c;
    if (d.reg_cap && n >= d.reg_cap) return res.status(403).type('html').send(simplePage(b, 'Limite atingido', '<p class="err">O limite de matrículas deste conteúdo foi atingido.</p>'));
  }
  const reg = existing || findOrCreateRegistration(getCourse(d.course_id), learner, { source: 'dispatch', sourceId: d.id });
  renderPlayer(res, req, reg, { mode: 'dispatch' });
});

// ---- Relatórios (Reportage / History)
app.get('/api/reports', auth, (req, res) => {
  const { courseId = '', from = '1970-01-01', to = '2999-12-31' } = req.query;
  const f = `r.is_sandbox=0 AND r.created_at BETWEEN ? AND ?` + (courseId ? ' AND r.course_id=?' : '');
  const args = [from, to + ' 23:59:59', ...(courseId ? [courseId] : [])];
  const s = db.prepare(`SELECT COUNT(*) regs, COUNT(DISTINCT learner_id) learners, COUNT(DISTINCT course_id) courses,
    SUM(completion='completed') completed, SUM(success='passed') passed, SUM(success='failed') failed, SUM(first_access IS NOT NULL) started,
    AVG(score) avg_score, SUM(total_seconds) seconds FROM registrations r WHERE ${f}`).get(...args);
  const byCourse = db.prepare(`SELECT c.id, c.title, COUNT(r.id) regs, SUM(r.completion='completed') completed, SUM(r.success='passed') passed, AVG(r.score) avg_score, SUM(r.total_seconds) seconds
    FROM courses c LEFT JOIN registrations r ON r.course_id=c.id AND ${f} GROUP BY c.id ORDER BY regs DESC`).all(...args);
  const days = db.prepare(`SELECT substr(l.launched_at,1,10) day, COUNT(*) launches FROM launches l JOIN registrations r ON r.id=l.registration_id WHERE ${f} AND l.launched_at >= date('now','-60 day') GROUP BY day ORDER BY day`).all(...args);
  const completions = db.prepare(`SELECT substr(completed_at,1,10) day, COUNT(*) n FROM registrations r WHERE ${f} AND completed_at IS NOT NULL AND completed_at >= date('now','-60 day') GROUP BY day`).all(...args);
  const learners = db.prepare(`SELECT l.id,l.email,l.first_name,l.last_name, COUNT(r.id) regs, SUM(r.completion='completed') completed, AVG(r.score) avg_score, SUM(r.total_seconds) seconds FROM learners l JOIN registrations r ON r.learner_id=l.id WHERE ${f} GROUP BY l.id ORDER BY seconds DESC LIMIT 50`).all(...args);
  // Análise de questões (interações) agregadas do runtime
  const interactions = {};
  for (const r of db.prepare(`SELECT runtime FROM registrations r WHERE ${f}`).all(...args)) {
    for (const d of Object.values(json(r.runtime, {}))) {
      const cmi = d.cmi || {}; const ids = {};
      for (const k in cmi) { const m = /^cmi\.interactions\.(\d+)\.(id|result)$/.exec(k); if (m) (ids[m[1]] = ids[m[1]] || {})[m[2]] = cmi[k]; }
      for (const it of Object.values(ids)) { if (!it.id) continue; const x = (interactions[it.id] = interactions[it.id] || { id: it.id, total: 0, correct: 0 }); x.total++; if (it.result === 'correct') x.correct++; }
    }
  }
  res.json({ summary: s, byCourse, days, completions, learners, interactions: Object.values(interactions).sort((a, b) => a.correct / a.total - b.correct / b.total).slice(0, 30) });
});
app.get('/api/reports/registrations.csv', auth, (req, res) => {
  sendCsv(res, 'relatorio_matriculas.csv', db.prepare('SELECT c.title curso, l.email, l.first_name nome, l.last_name sobrenome, r.completion conclusao, r.success aprovacao, r.score nota, ROUND(r.total_seconds/60.0,1) minutos, r.attempts acessos, r.first_access primeiro_acesso, r.last_access ultimo_acesso, r.completed_at concluido_em, r.source origem FROM registrations r JOIN courses c ON c.id=r.course_id JOIN learners l ON l.id=r.learner_id WHERE r.is_sandbox=0 ORDER BY c.title').all());
});
app.get('/api/events', auth, (req, res) => {
  const { type = '', limit = 100 } = req.query;
  res.json(db.prepare(`SELECT * FROM events ${type ? 'WHERE type=?' : ''} ORDER BY id DESC LIMIT ?`).all(...(type ? [type] : []), Number(limit)));
});

// ---- Aplicações / chaves de API
app.get('/api/apps', auth, (req, res) => {
  res.json(db.prepare('SELECT a.*, (SELECT COUNT(*) FROM courses c WHERE c.app_id=a.id) courses, (SELECT COUNT(*) FROM registrations r WHERE r.app_id=a.id) regs FROM apps a ORDER BY created_at').all()
    .map((a) => ({ ...a, endpoints: { rest: `${BASE_URL}/api/v2`, xapi: `${BASE_URL}/xapi/` } })));
});
app.post('/api/apps', auth, (req, res) => {
  const aid = appKey(); db.prepare('INSERT INTO apps (id,name,secret,is_management) VALUES (?,?,?,?)').run(aid, req.body.name || 'Nova aplicação', crypto.randomBytes(20).toString('hex'), req.body.management ? 1 : 0);
  res.json(db.prepare('SELECT * FROM apps WHERE id=?').get(aid));
});
app.put('/api/apps/:id', auth, (req, res) => {
  if (req.body.rotate) db.prepare('UPDATE apps SET secret=? WHERE id=?').run(crypto.randomBytes(20).toString('hex'), req.params.id);
  if (req.body.name) db.prepare('UPDATE apps SET name=? WHERE id=?').run(req.body.name, req.params.id);
  if (req.body.xapi_conversion != null) db.prepare('UPDATE apps SET xapi_conversion=? WHERE id=?').run(Number(req.body.xapi_conversion), req.params.id);
  res.json(db.prepare('SELECT * FROM apps WHERE id=?').get(req.params.id));
});
app.delete('/api/apps/:id', auth, wrap((req, res) => {
  if (db.prepare('SELECT COUNT(*) c FROM courses WHERE app_id=?').get(req.params.id).c) throw new Error('A aplicação possui cursos; mova ou exclua-os antes.');
  db.prepare('DELETE FROM apps WHERE id=?').run(req.params.id); res.json({ ok: true });
}));

// ---- Conta / configurações / usuários
app.get('/api/settings', auth, (req, res) => res.json({ brand: getBrand(), baseUrl: BASE_URL, ai: process.env.ANTHROPIC_API_KEY ? 'anthropic' : process.env.OPENAI_API_KEY ? 'openai' : 'demo', users: db.prepare('SELECT id,name,email,role,created_at FROM users').all() }));
app.put('/api/settings', auth, (req, res) => {
  if (req.body.brand) db.prepare("INSERT OR REPLACE INTO settings (key,value) VALUES ('brand',?)").run(JSON.stringify({ ...getBrand(), ...req.body.brand }));
  res.json({ brand: getBrand() });
});
app.post('/api/users', auth, wrap((req, res) => {
  const { name, email, password, role = 'admin' } = req.body;
  if (!email || !password || password.length < 6) throw new Error('Informe e-mail e senha (mín. 6 caracteres)');
  db.prepare('INSERT INTO users (name,email,password,role) VALUES (?,?,?,?)').run(name || email, email.toLowerCase(), hashPassword(password), role);
  res.json({ ok: true });
}));
app.put('/api/users/me/password', auth, wrap((req, res) => {
  const u = db.prepare('SELECT * FROM users WHERE id=?').get(req.user.id);
  if (!verifyPassword(req.body.current || '', u.password)) throw new Error('Senha atual incorreta');
  if (!req.body.password || req.body.password.length < 6) throw new Error('Nova senha muito curta');
  db.prepare('UPDATE users SET password=? WHERE id=?').run(hashPassword(req.body.password), u.id); res.json({ ok: true });
}));
app.delete('/api/users/:id', auth, wrap((req, res) => { if (Number(req.params.id) === req.user.id) throw new Error('Você não pode excluir seu próprio usuário'); db.prepare('DELETE FROM users WHERE id=?').run(req.params.id); res.json({ ok: true }); }));

// ---- Estúdio de IA
app.get('/api/ai/jobs', auth, (req, res) => res.json(db.prepare('SELECT id,status,course_id,error,created_at,prompt FROM ai_jobs ORDER BY created_at DESC').all().map((j) => ({ ...j, prompt: json(j.prompt, {}) }))));
app.get('/api/ai/jobs/:id', auth, (req, res) => { const j = db.prepare('SELECT * FROM ai_jobs WHERE id=?').get(req.params.id); if (!j) return res.status(404).end(); res.json({ ...j, prompt: json(j.prompt, {}), outline: json(j.outline, null) }); });
app.post('/api/ai/generate', auth, wrap(async (req, res) => {
  if (!req.body.topic) throw new Error('Informe o tema do treinamento');
  const jid = id('J');
  db.prepare("INSERT INTO ai_jobs (id,prompt,status) VALUES (?,?,'generating')").run(jid, JSON.stringify(req.body));
  try {
    const { outline, engine } = await generateOutline(req.body);
    db.prepare("UPDATE ai_jobs SET outline=?, status='draft' WHERE id=?").run(JSON.stringify(outline), jid);
    logEvent('ai', `Roteiro gerado com IA (${engine}): '${outline.title}'`, { user: req.user.name });
    res.json({ id: jid, outline, engine });
  } catch (e) { db.prepare("UPDATE ai_jobs SET status='error', error=? WHERE id=?").run(e.message, jid); throw e; }
}));
app.put('/api/ai/jobs/:id', auth, (req, res) => { db.prepare('UPDATE ai_jobs SET outline=? WHERE id=?').run(JSON.stringify(req.body.outline), req.params.id); res.json({ ok: true }); });
app.delete('/api/ai/jobs/:id', auth, (req, res) => { db.prepare('DELETE FROM ai_jobs WHERE id=?').run(req.params.id); res.json({ ok: true }); });
app.post('/api/ai/refine', auth, wrap(async (req, res) => res.json(await refineSection(req.body.section, req.body.instruction, req.body.context || ''))));
app.post('/api/ai/jobs/:id/publish', auth, wrap((req, res) => {
  const j = db.prepare('SELECT * FROM ai_jobs WHERE id=?').get(req.params.id); if (!j) throw new Error('Rascunho não encontrado');
  const outline = json(j.outline, null); const prompt = json(j.prompt, {});
  const buf = buildPackage(outline, { standard: req.body.standard || 'scorm12', mastery: req.body.mastery ?? 70, primary: req.body.primary, accent: req.body.accent, client: prompt.client });
  const tmp = path.join(DATA_DIR, 'tmp', jid() + '.zip'); fs.mkdirSync(path.dirname(tmp), { recursive: true }); fs.writeFileSync(tmp, buf);
  const c = importZip(tmp, { courseId: j.course_id || undefined, title: outline.title, source: 'ai', user: req.user.name });
  db.prepare('UPDATE courses SET description=? WHERE id=?').run(outline.description || '', c.id);
  db.prepare("UPDATE ai_jobs SET status='published', course_id=? WHERE id=?").run(c.id, j.id);
  res.json({ courseId: c.id, version: c.version });
  function jid() { return crypto.randomUUID(); }
}));
app.post('/api/ai/jobs/:id/download', auth, wrap((req, res) => {
  const j = db.prepare('SELECT * FROM ai_jobs WHERE id=?').get(req.params.id); if (!j) throw new Error('Rascunho não encontrado');
  const outline = json(j.outline, {});
  const buf = buildPackage(outline, { standard: req.body.standard || 'scorm12', mastery: req.body.mastery ?? 70, primary: req.body.primary, accent: req.body.accent, client: json(j.prompt, {}).client });
  res.set('Content-Disposition', `attachment; filename="${String(outline.title || 'curso').replace(/[^\w\-]+/g, '_')}_${req.body.standard || 'scorm12'}.zip"`).type('application/zip').send(buf);
}));

// ---- LRS xAPI (statements + state) com autenticação por app ou por matrícula
function xapiAuth(req) {
  const h = req.headers.authorization || '';
  if (!h.startsWith('Basic ')) return null;
  const [u, ...rest] = Buffer.from(h.slice(6), 'base64').toString().split(':');
  const p = rest.join(':');
  if (u === 'reg') { const [rid, tok] = p.split(':'); if (tok === sign('x' + rid)) { const r = db.prepare('SELECT * FROM registrations WHERE id=?').get(rid); return r ? { appId: r.app_id, reg: r } : null; } return null; }
  const a = db.prepare('SELECT * FROM apps WHERE id=? AND secret=?').get(u, p);
  return a ? { appId: a.id } : null;
}
const xapi = express.Router();
xapi.use((req, res, next) => {
  res.set({ 'X-Experience-API-Version': '1.0.3', 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'Authorization,Content-Type,X-Experience-API-Version', 'Access-Control-Allow-Methods': 'GET,POST,PUT,DELETE,OPTIONS' });
  if (req.method === 'OPTIONS') return res.end();
  if (req.path === '/about') return res.json({ version: ['1.0.3', '1.0.0'] });
  if (req.path.startsWith('/cmi5/fetch')) return next();
  req.xauth = xapiAuth(req); if (!req.xauth) return res.status(401).json({ error: 'Credenciais xAPI inválidas' });
  next();
});
xapi.post('/cmi5/fetch/:rid', (req, res) => {
  if (req.query.t !== sign(req.params.rid)) return res.status(401).json({ 'error-code': '3', 'error-text': 'Token inválido' });
  res.json({ 'auth-token': Buffer.from(`reg:${req.params.rid}:${sign('x' + req.params.rid)}`).toString('base64') });
});
function trackFromStatement(xauth, s) {
  const reg = xauth.reg || (s.context?.registration && db.prepare('SELECT * FROM registrations WHERE id=?').get(s.context.registration));
  if (!reg) return;
  const course = getCourse(reg.course_id); if (!course || !['xapi', 'cmi5'].includes(course.standard)) return;
  const verb = (s.verb?.id || '').split('/').pop();
  const sco = course.structure.scos.find((x) => x.id === s.object?.id) || (course.structure.scos.length === 1 ? course.structure.scos[0] : null);
  if (!sco) return;
  const rt = json(reg.runtime, {}); const d = rt[sco.id] || { cmi: {}, totalSeconds: 0 };
  d.attempted = true;
  if (verb === 'completed') d.completion = 'completed';
  if (verb === 'passed' || verb === 'failed') { d.success = verb; if (course.standard === 'xapi') d.completion = 'completed'; }
  if (s.result?.score?.scaled != null) d.score = s.result.score.scaled * 100;
  if (s.result?.duration && ['terminated', 'exited', 'suspended'].includes(verb)) d.totalSeconds = (d.totalSeconds || 0) + parseIsoDuration(s.result.duration);
  rt[sco.id] = d;
  const r = rollup(course, rt);
  db.prepare('UPDATE registrations SET runtime=?, completion=?, success=?, score=?, total_seconds=?, last_access=?, completed_at=CASE WHEN ?=\'completed\' THEN COALESCE(completed_at,?) ELSE completed_at END WHERE id=?')
    .run(JSON.stringify(rt), r.completion, r.success, r.score, r.totalSeconds, nowIso(), r.completion, nowIso(), reg.id);
}
xapi.post('/statements', (req, res) => {
  const list = Array.isArray(req.body) ? req.body : [req.body];
  const ids = list.map((s) => { const sid = storeStatement(req.xauth.appId, s); trackFromStatement(req.xauth, s); return sid; });
  res.json(ids);
});
xapi.put('/statements', (req, res) => { const s = { ...req.body, id: req.query.statementId }; storeStatement(req.xauth.appId, s); trackFromStatement(req.xauth, s); res.status(204).end(); });
xapi.get('/statements', (req, res) => {
  if (req.query.statementId) { const s = db.prepare('SELECT body FROM statements WHERE id=?').get(req.query.statementId); return s ? res.json(JSON.parse(s.body)) : res.status(404).end(); }
  let where = 'app_id=?'; const args = [req.xauth.appId];
  if (req.query.verb) { where += ' AND verb=?'; args.push(req.query.verb); }
  if (req.query.activity) { where += ' AND object=?'; args.push(req.query.activity); }
  if (req.query.since) { where += ' AND stored>?'; args.push(req.query.since); }
  const rows = db.prepare(`SELECT body FROM statements WHERE ${where} ORDER BY stored DESC LIMIT ?`).all(...args, Math.min(Number(req.query.limit) || 100, 500));
  res.json({ statements: rows.map((r) => JSON.parse(r.body)), more: '' });
});
db.exec('CREATE TABLE IF NOT EXISTS xapi_state (k TEXT PRIMARY KEY, body TEXT, ctype TEXT, updated TEXT)');
const stateKey = (q) => [q.activityId, q.agent, q.registration || '', q.stateId].join('|');
xapi.get('/activities/state', (req, res) => {
  if (req.query.stateId === 'LMS.LaunchData' && req.query.registration) {
    const reg = db.prepare('SELECT * FROM registrations WHERE id=?').get(req.query.registration);
    const c = reg && getCourse(reg.course_id); const au = c?.structure.scos.find((s) => s.id === req.query.activityId);
    if (au) return res.json({ contextTemplate: { contextActivities: { grouping: [{ id: c.structure.activityId || c.id }] }, extensions: { 'https://w3id.org/xapi/cmi5/context/extensions/sessionid': crypto.randomUUID() } }, launchMode: 'Normal', moveOn: au.moveOn || 'NotApplicable', ...(au.masteryScore != null ? { masteryScore: au.masteryScore } : {}), returnURL: `/my/${db.prepare('SELECT portal_token FROM learners WHERE id=?').get(reg.learner_id).portal_token}` });
  }
  const r = db.prepare('SELECT * FROM xapi_state WHERE k=?').get(stateKey(req.query));
  if (!r) return res.status(404).end();
  res.type(r.ctype || 'application/json').send(r.body);
});
xapi.put('/activities/state', express.text({ type: '*/*', limit: '5mb' }), (req, res) => {
  db.prepare('INSERT OR REPLACE INTO xapi_state (k,body,ctype,updated) VALUES (?,?,?,?)').run(stateKey(req.query), typeof req.body === 'string' ? req.body : JSON.stringify(req.body), req.headers['content-type'] || 'application/json', nowIso());
  res.status(204).end();
});
xapi.post('/activities/state', (req, res) => {
  const k = stateKey(req.query); const cur = json(db.prepare('SELECT body FROM xapi_state WHERE k=?').get(k)?.body, {});
  db.prepare('INSERT OR REPLACE INTO xapi_state (k,body,ctype,updated) VALUES (?,?,?,?)').run(k, JSON.stringify({ ...cur, ...req.body }), 'application/json', nowIso());
  res.status(204).end();
});
xapi.delete('/activities/state', (req, res) => { db.prepare('DELETE FROM xapi_state WHERE k=?').run(stateKey(req.query)); res.status(204).end(); });
xapi.all('/agents/profile', (req, res) => res.status(req.method === 'GET' ? 404 : 204).end());
xapi.all('/activities/profile', (req, res) => res.status(req.method === 'GET' ? 404 : 204).end());
app.use('/xapi', xapi);
app.get('/api/statements', auth, (req, res) => res.json(db.prepare('SELECT body FROM statements ORDER BY stored DESC LIMIT ?').all(Number(req.query.limit) || 100).map((r) => JSON.parse(r.body))));

// ---- API REST v2 (integração com outros sistemas; Basic Auth appId:secret)
const v2 = express.Router();
v2.use((req, res, next) => { const a = xapiAuth(req); if (!a || a.reg) return res.status(401).json({ error: 'Use Basic Auth com appId:secretKey' }); req.appId = a.appId; next(); });
v2.get('/ping', (req, res) => res.json({ apiMessage: 'pong', currentTime: nowIso() }));
v2.get('/courses', (req, res) => res.json({ courses: db.prepare('SELECT id,title,standard,version,created_at,updated_at FROM courses WHERE app_id=?').all(req.appId) }));
v2.get('/courses/:id', (req, res) => { const c = getCourse(req.params.id); if (!c || c.app_id !== req.appId) return res.status(404).json({ error: 'Não encontrado' }); res.json(c); });
v2.post('/courses/importJobs/upload', upload.single('file'), wrap((req, res) => res.json(importZip(req.file.path, { appId: req.appId, courseId: req.query.courseId }))));
v2.delete('/courses/:id', (req, res) => { db.prepare('DELETE FROM courses WHERE id=? AND app_id=?').run(req.params.id, req.appId); res.status(204).end(); });
v2.get('/registrations', (req, res) => res.json({ registrations: db.prepare(`SELECT r.id,r.course_id courseId,l.email learnerId,r.completion registrationCompletion,r.success registrationSuccess,r.score,r.total_seconds totalSecondsTracked,r.first_access firstAccessDate,r.last_access lastAccessDate,r.completed_at completedDate FROM registrations r JOIN learners l ON l.id=r.learner_id WHERE r.app_id=? ${req.query.courseId ? 'AND r.course_id=?' : ''} AND r.is_sandbox=0`).all(req.appId, ...(req.query.courseId ? [req.query.courseId] : [])) }));
v2.post('/registrations', wrap((req, res) => {
  const c = getCourse(req.body.courseId); if (!c || c.app_id !== req.appId) throw new Error('Curso não encontrado');
  const l = findOrCreateLearner({ email: req.body.learner?.id || req.body.learner?.email, firstName: req.body.learner?.firstName, lastName: req.body.learner?.lastName });
  const r = findOrCreateRegistration(c, l, { source: 'api' }); res.json({ id: r.id, launchLink: launchUrl(r.id) });
}));
v2.get('/registrations/:id', (req, res) => { const r = db.prepare('SELECT id,course_id,completion,success,score,total_seconds,runtime FROM registrations WHERE id=? AND app_id=?').get(req.params.id, req.appId); if (!r) return res.status(404).end(); res.json({ ...r, runtime: json(r.runtime, {}) }); });
v2.post('/registrations/:id/launchLink', (req, res) => res.json({ launchLink: launchUrl(req.params.id) + (req.body.redirectOnExitUrl ? '&return=' + encodeURIComponent(req.body.redirectOnExitUrl) : '') }));
v2.delete('/registrations/:id', (req, res) => { db.prepare('DELETE FROM registrations WHERE id=? AND app_id=?').run(req.params.id, req.appId); res.status(204).end(); });
app.use('/api/v2', express.json(), v2);

// ---- Front-end (SPA)
app.use('/player', express.static(path.join(PUBLIC, 'player')));
app.use('/assets', express.static(path.join(PUBLIC, 'assets'), { maxAge: '1h' }));
app.get('/', (req, res) => res.redirect('/app'));
app.get(['/app', '/app/*rest'], (req, res) => res.sendFile(path.join(PUBLIC, 'index.html')));
app.use((req, res) => res.status(404).json({ error: 'Rota não encontrada' }));

if (require.main === module) app.listen(PORT, () => console.log(`ScormHub rodando em ${BASE_URL}`));
module.exports = { app, importZip, buildPackage };
