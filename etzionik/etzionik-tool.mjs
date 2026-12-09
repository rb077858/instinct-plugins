#!/usr/bin/env node
// Etzionik helper for Instinct: reads a student's Mashov data (Har Etzion Yeshiva for Youth) and
// makes image-card links. Node 18+, no installs. Every command prints JSON on stdout.
//
//   node etzionik-tool.mjs connect CODE --session FILE      save the connection code from login.html
//   node etzionik-tool.mjs status --session FILE            who is connected and minutes left
//   node etzionik-tool.mjs today|timetable|grades|homework|attendance|mail|bells|bagrut --session FILE
//   node etzionik-tool.mjs report --session FILE            short overview of everything
//   node etzionik-tool.mjs calc --subject S --target 90 [--left 1] [--what 85] --session FILE
//   node etzionik-tool.mjs skip --subject S --test yes|unknown|no --understand low|mid|high
//        --why sick|work|tired|bored|friends --check always|sometimes|never
//        --plan study|rest|out|phone --session FILE
//   node etzionik-tool.mjs forget --session FILE            delete the saved session
//
// Most commands accept --card: the output then also has "cardUrl", a page that draws the result as
// an image card (open it in a browser and take a screenshot to send it).
// The session file holds a 3-hour Mashov token. Keep it private, outside any repository.

import { readFileSync, writeFileSync, existsSync, unlinkSync } from 'node:fs';
import { deflateRawSync } from 'node:zlib';

const API = process.env.ETZIONIK_API || 'https://etzionik-ai.rb077858.workers.dev/v1/mashov';
const CARD = process.env.ETZIONIK_CARD || 'https://reembir.com/instinct-plugins/etzionik/card.html';
const DAYS = ['ראשון', 'שני', 'שלישי', 'רביעי', 'חמישי', 'שישי', 'שבת'];

// ---------- args & output ----------
const argv = process.argv.slice(2);
const cmd = argv[0];
const opt = (name, def) => { const i = argv.indexOf('--' + name); return i > 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : def; };
const flag = (name) => argv.includes('--' + name);
const out = (obj) => { process.stdout.write(JSON.stringify(obj, null, 2) + '\n'); };
const die = (code, message, exit = 1) => { out({ ok: false, error: code, message }); process.exit(exit); };

// ---------- session ----------
const sessionPath = () => opt('session') || process.env.ETZIONIK_SESSION || die('no_session_file', 'Pass --session /private/path/etzionik.session.json');
function readSession() {
  const p = sessionPath();
  if (!existsSync(p)) die('not_connected', 'No saved connection. Log in as the guide says (vault login, or the login page by hand).', 2);
  const s = JSON.parse(readFileSync(p, 'utf8'));
  // A renewable token ("renew") keeps working past 3 hours: the server renews it, so only it can say no.
  if (!s.token || (!s.renew && (!s.expires || s.expires < Date.now() + 30_000))) die('session_expired', 'The 3-hour Mashov session ended. Log in again as the guide says.', 2);
  return s;
}
function decodeCode(code) {
  const m = String(code || '').trim().match(/ETZ1\.([A-Za-z0-9_-]+)/);
  if (!m) die('bad_code', 'This is not an Etzionik connection code (it starts with ETZ1.).');
  let d;
  try { d = JSON.parse(Buffer.from(m[1], 'base64url').toString('utf8')); } catch { die('bad_code', 'The code is cut or damaged. Ask for it again.'); }
  if (!d.t || !d.e) die('bad_code', 'The code is incomplete.');
  return { token: d.t, expires: Number(d.e), name: d.n || '', year: d.y || null, renew: !!d.r };
}

// ---------- HTTP ----------
async function api(route, query = '') {
  const s = readSession();
  let r;
  try { r = await fetch(`${API}/${route}${query}`, { headers: { Authorization: `Bearer ${s.token}`, Accept: 'application/json' } }); }
  catch (e) { die('network', `Could not reach the Etzionik server: ${e.message}`); }
  const fresh = r.headers.get('x-session-token');
  if (fresh && fresh !== s.token) { s.token = fresh; s.expires = Date.now() + 3 * 3600e3; writeFileSync(sessionPath(), JSON.stringify(s)); }
  let j = null;
  try { j = await r.json(); } catch { /* not JSON */ }
  if (r.status === 401 && j?.error?.code === 'password_change_required') die('password_change_required', 'Mashov wants the student to change their password on the Mashov site first. Then update the saved login.', 2);
  if (r.status === 401 && j?.error?.code === 'device_renewal_failed') die('session_expired', 'Mashov refused to renew the session. Log in again as the guide says.', 2);
  if (r.status === 401 && j?.error?.code === 'session_expired') {
    // Mashov reports some refused sections as 401 too; check whether the session itself still works.
    if (route !== 'timetable') {
      const probe = await fetch(`${API}/timetable`, { headers: { Authorization: `Bearer ${s.token}` } }).catch(() => null);
      if (probe?.ok) die('unavailable', `Mashov does not offer "${route}" for this student.`);
    }
    die('session_expired', 'The Mashov session ended. Log in again as the guide says.', 2);
  }
  if (!r.ok || !j || j.ok === false) die(j?.error?.code || `http_${r.status}`, j?.error?.message || `Server error ${r.status}`);
  return j.data;
}

// ---------- normalizers (same as the Etzionik app) ----------
const asList = (d) => {
  if (Array.isArray(d)) return d;
  if (d && typeof d === 'object') {
    for (const k of ['items', 'data', 'list', 'results', 'conversations', 'grades', 'events']) if (Array.isArray(d[k])) return d[k];
    for (const v of Object.values(d)) if (Array.isArray(v)) return v;
  }
  return [];
};
const pick = (o, ...keys) => { for (const k of keys) { const v = k.split('.').reduce((a, p) => a?.[p], o); if (v !== undefined && v !== null && v !== '') return v; } return undefined; };
const num = (v) => { const n = parseFloat(String(v ?? '').replace(',', '.')); return Number.isFinite(n) ? n : null; };
const day10 = (v) => String(v || '').slice(0, 10);
const strip = (h) => String(h ?? '').replace(/<br\s*\/?>/gi, '\n').replace(/<\/p>/gi, '\n').replace(/<[^>]+>/g, '').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').trim();
const avgOf = (a) => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : null);
const r1 = (v) => (v == null ? null : Math.round(v * 10) / 10);
const sameSubject = (a, b) => !!a && !!b && (a.includes(b) || b.includes(a));

const normGrade = (g) => ({
  subject: pick(g, 'subjectName', 'subject', 'groupName') || 'ללא מקצוע',
  event: pick(g, 'gradingEvent', 'gradingEventName', 'event', 'title') || '',
  grade: num(pick(g, 'grade', 'gradeValue', 'score')),
  gradeText: String(pick(g, 'grade', 'gradeValue', 'score', 'textualGrade') ?? ''),
  date: day10(pick(g, 'eventDate', 'date', 'timestamp', 'gradeDate')),
  teacher: pick(g, 'teacherName', 'teacher', 'reporter') || '',
});
const normBehave = (b) => ({
  type: pick(b, 'achvaName', 'eventName', 'name', 'type') || 'אירוע',
  subject: pick(b, 'subject', 'subjectName', 'groupName') || '',
  date: day10(pick(b, 'lessonDate', 'eventDate', 'date', 'timestamp')),
  lesson: pick(b, 'lesson', 'lessonNumber') ?? null,
  justified: pick(b, 'justification', 'justificationName') || '',
});
const normHw = (h) => ({ subject: pick(h, 'subjectName', 'subject', 'groupName') || '', date: day10(pick(h, 'lessonDate', 'date', 'dueDate')), text: strip(pick(h, 'homework', 'text', 'description', 'remark')) });
const normSlot = (t) => {
  const tt = t.timeTable || t, gd = t.groupDetails || t;
  const teachers = asList(gd.groupTeachers).map((x) => x.teacherName || x.name).filter(Boolean);
  return { day: Number(pick(tt, 'day', 'dayOfWeek')), lesson: Number(pick(tt, 'lesson', 'lessonNumber', 'hour')), subject: pick(gd, 'subjectName', 'subject', 'groupName') || '', teacher: teachers.join(', ') || pick(gd, 'teacherName', 'teacher') || '', room: String(pick(tt, 'roomNum', 'room') || '') };
};
const normBell = (b) => ({ lesson: Number(pick(b, 'lessonNumber', 'lesson', 'number')), start: String(pick(b, 'startTime', 'start') || '').slice(0, 5), end: String(pick(b, 'endTime', 'end') || '').slice(0, 5) });
const normMail = (m) => {
  const msg = asList(m.messages)[0] || {};
  const senders = asList(m.senders).map((s) => s.senderName || s.name).filter(Boolean);
  return { subject: pick(m, 'subject', 'title') || '(ללא נושא)', from: pick(m, 'senderName', 'sender') || senders.join(', ') || pick(msg, 'senderName') || '', date: day10(pick(m, 'sendTime', 'sendDate', 'date', 'lastMessageDate') || pick(msg, 'sendTime')), unread: !!(m.isNew ?? m.isUnread ?? m.unread), preview: strip(pick(m, 'body', 'preview', 'snippet') || pick(msg, 'body')).slice(0, 300) };
};
const isAbsence = (b) => /חיסור|היעדרות|נעדר/.test(b.type);
const isLate = (b) => /איחור/.test(b.type);
const isJustified = (b) => !!b.justified && !/לא מוצדק/.test(b.justified);

// Israel time, since the student is there and the assistant may not be.
function nowIL() {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Jerusalem', weekday: 'short', hour: '2-digit', minute: '2-digit', year: 'numeric', month: '2-digit', day: '2-digit', hour12: false }).formatToParts(new Date()).map((p) => [p.type, p.value]));
  const wd = { Sun: 1, Mon: 2, Tue: 3, Wed: 4, Thu: 5, Fri: 6, Sat: 7 }[parts.weekday];
  return { day: wd, time: `${parts.hour === '24' ? '00' : parts.hour}:${parts.minute}`, date: `${parts.year}-${parts.month}-${parts.day}` };
}

// ---------- data loaders ----------
const grades = async () => asList(await api('grades')).map(normGrade).filter((g) => g.grade != null || g.gradeText);
const behave = async () => asList(await api('behave')).map(normBehave);
const homework = async () => asList(await api('homework')).map(normHw).filter((h) => h.text).sort((a, b) => b.date.localeCompare(a.date));
const bells = async () => { try { return asList(await api('bells')).map(normBell); } catch { return []; } };
async function timetable() {
  const [slots, bl] = await Promise.all([api('timetable').then((d) => asList(d).map(normSlot).filter((s) => s.day && s.lesson >= 0)), bells()]);
  const bmap = Object.fromEntries(bl.map((b) => [b.lesson, b]));
  return slots.map((s) => ({ ...s, start: bmap[s.lesson]?.start || '', end: bmap[s.lesson]?.end || '' })).sort((a, b) => a.day - b.day || a.lesson - b.lesson);
}
function bySubject(gs) {
  const by = {};
  for (const g of gs) if (g.grade != null) (by[g.subject] ||= []).push(g);
  return Object.entries(by).map(([subject, list]) => {
    list.sort((a, b) => a.date.localeCompare(b.date));
    return { subject, average: r1(avgOf(list.map((g) => g.grade))), count: list.length, grades: list.map((g) => g.grade) };
  }).sort((a, b) => a.subject.localeCompare(b.subject, 'he'));
}
function attendanceOf(ev) {
  const per = {};
  for (const b of ev) {
    const k = b.subject || 'כללי';
    per[k] ||= { subject: k, absences: 0, justified: 0, late: 0, other: 0 };
    if (isAbsence(b)) isJustified(b) ? per[k].justified++ : per[k].absences++;
    else if (isLate(b)) per[k].late++;
    else per[k].other++;
  }
  const rows = Object.values(per).map((r) => ({ ...r, status: r.absences * 3 + r.late >= 9 ? 'at_risk' : r.absences * 3 + r.late >= 4 ? 'watch' : 'ok' }))
    .sort((a, b) => (b.absences * 3 + b.late) - (a.absences * 3 + a.late));
  const total = rows.reduce((t, r) => ({ absences: t.absences + r.absences, justified: t.justified + r.justified, late: t.late + r.late }), { absences: 0, justified: 0, late: 0 });
  return { total, rows };
}

// ---------- cards ----------
const cardUrl = (data) => `${CARD}#${Buffer.from(deflateRawSync(Buffer.from(JSON.stringify({ v: 1, ...data })))).toString('base64url')}`;
const withCard = (result, data) => (flag('card') ? { ...result, cardUrl: cardUrl(data) } : result);
const who = () => { try { return readSession().name || ''; } catch { return ''; } };

// ---------- the skip questionnaire (same scoring as the app) ----------
const SKIP = {
  test: { yes: 60, unknown: 20, no: 0 },
  understand: { low: 25, mid: 10, high: 0 },
  why: { sick: -100, work: 5, tired: 10, bored: 15, friends: 25 },
  check: { always: 25, sometimes: 12, never: 0 },
  plan: { study: 0, rest: 8, out: 15, phone: 18 },
};

// ---------- commands ----------
const commands = {
  async connect() {
    const s = decodeCode(argv[1]);
    if (s.expires < Date.now() + 60_000) die('session_expired', 'This code has already expired. Ask the student to log in again.');
    writeFileSync(sessionPath(), JSON.stringify({ ...s, saved: Date.now() }), { mode: 0o600 });
    const check = await fetch(`${API}/timetable`, { headers: { Authorization: `Bearer ${s.token}` } }).catch(() => null);
    if (!check?.ok) { unlinkSync(sessionPath()); die('session_expired', 'Mashov did not accept this code. Ask the student to log in again.', 2); }
    out({ ok: true, name: s.name, renews: s.renew, minutesLeft: s.renew ? null : Math.round((s.expires - Date.now()) / 60000) });
  },
  async status() {
    const s = readSession();
    out({ ok: true, name: s.name, year: s.year, renews: s.renew, minutesLeft: s.renew ? null : Math.round((s.expires - Date.now()) / 60000) });
  },
  async forget() { const p = sessionPath(); if (existsSync(p)) unlinkSync(p); out({ ok: true, forgotten: true }); },

  async timetable() {
    const t = await timetable();
    const d = Number(opt('day', 0));
    const lessons = d ? t.filter((s) => s.day === d) : t;
    const days = [...new Set(lessons.map((s) => s.day))].map((x) => ({ day: x, dayName: DAYS[x - 1], lessons: lessons.filter((s) => s.day === x).map(({ day, ...rest }) => rest) }));
    out(withCard({ ok: true, today: nowIL().day, days }, { type: 'timetable', name: who(), days, today: nowIL().day }));
  },
  async today() {
    const n = nowIL();
    const d = Number(opt('day', n.day));
    const lessons = (await timetable()).filter((s) => s.day === d).map(({ day, ...rest }) => rest);
    let current = null, next = null;
    if (d === n.day) {
      current = lessons.find((l) => l.start && l.end && n.time >= l.start && n.time < l.end) || null;
      next = lessons.find((l) => l.start && l.start > n.time) || null;
    }
    out(withCard({ ok: true, day: d, dayName: DAYS[d - 1], now: n.time, current, next, lessons },
      { type: 'day', name: who(), day: d, dayName: DAYS[d - 1], now: d === n.day ? n.time : '', lessons }));
  },
  async grades() {
    const gs = await grades();
    const subj = opt('subject');
    const list = subj ? gs.filter((g) => sameSubject(g.subject, subj)) : gs;
    const subjects = bySubject(list);
    const overall = r1(avgOf(subjects.map((s) => s.average)));
    const recent = [...list].sort((a, b) => b.date.localeCompare(a.date)).slice(0, 15);
    out(withCard({ ok: true, overall, subjects, recent }, { type: 'grades', name: who(), overall, subjects: subjects.map(({ grades: g, ...s }) => ({ ...s, last: g.slice(-6) })), recent: recent.slice(0, 8) }));
  },
  async homework() {
    const hw = (await homework()).slice(0, Number(opt('limit', 25)));
    out(withCard({ ok: true, count: hw.length, homework: hw }, { type: 'homework', name: who(), items: hw.slice(0, 12).map((h) => ({ ...h, text: h.text.slice(0, 220) })) }));
  },
  async attendance() {
    const a = attendanceOf(await behave());
    out(withCard({ ok: true, ...a }, { type: 'attendance', name: who(), ...a, rows: a.rows.slice(0, 14) }));
  },
  async behave() { out({ ok: true, events: (await behave()).slice(0, Number(opt('limit', 60))) }); },
  async mail() {
    const m = asList(await api('mail/inbox', `?take=${Math.min(50, Number(opt('limit', 15)))}&skip=0`)).map(normMail);
    out({ ok: true, messages: m });
  },
  async bells() { out({ ok: true, bells: await bells() }); },
  async bagrut() { out({ ok: true, items: asList(await api('bagrut-grades')) }); },

  async report() {
    const [gs, ev, hw, t] = await Promise.all([grades(), behave().catch(() => []), homework().catch(() => []), timetable().catch(() => [])]);
    const n = nowIL();
    const subjects = bySubject(gs);
    const overall = r1(avgOf(subjects.map((s) => s.average)));
    const sorted = [...subjects].sort((a, b) => b.average - a.average);
    const att = attendanceOf(ev);
    const week = new Date(Date.now() - 7 * 864e5).toISOString().slice(0, 10);
    const data = {
      overall, best: sorted.slice(0, 3).map(({ grades: g, ...s }) => s), weakest: sorted.slice(-3).reverse().map(({ grades: g, ...s }) => s),
      attendance: att.total, homeworkThisWeek: hw.filter((h) => h.date >= week).length,
      today: { dayName: DAYS[n.day - 1], lessons: t.filter((s) => s.day === n.day).map((s) => ({ lesson: s.lesson, subject: s.subject, start: s.start })) },
    };
    out(withCard({ ok: true, ...data }, { type: 'report', name: who(), ...data }));
  },

  async calc() {
    const subj = opt('subject') || die('bad_args', 'Pass --subject');
    const target = Number(opt('target', 90)), left = Math.max(1, Math.min(10, Number(opt('left', 1))));
    const list = (await grades()).filter((g) => g.grade != null && sameSubject(g.subject, subj)).map((g) => g.grade);
    if (!list.length) die('no_grades', `No grades yet in ${subj}.`);
    const sum = list.reduce((a, b) => a + b, 0), n = list.length, current = sum / n;
    const need = (target * (n + left) - sum) / left;
    const res = { ok: true, subject: subj, current: r1(current), count: n, target, testsLeft: left, needed: Math.ceil(need), possible: need <= 100, alreadyThere: need <= current, assumption: 'all grades weigh the same' };
    const w = opt('what');
    if (w !== undefined) { const after = (sum + Number(w)) / (n + 1); res.whatIf = { grade: Number(w), newAverage: r1(after), change: r1(after - current) }; }
    out(withCard(res, { type: 'calc', name: who(), ...res, grades: list.slice(-10) }));
  },

  async skip() {
    const subj = opt('subject') || die('bad_args', 'Pass --subject');
    const answers = {};
    for (const k of Object.keys(SKIP)) {
      const v = opt(k);
      if (!(v in SKIP[k])) die('bad_args', `--${k} must be one of: ${Object.keys(SKIP[k]).join(', ')}`);
      answers[k] = v;
    }
    let score = Object.entries(answers).reduce((s, [k, v]) => s + SKIP[k][v], 0);
    const [ev, gs, hw] = await Promise.all([behave().catch(() => []), grades().catch(() => []), homework().catch(() => [])]);
    const mine = ev.filter((b) => sameSubject(b.subject, subj));
    const absences = mine.filter((b) => isAbsence(b) && !isJustified(b)).length;
    const lates = mine.filter(isLate).length;
    const g = gs.filter((x) => x.grade != null && sameSubject(x.subject, subj)).map((x) => x.grade);
    const average = g.length ? avgOf(g) : null;
    const today = nowIL().date;
    const openHomework = hw.filter((h) => sameSubject(h.subject, subj) && h.date <= today).length;
    const facts = [];
    if (absences) { score += Math.min(40, absences * 8); facts.push({ kind: 'absences', value: absences, text: `חיסורים לא מוצדקים ב${subj}` }); }
    if (lates >= 3) { score += 8; facts.push({ kind: 'late', value: lates, text: 'איחורים במקצוע הזה' }); }
    if (average != null && average < 70) { score += 20; facts.push({ kind: 'average', value: Math.round(average), text: `ממוצע ב${subj}, כל שיעור שווה נקודות` }); }
    else if (average != null && average >= 90) { score -= 5; facts.push({ kind: 'average', value: Math.round(average), text: `ממוצע מעולה ב${subj}` }); }
    if (openHomework) { score += 10; facts.push({ kind: 'homework', value: openHomework, text: 'שיעורי בית במקצוע הזה' }); }
    let v;
    if (answers.why === 'sick') v = { tone: 'ok', level: 'מקרה מוצדק', title: 'זאת לא הברזה, זה מקרה אמיתי', text: 'אם אתה חולה או שיש סיבה משפחתית, אל תבריז: תודיע למחנך או למורה ותבקש אישור. ככה זה גם ייחשב חיסור מוצדק.' };
    else if (score >= 70) v = { tone: 'bad', level: 'סיכון גבוה', title: 'בשום אופן לא. לך לשיעור!', text: 'הסיכון פה גבוה מדי. אחר כך תצטרך להשלים חומר, ואולי גם לתת הסברים. שווה את 45 הדקות.' };
    else if (score >= 35) v = { tone: 'mid', level: 'סיכון בינוני', title: 'עדיף שתלך', text: 'זה לא אסון, אבל אין פה סיבה מספיק טובה. אם אתה באמת גמור, תדבר עם המורה במקום להיעלם.' };
    else v = { tone: 'ok', level: 'סיכון נמוך', title: 'הסיכון נמוך, אבל…', text: 'לפי התשובות זה לא שיעור קריטי. ובכל זאת, הדרך הנכונה היא לבקש רשות מהמורה. ככה גם אין חיסור.' };
    const pct = answers.why === 'sick' ? 0 : Math.max(0, Math.min(100, score));
    out(withCard({ ok: true, subject: subj, score: pct, ...v, facts }, { type: 'skip', name: who(), subject: subj, score: pct, ...v, facts }));
  },
};

if (!commands[cmd]) {
  out({ ok: false, error: 'unknown_command', commands: Object.keys(commands) });
  process.exit(1);
}
commands[cmd]().catch((e) => die('failed', e.message));
