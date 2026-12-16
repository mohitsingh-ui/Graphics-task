/**
 * Tasks.gs — task workflow, dashboards and task detail.
 *
 * Status rules
 * ------------
 * Manual moves (see MANUAL_TRANSITIONS in Config.gs) are made by the leader;
 * a designer may only move Assigned → In Progress (also triggered by setting
 * progress above 0%). Everything from "Submitted for Approval" onwards is
 * driven by the system from creative submissions and review decisions
 * (recomputeTaskStatus_). A task becomes Completed only when every required
 * deliverable is approved — or when a leader overrides with a reason.
 */

/* ---------- system status engine ---------- */

function taskDeliverables_(taskId) {
  return dbFind_('CreativeSubmissions', function (d) { return d.taskId === taskId; });
}

/** Sizes the leader asked for, e.g. ["Desktop 1920×600", "Mobile 768×900"]. */
function sizesOf_(t) {
  return String((t && t.sizes) || '').split(/\n|,/).map(function (x) { return x.trim(); }).filter(Boolean);
}

/** Clean list of sizes from the leader (one per line or comma separated). */
function cleanSizes_(v) {
  var list = (Array.isArray(v) ? v : String(v || '').split(/\n|,/)).map(function (x) { return String(x).trim(); }).filter(Boolean);
  if (list.length > 10) throw AppError_('VALIDATION', 'Up to 10 sizes per task.');
  return list.map(function (x) { return str_(x, 60, 'Size', true); }).join('\n');
}

/** '' = automatic points; a number (0 allowed) = only these points for the task, paid on completion. */
function fixedPts_(v) {
  return v === '' || v === null || v === undefined ? '' : String(int_(v, 0, 1000, 'Points for this task'));
}

/** Files to upload: creatives × sizes (5 banners in desktop + mobile = 10 files). */
function filesRequired_(t) {
  return Math.max(1, Number(t.deliverablesRequired) || 1) * Math.max(1, sizesOf_(t).length);
}

/** Re-derive the task status from its deliverables. Caller holds the lock. */
function recomputeTaskStatus_(taskId, actor) {
  var task = dbGet_('Tasks', taskId);
  if (!task) return null;
  if (task.status === STATUS.ON_HOLD) {
    // On hold (e.g. waiting for the NI table): once every creative is approved, the hold ends and the task completes.
    var hd = taskDeliverables_(taskId), need = filesRequired_(task);
    var allOk = hd.filter(function (d) { return d.status === DSTATUS.APPROVED; }).length >= need &&
      !hd.some(function (d) { return d.status === DSTATUS.CHANGES || d.status === DSTATUS.AWAITING; });
    if (!allOk) return task.status;
    endHold_(task, actor || 'system', 'All creatives approved', true);
    task = dbGet_('Tasks', taskId);
  }
  if ([STATUS.ON_HOLD, STATUS.CANCELLED, STATUS.COMPLETED].indexOf(task.status) !== -1) return task.status;
  if (PRE_ASSIGN.indexOf(task.status) !== -1) return task.status;

  var dels = taskDeliverables_(taskId);
  var required = filesRequired_(task);
  var approved = dels.filter(function (d) { return d.status === DSTATUS.APPROVED; }).length;
  var changes = dels.filter(function (d) { return d.status === DSTATUS.CHANGES; }).length;
  var awaiting = dels.filter(function (d) { return d.status === DSTATUS.AWAITING; });

  var next = task.status;
  if (approved >= required && changes === 0 && awaiting.length === 0) next = STATUS.APPROVED;
  else if (changes > 0) next = STATUS.CHANGES;
  else if (awaiting.length > 0) {
    var anyRevision = awaiting.some(function (d) { return Number(d.latestVersionNo) > 1; }) ||
      task.status === STATUS.CHANGES || task.status === STATUS.RESUBMITTED;
    next = anyRevision ? STATUS.RESUBMITTED : STATUS.SUBMITTED;
  } else if (dels.length > 0 || Number(task.progress) > 0) next = STATUS.IN_PROGRESS;

  if (next !== task.status) {
    setStatus_(task, next, actor || 'system', 'Updated automatically');
    task = dbGet_('Tasks', taskId);
  }
  if (task.status === STATUS.APPROVED && settings_().autoCompleteOnApproval) {
    completeTask_(task, actor || 'system', 'All ' + required + ' deliverable(s) approved');
  }
  return dbGet_('Tasks', taskId).status;
}

function setStatus_(task, to, actor, note) {
  var patch = { status: to, updatedAt: nowIso_() };
  if (to === STATUS.ON_HOLD) patch.prevStatus = task.status;
  if (to !== STATUS.COMPLETED && task.status === STATUS.COMPLETED) patch.completedAt = '';
  dbUpdate_('Tasks', task.taskId, patch);
  logActivity_(task.taskId, actor, 'status', task.status, to, note || '', 'team');
}

function completeTask_(task, actor, note) {
  dbUpdate_('Tasks', task.taskId, { status: STATUS.COMPLETED, completedAt: nowIso_(), progress: '100', updatedAt: nowIso_() });
  logActivity_(task.taskId, actor, 'status', task.status, STATUS.COMPLETED, note || '', 'team');
  // Email the designer; leaders see it in the portal's bell only.
  var done = task.assigneeEmail ? [String(task.assigneeEmail).toLowerCase()] : [];
  notify_(done, 'task_completed', 'Completed: ' + task.title, task.taskId + ' is complete. ' + (note || ''), 'task/' + task.taskId, true);
  notify_(leaderEmails_().filter(function (e) { return done.indexOf(e) === -1; }), 'task_completed', 'Completed: ' + task.title, task.taskId + ' is complete. ' + (note || ''), 'task/' + task.taskId, false);
  var req = dbGet_('Requirements', task.requirementId);
  if (req) {
    var open = dbFind_('Tasks', function (t) {
      return t.requirementId === req.requirementId && CLOSED.indexOf(t.status) === -1 && t.taskId !== task.taskId;
    });
    if (open.length === 0) {
      dbUpdate_('Requirements', req.requirementId, { status: 'Completed', updatedAt: nowIso_() });
      // Everything is done: the final files go into one Drive folder (the whole campaign's folder for
      // campaign requests), shared as view-only, and the requester gets that link straight in the email.
      var share = null;
      try { share = shareFinalFolder_(dbGet_('Requirements', req.requirementId)); } catch (e) { share = null; }
      if (!dbGet_('Requirements', req.requirementId).closedAt && settings_().emailNotifications && mailRule_('req_ready') && requesterEmails_(req).length) {
        var extra = dbFind_('Tasks', function (t) { return t.requirementId === req.requirementId && t.finalLink; }).map(function (t) { return t.finalLink; });
        if (task.finalLink && extra.indexOf(task.finalLink) === -1) extra.push(task.finalLink);
        var link = share && share.url;
        requesterEmails_(req).forEach(function (em) {
          var track = trackUrl_(issueTrackToken_(em));
          sendMail_(em, (share && share.campaign ? share.campaign + ': ' : '') + 'Your creatives are ready — Google Drive link (' + req.requirementId + ')',
            'Hi ' + req.requesterName + ',\n\nAll creatives for "' + req.title + '" are approved and ready.\n\n' +
            (link ? (share.campaign ? 'This request is part of the ' + share.campaign + ' campaign. This link has every creative of the campaign, sorted into folders:\n' :
              'Open and download all the final creatives here:\n') + link + '\n\n' +
              (share.shared === 'anyone' ? 'Anyone with this link can open and download the files (they can’t edit them), so you can forward it.' :
                share.shared === 'domain' ? 'Anyone at the company with this link can open and download the files (they can’t edit them).' : '') :
              'The final files are on your requests page.') +
            (extra.length ? '\n\nOther final files:\n' + extra.join('\n') : '') +
            '\n\nTo download everything in one go or share the link later, open your requests: ' + track,
            link ? { label: share.campaign ? 'Open the ' + share.campaign + ' folder' : 'Open the Drive folder', url: link } : { label: 'See my requests', url: track });
        });
      }
    }
  }
}

/* ---------- DTOs ---------- */

var TASK_FIELDS_ALL = ['taskId', 'requirementId', 'title', 'brief', 'creativeType', 'purpose', 'campaign', 'product',
  'deliverablesRequired', 'dimensions', 'formats', 'copyText', 'referenceUrls', 'startDate', 'dueDate', 'dueTime', 'finalLink', 'priority',
  'status', 'progress', 'instructions', 'assignedAt', 'completedAt', 'createdAt', 'updatedAt', 'folderPath', 'bonusPoints', 'sizes', 'fixedPoints'];

function taskDto_(t, user, extra) {
  var o = pick_(t, TASK_FIELDS_ALL);
  o.overdue = isOverdue_(t);
  o.referenceUrls = t.referenceUrls ? t.referenceUrls.split('\n') : [];
  o.hold = t.status === STATUS.ON_HOLD ? { reason: t.holdReason || '', party: t.holdParty || 'internal', partyLabel: HOLD_PARTIES[t.holdParty] || HOLD_PARTIES.internal,
    dept: t.holdDept || '', since: t.holdSince || '' } : null;
  o.heldDays = Math.round((Number(t.heldMs) || 0) / 864e5 * 10) / 10;
  o.sizeList = sizesOf_(t); o.filesRequired = filesRequired_(t);
  o.reopenedAt = t.reopenedAt || ''; o.reopenReason = t.reopenReason || ''; o.reopenCount = Number(t.reopenCount) || 0;
  if (isLeader_(user)) {
    o.assigneeEmail = t.assigneeEmail;
    o.assigneeName = t.assigneeEmail ? displayName_(t.assigneeEmail) : '';
    o.assignedBy = t.assignedBy;
    o.internalNotes = t.internalNotes;
    o.prevStatus = t.prevStatus;
  }
  if (extra) Object.assign(o, extra);
  return o;
}

function deliverableCounts_(taskId) {
  var dels = taskDeliverables_(taskId);
  return {
    deliverablesSubmitted: dels.length,
    deliverablesApproved: dels.filter(function (d) { return d.status === DSTATUS.APPROVED; }).length
  };
}

/* ---------- dashboards ---------- */

function api_bootstrap() {
  return respond_(function () {
    var u = currentUser_();
    var s = settings_();
    return {
      user: (function () { var pf = profileOf_(u.email); return { email: u.email, name: u.name, role: u.role, nickname: pf.nickname || '', photo: pf.photo || '' }; })(),
      teamChat: !!s.teamChat, allowPersonalTheme: !!s.allowPersonalTheme, countEachSize: !!s.countEachSize,
      companyName: s.companyName, portalName: s.portalName,
      priorities: s.priorities, statuses: STATUS_ORDER, progressSteps: PROGRESS_STEPS,
      departments: dbFind_('Departments', function (d) { return bool_(d.active); }).map(function (d) { return d.name; }),
      categories: s.creativeCategories || [], designations: (s.designations || []).map(function (d) { return d.name; }),
      creativeTypes: s.creativeTypes.map(function (t) { return { id: t.id, label: t.label }; }),
      chunkBytes: LIMITS.CHUNK_BYTES, maxUploadMB: s.maxUploadMB, extensions: s.allowedExtensions,
      workloadThreshold: s.workloadThreshold, brandGuidelinesUrl: s.brandGuidelinesUrl,
      publicUrl: s.publicUrl, internalUrl: s.internalUrl
    };
  });
}

function api_leaderDashboard() {
  return respond_(function () {
    var u = requireLeader_();
    var tasks = dbAll_('Tasks');
    var count = function (f) { return tasks.filter(f).length; };
    var monthStart = isoDateOnly_().slice(0, 7);
    var kpis = {
      newRequirements: count(function (t) { return t.status === STATUS.NEW; }),
      unassigned: count(function (t) { return PRE_ASSIGN.indexOf(t.status) !== -1; }),
      inProgress: count(function (t) { return t.status === STATUS.ASSIGNED || t.status === STATUS.IN_PROGRESS; }),
      awaitingApproval: count(function (t) { return t.status === STATUS.SUBMITTED || t.status === STATUS.RESUBMITTED; }),
      revisions: count(function (t) { return t.status === STATUS.CHANGES; }),
      completed: count(function (t) { return t.status === STATUS.COMPLETED; }),
      completedThisMonth: count(function (t) { return t.status === STATUS.COMPLETED && String(t.completedAt).slice(0, 7) === monthStart; }),
      overdue: count(isOverdue_),
      onHoldOthers: count(function (t) { return t.status === STATUS.ON_HOLD && t.holdParty && t.holdParty !== 'internal'; }),
      onHoldInternal: count(function (t) { return t.status === STATUS.ON_HOLD && (!t.holdParty || t.holdParty === 'internal'); })
    };
    var byNewest = function (a, b) { return a.createdAt < b.createdAt ? 1 : -1; };
    var reqs = dbAll_('Requirements');
    var reqMap = {}; reqs.forEach(function (r) { reqMap[r.requirementId] = r; });
    var withReq = function (t) {
      var r = reqMap[t.requirementId] || {};
      return taskDto_(t, u, { requesterName: r.requesterName || '', department: r.department || '' });
    };

    var designers = dbFind_('Users', function (x) { return bool_(x.active); });
    var s = settings_();
    var workload = designers.map(function (d) {
      var mine = tasks.filter(function (t) { return t.assigneeEmail === d.email && CLOSED.indexOf(t.status) === -1 && t.status !== STATUS.APPROVED; });
      return {
        email: d.email, name: d.name, role: d.role,
        active: mine.filter(function (t) { return t.status !== STATUS.ON_HOLD; }).length,
        overdue: mine.filter(isOverdue_).length,
        awaiting: mine.filter(function (t) { return t.status === STATUS.SUBMITTED || t.status === STATUS.RESUBMITTED; }).length,
        overloaded: mine.length >= s.workloadThreshold
      };
    }).filter(function (w) { return w.role === ROLES.DESIGNER || w.active > 0; })
      .sort(function (a, b) { return b.active - a.active; });

    var pendingApprovals = dbFind_('ApprovalRequests', function (r) { return r.status === 'Open'; })
      .sort(function (a, b) { return a.createdAt < b.createdAt ? 1 : -1; }).slice(0, 8)
      .map(function (r) { return approvalRowDto_(r); });

    var activity = dbAll_('TaskActivity').slice(-25).reverse().map(function (a) {
      var t = dbGet_('Tasks', a.taskId);
      return activityDto_(a, u, t);
    });

    return {
      kpis: kpis,
      incoming: tasks.filter(function (t) { return t.status === STATUS.NEW || t.status === STATUS.UNDER_REVIEW; }).sort(byNewest).slice(0, 8).map(withReq),
      needsAssignment: tasks.filter(function (t) { return t.status === STATUS.READY; }).sort(byNewest).slice(0, 8).map(withReq),
      overdue: tasks.filter(isOverdue_).sort(function (a, b) { return (a.dueDate + a.dueTime) > (b.dueDate + b.dueTime) ? 1 : -1; }).slice(0, 8).map(withReq),
      pendingApprovals: pendingApprovals,
      workload: workload,
      workloadThreshold: s.workloadThreshold,
      activity: activity,
      campaigns: uniq_(tasks.map(function (t) { return t.campaign; }))
    };
  });
}

function api_designerDashboard() {
  return respond_(function () {
    var u = currentUser_();
    var mine = dbFind_('Tasks', function (t) { return t.assigneeEmail === u.email; });
    var today = isoDateOnly_();
    var weekAhead = isoDateOnly_(new Date(Date.now() + 7 * 864e5));
    var active = mine.filter(function (t) { return CLOSED.indexOf(t.status) === -1 && t.status !== STATUS.APPROVED; });
    var month = today.slice(0, 7);
    // Decisions count for the designer who uploaded that version.
    var myVersions = {};
    dbFind_('CreativeVersions', function (v) { return v.uploadedBy === u.email; }).forEach(function (v) { myVersions[v.versionId] = true; });
    var approvedThisMonth = dbFind_('ApprovalDecisions', function (d) {
      return myVersions[d.versionId] && d.decision === 'approved' && String(d.decidedAt).slice(0, 7) === month;
    }).length;

    // Personal stats (own data only)
    var completed = mine.filter(function (t) { return t.status === STATUS.COMPLETED && t.completedAt && t.assignedAt; });
    var avgDays = completed.length ? completed.reduce(function (s, t) {
      return s + (new Date(t.completedAt) - new Date(t.assignedAt)) / 864e5;
    }, 0) / completed.length : null;
    var myDecisions = dbFind_('ApprovalDecisions', function (d) { return myVersions[d.versionId]; });
    var approvals = myDecisions.filter(function (d) { return d.decision === 'approved'; }).length;

    return {
      kpis: {
        active: active.length,
        dueToday: active.filter(function (t) { return t.dueDate === today; }).length,
        upcoming: active.filter(function (t) { return t.dueDate > today && t.dueDate <= weekAhead; }).length,
        awaitingSubmission: active.filter(function (t) { return t.status === STATUS.ASSIGNED || t.status === STATUS.IN_PROGRESS; }).length,
        changesRequested: active.filter(function (t) { return t.status === STATUS.CHANGES; }).length,
        approvedThisMonth: approvedThisMonth
      },
      stats: {
        completedTotal: mine.filter(function (t) { return t.status === STATUS.COMPLETED; }).length,
        avgCompletionDays: avgDays === null ? null : Math.round(avgDays * 10) / 10,
        approvalRate: myDecisions.length ? Math.round(approvals / myDecisions.length * 100) : null,
        overdue: active.filter(isOverdue_).length,
        points: (pointsTable_(monthFn_())[u.email] || { total: 0 }).total,
        pointsMonth: (pointsTable_(monthFn_())[u.email] || { period: 0 }).period
      },
      tasks: mine.sort(function (a, b) { return ((a.dueDate || '9') + (a.dueTime || '99')) > ((b.dueDate || '9') + (b.dueTime || '99')) ? 1 : -1; })
        .map(function (t) { return taskDto_(t, u, deliverableCounts_(t.taskId)); })
    };
  });
}

/** Leader task board with filters. */
function api_listTasks(filters) {
  return respond_(function () {
    var u = currentUser_();
    filters = filters || {};
    var rows = isLeader_(u) ? dbAll_('Tasks') : dbFind_('Tasks', function (t) { return t.assigneeEmail === u.email; });
    var q = String(filters.q || '').toLowerCase().trim();
    var reqMap = {}; dbAll_('Requirements').forEach(function (r) { reqMap[r.requirementId] = r; });
    var cmpMap = {}; if (isLeader_(u)) dbAll_('Campaigns').forEach(function (c) { cmpMap[c.campaignId] = c.name; });
    rows = rows.filter(function (t) {
      if (filters.status && filters.status !== 'all') {
        if (filters.status === 'open') { if (CLOSED.indexOf(t.status) !== -1) return false; }
        else if (filters.status === 'overdue') { if (!isOverdue_(t)) return false; }
        else if (filters.status === 'unassigned') { if (PRE_ASSIGN.indexOf(t.status) === -1) return false; }
        else if (t.status !== filters.status) return false;
      }
      if (filters.priority && t.priority !== filters.priority) return false;
      if (filters.campaign && t.campaign !== filters.campaign) return false;
      if (isLeader_(u) && filters.assignee) {
        if (filters.assignee === '__none' ? !!t.assigneeEmail : t.assigneeEmail !== filters.assignee) return false;
      }
      if (filters.dueFrom && (!t.dueDate || t.dueDate < filters.dueFrom)) return false;
      if (filters.dueTo && (!t.dueDate || t.dueDate > filters.dueTo)) return false;
      if (q) {
        var r = reqMap[t.requirementId] || {};
        var hay = [t.taskId, t.requirementId, t.title, t.campaign, t.product, t.creativeType, r.requesterName, r.department].join(' ').toLowerCase();
        if (hay.indexOf(q) === -1) return false;
      }
      return true;
    });
    return rows.map(function (t) {
      var r = reqMap[t.requirementId] || {};
      var ex = { requesterName: r.requesterName || '', department: r.department || '' };
      if (isLeader_(u) && r.campaignId) { ex.campaignId = r.campaignId; ex.campaignName = cmpMap[r.campaignId] || ''; }
      return taskDto_(t, u, Object.assign(ex, deliverableCounts_(t.taskId)));
    });
  });
}

/* ---------- task detail ---------- */

function api_getTask(taskId) {
  return respond_(function () {
    var u = currentUser_();
    var t = requireTask_(u, taskId);
    var leader = isLeader_(u);
    var req = dbGet_('Requirements', t.requirementId) || {};
    var typeDef = (settings_().creativeTypes || []).filter(function (x) { return x.id === req.creativeType; })[0];
    var tf = parseJson_(req.typeFields, {});
    var typeFields = typeDef ? (typeDef.fields || []).filter(function (f) { return tf[f.key] !== undefined && tf[f.key] !== ''; })
      .map(function (f) { return { label: f.label, value: String(tf[f.key]) }; }) : [];

    var attachments = dbFind_('ReferenceFiles', function (f) { return f.requirementId === t.requirementId || f.taskId === t.taskId; })
      .map(function (f) { return pick_(f, ['attachmentId', 'fileName', 'mimeType', 'sizeBytes', 'uploadedAt']); });

    var versions = dbFind_('CreativeVersions', function (v) { return v.taskId === t.taskId; });
    var decisions = dbFind_('ApprovalDecisions', function (d) { return d.taskId === t.taskId; });
    var requests = dbFind_('ApprovalRequests', function (r) { return r.taskId === t.taskId; });
    var deliverables = taskDeliverables_(t.taskId).map(function (d) {
      var vs = versions.filter(function (v) { return v.deliverableId === d.deliverableId; })
        .sort(function (a, b) { return Number(b.versionNo) - Number(a.versionNo); })
        .map(function (v) {
          var o = pick_(v, ['versionId', 'versionNo', 'fileName', 'mimeType', 'sizeBytes', 'note', 'uploadedAt', 'status', 'submittedAt']);
          o.uploadedBy = leader ? v.uploadedBy : (v.uploadedBy === u.email ? 'You' : 'Previous designer');
          if (leader) o.uploadedByName = displayName_(v.uploadedBy);
          o.decisions = decisions.filter(function (x) { return x.versionId === v.versionId; }).map(function (x) {
            var dd = pick_(x, ['decision', 'comment', 'decidedAt', 'channel']);
            if (leader) { dd.reviewerName = x.reviewerName; dd.reviewerEmail = x.reviewerEmail; dd.decidedBy = x.decidedBy; }
            return dd;
          });
          if (leader) {
            var rq = requests.filter(function (r) { return r.versionId === v.versionId; })[0];
            if (rq) {
              var now = Date.now();
              o.request = { requestId: rq.requestId, status: rq.status,
                activeLinks: dbFind_('ReviewTokens', function (k) {
                  return k.requestId === rq.requestId && !k.revokedAt && new Date(k.expiresAt).getTime() > now;
                }).length };
            }
          }
          return o;
        });
      return Object.assign(pick_(d, ['deliverableId', 'title', 'purpose', 'deliverableType', 'status', 'latestVersionNo', 'approvedVersionId', 'createdAt', 'variantOf']),
        { versions: vs });
    });

    var activity = dbFind_('TaskActivity', function (a) { return a.taskId === t.taskId && (leader || a.visibility !== 'leader'); })
      .reverse().map(function (a) { return activityDto_(a, u, t); });

    // When a request is divided between designers, every part shows the whole request's progress.
    var parts = t.requirementId ? dbFind_('Tasks', function (x) { return x.requirementId === t.requirementId && x.status !== STATUS.CANCELLED; }) : [];
    var requestParts = parts.length > 1 ? parts.map(function (x) {
      var mine = x.assigneeEmail === u.email;
      return {
        taskId: leader || mine ? x.taskId : '', title: x.title, status: x.status, mine: mine,
        assigneeName: x.assigneeEmail ? (leader || mine ? displayName_(x.assigneeEmail) : 'Another designer') : 'Not assigned',
        required: filesRequired_(x), approved: deliverableCounts_(x.taskId).deliverablesApproved
      };
    }) : [];

    var out = {
      requestParts: requestParts,
      task: taskDto_(t, u),
      requirement: {
        requirementId: req.requirementId || '', requesterName: req.requesterName || '', department: req.department || '',
        email: req.email || '', phone: leader ? req.phone || '' : '', submittedAt: req.submittedAt || '',
        platform: req.platform || '', preferredDate: req.preferredDate || '', preferredTime: req.preferredTime || '', priorityRequested: req.priorityRequested || '',
        quantity: req.quantity || '', typeFields: typeFields, coOwners: coOwnersOf_(req)
      },
      attachments: attachments,
      deliverables: deliverables,
      activity: activity,
      permissions: taskPermissions_(u, t),
      brandGuidelinesUrl: settings_().brandGuidelinesUrl
    };
    // Teammates a designer can share work with (names only).
    if (!leader && out.permissions.canShareWork) {
      out.mates = dbFind_('Users', function (x) { return bool_(x.active) && x.email.toLowerCase() !== u.email; })
        .map(function (x) { return { email: x.email.toLowerCase(), name: x.name, role: x.role }; })
        .sort(function (a, b) { return (a.role === 'designer' ? 0 : 1) - (b.role === 'designer' ? 0 : 1) || (a.name < b.name ? -1 : 1); });
    }
    if (leader) {
      out.folderOptions = folderOptions_(req);
      out.folderRoot = req.campaignId ? ((dbGet_('Campaigns', req.campaignId) || {}).name || '') : req.requirementId;
      out.suggestedCampaign = !req.campaignId && req.campaign ? req.campaign : '';
      out.campaign = req.campaignId ? { campaignId: req.campaignId, name: (dbGet_('Campaigns', req.campaignId) || {}).name || '' } : null;
      out.campaigns = dbFind_('Campaigns', function (c) { return bool_(c.active) || c.campaignId === req.campaignId; }).map(function (c) { return { campaignId: c.campaignId, name: c.name }; });
      out.siblings = dbFind_('Tasks', function (x) { return x.requirementId === t.requirementId && x.taskId !== t.taskId; }).length;
      out.assignments = dbFind_('TaskAssignments', function (a) { return a.taskId === t.taskId; }).reverse()
        .map(function (a) { return Object.assign(pick_(a, ['assigneeEmail', 'previousAssignee', 'assignedBy', 'dueDate', 'dueTime', 'priority', 'note', 'assignedAt']),
          { assigneeName: displayName_(a.assigneeEmail) }); });
      out.team = dbFind_('Users', function (x) { return bool_(x.active); }).map(function (x) {
        var load = dbFind_('Tasks', function (tt) { return tt.assigneeEmail === x.email && CLOSED.indexOf(tt.status) === -1 && tt.status !== STATUS.APPROVED; }).length;
        return { email: x.email, name: x.name, role: x.role, activeTasks: load };
      });
      out.siblingTasks = dbFind_('Tasks', function (x) { return x.requirementId === t.requirementId && x.taskId !== t.taskId; })
        .map(function (x) { return pick_(x, ['taskId', 'title', 'status']); });
    }
    return out;
  });
}

function taskPermissions_(u, t) {
  var leader = isLeader_(u);
  var isAssignee = t.assigneeEmail === u.email;
  // Uploads continue while a task is on hold (e.g. waiting for the NI table), as long as someone is assigned.
  var uploadable = [STATUS.ASSIGNED, STATUS.IN_PROGRESS, STATUS.SUBMITTED, STATUS.CHANGES, STATUS.RESUBMITTED, STATUS.APPROVED]
    .concat(t.assigneeEmail ? [STATUS.ON_HOLD] : [])
    // The leader can do a request themselves, without assigning anyone.
    .concat(leader && !t.assigneeEmail ? [STATUS.NEW, STATUS.UNDER_REVIEW, STATUS.READY] : []);
  var s = settings_();
  var manual = Object.keys(MANUAL_TRANSITIONS[t.status] || {}).filter(function (to) {
    return MANUAL_TRANSITIONS[t.status][to].indexOf(u.role) !== -1;
  });
  return {
    canUpload: (isAssignee || leader) && uploadable.indexOf(t.status) !== -1,
    canProgress: (isAssignee || leader) && [STATUS.ASSIGNED, STATUS.IN_PROGRESS, STATUS.CHANGES, STATUS.SUBMITTED, STATUS.RESUBMITTED].indexOf(t.status) !== -1,
    canAssign: leader && CLOSED.indexOf(t.status) === -1,
    canSetFinalLink: (isAssignee || leader) && t.status !== STATUS.CANCELLED,
    canEdit: leader,
    canDecide: leader,
    canOverrideComplete: leader && [STATUS.COMPLETED, STATUS.CANCELLED].indexOf(t.status) === -1,
    canResume: (leader || isAssignee) && t.status === STATUS.ON_HOLD,
    canHold: (leader || isAssignee) && CLOSED.indexOf(t.status) === -1 && t.status !== STATUS.ON_HOLD,
    canReopen: (leader || (isAssignee && !!s.designersCanReopen)) && t.status === STATUS.COMPLETED,
    canShareWork: (leader || (isAssignee && !!s.designersCanShare)) && !!t.assigneeEmail && CLOSED.indexOf(t.status) === -1,
    canDeliver: leader && CLOSED.indexOf(t.status) === -1,
    canClose: leader && CLOSED.indexOf(t.status) === -1,
    canShare: leader || isAssignee,
    transitions: manual
  };
}

function activityDto_(a, u, task) {
  var leader = isLeader_(u);
  var actor;
  if (a.actorRole === 'reviewer') actor = 'Reviewer';
  else if (a.actorRole === 'requester') actor = 'Requester';
  else if (a.actorRole === 'external') actor = a.toValue || 'Shared link';
  else if (a.actorRole === 'system' || a.actorEmail === 'system') actor = 'System';
  else if (leader) actor = displayName_(a.actorEmail);
  else if (a.actorEmail === u.email) actor = 'You';
  else if (a.actorRole === ROLES.LEADER) actor = 'Team Leader';
  else actor = 'Team member';
  var o = { action: a.action, fromValue: a.fromValue, toValue: a.toValue, note: a.note, createdAt: a.createdAt, actor: actor,
    taskId: a.taskId, taskTitle: task ? task.title : '' };
  // Assignment values carry emails; only leaders see them.
  if (!leader && a.action === 'assigned') { o.fromValue = ''; o.toValue = a.toValue === u.email ? 'You' : ''; }
  return o;
}

/* ---------- leader actions ---------- */

function api_assignTask(taskId, input) {
  return respond_(function () {
    var u = requireLeader_();
    input = input || {};
    var assignee = email_(input.assigneeEmail, 'Designer', true);
    var dueDate = date_(input.dueDate, 'Due date', true);
    var dueTime = time_(input.dueTime, 'Due time', false);
    var startDate = date_(input.startDate, 'Start date', false);
    var priority = oneOf_(str_(input.priority, 20, 'Priority', true), settings_().priorities, 'Priority');
    var instructions = str_(input.instructions, LIMITS.TEXT_LONG, 'Instructions', false);
    var note = str_(input.note, 1000, 'Note', false);
    return withLock_(function () {
      var t = requireTask_(u, taskId);
      applyCampaignChoice_(u, t, input);
      assignInternal_(u, t, { assignee: assignee, dueDate: dueDate, dueTime: dueTime, startDate: startDate, priority: priority,
        instructions: input.instructions !== undefined ? instructions : undefined, note: note,
        folderPath: input.folderPath !== undefined ? str_(input.folderPath, 250, 'Folder', false) : undefined,
        bonusPoints: input.bonusPoints, sizes: input.sizes, fixedPoints: input.fixedPoints });
      return { status: dbGet_('Tasks', t.taskId).status };
    });
  });
}

function api_updateTask(taskId, patchIn) {
  return respond_(function () {
    var u = requireLeader_();
    patchIn = patchIn || {};
    var allowed = {
      title: function (v) { return str_(v, 150, 'Title', true); },
      brief: function (v) { return str_(v, LIMITS.TEXT_LONG, 'Brief', true); },
      purpose: function (v) { return str_(v, 1000, 'Purpose', false); },
      campaign: function (v) { return str_(v, 150, 'Campaign', false); },
      product: function (v) { return str_(v, 150, 'Product', false); },
      dimensions: function (v) { return str_(v, 200, 'Dimensions', false); },
      formats: function (v) { return str_(v, 200, 'Formats', false); },
      copyText: function (v) { return str_(v, LIMITS.TEXT_LONG, 'Copy', false); },
      instructions: function (v) { return str_(v, LIMITS.TEXT_LONG, 'Instructions', false); },
      internalNotes: function (v) { return str_(v, LIMITS.TEXT_LONG, 'Internal notes', false); },
      dueDate: function (v) { return date_(v, 'Due date', false); },
      dueTime: function (v) { return time_(v, 'Due time', false); },
      startDate: function (v) { return date_(v, 'Start date', false); },
      priority: function (v) { return oneOf_(v, settings_().priorities, 'Priority'); },
      deliverablesRequired: function (v) { return String(int_(v, 1, 50, 'Deliverables required')); },
      referenceUrls: function (v) { return urls_(v).join('\n'); },
      creativeType: function (v) { return str_(v, 80, 'Category', false); },
      folderPath: function (v) { return cleanPath_(str_(v, 250, 'Folder', false)); },
      bonusPoints: function (v) { return v === '' || v === null ? '' : String(int_(v, 0, 1000, 'Bonus points')); },
      sizes: function (v) { return cleanSizes_(v); },
      fixedPoints: function (v) { return fixedPts_(v); }
    };
    var patch = {};
    Object.keys(patchIn).forEach(function (k) { if (allowed[k]) patch[k] = allowed[k](patchIn[k]); });
    if (!Object.keys(patch).length) throw AppError_('VALIDATION', 'Nothing to update.');
    return withLock_(function () {
      var t = requireTask_(u, taskId);
      patch.updatedAt = nowIso_();
      dbUpdate_('Tasks', t.taskId, patch);
      if ((patch.folderPath !== undefined && patch.folderPath !== (t.folderPath || '')) || (patch.creativeType !== undefined && patch.creativeType !== t.creativeType)) {
        // Approved files move to the new location right away.
        try { var sc = finalScope_(u, t.taskId); fileInto_(scopeFolder_(sc), [dbGet_('Tasks', t.taskId)]); } catch (e) { console.warn('Refile failed: ' + e); }
      }
      var changed = Object.keys(patch).filter(function (k) { return k !== 'updatedAt' && String(t[k]) !== String(patch[k]); });
      if (changed.length) {
        var leaderOnly = changed.length === 1 && changed[0] === 'internalNotes';
        logActivity_(t.taskId, u, 'updated', '', changed.join(', '), '', leaderOnly ? 'leader' : 'team');
        if ((patch.dueDate !== undefined && patch.dueDate !== t.dueDate) || (patch.dueTime !== undefined && patch.dueTime !== t.dueTime)) dbUpdate_('Tasks', t.taskId, { dueSoonNotifiedAt: '', overdueNotifiedAt: '' });
        if (t.assigneeEmail && !leaderOnly && (changed.indexOf('dueDate') !== -1 || changed.indexOf('dueTime') !== -1 || changed.indexOf('priority') !== -1 || changed.indexOf('instructions') !== -1)) {
          notify_([t.assigneeEmail], 'task_updated', 'Task updated: ' + t.title, 'The team leader changed: ' +
            changed.filter(function (c) { return c !== 'internalNotes'; }).join(', ') + '.', 'task/' + t.taskId, false);
        }
      }
      if (patch.deliverablesRequired || patch.sizes !== undefined) recomputeTaskStatus_(t.taskId, u);
      return { status: dbGet_('Tasks', t.taskId).status };
    });
  });
}

/** Manual status change. options.override + reason is needed to force Completed. */
function api_setTaskStatus(taskId, to, options) {
  return respond_(function () {
    var u = currentUser_();
    options = options || {};
    to = oneOf_(String(to || ''), STATUS_ORDER, 'Status');
    var reason = str_(options.reason, 1000, 'Reason', false);
    return withLock_(function () {
      var t = requireTask_(u, taskId);
      if (to === STATUS.COMPLETED && options.approveAll) {
        if (!isLeader_(u)) throw AppError_('FORBIDDEN', 'Only the team leader can complete a task.');
        if (CLOSED.indexOf(t.status) !== -1) throw AppError_('INVALID_STATE', 'This task is already ' + t.status.toLowerCase() + '.');
        return approveAllAndComplete_(t, u, reason);
      }
      if (to === STATUS.COMPLETED && t.status !== STATUS.APPROVED) {
        if (!isLeader_(u)) throw AppError_('FORBIDDEN', 'Only the team leader can complete a task.');
        if (!options.override || !reason) throw AppError_('VALIDATION', 'Not all deliverables are approved. Add a reason to override and complete anyway.');
        completeTask_(t, u, 'Leader override: ' + reason);
        return { status: STATUS.COMPLETED };
      }
      if (to === STATUS.ON_HOLD) {
        if (!reason) throw AppError_('VALIDATION', 'Say why the task is on hold.');
        holdTask_(t, u, { reason: reason, party: 'internal' });
        return { status: STATUS.ON_HOLD };
      }
      var rules = MANUAL_TRANSITIONS[t.status] || {};
      if (!rules[to] || rules[to].indexOf(u.role) === -1) {
        throw AppError_('INVALID_TRANSITION', 'A task can’t move from "' + t.status + '" to "' + to + '"' + (isLeader_(u) ? '.' : ' by you.'));
      }
      if (to === STATUS.COMPLETED) { completeTask_(t, u, reason || 'Marked complete'); return { status: STATUS.COMPLETED }; }
      if (to === STATUS.CANCELLED) {
        // Close any open review links for this task.
        closeOpenRequests_(t.taskId, 'Task cancelled');
      }
      setStatus_(t, to, u, reason);
      if (to === STATUS.CANCELLED || to === STATUS.ON_HOLD) {
        if (t.assigneeEmail) notify_([t.assigneeEmail], 'task_status', to + ': ' + t.title, t.taskId + ' is now ' + to.toLowerCase() + (reason ? '. ' + reason : '.'), 'task/' + t.taskId);
      }
      // A reopened task stays In Progress until new work is submitted.
      return { status: dbGet_('Tasks', t.taskId).status };
    });
  });
}

/**
 * Leader: "Completed — fully approved". Every creative still waiting (sent for approval, not yet sent,
 * or with changes asked) is approved as it is now, the same way as approving it in the portal (points,
 * final-files folder), and the task is completed. A creative reopened for changes whose current file
 * was already approved just goes back to Approved. Rejected and "Not selected" creatives stay as they are.
 * Caller holds the lock.
 */
function approveAllAndComplete_(t, u, reason) {
  var note = reason || 'Marked fully approved by the team leader';
  var approved = 0, newly = [];
  taskDeliverables_(t.taskId).forEach(function (d) {
    if (d.status === DSTATUS.REJECTED || d.status === DSTATUS.SKIPPED) return;
    if (d.status === DSTATUS.APPROVED) { approved++; return; }
    var v = d.latestVersionId ? dbGet_('CreativeVersions', d.latestVersionId) : null;
    var prev = d.approvedVersionId ? dbGet_('CreativeVersions', d.approvedVersionId) : null;
    if (!v || v.status === VSTATUS.APPROVED || v.status === VSTATUS.SUPERSEDED || v.status === VSTATUS.REJECTED || v.status === VSTATUS.SKIPPED) {
      // Nothing new to approve: an earlier approved file is the final one.
      if (prev && prev.status === VSTATUS.APPROVED) {
        dbUpdate_('CreativeSubmissions', d.deliverableId, { status: DSTATUS.APPROVED, updatedAt: nowIso_() });
        approved++;
      }
      return;
    }
    var r = dbFind_('ApprovalRequests', function (x) { return x.versionId === v.versionId && x.status === 'Open'; })[0];
    if (!r) {
      r = dbInsert_('ApprovalRequests', { requestId: 'APR-' + uuid_(), versionId: v.versionId, deliverableId: d.deliverableId,
        taskId: t.taskId, status: 'Open', createdBy: u.email, createdAt: nowIso_(), closedAt: '' });
      if (!v.submittedAt) dbUpdate_('CreativeVersions', v.versionId, { submittedAt: nowIso_() });
    }
    supersedeOpenRequests_(d.deliverableId, r.requestId);
    applyDecision_(r, 'approved', note, { name: u.name, email: u.email }, 'portal', u, { quiet: true });
    approved++; newly.push(d.title + ' · V' + v.versionNo);
  });
  if (!approved) throw AppError_('VALIDATION', 'There are no creatives on this task to approve. To finish it anyway, choose “Completed (override)” or use Close request.');
  closeOpenRequests_(t.taskId, 'task completed');
  var fresh = dbGet_('Tasks', t.taskId);
  if (fresh.status !== STATUS.COMPLETED) {
    completeTask_(fresh, u, 'Marked fully approved' + (newly.length ? ' (' + newly.length + ' creative(s) approved now)' : '') + (reason ? ': ' + reason : ''));
  }
  return { status: STATUS.COMPLETED, approvedNow: newly.length };
}

/* ---------- hold / resume / reopen ---------- */

/**
 * Puts a task on hold with a reason and who it's waiting on.
 * While on hold: no deadline, no overdue alerts, files stay viewable, uploads
 * and approvals can continue. Time on hold is not counted against the team
 * when it's waiting on the requester or another department.
 */
function holdTask_(t, u, o) {
  var party = HOLD_PARTIES[o.party] ? o.party : 'internal';
  setStatus_(t, STATUS.ON_HOLD, u, '');   // the reason is logged once, in the 'hold' entry below
  dbUpdate_('Tasks', t.taskId, { holdReason: o.reason, holdParty: party, holdDept: o.dept || '', holdSince: nowIso_(), updatedAt: nowIso_() });
  logActivity_(t.taskId, u, 'hold', '', HOLD_PARTIES[party] + (o.dept ? ' · ' + o.dept : ''), o.reason, 'team');
  var who = (u && u.name) || 'The team';
  var body = t.taskId + ' is on hold.\n\nReason: ' + o.reason + (party !== 'internal' ? '\nWaiting on: ' + (o.dept || HOLD_PARTIES[party]) + '\n\nThe deadline is paused until it resumes.' : '');
  var mail = [t.assigneeEmail].filter(function (e) { return e && e !== (u && u.email); });
  notify_(mail, 'task_status', 'On hold: ' + t.title, body, 'task/' + t.taskId, true);
  notify_(leaderEmails_().filter(function (e) { return e !== (u && u.email) && mail.indexOf(e) === -1; }), 'task_status', 'On hold: ' + t.title, body + '\n\nPut on hold by ' + who + '.', 'task/' + t.taskId, false);
  var req = dbGet_('Requirements', t.requirementId);
  if (o.notifyRequester && party !== 'internal' && req && requesterEmails_(req).length && mailRule_('req_hold') && settings_().emailNotifications) {
    requesterEmails_(req).forEach(function (em) {
      var link = trackUrl_(issueTrackToken_(em));
      sendMail_(em, 'We need something from you: ' + req.title + ' (' + req.requirementId + ')',
        'Hi ' + req.requesterName + ',\n\nYour request "' + req.title + '" is on hold until we get this:\n\n' + o.reason +
        (o.dept ? '\n\nFrom: ' + o.dept : '') + '\n\nThe design work so far is ready for you to see. Send the details from your requests page:\n' + link, { label: 'Send the details', url: link });
    });
  }
}

/** Ends a hold: adds the held time to heldMs and, unless the hold was ours, moves the deadline out by the same amount. */
function endHold_(t, actor, note, silent, newDue) {
  var since = t.holdSince ? new Date(t.holdSince).getTime() : Date.now();
  var held = Math.max(0, Date.now() - since);
  var patch = { heldMs: String((Number(t.heldMs) || 0) + held), holdSince: '', holdReason: '', holdParty: '', holdDept: '',
    overdueNotifiedAt: '', dueSoonNotifiedAt: '', updatedAt: nowIso_() };
  if (newDue && newDue.dueDate) { patch.dueDate = newDue.dueDate; patch.dueTime = newDue.dueTime || ''; }
  else if (t.holdParty && t.holdParty !== 'internal' && t.dueDate) {
    var end = dueEnd_(t.dueDate, t.dueTime);
    // Deadline was paused: whatever time was left when the hold began is given back.
    if (end && end.getTime() > since) {
      var shifted = new Date(end.getTime() + held);
      patch.dueDate = Utilities.formatDate(shifted, Session.getScriptTimeZone(), 'yyyy-MM-dd');
      if (t.dueTime) patch.dueTime = Utilities.formatDate(shifted, Session.getScriptTimeZone(), 'HH:mm');
    } else if (end) {
      // It was already late when put on hold — give one day after resuming.
      var d1 = new Date(Date.now() + 864e5);
      patch.dueDate = Utilities.formatDate(d1, Session.getScriptTimeZone(), 'yyyy-MM-dd');
    }
  }
  dbUpdate_('Tasks', t.taskId, patch);
  var back = t.prevStatus && t.prevStatus !== STATUS.ON_HOLD ? t.prevStatus : (t.assigneeEmail ? STATUS.ASSIGNED : STATUS.NEW);
  if (back === STATUS.COMPLETED || back === STATUS.CANCELLED) back = t.assigneeEmail ? STATUS.IN_PROGRESS : STATUS.NEW;
  setStatus_(dbGet_('Tasks', t.taskId), back, actor, note || 'Resumed');
  logActivity_(t.taskId, actor, 'resume', '', '', (note || 'Resumed') + ' · on hold ' + Math.max(1, Math.round(held / 864e5 * 10) / 10) + ' day(s)' +
    (patch.dueDate && patch.dueDate !== t.dueDate ? ' · new due ' + dueText_(patch.dueDate, patch.dueTime !== undefined ? patch.dueTime : t.dueTime) : ''), 'team');
  if (!silent && t.assigneeEmail && (!actor || actor.email !== t.assigneeEmail)) {
    notify_([t.assigneeEmail], 'task_status', 'Resumed: ' + t.title, t.taskId + ' is active again.' + (patch.dueDate ? ' Due ' + dueText_(patch.dueDate, patch.dueTime || '') + '.' : ''), 'task/' + t.taskId, true);
  }
}

function api_holdTask(taskId, input) {
  return respond_(function () {
    var u = currentUser_();
    input = input || {};
    var reason = str_(input.reason, 1000, 'Reason', true);
    if (reason.length < 4) throw AppError_('VALIDATION', 'Say why the task is on hold, e.g. “Waiting for NI table and barcode”.');
    var party = oneOf_(String(input.party || 'internal'), Object.keys(HOLD_PARTIES), 'Waiting on');
    var dept = str_(input.dept, 100, 'Department', false);
    return withLock_(function () {
      var t = requireTask_(u, taskId);
      if (!taskPermissions_(u, t).canHold) throw AppError_('INVALID_STATE', 'This task can’t be put on hold now.');
      holdTask_(t, u, { reason: reason, party: party, dept: dept, notifyRequester: input.notifyRequester !== false });
      return { status: STATUS.ON_HOLD };
    });
  });
}

/** Resume a held task. input.dueDate/dueTime (optional) set a new deadline; otherwise it is moved out by the time held. */
function api_resumeTask(taskId, input) {
  return respond_(function () {
    var u = currentUser_();
    input = input || {};
    var due = input.dueDate ? { dueDate: date_(input.dueDate, 'Due date', true), dueTime: time_(input.dueTime, 'Due time', false) } : null;
    return withLock_(function () {
      var t = requireTask_(u, taskId);
      if (t.status !== STATUS.ON_HOLD) throw AppError_('INVALID_STATE', 'This task is not on hold.');
      if (!taskPermissions_(u, t).canResume) throw AppError_('FORBIDDEN', 'Only the team leader or the assigned designer can resume this task.');
      endHold_(t, u, 'Resumed', false, due);
      recomputeTaskStatus_(t.taskId, u);
      return { status: dbGet_('Tasks', t.taskId).status, dueDate: dbGet_('Tasks', t.taskId).dueDate };
    });
  });
}

/**
 * Leader reopens a completed task for new changes. The approved files stay as
 * the "final" versions until new ones are approved. input: { reason, deliverableIds?, dueDate, dueTime }
 */
/**
 * Puts a finished task back to "Changes Requested" (caller holds the lock and checked rights).
 * deliverableIds: which creatives need changes (all when empty). Approved files stay final until replaced.
 */
function reopenTask_(t, actor, reason, dueDate, dueTime, deliverableIds, strict) {
  var dels = taskDeliverables_(t.taskId).filter(function (d) { return d.status !== DSTATUS.REJECTED && d.status !== DSTATUS.SKIPPED; });
  var pick = Array.isArray(deliverableIds) && deliverableIds.length ? deliverableIds.map(String) : dels.map(function (d) { return d.deliverableId; });
  var chosen = dels.filter(function (d) { return pick.indexOf(d.deliverableId) !== -1; });
  if (!chosen.length && dels.length) {
    if (strict) throw AppError_('VALIDATION', 'Choose at least one creative to change.');
    return [];
  }
  var now = nowIso_();
  chosen.forEach(function (d) { dbUpdate_('CreativeSubmissions', d.deliverableId, { status: DSTATUS.CHANGES, updatedAt: now }); });
  dbUpdate_('Tasks', t.taskId, {
    status: STATUS.CHANGES, prevStatus: t.status, completedAt: '', progress: '50', dueDate: dueDate, dueTime: dueTime,
    reopenedAt: now, reopenReason: reason, reopenCount: String((Number(t.reopenCount) || 0) + 1),
    overdueNotifiedAt: '', dueSoonNotifiedAt: '', updatedAt: now
  });
  logActivity_(t.taskId, actor, 'reopened', t.status, STATUS.CHANGES, reason + ' · ' + chosen.length + ' creative(s) · due ' + dueText_(dueDate, dueTime), 'team');
  var req = dbGet_('Requirements', t.requirementId);
  if (req && req.status === 'Completed') dbUpdate_('Requirements', req.requirementId, { status: 'Received', updatedAt: now });
  if (t.assigneeEmail && t.assigneeEmail !== actor.email) {
    notify_([t.assigneeEmail], 'task_reopened', 'Reopened for changes: ' + t.title,
      (actor.role === 'requester' ? 'Reopened by the requester (' + (actor.name || actor.email) + ').\n\n' : '') +
      'What needs to change:\n\n' + reason + '\n\nCreatives: ' + chosen.map(function (d) { return d.title; }).join(', ') + '\nDue ' + dueText_(dueDate, dueTime) +
      '\n\nThe approved files stay as the final versions until the new ones are approved.', 'task/' + t.taskId, true);
  }
  return chosen;
}

function api_reopenTask(taskId, input) {
  return respond_(function () {
    var u = currentUser_();
    input = input || {};
    var reason = str_(input.reason, 2000, 'What needs to change', true);
    if (reason.length < 5) throw AppError_('VALIDATION', 'Describe the changes needed.');
    var dueDate = date_(input.dueDate, 'New due date', true), dueTime = time_(input.dueTime, 'Due time', false);
    if (dueDate < isoDateOnly_()) throw AppError_('VALIDATION', 'The new due date can’t be in the past.');
    return withLock_(function () {
      var t = requireTask_(u, taskId);
      if (t.status !== STATUS.COMPLETED && t.status !== STATUS.APPROVED) throw AppError_('INVALID_STATE', 'Only a completed task can be reopened.');
      if (!isLeader_(u) && !settings_().designersCanReopen) throw AppError_('FORBIDDEN', 'Ask your team leader to reopen this task.');
      var chosen = reopenTask_(t, u, reason, dueDate, dueTime, input.deliverableIds, true);
      // A designer reopening their own work: the leader is told (no reopen bonus for this — see pointsTable_).
      if (!isLeader_(u)) notify_(leaderEmails_(), 'task_reopened', displayName_(u.email) + ' reopened ' + t.title,
        displayName_(u.email) + ' reopened their finished task ' + t.taskId + ' to update it.\n\n“' + reason + '”', 'task/' + t.taskId, false);
      return { status: STATUS.CHANGES, reopened: chosen.length };
    });
  });
}

/** Leader splits a requirement into another task. */
function api_createTaskFromRequirement(requirementId, input) {
  return respond_(function () {
    var u = requireLeader_();
    input = input || {};
    var title = str_(input.title, 150, 'Title', true);
    var qty = int_(input.deliverablesRequired || 1, 1, 50, 'Deliverables required');
    return withLock_(function () {
      var req = dbGet_('Requirements', str_(requirementId, 40, 'Requirement', true));
      if (!req) throw AppError_('NOT_FOUND', 'Requirement not found.');
      var base = dbFind_('Tasks', function (t) { return t.requirementId === req.requirementId; })[0] || {};
      var taskId = nextSeqId_('GFX');
      var now = nowIso_();
      dbInsert_('Tasks', {
        taskId: taskId, requirementId: req.requirementId, title: title,
        brief: str_(input.brief, LIMITS.TEXT_LONG, 'Brief', false) || req.brief, creativeType: base.creativeType || req.creativeType,
        purpose: req.purpose, campaign: req.campaign, product: req.product, deliverablesRequired: String(qty),
        dimensions: str_(input.dimensions, 200, 'Dimensions', false) || req.dimensions, formats: '', copyText: req.copyText,
        referenceUrls: req.referenceUrls, assigneeEmail: '', assignedBy: '', assignedAt: '', startDate: '',
        dueDate: req.preferredDate, dueTime: req.preferredTime, priority: req.priorityRequested, status: STATUS.READY, prevStatus: '', progress: '0',
        instructions: req.instructions, internalNotes: '', folderId: req.folderId, completedAt: '', dueSoonNotifiedAt: '',
        overdueNotifiedAt: '', createdBy: u.email, createdAt: now, updatedAt: now
      });
      logActivity_(taskId, u, 'created', '', STATUS.READY, 'Split from ' + req.requirementId, 'team');
      return { taskId: taskId };
    });
  });
}


/** Assigns a task (caller holds the lock and has checked leader rights). */
function assignInternal_(u, t, o) {
  var assignee = o.assignee, dueDate = o.dueDate, dueTime = o.dueTime || '', startDate = o.startDate || '', priority = o.priority, note = o.note || '';
  var instructions = o.instructions;
  if (CLOSED.indexOf(t.status) !== -1) throw AppError_('INVALID_STATE', 'This task is ' + t.status.toLowerCase() + '. Reopen it before assigning.');
  var member = userByEmail_(assignee);
  if (!member || !bool_(member.active)) throw AppError_('VALIDATION', 'That person is not an active team member.');
  var previous = t.assigneeEmail;
  var patch = { assigneeEmail: member.email.toLowerCase(), assignedBy: u.email, assignedAt: nowIso_(), dueDate: dueDate, dueTime: dueTime,
    priority: priority, updatedAt: nowIso_() };
  if (startDate) patch.startDate = startDate;
  if (instructions !== undefined) patch.instructions = instructions;
  if (o.folderPath !== undefined) patch.folderPath = cleanPath_(o.folderPath);
  if (o.sizes !== undefined && o.sizes !== null) patch.sizes = cleanSizes_(o.sizes);
  if (o.fixedPoints !== undefined) patch.fixedPoints = fixedPts_(o.fixedPoints);
  if (o.bonusPoints !== undefined && o.bonusPoints !== '' && o.bonusPoints !== null) patch.bonusPoints = String(int_(o.bonusPoints, 0, 1000, 'Bonus points'));
  var bonus = Number(patch.bonusPoints !== undefined ? patch.bonusPoints : t.bonusPoints) || 0;
  dbUpdate_('Tasks', t.taskId, patch);
  dbInsert_('TaskAssignments', { assignmentId: 'ASG-' + uuid_(), taskId: t.taskId, assigneeEmail: patch.assigneeEmail,
    previousAssignee: previous || '', assignedBy: u.email, dueDate: dueDate, dueTime: dueTime, priority: priority, note: note, assignedAt: nowIso_() });
  logActivity_(t.taskId, u, 'assigned', previous || '', patch.assigneeEmail, note, 'leader');
  logActivity_(t.taskId, u, 'assignment', '', previous ? 'reassigned' : 'assigned', 'due ' + dueText_(dueDate, dueTime) + ' · ' + priority + ' priority', 'team');

  var fresh = dbGet_('Tasks', t.taskId);
  if (PRE_ASSIGN.indexOf(fresh.status) !== -1) setStatus_(fresh, STATUS.ASSIGNED, u, '');
  else if (fresh.status === STATUS.ON_HOLD && PRE_ASSIGN.indexOf(fresh.prevStatus) !== -1) dbUpdate_('Tasks', t.taskId, { prevStatus: STATUS.ASSIGNED });

  var req = dbGet_('Requirements', t.requirementId);
  if (req && req.status === 'Received') dbUpdate_('Requirements', req.requirementId, { status: 'In work', updatedAt: nowIso_() });

  notify_([patch.assigneeEmail], previous ? 'task_reassigned' : 'task_assigned',
    (previous && previous !== patch.assigneeEmail ? 'Reassigned to you: ' : 'New task: ') + t.title,
    t.taskId + ' · due ' + dueText_(dueDate, dueTime) + ' · ' + priority + ' priority' + (bonus ? '\n\nBonus: +' + bonus + ' points when this task is completed.' : '') +
    (fresh.fixedPoints !== '' && fresh.fixedPoints !== undefined ? '\n\nPoints for this task: ' + fresh.fixedPoints + ' (set by the team leader, paid when completed).' : '') +
    (note ? '\n\n' + note : '') + (instructions ? '\n\n' + instructions : ''), 'task/' + t.taskId);
  if (previous && previous !== patch.assigneeEmail) {
    notify_([previous], 'task_reassigned', 'Task moved off your list: ' + t.title, t.taskId + ' has been reassigned by the team leader.', 'overview');
  }
}

/**
 * Divide one task between several designers.
 * parts: [{ assigneeEmail, count, note }]. The first part keeps this task;
 * each other part becomes a new task on the same requirement, already assigned.
 */
function api_divideTask(taskId, input) {
  return respond_(function () {
    var u = requireLeader_();
    input = input || {};
    var parts = Array.isArray(input.parts) ? input.parts : [];
    if (parts.length < 2 || parts.length > 10) throw AppError_('VALIDATION', 'Choose between 2 and 10 designers.');
    var dueDate = date_(input.dueDate, 'Due date', true);
    var dueTime = time_(input.dueTime, 'Due time', false);
    var priority = oneOf_(str_(input.priority, 20, 'Priority', true), settings_().priorities, 'Priority');
    var clean = parts.map(function (p, i) {
      return {
        assignee: email_(p.assigneeEmail, 'Designer ' + (i + 1), true),
        count: int_(p.count, 1, 50, 'Creatives for designer ' + (i + 1)),
        note: str_(p.note, 1000, 'Note', false),
        category: str_(p.category, 80, 'Category', false),
        folderPath: cleanPath_(str_(p.folderPath, 250, 'Folder', false)),
        bonusPoints: p.bonusPoints === '' || p.bonusPoints === undefined || p.bonusPoints === null ? undefined : int_(p.bonusPoints, 0, 1000, 'Bonus points')
      };
    });
    return withLock_(function () {
      var t = requireTask_(u, taskId);
      if (CLOSED.indexOf(t.status) !== -1) throw AppError_('INVALID_STATE', 'This task is ' + t.status.toLowerCase() + '.');
      if (taskDeliverables_(t.taskId).length) throw AppError_('INVALID_STATE', 'Creatives were already uploaded on this task, so it can’t be divided. Use “Add task” for extra work instead.');
      applyCampaignChoice_(u, t, input);
      clean.forEach(function (p) {
        var m = userByEmail_(p.assignee);
        if (!m || !bool_(m.active)) throw AppError_('VALIDATION', p.assignee + ' is not an active team member.');
      });
      var n = clean.length, baseTitle = t.title.replace(/ \(\d+\/\d+\)$/, '');
      var ids = [t.taskId];
      // Part 1 stays on this task
      var partTitle = function (i) { return baseTitle + (clean[i].category ? ' — ' + clean[i].category : '') + ' (' + (i + 1) + '/' + n + ')'; };
      dbUpdate_('Tasks', t.taskId, { title: partTitle(0), deliverablesRequired: String(clean[0].count),
        creativeType: clean[0].category || t.creativeType, folderPath: clean[0].folderPath || t.folderPath || '', updatedAt: nowIso_() });
      logActivity_(t.taskId, u, 'updated', '', 'divided into ' + n + ' parts', '', 'team');
      assignInternal_(u, dbGet_('Tasks', t.taskId), { assignee: clean[0].assignee, dueDate: dueDate, dueTime: dueTime, priority: priority, note: clean[0].note, bonusPoints: clean[0].bonusPoints, sizes: input.sizes });
      // Parts 2..n become new tasks
      for (var i = 1; i < n; i++) {
        var newId = nextSeqId_('GFX');
        var now = nowIso_();
        var copy = {};
        SCHEMA.Tasks.forEach(function (c) { copy[c] = t[c]; });
        Object.assign(copy, {
          taskId: newId, title: partTitle(i), deliverablesRequired: String(clean[i].count), creativeType: clean[i].category || t.creativeType,
          folderPath: clean[i].folderPath || t.folderPath || '',
          assigneeEmail: '', assignedBy: '', assignedAt: '', status: STATUS.READY, prevStatus: '', progress: '0',
          completedAt: '', dueSoonNotifiedAt: '', overdueNotifiedAt: '', internalNotes: '', createdBy: u.email, createdAt: now, updatedAt: now
        });
        dbInsert_('Tasks', copy);
        logActivity_(newId, u, 'created', '', STATUS.READY, 'Divided from ' + t.taskId, 'team');
        assignInternal_(u, dbGet_('Tasks', newId), { assignee: clean[i].assignee, dueDate: dueDate, dueTime: dueTime, priority: priority, note: clean[i].note, bonusPoints: clean[i].bonusPoints, sizes: input.sizes });
        ids.push(newId);
      }
      return { taskIds: ids };
    });
  });
}

/**
 * Leader gives the team work directly — no request form. Creates an internal
 * request (so tracking, folders and reports work the same) and assigns it.
 */
function api_createDirectTask(input) {
  return respond_(function () {
    var u = requireLeader_();
    input = input || {};
    var s = settings_();
    var title = str_(input.title, 150, 'Task title', true);
    var brief = str_(input.brief, LIMITS.TEXT_LONG, 'Details', false) || title;
    var assignee = email_(input.assigneeEmail, 'Designer', true);
    var qty = int_(input.quantity || 1, 1, 50, 'Number of creatives');
    var dueDate = date_(input.dueDate, 'Due date', true), dueTime = time_(input.dueTime, 'Due time', false);
    if (dueDate < isoDateOnly_()) throw AppError_('VALIDATION', 'The due date can’t be in the past.');
    var priority = oneOf_(str_(input.priority, 20, 'Priority', false) || 'Medium', s.priorities, 'Priority');
    var category = str_(input.category, 80, 'Category', false);
    var folderPath = cleanPath_(str_(input.folderPath, 250, 'Folder', false));
    var department = str_(input.department, 100, 'Department', false) || 'Graphics team';
    var refs = urls_(input.referenceUrls);
    var intoReq = str_(input.requirementId, 40, 'Request', false), intoCamp = str_(input.campaignId, 40, 'Campaign', false);
    return withLock_(function () {
      var m = userByEmail_(assignee);
      if (!m || !bool_(m.active)) throw AppError_('VALIDATION', 'Choose an active team member.');
      var now = nowIso_();
      if (intoReq) {
        // Extra work inside an existing request: same folder, same Drive link, same tracking for the requester.
        var req0 = dbGet_('Requirements', intoReq);
        if (!req0) throw AppError_('NOT_FOUND', 'Request not found.');
        var tid = nextSeqId_('GFX');
        dbInsert_('Tasks', {
          taskId: tid, requirementId: req0.requirementId, title: title, brief: brief, creativeType: category, purpose: '', campaign: '', product: '',
          deliverablesRequired: String(qty), dimensions: '', formats: '', copyText: '', referenceUrls: refs.join('\n') || req0.referenceUrls,
          assigneeEmail: '', assignedBy: '', assignedAt: '', startDate: '', dueDate: dueDate, dueTime: dueTime, priority: priority,
          status: STATUS.READY, prevStatus: '', progress: '0', instructions: '', internalNotes: '', folderId: req0.folderId, completedAt: '',
          dueSoonNotifiedAt: '', overdueNotifiedAt: '', createdBy: u.email, createdAt: now, updatedAt: now, folderPath: folderPath
        });
        if (req0.status === 'Completed') dbUpdate_('Requirements', req0.requirementId, { status: 'In work', updatedAt: now });
        logActivity_(tid, u, 'created', '', STATUS.READY, 'added by the team leader to ' + req0.requirementId, 'team');
        assignInternal_(u, dbGet_('Tasks', tid), { assignee: m.email, dueDate: dueDate, dueTime: dueTime, priority: priority, instructions: str_(input.instructions, 2000, 'Instructions', false), bonusPoints: input.bonusPoints, sizes: input.sizes, fixedPoints: input.fixedPoints });
        return { taskId: tid, requirementId: req0.requirementId, campaignId: req0.campaignId || '' };
      }
      if (intoCamp && !dbGet_('Campaigns', intoCamp)) throw AppError_('NOT_FOUND', 'Campaign not found.');
      var reqId = nextSeqId_('REQ'), taskId = nextSeqId_('GFX');
      var folder = DriveApp.getFolderById(ensureFolderId_('references', [String(new Date().getFullYear())])).createFolder(reqId);
      dbInsert_('Requirements', {
        requirementId: reqId, requesterName: u.name, department: department, email: '', phone: '', title: title, creativeType: '',
        purpose: '', brief: brief, campaign: '', product: '', quantity: String(qty), dimensions: '', platform: '', copyText: '',
        referenceUrls: refs.join('\n'), typeFields: '{}', preferredDate: dueDate, priorityRequested: priority, instructions: '',
        folderId: folder.getId(), status: 'Received', notifiedAt: now, submittedAt: now, updatedAt: now, preferredTime: dueTime, submittedBy: u.email,
        campaignId: intoCamp || ''
      });
      dbInsert_('Tasks', {
        taskId: taskId, requirementId: reqId, title: title, brief: brief, creativeType: category, purpose: '', campaign: '', product: '',
        deliverablesRequired: String(qty), dimensions: '', formats: '', copyText: '', referenceUrls: refs.join('\n'),
        assigneeEmail: '', assignedBy: '', assignedAt: '', startDate: '', dueDate: dueDate, dueTime: dueTime, priority: priority,
        status: STATUS.READY, prevStatus: '', progress: '0', instructions: '', internalNotes: '', folderId: folder.getId(), completedAt: '',
        dueSoonNotifiedAt: '', overdueNotifiedAt: '', createdBy: u.email, createdAt: now, updatedAt: now, folderPath: folderPath
      });
      logActivity_(taskId, u, 'created', '', STATUS.READY, 'created by the team leader (' + reqId + ')', 'team');
      assignInternal_(u, dbGet_('Tasks', taskId), { assignee: m.email, dueDate: dueDate, dueTime: dueTime, priority: priority, instructions: str_(input.instructions, 2000, 'Instructions', false), bonusPoints: input.bonusPoints, sizes: input.sizes, fixedPoints: input.fixedPoints });
      return { taskId: taskId, requirementId: reqId, campaignId: intoCamp || '' };
    });
  });
}

/* ---------- designer + leader actions ---------- */

function api_updateProgress(taskId, progress, note) {
  return respond_(function () {
    var u = currentUser_();
    var p = Number(progress);
    if (PROGRESS_STEPS.indexOf(p) === -1) throw AppError_('VALIDATION', 'Progress must be one of ' + PROGRESS_STEPS.join(', ') + '%.');
    note = str_(note, 1000, 'Progress note', false);
    return withLock_(function () {
      var t = requireTask_(u, taskId);
      if (!taskPermissions_(u, t).canProgress) throw AppError_('INVALID_STATE', 'Progress can’t be updated while the task is ' + t.status.toLowerCase() + '.');
      dbUpdate_('Tasks', t.taskId, { progress: String(p), updatedAt: nowIso_() });
      logActivity_(t.taskId, u, 'progress', t.progress + '%', p + '%', note, 'team');
      // 100% never completes a task; only approvals (or a leader override) do.
      if (t.status === STATUS.ASSIGNED && p > 0) setStatus_(dbGet_('Tasks', t.taskId), STATUS.IN_PROGRESS, u, 'Work started');
      return { status: dbGet_('Tasks', t.taskId).status, progress: p };
    });
  });
}

function api_addComment(taskId, text, leaderOnly) {
  return respond_(function () {
    var u = currentUser_();
    text = str_(text, 2000, 'Comment', true);
    return withLock_(function () {
      var t = requireTask_(u, taskId);
      var vis = isLeader_(u) && leaderOnly ? 'leader' : 'team';
      logActivity_(t.taskId, u, 'comment', '', '', text, vis);
      if (vis === 'team') {
        var to = isLeader_(u) ? [t.assigneeEmail] : leaderEmails_();
        notify_(to.filter(function (e) { return e && e !== u.email; }), 'comment', 'New comment on ' + t.taskId,
          (isLeader_(u) ? 'Team leader' : u.name) + ': ' + text.slice(0, 300), 'task/' + t.taskId, false);
      }
      return true;
    });
  });
}

function uniq_(arr) {
  var seen = {}, out = [];
  arr.forEach(function (x) { if (x && !seen[x]) { seen[x] = true; out.push(x); } });
  return out.sort();
}

/* ---------- delete (team leader) ---------- */

/**
 * Permanently deletes a task with its creatives, versions, review links,
 * decisions and activity. If it was the only task of its requirement, the
 * requirement (and its reference files) goes too, so it disappears from the
 * requester's "My requests". Drive files are moved to the Drive trash
 * (recoverable for 30 days), and nightly backups keep the old rows.
 */
function api_deleteTask(taskId) {
  return respond_(function () {
    var u = requireLeader_();
    return withLock_(function () {
      var t = requireTask_(u, taskId);
      var id = t.taskId;
      var files = [];
      dbFind_('CreativeVersions', function (v) { return v.taskId === id; }).forEach(function (v) { files.push(v.fileId, v.approvedFileId); });
      var requestIds = {};
      dbFind_('ApprovalRequests', function (r) { return r.taskId === id; }).forEach(function (r) { requestIds[r.requestId] = true; });

      var siblings = dbFind_('Tasks', function (x) { return x.requirementId === t.requirementId && x.taskId !== id; });
      var dropReq = !!t.requirementId && !siblings.length;
      var req = dropReq ? dbGet_('Requirements', t.requirementId) : null;

      dbFind_('ReferenceFiles', function (a) { return a.taskId === id || (dropReq && a.requirementId === t.requirementId); })
        .forEach(function (a) { files.push(a.fileId); });

      dbDeleteWhere_('ReviewTokens', function (k) { return requestIds[k.requestId]; });
      dbDeleteWhere_('ApprovalDecisions', function (x) { return x.taskId === id; });
      dbDeleteWhere_('ApprovalRequests', function (x) { return x.taskId === id; });
      dbDeleteWhere_('CreativeVersions', function (x) { return x.taskId === id; });
      dbDeleteWhere_('CreativeSubmissions', function (x) { return x.taskId === id; });
      dbDeleteWhere_('TaskAssignments', function (x) { return x.taskId === id; });
      dbDeleteWhere_('TaskActivity', function (x) { return x.taskId === id; });
      dbDeleteWhere_('Notifications', function (x) { return x.route === 'task/' + id; });
      dbDeleteWhere_('ReferenceFiles', function (a) { return a.taskId === id || (dropReq && a.requirementId === t.requirementId); });
      dbDeleteWhere_('Tasks', function (x) { return x.taskId === id; });
      if (dropReq) {
        dbDeleteWhere_('Requirements', function (r) { return r.requirementId === t.requirementId; });
      }

      files.filter(Boolean).forEach(function (f) { try { DriveApp.getFileById(f).setTrashed(true); } catch (e) { /* already gone */ } });
      if (dropReq && req && req.folderId) { try { DriveApp.getFolderById(req.folderId).setTrashed(true); } catch (e) { /* ignore */ } }

      if (t.assigneeEmail && t.assigneeEmail !== u.email) {
        notify_([t.assigneeEmail], 'task_deleted', 'Task deleted: ' + t.title, id + ' was deleted by ' + u.name + '. No further work is needed.', 'overview', false);
      }
      console.log('Task ' + id + ' deleted by ' + u.email + (dropReq ? ' (with requirement ' + t.requirementId + ')' : ''));
      return { deleted: id, requirementDeleted: dropReq ? t.requirementId : '' };
    });
  });
}


/* ---------- leader does it themselves / closes a request ---------- */

/**
 * Leader uploaded the final files themselves (no designer): the drafts on the task are approved
 * as final and the task completes — the requester gets the usual Drive-link email when it's the last one.
 */
function api_leaderDeliver(taskId, versionIds) {
  return respond_(function () {
    var u = requireLeader_();
    return withLock_(function () {
      var t = requireTask_(u, taskId);
      if (CLOSED.indexOf(t.status) !== -1) throw AppError_('INVALID_STATE', 'This task is ' + t.status.toLowerCase() + '.');
      var wanted = Array.isArray(versionIds) && versionIds.length ? versionIds.map(String) : null;
      var drafts = dbFind_('CreativeVersions', function (v) { return v.taskId === t.taskId && v.status === VSTATUS.DRAFT && (!wanted || wanted.indexOf(v.versionId) !== -1); });
      if (!drafts.length) throw AppError_('VALIDATION', 'Upload the files first.');
      if (!t.assigneeEmail) {
        dbUpdate_('Tasks', t.taskId, { assigneeEmail: u.email, assignedBy: u.email, assignedAt: nowIso_(), status: STATUS.IN_PROGRESS, prevStatus: t.status, updatedAt: nowIso_() });
        logActivity_(t.taskId, u, 'assigned', '', u.email, 'Done by the team leader', 'team');
      }
      var ids = drafts.map(function (v) {
        var d = dbGet_('CreativeSubmissions', v.deliverableId);
        supersedeOpenRequests_(d.deliverableId, null);
        dbInsert_('ApprovalRequests', { requestId: 'APR-' + uuid_(), versionId: v.versionId, deliverableId: d.deliverableId, taskId: t.taskId, status: 'Open', createdBy: u.email, createdAt: nowIso_(), closedAt: '' });
        dbUpdate_('CreativeVersions', v.versionId, { status: VSTATUS.AWAITING, submittedAt: nowIso_() });
        dbUpdate_('CreativeSubmissions', d.deliverableId, { status: DSTATUS.AWAITING, updatedAt: nowIso_() });
        return v.versionId;
      });
      approveMany_(ids, '', { name: u.name, email: u.email }, 'portal', u, function (id) {
        return dbFind_('ApprovalRequests', function (x) { return x.versionId === id && x.status === 'Open'; })[0];
      });
      var fresh = dbGet_('Tasks', t.taskId);
      if (fresh.status !== STATUS.COMPLETED) completeTask_(fresh, u, 'Final files uploaded by the team leader');
      return { approved: ids.length, status: STATUS.COMPLETED };
    });
  });
}

/**
 * Leader closes a whole request — with or without files. Tasks that already have approved
 * creatives complete; the rest are cancelled. The requester gets one email with the reason
 * (and the Drive link if anything was approved).
 */
function api_closeRequest(id, input) {
  return respond_(function () {
    var u = requireLeader_();
    input = input || {};
    var reason = str_(input.reason, 1000, 'Reason', true);
    if (reason.length < 3) throw AppError_('VALIDATION', 'Add a short reason.');
    return withLock_(function () {
      var req = dbGet_('Requirements', str_(id, 40, 'Request', true));
      if (!req) { var tt = dbGet_('Tasks', id); req = tt && dbGet_('Requirements', tt.requirementId); }
      if (!req) throw AppError_('NOT_FOUND', 'Request not found.');
      var tasks = dbFind_('Tasks', function (t) { return t.requirementId === req.requirementId; });
      var open = tasks.filter(function (t) { return CLOSED.indexOf(t.status) === -1; });
      if (!open.length) throw AppError_('INVALID_STATE', 'This request is already finished.');
      dbUpdate_('Requirements', req.requirementId, { closedAt: nowIso_(), closedBy: u.email, closedReason: reason, updatedAt: nowIso_() });
      var completed = 0, cancelled = 0;
      open.forEach(function (t) {
        // Nothing left waiting for a decision on a closed request.
        dbFind_('ApprovalRequests', function (x) { return x.taskId === t.taskId && x.status === 'Open'; }).forEach(function (x) {
          dbUpdate_('ApprovalRequests', x.requestId, { status: 'Closed', closedAt: nowIso_() });
          try { revokeTokens_(x.requestId, 'request closed'); } catch (e) { /* none */ }
        });
        var hasApproved = taskDeliverables_(t.taskId).some(function (d) { return d.status === DSTATUS.APPROVED; });
        if (hasApproved) { completeTask_(dbGet_('Tasks', t.taskId), u, 'Request closed: ' + reason); completed++; }
        else {
          dbUpdate_('Tasks', t.taskId, { status: STATUS.CANCELLED, prevStatus: t.status, updatedAt: nowIso_() });
          logActivity_(t.taskId, u, 'status', t.status, STATUS.CANCELLED, 'Request closed: ' + reason, 'team');
          if (t.assigneeEmail && t.assigneeEmail !== u.email) notify_([t.assigneeEmail], 'task_closed', 'Closed: ' + t.title, 'The team leader closed this request — no more work needed.\n\n“' + reason + '”', 'task/' + t.taskId, true);
          cancelled++;
        }
      });
      dbUpdate_('Requirements', req.requirementId, { status: 'Closed', updatedAt: nowIso_() });
      var share = null;
      if (completed) { try { share = shareFinalFolder_(dbGet_('Requirements', req.requirementId)); } catch (e) { share = null; } }
      if (input.notify !== false && settings_().emailNotifications && mailRule_('req_closed')) {
        requesterEmails_(req).forEach(function (em) {
          var track = trackUrl_(issueTrackToken_(em));
          sendMail_(em, 'Your request was closed (' + req.requirementId + ')',
            'Hi ' + req.requesterName + ',\n\nThe graphics team closed your request "' + req.title + '".\n\nReason: ' + reason +
            (share && share.url ? '\n\nThe creatives that were finished are here:\n' + share.url : '') + '\n\nYour requests: ' + track,
            share && share.url ? { label: 'Open the Drive folder', url: share.url } : { label: 'See my requests', url: track });
        });
      }
      return { completed: completed, cancelled: cancelled };
    });
  });
}

/* ---------- designer shares part of their task with teammates ---------- */

/**
 * The designer (or leader) hands some creatives to teammates. Each helper gets their own task in the
 * same request — same brief, due date and Drive folder — so all files still land in one place.
 * parts: [{ assigneeEmail, count, note }]
 */
function api_shareWork(taskId, input) {
  return respond_(function () {
    var u = currentUser_();
    input = input || {};
    var parts = Array.isArray(input.parts) ? input.parts : [];
    if (!parts.length || parts.length > 8) throw AppError_('VALIDATION', 'Choose 1 to 8 teammates.');
    var clean = parts.map(function (p, i) {
      return { assignee: email_(p.assigneeEmail, 'Teammate ' + (i + 1), true), count: int_(p.count, 1, 50, 'Creatives for teammate ' + (i + 1)), note: str_(p.note, 1000, 'Note', false) };
    });
    return withLock_(function () {
      var t = requireTask_(u, taskId);
      if (!taskPermissions_(u, t).canShareWork) throw AppError_(isLeader_(u) || settings_().designersCanShare ? 'INVALID_STATE' : 'FORBIDDEN',
        isLeader_(u) || settings_().designersCanShare ? 'This task can’t be shared now.' : 'Ask your team leader to divide this task.');
      var seen = {};
      clean.forEach(function (p) {
        var m = userByEmail_(p.assignee);
        if (!m || !bool_(m.active)) throw AppError_('VALIDATION', p.assignee + ' is not an active team member.');
        if (p.assignee === t.assigneeEmail) throw AppError_('VALIDATION', 'Pick teammates other than the person doing the task.');
        if (seen[p.assignee]) throw AppError_('VALIDATION', 'Each teammate only once.'); seen[p.assignee] = 1;
      });
      var qty = Math.max(1, Number(t.deliverablesRequired) || 1), nSizes = Math.max(1, sizesOf_(t).length);
      var files = taskDeliverables_(t.taskId).filter(function (d) { return d.status !== DSTATUS.REJECTED && d.status !== DSTATUS.SKIPPED; }).length;
      var used = Math.ceil(files / nSizes);
      var give = clean.reduce(function (a, p) { return a + p.count; }, 0);
      var keep = qty - give;
      if (keep < Math.max(1, used)) throw AppError_('VALIDATION', 'You can share up to ' + Math.max(0, qty - Math.max(1, used)) + ' creative(s) — ' +
        (used ? used + ' already uploaded stay with this task.' : 'keep at least one for yourself, or ask the leader to reassign.'));
      var fixed = t.fixedPoints !== '' && t.fixedPoints !== undefined && t.fixedPoints !== null ? Number(t.fixedPoints) || 0 : null;
      var owner = displayName_(t.assigneeEmail), base = t.title;
      var ids = [];
      clean.forEach(function (p) {
        var newId = nextSeqId_('GFX'), now = nowIso_(), copy = {};
        SCHEMA.Tasks.forEach(function (c) { copy[c] = t[c]; });
        Object.assign(copy, {
          taskId: newId, title: (base + ' — help from ' + displayName_(p.assignee)).slice(0, 150), deliverablesRequired: String(p.count),
          assigneeEmail: '', assignedBy: '', assignedAt: '', status: STATUS.READY, prevStatus: '', progress: '0', completedAt: '',
          dueSoonNotifiedAt: '', overdueNotifiedAt: '', internalNotes: '', bonusPoints: '', reopenedAt: '', reopenReason: '', reopenCount: '',
          holdReason: '', holdParty: '', holdDept: '', holdSince: '', heldMs: '',
          fixedPoints: fixed === null ? '' : String(Math.round(fixed * p.count / qty)), createdBy: u.email, createdAt: now, updatedAt: now
        });
        dbInsert_('Tasks', copy);
        logActivity_(newId, u, 'created', '', STATUS.READY, 'Shared from ' + t.taskId + ' by ' + displayName_(u.email), 'team');
        assignInternal_(u, dbGet_('Tasks', newId), { assignee: p.assignee, dueDate: t.dueDate, dueTime: t.dueTime, priority: t.priority,
          note: (displayName_(u.email) + ' asked you to help with ' + p.count + ' of the creatives on ' + t.taskId + '.' + (p.note ? '\n\n' + p.note : '')) });
        ids.push(newId);
      });
      var patch = { deliverablesRequired: String(keep), updatedAt: nowIso_() };
      if (fixed !== null) patch.fixedPoints = String(Math.max(0, fixed - clean.reduce(function (a, p) { return a + Math.round(fixed * p.count / qty); }, 0)));
      dbUpdate_('Tasks', t.taskId, patch);
      logActivity_(t.taskId, u, 'shared_work', String(qty), String(keep), 'Shared ' + give + ' creative(s) with ' + clean.map(function (p) { return displayName_(p.assignee) + ' (' + p.count + ')'; }).join(', '), 'team');
      recomputeTaskStatus_(t.taskId, u);
      if (!isLeader_(u)) notify_(leaderEmails_(), 'task_shared', owner + ' shared work on ' + t.title,
        owner + ' handed ' + give + ' of ' + qty + ' creatives on ' + t.taskId + ' to ' + clean.map(function (p) { return displayName_(p.assignee) + ' (' + p.count + ')'; }).join(', ') +
        '. Everything still goes to the same Drive folder.', 'task/' + t.taskId, false);
      return { taskIds: ids, kept: keep };
    });
  });
}


/**
 * Campaign picked in the Assign / Divide window: input.campaignId (existing; '' = no campaign) or
 * input.newCampaign (a name — created if new). Nothing given = leave it as it is. Caller holds the lock.
 */
function applyCampaignChoice_(u, t, input) {
  var newName = str_(input.newCampaign, 80, 'Campaign name', false);
  if (newName) return setTasksCampaign_(u, [t.taskId], '', newName);
  if (input.campaignId === undefined || input.campaignId === null) return null;
  var req = dbGet_('Requirements', t.requirementId) || {};
  if ((req.campaignId || '') === String(input.campaignId)) return null;
  return setTasksCampaign_(u, [t.taskId], String(input.campaignId), '');
}
