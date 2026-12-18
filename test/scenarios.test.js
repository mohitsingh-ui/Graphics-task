/**
 * Acceptance scenarios from the brief (section 17), run against the real
 * server code with in-memory Google service doubles.  Run: node test/scenarios.test.js
 */
const assert = require('assert');
const crypto = require('crypto');
const { createEnv } = require('./gas-mock');

const OWNER = 'owner@rosierfoods.com';
const LEADER = 'owner@rosierfoods.com';
const A = 'asha@rosierfoods.com';
const B = 'bilal@rosierfoods.com';
const REQUESTER = 'meera@rosierfoods.com';

let passed = 0;
const results = [];
function scenario(name, fn) {
  try { fn(); passed++; results.push('  ✓ ' + name); }
  catch (e) { results.push('  ✗ ' + name + '\n      ' + (e.stack || e).toString().split('\n').slice(0, 4).join('\n      ')); process.exitCode = 1; }
}

const env = createEnv({ verbose: !!process.env.V });
const { call, state } = env;

function ok(r) { if (!r || !r.ok) throw new Error('API error: ' + JSON.stringify(r && r.error)); return r.data; }
function err(r, code) { assert.strictEqual(r.ok, false, 'expected an error, got ' + JSON.stringify(r).slice(0, 200)); if (code) assert.strictEqual(r.error.code, code, JSON.stringify(r.error)); return r.error; }

/** Upload bytes the way the browser does: start + 4 MB base64 chunks. */
function upload(user, ctx, name, bytes) {
  const start = ok(call(user, 'api_startUpload', Object.assign({}, ctx, { fileName: name, size: bytes.length })));
  let off = 0, res;
  while (off < bytes.length) {
    const piece = bytes.subarray(off, Math.min(off + start.chunkBytes, bytes.length));
    res = ok(call(user, 'api_uploadChunk', start.uploadId, off, piece.toString('base64')));
    off += piece.length;
  }
  return res;
}
function png(size) { const b = crypto.randomBytes(size); b[0] = 0x89; b[1] = 0x50; b[2] = 0x4E; b[3] = 0x47; return b; }
function tokenFrom(url) { return /t=([A-Za-z0-9_-]+)/.exec(url)[1]; }
function reviewTokensFromMail(subjectPart) {
  const m = state.mail.filter(x => x.subject.includes(subjectPart)).pop();
  return (m.body.match(/t=([A-Za-z0-9_-]{40,60})/g) || []).map(x => x.slice(2));
}
const future = d => new Date(Date.now() + d * 864e5).toISOString().slice(0, 10);

/* ---------- setup ---------- */
state.currentUser = OWNER;
env.ctx.setup();
ok(call(LEADER, 'api_saveUser', { email: A, name: 'Asha Designer', role: 'designer' }));
ok(call(LEADER, 'api_saveUser', { email: B, name: 'Bilal Designer', role: 'designer' }));
ok(call(LEADER, 'api_saveSettings', { publicUrl: 'https://script.google.com/macros/s/PUB/exec', internalUrl: 'https://script.google.com/macros/s/INT/exec' }));

let req1, task1;
let _tb2;
function taskB2() {
  if (_tb2) return _tb2;
  const sub = ok(call('', 'api_submitRequirement', { requesterName: 'Z', department: 'Sales', email: 'z@example.org', title: 'Time test',
    creativeType: 'other', purpose: 'p', brief: 'b', preferredDate: future(4), priorityRequested: 'Low' }));
  _tb2 = ok(call(LEADER, 'api_listTasks', {})).find(t => t.requirementId === sub.requirementId).taskId;
  return _tb2;
}

scenario('0. Setup created sheets, folders, leader, trigger; setup cannot be called by others', () => {
  const ss = Object.values(state.spreadsheets)[0];
  ['Users', 'Departments', 'Requirements', 'Tasks', 'TaskAssignments', 'TaskActivity', 'CreativeSubmissions', 'CreativeVersions',
    'ApprovalRequests', 'ApprovalDecisions', 'Notifications', 'Settings', 'ReviewTokens', 'ReferenceFiles'].forEach(n => assert.ok(ss.sheets[n], 'sheet ' + n));
  assert.ok(JSON.parse(state.props.FOLDER_IDS).submissions);
  assert.deepStrictEqual(state.triggers.map(t => t.fn).sort(), ['dailyBackup', 'hourlyMaintenance']);
  state.currentUser = A;
  assert.throws(() => env.ctx.setup(), /owner/);
  state.currentUser = '';
  assert.throws(() => env.ctx.setup(), /owner/);
  assert.throws(() => env.ctx.hourlyMaintenance({ triggerUid: 'fake' }), /owner/);
});

scenario('1. New requirement without login → saved, ID created, in leader queue', () => {
  const cfg = ok(call('', 'api_getFormConfig'));
  assert.ok(cfg.creativeTypes.find(t => t.id === 'website_banner'));
  const sub = ok(call('', 'api_submitRequirement', {
    requesterName: 'Meera', department: 'Marketing', email: REQUESTER, title: 'Diwali homepage banner',
    creativeType: 'website_banner', typeFields: { width: 1600, height: 1200, variants: 'Desktop + Mobile', cta: 'Shop now', placement: 'Homepage hero' },
    purpose: 'Website homepage sale promotion', brief: 'Warm festive banner with ghee jar', campaign: 'Diwali Sale', quantity: 5,
    referenceUrls: 'https://example.com/ref1\nhttps://example.com/ref2', preferredDate: future(10), priorityRequested: 'High',
    copyText: '=HYPERLINK("evil")'   // formula injection attempt must be stored as text
  }));
  assert.match(sub.requirementId, /^REQ-\d{4}-0001$/);
  // reference attachment through the public ticket
  const att = upload('', { kind: 'reference', ticket: sub.uploadTicket }, 'moodboard.png', png(5000));
  assert.ok(att.attachmentId);
  ok(call('', 'api_finalizeRequirement', sub.uploadTicket));
  req1 = sub.requirementId;
  const dash = ok(call(LEADER, 'api_leaderDashboard'));
  task1 = dash.incoming.find(t => t.requirementId === req1);
  assert.ok(task1, 'task in incoming queue');
  assert.strictEqual(task1.status, 'New Requirement');
  assert.strictEqual(task1.dimensions, '1600 × 1200 px');
  assert.strictEqual(dash.kpis.newRequirements, 1);
  const detail = ok(call(LEADER, 'api_getTask', task1.taskId));
  assert.strictEqual(detail.task.copyText, '=HYPERLINK("evil")');
  assert.strictEqual(detail.attachments.length, 1);
  assert.ok(state.mail.some(m => m.to === REQUESTER && /got your request/.test(m.subject)), 'requester confirmation');
  const n = ok(call(LEADER, 'api_getNotifications'));
  assert.ok(n.items.some(x => x.type === 'requirement_new'));
});

scenario('1b. Public form validation: domain (when switched on), required fields, honeypot, past dates', () => {
  const base = { requesterName: 'X', department: 'Sales', email: 'x@gmail.com', title: 'T', creativeType: 'other', purpose: 'p', brief: 'b', preferredDate: future(3), priorityRequested: 'Low' };
  ok(call(LEADER, 'api_saveSettings', { requireRequesterDomain: true }));
  assert.match(err(call('', 'api_submitRequirement', base), 'VALIDATION').message, /rosierfoods\.com/);
  ok(call(LEADER, 'api_saveSettings', { requireRequesterDomain: false }));
  err(call('', 'api_submitRequirement', Object.assign({}, base, { email: 'x@rosierfoods.com', brief: '' })), 'VALIDATION');
  err(call('', 'api_submitRequirement', Object.assign({}, base, { email: 'x@rosierfoods.com', gfx_trap_9: 'spam' })), 'VALIDATION');
  err(call('', 'api_submitRequirement', Object.assign({}, base, { email: 'x@rosierfoods.com', preferredDate: '2020-01-01' })), 'VALIDATION');
  err(call('', 'api_submitRequirement', Object.assign({}, base, { email: 'x@rosierfoods.com', creativeType: 'website_banner', typeFields: {} })), 'VALIDATION');
  err(call('', 'api_submitRequirement', Object.assign({}, base, { preferredTime: '25:00' })), 'VALIDATION');
  err(call('', 'api_submitRequirement', Object.assign({}, base, { preferredDate: new Date().toISOString().slice(0, 10), preferredTime: '00:00' })), 'VALIDATION');
});

scenario('Any email can raise a requirement and approve (default)', () => {
  const sub = ok(call('', 'api_submitRequirement', { requesterName: 'Agency', department: 'Other', email: 'designer@agency.example.com', title: 'Outside request',
    creativeType: 'other', purpose: 'p', brief: 'b', preferredDate: future(6), preferredTime: '15:30', priorityRequested: 'Low' }));
  ok(call('', 'api_finalizeRequirement', sub.uploadTicket));
  const t = ok(call(LEADER, 'api_listTasks', {})).find(x => x.requirementId === sub.requirementId);
  assert.strictEqual(t.dueDate, future(6));
  assert.strictEqual(t.dueTime, '15:30');
  ok(call(LEADER, 'api_setTaskStatus', t.taskId, 'Cancelled', { reason: 'test only' }));
});

scenario('Short email-style form: only who, department, requirement, deadline, count, references', () => {
  const sub = ok(call('', 'api_submitRequirement', { requesterName: 'Riya', email: 'riya@outlook.com', department: 'Sales',
    brief: 'Distributor meet standee\nSize 6x3 ft, logo top, QR bottom', preferredDate: future(5), preferredTime: '10:00', quantity: 3,
    referenceUrls: 'https://example.com/ref' }));
  // Browser autofill putting a URL into a field called "website" must not block a real person,
  // and email is optional: the request still gets a working tracking link for this device.
  const noMail = ok(call('', 'api_submitRequirement', { requesterName: 'Walk-in', department: 'Sales', website: 'https://autofill.example',
    brief: 'Shelf talker', preferredDate: future(5), quantity: 1, formOpenedMs: 45000 }));
  const mails = state.mail.length;
  ok(call('', 'api_finalizeRequirement', noMail.uploadTicket));
  assert.ok(state.mail.slice(mails).every(m => m.to && m.to.includes('@')), 'no email sent to an empty address');
  assert.ok(state.mail.slice(mails).some(m => /New requirement/.test(m.subject)), 'leader still alerted');
  const both = ok(call('', 'api_getMyRequests', [noMail.trackToken, sub.trackToken]));
  assert.ok(both.requests.some(r => r.title === 'Shelf talker') && both.requests.some(r => r.title === 'Distributor meet standee'));
  const onlyNoMail = ok(call('', 'api_getMyRequests', noMail.trackToken));
  assert.deepStrictEqual(onlyNoMail.requests.map(r => r.title), ['Shelf talker']);
  assert.strictEqual(onlyNoMail.email, '');
  ok(call(LEADER, 'api_setTaskStatus', ok(call(LEADER, 'api_listTasks', {})).find(x => x.requirementId === noMail.requirementId).taskId, 'Cancelled', { reason: 'test only' }));
  ok(call('', 'api_finalizeRequirement', sub.uploadTicket));
  const t = ok(call(LEADER, 'api_listTasks', {})).find(x => x.requirementId === sub.requirementId);
  assert.strictEqual(t.title, 'Distributor meet standee');
  assert.strictEqual(t.deliverablesRequired, '3');
  assert.strictEqual(t.priority, 'Medium');
  assert.strictEqual(t.dueTime, '10:00');
  err(call('', 'api_submitRequirement', { requesterName: 'R', email: 'r@x.com', department: 'Sales', preferredDate: future(5) }), 'VALIDATION'); // no requirement text
  ok(call(LEADER, 'api_setTaskStatus', t.taskId, 'Cancelled', { reason: 'test only' }));
});

scenario('Leader divides one requirement between designers', () => {
  const sub = ok(call('', 'api_submitRequirement', { requesterName: 'Riya', email: 'riya@outlook.com', department: 'Sales',
    brief: 'Festive social pack', preferredDate: future(5), quantity: 5 }));
  const t = ok(call(LEADER, 'api_listTasks', {})).find(x => x.requirementId === sub.requirementId);
  err(call(A, 'api_divideTask', t.taskId, { parts: [{ assigneeEmail: A, count: 3 }, { assigneeEmail: B, count: 2 }], dueDate: future(4), priority: 'High' }), 'FORBIDDEN');
  err(call(LEADER, 'api_divideTask', t.taskId, { parts: [{ assigneeEmail: A, count: 3 }], dueDate: future(4), priority: 'High' }), 'VALIDATION');
  const r = ok(call(LEADER, 'api_divideTask', t.taskId, { parts: [{ assigneeEmail: A, count: 3 }, { assigneeEmail: B, count: 2 }], dueDate: future(4), dueTime: '16:00', priority: 'High' }));
  assert.strictEqual(r.taskIds.length, 2);
  const a = ok(call(A, 'api_getTask', r.taskIds[0])).task, b = ok(call(B, 'api_getTask', r.taskIds[1])).task;
  assert.strictEqual(a.title, 'Festive social pack (1/2)'); assert.strictEqual(a.deliverablesRequired, '3'); assert.strictEqual(a.status, 'Assigned');
  assert.strictEqual(b.title, 'Festive social pack (2/2)'); assert.strictEqual(b.deliverablesRequired, '2'); assert.strictEqual(b.dueTime, '16:00');
  assert.strictEqual(b.requirementId, sub.requirementId);
  err(call(A, 'api_getTask', r.taskIds[1]), 'NOT_FOUND');   // each designer sees only their part
  assert.ok(ok(call(B, 'api_getNotifications')).items.some(n => n.type === 'task_assigned' && n.title.includes('(2/2)')));
  r.taskIds.forEach(id => ok(call(LEADER, 'api_setTaskStatus', id, 'Cancelled', { reason: 'test only' })));
});

scenario('Team leader raises a requirement while signed in', () => {
  const sub = ok(call(LEADER, 'api_submitRequirement', { requesterName: 'Owner', department: 'Marketing', email: LEADER, title: 'Leader brief',
    creativeType: 'other', purpose: 'p', brief: 'b', preferredDate: future(2), preferredTime: '11:00', priorityRequested: 'High' }));
  ok(call(LEADER, 'api_finalizeRequirement', sub.uploadTicket));
  const t = ok(call(LEADER, 'api_listTasks', {})).find(x => x.requirementId === sub.requirementId);
  const d = ok(call(LEADER, 'api_getTask', t.taskId));
  assert.ok(d.activity.some(a => a.action === 'created' && /portal/.test(a.note)), 'recorded as raised from the portal');
  assert.ok(!ok(call(LEADER, 'api_getNotifications')).items.some(n => n.type === 'requirement_new' && n.title.includes('Leader brief')), 'leader not notified about own request');
  // Form page is prefilled for signed-in team members
  state.currentUser = LEADER; env.ctx.DB_CACHE_ = {}; env.ctx.SETTINGS_MEMO_ = null;
  assert.ok(env.ctx.doGet({ parameter: { p: 'form' } }).html.includes('"email":"' + LEADER + '"'));
  state.currentUser = ''; env.ctx.DB_CACHE_ = {};
  assert.ok(env.ctx.doGet({ parameter: { p: 'form' } }).html.includes('var BOOT = {}'));
  ok(call(LEADER, 'api_setTaskStatus', t.taskId, 'Cancelled', { reason: 'test only' }));
});

scenario('2. Leader assigns to Designer A → appears on A’s dashboard', () => {
  err(call(A, 'api_assignTask', task1.taskId, { assigneeEmail: A, dueDate: future(5), priority: 'High' }), 'FORBIDDEN');
  ok(call(LEADER, 'api_assignTask', task1.taskId, { assigneeEmail: A, dueDate: future(5), priority: 'High', instructions: 'Use the gold palette' }));
  const d = ok(call(A, 'api_designerDashboard'));
  const t = d.tasks.find(x => x.taskId === task1.taskId);
  assert.ok(t);
  assert.strictEqual(t.status, 'Assigned');
  assert.strictEqual(t.instructions, 'Use the gold palette');
  assert.strictEqual(t.internalNotes, undefined, 'designer must not get internal notes');
  assert.ok(ok(call(A, 'api_getNotifications')).items.some(x => x.type === 'task_assigned'));
});

let taskB;
scenario('3. Privacy: Designer A cannot reach Designer B’s task by id; non-members are refused', () => {
  const sub = ok(call('', 'api_submitRequirement', { requesterName: 'R', department: 'Sales', email: 'r@rosierfoods.com', title: 'Sales deck cover',
    creativeType: 'presentation', purpose: 'Pitch', brief: 'Cover slide', preferredDate: future(4), priorityRequested: 'Medium' }));
  ok(call('', 'api_finalizeRequirement', sub.uploadTicket));
  taskB = ok(call(LEADER, 'api_listTasks', {})).find(t => t.requirementId === sub.requirementId).taskId;
  ok(call(LEADER, 'api_updateTask', taskB, { internalNotes: 'Bilal is slow on decks' }));
  ok(call(LEADER, 'api_assignTask', taskB, { assigneeEmail: B, dueDate: future(4), priority: 'Medium' }));
  err(call(A, 'api_getTask', taskB), 'NOT_FOUND');
  err(call(A, 'api_updateProgress', taskB, 50, ''), 'NOT_FOUND');
  err(call(A, 'api_startUpload', { kind: 'version', taskId: taskB, title: 'x', purpose: 'y', fileName: 'a.png', size: 10 }), 'NOT_FOUND');
  assert.ok(!ok(call(A, 'api_listTasks', {})).some(t => t.taskId === taskB));
  assert.ok(!ok(call(A, 'api_designerDashboard')).tasks.some(t => t.taskId === taskB));
  err(call(A, 'api_leaderDashboard'), 'FORBIDDEN');
  err(call(A, 'api_getReports', {}), 'FORBIDDEN');
  err(call(A, 'api_getSettings'), 'FORBIDDEN');
  err(call(A, 'api_listTeam'), 'FORBIDDEN');
  err(call(A, 'api_listApprovals', 'open'), 'FORBIDDEN');
  err(call('', 'api_getTask', task1.taskId), 'NOT_SIGNED_IN');
  err(call('stranger@rosierfoods.com', 'api_bootstrap'), 'NO_ACCESS');
  // A designer’s activity view must not reveal internal notes or other emails
  const act = ok(call(B, 'api_getTask', taskB)).activity;
  assert.ok(!JSON.stringify(act).includes('slow on decks'));
});

let ver1, deliv1;
scenario('4. Designer A uploads V1 → stored in Drive, linked to task, review request created', () => {
  ok(call(LEADER, 'api_saveSettings', { emailRules: { req_review_mail: true } })); env.ctx.SETTINGS_MEMO_ = null; // older flows use the per-creative review emails
  ok(call(A, 'api_updateProgress', task1.taskId, 50, 'First draft'));
  assert.strictEqual(ok(call(A, 'api_getTask', task1.taskId)).task.status, 'In Progress');
  const bytes = png(9 * 1024 * 1024 + 123); // 3 chunks
  const r = upload(A, { kind: 'version', taskId: task1.taskId, title: 'Homepage banner — desktop', purpose: 'Website homepage sale promotion', deliverableType: 'Website banner', note: 'v1' }, 'banner.png', bytes);
  ver1 = r.versionId; deliv1 = r.deliverableId;
  assert.strictEqual(r.versionNo, 1);
  const v = env.state.files[Object.keys(env.state.files).find(id => env.state.files[id].name.includes('_V1_banner.png'))];
  assert.ok(v, 'file in Drive');
  assert.ok(Buffer.compare(v.bytes, bytes) === 0, 'bytes intact');
  const folders = JSON.parse(state.props.FOLDER_IDS);
  const yearFolder = Object.values(state.folders).find(f => f.parent === folders.submissions);
  assert.strictEqual(state.folders[v.parent].name, task1.taskId);
  assert.strictEqual(state.folders[v.parent].parent, yearFolder.id);
  const sub = ok(call(A, 'api_submitForApproval', task1.taskId, [ver1]));
  assert.strictEqual(sub.submitted, 1);
  assert.deepStrictEqual(sub.links, [], 'designers do not receive review links');
  const t = ok(call(LEADER, 'api_getTask', task1.taskId));
  assert.strictEqual(t.task.status, 'Submitted for Approval');
  assert.strictEqual(t.deliverables[0].versions[0].request.status, 'Open');
  assert.strictEqual(t.deliverables[0].versions[0].uploadedBy, A, 'leader sees uploader');
  assert.ok(reviewTokensFromMail('Ready for approval').length === 1, 'leader emailed review link');
  assert.ok(reviewTokensFromMail('Please review').length === 1, 'requester emailed review link');
  // wrong magic bytes are rejected
  err(call(A, 'api_uploadChunk', ok(call(A, 'api_startUpload', { kind: 'version', taskId: task1.taskId, title: 'fake', purpose: 'p', fileName: 'fake.png', size: 4 })).uploadId, 0, Buffer.from('abcd').toString('base64')), 'VALIDATION');
  err(call(A, 'api_startUpload', { kind: 'version', taskId: task1.taskId, title: 'x', purpose: 'p', fileName: 'run.exe', size: 4 }), 'VALIDATION');
});

let token1;
scenario('5. Anonymous review: valid link works without login and leaks nothing internal', () => {
  token1 = reviewTokensFromMail('Please review')[0];
  const r = ok(call('', 'api_getReview', token1));
  assert.strictEqual(r.state, 'open');
  assert.strictEqual(r.creative.title, 'Homepage banner — desktop');
  assert.strictEqual(r.creative.purpose, 'Website homepage sale promotion');
  assert.strictEqual(r.creative.dimensions, '1600 × 1200 px');
  assert.strictEqual(r.creative.campaign, 'Diwali Sale');
  assert.strictEqual(r.creative.version, 'V1');
  assert.strictEqual(r.creative.status, 'Awaiting Approval');
  assert.strictEqual(r.preview.kind, 'thumbnail', 'large image falls back to Drive thumbnail');
  const blob = JSON.stringify(Object.assign({}, r, { preview: null }));
  [A, 'Asha', 'asha', 'internal', 'gold palette', task1.taskId, 'drive.google.com', 'USR-', 'VER-', 'fileId', 'v1"'].forEach(s =>
    assert.ok(!blob.includes(s), 'review payload leaked: ' + s));
  const orig = call('', 'api_getReviewOriginal', token1, 'download');
  assert.strictEqual(orig.ok, true);
  assert.match(orig.data.fileName, /^Homepage_banner__desktop_V1\.png$|^Homepage_banner_desktop_V1\.png$/);
  assert.ok(!orig.data.fileName.includes(task1.taskId));
  assert.strictEqual(ok(call('', 'api_getReview', 'x'.repeat(43))).state, 'invalid');
  assert.strictEqual(ok(call('', 'api_getReview', '../../etc')).state, 'invalid');
});

scenario('5b. Designer cannot approve own work through the public link', () => {
  const e = err(call('', 'api_submitReview', token1, { decision: 'approved', reviewerName: 'Asha', reviewerEmail: A }), 'FORBIDDEN');
  assert.match(e.message, /own work/);
  err(call('', 'api_submitReview', token1, { decision: 'approved' }), 'VALIDATION'); // identity required by default
});

scenario('7. Revision: reviewer requests changes → designer sees feedback, uploads V2, resubmits', () => {
  err(call('', 'api_submitReview', token1, { decision: 'changes', comment: '', reviewerName: 'Meera', reviewerEmail: REQUESTER }), 'VALIDATION');
  ok(call('', 'api_submitReview', token1, { decision: 'changes', comment: 'Make the jar bigger and add the offer price', reviewerName: 'Meera', reviewerEmail: REQUESTER }));
  // duplicate decision is refused
  err(call('', 'api_submitReview', token1, { decision: 'approved', reviewerName: 'Meera', reviewerEmail: REQUESTER }), 'ALREADY_DECIDED');
  assert.strictEqual(ok(call('', 'api_getReview', token1)).state, 'decided');
  const t = ok(call(A, 'api_getTask', task1.taskId));
  assert.strictEqual(t.task.status, 'Changes Requested');
  const dec = t.deliverables[0].versions[0].decisions[0];
  assert.strictEqual(dec.comment, 'Make the jar bigger and add the offer price');
  assert.strictEqual(dec.reviewerEmail, undefined, 'designer does not see reviewer identity');
  assert.ok(ok(call(A, 'api_getNotifications')).items.some(x => x.type === 'changes_requested'));
  assert.ok(ok(call(LEADER, 'api_getNotifications')).items.some(x => x.type === 'changes_requested'));
  const dd = ok(call(A, 'api_designerDashboard'));
  assert.strictEqual(dd.kpis.changesRequested, 1);
  const r2 = upload(A, { kind: 'version', taskId: task1.taskId, deliverableId: deliv1, note: 'Bigger jar, price added' }, 'banner-v2.png', png(20000));
  assert.strictEqual(r2.versionNo, 2);
  ok(call(A, 'api_submitForApproval', task1.taskId, [r2.versionId]));
  assert.strictEqual(ok(call(A, 'api_getTask', task1.taskId)).task.status, 'Resubmitted for Approval');
});

scenario('8. Version history: V1 kept after V2; leader sees both with uploader', () => {
  const t = ok(call(LEADER, 'api_getTask', task1.taskId));
  const vs = t.deliverables[0].versions;
  assert.deepStrictEqual(vs.map(v => v.versionNo), ['2', '1']);
  assert.strictEqual(vs[1].status, 'Changes Requested');
  assert.ok(vs.every(v => v.uploadedBy === A));
  const p1 = ok(call(LEADER, 'api_getAsset', 'version', vs[1].versionId, 'preview'));
  const p2 = ok(call(LEADER, 'api_getAsset', 'version', vs[0].versionId, 'preview'));
  assert.ok(p1.dataUrl && p2.dataUrl);
  err(call(B, 'api_getAsset', 'version', vs[0].versionId, 'preview'), 'NOT_FOUND');
});

scenario('6 + 9. Approval recorded & notified; 1 of 5 approved does not complete the task', () => {
  const tok = reviewTokensFromMail('Please review')[0];
  const before = ok(call('', 'api_getReview', tok));
  assert.strictEqual(before.creative.version, 'V2');
  assert.strictEqual(before.history.length, 1, 'shows earlier feedback');
  ok(call('', 'api_submitReview', tok, { decision: 'approved', reviewerName: 'Meera', reviewerEmail: REQUESTER }));
  const t = ok(call(LEADER, 'api_getTask', task1.taskId));
  assert.strictEqual(t.deliverables[0].status, 'Approved');
  assert.strictEqual(t.deliverables[0].approvedVersionId, t.deliverables[0].versions[0].versionId);
  assert.notStrictEqual(t.task.status, 'Completed', 'needs 5 approved');
  assert.strictEqual(t.task.status, 'In Progress');
  const dec = t.deliverables[0].versions[0].decisions[0];
  assert.strictEqual(dec.reviewerEmail, REQUESTER);
  assert.ok(ok(call(LEADER, 'api_getNotifications')).items.some(x => x.type === 'creative_approved'));
  const folders = JSON.parse(state.props.FOLDER_IDS);
  const up = id => state.folders[id] && state.folders[id].parent;
  const copy = Object.values(state.files).find(f => / V\d+\.png$/.test(f.name) && up(up(up(f.parent))) === folders.approved);
  assert.ok(copy, 'approved copy saved in approved / year / request / category');
  assert.ok(state.folders[up(copy.parent)].name.startsWith(req1), 'request folder named after the request');
  // 100% progress must not complete
  ok(call(A, 'api_updateProgress', task1.taskId, 100, 'All done from my side'));
  assert.notStrictEqual(ok(call(A, 'api_getTask', task1.taskId)).task.status, 'Completed');
  err(call(A, 'api_setTaskStatus', task1.taskId, 'Completed', {}), 'FORBIDDEN');
  err(call(LEADER, 'api_setTaskStatus', task1.taskId, 'Completed', {}), 'VALIDATION');
  // remaining four creatives
  const ids = [];
  for (let i = 2; i <= 5; i++) ids.push(upload(A, { kind: 'version', taskId: task1.taskId, title: 'Banner ' + i, purpose: 'Homepage', note: '' }, 'b' + i + '.jpg', Buffer.concat([Buffer.from([0xFF, 0xD8, 0xFF]), crypto.randomBytes(2000)])).versionId);
  ok(call(A, 'api_submitForApproval', task1.taskId, []));
  const toks = reviewTokensFromMail('Please review');
  assert.strictEqual(toks.length, 4);
  toks.slice(0, 3).forEach(k => ok(call('', 'api_submitReview', k, { decision: 'approved', reviewerName: 'Meera', reviewerEmail: REQUESTER })));
  assert.strictEqual(ok(call(LEADER, 'api_getTask', task1.taskId)).task.status, 'Submitted for Approval');
  ok(call(LEADER, 'api_leaderDecision', ids[3], 'approved', 'Looks good'));
  const done = ok(call(LEADER, 'api_getTask', task1.taskId));
  assert.strictEqual(done.task.status, 'Completed');
  assert.ok(done.task.completedAt);
  assert.ok(state.mail.some(m => m.to === REQUESTER && /ready/.test(m.subject)));
});

scenario('Approval after change: a new version of an approved creative needs fresh approval', () => {
  err(call(LEADER, 'api_setTaskStatus', task1.taskId, 'In Progress', { reason: 'x' }), 'INVALID_TRANSITION');   // use Reopen
  err(call(B, 'api_reopenTask', task1.taskId, { reason: 'Client wants one tweak', dueDate: future(2) }), 'NOT_FOUND');   // only its own designer or the leader
  ok(call(LEADER, 'api_reopenTask', task1.taskId, { reason: 'Client wants one tweak', deliverableIds: [deliv1], dueDate: future(2) }));
  const ro = ok(call(A, 'api_getTask', task1.taskId));
  assert.strictEqual(ro.task.status, 'Changes Requested');
  assert.strictEqual(ro.task.reopenReason, 'Client wants one tweak');
  assert.strictEqual(ro.deliverables.find(x => x.deliverableId === deliv1).status, 'Changes Requested');
  const r = upload(A, { kind: 'version', taskId: task1.taskId, deliverableId: deliv1, note: 'tweak' }, 'banner-v3.png', png(3000));
  assert.strictEqual(r.versionNo, 3);
  ok(call(A, 'api_submitForApproval', task1.taskId, [r.versionId]));
  const t = ok(call(LEADER, 'api_getTask', task1.taskId));
  const d = t.deliverables.find(x => x.deliverableId === deliv1);
  assert.strictEqual(d.status, 'Awaiting Approval');
  assert.strictEqual(d.versions.find(v => v.versionNo === '2').status, 'Approved', 'old approval stays on record');
  assert.notStrictEqual(t.task.status, 'Completed');
});

scenario('10. Expired, revoked and superseded links cannot approve', () => {
  const t = ok(call(LEADER, 'api_getTask', task1.taskId));
  const v3 = t.deliverables.find(x => x.deliverableId === deliv1).versions[0];
  const extra = tokenFrom(ok(call(LEADER, 'api_createReviewLink', v3.versionId)).url);
  ok(call(LEADER, 'api_revokeReviewLinks', v3.versionId));
  assert.strictEqual(ok(call('', 'api_getReview', extra)).state, 'revoked');
  err(call('', 'api_submitReview', extra, { decision: 'approved', reviewerName: 'M', reviewerEmail: REQUESTER }), 'LINK_CLOSED');
  // expiry
  const fresh = tokenFrom(ok(call(LEADER, 'api_createReviewLink', v3.versionId)).url);
  const ss = Object.values(state.spreadsheets)[0].sheets.ReviewTokens;
  const header = ss.data[0];
  const row = ss.data[ss.data.length - 1];
  row[header.indexOf('expiresAt')] = new Date(Date.now() - 1000).toISOString();
  assert.strictEqual(ok(call('', 'api_getReview', fresh)).state, 'expired');
  err(call('', 'api_submitReview', fresh, { decision: 'approved', reviewerName: 'M', reviewerEmail: REQUESTER }), 'LINK_CLOSED');
  err(call('', 'api_getReviewOriginal', fresh, 'view'), 'LINK_CLOSED');
  // superseded: submitting V4 kills V3 links
  const live = tokenFrom(ok(call(LEADER, 'api_createReviewLink', v3.versionId)).url);
  const r4 = upload(A, { kind: 'version', taskId: task1.taskId, deliverableId: deliv1 }, 'banner-v4.png', png(3000));
  ok(call(A, 'api_submitForApproval', task1.taskId, [r4.versionId]));
  assert.strictEqual(ok(call('', 'api_getReview', live)).state, 'superseded');
  err(call('', 'api_submitReview', live, { decision: 'approved', reviewerName: 'M', reviewerEmail: REQUESTER }), 'LINK_CLOSED');
  // tokens are stored hashed only
  assert.ok(!JSON.stringify(ss.data).includes(live));
});

scenario('11. Persistence: a fresh execution reads everything back from the sheet', () => {
  const t = ok(call(LEADER, 'api_getTask', task1.taskId));
  assert.ok(t.activity.length > 10);
  assert.ok(t.activity.some(a => a.action === 'comment') === false);
  ok(call(A, 'api_addComment', task1.taskId, 'Working on V4 now'));
  const again = ok(call(LEADER, 'api_getTask', task1.taskId));
  assert.ok(again.activity.some(a => a.action === 'comment' && a.note === 'Working on V4 now'));
  assert.ok(again.deliverables.length === 5);
  // Audit trail integrity: status rows record a real change, edits record which fields changed
  assert.ok(again.activity.filter(a => a.action === 'status').every(a => a.fromValue !== a.toValue), 'status log from/to must differ');
  ok(call(LEADER, 'api_updateTask', task1.taskId, { formats: 'PNG + JPG' }));
  const third = ok(call(LEADER, 'api_getTask', task1.taskId));
  assert.ok(third.activity.some(a => a.action === 'updated' && a.toValue === 'formats'), 'edit is logged');
});

scenario('Status rules: illegal manual transitions refused; hold/resume; cancel closes links', () => {
  err(call(B, 'api_setTaskStatus', taskB, 'Approved', {}), 'INVALID_TRANSITION');
  err(call(LEADER, 'api_setTaskStatus', taskB, 'Approved', {}), 'INVALID_TRANSITION');
  ok(call(B, 'api_setTaskStatus', taskB, 'In Progress', {}));
  ok(call(LEADER, 'api_setTaskStatus', taskB, 'On Hold', { reason: 'Waiting for photos' }));
  err(call(B, 'api_updateProgress', taskB, 25, ''), 'INVALID_STATE');
  ok(call(LEADER, 'api_resumeTask', taskB));
  assert.strictEqual(ok(call(B, 'api_getTask', taskB)).task.status, 'In Progress');
  const r = upload(B, { kind: 'version', taskId: taskB, title: 'Cover', purpose: 'Pitch' }, 'cover.pdf', Buffer.concat([Buffer.from('%PDF-1.7\n'), crypto.randomBytes(500)]));
  ok(call(B, 'api_submitForApproval', taskB, [r.versionId]));
  const tok = reviewTokensFromMail('Please review')[0];
  ok(call(LEADER, 'api_setTaskStatus', taskB, 'Cancelled', { reason: 'No longer needed' }));
  assert.strictEqual(ok(call('', 'api_getReview', tok)).state, 'revoked');
});

scenario('Reassignment: old designer loses access, new designer gains it, both notified', () => {
  ok(call(LEADER, 'api_assignTask', task1.taskId, { assigneeEmail: B, dueDate: future(2), priority: 'Urgent', note: 'Asha on leave' }));
  err(call(A, 'api_getTask', task1.taskId), 'NOT_FOUND');
  const t = ok(call(B, 'api_getTask', task1.taskId));
  assert.ok(t.deliverables[0].versions.every(v => v.uploadedBy === 'Previous designer'), 'B does not see A’s identity');
  assert.ok(ok(call(A, 'api_getNotifications')).items.some(x => x.type === 'task_reassigned'));
});

scenario('Reports & CSV are computed from records and leader-only', () => {
  const r = ok(call(LEADER, 'api_getReports', { from: future(-30), to: future(1) }));
  assert.strictEqual(r.summary.requirements, 7); // banner, deck, outside email, short form, divide test, leader brief
  assert.strictEqual(r.summary.decisions, 6); // 1 changes + 5 approvals
  const asha = r.designers.find(d => d.email === A);
  assert.strictEqual(asha.revisionCycles, 1);
  assert.ok(r.byDepartment.find(x => x.label === 'Marketing'));
  const csv = ok(call(LEADER, 'api_exportCsv', 'tasks', { from: future(-30), to: future(1) }));
  assert.ok(csv.csv.includes(task1.taskId));
  assert.ok(!/\n=|,=/.test(csv.csv), 'no raw formulas in CSV');
  err(call(B, 'api_exportCsv', 'tasks', {}), 'FORBIDDEN');
});

scenario('Team: deactivated user loses access immediately; last leader protected', () => {
  ok(call(LEADER, 'api_setUserActive', A, false));
  err(call(A, 'api_bootstrap'), 'NO_ACCESS');
  err(call(LEADER, 'api_setUserActive', LEADER, false), 'VALIDATION');
  err(call(LEADER, 'api_saveUser', { email: 'x@gmail.com', name: 'X', role: 'designer' }), 'VALIDATION');
  ok(call(LEADER, 'api_setUserActive', A, true));
});

scenario('Deadline time: overdue exactly after the due time, shown in notifications', () => {
  const today = env.ctx.isoDateOnly_();
  const nowIst = new Date(Date.now() + 330 * 60000);
  const hhmm = d => d.toISOString().slice(11, 16);
  const past = hhmm(new Date(nowIst.getTime() - 2 * 3600000)), later = hhmm(new Date(nowIst.getTime() + 2 * 3600000));
  const mk = (time) => ({ dueDate: today, dueTime: time, status: 'In Progress' });
  if (past < hhmm(nowIst)) assert.strictEqual(env.ctx.isOverdue_(mk(past)), true, 'past time today is overdue');
  if (later > hhmm(nowIst)) assert.strictEqual(env.ctx.isOverdue_(mk(later)), false, 'later time today is not overdue');
  assert.strictEqual(env.ctx.isOverdue_(mk('')), false, 'no time = end of day');
  ok(call(LEADER, 'api_assignTask', taskB2(), { assigneeEmail: A, dueDate: future(3), dueTime: '18:45', priority: 'High' }));
  const n = ok(call(A, 'api_getNotifications')).items[0];
  assert.match(n.body, /18:45/);
  err(call(LEADER, 'api_updateTask', taskB2(), { dueTime: '7pm' }), 'VALIDATION');
  ok(call(LEADER, 'api_updateTask', taskB2(), { dueTime: '' }));
  assert.strictEqual(ok(call(A, 'api_getTask', taskB2())).task.dueTime, '');
});

scenario('Live database from the previous version is upgraded in place', () => {
  const ss = Object.values(state.spreadsheets)[0];
  const tasks = ss.sheets.Tasks;
  const hdr = tasks.data[0], idx = hdr.indexOf('dueTime');
  const sample = tasks.data[1].slice(0, idx);
  tasks.data.forEach(row => { row[idx] = ''; });            // old sheet: no dueTime header
  ss.sheets.Requirements.data[0].splice(ss.sheets.Requirements.data[0].indexOf('preferredTime'), 2, '', '');
  state.props.SCHEMA_VERSION = '1';
  ok(call(LEADER, 'api_addComment', taskB2(), 'trigger a write'));
  assert.strictEqual(state.props.SCHEMA_VERSION, String(env.ctx.SCHEMA_VERSION));
  assert.strictEqual(tasks.data[0][idx], 'dueTime');
  assert.ok(ss.sheets.Requirements.data[0].includes('submittedBy'));
  assert.deepStrictEqual(tasks.data[1].slice(0, idx), sample, 'existing data untouched');
});

scenario('Maintenance trigger sends overdue + due-soon alerts once', () => {
  const t = ok(call(LEADER, 'api_listTasks', {})).find(x => x.taskId === task1.taskId);
  ok(call(LEADER, 'api_updateTask', task1.taskId, { dueDate: future(-1) }));
  state.currentUser = OWNER; env.ctx.DB_CACHE_ = {}; env.ctx.SETTINGS_MEMO_ = null;
  const trig = state.triggers[0];
  env.ctx.hourlyMaintenance({ triggerUid: trig.id });
  env.ctx.DB_CACHE_ = {};
  env.ctx.hourlyMaintenance({ triggerUid: trig.id });
  const n = ok(call(B, 'api_getNotifications')).items.filter(x => x.type === 'task_overdue' && x.title.includes(t.title));
  assert.strictEqual(n.length, 1);
});

scenario('Nightly backup copies the database to Drive and keeps the latest 30', () => {
  const trig = state.triggers.find(t => t.fn === 'dailyBackup');
  state.currentUser = A;                       // a designer can't trigger it by faking a trigger id
  assert.throws(() => env.ctx.dailyBackup({ triggerUid: 'fake' }), /owner/);
  state.currentUser = '';
  for (let i = 0; i < 33; i++) { env.ctx.DB_CACHE_ = {}; env.ctx.dailyBackup({ triggerUid: trig.id }); }
  const folderIds = JSON.parse(state.props.FOLDER_IDS);
  const backups = Object.values(state.folders).find(f => f.name === 'Backups' && f.parent === folderIds.system);
  const live = Object.values(state.files).filter(f => f.parent === backups.id && !f.trashed);
  assert.strictEqual(live.length, 30);
  const ss = Object.values(state.spreadsheets)[0];
  assert.ok(live.every(f => f.mime === 'application/vnd.google-apps.spreadsheet'));
  assert.ok(ok(call(LEADER, 'api_getSettings')).lastBackupAt);
});

scenario('Embedding: off by default; when on, form/app embeddable but review page never', () => {
  state.currentUser = '';
  env.ctx.DB_CACHE_ = {}; env.ctx.SETTINGS_MEMO_ = null;
  assert.strictEqual(env.ctx.doGet({ parameter: {} }).xframe, 'DEFAULT');
  ok(call(LEADER, 'api_saveSettings', { allowEmbedding: true }));
  state.currentUser = ''; env.ctx.DB_CACHE_ = {}; env.ctx.SETTINGS_MEMO_ = null;
  assert.strictEqual(env.ctx.doGet({ parameter: {} }).xframe, 'ALLOWALL');
  assert.strictEqual(env.ctx.doGet({ parameter: { p: 'review', t: 'x'.repeat(43) } }).xframe, 'DEFAULT');
  ok(call(LEADER, 'api_saveSettings', { allowEmbedding: false }));
});

scenario('Speed: repeat reads come from cache, and writes are seen immediately', () => {
  call(LEADER, 'api_getTask', task1.taskId);                       // warm
  Object.keys(state.stats).forEach(k => state.stats[k] = 0);
  call(LEADER, 'api_getTask', task1.taskId);
  assert.strictEqual(state.stats.opens + state.stats.reads, 0, 'cached read should not touch the Sheet');
  ok(call(LEADER, 'api_addComment', task1.taskId, 'cache check 123'));
  const after = ok(call(LEADER, 'api_getTask', task1.taskId));
  assert.ok(after.activity.some(a => a.note === 'cache check 123'), 'write visible right after');
  const ids = after.deliverables[0].versions.map(v => ({ kind: 'version', id: v.versionId }));
  const thumbs = ok(call(LEADER, 'api_getThumbs', ids));
  assert.strictEqual(Object.keys(thumbs).length, ids.length);
  const denied = ok(call(A, 'api_getThumbs', ids));               // A was reassigned off this task
  assert.ok(Object.values(denied).every(v => v === null), 'no thumbnails for tasks you cannot see');
});

scenario('My requests: private tracking link shows only your own requests and status', () => {
  const mk = (email, text) => {
    const s = ok(call('', 'api_submitRequirement', { requesterName: 'P', email, department: 'Sales', brief: text, preferredDate: future(6), quantity: 2 }));
    ok(call('', 'api_finalizeRequirement', s.uploadTicket));
    return s;
  };
  const s1 = mk('priya@gmail.com', 'Poster one'), s2 = mk('Priya@gmail.com', 'Poster two'), other = mk('someone@else.com', 'Not hers');
  assert.match(s1.trackToken, /^[A-Za-z0-9_-]{40,60}$/);
  const mine = ok(call('', 'api_getMyRequests', s2.trackToken));
  assert.strictEqual(mine.email, 'priya@gmail.com');
  assert.deepStrictEqual(mine.requests.map(r => r.title).sort(), ['Poster one', 'Poster two']);
  assert.ok(mine.requests.every(r => r.status === 'Received'));
  assert.ok(!JSON.stringify(mine).match(/asha|bilal|assignee|internalNotes|GFX-/i), 'no internal details');
  err(call('', 'api_getMyRequests', 'x'.repeat(43)), 'LINK_INVALID');
  // tracking link is in the confirmation email
  assert.ok(state.mail.some(m => m.to === 'priya@gmail.com' && /p=my&t=/.test(m.body)));
  // re-send link: same answer for unknown emails, email only to known
  const before = state.mail.length;
  assert.match(ok(call('', 'api_sendTrackLink', 'nobody@nowhere.com')).message, /If that email/);
  assert.strictEqual(state.mail.length, before);
  ok(call('', 'api_sendTrackLink', 'priya@gmail.com'));
  assert.strictEqual(state.mail.length, before + 1);
  // progress: assign, upload, submit -> "Ready for your review" with a working review button
  const tid = ok(call(LEADER, 'api_listTasks', {})).find(t => t.requirementId === s1.requirementId).taskId;
  ok(call(LEADER, 'api_assignTask', tid, { assigneeEmail: B, dueDate: future(5), priority: 'High' }));
  assert.strictEqual(ok(call('', 'api_getMyRequests', s1.trackToken)).requests.find(r => r.requirementId === s1.requirementId).status, 'In progress');
  const up = upload(B, { kind: 'version', taskId: tid, title: 'Poster A4' }, 'p.png', png(2000));
  ok(call(B, 'api_submitForApproval', tid, [up.versionId]));
  const r1 = ok(call('', 'api_getMyRequests', s1.trackToken)).requests.find(r => r.requirementId === s1.requirementId);
  assert.strictEqual(r1.status, 'Ready for your review');
  assert.strictEqual(r1.awaiting.length, 1);
  err(call('', 'api_trackReview', ok(call('', 'api_getMyRequests', other.trackToken)) && other.trackToken, up.versionId), 'NOT_FOUND'); // not their request
  const rev = ok(call('', 'api_trackReview', s1.trackToken, up.versionId));
  const tok = /t=([A-Za-z0-9_-]+)/.exec(rev.url)[1];
  ok(call('', 'api_submitReview', tok, { decision: 'approved', reviewerName: 'Priya', reviewerEmail: 'priya@gmail.com' }));
  // final files link by the designer -> download button + email
  err(call(A, 'api_setFinalLink', tid, 'https://drive.google.com/x'), 'NOT_FOUND');      // not their task
  err(call(B, 'api_setFinalLink', tid, 'javascript:alert(1)'), 'VALIDATION');
  ok(call(LEADER, 'api_updateTask', tid, { deliverablesRequired: 1 }));               // 1 of 1 approved -> completes
  ok(call(B, 'api_setFinalLink', tid, 'https://drive.google.com/drive/folders/abc'));
  const r2 = ok(call('', 'api_getMyRequests', s1.trackToken)).requests.find(r => r.requirementId === s1.requirementId);
  assert.strictEqual(r2.status, 'Completed');
  assert.deepStrictEqual(r2.finalLinks, ['https://drive.google.com/drive/folders/abc']);
  assert.ok(state.mail.some(m => m.to === 'priya@gmail.com' && m.body.includes('drive.google.com/drive/folders/abc')));
  // page route
  state.currentUser = ''; env.ctx.DB_CACHE_ = {}; env.ctx.SETTINGS_MEMO_ = null;
  assert.ok(env.ctx.doGet({ parameter: { p: 'my', t: s1.trackToken } }).html.includes('"tab":"my"'));
});

scenario('Fast uploads: browser sends straight to Drive, server verifies; falls back to chunks', () => {
  const ORIGIN = 'https://n-abc123-0lu-script.googleusercontent.com';
  // The browser's direct PUT to the Drive session URL (no OAuth token involved).
  function browserPut(sessionUri, buf) {
    const s = state.sessions[sessionUri.split('/').pop()];
    s.chunks.push(Buffer.from(buf)); s.received += buf.length;
    if (s.received === s.total) {
      const id = 'fi_direct_' + Object.keys(state.files).length;
      state.files[id] = { id, name: s.meta.name, mime: s.mime, bytes: Buffer.concat(s.chunks), parent: s.meta.parents[0] };
      s.fileId = id;
    }
  }
  const sub = ok(call('', 'api_submitRequirement', { requesterName: 'Fast', department: 'Sales', brief: 'Upload speed test', preferredDate: future(3), quantity: 5 }));
  const tid = ok(call(LEADER, 'api_listTasks', {})).find(x => x.requirementId === sub.requirementId).taskId;
  ok(call(LEADER, 'api_assignTask', tid, { assigneeEmail: A, dueDate: future(3), priority: 'High' }));
  const base = { kind: 'version', taskId: tid, purpose: 'p' };

  // 1. whole file direct → finish records the version
  const bytes = png(6 * 1024 * 1024 + 7);
  const st = ok(call(A, 'api_startUpload', Object.assign({ title: 'Direct one', fileName: 'direct.png', size: bytes.length, origin: ORIGIN }, base)));
  assert.ok(st.direct.startsWith('https://upload.mock/session/'), 'session URL handed to the browser');
  assert.strictEqual(state.sessions[st.direct.split('/').pop()].origin, ORIGIN, 'session opened for the page origin (CORS)');
  const fetchesBefore = state.stats.fetches;
  browserPut(st.direct, bytes);
  const done = ok(call(A, 'api_finishUpload', st.uploadId));
  assert.ok(done.done && done.versionId, 'version created');
  assert.ok(state.stats.fetches - fetchesBefore <= 3, 'no bytes went through the server');
  const f = Object.values(state.files).find(x => x.name.includes('_direct.png'));
  assert.ok(f && Buffer.compare(f.bytes, bytes) === 0, 'bytes intact');
  // asking again (a reply lost on the way) gives the same creative back, never a second copy
  assert.strictEqual(ok(call(A, 'api_finishUpload', st.uploadId)).versionId, done.versionId, 'finish is safe to repeat');
  assert.strictEqual(Object.values(state.files).filter(x => x.name.includes('_direct.png')).length, 1);

  // 2. a fake file sent direct is caught at finish and removed
  const fake = Buffer.from('not really a png at all');
  const st2 = ok(call(A, 'api_startUpload', Object.assign({ title: 'Fake', fileName: 'fake2.png', size: fake.length, origin: ORIGIN }, base)));
  browserPut(st2.direct, fake);
  err(call(A, 'api_finishUpload', st2.uploadId), 'VALIDATION');
  assert.ok(Object.values(state.files).find(x => x.name === 'fake2.png').trashed, 'rejected file removed from Drive');

  // 3. direct send stops part-way → finish says where, browser continues through the server
  const big = png(5 * 1024 * 1024 + 99);
  const st3 = ok(call(A, 'api_startUpload', Object.assign({ title: 'Half', fileName: 'half.png', size: big.length, origin: ORIGIN }, base)));
  browserPut(st3.direct, big.subarray(0, 1024 * 1024));
  const mid = ok(call(A, 'api_finishUpload', st3.uploadId));
  assert.deepStrictEqual(mid, { done: false, received: 1024 * 1024 });
  let off = mid.received, res;
  while (off < big.length) {
    const piece = big.subarray(off, Math.min(off + st3.chunkBytes, big.length));
    res = ok(call(A, 'api_uploadChunk', st3.uploadId, off, piece.toString('base64')));
    off += piece.length;
  }
  assert.ok(res.done && res.versionId);
  assert.ok(Buffer.compare(Object.values(state.files).find(x => x.name.includes('_half.png')).bytes, big) === 0);

  // 4. direct send blocked entirely → finish says 0, full chunked upload works
  const st4 = ok(call(A, 'api_startUpload', Object.assign({ title: 'Blocked', fileName: 'blocked.png', size: 2000, origin: ORIGIN }, base)));
  assert.deepStrictEqual(ok(call(A, 'api_finishUpload', st4.uploadId)), { done: false, received: 0 });
  assert.ok(ok(call(A, 'api_uploadChunk', st4.uploadId, 0, png(2000).toString('base64'))).done);

  // 5. unknown origins never get a session URL; another user can't finish your upload
  assert.strictEqual(ok(call(A, 'api_startUpload', Object.assign({ title: 'x', fileName: 'x.png', size: 10, origin: 'https://evil.example.com' }, base))).direct, '');
  const st5 = ok(call(A, 'api_startUpload', Object.assign({ title: 'y', fileName: 'y.png', size: 10, origin: ORIGIN }, base)));
  err(call(B, 'api_finishUpload', st5.uploadId), 'UPLOAD_EXPIRED');
});

scenario('Upload that hits a busy moment is retried, not lost; the other files still go for approval', () => {
  const ORIGIN = 'https://n-abc123-0lu-script.googleusercontent.com';
  function browserPut(sessionUri, buf) {
    const s = state.sessions[sessionUri.split('/').pop()];
    s.chunks.push(Buffer.from(buf)); s.received += buf.length;
    const id = 'fi_busy_' + Object.keys(state.files).length;
    state.files[id] = { id, name: s.meta.name, mime: s.mime, bytes: Buffer.concat(s.chunks), parent: s.meta.parents[0] };
    s.fileId = id;
  }
  const sub = ok(call('', 'api_submitRequirement', { requesterName: 'Busy', department: 'Sales', brief: 'Busy portal test', preferredDate: future(3), quantity: 2 }));
  const tid = ok(call(LEADER, 'api_listTasks', {})).find(x => x.requirementId === sub.requirementId).taskId;
  ok(call(LEADER, 'api_assignTask', tid, { assigneeEmail: A, dueDate: future(3), priority: 'High' }));
  const good = upload(A, { kind: 'version', taskId: tid, title: 'Banner 1' }, 'b1.png', png(300));
  const bytes = png(500);
  const st = ok(call(A, 'api_startUpload', { kind: 'version', taskId: tid, title: 'Banner 2', fileName: 'b2.png', size: bytes.length, origin: ORIGIN }));
  browserPut(st.direct, bytes);
  const realLock = env.ctx.LockService;
  env.ctx.LockService = { getScriptLock: () => ({ tryLock: () => false, releaseLock() {} }) };
  try { err(call(A, 'api_finishUpload', st.uploadId), 'BUSY'); } finally { env.ctx.LockService = realLock; }
  // the browser tries again: the file is recorded once
  const res = ok(call(A, 'api_finishUpload', st.uploadId));
  assert.ok(res.done && res.versionId);
  const vers = ok(call(A, 'api_getTask', tid)).deliverables.map(d => d.title);
  assert.deepStrictEqual(vers.sort(), ['Banner 1', 'Banner 2']);
  ok(call(A, 'api_submitForApproval', tid, [good.versionId, res.versionId]));
  const d = ok(call(A, 'api_getTask', tid));
  assert.ok(d.deliverables.every(x => x.status === 'Awaiting Approval'), 'both sent for approval, none left as draft');
});

scenario('Change status → "Completed — fully approved": approves what is waiting and completes the task', () => {
  const sub = ok(call('', 'api_submitRequirement', { requesterName: 'Cat', department: 'Category', email: 'cat@example.org', brief: 'Category banners', preferredDate: future(5), quantity: 3 }));
  const tid = ok(call(LEADER, 'api_listTasks', {})).find(x => x.requirementId === sub.requirementId).taskId;
  ok(call(LEADER, 'api_assignTask', tid, { assigneeEmail: A, dueDate: future(4), priority: 'High' }));
  const vs = ['One', 'Two', 'Three'].map(n => upload(A, { kind: 'version', taskId: tid, title: n }, n + '.png', png(200)).versionId);
  ok(call(A, 'api_submitForApproval', tid, vs));
  ok(call('', 'api_trackApproveMany', sub.trackToken, vs));
  assert.strictEqual(ok(call(A, 'api_getTask', tid)).task.status, 'Completed');
  // requester reopens all three for changes
  ok(call('', 'api_trackReopen', sub.trackToken, sub.requirementId, { reason: 'Use the new size from the group', dueDate: future(2) }));
  let d = ok(call(LEADER, 'api_getTask', tid));
  assert.strictEqual(d.task.status, 'Changes Requested');
  // designer sends a new version of one, uploads (not sent) a new version of another, the third is untouched
  const one = d.deliverables.find(x => x.title === 'One').deliverableId, two = d.deliverables.find(x => x.title === 'Two').deliverableId;
  const v2a = upload(A, { kind: 'version', taskId: tid, deliverableId: one }, 'one2.png', png(200)).versionId;
  ok(call(A, 'api_submitForApproval', tid, [v2a]));
  const v2b = upload(A, { kind: 'version', taskId: tid, deliverableId: two }, 'two2.png', png(200)).versionId;
  // only the leader can do it
  err(call(A, 'api_setTaskStatus', tid, 'Completed', { approveAll: true }), 'FORBIDDEN');
  const r = ok(call(LEADER, 'api_setTaskStatus', tid, 'Completed', { approveAll: true, reason: 'Checked in the group' }));
  assert.strictEqual(r.status, 'Completed');
  assert.strictEqual(r.approvedNow, 2);
  d = ok(call(LEADER, 'api_getTask', tid));
  assert.strictEqual(d.task.status, 'Completed');
  assert.ok(d.deliverables.every(x => x.status === 'Approved'), JSON.stringify(d.deliverables.map(x => x.status)));
  const vOf = id => d.deliverables.flatMap(x => x.versions).find(v => v.versionId === id);
  assert.strictEqual(vOf(v2a).status, 'Approved'); assert.strictEqual(vOf(v2b).status, 'Approved');
  assert.strictEqual(vOf(vs[2]).status, 'Approved', 'untouched creative keeps its approved file');
  // the requester got the final files email
  assert.ok(state.mail.some(m => m.to === 'cat@example.org' && /Google Drive link/.test(m.subject)));
  // the menu is gone once it's completed
  err(call(LEADER, 'api_setTaskStatus', tid, 'Completed', { approveAll: true }), 'INVALID_STATE');
  // a task with nothing uploaded can't be "fully approved"
  const sub2 = ok(call('', 'api_submitRequirement', { requesterName: 'E', department: 'Sales', brief: 'Empty', preferredDate: future(5), quantity: 1 }));
  const tid2 = ok(call(LEADER, 'api_listTasks', {})).find(x => x.requirementId === sub2.requirementId).taskId;
  ok(call(LEADER, 'api_assignTask', tid2, { assigneeEmail: A, dueDate: future(4), priority: 'High' }));
  err(call(LEADER, 'api_setTaskStatus', tid2, 'Completed', { approveAll: true }), 'VALIDATION');
});

scenario('Requester sees creatives in My requests: view any time, download approved ones', () => {
  state.currentUser = '';
  const sub = ok(call('', 'api_submitRequirement', { requesterName: 'Gallery', department: 'Sales', brief: 'Two posts', preferredDate: future(3), quantity: 2 }));
  const tid = ok(call(LEADER, 'api_listTasks', {})).find(x => x.requirementId === sub.requirementId).taskId;
  ok(call(LEADER, 'api_assignTask', tid, { assigneeEmail: A, dueDate: future(3), priority: 'High' }));
  const img1 = png(3000), img2 = png(2000);
  const v1 = upload(A, { kind: 'version', taskId: tid, title: 'Post one' }, 'one.png', img1);
  const v2 = upload(A, { kind: 'version', taskId: tid, title: 'Post two' }, 'two.png', img2);
  let mine = ok(call('', 'api_getMyRequests', [sub.trackToken])).requests[0];
  assert.deepStrictEqual(mine.creatives, [], 'unsubmitted drafts are not shown');
  ok(call(A, 'api_submitForApproval', tid, [v1.versionId, v2.versionId]));
  ok(call(LEADER, 'api_leaderDecision', v1.versionId, 'approved', ''));
  mine = ok(call('', 'api_getMyRequests', [sub.trackToken])).requests[0];
  const byTitle = Object.fromEntries(mine.creatives.map(c => [c.title, c]));
  assert.strictEqual(byTitle['Post one'].state, 'Approved');
  assert.strictEqual(byTitle['Post one'].canDownload, true);
  assert.strictEqual(byTitle['Post two'].state, 'Waiting for your review');
  assert.strictEqual(byTitle['Post two'].canDownload, false);
  const th = ok(call('', 'api_trackThumbs', [sub.trackToken], [v1.versionId, v2.versionId]));
  assert.ok(th[v1.versionId] && th[v2.versionId]);
  const orig = ok(call('', 'api_trackFile', [sub.trackToken], v1.versionId, 'original'));
  assert.ok(Buffer.compare(Buffer.from(orig.base64, 'base64'), img1) === 0 && /^Post_one_V1\.png$/.test(orig.fileName));
  assert.ok(ok(call('', 'api_trackFile', [sub.trackToken], v2.versionId, 'preview')).dataUrl);
  err(call('', 'api_trackFile', [sub.trackToken], v2.versionId, 'original'), 'FORBIDDEN');
  // someone else's link can't see it
  const other = ok(call('', 'api_submitRequirement', { requesterName: 'Other', department: 'Sales', brief: 'x', preferredDate: future(3) }));
  err(call('', 'api_trackFile', [other.trackToken], v1.versionId, 'preview'), 'NOT_FOUND');
  assert.strictEqual(ok(call('', 'api_trackThumbs', [other.trackToken], [v1.versionId]))[v1.versionId], null);
  // still there after the task is completed
  ok(call(LEADER, 'api_leaderDecision', v2.versionId, 'approved', ''));
  mine = ok(call('', 'api_getMyRequests', [sub.trackToken])).requests[0];
  assert.strictEqual(mine.status, 'Completed');
  assert.ok(mine.creatives.every(c => c.state === 'Approved' && c.canDownload));
  ok(call('', 'api_trackFile', [sub.trackToken], v2.versionId, 'original'));
  global.__galleryTask = { tid, sub, v1 };
});

scenario('Team leader can approve their own work', () => {
  const sub = ok(call(LEADER, 'api_submitRequirement', { requesterName: 'Lead', department: 'Sales', brief: 'Own job', preferredDate: future(2) }));
  const tid = ok(call(LEADER, 'api_listTasks', {})).find(x => x.requirementId === sub.requirementId).taskId;
  ok(call(LEADER, 'api_assignTask', tid, { assigneeEmail: LEADER, dueDate: future(2), priority: 'High' }));
  const v = upload(LEADER, { kind: 'version', taskId: tid, title: 'My own banner' }, 'own.png', png(1500));
  ok(call(LEADER, 'api_submitForApproval', tid, [v.versionId]));
  ok(call(LEADER, 'api_leaderDecision', v.versionId, 'approved', ''));
  assert.strictEqual(ok(call(LEADER, 'api_getTask', tid)).deliverables[0].status, 'Approved');
});

scenario('Rewards: leader gives badges and points; designers see their own; leaderboard', () => {
  err(call(A, 'api_giveReward', { userEmail: B, badge: 'star' }), 'FORBIDDEN');
  err(call(LEADER, 'api_giveReward', { userEmail: LEADER, badge: 'star' }), 'VALIDATION');
  err(call(LEADER, 'api_giveReward', { userEmail: A, badge: 'nope' }), 'VALIDATION');
  const before = state.mail.length;
  const r1 = ok(call(LEADER, 'api_giveReward', { userEmail: A, badge: 'star', reason: 'Lovely Diwali banner', taskId: global.__galleryTask.tid }));
  assert.strictEqual(r1.points, 50);
  ok(call(LEADER, 'api_giveReward', { userEmail: A, badge: 'speed', points: 15 }));
  ok(call(LEADER, 'api_giveReward', { userEmail: B, badge: 'team' }));
  assert.ok(ok(call(A, 'api_getNotifications')).items.some(n => /reward/i.test(n.title) && n.route === 'rewards'));
  assert.ok(state.mail.length > before, 'emailed');
  const a = ok(call(A, 'api_listRewards'));
  assert.strictEqual(a.me.breakdown.rewards, 65);
  assert.ok(a.me.total >= 65 && a.me.rank >= 1, 'total = work points + rewards');
  assert.ok(a.items.every(x => x.userEmail === A), 'designer sees only own rewards');
  assert.strictEqual(a.leaderboard[0].email, A);
  assert.strictEqual(ok(call(A, 'api_designerDashboard')).stats.points, a.me.total);
  const l = ok(call(LEADER, 'api_listRewards'));
  assert.strictEqual(l.items.length, 3);
  assert.ok(ok(call(LEADER, 'api_getTask', global.__galleryTask.tid)).activity.some(x => x.action === 'reward'));
  err(call(A, 'api_deleteReward', r1.rewardId), 'FORBIDDEN');
  ok(call(LEADER, 'api_deleteReward', r1.rewardId));
  assert.strictEqual(ok(call(A, 'api_listRewards')).me.breakdown.rewards, 15);
});

scenario('Leader deletes a task: gone everywhere, files to Drive trash', () => {
  const { tid, sub, v1 } = global.__galleryTask;
  err(call(A, 'api_deleteTask', tid), 'FORBIDDEN');
  const fileId = Object.values(state.files).find(f => f.name.includes('_V1_one.png')).id;
  const r = ok(call(LEADER, 'api_deleteTask', tid));
  assert.strictEqual(r.requirementDeleted, sub.requirementId);
  err(call(LEADER, 'api_getTask', tid), 'NOT_FOUND');
  err(call(A, 'api_getTask', tid), 'NOT_FOUND');
  assert.ok(!ok(call(LEADER, 'api_listTasks', {})).some(x => x.taskId === tid));
  assert.ok(!ok(call(LEADER, 'api_listApprovals', 'all')).some(x => x.taskId === tid));
  assert.ok(state.files[fileId].trashed, 'file in Drive trash');
  assert.deepStrictEqual(ok(call('', 'api_getMyRequests', [sub.trackToken])).requests, []);
  err(call('', 'api_trackFile', [sub.trackToken], v1.versionId, 'preview'));
  ok(call(LEADER, 'api_leaderDashboard'));
  ok(call(A, 'api_designerDashboard'));
  ok(call(LEADER, 'api_getReports', {}));
  // Divided requirement: deleting one part keeps the request and the other part
  const s2 = ok(call('', 'api_submitRequirement', { requesterName: 'Split', department: 'Sales', brief: 'Four', preferredDate: future(3), quantity: 4 }));
  const t2 = ok(call(LEADER, 'api_listTasks', {})).find(x => x.requirementId === s2.requirementId).taskId;
  ok(call(LEADER, 'api_divideTask', t2, { parts: [{ assigneeEmail: A, count: 2 }, { assigneeEmail: B, count: 2 }], dueDate: future(3), priority: 'Medium' }));
  const parts = ok(call(LEADER, 'api_listTasks', {})).filter(x => x.requirementId === s2.requirementId);
  assert.strictEqual(parts.length, 2);
  assert.strictEqual(ok(call(LEADER, 'api_getTask', parts[0].taskId)).siblings, 1);
  assert.strictEqual(ok(call(LEADER, 'api_deleteTask', parts[0].taskId)).requirementDeleted, '');
  assert.strictEqual(ok(call(LEADER, 'api_listTasks', {})).filter(x => x.requirementId === s2.requirementId).length, 1);
  assert.strictEqual(ok(call('', 'api_getMyRequests', [s2.trackToken])).requests.length, 1);
});

scenario('10 creatives divided 5 + 5: one request, combined progress, creatives counted per designer', () => {
  const rep0 = ok(call(LEADER, 'api_getReports', {}));
  const doneOf = (rep, e) => (rep.designers.find(d => d.email === e) || { creativesDone: 0 }).creativesDone;
  const s = ok(call('', 'api_submitRequirement', { requesterName: 'Ten', department: 'Sales', brief: 'Ten festive posts', preferredDate: future(4), quantity: 10 }));
  const t0 = ok(call(LEADER, 'api_listTasks', {})).find(x => x.requirementId === s.requirementId).taskId;
  ok(call(LEADER, 'api_divideTask', t0, { parts: [{ assigneeEmail: A, count: 5 }, { assigneeEmail: B, count: 5 }], dueDate: future(4), priority: 'High' }));
  const parts = ok(call(LEADER, 'api_listTasks', {})).filter(x => x.requirementId === s.requirementId);
  const ta = parts.find(x => x.assigneeEmail === A).taskId, tb = parts.find(x => x.assigneeEmail === B).taskId;
  const approve = (who, tid, n) => {
    const ids = [];
    for (let i = 0; i < n; i++) ids.push(upload(who, { kind: 'version', taskId: tid, title: 'Post ' + i }, 'p' + i + '.png', png(800)).versionId);
    ok(call(who, 'api_submitForApproval', tid, ids));
    ids.forEach(id => ok(call(LEADER, 'api_leaderDecision', id, 'approved', '')));
  };
  approve(A, ta, 5);
  approve(B, tb, 3);
  const asA = ok(call(A, 'api_getTask', ta)).requestParts;
  assert.strictEqual(asA.length, 2);
  assert.deepStrictEqual(asA.map(p => [p.mine, p.required, p.approved]).sort(), [[false, 5, 3], [true, 5, 5]]);
  const other = asA.find(p => !p.mine);
  assert.strictEqual(other.assigneeName, 'Another designer');
  assert.strictEqual(other.taskId, '', 'designer cannot open the other designer’s part');
  const asL = ok(call(LEADER, 'api_getTask', ta)).requestParts;
  assert.ok(asL.every(p => p.taskId && p.assigneeName !== 'Another designer'));
  const mine = ok(call('', 'api_getMyRequests', [s.trackToken])).requests[0];
  assert.strictEqual(mine.required, 10);
  assert.strictEqual(mine.approved, 8);
  assert.strictEqual(mine.status, 'In progress');
  const rep1 = ok(call(LEADER, 'api_getReports', {}));
  assert.strictEqual(doneOf(rep1, A) - doneOf(rep0, A), 5);
  assert.strictEqual(doneOf(rep1, B) - doneOf(rep0, B), 3);
  assert.strictEqual(rep1.summary.creativesDone - rep0.summary.creativesDone, 8);
  const csv = ok(call(LEADER, 'api_exportCsv', 'designers', {}));
  assert.ok(String(csv.csv || csv).includes('Creatives done'));
  approve(B, tb, 2);
  assert.strictEqual(ok(call('', 'api_getMyRequests', [s.trackToken])).requests[0].status, 'Completed');
});

scenario('Approve many in one go: leader (portal) and requester (My requests)', () => {
  const mk = (qty) => {
    const s = ok(call('', 'api_submitRequirement', { requesterName: 'Bulk', department: 'Sales', email: 'bulk@example.org', brief: 'Bulk ' + qty, preferredDate: future(3), quantity: qty }));
    const tid = ok(call(LEADER, 'api_listTasks', {})).find(x => x.requirementId === s.requirementId).taskId;
    ok(call(LEADER, 'api_assignTask', tid, { assigneeEmail: A, dueDate: future(3), priority: 'High' }));
    const ids = [];
    for (let i = 0; i < qty; i++) ids.push(upload(A, { kind: 'version', taskId: tid, title: 'B' + i }, 'b' + i + '.png', png(700)).versionId);
    ok(call(A, 'api_submitForApproval', tid, ids));
    return { s, tid, ids };
  };
  const x = mk(3), y = mk(2);
  ok(call(LEADER, 'api_leaderDecision', y.ids[0], 'approved', ''));        // already decided → skipped
  const notifBefore = ok(call(A, 'api_getNotifications')).items.length;
  err(call(A, 'api_leaderApproveMany', x.ids, ''), 'FORBIDDEN');
  err(call(LEADER, 'api_leaderApproveMany', [], ''), 'VALIDATION');
  const r = ok(call(LEADER, 'api_leaderApproveMany', x.ids.concat(y.ids), 'All good'));
  assert.strictEqual(r.approved, 4);
  assert.strictEqual(r.skipped.length, 1);
  assert.strictEqual(ok(call(LEADER, 'api_getTask', x.tid)).task.status, 'Completed');
  assert.strictEqual(ok(call(LEADER, 'api_getTask', y.tid)).task.status, 'Completed');
  const notifs = ok(call(A, 'api_getNotifications')).items.slice(0, ok(call(A, 'api_getNotifications')).items.length - notifBefore);
  assert.strictEqual(notifs.filter(n => /^Approved \d+ creative/.test(n.title)).length, 2, 'one summary per task, not one per creative');
  assert.ok(!notifs.some(n => /^Approved: /.test(n.title)), 'no per-creative notifications');
  assert.ok(notifs.some(n => /Approved 3 creatives/.test(n.title)));
  // requester approves all from My requests
  const z = mk(3);
  ok(call(LEADER, 'api_leaderDecision', z.ids[2], 'changes', 'Fix the logo please'));
  const other = ok(call('', 'api_submitRequirement', { requesterName: 'Other', department: 'Sales', brief: 'x', preferredDate: future(3) }));
  const bad = ok(call('', 'api_trackApproveMany', [other.trackToken], z.ids.slice(0, 2)));
  assert.strictEqual(bad.approved, 0, 'someone else cannot approve');
  const mine = ok(call('', 'api_getMyRequests', [z.s.trackToken])).requests.find(q => q.requirementId === z.s.requirementId);
  assert.strictEqual(mine.awaiting.length, 2);
  const rr = ok(call('', 'api_trackApproveMany', [z.s.trackToken], mine.awaiting.map(a => a.versionId)));
  assert.strictEqual(rr.approved, 2);
  const dec = ok(call(LEADER, 'api_getTask', z.tid)).deliverables.find(d => d.title === 'B0').versions[0].decisions[0];
  assert.strictEqual(dec.channel, 'public');
  assert.strictEqual(dec.reviewerName, 'Bulk');
  assert.strictEqual(ok(call('', 'api_getMyRequests', [z.s.trackToken])).requests.find(q => q.requirementId === z.s.requirementId).status, 'Being revised');
});

scenario('Approval / changes emails go only to the designer (leaders get a bell notification, no email)', () => {
  const sub = ok(call('', 'api_submitRequirement', { requesterName: 'Mail', department: 'Sales', email: 'mail@example.org', brief: 'Mail test', preferredDate: future(3), quantity: 2 }));
  const tid = ok(call(LEADER, 'api_listTasks', {})).find(x => x.requirementId === sub.requirementId).taskId;
  ok(call(LEADER, 'api_assignTask', tid, { assigneeEmail: A, dueDate: future(3), priority: 'High' }));
  const v1 = upload(A, { kind: 'version', taskId: tid, title: 'M1' }, 'm1.png', png(600)).versionId;
  const v2 = upload(A, { kind: 'version', taskId: tid, title: 'M2' }, 'm2.png', png(600)).versionId;
  ok(call(A, 'api_submitForApproval', tid, [v1, v2]));
  const reviewMails = (who) => state.mail.filter(m => m.to === who && /^\[[^\]]*\] (Approved|Changes requested|Completed)/.test(m.subject));
  const leaderBefore = reviewMails(LEADER).length, aBefore = reviewMails(A).length, n0 = ok(call(LEADER, 'api_getNotifications')).items.length;
  // requester asks for changes via their link, then approves the other one
  const toks = reviewTokensFromMail('Please review');
  ok(call('', 'api_submitReview', toks[toks.length - 1], { decision: 'changes', comment: 'Make the text bigger', reviewerName: 'Mail', reviewerEmail: 'mail@example.org' }));
  ok(call(LEADER, 'api_leaderDecision', v1, 'approved', ''));
  assert.strictEqual(reviewMails(LEADER).length, leaderBefore, 'no approval/changes emails to the leader');
  assert.strictEqual(reviewMails(A).length - aBefore, 2, 'designer gets both emails');
  assert.ok(state.mail.filter(m => m.to === 'mail@example.org' && /^\[[^\]]*\] (Approved|Changes requested)/.test(m.subject)).length === 0, 'requester not emailed about decisions');
  assert.ok(ok(call(LEADER, 'api_getNotifications')).items.some(n => /^Changes requested: M2/.test(n.title)), 'leader still sees it in the bell');
});

scenario('Requester decides one creative at a time from the gallery (approve / request changes)', () => {
  const s = ok(call('', 'api_submitRequirement', { requesterName: 'Gal', department: 'Sales', email: 'gal@example.org', brief: 'Gallery decide', preferredDate: future(3), quantity: 2 }));
  const tid = ok(call(LEADER, 'api_listTasks', {})).find(x => x.requirementId === s.requirementId).taskId;
  ok(call(LEADER, 'api_assignTask', tid, { assigneeEmail: A, dueDate: future(3), priority: 'High' }));
  const ids = [0, 1].map(i => upload(A, { kind: 'version', taskId: tid, title: 'G' + i }, 'g' + i + '.png', png(500)).versionId);
  ok(call(A, 'api_submitForApproval', tid, ids));
  const other = ok(call('', 'api_submitRequirement', { requesterName: 'X', department: 'Sales', brief: 'x', preferredDate: future(3) }));
  err(call('', 'api_trackDecide', [other.trackToken], ids[0], 'approved', ''), 'NOT_FOUND');
  err(call('', 'api_trackDecide', [s.trackToken], ids[1], 'changes', 'no'), 'VALIDATION');
  ok(call('', 'api_trackDecide', [s.trackToken], ids[0], 'approved', ''));
  ok(call('', 'api_trackDecide', [s.trackToken], ids[1], 'changes', 'Make the logo bigger'));
  err(call('', 'api_trackDecide', [s.trackToken], ids[0], 'approved', ''), 'ALREADY_DECIDED');
  const t = ok(call(A, 'api_getTask', tid));
  assert.strictEqual(t.task.status, 'Changes Requested');
  const fb = ok(call(LEADER, 'api_getTask', tid)).deliverables.find(d => d.title === 'G1').versions[0].decisions[0];
  assert.strictEqual(fb.comment, 'Make the logo bigger');
  assert.strictEqual(fb.reviewerName, 'Gal');
});

scenario('Shared review link: founder reviews many creatives without login (approve, changes, approve all)', () => {
  const sub = ok(call('', 'api_submitRequirement', { requesterName: 'Share', department: 'Sales', email: 'share@example.org', brief: 'Diwali Meta set', preferredDate: future(4), quantity: 5 }));
  const tid = ok(call(LEADER, 'api_listTasks', {})).find(x => x.requirementId === sub.requirementId).taskId;
  ok(call(LEADER, 'api_assignTask', tid, { assigneeEmail: A, dueDate: future(4), priority: 'High' }));
  const ids = [0, 1, 2, 3, 4].map(i => upload(A, { kind: 'version', taskId: tid, title: 'Meta ' + (i + 1) }, 'm' + i + '.png', png(600)).versionId);
  ok(call(A, 'api_submitForApproval', tid, ids.slice(0, 4)));        // #5 stays a draft
  err(call(A, 'api_createBatchLink', ids, 'x'), 'FORBIDDEN');
  const link = ok(call(LEADER, 'api_createBatchLink', ids, 'Diwali Meta creatives'));
  assert.strictEqual(link.count, 4); assert.strictEqual(link.skipped, 1);
  assert.match(link.url, /\?p=batch&t=[A-Za-z0-9_-]{40,}$/);
  const tok = /t=([A-Za-z0-9_-]+)/.exec(link.url)[1];
  state.currentUser = '';
  const b = ok(call('', 'api_getBatch', tok));
  assert.strictEqual(b.title, 'Diwali Meta creatives');
  assert.strictEqual(b.items.length, 4);
  assert.ok(b.items.every(x => x.state === 'open'));
  const json = JSON.stringify(b);
  assert.ok(!/asha|Asha/.test(json) && !json.includes('fileId') && !json.includes('drive.google'), 'no designer identity or Drive ids leak');
  const th = ok(call('', 'api_batchThumbs', tok, [ids[0], ids[4]]));
  assert.ok(th[ids[0]]); assert.strictEqual(th[ids[4]], null, 'creative outside the link is not served');
  assert.ok(ok(call('', 'api_batchFile', tok, ids[1], 'preview')).dataUrl);
  err(call('', 'api_batchFile', tok, ids[4], 'preview'), 'NOT_FOUND');
  err(call('', 'api_batchDecide', tok, ids[0], 'approved', '', { reviewerName: 'Asha', reviewerEmail: A }), 'FORBIDDEN');
  ok(call('', 'api_batchDecide', tok, ids[0], 'approved', '', { reviewerName: 'Gaurav' }));
  err(call('', 'api_batchDecide', tok, ids[0], 'approved', '', { reviewerName: 'Gaurav' }), 'ALREADY_DECIDED');
  err(call('', 'api_batchDecide', tok, ids[1], 'changes', 'no', { reviewerName: 'Gaurav' }), 'VALIDATION');
  ok(call('', 'api_batchDecide', tok, ids[1], 'changes', 'Price should be bigger', { reviewerName: 'Gaurav' }));
  const all = ok(call('', 'api_batchApproveAll', tok, ids, { reviewerName: 'Gaurav' }));
  assert.strictEqual(all.approved, 2);
  const after = ok(call('', 'api_getBatch', tok)).items;
  assert.deepStrictEqual(after.map(x => x.state), ['approved', 'changes', 'approved', 'approved']);
  assert.strictEqual(after[1].comment, 'Price should be bigger');
  const dec = ok(call(LEADER, 'api_getTask', tid)).deliverables.find(d => d.title === 'Meta 1').versions[0].decisions[0];
  assert.strictEqual(dec.reviewerName, 'Gaurav');
  assert.strictEqual(dec.channel, 'public');
  // withdraw + expiry
  const l2 = ok(call(LEADER, 'api_listBatchLinks'))[0];
  assert.strictEqual(l2.count, 4); assert.ok(l2.lastOpenedAt);
  ok(call(LEADER, 'api_revokeBatchLink', l2.batchId));
  err(call('', 'api_getBatch', tok), 'LINK_CLOSED');
  err(call('', 'api_getBatch', 'x'.repeat(43)), 'LINK_INVALID');
  // page renders and is not embeddable
  state.currentUser = '';
  const page = env.ctx.doGet({ parameter: { p: 'batch', t: tok } });
  assert.ok(page.html.includes('api_getBatch') && page.xframe !== env.ctx.HtmlService.XFrameOptionsMode.ALLOWALL);
});

scenario('Packaging: hold waiting on another department, they send NI table via link, approval closes it, reopen later', () => {
  state.currentUser = '';
  const sub = ok(call('', 'api_submitRequirement', { requesterName: 'Rahul', department: 'Quality', email: 'rahul@example.org', brief: 'Ghee 1L pack front + back', preferredDate: future(1), preferredTime: '18:00', quantity: 1 }));
  const tid = ok(call(LEADER, 'api_listTasks', {})).find(x => x.requirementId === sub.requirementId).taskId;
  ok(call(LEADER, 'api_assignTask', tid, { assigneeEmail: A, dueDate: future(1), dueTime: '18:00', priority: 'High' }));
  const v1 = upload(A, { kind: 'version', taskId: tid, title: 'Ghee 1L pack' }, 'pack.png', png(900)).versionId;
  ok(call(A, 'api_submitForApproval', tid, [v1]));
  // Designer puts it on hold: waiting for NI table + barcode from Quality
  err(call(B, 'api_holdTask', tid, { reason: 'Waiting for info', party: 'other' }), 'NOT_FOUND');
  err(call(A, 'api_holdTask', tid, { reason: '', party: 'other' }), 'VALIDATION');
  const mails0 = state.mail.length;
  ok(call(A, 'api_holdTask', tid, { reason: 'Waiting for NI table and barcode', party: 'other', dept: 'Quality' }));
  let t = ok(call(LEADER, 'api_getTask', tid));
  assert.strictEqual(t.task.status, 'On Hold');
  assert.deepStrictEqual([t.task.hold.party, t.task.hold.dept, t.task.hold.reason], ['other', 'Quality', 'Waiting for NI table and barcode']);
  assert.strictEqual(t.task.overdue, false);
  assert.ok(state.mail.slice(mails0).some(m => m.to === 'rahul@example.org' && /We need something from you/.test(m.subject)), 'requester told what is needed');
  const my = ok(call('', 'api_getMyRequests', [sub.trackToken])).requests[0];
  assert.strictEqual(my.status, 'Waiting for your input');
  assert.strictEqual(my.hold.reason, 'Waiting for NI table and barcode');
  assert.strictEqual(ok(call(LEADER, 'api_leaderDashboard')).kpis.onHoldOthers >= 1, true);
  // files still visible + review link still works while on hold
  const toks = reviewTokensFromMail('Please review');
  assert.strictEqual(ok(call('', 'api_getReview', toks[toks.length - 1])).state, 'open');
  // deadline passes while on hold → no overdue alert
  const raw = state.spreadsheets[state.props.SPREADSHEET_ID];
  env.ctx.DB_CACHE_ = {};
  const overdueBefore = state.mail.filter(m => /Overdue/.test(m.subject)).length;
  // Share the task with Quality; they view, download and send the NI table
  const share = ok(call(A, 'api_createTaskShare', tid, 'Quality team'));
  const stok = /t=([A-Za-z0-9_-]+)/.exec(share.url)[1];
  state.currentUser = '';
  const sh = ok(call('', 'api_getShare', stok));
  assert.strictEqual(sh.hold.reason, 'Waiting for NI table and barcode');
  assert.strictEqual(sh.creatives.length, 1);
  assert.ok(!JSON.stringify(sh).includes(A) && !JSON.stringify(sh).includes('fileId'), 'no designer email / Drive ids');
  assert.ok(ok(call('', 'api_shareFile', stok, 'version', v1, 'original')).base64);
  const ni = Buffer.from('%PDF-1.4 NI table'); 
  const st = ok(call('', 'api_startUpload', { kind: 'share', share: stok, fileName: 'NI-table.pdf', size: ni.length, uploaderName: 'Rahul' }));
  ok(call('', 'api_uploadChunk', st.uploadId, 0, ni.toString('base64')));
  err(call('', 'api_shareMessage', stok, { name: '', message: 'x' }), 'VALIDATION');
  ok(call('', 'api_shareMessage', stok, { name: 'Rahul', dept: 'Quality', message: 'NI table attached, barcode 8901234567890', files: 1 }));
  t = ok(call(LEADER, 'api_getTask', tid));
  assert.ok(t.attachments.some(a => a.fileName === 'NI-table.pdf'), 'file lands on the task');
  assert.ok(t.activity.some(a => a.action === 'shared_info' && /barcode 8901234567890/.test(a.note) && a.actor === 'Rahul (Quality)'));
  assert.ok(ok(call(A, 'api_getNotifications')).items.some(n => /Details received/.test(n.title)));
  assert.ok(ok(call('', 'api_getShare', stok)).files.some(f => f.title === 'NI-table.pdf' && f.from === 'Rahul'));
  // designer uploads the final pack while still on hold; approval closes the task
  const v2 = upload(A, { kind: 'version', taskId: tid, deliverableId: t.deliverables[0].deliverableId, note: 'with NI + barcode' }, 'pack2.png', png(900)).versionId;
  ok(call(A, 'api_submitForApproval', tid, [v2]));
  assert.strictEqual(ok(call(LEADER, 'api_getTask', tid)).task.status, 'On Hold', 'stays on hold until approved');
  ok(call(LEADER, 'api_leaderDecision', v2, 'approved', ''));
  t = ok(call(LEADER, 'api_getTask', tid));
  assert.strictEqual(t.task.status, 'Completed', 'approval ends the hold and completes the task');
  assert.ok(t.task.heldDays >= 0);
  assert.ok(t.activity.some(a => a.action === 'resume'));
  // requester asks for a change later → leader reopens; final version stays until new approval
  const ask = ok(call('', 'api_trackAskChanges', [sub.trackToken], sub.requirementId, 'Please change the MRP to Rs 899'));
  assert.ok(/Sent/.test(ask.message));
  assert.ok(ok(call(LEADER, 'api_getNotifications')).items.some(n => /Changes asked/.test(n.title)));
  err(call(LEADER, 'api_reopenTask', tid, { reason: 'MRP change', dueDate: '2020-01-01' }), 'VALIDATION');
  ok(call(LEADER, 'api_reopenTask', tid, { reason: 'Change MRP to Rs 899', dueDate: future(2), dueTime: '12:00' }));
  t = ok(call(A, 'api_getTask', tid));
  assert.strictEqual(t.task.status, 'Changes Requested');
  assert.strictEqual(t.task.reopenCount, 1);
  assert.strictEqual(t.deliverables[0].approvedVersionId, v2, 'final version kept');
  const fin = ok(call('', 'api_getMyRequests', [sub.trackToken])).requests[0].creatives[0];
  assert.ok(fin.isFinal && fin.canDownload, 'requester can still download the final while it is reopened');
  const v3 = upload(A, { kind: 'version', taskId: tid, deliverableId: t.deliverables[0].deliverableId }, 'pack3.png', png(900)).versionId;
  ok(call(A, 'api_submitForApproval', tid, [v3]));
  ok(call(LEADER, 'api_leaderDecision', v3, 'approved', ''));
  t = ok(call(LEADER, 'api_getTask', tid));
  assert.strictEqual(t.task.status, 'Completed');
  assert.strictEqual(t.deliverables[0].approvedVersionId, v3, 'new final version');
  // share link withdrawal
  const shares = ok(call(LEADER, 'api_listTaskShares', tid));
  ok(call(LEADER, 'api_revokeTaskShare', shares[0].shareId));
  err(call('', 'api_getShare', stok), 'LINK_CLOSED');
});

scenario('Hold: deadline is paused and moved out on resume (not counted against the team)', () => {
  const sub = ok(call('', 'api_submitRequirement', { requesterName: 'P', department: 'Sales', brief: 'Hold timing', preferredDate: future(2), quantity: 1 }));
  const tid = ok(call(LEADER, 'api_listTasks', {})).find(x => x.requirementId === sub.requirementId).taskId;
  ok(call(LEADER, 'api_assignTask', tid, { assigneeEmail: A, dueDate: future(2), priority: 'High' }));
  ok(call(LEADER, 'api_holdTask', tid, { reason: 'Waiting for barcode', party: 'requester' }));
  // pretend it was on hold for 3 days
  const raw = env.ctx.dbGet_('Tasks', tid);
  env.ctx.withLock_(() => env.ctx.dbUpdate_('Tasks', tid, { holdSince: new Date(Date.now() - 3 * 864e5).toISOString() }));
  env.ctx.DB_CACHE_ = {};
  ok(call(LEADER, 'api_resumeTask', tid, {}));
  const t = ok(call(LEADER, 'api_getTask', tid)).task;
  assert.strictEqual(t.dueDate, future(5), 'deadline moved out by the 3 days on hold');
  assert.ok(t.heldDays >= 2.9);
  assert.strictEqual(t.hold, null);
  // internal hold: no automatic extension
  ok(call(LEADER, 'api_holdTask', tid, { reason: 'Designer on leave', party: 'internal' }));
  env.ctx.withLock_(() => env.ctx.dbUpdate_('Tasks', tid, { holdSince: new Date(Date.now() - 864e5).toISOString() }));
  env.ctx.DB_CACHE_ = {};
  ok(call(A, 'api_resumeTask', tid, {}));
  assert.strictEqual(ok(call(LEADER, 'api_getTask', tid)).task.dueDate, future(5));
  // status menu "On Hold" needs a reason
  err(call(LEADER, 'api_setTaskStatus', tid, 'On Hold', {}), 'VALIDATION');
});

scenario('Sale request divided by category → one shared Drive folder with sub-folders; reject; zip; direct task; points', () => {
  state.currentUser = '';
  const sub = ok(call('', 'api_submitRequirement', { requesterName: 'ABC', department: 'Sales', email: 'abc@example.org', brief: 'Sale: 2 meta + 1 banner', preferredDate: future(4), quantity: 3 }));
  const t0 = ok(call(LEADER, 'api_listTasks', {})).find(x => x.requirementId === sub.requirementId).taskId;
  ok(call(LEADER, 'api_divideTask', t0, { parts: [{ assigneeEmail: A, count: 2, category: 'Meta ads' }, { assigneeEmail: B, count: 1, category: 'Website banners' }], dueDate: future(4), priority: 'High' }));
  const parts = ok(call(LEADER, 'api_listTasks', {})).filter(x => x.requirementId === sub.requirementId);
  const ta = parts.find(x => x.assigneeEmail === A), tb = parts.find(x => x.assigneeEmail === B);
  assert.ok(/Meta ads/.test(ta.title) && ta.creativeType === 'Meta ads');
  const m1 = upload(A, { kind: 'version', taskId: ta.taskId, title: 'Meta 1' }, 'meta1.png', png(700)).versionId;
  const m2 = upload(A, { kind: 'version', taskId: ta.taskId, title: 'Meta 2' }, 'meta2.png', png(700)).versionId;
  const b1 = upload(B, { kind: 'version', taskId: tb.taskId, title: 'Home banner' }, 'home.png', png(700)).versionId;
  ok(call(A, 'api_submitForApproval', ta.taskId, [m1, m2]));
  ok(call(B, 'api_submitForApproval', tb.taskId, [b1]));
  // reject
  err(call(LEADER, 'api_leaderDecision', m2, 'rejected', ''), 'VALIDATION');
  ok(call(LEADER, 'api_leaderDecision', m2, 'rejected', 'Off-brand colours, not usable'));
  let t = ok(call(A, 'api_getTask', ta.taskId));
  assert.strictEqual(t.deliverables.find(d => d.title === 'Meta 2').status, 'Rejected');
  assert.ok(state.mail.some(m => m.to === A && /Rejected: Meta 2/.test(m.subject)));
  ok(call(LEADER, 'api_leaderDecision', m1, 'approved', ''));
  ok(call(LEADER, 'api_leaderDecision', b1, 'approved', ''));
  t = ok(call(A, 'api_getTask', ta.taskId));
  assert.notStrictEqual(t.task.status, 'Completed', 'a rejected creative does not count: 1 of 2 approved');
  const m3 = upload(A, { kind: 'version', taskId: ta.taskId, title: 'Meta 3' }, 'meta3.png', png(700)).versionId;
  ok(call(A, 'api_submitForApproval', ta.taskId, [m3]));
  ok(call(LEADER, 'api_leaderDecision', m3, 'approved', ''));
  assert.strictEqual(ok(call(A, 'api_getTask', ta.taskId)).task.status, 'Completed');
  // one folder for the whole request, sub-folders per category
  err(call(A, 'api_finalFolder', sub.requirementId, true), 'FORBIDDEN');
  state.blockPublicSharing = true;
  err(call(LEADER, 'api_finalFolder', sub.requirementId, true), 'DRIVE_SHARING');
  state.blockPublicSharing = false;
  const f = ok(call(LEADER, 'api_finalFolder', ta.taskId, true));
  assert.strictEqual(f.shared, true); assert.strictEqual(f.total, 3);
  assert.deepStrictEqual(f.categories, [{ name: 'Meta ads', count: 2 }, { name: 'Website banners', count: 1 }]);
  const reqRow = env.ctx.dbGet_('Requirements', sub.requirementId);
  const root = state.folders[reqRow.finalFolderId];
  assert.strictEqual(root.sharing, 'ANYONE_WITH_LINK');
  const kids = Object.values(state.folders).filter(x => x.parent === root.id).map(x => x.name).sort();
  assert.deepStrictEqual(kids, ['Meta ads', 'Website banners']);
  const inMeta = Object.values(state.files).filter(x => state.folders[x.parent] && state.folders[x.parent].name === 'Meta ads' && state.folders[x.parent].parent === root.id).map(x => x.name).sort();
  assert.deepStrictEqual(inMeta, ['Meta 1 V1.png', 'Meta 3 V1.png'], 'rejected creative not in the folder');
  assert.ok(ok(call('', 'api_getMyRequests', [sub.trackToken])).requests[0].finalFolderUrl.includes(root.id), 'requester sees the Drive link');
  // zip
  const z = ok(call(LEADER, 'api_downloadApprovedZip', sub.requirementId));
  assert.strictEqual(z.count, 3);
  assert.deepStrictEqual(Array.from(state.lastZip).sort(), ['Meta ads/Meta 1 V1.png', 'Meta ads/Meta 3 V1.png', 'Website banners/Home banner V1.png']);
  ok(call(LEADER, 'api_unshareFinalFolder', sub.requirementId));
  assert.strictEqual(root.sharing, 'PRIVATE');
  // reports: rejections
  const rep = ok(call(LEADER, 'api_getReports', {}));
  assert.ok(rep.designers.find(d => d.email === A).creativesRejected >= 1);
  assert.ok(rep.summary.creativesRejected >= 1);
  // direct task from the leader
  err(call(A, 'api_createDirectTask', { title: 'x', assigneeEmail: B, dueDate: future(1) }), 'FORBIDDEN');
  const dt = ok(call(LEADER, 'api_createDirectTask', { title: 'Instagram story for Monday', brief: 'Use the new ghee jar shot', assigneeEmail: B, dueDate: future(2), dueTime: '11:00', quantity: 2, category: 'Social media posts' }));
  const dtt = ok(call(B, 'api_getTask', dt.taskId));
  assert.strictEqual(dtt.task.status, 'Assigned');
  assert.strictEqual(dtt.task.creativeType, 'Social media posts');
  assert.ok(ok(call(B, 'api_getNotifications')).items.some(n => /New task: Instagram story/.test(n.title)));
});

scenario('Designations and automatic points: approved creatives, first-time and on-time bonuses, rewards, rank', () => {
  ok(call(LEADER, 'api_saveUser', { email: A, name: 'Asha Verma', role: 'designer', designation: 'Senior Graphic Designer' }));
  ok(call(LEADER, 'api_saveUser', { email: B, name: 'Bilal', role: 'designer', designation: 'Intern' }));
  assert.strictEqual(ok(call(LEADER, 'api_listTeam')).users.find(u => u.email === A).designation, 'Senior Graphic Designer');
  ok(call(LEADER, 'api_saveSettings', { pointsOnTime: 20, pointsFirstTime: 5, pointsRejected: 3 }));
  const before = ok(call(A, 'api_listRewards')).me;
  const sub = ok(call('', 'api_submitRequirement', { requesterName: 'Pts', department: 'Sales', brief: 'points', preferredDate: future(3), quantity: 1 }));
  const tid = ok(call(LEADER, 'api_listTasks', {})).find(x => x.requirementId === sub.requirementId).taskId;
  ok(call(LEADER, 'api_assignTask', tid, { assigneeEmail: A, dueDate: future(3), priority: 'High' }));
  const v = upload(A, { kind: 'version', taskId: tid, title: 'Pts 1' }, 'p.png', png(500)).versionId;
  ok(call(A, 'api_submitForApproval', tid, [v]));
  ok(call(LEADER, 'api_leaderDecision', v, 'approved', ''));
  const after = ok(call(A, 'api_listRewards'));
  assert.strictEqual(after.me.total - before.total, 12 + 5 + 20, 'senior: 12 per creative + 5 first-time + 20 on-time');
  assert.strictEqual(after.me.designation, 'Senior Graphic Designer');
  const bRow = after.leaderboard.find(x => x.email === B);
  assert.ok(after.leaderboard.every((x, i) => x.rank === i + 1), 'ranked');
  assert.ok(after.me.rank >= 1 && after.me.of === after.leaderboard.length);
  assert.ok('designation' in bRow);
  assert.ok(after.me.breakdown.rejectedPts >= 3, 'rejection penalty applied');
  const rep = ok(call(LEADER, 'api_getReports', {}));
  assert.ok(typeof rep.designers.find(d => d.email === A).points === 'number');
  err(call(LEADER, 'api_saveSettings', { designations: [] }), 'VALIDATION');
  ok(call(LEADER, 'api_saveSettings', { designations: [{ name: 'Intern', points: 4 }, { name: 'Senior Graphic Designer', points: 15 }] }));
  ok(call(LEADER, 'api_saveSettings', { pointsRejected: 0 }));
});

scenario('Completed requests list (with Drive link state) and points & rewards report', () => {
  err(call(A, 'api_listCompletedRequests', {}), 'FORBIDDEN');
  const list = ok(call(LEADER, 'api_listCompletedRequests', {}));
  assert.ok(list.rows.length >= 1);
  const sale = list.rows.find(x => x.title === 'Sale: 2 meta + 1 banner');
  assert.ok(sale, 'divided sale request appears once all its parts are complete');
  assert.strictEqual(sale.tasks, 2);
  assert.strictEqual(sale.approved, 3); assert.strictEqual(sale.rejected, 1);
  assert.deepStrictEqual(JSON.parse(JSON.stringify(sale.categories)), [{ name: 'Meta ads', count: 2 }, { name: 'Website banners', count: 1 }]);
  assert.strictEqual(sale.hasFolder, true);
  assert.ok(list.rows.every((x, i, a) => i === 0 || a[i - 1].completedAt >= x.completedAt), 'newest first');
  assert.strictEqual(ok(call(LEADER, 'api_listCompletedRequests', { q: 'sale: 2 meta' })).rows.length, 1);
  assert.strictEqual(ok(call(LEADER, 'api_listCompletedRequests', { from: future(30) })).rows.length, 0);
  // reward / points report
  const rep = ok(call(LEADER, 'api_getReports', {}));
  const a = rep.points.people.find(x => x.email === A);
  assert.ok(a.period > 0 && a.creatives.n > 0 && a.rank >= 1);
  assert.ok(rep.points.given.length >= 1 && rep.points.rewardPoints > 0);
  assert.ok(rep.points.badges.length >= 1);
  const csv1 = ok(call(LEADER, 'api_exportCsv', 'points', {}));
  assert.ok(csv1.csv.includes('Reward points') && csv1.csv.includes('Asha'));
  const csv2 = ok(call(LEADER, 'api_exportCsv', 'rewards', {}));
  assert.ok(csv2.csv.includes('Given at'));
});

scenario('Campaign: Diwali sale — department request + leader tasks + listing images split → one Drive folder', () => {
  err(call(A, 'api_saveCampaign', { name: 'Diwali Sale' }), 'FORBIDDEN');
  const c = ok(call(LEADER, 'api_saveCampaign', { name: 'Diwali Sale 2026' }));
  err(call(LEADER, 'api_saveCampaign', { name: 'diwali sale 2026' }), 'VALIDATION');
  // the form offers active campaigns; a department picks it
  state.currentUser = '';
  const cfg = ok(call('', 'api_getFormConfig'));
  assert.ok(cfg.campaigns.some(x => x.campaignId === c.campaignId));
  const abc = ok(call('', 'api_submitRequirement', { requesterName: 'ABC', department: 'Sales', email: 'abc2@example.org', brief: 'Diwali: 2 Meta', preferredDate: future(5), quantity: 2, campaignId: c.campaignId }));
  const tAbc = ok(call(LEADER, 'api_listTasks', {})).find(x => x.requirementId === abc.requirementId).taskId;
  ok(call(LEADER, 'api_assignTask', tAbc, { assigneeEmail: A, dueDate: future(5), priority: 'High' }));
  ok(call(LEADER, 'api_updateTask', tAbc, { creativeType: 'Meta ads' }));
  // leader adds more Meta creatives to the same campaign, and listing images split across two designers
  const meta2 = ok(call(LEADER, 'api_createDirectTask', { title: 'Diwali — extra Meta', assigneeEmail: B, dueDate: future(4), quantity: 1, category: 'Meta ads', campaignId: c.campaignId }));
  const listA = ok(call(LEADER, 'api_createDirectTask', { title: 'Listing images — ghee', assigneeEmail: A, dueDate: future(4), quantity: 1, category: 'Listing images', campaignId: c.campaignId }));
  const listB = ok(call(LEADER, 'api_createDirectTask', { title: 'Listing images — honey', assigneeEmail: B, dueDate: future(4), quantity: 1, category: 'Listing images', requirementId: listA.requirementId }));
  assert.strictEqual(listB.requirementId, listA.requirementId, 'added to the existing request');
  const done = (who, tid, title) => { const v = upload(who, { kind: 'version', taskId: tid, title }, title.replace(/\W+/g, '') + '.png', png(500)).versionId; ok(call(who, 'api_submitForApproval', tid, [v])); ok(call(LEADER, 'api_leaderDecision', v, 'approved', '')); };
  done(A, tAbc, 'ABC Meta 1'); done(A, tAbc, 'ABC Meta 2');
  done(B, meta2.taskId, 'Extra Meta 1');
  done(A, listA.taskId, 'Ghee listing'); done(B, listB.taskId, 'Honey listing');
  // one folder for the whole campaign
  const f = ok(call(LEADER, 'api_finalFolder', c.campaignId, true));
  assert.strictEqual(f.kind, 'campaign'); assert.strictEqual(f.total, 5); assert.strictEqual(f.requests, 3);
  assert.deepStrictEqual(JSON.parse(JSON.stringify(f.categories)), [{ name: 'Listing images', count: 2 }, { name: 'Meta ads', count: 3 }]);
  const camp = env.ctx.dbGet_('Campaigns', c.campaignId);
  const root = state.folders[camp.folderId];
  assert.strictEqual(root.name, 'Diwali Sale 2026'); assert.strictEqual(root.sharing, 'ANYONE_WITH_LINK');
  const names = folder => Object.values(state.files).filter(x => x.parent === Object.values(state.folders).find(y => y.parent === root.id && y.name === folder).id).map(x => x.name).sort();
  assert.deepStrictEqual(names('Listing images'), ['Ghee listing V1.png', 'Honey listing V1.png']);
  assert.deepStrictEqual(names('Meta ads'), ['ABC Meta 1 V1.png', 'ABC Meta 2 V1.png', 'Extra Meta 1 V1.png']);
  // the same link from any request / task in the campaign, and for the department's requester
  assert.strictEqual(ok(call(LEADER, 'api_finalFolder', tAbc, false)).url, f.url);
  assert.strictEqual(ok(call('', 'api_getMyRequests', [abc.trackToken])).requests[0].finalFolderUrl, f.url);
  // campaign page + list
  const g = ok(call(LEADER, 'api_getCampaign', c.campaignId));
  assert.strictEqual(g.requestList.length, 3); assert.strictEqual(g.taskList.length, 4); assert.strictEqual(g.approved, 5);
  assert.ok(ok(call(LEADER, 'api_listCampaigns')).some(x => x.campaignId === c.campaignId && x.approved === 5));
  // zip of the campaign
  const z = ok(call(LEADER, 'api_downloadApprovedZip', c.campaignId));
  assert.strictEqual(z.count, 5); assert.ok(/Diwali Sale 2026/.test(z.fileName));
  // an older request moved into the campaign brings its approved files along
  const other = g.addable.find(x => x.title === 'Sale: 2 meta + 1 banner');
  ok(call(LEADER, 'api_setRequestCampaign', other.requirementId, c.campaignId));
  const f2 = ok(call(LEADER, 'api_finalFolder', c.campaignId, false));
  assert.strictEqual(f2.total, 8);
  assert.ok(f2.categories.some(x => x.name === 'Website banners'));
  ok(call(LEADER, 'api_setRequestCampaign', other.requirementId, ''));
  assert.strictEqual(ok(call(LEADER, 'api_finalFolder', c.campaignId, false)).total, 5, 'moved back out');
  // rename keeps the folder
  ok(call(LEADER, 'api_saveCampaign', { campaignId: c.campaignId, name: 'Diwali Mega Sale' }));
  assert.strictEqual(state.folders[camp.folderId].name, 'Diwali Mega Sale');
});

scenario('Themes: preset + custom accent applied to every page; validated', () => {
  err(call(LEADER, 'api_saveSettings', { theme: 'neon' }), 'VALIDATION');
  err(call(LEADER, 'api_saveSettings', { accentColor: 'red' }), 'VALIDATION');
  assert.strictEqual(env.ctx.themeCss_(), '', 'default look adds nothing');
  ok(call(LEADER, 'api_saveSettings', { theme: 'ocean' }));
  env.ctx.SETTINGS_MEMO_ = null;
  assert.ok(env.ctx.themeCss_().includes('--accent:#1f6fb2'));
  ok(call(LEADER, 'api_saveSettings', { theme: 'midnight', accentColor: '#22aa88' }));
  env.ctx.SETTINGS_MEMO_ = null;
  const css = env.ctx.themeCss_();
  assert.ok(css.includes('--bg:#131519') && css.includes('--accent:#22aa88'));
  state.currentUser = '';
  ['', 'review', 'batch', 'share'].forEach(p => { const html = env.ctx.doGet({ parameter: p ? { p } : {} }).html; assert.ok(html.includes('id="theme"'), 'theme on ' + (p || 'form')); });
  assert.strictEqual(ok(call(LEADER, 'api_listThemes')).length, 7);
  ok(call(LEADER, 'api_saveSettings', { theme: 'rosier', accentColor: '' }));
  env.ctx.SETTINGS_MEMO_ = null;
});

scenario('Diwali: Performance + Sales both in the campaign, leader picks folders (20% off / 30% off), everyone sees all creatives', () => {
  const c = ok(call(LEADER, 'api_saveCampaign', { name: 'Diwali Festival' }));
  state.currentUser = '';
  const pm = ok(call('', 'api_submitRequirement', { requesterName: 'Perf', department: 'Performance Marketing', email: 'perf@example.org', brief: '20% off Meta', preferredDate: future(5), quantity: 2, campaignId: c.campaignId }));
  const sl = ok(call('', 'api_submitRequirement', { requesterName: 'Sal', department: 'Sales', email: 'sales@example.org', brief: 'Banners', preferredDate: future(5), quantity: 1, campaignId: c.campaignId }));
  const tPm = ok(call(LEADER, 'api_listTasks', {})).find(x => x.requirementId === pm.requirementId).taskId;
  const tSl = ok(call(LEADER, 'api_listTasks', {})).find(x => x.requirementId === sl.requirementId).taskId;
  // leader decides where each task's creatives go
  ok(call(LEADER, 'api_assignTask', tPm, { assigneeEmail: A, dueDate: future(5), priority: 'High', folderPath: '20% off / Meta ads' }));
  ok(call(LEADER, 'api_assignTask', tSl, { assigneeEmail: B, dueDate: future(5), priority: 'High', folderPath: 'Website banners' }));
  const g = ok(call(LEADER, 'api_getTask', tPm));
  assert.strictEqual(g.task.folderPath, '20% off/Meta ads'); assert.strictEqual(g.folderRoot, 'Diwali Festival');
  assert.ok(g.folderOptions.includes('20% off/Meta ads') && g.folderOptions.includes('Website banners') && g.folderOptions.includes('Listing images'));
  const done = (who, tid, title) => { const v = upload(who, { kind: 'version', taskId: tid, title }, 'f.png', png(400)).versionId; ok(call(who, 'api_submitForApproval', tid, [v])); ok(call(LEADER, 'api_leaderDecision', v, 'approved', '')); return v; };
  done(A, tPm, 'PM 20 a'); done(A, tPm, 'PM 20 b'); done(B, tSl, 'Home banner');
  assert.strictEqual(ok(call(LEADER, 'api_getTask', tPm)).task.status, 'Completed');
  // later: 30% off — leader adds 1 more creative into the SAME (completed) request, own folder
  const more = ok(call(LEADER, 'api_createDirectTask', { title: '30% off Meta', assigneeEmail: A, dueDate: future(3), quantity: 1, requirementId: pm.requirementId, folderPath: '30% off/Meta ads' }));
  done(A, more.taskId, 'PM 30 a');
  const f = ok(call(LEADER, 'api_finalFolder', c.campaignId, false));
  assert.deepStrictEqual(JSON.parse(JSON.stringify(f.categories)), [{ name: '20% off/Meta ads', count: 2 }, { name: '30% off/Meta ads', count: 1 }, { name: 'Website banners', count: 1 }]);
  const root = state.folders[env.ctx.dbGet_('Campaigns', c.campaignId).folderId];
  const kid = (parent, name) => Object.values(state.folders).find(x => x.parent === parent.id && x.name === name);
  const meta30 = kid(kid(root, '30% off'), 'Meta ads');
  assert.ok(Object.values(state.files).some(x => x.parent === meta30.id && x.name === 'PM 30 a V1.png'), 'nested folder Diwali Festival / 30% off / Meta ads');
  // both requesters see ALL creatives of the campaign (theirs + the other department's + team's own)
  const my = ok(call('', 'api_getMyRequests', [pm.trackToken])).requests.find(r => r.requirementId === pm.requirementId);
  assert.strictEqual(my.campaign.name, 'Diwali Festival'); assert.strictEqual(my.campaign.approved, 4);
  const all = ok(call('', 'api_trackCampaign', [sl.trackToken], c.campaignId));
  assert.strictEqual(all.items.length, 4);
  assert.deepStrictEqual(all.items.filter(x => x.mine).map(x => x.title), ['Home banner']);
  const pmItem = all.items.find(x => x.title === 'PM 30 a');
  assert.ok(ok(call('', 'api_trackCampaignFile', [sl.trackToken], c.campaignId, pmItem.versionId, 'preview')).dataUrl);
  assert.ok(ok(call('', 'api_trackCampaignFile', [sl.trackToken], c.campaignId, pmItem.versionId, 'original')).base64);
  assert.ok(ok(call('', 'api_trackCampaignThumbs', [sl.trackToken], c.campaignId, [pmItem.versionId]))[pmItem.versionId]);
  const outsider = ok(call('', 'api_submitRequirement', { requesterName: 'X', department: 'HR', brief: 'x', preferredDate: future(3) }));
  err(call('', 'api_trackCampaign', [outsider.trackToken], c.campaignId), 'NOT_FOUND');
  err(call('', 'api_trackCampaignFile', [outsider.trackToken], c.campaignId, pmItem.versionId, 'preview'), 'NOT_FOUND');
  // moving a task's folder moves its approved files
  ok(call(LEADER, 'api_updateTask', tSl, { folderPath: 'Banners/Homepage' }));
  const f2 = ok(call(LEADER, 'api_finalFolder', c.campaignId, false));
  assert.ok(f2.categories.some(x => x.name === 'Banners/Homepage' && x.count === 1));
  assert.ok(!f2.categories.some(x => x.name === 'Website banners'));
  // requester types a new sale name → leader turns it into a campaign in one click
  const nw = ok(call('', 'api_submitRequirement', { requesterName: 'Ops', department: 'Ops', brief: 'Republic day', preferredDate: future(6), campaign: 'Republic Day Sale' }));
  const tNw = ok(call(LEADER, 'api_listTasks', {})).find(x => x.requirementId === nw.requirementId).taskId;
  assert.strictEqual(ok(call(LEADER, 'api_getTask', tNw)).suggestedCampaign, 'Republic Day Sale');
  const made = ok(call(LEADER, 'api_campaignFromSuggestion', tNw));
  assert.strictEqual(made.name, 'Republic Day Sale');
  assert.strictEqual(ok(call(LEADER, 'api_getTask', tNw)).campaign.name, 'Republic Day Sale');
  assert.strictEqual(ok(call(LEADER, 'api_folderOptions', c.campaignId)).root, 'Diwali Festival');
});

scenario('Task bonus points: leader sets extra points when assigning; paid when the task is completed', () => {
  const sub = ok(call('', 'api_submitRequirement', { requesterName: 'Big', department: 'Brand', brief: 'Brand film storyboard', preferredDate: future(6), quantity: 1 }));
  const tid = ok(call(LEADER, 'api_listTasks', {})).find(x => x.requirementId === sub.requirementId).taskId;
  err(call(LEADER, 'api_assignTask', tid, { assigneeEmail: B, dueDate: future(6), priority: 'High', bonusPoints: 5000 }), 'VALIDATION');
  ok(call(LEADER, 'api_assignTask', tid, { assigneeEmail: B, dueDate: future(6), priority: 'High', bonusPoints: 50 }));
  assert.strictEqual(ok(call(B, 'api_getTask', tid)).task.bonusPoints, '50');
  assert.ok(ok(call(B, 'api_getNotifications')).items.some(n => /\+50 points when this task is completed/.test(n.body)));
  const before = ok(call(B, 'api_listRewards')).me;
  // not paid before completion
  const v = upload(B, { kind: 'version', taskId: tid, title: 'Storyboard' }, 's.png', png(400)).versionId;
  ok(call(B, 'api_submitForApproval', tid, [v]));
  assert.strictEqual(ok(call(B, 'api_listRewards')).me.breakdown.bonus, before.breakdown.bonus);
  ok(call(LEADER, 'api_updateTask', tid, { bonusPoints: 80 }));   // leader raises it before completion
  ok(call(LEADER, 'api_leaderDecision', v, 'approved', ''));
  const after = ok(call(B, 'api_listRewards')).me;
  assert.strictEqual(after.breakdown.bonus - before.breakdown.bonus, 80);
  assert.strictEqual(after.breakdown.bonusCount - before.breakdown.bonusCount, 1);
  const rep = ok(call(LEADER, 'api_getReports', {}));
  assert.ok(rep.points.people.find(x => x.email === B).bonus.pts >= 80);
  assert.ok(ok(call(LEADER, 'api_exportCsv', 'points', {})).csv.includes('Bonus points'));
  // per-designer bonus when dividing, and on a direct task
  const s2 = ok(call('', 'api_submitRequirement', { requesterName: 'Two', department: 'Brand', brief: 'Two parts', preferredDate: future(6), quantity: 2 }));
  const t2 = ok(call(LEADER, 'api_listTasks', {})).find(x => x.requirementId === s2.requirementId).taskId;
  ok(call(LEADER, 'api_divideTask', t2, { parts: [{ assigneeEmail: A, count: 1, bonusPoints: 30 }, { assigneeEmail: B, count: 1 }], dueDate: future(6), priority: 'High' }));
  const parts = ok(call(LEADER, 'api_listTasks', {})).filter(x => x.requirementId === s2.requirementId);
  assert.strictEqual(parts.find(x => x.assigneeEmail === A).bonusPoints, '30');
  assert.ok(!Number(parts.find(x => x.assigneeEmail === B).bonusPoints));
  const d = ok(call(LEADER, 'api_createDirectTask', { title: 'Big deck', assigneeEmail: A, dueDate: future(3), bonusPoints: 100 }));
  assert.strictEqual(ok(call(A, 'api_getTask', d.taskId)).task.bonusPoints, '100');
});

scenario('Already-assigned tasks moved into a campaign (existing or new) → files land in one Drive folder', () => {
  // two separate requests, assigned and partly approved before any campaign existed
  const r1 = ok(call('', 'api_submitRequirement', { requesterName: 'Pia', department: 'Performance', brief: 'Holi Meta ads', preferredDate: future(5), quantity: 2 }));
  const t1 = ok(call(LEADER, 'api_listTasks', {})).find(x => x.requirementId === r1.requirementId).taskId;
  ok(call(LEADER, 'api_divideTask', t1, { parts: [{ assigneeEmail: A, count: 1 }, { assigneeEmail: B, count: 1 }], dueDate: future(5), priority: 'High' }));
  const parts = ok(call(LEADER, 'api_listTasks', {})).filter(x => x.requirementId === r1.requirementId);
  const pA = parts.find(x => x.assigneeEmail === A).taskId, pB = parts.find(x => x.assigneeEmail === B).taskId;
  const solo = ok(call(LEADER, 'api_createDirectTask', { title: 'Holi listing', assigneeEmail: B, dueDate: future(4), quantity: 1, category: 'Listing images' }));
  const v = upload(A, { kind: 'version', taskId: pA, title: 'Holi Meta A' }, 'a.png', png(300)).versionId;
  ok(call(A, 'api_submitForApproval', pA, [v])); ok(call(LEADER, 'api_leaderDecision', v, 'approved', ''));
  // not allowed for designers; needs tasks
  err(call(A, 'api_setTasksCampaign', [pA], '', 'Holi'), 'FORBIDDEN');
  err(call(LEADER, 'api_setTasksCampaign', [], '', 'Holi'), 'VALIDATION');
  // tick one part of the divided request + the direct task, create "Holi Sale" on the spot
  const res = ok(call(LEADER, 'api_setTasksCampaign', [pA, solo.taskId], '', 'Holi Sale'));
  assert.strictEqual(res.campaignName, 'Holi Sale'); assert.strictEqual(res.requests, 2);
  assert.strictEqual(res.tasks, 3, 'the other part of the same request comes along');
  const cmp = ok(call(LEADER, 'api_listCampaigns')).find(x => x.name === 'Holi Sale');
  const list = ok(call(LEADER, 'api_listTasks', {}));
  [pA, pB, solo.taskId].forEach(id => assert.strictEqual(list.find(x => x.taskId === id).campaignName, 'Holi Sale'));
  // the already-approved file moved into the campaign folder
  const f = ok(call(LEADER, 'api_finalFolder', cmp.campaignId, false));
  assert.strictEqual(f.total, 1); assert.strictEqual(f.requests, 2);
  const camp = env.ctx.dbGet_('Campaigns', cmp.campaignId);
  assert.ok(Object.values(state.files).some(x => x.name === 'Holi Meta A V1.png' && state.folders[x.parent] && (x.parent === camp.folderId || state.folders[x.parent].parent === camp.folderId)));
  // new approvals go straight into the campaign folder
  const w = upload(B, { kind: 'version', taskId: solo.taskId, title: 'Holi listing 1' }, 'l.png', png(300)).versionId;
  ok(call(B, 'api_submitForApproval', solo.taskId, [w])); ok(call(LEADER, 'api_leaderDecision', w, 'approved', ''));
  assert.strictEqual(ok(call(LEADER, 'api_finalFolder', cmp.campaignId, false)).total, 2);
  // same name again reuses the campaign, nothing to move
  const again = ok(call(LEADER, 'api_setTasksCampaign', [pB], '', 'holi sale'));
  assert.strictEqual(again.campaignId, cmp.campaignId); assert.strictEqual(again.tasks, 0);
  // campaign page lists tasks that can be added, not the ones already in it
  const other = ok(call(LEADER, 'api_saveCampaign', { name: 'Summer Sale' }));
  const g = ok(call(LEADER, 'api_getCampaign', other.campaignId));
  const row = g.addableTasks.find(x => x.taskId === pA);
  assert.strictEqual(row.inCampaign, 'Holi Sale'); assert.strictEqual(row.sameRequest, 1);
  assert.ok(!ok(call(LEADER, 'api_getCampaign', cmp.campaignId)).addableTasks.some(x => x.taskId === pA));
  // move to an existing campaign by id, then out again
  assert.strictEqual(ok(call(LEADER, 'api_setTasksCampaign', [solo.taskId], other.campaignId, '')).tasks, 1);
  assert.strictEqual(ok(call(LEADER, 'api_finalFolder', cmp.campaignId, false)).total, 1);
  assert.strictEqual(ok(call(LEADER, 'api_finalFolder', other.campaignId, false)).total, 1);
  ok(call(LEADER, 'api_setTasksCampaign', [solo.taskId], '', ''));
  assert.ok(!ok(call(LEADER, 'api_listTasks', {})).find(x => x.taskId === solo.taskId).campaignId);
  err(call(LEADER, 'api_setTasksCampaign', [solo.taskId], 'CMP-NOPE', ''), 'NOT_FOUND');
});

scenario('Co-owners: requester adds a colleague by email; both see, edit and approve the same request; leader can add too', () => {
  const sub = ok(call('', 'api_submitRequirement', { requesterName: 'Priya', department: 'Marketing', email: 'priya@example.org', brief: 'Republic Day banner set', preferredDate: future(6), quantity: 1 }));
  const tid = ok(call(LEADER, 'api_listTasks', {})).find(x => x.requirementId === sub.requirementId).taskId;
  ok(call(LEADER, 'api_assignTask', tid, { assigneeEmail: A, dueDate: future(5), priority: 'High' }));
  // Priya adds Rahul
  err(call('', 'api_trackAddOwner', sub.trackToken, sub.requirementId, 'not-an-email'), 'VALIDATION');
  const before = state.mail.length;
  const o = ok(call('', 'api_trackAddOwner', sub.trackToken, sub.requirementId, 'Rahul@Example.org'));
  assert.deepStrictEqual(Array.from(o.coOwners), ['rahul@example.org']);
  err(call('', 'api_trackAddOwner', sub.trackToken, sub.requirementId, 'priya@example.org'), 'VALIDATION');
  const mail = state.mail.slice(before).find(m => m.to === 'rahul@example.org');
  assert.ok(mail && /added you as an owner/.test(mail.body));
  const rahul = tokenFrom(mail.body);
  // Rahul sees it in his own My requests and can edit it
  const mine = ok(call('', 'api_getMyRequests', [rahul]));
  const r0 = mine.requests.find(x => x.requirementId === sub.requirementId);
  assert.ok(r0 && r0.canEdit); assert.strictEqual(r0.raisedBy, 'priya@example.org');
  ok(call('', 'api_trackEditRequest', [rahul], sub.requirementId, { brief: 'Republic Day banner set — use the tricolour ribbon', preferredDate: future(7) }));
  assert.ok(ok(call(A, 'api_getTask', tid)).task.brief.includes('tricolour'), 'designer sees the new brief');
  assert.ok(ok(call(A, 'api_getNotifications')).items.some(n => /Request updated/.test(n.title)));
  assert.ok(ok(call(LEADER, 'api_getTask', tid)).activity.some(a => a.action === 'request_edited'));
  err(call('', 'api_trackEditRequest', [rahul], sub.requirementId, { preferredDate: '2020-01-01' }), 'VALIDATION');
  // Lost link: "email me my link" works for a co-owner
  const n0 = state.mail.length;
  ok(call('', 'api_sendTrackLink', 'rahul@example.org'));
  assert.ok(state.mail.slice(n0).some(m => m.to === 'rahul@example.org'));
  // the review email goes to both owners; Rahul approves from My requests
  const v = upload(A, { kind: 'version', taskId: tid, title: 'RD banner' }, 'rd.png', png(300)).versionId;
  const m1 = state.mail.length;
  ok(call(A, 'api_submitForApproval', tid, [v]));
  const toList = state.mail.slice(m1).filter(m => /Please review/.test(m.subject)).map(m => m.to).sort();
  assert.deepStrictEqual(toList, ['priya@example.org', 'rahul@example.org']);
  ok(call('', 'api_trackDecide', [rahul], v, 'approved', ''));
  const dec = env.ctx.dbFind_('ApprovalDecisions', d => d.versionId === v)[0];
  assert.strictEqual(dec.reviewerEmail, 'rahul@example.org');
  // both get the "ready" email; editing a finished request is refused
  const ready = state.mail.filter(m => /Your creatives are ready/.test(m.subject) && m.subject.includes(sub.requirementId)).map(m => m.to).sort();
  assert.deepStrictEqual(ready, ['priya@example.org', 'rahul@example.org'], 'both owners get the Drive link');
  err(call('', 'api_trackEditRequest', sub.trackToken, sub.requirementId, { brief: 'one more change please' }), 'INVALID_STATE');
  // leader adds and removes owners from the task page
  ok(call(LEADER, 'api_setRequestOwners', sub.requirementId, { add: 'neha@example.org' }));
  assert.deepStrictEqual(Array.from(ok(call(LEADER, 'api_getTask', tid)).requirement.coOwners), ['rahul@example.org', 'neha@example.org']);
  err(call(A, 'api_setRequestOwners', sub.requirementId, { add: 'x@example.org' }), 'FORBIDDEN');
  ok(call('', 'api_trackRemoveOwner', sub.trackToken, sub.requirementId, 'neha@example.org'));
  err(call('', 'api_trackRemoveOwner', sub.trackToken, sub.requirementId, 'priya@example.org'), 'NOT_FOUND');
  // a stranger's link can't touch it
  const other = ok(call('', 'api_submitRequirement', { requesterName: 'X', department: 'Sales', email: 'x9@example.org', brief: 'Other thing', preferredDate: future(6), quantity: 1 }));
  err(call('', 'api_trackAddOwner', other.trackToken, sub.requirementId, 'evil@example.org'), 'NOT_FOUND');
});

scenario('Sizes: 2 banners × desktop + mobile = 4 files; points count 2 creatives (or 4 when the leader turns that on)', () => {
  ok(call(LEADER, 'api_saveUser', { email: B, name: 'Bilal Designer', role: 'designer', designation: 'Graphic Designer' }));
  const d = ok(call(LEADER, 'api_createDirectTask', { title: 'Homepage banners', assigneeEmail: B, dueDate: future(4), quantity: 2, sizes: 'Desktop 1920×600\nMobile 768×900' }));
  const t = ok(call(B, 'api_getTask', d.taskId)).task;
  assert.deepStrictEqual(Array.from(t.sizeList), ['Desktop 1920×600', 'Mobile 768×900']);
  assert.strictEqual(t.filesRequired, 4);
  err(call(LEADER, 'api_updateTask', d.taskId, { sizes: Array.from({ length: 11 }, (_, i) => 'S' + i).join('\n') }), 'VALIDATION');
  const before = ok(call(B, 'api_listRewards')).me.breakdown;
  const ids = ['B1 Desktop', 'B1 Mobile', 'B2 Desktop'].map(n => upload(B, { kind: 'version', taskId: d.taskId, title: n }, n.replace(/\W/g, '') + '.png', png(200)).versionId);
  ok(call(B, 'api_submitForApproval', d.taskId, ids));
  ids.forEach(v => ok(call(LEADER, 'api_leaderDecision', v, 'approved', '')));
  assert.notStrictEqual(ok(call(B, 'api_getTask', d.taskId)).task.status, 'Completed', '3 of 4 files is not done');
  const last = upload(B, { kind: 'version', taskId: d.taskId, title: 'B2 Mobile' }, 'b2m.png', png(200)).versionId;
  ok(call(B, 'api_submitForApproval', d.taskId, [last])); ok(call(LEADER, 'api_leaderDecision', last, 'approved', ''));
  assert.strictEqual(ok(call(B, 'api_getTask', d.taskId)).task.status, 'Completed');
  const after = ok(call(B, 'api_listRewards')).me.breakdown;
  assert.strictEqual(Math.round((after.creatives - before.creatives) * 10) / 10, 2, 'two creatives, not four files');
  assert.strictEqual(Math.round(after.creativePts - before.creativePts), 20, '2 × 10 pts');
  ok(call(LEADER, 'api_saveSettings', { countEachSize: true })); env.ctx.SETTINGS_MEMO_ = null;
  const each = ok(call(B, 'api_listRewards')).me.breakdown;
  assert.strictEqual(Math.round(each.creativePts - before.creativePts), 40, 'every size counts when switched on');
  ok(call(LEADER, 'api_saveSettings', { countEachSize: false })); env.ctx.SETTINGS_MEMO_ = null;
});

scenario('Reopen bonus + points history: reopened task pays extra when finished again; history per person; CSV', () => {
  ok(call(LEADER, 'api_saveSettings', { pointsReopen: 15 })); env.ctx.SETTINGS_MEMO_ = null;
  const d = ok(call(LEADER, 'api_createDirectTask', { title: 'Ghee pack label', assigneeEmail: A, dueDate: future(3), quantity: 1 }));
  const v = upload(A, { kind: 'version', taskId: d.taskId, title: 'Label' }, 'l.png', png(200)).versionId;
  ok(call(A, 'api_submitForApproval', d.taskId, [v])); ok(call(LEADER, 'api_leaderDecision', v, 'approved', ''));
  const b0 = ok(call(A, 'api_listRewards')).me.breakdown.reopen;
  ok(call(LEADER, 'api_reopenTask', d.taskId, { reason: 'MRP changed to 899', dueDate: future(2) }));
  assert.strictEqual(ok(call(A, 'api_listRewards')).me.breakdown.reopen, b0, 'not paid until finished again');
  const del = ok(call(A, 'api_getTask', d.taskId)).deliverables[0].deliverableId;
  const v2 = upload(A, { kind: 'version', taskId: d.taskId, title: 'Label', deliverableId: del }, 'l2.png', png(200)).versionId;
  ok(call(A, 'api_submitForApproval', d.taskId, [v2])); ok(call(LEADER, 'api_leaderDecision', v2, 'approved', ''));
  assert.strictEqual(ok(call(A, 'api_getTask', d.taskId)).task.status, 'Completed');
  assert.strictEqual(ok(call(A, 'api_listRewards')).me.breakdown.reopen - b0, 15);
  // history: designer sees only their own, newest first, with the reopen entry
  const h = ok(call(A, 'api_pointsHistory', { email: B }));
  assert.ok(h.rows.length && h.rows.every(x => x.email === A), 'only own rows');
  const re = h.rows.find(x => x.kind === 'reopen' && x.taskId === d.taskId);
  assert.ok(re && re.points === 15 && /MRP/.test(re.note));
  for (let i = 1; i < h.rows.length; i++) assert.ok(h.rows[i - 1].when >= h.rows[i].when, 'sorted');
  const sum = h.rows.reduce((a, x) => a + x.points, 0);
  assert.strictEqual(Math.round(sum), Math.round(ok(call(A, 'api_listRewards')).me.total), 'history adds up to the total');
  // leader: everyone, or one person, or one kind
  const all = ok(call(LEADER, 'api_pointsHistory', {}));
  assert.ok(all.rows.some(x => x.email === B) && all.rows.some(x => x.email === A));
  assert.ok(ok(call(LEADER, 'api_pointsHistory', { email: B, kind: 'creatives' })).rows.every(x => x.email === B && x.kind === 'creatives'));
  assert.ok(all.people.length >= 2);
  const csv = ok(call(A, 'api_exportCsv', 'history', {})).csv;
  assert.ok(csv.includes('Reopened task') && !csv.includes(B));
  err(call(A, 'api_exportCsv', 'points', {}), 'FORBIDDEN');
  assert.ok(ok(call(LEADER, 'api_exportCsv', 'points', {})).csv.includes('Reopen points'));
});

scenario('Profiles: nickname, photo, portfolio, own colours (leader can switch off); tips and team on the profile', () => {
  err(call(A, 'api_saveProfile', { portfolioUrl: 'javascript:alert(1)' }), 'VALIDATION');
  err(call(A, 'api_saveProfile', { photo: 'data:text/html;base64,PHNjcmlwdD4=' }), 'VALIDATION');
  const photo = 'data:image/jpeg;base64,' + Buffer.from('fakejpeg').toString('base64');
  ok(call(A, 'api_saveProfile', { nickname: 'Ash', photo, portfolioUrl: 'https://behance.net/asha', bio: 'Packaging and type nerd' }));
  const p = ok(call(A, 'api_getProfile', ''));
  assert.strictEqual(p.nickname, 'Ash'); assert.strictEqual(p.photo, photo); assert.ok(p.mine);
  assert.strictEqual(p.completeness.percent, 100);
  assert.ok(Array.isArray(p.tips) && p.team.some(x => x.email === B));
  assert.ok(p.recent.length);
  // teammate sees the public part, no tips
  const seen = ok(call(B, 'api_getProfile', A));
  assert.strictEqual(seen.nickname, 'Ash'); assert.ok(!seen.mine && !seen.tips && seen.theme === undefined);
  assert.strictEqual(ok(call(LEADER, 'api_listRewards')).leaderboard.find(x => x.email === A).nickname, 'Ash');
  assert.strictEqual(ok(call(A, 'api_bootstrap')).user.nickname, 'Ash');
  // own colours
  ok(call(A, 'api_saveProfile', { theme: 'forest' }));
  state.currentUser = A; env.ctx.SETTINGS_MEMO_ = null; env.ctx.DB_CACHE_ = {};
  assert.ok(env.ctx.themeCss_().includes('--accent:#2e6f40'), 'designer sees their own theme');
  state.currentUser = LEADER;
  assert.ok(!env.ctx.themeCss_().includes('#2e6f40'), 'others keep the team theme');
  ok(call(LEADER, 'api_saveSettings', { allowPersonalTheme: false })); env.ctx.SETTINGS_MEMO_ = null;
  state.currentUser = A;
  assert.ok(!env.ctx.themeCss_().includes('#2e6f40'), 'switched off → team theme for everyone');
  err(call(A, 'api_saveProfile', { theme: 'plum' }), 'FORBIDDEN');
  ok(call(A, 'api_saveProfile', { nickname: 'Ashu' }), 'other fields still save');
  ok(call(LEADER, 'api_saveSettings', { allowPersonalTheme: true })); env.ctx.SETTINGS_MEMO_ = null;
  ok(call(A, 'api_saveProfile', { theme: '' }));
});

scenario('Team chat: messages and files for the whole team, unread count, delete rules, leader can switch it off', () => {
  const m1 = ok(call(A, 'api_chatSend', 'New Diwali references are up — check the Pinterest board https://pin.it/abc'));
  err(call(A, 'api_chatSend', '   '), 'VALIDATION');
  const first = ok(call(B, 'api_chatList', {}));
  assert.ok(first.messages.some(m => m.messageId === m1.messageId) && first.people[A].nickname === 'Ashu');
  assert.ok(ok(call(B, 'api_getNotifications')).chatUnread >= 1);
  ok(call(B, 'api_chatSeen', first.now));
  assert.strictEqual(ok(call(B, 'api_getNotifications')).chatUnread, 0);
  // a file with a caption
  const up = upload(B, { kind: 'chat', caption: 'Moodboard' }, 'mood.png', png(500));
  assert.strictEqual(up.message.text, 'Moodboard'); assert.ok(up.message.file.isImage);
  const since = ok(call(A, 'api_chatList', { since: first.now }));
  assert.ok(since.messages.some(m => m.messageId === up.message.messageId) && !since.people);
  assert.ok(ok(call(A, 'api_getThumbs', [{ kind: 'chat', id: up.message.messageId }]))['chat:' + up.message.messageId] !== undefined);
  assert.ok(ok(call(LEADER, 'api_getAsset', 'chat', up.message.messageId, 'original')).base64);
  // delete: own yes, someone else's no, leader yes
  err(call(A, 'api_chatDelete', up.message.messageId), 'FORBIDDEN');
  ok(call(A, 'api_chatDelete', m1.messageId));
  ok(call(LEADER, 'api_chatDelete', up.message.messageId));
  const after = ok(call(A, 'api_chatList', {})).messages;
  assert.ok(after.find(m => m.messageId === m1.messageId).deleted && !after.find(m => m.messageId === up.message.messageId).file);
  err(call(LEADER, 'api_getAsset', 'chat', up.message.messageId, 'original'), 'NOT_FOUND');
  // nobody outside the team
  err(call('stranger@gmail.com', 'api_chatList', {}));
  // no emails from chat
  assert.ok(!state.mail.some(m => /Diwali references/.test(m.body)));
  // leader turns chat off
  ok(call(LEADER, 'api_saveSettings', { teamChat: false })); env.ctx.SETTINGS_MEMO_ = null;
  err(call(A, 'api_chatSend', 'hello?'), 'FORBIDDEN');
  assert.strictEqual(ok(call(A, 'api_bootstrap')).teamChat, false);
  ok(call(LEADER, 'api_saveSettings', { teamChat: true })); env.ctx.SETTINGS_MEMO_ = null;
});

scenario('Email switches: the leader turns individual automatic emails off; the bell still shows them', () => {
  const kinds = ok(call(LEADER, 'api_getSettings')).emailKinds;
  assert.ok(kinds.find(k => k.id === 'req_link').always);
  err(call(LEADER, 'api_saveSettings', { emailRules: 'nope' }), 'VALIDATION');
  ok(call(LEADER, 'api_saveSettings', { emailRules: { req_received: false, task_assigned: false, req_link: false, bogus: false } }));
  env.ctx.SETTINGS_MEMO_ = null;
  const saved = ok(call(LEADER, 'api_getSettings')).settings.emailRules;
  assert.deepStrictEqual(JSON.parse(JSON.stringify(saved)), { req_received: false, task_assigned: false }, 'always-on and unknown keys ignored');
  const n = state.mail.length;
  const sub = ok(call('', 'api_submitRequirement', { requesterName: 'Q', department: 'Sales', email: 'q@example.org', brief: 'Quiet one', preferredDate: future(5), quantity: 1 }));
  assert.ok(!state.mail.slice(n).some(m => m.to === 'q@example.org'), 'no confirmation email');
  const tid = ok(call(LEADER, 'api_listTasks', {})).find(x => x.requirementId === sub.requirementId).taskId;
  const n2 = state.mail.length;
  ok(call(LEADER, 'api_assignTask', tid, { assigneeEmail: A, dueDate: future(5), priority: 'Low' }));
  assert.ok(!state.mail.slice(n2).some(m => m.to === A), 'no assignment email');
  assert.ok(ok(call(A, 'api_getNotifications')).items.some(x => x.type === 'task_assigned' && x.title.includes('Quiet one') || x.route === 'task/' + tid), 'still in the bell');
  // the "my link" email can't be switched off
  const n3 = state.mail.length;
  ok(call('', 'api_sendTrackLink', 'q@example.org'));
  assert.ok(state.mail.slice(n3).some(m => m.to === 'q@example.org'));
  ok(call(LEADER, 'api_saveSettings', { emailRules: {} })); env.ctx.SETTINGS_MEMO_ = null;
});

scenario('Fixed points per task: leader sets the points (or 0) instead of the automatic ones; optional', () => {
  const pts = () => ok(call(B, 'api_listRewards')).me;
  const run = (title, extra, n) => {
    const d = ok(call(LEADER, 'api_createDirectTask', Object.assign({ title, assigneeEmail: B, dueDate: future(3), quantity: n }, extra)));
    for (let i = 0; i < n; i++) {
      const v = upload(B, { kind: 'version', taskId: d.taskId, title: title + ' ' + i }, 'f' + i + '.png', png(200)).versionId;
      ok(call(B, 'api_submitForApproval', d.taskId, [v])); ok(call(LEADER, 'api_leaderDecision', v, 'approved', ''));
    }
    assert.strictEqual(ok(call(B, 'api_getTask', d.taskId)).task.status, 'Completed');
    return d.taskId;
  };
  err(call(LEADER, 'api_createDirectTask', { title: 'x', assigneeEmail: B, dueDate: future(3), fixedPoints: 5000 }), 'VALIDATION');
  // 3 reference images, leader gives 5 points in total
  let p0 = pts();
  const t1 = run('Reference images', { fixedPoints: 5 }, 3);
  let p1 = pts();
  assert.strictEqual(Math.round(p1.total - p0.total), 5, 'only the fixed 5 points');
  assert.strictEqual(p1.breakdown.creatives, p0.breakdown.creatives, 'no automatic creative points');
  assert.strictEqual(p1.breakdown.fixed - p0.breakdown.fixed, 5);
  assert.strictEqual(ok(call(B, 'api_getTask', t1)).task.fixedPoints, '5');
  // 0 = no points at all; a task bonus still adds on top
  p0 = p1;
  run('Quick crop', { fixedPoints: 0, bonusPoints: 10 }, 1);
  p1 = pts();
  assert.strictEqual(Math.round(p1.total - p0.total), 10);
  // left empty = automatic (designation + first time + on time)
  p0 = p1;
  run('Normal banner', { fixedPoints: '' }, 1);
  p1 = pts();
  assert.strictEqual(Math.round(p1.total - p0.total), 10 + 5 + 20);
  // history says why
  const h = ok(call(B, 'api_pointsHistory', { kind: 'fixed' })).rows;
  assert.ok(h.some(x => x.taskId === t1 && x.points === 5 && /Fixed points/.test(x.label)));
  assert.ok(h.some(x => x.points === 0 && /no points/.test(x.label)));
  // leader can switch an existing task back to automatic
  ok(call(LEADER, 'api_updateTask', t1, { fixedPoints: '' }));
  assert.strictEqual(Math.round(pts().total - p1.total), 3 * (10 + 5) + 20 - 5, 'automatic points replace the fixed 5');
  ok(call(LEADER, 'api_updateTask', t1, { fixedPoints: 5 }));
  assert.ok(ok(call(LEADER, 'api_exportCsv', 'points', {})).csv.includes('Fixed points'));
});

scenario('Requester reopens a finished request from My requests (chosen creatives, new date); leader can switch it off', () => {
  const sub = ok(call('', 'api_submitRequirement', { requesterName: 'Oil team', department: 'Category', email: 'oil@example.org', brief: 'Oil label mockups', preferredDate: future(5), quantity: 2 }));
  const tid = ok(call(LEADER, 'api_listTasks', {})).find(x => x.requirementId === sub.requirementId).taskId;
  ok(call(LEADER, 'api_assignTask', tid, { assigneeEmail: A, dueDate: future(4), priority: 'High' }));
  const vs = ['Mustard', 'Coconut'].map(n => upload(A, { kind: 'version', taskId: tid, title: n }, n + '.png', png(200)).versionId);
  ok(call(A, 'api_submitForApproval', tid, vs));
  ok(call('', 'api_trackApproveMany', sub.trackToken, vs));
  let my = ok(call('', 'api_getMyRequests', sub.trackToken)).requests.find(x => x.requirementId === sub.requirementId);
  assert.strictEqual(my.status, 'Completed'); assert.ok(my.canReopen);
  err(call('', 'api_trackReopen', sub.trackToken, sub.requirementId, { reason: 'x', dueDate: future(2) }), 'VALIDATION');
  err(call('', 'api_trackReopen', sub.trackToken, sub.requirementId, { reason: 'Change the MRP', dueDate: '2020-01-01' }), 'VALIDATION');
  const r = ok(call('', 'api_trackReopen', sub.trackToken, sub.requirementId, { reason: 'Change the MRP to 899 on coconut', versionIds: [vs[1]], dueDate: future(2) }));
  assert.strictEqual(r.reopened, 1);
  const d = ok(call(A, 'api_getTask', tid));
  assert.strictEqual(d.task.status, 'Changes Requested'); assert.strictEqual(d.task.dueDate, future(2));
  assert.strictEqual(d.deliverables.find(x => x.title === 'Coconut').status, 'Changes Requested');
  assert.strictEqual(d.deliverables.find(x => x.title === 'Mustard').status, 'Approved', 'only the chosen creative');
  assert.ok(ok(call(A, 'api_getNotifications')).items.some(n => /Reopened for changes/.test(n.title) && /requester/.test(n.body)));
  assert.ok(ok(call(LEADER, 'api_getNotifications')).items.some(n => /Reopened by the requester/.test(n.title)));
  my = ok(call('', 'api_getMyRequests', sub.trackToken)).requests.find(x => x.requirementId === sub.requirementId);
  assert.strictEqual(my.status, 'Being revised'); assert.ok(!my.canReopen);
  err(call('', 'api_trackReopen', sub.trackToken, sub.requirementId, { reason: 'again please', dueDate: future(2) }), 'INVALID_STATE');
  // finish again → the designer gets the reopen bonus
  const before = ok(call(A, 'api_listRewards')).me.breakdown.reopen;
  const del = d.deliverables.find(x => x.title === 'Coconut').deliverableId;
  const v2 = upload(A, { kind: 'version', taskId: tid, title: 'Coconut', deliverableId: del }, 'c2.png', png(200)).versionId;
  ok(call(A, 'api_submitForApproval', tid, [v2])); ok(call('', 'api_trackDecide', sub.trackToken, v2, 'approved', ''));
  assert.strictEqual(ok(call(A, 'api_getTask', tid)).task.status, 'Completed');
  assert.ok(ok(call(A, 'api_listRewards')).me.breakdown.reopen > before);
  // switched off → only "Need changes?"
  ok(call(LEADER, 'api_saveSettings', { requesterCanReopen: false })); env.ctx.SETTINGS_MEMO_ = null;
  assert.ok(!ok(call('', 'api_getMyRequests', sub.trackToken)).requests.find(x => x.requirementId === sub.requirementId).canReopen);
  err(call('', 'api_trackReopen', sub.trackToken, sub.requirementId, { reason: 'Change again', dueDate: future(2) }), 'FORBIDDEN');
  ok(call(LEADER, 'api_saveSettings', { requesterCanReopen: true })); env.ctx.SETTINGS_MEMO_ = null;
  // someone else's link can't
  const other = ok(call('', 'api_submitRequirement', { requesterName: 'Y', department: 'Sales', email: 'y7@example.org', brief: 'Other', preferredDate: future(5), quantity: 1 }));
  err(call('', 'api_trackReopen', other.trackToken, sub.requirementId, { reason: 'Sneaky change', dueDate: future(2) }), 'NOT_FOUND');
});

scenario('Extras + options: upload more than asked, give 2–4 options of one creative; reviewer picks; "Not selected" costs nothing', () => {
  ok(call(LEADER, 'api_saveSettings', { pointsRejected: 3 })); env.ctx.SETTINGS_MEMO_ = null;
  const me = () => ok(call(B, 'api_listRewards')).me;
  // 1) asked for 2, designer uploads 3 for safety; 2 approved, 1 not selected → done, full points for 2, no penalty
  const t1 = ok(call(LEADER, 'api_createDirectTask', { title: 'Two ghee posts', assigneeEmail: B, dueDate: future(3), quantity: 2 })).taskId;
  const p0 = me();
  const three = ['Post A', 'Post B', 'Post C'].map(n => upload(B, { kind: 'version', taskId: t1, title: n }, n.replace(' ', '') + '.png', png(200)).versionId);
  ok(call(B, 'api_submitForApproval', t1, three));
  ok(call(LEADER, 'api_leaderDecision', three[0], 'approved', ''));
  ok(call(LEADER, 'api_leaderDecision', three[2], 'approved', ''));
  assert.notStrictEqual(ok(call(B, 'api_getTask', t1)).task.status, 'Completed', 'the extra still waits for a decision');
  const mails = state.mail.length;
  ok(call(LEADER, 'api_leaderDecision', three[1], 'skipped', ''));
  assert.ok(!state.mail.slice(mails).some(m => /Not selected/i.test(m.subject + m.body)), '"not selected" sends no email');
  assert.strictEqual(ok(call(B, 'api_getTask', t1)).task.status, 'Completed');
  let p1 = me();
  assert.strictEqual(p1.breakdown.creatives - p0.breakdown.creatives, 2);
  assert.strictEqual(p1.breakdown.rejected, p0.breakdown.rejected, 'not a rejection');
  assert.ok(ok(call(B, 'api_getNotifications')).items.some(n => /Not selected/.test(n.title)));
  // all three approved → points for three
  const t2 = ok(call(LEADER, 'api_createDirectTask', { title: 'One banner', assigneeEmail: B, dueDate: future(3), quantity: 1 })).taskId;
  const a = upload(B, { kind: 'version', taskId: t2, title: 'Banner' }, 'b1.png', png(200));
  ok(call(B, 'api_submitForApproval', t2, [a.versionId]));
  ok(call(LEADER, 'api_leaderDecision', a.versionId, 'changes', 'Make the jar bigger'));
  // 2) changes asked → designer sends a new version + 2 more options in one go
  const v2 = upload(B, { kind: 'version', taskId: t2, deliverableId: a.deliverableId }, 'b2.png', png(200));
  const o2 = upload(B, { kind: 'version', taskId: t2, deliverableId: a.deliverableId, variant: true }, 'b3.png', png(200));
  const o3 = upload(B, { kind: 'version', taskId: t2, deliverableId: a.deliverableId, variant: true }, 'b4.png', png(200));
  const dels = ok(call(B, 'api_getTask', t2)).deliverables;
  assert.strictEqual(dels.length, 3);
  assert.deepStrictEqual(dels.map(d => d.title).sort(), ['Banner', 'Banner — option 2', 'Banner — option 3']);
  assert.ok(dels.filter(d => d.variantOf === a.deliverableId).length === 2);
  ok(call(B, 'api_submitForApproval', t2, [v2.versionId, o2.versionId, o3.versionId]));
  // the requester / leader picks option 2 and option 3, the new version isn't needed
  p1 = me();
  ok(call(LEADER, 'api_leaderDecision', o2.versionId, 'approved', ''));
  ok(call(LEADER, 'api_leaderDecision', o3.versionId, 'approved', ''));
  ok(call(LEADER, 'api_leaderDecision', v2.versionId, 'skipped', ''));
  assert.strictEqual(ok(call(B, 'api_getTask', t2)).task.status, 'Completed');
  let p2 = me();
  assert.strictEqual(p2.breakdown.creatives - p1.breakdown.creatives, 2, 'every approved option counts');
  assert.strictEqual(p2.breakdown.firstTime, p1.breakdown.firstTime, 'options made after changes are not first-time');
  // 3) options on the first upload: both approved first time
  const t3 = ok(call(LEADER, 'api_createDirectTask', { title: 'Story', assigneeEmail: B, dueDate: future(3), quantity: 1 })).taskId;
  const s1 = upload(B, { kind: 'version', taskId: t3, title: 'Story' }, 's1.png', png(200));
  const s2 = upload(B, { kind: 'version', taskId: t3, deliverableId: s1.deliverableId, variant: true }, 's2.png', png(200));
  ok(call(B, 'api_submitForApproval', t3, [s1.versionId, s2.versionId]));
  const fresh = env.ctx.dbFind_('ReviewTokens', () => true).length;
  // the requester-side links work too: batch link for the founder
  const batch = tokenFrom(ok(call(LEADER, 'api_createBatchLink', [s1.versionId, s2.versionId], 'Story options')).url);
  assert.strictEqual(ok(call('', 'api_batchDecide', batch, s1.versionId, 'skipped', '', { reviewerName: 'Founder' })).state, 'skipped');
  assert.strictEqual(ok(call('', 'api_batchDecide', batch, s2.versionId, 'approved', '', { reviewerName: 'Founder' })).state, 'approved');
  assert.strictEqual(ok(call(B, 'api_getTask', t3)).task.status, 'Completed');
  assert.strictEqual(me().breakdown.firstTime - p2.breakdown.firstTime, 5, 'option approved first time');
  // 4) a creative approved earlier keeps its approved file if the new version isn't selected
  ok(call(LEADER, 'api_reopenTask', t3, { reason: 'Try a red background', dueDate: future(2), deliverableIds: [s2.deliverableId] }));
  const r2 = upload(B, { kind: 'version', taskId: t3, deliverableId: s2.deliverableId }, 's3.png', png(200));
  ok(call(B, 'api_submitForApproval', t3, [r2.versionId]));
  ok(call(LEADER, 'api_leaderDecision', r2.versionId, 'skipped', ''));
  const d3 = ok(call(B, 'api_getTask', t3)).deliverables.find(d => d.deliverableId === s2.deliverableId);
  assert.strictEqual(d3.status, 'Approved'); assert.strictEqual(d3.approvedVersionId, s2.versionId);
  assert.strictEqual(ok(call(B, 'api_getTask', t3)).task.status, 'Completed');
  // a variant must belong to the same task
  const t4 = ok(call(LEADER, 'api_createDirectTask', { title: 'Open one', assigneeEmail: B, dueDate: future(3), quantity: 1 })).taskId;
  err(call(B, 'api_startUpload', { kind: 'version', taskId: t4, deliverableId: s1.deliverableId, variant: true, fileName: 'x.png', size: 10 }), 'NOT_FOUND');
  ok(call(LEADER, 'api_saveSettings', { pointsRejected: 0 })); env.ctx.SETTINGS_MEMO_ = null;
});

scenario('Requester can mark an option "Not selected" from My requests and from a review link', () => {
  const sub = ok(call('', 'api_submitRequirement', { requesterName: 'Neha', department: 'Brand', email: 'neha@example.org', brief: 'Pick a hamper banner', preferredDate: future(5), quantity: 1 }));
  const tid = ok(call(LEADER, 'api_listTasks', {})).find(x => x.requirementId === sub.requirementId).taskId;
  ok(call(LEADER, 'api_assignTask', tid, { assigneeEmail: A, dueDate: future(4), priority: 'High' }));
  const x1 = upload(A, { kind: 'version', taskId: tid, title: 'Hamper' }, 'h1.png', png(200));
  const x2 = upload(A, { kind: 'version', taskId: tid, deliverableId: x1.deliverableId, variant: true }, 'h2.png', png(200));
  ok(call(A, 'api_submitForApproval', tid, [x1.versionId, x2.versionId]));
  const my = ok(call('', 'api_getMyRequests', sub.trackToken)).requests.find(r => r.requirementId === sub.requirementId);
  assert.strictEqual(my.creatives.length, 2);
  ok(call('', 'api_trackDecide', sub.trackToken, x1.versionId, 'skipped', ''));
  const rv = ok(call(LEADER, 'api_createReviewLink', x2.versionId));
  ok(call('', 'api_submitReview', tokenFrom(rv.url), { decision: 'approved', reviewerName: 'Neha', reviewerEmail: 'neha@example.org' }));
  assert.strictEqual(ok(call(A, 'api_getTask', tid)).task.status, 'Completed');
  const st = ok(call('', 'api_getMyRequests', sub.trackToken)).requests.find(r => r.requirementId === sub.requirementId).creatives.map(c => c.state).sort();
  assert.deepStrictEqual(st, ['Approved', 'Not selected']);
});

scenario('Requester emails: confirmation, then only the Drive link when done (campaign link for campaigns); Download all + Share Drive link', () => {
  ok(call(LEADER, 'api_saveSettings', { emailRules: {} })); env.ctx.SETTINGS_MEMO_ = null;
  const at = () => state.mail.length;
  const to = (n, em) => state.mail.slice(n).filter(m => m.to === em);
  let n0 = at();
  const sub = ok(call('', 'api_submitRequirement', { requesterName: 'Kavya', department: 'Category', email: 'kavya@example.org', brief: 'Two oil labels', preferredDate: future(5), quantity: 2 }));
  ok(call('', 'api_finalizeRequirement', sub.uploadTicket));
  assert.ok(to(n0, 'kavya@example.org').some(m => /We’ve got your request/.test(m.subject)), 'confirmation on submit');
  const tid = ok(call(LEADER, 'api_listTasks', {})).find(x => x.requirementId === sub.requirementId).taskId;
  ok(call(LEADER, 'api_assignTask', tid, { assigneeEmail: A, dueDate: future(4), priority: 'High' }));
  const vs = ['Mustard', 'Coconut'].map(nm => upload(A, { kind: 'version', taskId: tid, title: nm }, nm + '.png', png(300)).versionId);
  n0 = at();
  ok(call(A, 'api_submitForApproval', tid, vs));
  assert.strictEqual(to(n0, 'kavya@example.org').length, 0, 'no "please review" emails');
  // before anything is approved there is nothing to download
  err(call('', 'api_trackDriveLink', sub.trackToken, sub.requirementId), 'VALIDATION');
  err(call('', 'api_trackZip', sub.trackToken, sub.requirementId), 'VALIDATION');
  n0 = at();
  ok(call(LEADER, 'api_leaderDecision', vs[0], 'approved', ''));
  assert.strictEqual(to(n0, 'kavya@example.org').length, 0, 'no email per approval');
  // halfway: requester can already download what's approved and share the view-only link
  const z = ok(call('', 'api_trackZip', sub.trackToken, sub.requirementId));
  assert.strictEqual(z.count, 1); assert.ok(z.fileName.endsWith('.zip'));
  const link = ok(call('', 'api_trackDriveLink', sub.trackToken, sub.requirementId));
  assert.strictEqual(link.shared, 'anyone');
  const folderId = /folders\/(\w+)/.exec(link.url)[1];
  assert.strictEqual(state.folders[folderId].sharing, 'ANYONE_WITH_LINK', 'anyone with the link can view');
  // the whole graphics team can edit the approved-creatives folders
  let root = state.folders[folderId]; while (state.folders[root.parent] && !/Approved/i.test(root.name)) root = state.folders[root.parent];
  assert.ok(root.editors.includes(A), 'designers get edit rights on the approved folders');
  // done: one email with the Drive link in it
  n0 = at();
  ok(call('', 'api_trackDecide', sub.trackToken, vs[1], 'approved', ''));
  const done = to(n0, 'kavya@example.org');
  assert.strictEqual(done.length, 1, 'exactly one email when complete');
  assert.ok(/Google Drive link/.test(done[0].subject) && done[0].body.includes(link.url) && /can’t edit/.test(done[0].body));
  assert.ok(ok(call('', 'api_trackZip', sub.trackToken, sub.requirementId)).count === 2);
  // someone else's link can't get the files
  const other = ok(call('', 'api_submitRequirement', { requesterName: 'Z', department: 'Sales', email: 'z1@example.org', brief: 'Other', preferredDate: future(5), quantity: 1 }));
  err(call('', 'api_trackZip', other.trackToken, sub.requirementId), 'NOT_FOUND');
  err(call('', 'api_trackDriveLink', other.trackToken, sub.requirementId), 'NOT_FOUND');
  // campaign request: the email carries the whole campaign folder
  const camp = ok(call(LEADER, 'api_saveCampaign', { name: 'Winter Sale' }));
  const cs = ok(call('', 'api_submitRequirement', { requesterName: 'Kavya', department: 'Category', email: 'kavya@example.org', brief: 'Winter banner', preferredDate: future(5), quantity: 1 }));
  ok(call(LEADER, 'api_setRequestCampaign', cs.requirementId, camp.campaignId));
  const ct = ok(call(LEADER, 'api_listTasks', {})).find(x => x.requirementId === cs.requirementId).taskId;
  ok(call(LEADER, 'api_assignTask', ct, { assigneeEmail: A, dueDate: future(4), priority: 'High' }));
  const cv = upload(A, { kind: 'version', taskId: ct, title: 'Winter banner' }, 'w.png', png(300)).versionId;
  ok(call(A, 'api_submitForApproval', ct, [cv]));
  n0 = at();
  ok(call(LEADER, 'api_leaderDecision', cv, 'approved', ''));
  const cm = to(n0, 'kavya@example.org');
  assert.strictEqual(cm.length, 1);
  const cf = env.ctx.dbGet_('Campaigns', camp.campaignId);
  assert.ok(cm[0].subject.includes('] Winter Sale:') && cm[0].body.includes(cf.folderId) && /every creative of the campaign/.test(cm[0].body));
  assert.strictEqual(state.folders[cf.folderId].sharing, 'ANYONE_WITH_LINK');
  assert.ok(ok(call('', 'api_trackDriveLink', cs.trackToken, cs.requirementId)).campaign === 'Winter Sale');
  // Workspace blocks public links → falls back to company-only view link
  state.blockPublicSharing = true;
  const l2 = ok(call('', 'api_trackDriveLink', sub.trackToken, sub.requirementId));
  assert.strictEqual(l2.shared, 'domain');
  state.blockPublicSharing = false;
  // the leader can still turn per-creative review emails back on
  assert.strictEqual(ok(call(LEADER, 'api_getSettings')).emailKinds.find(k => k.id === 'req_review_mail').def, false);
});

scenario('Leader does a request themselves: uploads on an unassigned task, files go final, request completes with the Drive link', () => {
  const sub = ok(call('', 'api_submitRequirement', { requesterName: 'Ritu', department: 'Ops', email: 'ritu@example.org', brief: 'Quick label fix', preferredDate: future(3), quantity: 2 }));
  const tid = ok(call(LEADER, 'api_listTasks', {})).find(x => x.requirementId === sub.requirementId).taskId;
  let d = ok(call(LEADER, 'api_getTask', tid));
  assert.ok(!d.task.assigneeEmail && d.permissions.canUpload && d.permissions.canDeliver);
  assert.ok(!ok(call(LEADER, 'api_getTask', tid)).permissions.canShareWork, 'nothing to share before anyone is on it');
  err(call(LEADER, 'api_leaderDeliver', tid, []), 'VALIDATION');
  const v1 = upload(LEADER, { kind: 'version', taskId: tid, title: 'Label front' }, 'f.png', png(200)).versionId;
  const v2 = upload(LEADER, { kind: 'version', taskId: tid, title: 'Label back' }, 'b.png', png(200)).versionId;
  const n0 = state.mail.length;
  const r = ok(call(LEADER, 'api_leaderDeliver', tid, [v1, v2]));
  assert.strictEqual(r.approved, 2);
  d = ok(call(LEADER, 'api_getTask', tid));
  assert.strictEqual(d.task.status, 'Completed'); assert.strictEqual(d.task.assigneeEmail, LEADER);
  assert.ok(d.deliverables.every(x => x.status === 'Approved'));
  const m = state.mail.slice(n0).filter(x => x.to === 'ritu@example.org');
  assert.strictEqual(m.length, 1); assert.ok(/Google Drive link/.test(m[0].subject));
  // designers can't use it
  const t2 = ok(call(LEADER, 'api_createDirectTask', { title: 'X', assigneeEmail: A, dueDate: future(3), quantity: 1 })).taskId;
  err(call(A, 'api_leaderDeliver', t2, []), 'FORBIDDEN');
});

scenario('Leader closes a request: with nothing done (cancelled) or part done (completes, Drive link); requester told once', () => {
  const s1 = ok(call('', 'api_submitRequirement', { requesterName: 'Om', department: 'Sales', email: 'om@example.org', brief: 'Not needed any more', preferredDate: future(3), quantity: 1 }));
  const t1 = ok(call(LEADER, 'api_listTasks', {})).find(x => x.requirementId === s1.requirementId).taskId;
  ok(call(LEADER, 'api_assignTask', t1, { assigneeEmail: A, dueDate: future(3), priority: 'Low' }));
  err(call(A, 'api_closeRequest', s1.requirementId, { reason: 'dup' }), 'FORBIDDEN');
  err(call(LEADER, 'api_closeRequest', s1.requirementId, { reason: '' }), 'VALIDATION');
  let n0 = state.mail.length;
  const c1 = ok(call(LEADER, 'api_closeRequest', s1.requirementId, { reason: 'Campaign dropped' }));
  assert.deepStrictEqual([c1.completed, c1.cancelled], [0, 1]);
  assert.strictEqual(ok(call(LEADER, 'api_getTask', t1)).task.status, 'Cancelled');
  const om = state.mail.slice(n0).filter(x => x.to === 'om@example.org');
  assert.strictEqual(om.length, 1); assert.ok(/closed/.test(om[0].subject) && /Campaign dropped/.test(om[0].body));
  assert.ok(ok(call(A, 'api_getNotifications')).items.some(x => /Closed:/.test(x.title)));
  const my = ok(call('', 'api_getMyRequests', s1.trackToken)).requests.find(x => x.requirementId === s1.requirementId);
  assert.strictEqual(my.status, 'Closed'); assert.strictEqual(my.closedReason, 'Campaign dropped'); assert.ok(!my.canEdit && !my.canReopen);
  err(call(LEADER, 'api_closeRequest', s1.requirementId, { reason: 'again' }), 'INVALID_STATE');
  // part done: 1 of 3 approved → that task completes, files linked, no separate "ready" email
  const s2 = ok(call('', 'api_submitRequirement', { requesterName: 'Om', department: 'Sales', email: 'om@example.org', brief: 'Three posts', preferredDate: future(3), quantity: 3 }));
  const t2 = ok(call(LEADER, 'api_listTasks', {})).find(x => x.requirementId === s2.requirementId).taskId;
  ok(call(LEADER, 'api_assignTask', t2, { assigneeEmail: A, dueDate: future(3), priority: 'Low' }));
  const v = upload(A, { kind: 'version', taskId: t2, title: 'Post 1' }, 'p.png', png(200)).versionId;
  const w = upload(A, { kind: 'version', taskId: t2, title: 'Post 2' }, 'q.png', png(200)).versionId;
  ok(call(A, 'api_submitForApproval', t2, [v, w])); ok(call(LEADER, 'api_leaderDecision', v, 'approved', ''));
  n0 = state.mail.length;
  const c2 = ok(call(LEADER, 'api_closeRequest', t2, { reason: 'One is enough' }));
  assert.deepStrictEqual([c2.completed, c2.cancelled], [1, 0]);
  assert.strictEqual(ok(call(LEADER, 'api_getTask', t2)).task.status, 'Completed');
  const om2 = state.mail.slice(n0).filter(x => x.to === 'om@example.org');
  assert.strictEqual(om2.length, 1, 'only the closure email'); assert.ok(/drive\.google\.com/.test(om2[0].body));
  assert.ok(!env.ctx.dbFind_('ApprovalRequests', x => x.versionId === w && x.status === 'Open').length, 'pending one no longer waits');
  // quiet close
  const s3 = ok(call('', 'api_submitRequirement', { requesterName: 'Om', department: 'Sales', email: 'om@example.org', brief: 'Quiet close', preferredDate: future(3), quantity: 1 }));
  n0 = state.mail.length;
  ok(call(LEADER, 'api_closeRequest', s3.requirementId, { reason: 'Spam', notify: false }));
  assert.ok(!state.mail.slice(n0).some(x => x.to === 'om@example.org'));
});

scenario('Designer shares part of their task with teammates: same request & folder; limits; leader told; switchable', () => {
  const d0 = ok(call(LEADER, 'api_createDirectTask', { title: 'Diwali Meta ads', assigneeEmail: A, dueDate: future(5), quantity: 10, fixedPoints: 50 }));
  const v = upload(A, { kind: 'version', taskId: d0.taskId, title: 'Ad 1' }, 'a1.png', png(200)).versionId;
  err(call(A, 'api_shareWork', d0.taskId, { parts: [{ assigneeEmail: B, count: 10 }] }), 'VALIDATION');
  err(call(A, 'api_shareWork', d0.taskId, { parts: [{ assigneeEmail: A, count: 2 }] }), 'VALIDATION');
  err(call(B, 'api_shareWork', d0.taskId, { parts: [{ assigneeEmail: B, count: 2 }] }), 'NOT_FOUND');
  const r = ok(call(A, 'api_shareWork', d0.taskId, { parts: [{ assigneeEmail: B, count: 4, note: 'Take the story sizes' }] }));
  assert.strictEqual(r.kept, 6); assert.strictEqual(r.taskIds.length, 1);
  const mine = ok(call(A, 'api_getTask', d0.taskId)).task, help = ok(call(B, 'api_getTask', r.taskIds[0])).task;
  assert.strictEqual(mine.deliverablesRequired, '6'); assert.strictEqual(help.deliverablesRequired, '4');
  assert.strictEqual(ok(call(LEADER, 'api_getTask', r.taskIds[0])).task.assigneeEmail, B); assert.strictEqual(help.requirementId, mine.requirementId, 'same request → same Drive folder');
  assert.strictEqual(help.dueDate, mine.dueDate);
  assert.strictEqual(Number(mine.fixedPoints) + Number(help.fixedPoints), 50, 'fixed points split, not doubled');
  assert.ok(ok(call(B, 'api_getNotifications')).items.some(x => /help/.test(x.body)));
  assert.ok(ok(call(LEADER, 'api_getNotifications')).items.some(x => /shared work/.test(x.title)));
  assert.ok(ok(call(A, 'api_getTask', d0.taskId)).activity.some(a => a.action === 'shared_work'));
  // switched off → designers ask the leader
  ok(call(LEADER, 'api_saveSettings', { designersCanShare: false })); env.ctx.SETTINGS_MEMO_ = null;
  assert.ok(!ok(call(A, 'api_getTask', d0.taskId)).permissions.canShareWork);
  err(call(A, 'api_shareWork', d0.taskId, { parts: [{ assigneeEmail: B, count: 1 }] }), 'FORBIDDEN');
  ok(call(LEADER, 'api_saveSettings', { designersCanShare: true })); env.ctx.SETTINGS_MEMO_ = null;
});

scenario('Designer reopens their own finished task to replace a file; no reopen bonus for that; leader told; switchable', () => {
  ok(call(LEADER, 'api_saveSettings', { pointsReopen: 15 })); env.ctx.SETTINGS_MEMO_ = null;
  const d = ok(call(LEADER, 'api_createDirectTask', { title: 'Honey label', assigneeEmail: A, dueDate: future(3), quantity: 1 }));
  const v = upload(A, { kind: 'version', taskId: d.taskId, title: 'Label' }, 'l.png', png(200));
  ok(call(A, 'api_submitForApproval', d.taskId, [v.versionId])); ok(call(LEADER, 'api_leaderDecision', v.versionId, 'approved', ''));
  assert.ok(ok(call(A, 'api_getTask', d.taskId)).permissions.canReopen);
  const before = ok(call(A, 'api_listRewards')).me.breakdown.reopen;
  ok(call(A, 'api_reopenTask', d.taskId, { reason: 'Fixing the barcode position', dueDate: future(1) }));
  assert.strictEqual(ok(call(A, 'api_getTask', d.taskId)).task.status, 'Changes Requested');
  assert.ok(ok(call(LEADER, 'api_getNotifications')).items.some(x => /reopened/.test(x.title)));
  const v2 = upload(A, { kind: 'version', taskId: d.taskId, deliverableId: v.deliverableId }, 'l2.png', png(200)).versionId;
  ok(call(A, 'api_submitForApproval', d.taskId, [v2])); ok(call(LEADER, 'api_leaderDecision', v2, 'approved', ''));
  assert.strictEqual(ok(call(A, 'api_getTask', d.taskId)).task.status, 'Completed');
  assert.strictEqual(ok(call(A, 'api_listRewards')).me.breakdown.reopen, before, 'no bonus for reopening your own work');
  ok(call(LEADER, 'api_saveSettings', { designersCanReopen: false })); env.ctx.SETTINGS_MEMO_ = null;
  assert.ok(!ok(call(A, 'api_getTask', d.taskId)).permissions.canReopen);
  err(call(A, 'api_reopenTask', d.taskId, { reason: 'one more change', dueDate: future(1) }), 'FORBIDDEN');
  ok(call(LEADER, 'api_saveSettings', { designersCanReopen: true })); env.ctx.SETTINGS_MEMO_ = null;
});

scenario('Campaign chosen while assigning or dividing: existing, new, none; files follow', () => {
  const mk = (n) => {
    const sub = ok(call('', 'api_submitRequirement', { requesterName: 'Ila', department: 'NDP', email: 'ila@example.org', brief: 'Oil packaging ' + n, preferredDate: future(5), quantity: 2 }));
    return ok(call(LEADER, 'api_listTasks', {})).find(x => x.requirementId === sub.requirementId);
  };
  const camp = ok(call(LEADER, 'api_saveCampaign', { name: 'Oil Relaunch' }));
  // existing campaign
  const t1 = mk(1);
  ok(call(LEADER, 'api_assignTask', t1.taskId, { assigneeEmail: A, dueDate: future(4), priority: 'High', campaignId: camp.campaignId }));
  assert.strictEqual(ok(call(LEADER, 'api_getTask', t1.taskId)).campaign.campaignId, camp.campaignId);
  // new campaign, created on the spot (same name again → same campaign)
  const t2 = mk(2);
  ok(call(LEADER, 'api_assignTask', t2.taskId, { assigneeEmail: A, dueDate: future(4), priority: 'High', newCampaign: 'Ghee Winter' }));
  const g = ok(call(LEADER, 'api_listCampaigns')).filter(c => c.name === 'Ghee Winter');
  assert.strictEqual(g.length, 1);
  assert.strictEqual(ok(call(LEADER, 'api_getTask', t2.taskId)).campaign.name, 'Ghee Winter');
  // reassigning without touching the campaign keeps it; '' takes it out
  ok(call(LEADER, 'api_assignTask', t2.taskId, { assigneeEmail: B, dueDate: future(4), priority: 'High' }));
  assert.strictEqual(ok(call(LEADER, 'api_getTask', t2.taskId)).campaign.name, 'Ghee Winter');
  ok(call(LEADER, 'api_assignTask', t2.taskId, { assigneeEmail: B, dueDate: future(4), priority: 'High', campaignId: '' }));
  assert.strictEqual(ok(call(LEADER, 'api_getTask', t2.taskId)).campaign, null);
  err(call(LEADER, 'api_assignTask', t2.taskId, { assigneeEmail: B, dueDate: future(4), priority: 'High', campaignId: 'CMP-NOPE' }), 'NOT_FOUND');
  // divide straight into a campaign: every part is in it
  const t3 = mk(3);
  const parts = ok(call(LEADER, 'api_divideTask', t3.taskId, { parts: [{ assigneeEmail: A, count: 1 }, { assigneeEmail: B, count: 1 }], dueDate: future(4), priority: 'High', campaignId: camp.campaignId })).taskIds;
  parts.forEach(id => assert.strictEqual(ok(call(LEADER, 'api_getTask', id)).campaign.campaignId, camp.campaignId));
  // approved files land in the campaign folder
  const v = upload(A, { kind: 'version', taskId: t1.taskId, title: 'Mustard 1L' }, 'm.png', png(200)).versionId;
  ok(call(A, 'api_submitForApproval', t1.taskId, [v])); ok(call(LEADER, 'api_leaderDecision', v, 'approved', ''));
  assert.strictEqual(ok(call(LEADER, 'api_finalFolder', camp.campaignId, false)).total, 1);
});

scenario('Voice / video notes on the request form: a note can replace the typed brief; formats checked; team can play it', () => {
  const webm = n => { const b = crypto.randomBytes(n); b[0] = 0x1A; b[1] = 0x45; b[2] = 0xDF; b[3] = 0xA3; return b; };
  // no brief and no note → refused; no brief + a voice note → fine
  err(call('', 'api_submitRequirement', { requesterName: 'Ila', department: 'NDP', email: 'ila@example.org', brief: '', preferredDate: future(4), quantity: 1 }), 'VALIDATION');
  const sub = ok(call('', 'api_submitRequirement', { requesterName: 'Ila', department: 'NDP', email: 'ila@example.org', brief: '', preferredDate: future(4), quantity: 1, mediaNotes: 2 }));
  // even if the leader's saved file list doesn't include audio/video, notes are accepted
  ok(call(LEADER, 'api_saveSettings', { publicExtensions: ['png', 'jpg', 'pdf'] })); env.ctx.SETTINGS_MEMO_ = null;
  const v1 = upload('', { kind: 'reference', ticket: sub.uploadTicket }, 'Voice note 1.webm', webm(4000));
  const mp4 = crypto.randomBytes(5000); mp4.write('ftypisom', 4);
  upload('', { kind: 'reference', ticket: sub.uploadTicket }, 'Video note 1.mp4', mp4);
  // a file pretending to be a recording is refused
  const bad = ok(call('', 'api_startUpload', { kind: 'reference', ticket: sub.uploadTicket, fileName: 'Voice note 2.webm', size: 2000 }));
  err(call('', 'api_uploadChunk', bad.uploadId, 0, crypto.randomBytes(2000).toString('base64')));
  ok(call('', 'api_finalizeRequirement', sub.uploadTicket));
  const tid = ok(call(LEADER, 'api_listTasks', {})).find(x => x.requirementId === sub.requirementId).taskId;
  const d = ok(call(LEADER, 'api_getTask', tid));
  assert.ok(/voice \/ video note/.test(d.task.brief), 'brief says to listen to the note');
  const notes = d.attachments.filter(a => /note/i.test(a.fileName));
  assert.strictEqual(notes.length, 2);
  const f = ok(call(LEADER, 'api_getAsset', 'attachment', notes.find(a => /webm$/.test(a.fileName)).attachmentId, 'original'));
  assert.strictEqual(f.mimeType, 'video/webm'); assert.ok(f.base64.length > 100);
  ok(call(LEADER, 'api_saveSettings', { publicExtensions: ['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg', 'pdf', 'docx', 'pptx', 'xlsx', 'txt', 'zip'] })); env.ctx.SETTINGS_MEMO_ = null;
});

scenario('After an update, a page that only reads data creates new tables itself (no setup() needed)', () => {
  const ss = state.spreadsheets[state.props.SPREADSHEET_ID];
  const sheets = ss.sheets || ss.api && null;
  delete state.spreadsheets[state.props.SPREADSHEET_ID].sheets.Campaigns;
  env.ctx.DB_CACHE_ = {}; state.cache.clear();
  const list = ok(call(LEADER, 'api_listCampaigns'));
  assert.ok(Array.isArray(list));
  assert.ok(state.spreadsheets[state.props.SPREADSHEET_ID].sheets.Campaigns, 'sheet recreated');
});

scenario('Approvals: bulk reject / changes, delete with history, campaign boxes', () => {
  const mk = (qty, title) => {
    const s = ok(call('', 'api_submitRequirement', { requesterName: 'Bulk2', department: 'Sales', email: 'bulk2@example.org', brief: title, preferredDate: future(3), quantity: qty }));
    const tid = ok(call(LEADER, 'api_listTasks', {})).find(x => x.requirementId === s.requirementId).taskId;
    ok(call(LEADER, 'api_assignTask', tid, { assigneeEmail: A, dueDate: future(3), priority: 'High' }));
    const ids = [];
    for (let i = 0; i < qty; i++) ids.push(upload(A, { kind: 'version', taskId: tid, title: title + ' ' + i }, 'c' + i + '.png', png(500)).versionId);
    ok(call(A, 'api_submitForApproval', tid, ids));
    return { s, tid, ids };
  };
  const x = mk(4, 'NYX'), y = mk(2, 'NYY');
  ok(call(LEADER, 'api_setTasksCampaign', [x.tid], '', 'New Year Sale'));
  // campaign shows on rows and in the filter boxes, with "No campaign" for the rest
  const rows = ok(call(LEADER, 'api_listApprovals', 'open'));
  assert.strictEqual(rows.find(r => r.versionId === x.ids[0]).campaignName, 'New Year Sale');
  assert.strictEqual(rows.find(r => r.versionId === y.ids[0]).campaignId, '');
  let boxes = ok(call(LEADER, 'api_approvalCampaigns'));
  const ny = boxes.find(b => b.name === 'New Year Sale');
  assert.strictEqual(ny.waiting, 4); assert.strictEqual(ny.required, 4); assert.strictEqual(ny.approved, 0);
  assert.ok(boxes.find(b => b.campaignId === '').waiting >= 2);
  err(call(A, 'api_approvalCampaigns'), 'FORBIDDEN');
  // one comment for many: changes needs a reason
  err(call(A, 'api_leaderDecideMany', x.ids, 'changes', 'Fix the logo on all'), 'FORBIDDEN');
  err(call(LEADER, 'api_leaderDecideMany', x.ids, 'changes', ''), 'VALIDATION');
  const ch = ok(call(LEADER, 'api_leaderDecideMany', x.ids.slice(0, 2), 'changes', 'Logo too small on all of these'));
  assert.strictEqual(ch.done, 2);
  const mineN = env.ctx.dbFind_('Notifications', n => n.recipientEmail === A && n.route === 'task/' + x.tid && /Changes requested/.test(n.title));
  assert.strictEqual(mineN.length, 1, 'one message per task');
  assert.ok(/\(2 creatives\)/.test(mineN[0].title) && /Logo too small/.test(mineN[0].body));
  assert.strictEqual(ok(call(LEADER, 'api_getTask', x.tid)).task.status, 'Changes Requested');
  const rj = ok(call(LEADER, 'api_leaderDecideMany', [x.ids[2], x.ids[0]], 'rejected', 'Wrong product shot'));
  assert.strictEqual(rj.done, 1); assert.strictEqual(rj.skipped.length, 1, 'already decided is skipped');
  const ap = ok(call(LEADER, 'api_leaderDecideMany', [x.ids[3]], 'approved', ''));
  assert.strictEqual(ap.done, 1);
  boxes = ok(call(LEADER, 'api_approvalCampaigns'));
  assert.strictEqual(boxes.find(b => b.name === 'New Year Sale').waiting, 0);
  assert.strictEqual(boxes.find(b => b.name === 'New Year Sale').approved, 1);
  // delete: a creative and its whole history go; the other creatives stay
  const link = ok(call(LEADER, 'api_createBatchLink', y.ids, 'Y set'));
  err(call(A, 'api_deleteCreatives', [y.ids[0]]), 'FORBIDDEN');
  const fileId = env.ctx.dbGet_('CreativeVersions', y.ids[0]).fileId;
  const dl = ok(call(LEADER, 'api_deleteCreatives', [y.ids[0], x.ids[0]]));
  assert.strictEqual(dl.deleted, 2);
  assert.ok(!env.ctx.dbGet_('CreativeVersions', y.ids[0]));
  assert.ok(!ok(call(LEADER, 'api_listApprovals', 'all')).some(r => r.versionId === y.ids[0] || r.versionId === x.ids[0]));
  const ty = ok(call(LEADER, 'api_getTask', y.tid));
  assert.strictEqual(ty.deliverables.length, 1);
  assert.ok(!ty.activity || !ty.activity.some(a => String(a.toValue || '').startsWith('NYY 0 · V')), 'history lines gone');
  const tx = ok(call(LEADER, 'api_getTask', x.tid));
  assert.strictEqual(tx.deliverables.length, 3);
  assert.ok(state.files[fileId] ? state.files[fileId].trashed : true, 'file trashed');
  const batch = env.ctx.dbFind_('ReviewBatches', b => b.title === 'Y set')[0];
  assert.strictEqual(String(batch.versionIds), y.ids[1]);
  err(call(LEADER, 'api_deleteCreatives', [y.ids[0]]), 'NOT_FOUND');
  assert.ok(link);
});

scenario('Pages render: public form, review, app shell, no-access', () => {
  const pub = env.ctx.doGet({ parameter: {} });
  state.currentUser = '';
  const form = env.ctx.doGet({ parameter: {} });
  assert.ok(form.html.includes('Request a creative') && form.html.includes('function api('));
  const rv = env.ctx.doGet({ parameter: { p: 'review', t: '<script>' } });
  assert.ok(rv.html.includes('var BOOT = {"token":""}'));
  state.currentUser = A;
  env.ctx.DB_CACHE_ = {};
  const app = env.ctx.doGet({ parameter: { p: 'app', r: 'task/GFX-2026-0001"></script>' } });
  assert.ok(app.html.includes('startApp'));
  assert.ok(!app.html.includes('"></script>"'));
  state.currentUser = 'stranger@rosierfoods.com';
  env.ctx.DB_CACHE_ = {};
  const no = env.ctx.doGet({ parameter: { p: 'app' } });
  assert.ok(no.html.includes('stranger@rosierfoods.com'));
  ['Form', 'Review', 'Batch', 'Share', 'App', 'NoAccess'].forEach(n => {
    const html = env.ctx.doGet({ parameter: n === 'Review' ? { p: 'review' } : n === 'Batch' ? { p: 'batch' } : n === 'Share' ? { p: 'share' } : n === 'NoAccess' ? { p: 'app' } : {} }).html;
    const scripts = html.match(/<script>([\s\S]*?)<\/script>/g) || [];
    scripts.forEach(s => { new Function(s.replace(/^<script>|<\/script>$/g, '')); }); // syntax check every inline script
  });
});

console.log('\nAcceptance scenarios\n' + results.join('\n') + '\n\n' + passed + '/' + results.length + ' passed');
