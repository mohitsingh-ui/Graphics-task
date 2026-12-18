/**
 * Approvals.gs — submitting versions for approval, review links and decisions.
 *
 * Review links: a 256-bit random token per link. Only its SHA-256 hash is
 * stored (ReviewTokens), with expiry and revocation. A token is scoped to
 * one approval request = one creative version. When a decision is made, or
 * a newer version is submitted, every token of that request stops working.
 */

function reviewUrl_(token) {
  var base = settings_().publicUrl;
  if (!base) { try { base = ScriptApp.getService().getUrl(); } catch (e) { base = ''; } }
  return base + '?p=review&t=' + token;
}

function issueToken_(requestId, actor) {
  var token = randomToken_();
  var days = Math.max(1, Math.min(90, Number(settings_().tokenExpiryDays) || 14));
  dbInsert_('ReviewTokens', {
    tokenId: 'TOK-' + uuid_(), requestId: requestId, tokenHash: sha256_(token), createdBy: actor ? actor.email || actor : 'system',
    createdAt: nowIso_(), expiresAt: new Date(Date.now() + days * 864e5).toISOString(), revokedAt: '', revokeReason: '', lastOpenedAt: ''
  });
  return token;
}

function revokeTokens_(requestId, reason) {
  dbFind_('ReviewTokens', function (k) { return k.requestId === requestId && !k.revokedAt; })
    .forEach(function (k) { dbUpdate_('ReviewTokens', k.tokenId, { revokedAt: nowIso_(), revokeReason: reason }); });
}

/** Supersede open requests for a deliverable (new version submitted). */
function supersedeOpenRequests_(deliverableId, exceptRequestId) {
  dbFind_('ApprovalRequests', function (r) {
    return r.deliverableId === deliverableId && r.status === 'Open' && r.requestId !== exceptRequestId;
  }).forEach(function (r) {
    dbUpdate_('ApprovalRequests', r.requestId, { status: 'Superseded', closedAt: nowIso_() });
    revokeTokens_(r.requestId, 'superseded');
    var v = dbGet_('CreativeVersions', r.versionId);
    if (v && v.status === VSTATUS.AWAITING) dbUpdate_('CreativeVersions', v.versionId, { status: VSTATUS.SUPERSEDED });
  });
}

function closeOpenRequests_(taskId, reason) {
  dbFind_('ApprovalRequests', function (r) { return r.taskId === taskId && r.status === 'Open'; }).forEach(function (r) {
    dbUpdate_('ApprovalRequests', r.requestId, { status: 'Cancelled', closedAt: nowIso_() });
    revokeTokens_(r.requestId, reason || 'cancelled');
  });
}

/**
 * Submit draft versions for approval. If versionIds is empty, every draft on
 * the task is submitted. Returns review links only to leaders.
 */
function api_submitForApproval(taskId, versionIds) {
  return respond_(function () {
    var u = currentUser_();
    return withLock_(function () {
      var task = requireTask_(u, taskId);
      if (!taskPermissions_(u, task).canUpload) throw AppError_('INVALID_STATE', 'This task can’t be submitted while it is ' + task.status.toLowerCase() + '.');
      var wanted = Array.isArray(versionIds) && versionIds.length ? versionIds : null;
      var drafts = dbFind_('CreativeVersions', function (v) {
        return v.taskId === task.taskId && v.status === VSTATUS.DRAFT && (!wanted || wanted.indexOf(v.versionId) !== -1);
      });
      if (!drafts.length) throw AppError_('VALIDATION', 'Upload a creative first — there’s nothing new to submit.');

      var links = [], lines = [];
      drafts.forEach(function (v) {
        var d = dbGet_('CreativeSubmissions', v.deliverableId);
        var requestId = 'APR-' + uuid_();
        supersedeOpenRequests_(d.deliverableId, null);
        dbInsert_('ApprovalRequests', { requestId: requestId, versionId: v.versionId, deliverableId: d.deliverableId,
          taskId: task.taskId, status: 'Open', createdBy: u.email, createdAt: nowIso_(), closedAt: '' });
        dbUpdate_('CreativeVersions', v.versionId, { status: VSTATUS.AWAITING, submittedAt: nowIso_() });
        // A new version after approval needs a fresh approval; the old approval stays on record.
        dbUpdate_('CreativeSubmissions', d.deliverableId, { status: DSTATUS.AWAITING, updatedAt: nowIso_() });
        var token = issueToken_(requestId, u);
        var url = reviewUrl_(token);
        links.push({ versionId: v.versionId, deliverable: d.title, versionNo: v.versionNo, url: url });
        lines.push('• ' + d.title + ' (V' + v.versionNo + '): ' + url);
        logActivity_(task.taskId, u, 'submitted', '', d.title + ' · V' + v.versionNo, '', 'team');
      });
      recomputeTaskStatus_(task.taskId, u);

      var leaders = leaderEmails_();
      notify_(leaders, 'approval_submitted', 'Ready for approval: ' + task.title,
        (isLeader_(u) ? 'Submitted' : displayName_(u.email) + ' submitted') + ' ' + drafts.length + ' creative(s) for ' + task.taskId + '.\n\nReview links:\n' + lines.join('\n'),
        'task/' + task.taskId);

      var s = settings_();
      var req = dbGet_('Requirements', task.requirementId);
      if (s.sendReviewLinkToRequester && req && requesterEmails_(req).length) {
        mailRequesters_(req, 'req_review_mail', 'Please review: ' + task.title,
          'Hi ' + req.requesterName + ',\n\nThe graphics team has creative(s) ready for your approval on "' + req.title + '" (' + req.requirementId + ').\n\n' +
          lines.join('\n') + '\n\nOpen each link to approve it or ask for changes. Links expire in ' + s.tokenExpiryDays + ' days.', null);
      }
      return { submitted: drafts.length, links: isLeader_(u) ? links : [] };
    });
  });
}

/** Leader: create an additional review link for a version's open request. */
function api_createReviewLink(versionId) {
  return respond_(function () {
    var u = requireLeader_();
    return withLock_(function () {
      var r = dbFind_('ApprovalRequests', function (x) { return x.versionId === versionId && x.status === 'Open'; })[0];
      if (!r) throw AppError_('INVALID_STATE', 'This version isn’t waiting for approval.');
      var token = issueToken_(r.requestId, u);
      logActivity_(r.taskId, u, 'link_created', '', '', 'New review link created', 'leader');
      return { url: reviewUrl_(token), expiresInDays: settings_().tokenExpiryDays };
    });
  });
}

/** Leader: revoke every active review link for a version. */
function api_revokeReviewLinks(versionId) {
  return respond_(function () {
    var u = requireLeader_();
    return withLock_(function () {
      var reqs = dbFind_('ApprovalRequests', function (x) { return x.versionId === versionId; });
      if (!reqs.length) throw AppError_('NOT_FOUND', 'No review links for this version.');
      reqs.forEach(function (r) { revokeTokens_(r.requestId, 'revoked by leader'); });
      logActivity_(reqs[0].taskId, u, 'link_revoked', '', '', 'Review links revoked', 'leader');
      return true;
    });
  });
}

/** Leader approves / requests changes from inside the portal. */
function api_leaderDecision(versionId, decision, comment) {
  return respond_(function () {
    var u = requireLeader_();
    decision = oneOf_(String(decision || ''), DECISIONS, 'Decision');
    comment = str_(comment, 4000, 'Feedback', decision === 'changes' || decision === 'rejected');
    return withLock_(function () {
      var r = dbFind_('ApprovalRequests', function (x) { return x.versionId === versionId && x.status === 'Open'; })[0];
      if (!r) throw AppError_('ALREADY_DECIDED', 'This version is no longer waiting for approval.');
      // Team leaders may approve their own work.
      applyDecision_(r, decision, comment, { name: u.name, email: u.email }, 'portal', u);
      return { status: dbGet_('Tasks', r.taskId).status };
    });
  });
}

/** Who gets the approval / changes email: the designer who made the version and the current assignee (not whoever decided). */
function designerRecipients_(task, v, actor) {
  var me = actor && actor.email ? String(actor.email).toLowerCase() : '';
  return [v.uploadedBy, task.assigneeEmail].map(function (e) { return String(e || '').toLowerCase(); })
    .filter(function (e, i, a) { return e && e !== me && a.indexOf(e) === i; });
}

/** Records a decision. Caller holds the lock and has verified the request is Open. */
function applyDecision_(request, decision, comment, reviewer, channel, actor, opts) {
  var now = nowIso_();
  var v = dbGet_('CreativeVersions', request.versionId);
  var d = dbGet_('CreativeSubmissions', request.deliverableId);
  var task = dbGet_('Tasks', request.taskId);

  dbUpdate_('ApprovalRequests', request.requestId, { status: 'Decided', closedAt: now });
  revokeTokens_(request.requestId, 'used');
  dbInsert_('ApprovalDecisions', {
    decisionId: 'DEC-' + uuid_(), requestId: request.requestId, versionId: v.versionId, deliverableId: d.deliverableId,
    taskId: task.taskId, decision: decision, comment: comment || '', reviewerName: reviewer.name || '',
    reviewerEmail: reviewer.email || '', channel: channel, decidedBy: actor && actor.email ? actor.email : '', decidedAt: now
  });

  if (decision === 'approved') {
    // The approved copy goes into the request's shared folder, in a sub-folder for its kind of creative.
    var copyId = fileApprovedCopy_(task, d, v);
    dbUpdate_('CreativeVersions', v.versionId, { status: VSTATUS.APPROVED, approvedFileId: copyId });
    dbUpdate_('CreativeSubmissions', d.deliverableId, { status: DSTATUS.APPROVED, approvedVersionId: v.versionId, updatedAt: now });
  } else if (decision === 'rejected') {
    dbUpdate_('CreativeVersions', v.versionId, { status: VSTATUS.REJECTED });
    dbUpdate_('CreativeSubmissions', d.deliverableId, { status: DSTATUS.REJECTED, updatedAt: now });
  } else if (decision === 'skipped') {
    // Not selected: another option was chosen. Neutral — no points, no penalty, doesn't hold the task up.
    dbUpdate_('CreativeVersions', v.versionId, { status: VSTATUS.SKIPPED });
    // If an earlier version of this creative was approved, that one stays the final file.
    var keep = d.approvedVersionId && dbGet_('CreativeVersions', d.approvedVersionId);
    dbUpdate_('CreativeSubmissions', d.deliverableId, { status: keep && keep.status === VSTATUS.APPROVED ? DSTATUS.APPROVED : DSTATUS.SKIPPED, updatedAt: now });
  } else {
    dbUpdate_('CreativeVersions', v.versionId, { status: VSTATUS.CHANGES });
    dbUpdate_('CreativeSubmissions', d.deliverableId, { status: DSTATUS.CHANGES, updatedAt: now });
  }

  var label = decision === 'approved' ? 'Approved' : decision === 'rejected' ? 'Rejected' : decision === 'skipped' ? 'Not selected' : 'Changes requested';
  var action = decision === 'approved' ? 'approved' : decision === 'rejected' ? 'rejected' : decision === 'skipped' ? 'not_selected' : 'changes_requested';
  logActivity_(task.taskId, channel === 'public' ? 'reviewer' : actor, action, '', d.title + ' · V' + v.versionNo, comment || '', 'team');

  if (opts && opts.quiet) { recomputeTaskStatus_(task.taskId, 'system'); return { task: task, d: d, v: v }; }
  var who = reviewer.name ? reviewer.name + (reviewer.email ? ' (' + reviewer.email + ')' : '') : 'An anonymous reviewer';
  var title = label + ': ' + d.title + ' V' + v.versionNo;
  var mail = designerRecipients_(task, v, actor);
  // Email goes only to the designer. Leaders just see it in the portal's bell.
  var ntype = decision === 'approved' ? 'creative_approved' : decision === 'rejected' ? 'creative_rejected' : decision === 'skipped' ? 'creative_skipped' : 'changes_requested';
  if (decision === 'skipped') {
    // Bell only, no email: it's not bad news.
    notify_(mail, ntype, title, 'The reviewer picked another option. No points lost.' + (comment ? '\n\n“' + comment + '”' : ''), 'task/' + task.taskId, false);
    recomputeTaskStatus_(task.taskId, 'system');
    return { task: task, d: d, v: v };
  }
  notify_(mail, ntype, title,
    (decision === 'approved' ? 'Nice work — this creative is approved.' : decision === 'rejected' ? 'This creative won’t be used.\n\nReason: ' + comment +
      '\n\nIf the task still needs more creatives, upload a new one.' : 'Feedback from the reviewer:\n\n' + comment), 'task/' + task.taskId, true);
  notify_(leaderEmails_().filter(function (e) { return mail.indexOf(e) === -1; }), ntype,
    title, who + ' — ' + task.taskId + (comment ? '\n\n“' + comment + '”' : ''), 'task/' + task.taskId, false);
  recomputeTaskStatus_(task.taskId, 'system');
  return { task: task, d: d, v: v };
}

/**
 * Approves many creatives in one go. pick(versionId) returns the open request
 * or throws; skips anything already decided. One summary notification per task.
 * Caller holds the lock.
 */
function approveMany_(versionIds, comment, reviewer, channel, actor, pick) {
  var byTask = {}, approved = 0, skipped = [];
  versionIds.forEach(function (id) {
    var r;
    try { r = pick(id); } catch (e) { skipped.push({ versionId: id, reason: e.message || 'Skipped' }); return; }
    var res = applyDecision_(r, 'approved', comment, reviewer, channel, actor, { quiet: true });
    approved++;
    var g = (byTask[res.task.taskId] = byTask[res.task.taskId] || { task: res.task, titles: [], versions: [] });
    g.titles.push(res.d.title + ' V' + res.v.versionNo); g.versions.push(res.v);
  });
  var who = reviewer.name ? reviewer.name + (reviewer.email ? ' (' + reviewer.email + ')' : '') : 'An anonymous reviewer';
  Object.keys(byTask).forEach(function (tid) {
    var g = byTask[tid], n = g.titles.length, list = g.titles.join('\n');
    var title = 'Approved ' + n + ' creative' + (n > 1 ? 's' : '') + ': ' + g.task.title;
    var mail = [];
    g.versions.forEach(function (v) { designerRecipients_(g.task, v, actor).forEach(function (e) { if (mail.indexOf(e) === -1) mail.push(e); }); });
    notify_(mail, 'creative_approved', title, 'Nice work — these are approved:\n' + list + (comment ? '\n\n“' + comment + '”' : ''), 'task/' + tid, true);
    notify_(leaderEmails_().filter(function (e) { return mail.indexOf(e) === -1 && (!actor || e !== actor.email); }), 'creative_approved',
      title, who + ' — ' + tid + '\n\n' + list + (comment ? '\n\n“' + comment + '”' : ''), 'task/' + tid, false);
  });
  return { approved: approved, skipped: skipped };
}

/** Leader approves many creatives at once (max 60 per call). */
function api_leaderApproveMany(versionIds, comment) {
  return respond_(function () {
    var u = requireLeader_();
    var ids = (Array.isArray(versionIds) ? versionIds : []).map(String).filter(function (x, i, a) { return x && a.indexOf(x) === i; });
    if (!ids.length) throw AppError_('VALIDATION', 'Select at least one creative.');
    if (ids.length > 60) throw AppError_('VALIDATION', 'Approve up to 60 at a time.');
    comment = str_(comment, 4000, 'Feedback', false);
    return withLock_(function () {
      return approveMany_(ids, comment, { name: u.name, email: u.email }, 'portal', u, function (id) {
        var r = dbFind_('ApprovalRequests', function (x) { return x.versionId === id && x.status === 'Open'; })[0];
        if (!r) throw AppError_('ALREADY_DECIDED', 'No longer waiting for approval.');
        return r;
      });
    });
  });
}

/** Leader: open approval requests with context, for the Approvals page. */
function api_listApprovals(scope) {
  return respond_(function () {
    requireLeader_();
    var rows = dbAll_('ApprovalRequests');
    if (scope !== 'all') rows = rows.filter(function (r) { return r.status === 'Open'; });
    else rows = rows.slice(-200);
    return rows.sort(function (a, b) { return a.createdAt < b.createdAt ? 1 : -1; }).map(approvalRowDto_);
  });
}

function approvalRowDto_(r) {
  var v = dbGet_('CreativeVersions', r.versionId) || {};
  var d = dbGet_('CreativeSubmissions', r.deliverableId) || {};
  var t = dbGet_('Tasks', r.taskId) || {};
  var dec = dbFind_('ApprovalDecisions', function (x) { return x.requestId === r.requestId; })[0];
  var camp = campaignOfTask_(t);
  return {
    campaignId: camp ? camp.campaignId : '', campaignName: camp ? camp.name : '',
    requestId: r.requestId, status: r.status, createdAt: r.createdAt, closedAt: r.closedAt,
    versionId: v.versionId, versionNo: v.versionNo, fileName: v.fileName, mimeType: v.mimeType,
    deliverableTitle: d.title, deliverableId: d.deliverableId, taskId: t.taskId, taskTitle: t.title, campaign: t.campaign,
    dueDate: t.dueDate, dueTime: t.dueTime, uploadedBy: v.uploadedBy, uploadedByName: v.uploadedBy ? displayName_(v.uploadedBy) : '',
    decision: dec ? { decision: dec.decision, comment: dec.comment, reviewerName: dec.reviewerName, reviewerEmail: dec.reviewerEmail, decidedAt: dec.decidedAt, channel: dec.channel } : null
  };
}

/* ---------- bulk decisions, delete, campaign view (leader) ---------- */

/**
 * Leader: one decision for many creatives at once — approve, reject, request changes
 * or "not selected" — with one shared comment (e.g. the same mistake on every creative).
 * Already-decided creatives are skipped. One summary notification per task.
 */
function api_leaderDecideMany(versionIds, decision, comment) {
  return respond_(function () {
    var u = requireLeader_();
    decision = oneOf_(String(decision || ''), DECISIONS, 'Decision');
    var ids = (Array.isArray(versionIds) ? versionIds : []).map(String).filter(function (x, i, a) { return x && a.indexOf(x) === i; });
    if (!ids.length) throw AppError_('VALIDATION', 'Select at least one creative.');
    if (ids.length > 60) throw AppError_('VALIDATION', 'Choose up to 60 at a time.');
    comment = str_(comment, 4000, 'Feedback', decision === 'changes' || decision === 'rejected');
    var reviewer = { name: u.name, email: u.email };
    var pick = function (id) {
      var r = dbFind_('ApprovalRequests', function (x) { return x.versionId === id && x.status === 'Open'; })[0];
      if (!r) throw AppError_('ALREADY_DECIDED', 'No longer waiting for approval.');
      return r;
    };
    return withLock_(function () {
      if (decision === 'approved') {
        var a = approveMany_(ids, comment, reviewer, 'portal', u, pick);
        return { done: a.approved, approved: a.approved, skipped: a.skipped };
      }
      var byTask = {}, done = 0, skipped = [];
      ids.forEach(function (id) {
        var r;
        try { r = pick(id); } catch (e) { skipped.push({ versionId: id, reason: e.message || 'Skipped' }); return; }
        var res = applyDecision_(r, decision, comment, reviewer, 'portal', u, { quiet: true });
        done++;
        var g = (byTask[res.task.taskId] = byTask[res.task.taskId] || { task: res.task, titles: [], versions: [] });
        g.titles.push(res.d.title + ' V' + res.v.versionNo); g.versions.push(res.v);
      });
      var verb = decision === 'rejected' ? 'Rejected' : decision === 'skipped' ? 'Not selected' : 'Changes requested';
      var ntype = decision === 'rejected' ? 'creative_rejected' : decision === 'skipped' ? 'creative_skipped' : 'changes_requested';
      Object.keys(byTask).forEach(function (tid) {
        var g = byTask[tid], n = g.titles.length, list = g.titles.join('\n');
        var title = verb + ' (' + n + ' creative' + (n > 1 ? 's' : '') + '): ' + g.task.title;
        var body = decision === 'rejected' ? 'These creatives won’t be used:\n' + list + '\n\nReason: ' + comment + '\n\nIf the task still needs more creatives, upload new ones.'
          : decision === 'skipped' ? 'The reviewer picked other options. No points lost.\n' + list + (comment ? '\n\n“' + comment + '”' : '')
          : 'Please change these creatives:\n' + list + '\n\nFeedback from the reviewer:\n\n' + comment;
        var mail = [];
        g.versions.forEach(function (v) { designerRecipients_(g.task, v, u).forEach(function (e) { if (mail.indexOf(e) === -1) mail.push(e); }); });
        notify_(mail, ntype, title, body, 'task/' + tid, decision !== 'skipped');
      });
      return { done: done, skipped: skipped };
    });
  });
}

/**
 * Leader: permanently deletes creatives (picked by any of their version ids) with their whole
 * history — every version, review link, decision and activity line. Drive files go to the
 * Drive trash (recoverable for 30 days). The task's status is re-derived afterwards.
 */
function api_deleteCreatives(versionIds) {
  return respond_(function () {
    var u = requireLeader_();
    var ids = (Array.isArray(versionIds) ? versionIds : [versionIds]).map(String).filter(function (x, i, a) { return x && a.indexOf(x) === i; });
    if (!ids.length) throw AppError_('VALIDATION', 'Select at least one creative.');
    if (ids.length > 60) throw AppError_('VALIDATION', 'Delete up to 60 at a time.');
    return withLock_(function () {
      var dels = {}, tasks = {};
      ids.forEach(function (id) {
        var v = dbGet_('CreativeVersions', id);
        if (v && v.deliverableId) dels[v.deliverableId] = true;
      });
      var delIds = Object.keys(dels);
      if (!delIds.length) throw AppError_('NOT_FOUND', 'Those creatives no longer exist.');

      var subs = dbFind_('CreativeSubmissions', function (d) { return dels[d.deliverableId]; });
      subs.forEach(function (d) { tasks[d.taskId] = tasks[d.taskId] || []; tasks[d.taskId].push(d.title); });
      var versions = dbFind_('CreativeVersions', function (v) { return dels[v.deliverableId]; });
      var verIds = {}, files = [];
      versions.forEach(function (v) { verIds[v.versionId] = true; files.push(v.fileId, v.approvedFileId); });
      var reqIds = {};
      dbFind_('ApprovalRequests', function (r) { return dels[r.deliverableId]; }).forEach(function (r) { reqIds[r.requestId] = true; });

      // Activity lines about these creatives ("<title> · V<n>"), unless another creative on the task has the same title.
      var keepTitles = {};
      dbFind_('CreativeSubmissions', function (d) { return tasks[d.taskId] && !dels[d.deliverableId]; })
        .forEach(function (d) { keepTitles[d.taskId + '|' + d.title] = true; });
      var mentions = function (a) {
        var titles = tasks[a.taskId];
        if (!titles) return false;
        return titles.some(function (t) {
          return !keepTitles[a.taskId + '|' + t] && t && (String(a.toValue).indexOf(t + ' · V') === 0 || String(a.toValue) === t);
        });
      };

      dbDeleteWhere_('ReviewTokens', function (k) { return reqIds[k.requestId]; });
      dbDeleteWhere_('ApprovalDecisions', function (x) { return dels[x.deliverableId]; });
      dbDeleteWhere_('ApprovalRequests', function (x) { return dels[x.deliverableId]; });
      dbDeleteWhere_('CreativeVersions', function (x) { return dels[x.deliverableId]; });
      dbDeleteWhere_('CreativeSubmissions', function (x) { return dels[x.deliverableId]; });
      dbDeleteWhere_('TaskActivity', mentions);
      // Shared review links stop showing them.
      dbAll_('ReviewBatches').forEach(function (b) {
        var list = String(b.versionIds || '').split(',').filter(String);
        var left = list.filter(function (x) { return !verIds[x]; });
        if (left.length !== list.length) dbUpdate_('ReviewBatches', b.batchId, { versionIds: left.join(',') });
      });

      files.filter(Boolean).forEach(function (f) { try { DriveApp.getFileById(f).setTrashed(true); } catch (e) { /* already gone */ } });

      Object.keys(tasks).forEach(function (tid) {
        var n = tasks[tid].length;
        logActivity_(tid, u, 'creative_deleted', '', '', 'Deleted ' + n + ' creative' + (n > 1 ? 's' : '') + ' and their history', 'leader');
        recomputeTaskStatus_(tid, u);
      });
      console.log('Creatives ' + delIds.join(',') + ' deleted by ' + u.email);
      return { deleted: delIds.length, versions: versions.length };
    });
  });
}

/**
 * Leader: the campaigns behind the creatives waiting for a decision, with each one's progress,
 * for the filter boxes on the Approvals page. Work with no campaign is grouped as campaignId ''.
 */
function api_approvalCampaigns() {
  return respond_(function () {
    requireLeader_();
    var open = dbFind_('ApprovalRequests', function (r) { return r.status === 'Open'; });
    var waiting = {}, noneTasks = {};
    open.forEach(function (r) {
      var c = campaignOfTask_(dbGet_('Tasks', r.taskId));
      var key = c ? c.campaignId : '';
      waiting[key] = (waiting[key] || 0) + 1;
      if (!key) noneTasks[r.taskId] = true;
    });
    var out = dbAll_('Campaigns').filter(function (c) { return bool_(c.active) || waiting[c.campaignId]; }).map(function (c) {
      var tasks = campaignTasks_(c.campaignId), cc = categoryCounts_(tasks);
      return { campaignId: c.campaignId, name: c.name, active: bool_(c.active), waiting: waiting[c.campaignId] || 0,
        tasks: tasks.length, done: tasks.filter(function (t) { return t.status === STATUS.COMPLETED; }).length,
        required: tasks.reduce(function (s, t) { return s + filesRequired_(t); }, 0), approved: cc.approved };
    }).sort(function (a, b) { return (b.waiting - a.waiting) || (b.active - a.active) || (a.name < b.name ? -1 : 1); });
    var nt = Object.keys(noneTasks).map(function (id) { return dbGet_('Tasks', id); }).filter(Boolean);
    out.push({ campaignId: '', name: 'No campaign', active: true, waiting: waiting[''] || 0, tasks: nt.length,
      done: nt.filter(function (t) { return t.status === STATUS.COMPLETED; }).length,
      required: nt.reduce(function (s, t) { return s + filesRequired_(t); }, 0), approved: categoryCounts_(nt).approved });
    return out;
  });
}

function campaignOfTask_(t) {
  if (!t || !t.requirementId) return null;
  return campaignOf_(dbGet_('Requirements', t.requirementId));
}
