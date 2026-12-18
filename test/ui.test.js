/**
 * Browser test: drives the real pages end-to-end in headless Chromium and
 * screenshots them at desktop, tablet and mobile widths (scenario 12).
 * Run: node test/ui.test.js [outDir]
 */
const path = require('path');
const fs = require('fs');
const assert = require('assert');
let pw;
try { pw = require('playwright'); } catch (e) { pw = require('/opt/npm-tools/node_modules/playwright'); }
const { startHarness } = require('./ui-harness');

const OUT = process.argv[2] || path.join(__dirname, 'screens');
fs.mkdirSync(OUT, { recursive: true });
const PORT = 8765, BASE = 'http://localhost:' + PORT;
const LEADER = 'owner@rosierfoods.com', A = 'asha@rosierfoods.com', B = 'bilal@rosierfoods.com';
let sharp; try { sharp = require('sharp'); } catch (e) { sharp = require('/opt/npm-tools/node_modules/sharp'); }
function bannerPng(label, hue) {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="1600" height="1200"><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1">
    <stop offset="0" stop-color="hsl(${hue},70%,22%)"/><stop offset="1" stop-color="hsl(${hue + 20},75%,38%)"/></linearGradient></defs>
    <rect width="1600" height="1200" fill="url(#g)"/><circle cx="1180" cy="620" r="300" fill="#FFF5AD" opacity=".9"/>
    <rect x="1080" y="470" width="200" height="300" rx="30" fill="#A56312"/><text x="120" y="520" font-family="Georgia" font-size="110" fill="#FEFCF6">Diwali Sale</text>
    <text x="120" y="640" font-family="Arial" font-size="56" fill="#FEFCF6">${label}</text><rect x="120" y="740" width="360" height="96" rx="48" fill="#FEFCF6"/>
    <text x="180" y="805" font-family="Arial" font-size="40" fill="#7f4a0b">Shop now</text></svg>`;
  return sharp(Buffer.from(svg)).png().toBuffer();
}
const future = d => new Date(Date.now() + d * 864e5).toISOString().slice(0, 10);

(async () => {
  const { env, server } = await startHarness(PORT);
  env.state.currentUser = LEADER; env.ctx.setup();
  env.call(LEADER, 'api_saveUser', { email: A, name: 'Asha Verma', role: 'designer' });
  env.call(LEADER, 'api_saveUser', { email: 'bilal@rosierfoods.com', name: 'Bilal Khan', role: 'designer' });
  env.call(LEADER, 'api_saveSettings', { publicUrl: 'https://script.google.com/macros/s/PUB/exec', emailRules: { req_review_mail: true } }); // the walkthrough uses the review emails

  // Fake mic/camera so the voice & video note recorder can be tested.
  const browser = await pw.chromium.launch({ args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream'] });
  const errors = [];
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  page.on('pageerror', e => errors.push('pageerror: ' + e.message));
  page.on('console', m => { if (m.type() === 'error' && !/fonts\.g|ERR_|Failed to load resource/.test(m.text())) errors.push('console: ' + m.text()); });
  const shot = async (name, p = page) => p.screenshot({ path: path.join(OUT, name + '.png'), fullPage: true });
  const steps = [];
  const step = async (name, fn) => { await fn(); steps.push('  ✓ ' + name); };

  try {
    await step('Requester fills and submits the public form (no login)', async () => {
      await page.goto(BASE + '/page');
      await page.waitForSelector('#f');
      await page.fill('#requesterName', 'Meera Sharma');
      await page.fill('#email', 'meera@gmail.com');               // any email is accepted
      await page.selectOption('#department', 'Marketing');
      await page.fill('#preferredDate', future(7));
      await page.fill('#preferredTime', '17:30');
      await page.fill('#quantity', '2');
      await page.fill('#brief', 'Diwali homepage banner\nWarm festive banner, ghee jar hero, diya glow. 1600 x 1200.');
      await page.fill('#referenceUrls', 'https://example.com/moodboard');
      const png = await bannerPng('Moodboard reference', 30);
      await page.setInputFiles('#fileIn', { name: 'moodboard.png', mimeType: 'image/png', buffer: png });
      await shot('01-form-desktop');
      await page.click('#submitBtn');
      await page.waitForSelector('.ref-id', { timeout: 15000 });
      const id = await page.textContent('.ref-id');
      assert.match(id, /^REQ-\d{4}-0001$/);
      await shot('02-form-confirmation');
    });

    await step('Leader sees the requirement, assigns it from the task page', async () => {
      await page.goto(BASE + '/page?as=' + LEADER);
      await page.waitForSelector('.kpis');
      await page.waitForSelector('text=Diwali homepage banner');
      await shot('03-leader-overview');
      await page.click('[data-r="requirements"]');
      await page.waitForSelector('text=Review & assign');
      await shot('04-requirements');
      await page.click('text=Review & assign');
      await page.waitForSelector('#aAssign');
      await page.click('#aAssign');
      await page.selectOption('#asg', A);
      await page.fill('#add', future(5));
      await page.click('.modal-f >> text=Assign task');
      await page.waitForSelector('text=Reassign');
      await shot('05-task-detail-leader');
    });

    let taskUrl;
    await step('Designer sees only their task, uploads V1 and sends for approval', async () => {
      await page.goto(BASE + '/page?as=' + A);
      await page.waitForSelector('.tcard');
      await shot('06-designer-dashboard');
      await page.click('.tcard');
      await page.waitForSelector('#aUpload');
      await page.click('[data-progress="50"]');
      await page.waitForSelector('[data-progress="50"].on');
      await page.click('#aUpload');
      await page.fill('#u_title', 'Homepage banner — desktop');
      const fc = page.waitForEvent('filechooser');
      await page.click('#u_drop');
      const chooser = await fc;
      await chooser.setFiles({ name: 'banner.png', mimeType: 'image/png', buffer: await bannerPng('Pure A2 Desi Ghee · up to 25% off', 18) });
      await page.click('.modal-f >> text=Upload');
      await page.waitForSelector('.ver', { timeout: 20000 });
      await page.waitForSelector('text=Submitted for Approval');
      await shot('07-designer-task-after-upload');
      assert.strictEqual(await page.locator('#notes').count(), 0, 'designer must not see internal notes panel');
      assert.strictEqual(await page.locator('#aAssign').count(), 0, 'designer must not see assign');
    });

    await step('Reviewer opens the link with no login and requests changes', async () => {
      const mail = env.state.mail.filter(m => /Please review/.test(m.subject)).pop();
      const token = /t=([A-Za-z0-9_-]{40,60})/.exec(mail.body)[1];
      await page.goto(BASE + '/page?p=review&t=' + token);
      await page.waitForSelector('#okBtn');
      const text = await page.textContent('body');
      assert.ok(!/Asha|asha@/.test(text), 'designer identity leaked on review page');
      await shot('08-review-desktop');
      const mob = await browser.newPage({ viewport: { width: 390, height: 844 }, isMobile: true });
      await mob.goto(BASE + '/page?p=review&t=' + token);
      await mob.waitForSelector('#okBtn');
      await shot('09-review-mobile', mob);
      await mob.close();
      await page.fill('#rn', 'Meera Sharma');
      await page.fill('#re', 'meera@rosierfoods.com');
      await page.fill('#cm', 'Make the jar bigger and add ₹ offer price');
      await page.click('#chgBtn');
      await page.click('.modal-f >> text=Send feedback');
      await page.waitForSelector('text=Changes requested');
      await shot('10-review-decided');
    });

    await step('Designer sees feedback; leader sees approvals, reports, team, settings', async () => {
      await page.goto(BASE + '/page?as=' + A);
      await page.waitForSelector('.tcard');
      await page.click('.tcard');
      await page.waitForSelector('.alert.bad');
      assert.ok((await page.textContent('.alert.bad')).includes('Make the jar bigger'));
      await shot('11-designer-feedback');
      await page.goto(BASE + '/page?as=' + LEADER);
      await page.waitForSelector('.kpis');
      for (const [r, name] of [['tasks', '12-task-board'], ['approvals', '13-approvals'], ['reports', '14-reports'], ['team', '15-team'], ['settings', '16-settings']]) {
        await page.click('[data-r="' + r + '"]');
        await page.waitForSelector('.page-h');
        await page.waitForTimeout(150);
        await shot(name);
      }
      await page.click('[data-r="tasks"]');
      await page.waitForSelector('#viewSeg');
      await page.click('[data-v="board"]');
      await page.waitForSelector('.board');
      await shot('17-board-view');
    });

    await step('Requester sees the creative in My requests; leader rewards, then deletes the task', async () => {
      await page.goto(BASE + '/page');
      await page.waitForSelector('#f');
      await page.click('[data-tab="my"]');
      await page.waitForSelector('.cr .ph');
      await page.waitForFunction(() => getComputedStyle(document.querySelector('.cr .ph')).backgroundImage.startsWith('url('));
      assert.ok((await page.textContent('.cr')).includes('Being revised'));
      await shot('19-my-requests-creatives');
      await page.click('.cr .ph');
      await page.waitForSelector('.lightbox img');
      await shot('20-my-requests-view');
      await page.click('.lightbox [data-close]');

      await page.goto(BASE + '/page?as=' + LEADER);
      await page.waitForSelector('.kpis');
      await page.click('[data-r="tasks"]');
      await page.waitForSelector('[data-go^="task/"]');
      await page.click('[data-go^="task/"]');
      await page.waitForSelector('#aReward');
      await page.click('#aReward');
      await page.waitForSelector('.badge-pick');
      await page.click('.badge-pick label:nth-child(2)');
      assert.strictEqual(await page.inputValue('#rw_p'), '30');
      await page.fill('#rw_r', 'Quick turnaround on the Diwali banner');
      await shot('21-give-reward');
      await page.click('.modal-f >> text=Give reward');
      await page.waitForSelector('text=gave a reward');
      await page.click('[data-r="rewards"]');
      await page.waitForSelector('.lboard');
      await shot('22-rewards-leader');

      await page.goto(BASE + '/page?as=' + A);
      await page.waitForSelector('.reward-pill');
      assert.ok((await page.textContent('.reward-pill')).includes('30'));
      await page.click('[data-r="rewards"]');
      await page.waitForSelector('.reward-list');
      await shot('23-rewards-designer');

      await page.goto(BASE + '/page?as=' + LEADER);
      await page.waitForSelector('.kpis');
      await page.click('[data-r="tasks"]');
      await page.waitForSelector('[data-go^="task/"]');
      await page.click('[data-go^="task/"]');
      await page.waitForSelector('#aDelete');
      await page.click('#aDelete');
      await page.waitForSelector('text=Delete task');
      await shot('24-delete-confirm');
      await page.click('.modal-f >> text=Delete task');
      await page.waitForSelector('text=Task deleted');
      await page.goto(BASE + '/page');
      await page.waitForSelector('#f');
      await page.click('[data-tab="my"]');
      await page.waitForSelector('text=No requests yet');
    });

    await step('Leader divides 10 creatives 5 + 5 from the Assign window; whole-request card; report counts', async () => {
      const r = env.call('', 'api_submitRequirement', { requesterName: 'Rohit', department: 'Sales', brief: 'Ten Diwali posts for Instagram', preferredDate: future(6), quantity: 10 });
      assert.ok(r.ok);
      await page.goto(BASE + '/page?as=' + LEADER);
      await page.waitForSelector('.kpis');
      await page.click('[data-r="tasks"]');
      await page.waitForSelector('text=Ten Diwali posts for Instagram');
      await page.click('text=Ten Diwali posts for Instagram');
      await page.waitForSelector('#aAssign');
      await page.click('#aAssign');
      await page.waitForSelector('#toDivide');
      await shot('25-assign-offers-divide');
      await page.click('#toDivide');
      await page.waitForSelector('#dvRows select');
      const sels = page.locator('#dvRows select');
      await sels.nth(0).selectOption(A);
      await sels.nth(1).selectOption('bilal@rosierfoods.com');
      await shot('26-divide-5-5');
      await page.click('.modal-f >> text=Divide & assign');
      await page.waitForSelector('text=Whole request');
      assert.ok((await page.textContent('body')).includes('0 of 10'));
      await shot('27-whole-request-card');
      await page.click('[data-r="reports"]');
      await page.waitForSelector('text=Creatives done');
      await shot('28-report-creatives-done');
    });

    await step('Bulk approve: leader selects several on Approvals; requester approves all in My requests', async () => {
      const crypto = require('crypto');
      const mk = (qty, name) => {
        const s = env.call('', 'api_submitRequirement', { requesterName: name, department: 'Sales', brief: name + ' set of ' + qty, preferredDate: future(4), quantity: qty }).data;
        const tid = env.call(LEADER, 'api_listTasks', {}).data.find(x => x.requirementId === s.requirementId).taskId;
        env.call(LEADER, 'api_assignTask', tid, { assigneeEmail: A, dueDate: future(4), priority: 'High' });
        const ids = [];
        for (let i = 0; i < qty; i++) {
          const b = crypto.randomBytes(600); b[0] = 0x89; b[1] = 0x50; b[2] = 0x4E; b[3] = 0x47;
          const st = env.call(A, 'api_startUpload', { kind: 'version', taskId: tid, title: name + ' post ' + (i + 1), fileName: 'p.png', size: b.length }).data;
          ids.push(env.call(A, 'api_uploadChunk', st.uploadId, 0, b.toString('base64')).data.versionId);
        }
        env.call(A, 'api_submitForApproval', tid, ids);
        return s;
      };
      mk(3, 'Leader bulk');
      await page.goto(BASE + '/page?as=' + LEADER);
      await page.waitForSelector('.kpis');
      await page.click('[data-r="approvals"]');
      await page.waitForSelector('#selAll');
      await page.check('#selAll');
      assert.ok((await page.textContent('#bulkOk')).includes('(3)'));
      await shot('29-approvals-select-all');
      await page.click('#bulkOk');
      await page.waitForSelector('text=Approve all 3');
      await page.click('.modal-f >> text=Approve all 3');
      await page.waitForSelector('text=Approved 3 creatives');
      await page.waitForSelector('text=Nothing waiting for a decision.');

      const s = mk(2, 'Requester bulk');
      await page.goto(BASE + '/page?p=my&t=' + s.trackToken);
      await page.waitForSelector('[data-approveall]');
      await shot('30-requester-approve-all');
      await page.click('[data-approveall]');
      await page.click('.modal-f >> text=Approve all 2');
      await page.waitForSelector('text=Approved 2 creatives');
      await page.waitForSelector('.req-card >> text=Completed');
    });

    await step('Approvals: campaign boxes filter; bulk changes, reject and delete', async () => {
      const mk = async (qty, title) => {
        const s = env.call('', 'api_submitRequirement', { requesterName: 'Camp', department: 'Marketing', brief: title, preferredDate: future(5), quantity: qty }).data;
        const tid = env.call(LEADER, 'api_listTasks', {}).data.find(x => x.requirementId === s.requirementId).taskId;
        env.call(LEADER, 'api_assignTask', tid, { assigneeEmail: A, dueDate: future(5), priority: 'High' });
        const ids = [];
        for (let i = 0; i < qty; i++) {
          const b = await bannerPng(title + ' ' + (i + 1), 20 + i * 15);
          const st = env.call(A, 'api_startUpload', { kind: 'version', taskId: tid, title: title + ' ' + (i + 1), fileName: 'c' + i + '.png', size: b.length }).data;
          ids.push(env.call(A, 'api_uploadChunk', st.uploadId, 0, b.toString('base64')).data.versionId);
        }
        env.call(A, 'api_submitForApproval', tid, ids);
        return tid;
      };
      const t1 = await mk(4, 'GT meta'), t2 = await mk(2, 'Amazon listing');
      await mk(2, 'Loose post');
      env.call(LEADER, 'api_setTasksCampaign', [t1], '', 'New Year Sale');
      env.call(LEADER, 'api_setTasksCampaign', [t2], '', 'Amazon Jan');
      await page.goto(BASE + '/page?as=' + LEADER);
      await page.waitForSelector('.kpis');
      await page.click('[data-r="approvals"]');
      await page.waitForSelector('.camp-boxes');
      assert.strictEqual(await page.locator('.ver').count(), 8);
      await shot('91-approvals-campaign-boxes');
      await page.click('.camp-box:has-text("New Year Sale")');
      await page.waitForSelector('.camp-box.on:has-text("New Year Sale")');
      assert.strictEqual(await page.locator('.ver').count(), 4);
      await page.locator('[data-pick]').nth(0).check();
      await page.locator('[data-pick]').nth(1).check();
      await shot('92-approvals-campaign-selected');
      await page.click('[data-bulk="changes"]');
      await page.fill('#bdc', 'Logo is too small on these — please enlarge it');
      await shot('93-bulk-request-changes');
      await page.click('.modal-f >> text=Send to 2');
      await page.waitForSelector('text=Changes requested on 2 creatives');
      await page.waitForFunction(() => document.querySelectorAll('.ver').length === 2);
      await page.click('.camp-box:has-text("No campaign")');
      await page.waitForSelector('.camp-box.on:has-text("No campaign")');
      assert.strictEqual(await page.locator('.ver').count(), 2);
      await page.check('#selAll');
      await page.click('[data-bulk="delete"]');
      await shot('94-bulk-delete-confirm');
      await page.click('.modal-f >> text=Delete 2');
      await page.waitForSelector('text=Deleted 2 creatives');
      await page.click('.camp-box:has-text("All campaigns")');
      await page.waitForFunction(() => document.querySelectorAll('.ver').length === 4);
      await shot('95-approvals-after-bulk');
      env.call(LEADER, 'api_leaderApproveMany', env.call(LEADER, 'api_listApprovals', 'open').data.map(r => r.versionId), ''); // leave nothing waiting for the next steps
    });

    await step('Gallery: arrows/keys move between creatives; approve & request changes below the image', async () => {
      const s = env.call('', 'api_submitRequirement', { requesterName: 'Gallery', department: 'Marketing', brief: 'Diwali sale set', preferredDate: future(5), quantity: 3 }).data;
      const tid = env.call(LEADER, 'api_listTasks', {}).data.find(x => x.requirementId === s.requirementId).taskId;
      env.call(LEADER, 'api_assignTask', tid, { assigneeEmail: A, dueDate: future(5), priority: 'High' });
      const ids = [];
      for (const [i, txt] of ['Biggest Diwali Sale', 'Up to 30% off', 'Freebies above Rs 2,499'].entries()) {
        const b = await bannerPng(txt, 22);
        const st = env.call(A, 'api_startUpload', { kind: 'version', taskId: tid, title: 'Diwali post ' + (i + 1), fileName: 'post' + i + '.png', size: b.length }).data;
        ids.push(env.call(A, 'api_uploadChunk', st.uploadId, 0, b.toString('base64')).data.versionId);
      }
      env.call(A, 'api_submitForApproval', tid, ids);
      await page.goto(BASE + '/page?as=' + LEADER);
      await page.waitForSelector('.kpis');
      await page.click('[data-r="approvals"]');
      await page.waitForSelector('[data-thumb]');
      await page.locator('[data-thumb]').first().click();
      await page.waitForSelector('.gal .lb-stage img:not(.hidden)');
      assert.strictEqual((await page.textContent('.gal [data-c]')).trim(), '1 / 3');
      // decision bar is below the image, not on top of it
      const imgBox = await page.locator('.gal .lb-stage').boundingBox(), barBox = await page.locator('.gal .lb-actions').boundingBox();
      assert.ok(imgBox.y + imgBox.height <= barBox.y + 1, 'actions do not cover the image');
      await shot('31-gallery-leader');
      await page.keyboard.press('ArrowRight');
      assert.strictEqual((await page.textContent('.gal [data-c]')).trim(), '2 / 3');
      await page.click('.gal [data-prev]');
      assert.strictEqual((await page.textContent('.gal [data-c]')).trim(), '1 / 3');
      await page.click('.gal [data-okk]');
      await page.waitForFunction(() => document.querySelector('.gal [data-c]').textContent.trim() === '2 / 3');
      await page.click('.gal [data-chg]');
      await page.fill('#lbFb', 'Make the 30% badge bigger');
      await shot('32-gallery-request-changes');
      await page.click('.gal [data-send]');
      await page.waitForFunction(() => document.querySelector('.gal [data-c]').textContent.trim() === '3 / 3');
      await page.click('.gal [data-close]');
      await page.waitForSelector('.gal', { state: 'detached' });
      await page.waitForFunction(() => document.querySelectorAll('[data-ok]').length === 1);

      const mob = await browser.newPage({ viewport: { width: 390, height: 844 }, hasTouch: true });
      await mob.goto(BASE + '/page?p=my&t=' + s.trackToken);
      await mob.waitForSelector('.cr .ph');
      await mob.locator('.cr .ph').first().click();
      await mob.waitForSelector('.gal .lb-stage img:not(.hidden)');
      await mob.waitForTimeout(150);
      await mob.screenshot({ path: path.join(OUT, '33-gallery-requester-mobile.png') });
      const ib = await mob.locator('.gal .lb-stage img').boundingBox();
      assert.ok(ib.x >= 0 && ib.x + ib.width <= 391, 'image fits the phone screen');
      const ov = await mob.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
      assert.ok(ov <= 1, 'gallery overflows on phone by ' + ov);
      await mob.close();
    });

    await step('Share for review: leader makes one link; founder reviews on phone without login', async () => {
      const s = env.call('', 'api_submitRequirement', { requesterName: 'Share', department: 'Marketing', brief: 'Biggest Diwali sale meta creatives', preferredDate: future(5), quantity: 4 }).data;
      const tid = env.call(LEADER, 'api_listTasks', {}).data.find(x => x.requirementId === s.requirementId).taskId;
      env.call(LEADER, 'api_assignTask', tid, { assigneeEmail: A, dueDate: future(5), priority: 'High' });
      const ids = [];
      for (const [i, txt] of ['Biggest Diwali Sale', 'Up to 30% off', 'Freebies above Rs 2,499', 'Gir A2 Bilona Ghee'].entries()) {
        const b = await bannerPng(txt, 18 + i * 6);
        const st = env.call(A, 'api_startUpload', { kind: 'version', taskId: tid, title: 'Biggest Diwali sale meta creatives — ' + (i + 1), fileName: 'meta' + i + '.png', size: b.length }).data;
        ids.push(env.call(A, 'api_uploadChunk', st.uploadId, 0, b.toString('base64')).data.versionId);
      }
      env.call(A, 'api_submitForApproval', tid, ids);
      await page.goto(BASE + '/page?as=' + LEADER);
      await page.waitForSelector('.kpis');
      await page.click('[data-r="approvals"]');
      await page.waitForSelector('#shareSel');
      await page.check('#selAll');
      await page.locator('[data-pick]').last().uncheck();          // an older creative from another task
      assert.ok((await page.textContent('#shareSel')).includes('Share 4'));
      await page.click('#shareSel');
      await page.fill('#shT', 'Biggest Diwali Sale — Meta creatives');
      await page.click('.modal-f >> text=Create link');
      await page.waitForSelector('#shUrl');
      await shot('34-share-link-modal');
      const url = await page.inputValue('#shUrl');
      const tok = /t=([A-Za-z0-9_-]+)/.exec(url)[1];
      await page.click('.modal-f >> text=Close');

      const mob = await browser.newPage({ viewport: { width: 390, height: 844 }, hasTouch: true });
      mob.on('pageerror', e => errors.push('batch pageerror: ' + e.message));
      await mob.goto(BASE + '/page?p=batch&t=' + tok);
      await mob.waitForSelector('.it .ph');
      await mob.waitForFunction(() => [...document.querySelectorAll('.it .ph')].some(b => b.style.backgroundImage));
      await mob.fill('#whoName', 'Gaurav');
      await mob.waitForTimeout(200);
      await mob.screenshot({ path: path.join(OUT, '35-founder-link-mobile.png') });
      const ov = await mob.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
      assert.ok(ov <= 1, 'founder page overflows on phone by ' + ov);
      await mob.locator('.it .ph').first().click();
      await mob.waitForSelector('.gal .lb-stage img:not(.hidden)');
      await mob.screenshot({ path: path.join(OUT, '36-founder-gallery-mobile.png') });
      await mob.click('.gal [data-okk]');
      await mob.waitForFunction(() => document.querySelector('.gal [data-c]').textContent.trim() === '2 / 4');
      await mob.click('.gal [data-close]');
      await mob.waitForSelector('#allBtn');
      assert.ok((await mob.textContent('#allBtn')).includes('3'));
      await mob.click('#allBtn');
      await mob.click('.modal-f >> text=Approve all 3');
      await mob.waitForSelector('text=All done');
      await mob.screenshot({ path: path.join(OUT, '37-founder-all-done.png') });
      await mob.close();
      const t = env.call(LEADER, 'api_getTask', tid).data;
      assert.strictEqual(t.task.status, 'Completed');
    });

    await step('Packaging: hold waiting on Quality, share link, Quality sends NI table, approve closes, reopen', async () => {
      const s = env.call('', 'api_submitRequirement', { requesterName: 'Rahul', department: 'Quality', email: 'rahul@example.org', brief: 'A2 Ghee 1L packaging — front and back', preferredDate: future(3), quantity: 1 }).data;
      const tid = env.call(LEADER, 'api_listTasks', {}).data.find(x => x.requirementId === s.requirementId).taskId;
      env.call(LEADER, 'api_assignTask', tid, { assigneeEmail: A, dueDate: future(3), priority: 'High' });
      const b = await bannerPng('Gir A2 Bilona Ghee 1L', 30);
      const st = env.call(A, 'api_startUpload', { kind: 'version', taskId: tid, title: 'Ghee 1L pack', fileName: 'pack.png', size: b.length }).data;
      const v1 = env.call(A, 'api_uploadChunk', st.uploadId, 0, b.toString('base64')).data.versionId;
      env.call(A, 'api_submitForApproval', tid, [v1]);

      await page.goto(BASE + '/page?as=' + A + '&r=task/' + tid);
      await page.waitForSelector('#aHold');
      await page.click('#aHold');
      await page.fill('#hdR', 'Design done. Waiting for NI table and barcode.');
      await page.fill('#hdD', 'Quality');
      await shot('38-hold-modal');
      await page.click('.modal-f >> text=Put on hold');
      await page.waitForSelector('.hold-banner');
      assert.ok((await page.textContent('.hold-banner')).includes('waiting on Quality'));
      await shot('39-task-on-hold');
      await page.click('#aShare');
      await page.fill('#shN', 'Quality team');
      await page.click('.modal-f >> text=Create link');
      await page.waitForSelector('#shUrl');
      const url = await page.inputValue('#shUrl');
      const tok = /t=([A-Za-z0-9_-]+)/.exec(url)[1];
      await page.click('.modal-f >> text=Close');

      const mob = await browser.newPage({ viewport: { width: 390, height: 844 }, hasTouch: true });
      mob.on('pageerror', e => errors.push('share pageerror: ' + e.message));
      await mob.goto(BASE + '/page?p=share&t=' + tok);
      await mob.waitForSelector('#sendBtn');
      assert.ok((await mob.textContent('main')).includes('Waiting for NI table and barcode'));
      await mob.fill('#nm', 'Rahul');
      await mob.fill('#dp', 'Quality');
      await mob.fill('#msg', 'NI table attached. Barcode: 8901234567890');
      await mob.setInputFiles('#fin', { name: 'NI-table.png', mimeType: 'image/png', buffer: await bannerPng('NI table', 120) });
      await mob.waitForTimeout(200);
      await mob.screenshot({ path: path.join(OUT, '40-share-page-mobile.png'), fullPage: true });
      const ov = await mob.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
      assert.ok(ov <= 1, 'share page overflows on phone by ' + ov);
      await mob.click('#sendBtn');
      await mob.waitForSelector('text=Details sent by Rahul (Quality)', { timeout: 20000 });
      await mob.close();

      await page.goto(BASE + '/page?as=' + LEADER + '&r=task/' + tid);
      await page.waitForSelector('.hold-banner');
      assert.ok((await page.textContent('body')).includes('NI-table.png'));
      await page.click('[data-ok]');
      await page.click('.modal-f >> text=Approve');
      await page.waitForSelector('#aReopen');
      await shot('41-completed-after-hold');
      await page.click('#aReopen');
      await page.fill('#roR', 'Change MRP to Rs 899 on the back panel');
      await page.fill('#roD', future(2));
      await page.click('.modal-f >> text=Reopen task');
      await page.waitForSelector('text=Reopened for changes');
      await shot('42-reopened-task');
    });

    await step('Assign a task directly, reject + approve in gallery, Drive folder + zip, designations & leaderboard', async () => {
      env.call(LEADER, 'api_saveUser', { email: A, name: 'Asha Verma', role: 'designer', designation: 'Senior Graphic Designer' });
      await page.goto(BASE + '/page?as=' + LEADER);
      await page.waitForSelector('.kpis');
      await page.click('[data-r="tasks"]');
      await page.waitForSelector('[data-assign-new]');
      await page.click('[data-assign-new]');
      await page.waitForSelector('#dtT');
      await page.fill('#dtT', 'Sale — Meta ads set');
      await page.fill('#dtB', 'Two 1:1 Meta ads for the weekend sale');
      await page.selectOption('#dtA', A);
      await page.fill('#dtC', 'Meta ads');
      await page.fill('#dtD', future(3));
      await page.fill('#dtQ', '1');
      await shot('43-assign-task-modal');
      await page.click('.modal-f >> text=Assign task');
      await page.waitForSelector('#aAssign');
      const tid = (await page.textContent('#crumb')).split(' · ')[0].trim();
      const ids = [];
      for (const [i, txt] of ['Weekend sale A', 'Weekend sale B'].entries()) {
        const b = await bannerPng(txt, 40 + i * 30);
        const st = env.call(A, 'api_startUpload', { kind: 'version', taskId: tid, title: 'Meta ' + (i + 1), fileName: 'meta' + i + '.png', size: b.length }).data;
        ids.push(env.call(A, 'api_uploadChunk', st.uploadId, 0, b.toString('base64')).data.versionId);
      }
      env.call(A, 'api_submitForApproval', tid, ids);
      await page.goto(BASE + '/page?as=' + LEADER + '&r=task/' + tid);
      await page.waitForSelector('[data-rej]');
      await page.locator('[data-thumb]').first().click();
      await page.waitForSelector('.gal .lb-stage img:not(.hidden)');
      await page.click('.gal [data-rej]');
      await page.fill('#lbFb', 'Wrong product shot');
      await shot('44-gallery-reject');
      await page.click('.gal [data-send]');
      await page.waitForFunction(() => document.querySelector('.gal [data-c]').textContent.trim() === '2 / 2');
      await page.click('.gal [data-okk]');
      await page.waitForTimeout(400);
      await page.click('.gal [data-close]');
      await page.waitForSelector('.badge.s-rejected');
      await page.waitForSelector('#driveReq');
      await page.click('#driveReq');
      await page.waitForSelector('#dfShare, #dfUrl');
      if (await page.$('#dfShare')) await page.click('#dfShare');   // already shared once the request is complete
      await page.waitForSelector('#dfUrl');
      await shot('45-drive-folder-modal');
      await page.click('.modal-f >> text=Close');
      const dl = page.waitForEvent('download');
      await page.click('#zipTask');
      const file = await dl;
      assert.ok(/\.zip$/.test(file.suggestedFilename()));
      await page.click('[data-r="rewards"]');
      await page.waitForSelector('.lboard');
      await shot('46-leaderboard-leader');
      await page.click('[data-r="settings"]');
      await page.waitForSelector('#desigRows [data-dr]');
      await page.locator('text=Points & designations').scrollIntoViewIfNeeded();
      await shot('47-settings-points');
      await page.goto(BASE + '/page?as=' + A);
      await page.waitForSelector('.kpis');
      await page.click('[data-r="rewards"]');
      await page.waitForSelector('.rank-hero');
      assert.ok((await page.textContent('.rank-hero')).includes('Senior Graphic Designer'));
      await shot('48-my-points-designer');
    });

    await step('Completed requirements tab with Drive link; points & rewards report', async () => {
      await page.goto(BASE + '/page?as=' + LEADER);
      await page.waitForSelector('.kpis');
      await page.click('[data-r="requirements"]');
      await page.waitForSelector('text=Completed');
      await page.click('.tabs >> text=Completed');
      await page.waitForSelector('[data-dfolder]');
      await shot('49-completed-requirements');
      await page.fill('#dnQ', 'Meta ads set');
      await page.click('#dnGo');
      await page.waitForFunction(() => document.querySelectorAll('[data-dfolder]').length === 1);
      await page.click('[data-dfolder]');
      await page.waitForSelector('#dfUrl, #dfShare');
      await page.click('.modal-f >> text=Close');
      await page.click('[data-r="reports"]');
      await page.waitForSelector('#pointsReport');
      await page.locator('#pointsReport').scrollIntoViewIfNeeded();
      await page.locator('#pointsReport').screenshot({ path: path.join(OUT, '50-points-rewards-report.png') });
    });

    await step('Campaign: create Diwali Sale, request from Sales + leader tasks, one Drive link; theme; instant revisit', async () => {
      await page.goto(BASE + '/page?as=' + LEADER);
      await page.waitForSelector('.kpis');
      await page.click('[data-r="campaigns"]');
      await page.waitForSelector('#newCamp');
      await page.click('#newCamp');
      await page.fill('#cmN', 'Diwali Sale 2026');
      await page.click('.modal-f >> text=Create');
      await page.waitForSelector('#cpTask');
      const cid = (await page.evaluate(() => APP.route)).split('/')[1];
      // a department raises a request into the campaign from the public form
      const s = env.call('', 'api_submitRequirement', { requesterName: 'ABC', department: 'Sales', brief: 'Diwali Meta ads', preferredDate: future(5), quantity: 1, campaignId: cid }).data;
      const tAbc = env.call(LEADER, 'api_listTasks', {}).data.find(x => x.requirementId === s.requirementId).taskId;
      env.call(LEADER, 'api_assignTask', tAbc, { assigneeEmail: A, dueDate: future(5), priority: 'High' });
      env.call(LEADER, 'api_updateTask', tAbc, { creativeType: 'Meta ads' });
      // leader adds listing images to the campaign from the campaign page
      await page.click('#refreshBtn');
      await page.waitForSelector('#cpTask');
      await page.click('#cpTask');
      await page.waitForSelector('#dtTo');
      assert.ok((await page.inputValue('#dtTo')).startsWith('cmp:'), 'campaign pre-selected');
      await page.fill('#dtT', 'Diwali listing images — ghee');
      await page.selectOption('#dtA', 'bilal@rosierfoods.com');
      await page.fill('#dtC', 'Listing images');
      await page.fill('#dtD', future(4));
      await shot('51-assign-into-campaign');
      await page.click('.modal-f >> text=Assign task');
      await page.waitForSelector('#campSel');
      const tList = (await page.textContent('#crumb')).split(' · ')[0].trim();
      for (const [who, tid, title, hue] of [[A, tAbc, 'Diwali Meta 1', 20], ['bilal@rosierfoods.com', tList, 'Ghee listing', 90]]) {
        const b = await bannerPng(title, hue);
        const st = env.call(who, 'api_startUpload', { kind: 'version', taskId: tid, title, fileName: 'x.png', size: b.length }).data;
        const v = env.call(who, 'api_uploadChunk', st.uploadId, 0, b.toString('base64')).data.versionId;
        env.call(who, 'api_submitForApproval', tid, [v]); env.call(LEADER, 'api_leaderDecision', v, 'approved', '');
      }
      await page.goto(BASE + '/page?as=' + LEADER + '&r=campaigns/' + cid);
      await page.waitForSelector('.cat-chip');
      assert.ok((await page.textContent('main')).includes('Listing images'));
      await shot('52-campaign-page');
      await page.click('#cpDrive');
      await page.waitForSelector('#dfShare, #dfUrl');
      if (await page.$('#dfShare')) await page.click('#dfShare');   // already shared once the request is complete
      await page.waitForSelector('#dfUrl');
      assert.ok((await page.textContent('.modal')).includes('Campaign: Diwali Sale 2026'));
      await shot('53-campaign-drive-link');
      await page.click('.modal-f >> text=Close');
      // instant revisit: second open of the campaign list is served from memory
      await page.click('[data-r="campaigns"]');
      await page.waitForSelector('.camp-card');
      const t0 = Date.now();
      await page.click('.camp-card');
      await page.waitForSelector('#cpDrive');
      assert.ok(Date.now() - t0 < 1500);
      // theme: pick Ocean, save, reload
      await page.click('[data-r="settings"]');
      await page.waitForSelector('[data-th="ocean"]');
      await page.click('[data-th="ocean"]');
      await page.click('#saveSettings');
      await page.waitForSelector('text=Settings saved');
      await page.goto(BASE + '/page?as=' + LEADER);
      await page.waitForSelector('.kpis');
      const accent = await page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--accent').trim());
      assert.strictEqual(accent, '#1f6fb2');
      await shot('54-theme-ocean');
      env.call(LEADER, 'api_saveSettings', { theme: 'rosier', accentColor: '' });
    });

    await step('Sale picked on the form; leader chooses the folder; both departments see every creative in the campaign', async () => {
      const cid = env.call(LEADER, 'api_listCampaigns').data.find(c => c.name === 'Diwali Sale 2026').campaignId;
      const fresh = await browser.newPage();
      fresh.on('pageerror', e => errors.push('form pageerror: ' + e.message));
      await fresh.goto(BASE + '/page');
      await fresh.waitForSelector('#f');
      await fresh.fill('#requesterName', 'Priya');
      await fresh.fill('#email', 'priya@example.org');
      await fresh.selectOption('#department', 'Marketing');
      await fresh.selectOption('#campaignId', cid);
      await fresh.fill('#preferredDate', future(6));
      await fresh.fill('#quantity', '1');
      await fresh.fill('#brief', '30% off — 1 Meta creative');
      await fresh.screenshot({ path: path.join(OUT, '55-form-sale-dropdown.png') });
      await fresh.click('#submitBtn');
      await fresh.waitForSelector('.ref-id', { timeout: 15000 });
      const reqId = (await fresh.textContent('.ref-id')).trim();
      const tid = env.call(LEADER, 'api_listTasks', {}).data.find(x => x.requirementId === reqId).taskId;
      // leader assigns and picks the folder inside the campaign
      await page.goto(BASE + '/page?as=' + LEADER + '&r=task/' + tid);
      await page.waitForSelector('#aAssign');
      await page.click('#aAssign');
      await page.selectOption('#asg', A);
      await page.fill('#add', future(4));
      await page.fill('#afo', '30% off / Meta ads');
      await shot('56-assign-choose-folder');
      await page.click('.modal-f >> text=Assign task');
      await page.waitForSelector('text=30% off / Meta ads');
      const b = await bannerPng('30% off', 10);
      const st = env.call(A, 'api_startUpload', { kind: 'version', taskId: tid, title: '30% off Meta 1', fileName: 'x.png', size: b.length }).data;
      const v = env.call(A, 'api_uploadChunk', st.uploadId, 0, b.toString('base64')).data.versionId;
      env.call(A, 'api_submitForApproval', tid, [v]); env.call(LEADER, 'api_leaderDecision', v, 'approved', '');
      // the requester sees all creatives in the sale, not just theirs
      await fresh.click('[data-tab="my"]');
      await fresh.waitForSelector('[data-campview]');
      await fresh.click('[data-campview]');
      await fresh.waitForSelector('.modal [data-cv]');
      const n = await fresh.locator('.modal [data-cv]').count();
      assert.ok(n >= 3, 'sees creatives from other requests too, got ' + n);
      assert.ok((await fresh.textContent('.modal')).includes('30% off / Meta ads'));
      await fresh.waitForTimeout(300);
      await fresh.screenshot({ path: path.join(OUT, '57-requester-sees-whole-sale.png') });
      await fresh.close();
    });

    await step('Bonus points: set when assigning, shown to the designer, counted on My Points', async () => {
      await page.goto(BASE + '/page?as=' + LEADER);
      await page.waitForSelector('.kpis');
      await page.click('[data-r="tasks"]');
      await page.waitForSelector('[data-assign-new]');
      await page.click('[data-assign-new]');
      await page.waitForSelector('#dtBp');
      await page.fill('#dtT', 'Brand film storyboard');
      await page.selectOption('#dtA', A);
      await page.fill('#dtD', future(5));
      await page.fill('#dtBp', '50');
      await shot('58-assign-with-bonus');
      await page.click('.modal-f >> text=Assign task');
      await page.waitForSelector('.bonus-badge');
      assert.ok((await page.textContent('.bonus-badge')).includes('+50'));
      await page.goto(BASE + '/page?as=' + A);
      await page.waitForSelector('#dtabs');
      await page.click('#dtabs [data-tab="all"]');
      await page.waitForSelector('.bonus-badge');
      assert.ok((await page.textContent('#view')).includes('+50 bonus pts on completion'));
      await shot('59-designer-sees-bonus');
      await page.click('[data-r="rewards"]');
      await page.waitForSelector('.rank-hero');
      assert.ok((await page.textContent('.rank-hero')).includes('task bonuses'));
    });

    await step('Already-assigned tasks: tick on the Task board → Add to campaign (new); Add existing tasks on the campaign page; + New campaign on a task', async () => {
      const t1 = env.call(LEADER, 'api_createDirectTask', { title: 'Holi Meta ad', assigneeEmail: A, dueDate: future(4), quantity: 1 }).data;
      const t2 = env.call(LEADER, 'api_createDirectTask', { title: 'Holi listing', assigneeEmail: B, dueDate: future(4), quantity: 1 }).data;
      const t3 = env.call(LEADER, 'api_createDirectTask', { title: 'Holi banner', assigneeEmail: B, dueDate: future(4), quantity: 1 }).data;
      const t4 = env.call(LEADER, 'api_createDirectTask', { title: 'Navratri story', assigneeEmail: A, dueDate: future(4), quantity: 1 }).data;
      await page.goto(BASE + '/page?as=' + LEADER + '&r=tasks');
      await page.waitForSelector('#taskBulk');
      assert.ok(await page.isDisabled('#tkCamp'));
      await page.check('.tk-pick[data-tk="' + t1.taskId + '"]');
      await page.check('.tk-pick[data-tk="' + t2.taskId + '"]');
      assert.ok(page.url().includes('tasks'), 'ticking does not open the task');
      assert.ok((await page.textContent('#tkCount')).includes('2'));
      await page.click('#tkCamp');
      await page.waitForSelector('#cpkSel');
      await page.selectOption('#cpkSel', '__new');
      await page.fill('#cpkNew', 'Holi Sale');
      await shot('60-board-add-to-campaign');
      await page.click('.modal-f >> text=Add');
      await page.waitForSelector('.toast');
      assert.ok((await page.textContent('.toast')).includes('Holi Sale'));
      await page.waitForFunction(() => /Holi Sale/.test(document.querySelector('#taskOut').textContent));
      await shot('61-board-campaign-chips');
      const cid = env.call(LEADER, 'api_listCampaigns').data.find(c => c.name === 'Holi Sale').campaignId;
      // campaign page: add an existing task with search
      await page.goto(BASE + '/page?as=' + LEADER + '&r=campaigns/' + cid);
      await page.waitForSelector('#cpAddT');
      await page.click('#cpAddT');
      await page.waitForSelector('#atList');
      await page.fill('#atQ', 'holi banner');
      assert.ok(await page.isVisible('#atList input[value="' + t3.taskId + '"]'));
      assert.ok(!(await page.isVisible('#atList input[value="' + t4.taskId + '"]')), 'search filters');
      await page.check('#atList input[value="' + t3.taskId + '"]');
      await shot('62-campaign-add-existing-tasks');
      await page.click('.modal-f >> text=Add to campaign');
      await page.waitForFunction(() => /Holi banner/.test(document.querySelector('#view').textContent));
      assert.strictEqual(env.call(LEADER, 'api_getCampaign', cid).data.taskList.length, 3);
      // task page: + New campaign…
      await page.goto(BASE + '/page?as=' + LEADER + '&r=task/' + t4.taskId);
      await page.waitForSelector('#campSel');
      await page.selectOption('#campSel', '__new');
      await page.waitForSelector('#cpnName');
      await page.fill('#cpnName', 'Navratri 2026');
      await page.click('.modal-f >> text=Create & add');
      await page.waitForFunction(() => { const s = document.querySelector('#campSel'); return s && s.options[s.selectedIndex].text === 'Navratri 2026'; });
      await shot('63-task-new-campaign');
    });

    await step('Settings: email switches, team chat + own colours toggles, reopen bonus and size rule', async () => {
      await page.goto(BASE + '/page?as=' + LEADER + '&r=settings');
      await page.waitForSelector('#emailRules');
      assert.ok(await page.isDisabled('[data-er="req_link"]'), 'always-on email is locked');
      await page.locator('[data-er="task_assigned"]').evaluate(e => { e.checked = false; });
      await page.fill('#s_pointsReopen', '15');
      assert.ok(await page.isChecked('#s_teamChat'));
      await page.locator('#emailRules').scrollIntoViewIfNeeded();
      await shot('64-settings-emails');
      await page.click('#saveSettings');
      await page.waitForSelector('.toast');
      const st = env.call(LEADER, 'api_getSettings').data.settings;
      assert.strictEqual(st.emailRules.task_assigned, false); assert.strictEqual(st.pointsReopen, 15);
      env.call(LEADER, 'api_saveSettings', { emailRules: {} });
    });

    await step('Profile: nickname, photo, portfolio; own colours; tips; the team', async () => {
      await page.goto(BASE + '/page?as=' + A + '&r=profile');
      await page.waitForSelector('#pfEdit');
      await page.fill('#pfNick', 'Ash');
      await page.fill('#pfUrl', 'https://behance.net/asha');
      await page.fill('#pfBio', 'Packaging, type and bold colours');
      const fc = page.waitForEvent('filechooser');
      await page.click('#pfPick');
      await (await fc).setFiles({ name: 'me.png', mimeType: 'image/png', buffer: await bannerPng('Asha', 200) });
      await page.waitForSelector('#pfPhotoBox img');
      await page.click('#pfSave');
      await page.waitForFunction(() => /Ash/.test(document.querySelector('#me').textContent) && document.querySelector('#me img'));
      await page.waitForFunction(() => /100% complete/.test(document.body.textContent));
      await shot('65-profile');
      // own colours
      await page.click('[data-pth="forest"]');
      await page.click('#pfLookSave');
      await page.waitForTimeout(1200);
      await page.goto(BASE + '/page?as=' + A + '&r=profile');
      await page.waitForSelector('.prof-hero');
      const acc = await page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--accent').trim());
      assert.strictEqual(acc, '#2e6f40', 'designer sees their own colours');
      await shot('66-profile-own-colours');
      env.call(A, 'api_saveProfile', { theme: '' });
      // leader sees Asha on the team page and opens her profile
      await page.goto(BASE + '/page?as=' + LEADER + '&r=team');
      await page.waitForSelector('[data-go="profile/' + encodeURIComponent(A) + '"]');
      await page.click('[data-go="profile/' + encodeURIComponent(A) + '"]');
      await page.waitForSelector('.prof-hero');
      assert.ok((await page.textContent('.prof-hero')).includes('Ash'));
    });

    await step('Team chat: messages, links and a shared image appear for everyone (no email)', async () => {
      const mails = env.state.mail.length;
      await page.goto(BASE + '/page?as=' + A + '&r=chat');
      await page.waitForSelector('#chatTxt');
      await page.fill('#chatTxt', 'New Diwali references are up: https://pin.it/diwali-board');
      await page.keyboard.press('Enter');
      await page.waitForFunction(() => /pin\.it\/diwali-board/.test(document.querySelector('#chatList').textContent) && !document.querySelector('[data-mid^="tmp-"]'));
      const lead = await browser.newPage({ viewport: { width: 1280, height: 860 } });
      lead.on('pageerror', e => errors.push('leader chat: ' + e.message));
      await lead.goto(BASE + '/page?as=' + LEADER);
      await lead.waitForSelector('.kpis');
      await lead.waitForFunction(() => { const c = document.querySelector('[data-cnt="chat"]'); return c && !c.classList.contains('hidden'); }, null, { timeout: 8000 });
      await lead.click('[data-r="chat"]');
      await lead.waitForSelector('.msg .chat-text a[href*="pin.it"]');
      const fc = lead.waitForEvent('filechooser');
      await lead.fill('#chatTxt', 'Moodboard for the hamper shoot');
      await lead.click('#chatAtt');
      await (await fc).setFiles({ name: 'moodboard.png', mimeType: 'image/png', buffer: await bannerPng('Moodboard', 40) });
      await lead.waitForSelector('.msg.mine .chat-img img', { timeout: 10000 });
      // Asha's open chat picks it up by itself
      await page.waitForSelector('.msg:not(.mine) .chat-img', { timeout: 10000 });
      await page.waitForSelector('.msg:not(.mine) .chat-img img', { timeout: 10000 });
      assert.ok((await page.textContent('#chatList')).includes('Moodboard for the hamper shoot'));
      await shot('67-team-chat');
      await page.setViewportSize({ width: 390, height: 844 });
      await page.waitForTimeout(200);
      await shot('68-team-chat-mobile');
      await page.setViewportSize({ width: 1280, height: 860 });
      await lead.click('.msg.mine .chat-img');
      await lead.waitForSelector('.lightbox.gal img[src^="data:"], .lightbox.gal img[src^="http"]', { timeout: 8000 });
      await lead.keyboard.press('Escape');
      assert.strictEqual(env.state.mail.slice(mails).filter(m => /Diwali references|Moodboard/.test(m.body)).length, 0, 'chat sends no email');
      await lead.close();
    });

    await step('Sizes when assigning: 2 banners × desktop + mobile = 4 files to upload', async () => {
      await page.goto(BASE + '/page?as=' + LEADER + '&r=tasks');
      await page.waitForSelector('[data-assign-new]');
      await page.click('[data-assign-new]');
      await page.waitForSelector('#dtSz');
      await page.fill('#dtT', 'Homepage banners — Winter sale');
      await page.selectOption('#dtA', A);
      await page.fill('#dtD', future(4));
      await page.fill('#dtQ', '2');
      await page.fill('#dtSz', 'Desktop 1920×600\nMobile 768×900');
      await shot('69-assign-with-sizes');
      await page.click('.modal-f >> text=Assign task');
      await page.waitForFunction(() => /2 creative\(s\) × 2 sizes/.test(document.body.textContent));
      assert.ok((await page.textContent('.page-h')).includes('of 4 files approved'));
      await shot('70-task-with-sizes');
    });

    await step('Points for this task: leader sets fixed points instead of automatic ones', async () => {
      await page.goto(BASE + '/page?as=' + LEADER + '&r=tasks');
      await page.waitForSelector('[data-assign-new]');
      await page.click('[data-assign-new]');
      await page.waitForSelector('[data-pm="dtFp"]');
      await page.fill('#dtT', 'Reference images for the hamper shoot');
      await page.selectOption('#dtA', A);
      await page.fill('#dtD', future(3));
      await page.fill('#dtQ', '4');
      assert.ok(await page.isHidden('#dtFp'), 'automatic by default');
      await page.click('[data-pm="dtFp"] [data-v="fixed"]');
      await page.fill('#dtFp', '5');
      await page.locator('[data-pm="dtFp"]').scrollIntoViewIfNeeded();
      await shot('74-assign-fixed-points');
      await page.click('.modal-f >> text=Assign task');
      await page.waitForFunction(() => { const x = document.querySelector('.page-h'); return x && /5 pts for this task/.test(x.textContent); });
      const tid = (await page.textContent('.page-h .mono')).trim();
      assert.strictEqual(env.call(LEADER, 'api_getTask', tid).data.task.fixedPoints, '5');
      // switch back to automatic from Edit details
      await page.click('#aEdit');
      await page.waitForSelector('[data-pm="e_fp"]');
      assert.strictEqual(await page.inputValue('#e_fp'), '5');
      await page.click('[data-pm="e_fp"] [data-v="auto"]');
      await page.click('.modal-f >> text=Save');
      await page.waitForFunction(() => { const x = document.querySelector('.page-h'); return x && !/pts for this task/.test(x.textContent); });
      assert.strictEqual(env.call(LEADER, 'api_getTask', tid).data.task.fixedPoints, '');
    });

    await step('Points history: leader filters by person; designer sees only their own', async () => {
      await page.goto(BASE + '/page?as=' + LEADER + '&r=reports');
      await page.waitForSelector('#pointsReport');
      await page.click('#pointsReport [data-go="history"]');
      await page.waitForSelector('.hist-row');
      await page.selectOption('#hP', A);
      await page.waitForFunction(a => document.querySelector('#hP') && document.querySelector('#hP').value === a && document.querySelectorAll('.hist-row').length > 0, A);
      await shot('71-points-history');
      await page.goto(BASE + '/page?as=' + A + '&r=history');
      await page.waitForSelector('.hist-row');
      assert.ok(!(await page.$('#hP')), 'designers have no person filter');
    });

    await step('Co-owners: requester adds a colleague in My requests and edits the request', async () => {
      const s = env.call('', 'api_submitRequirement', { requesterName: 'Priya', department: 'Marketing', email: 'priya@example.org', brief: 'Republic Day banner set', preferredDate: future(6), quantity: 1 }).data;
      const mob = await browser.newPage({ viewport: { width: 390, height: 844 } });
      mob.on('pageerror', e => errors.push('owners: ' + e.message));
      await mob.goto(BASE + '/page?p=my&t=' + s.trackToken);
      await mob.waitForSelector('[data-addown="' + s.requirementId + '"]');
      await mob.click('[data-addown="' + s.requirementId + '"]');
      await mob.fill('#aoE', 'rahul@example.org');
      await mob.click('.modal-f >> text=Add');
      await mob.waitForFunction(() => /rahul@example\.org/.test(document.querySelector('#main').textContent));
      await mob.click('[data-edit="' + s.requirementId + '"]');
      await mob.fill('#erB', 'Republic Day banner set — use the tricolour ribbon');
      await shot('72-my-requests-edit', mob);
      await mob.click('.modal-f >> text=Save changes');
      await mob.waitForSelector('.toast');
      const mail = env.state.mail.filter(m => m.to === 'rahul@example.org').pop();
      const t = /t=([A-Za-z0-9_-]{40,60})/.exec(mail.body)[1];
      await mob.goto(BASE + '/page?p=my&t=' + t);
      await mob.waitForFunction(id => document.body.textContent.includes(id), s.requirementId);
      await shot('73-co-owner-sees-request', mob);
      await mob.close();
      const tid = env.call(LEADER, 'api_listTasks', {}).data.find(x => x.requirementId === s.requirementId).taskId;
      await page.goto(BASE + '/page?as=' + LEADER + '&r=task/' + tid);
      await page.waitForSelector('#addOwner');
      assert.ok((await page.textContent('.owner-chips')).includes('rahul@example.org'));
    });

    await step('Requester reopens a finished request from My requests', async () => {
      const s = env.call('', 'api_submitRequirement', { requesterName: 'Oil team', department: 'Category', email: 'oil@example.org', brief: 'Oil label mockups', preferredDate: future(5), quantity: 2 }).data;
      const tid = env.call(LEADER, 'api_listTasks', {}).data.find(x => x.requirementId === s.requirementId).taskId;
      env.call(LEADER, 'api_assignTask', tid, { assigneeEmail: A, dueDate: future(4), priority: 'High' });
      const vs = [];
      for (const n of ['Mustard oil', 'Coconut oil']) {
        const b = await bannerPng(n, 30);
        const st = env.call(A, 'api_startUpload', { kind: 'version', taskId: tid, title: n, fileName: 'o.png', size: b.length }).data;
        vs.push(env.call(A, 'api_uploadChunk', st.uploadId, 0, b.toString('base64')).data.versionId);
      }
      env.call(A, 'api_submitForApproval', tid, vs);
      env.call('', 'api_trackApproveMany', s.trackToken, vs);
      const mob = await browser.newPage({ viewport: { width: 390, height: 844 } });
      mob.on('pageerror', e => errors.push('reopen: ' + e.message));
      await mob.goto(BASE + '/page?p=my&t=' + s.trackToken);
      await mob.waitForSelector('[data-reopen="' + s.requirementId + '"]');
      await mob.click('[data-reopen="' + s.requirementId + '"]');
      await mob.fill('#roR', 'Change the MRP to ₹899 on the coconut label');
      await mob.uncheck('#roAll');
      await mob.check('.ro-item input[value="' + vs[1] + '"]');
      await shot('75-requester-reopen', mob);
      await mob.click('.modal-f >> text=Reopen');
      await mob.waitForFunction(id => { const c = [...document.querySelectorAll('.req-card')].find(x => x.textContent.includes(id)); return c && /Being revised/.test(c.textContent); }, s.requirementId);
      await mob.close();
      const d = env.call(A, 'api_getTask', tid).data;
      assert.strictEqual(d.task.status, 'Changes Requested');
      assert.strictEqual(d.deliverables.filter(x => x.status === 'Changes Requested').length, 1);
    });

    await step('Options: designer answers changes with a new version + 2 more options; leader approves two, marks one Not selected', async () => {
      const t = env.call(LEADER, 'api_createDirectTask', { title: 'Hamper hero banner', assigneeEmail: A, dueDate: future(3), quantity: 1 }).data;
      const b0 = await bannerPng('Hamper V1', 25);
      const st = env.call(A, 'api_startUpload', { kind: 'version', taskId: t.taskId, title: 'Hamper hero', fileName: 'h.png', size: b0.length }).data;
      const v1 = env.call(A, 'api_uploadChunk', st.uploadId, 0, b0.toString('base64')).data;
      env.call(A, 'api_submitForApproval', t.taskId, [v1.versionId]);
      env.call(LEADER, 'api_leaderDecision', v1.versionId, 'changes', 'Try warmer colours');
      await page.goto(BASE + '/page?as=' + A + '&r=task/' + t.taskId);
      await page.waitForSelector('#aUpload');
      await page.click('#aUpload');
      await page.waitForSelector('#u_target');
      assert.strictEqual(await page.inputValue('#u_target'), v1.deliverableId, 'the creative with changes is picked');
      const fc = page.waitForEvent('filechooser');
      await page.click('#u_drop');
      await (await fc).setFiles([
        { name: 'warm-1.png', mimeType: 'image/png', buffer: await bannerPng('Warm 1', 30) },
        { name: 'warm-2.png', mimeType: 'image/png', buffer: await bannerPng('Warm 2', 15) },
        { name: 'warm-3.png', mimeType: 'image/png', buffer: await bannerPng('Warm 3', 40) }]);
      await page.waitForFunction(() => document.querySelectorAll('#u_files .file-row').length === 3);
      assert.ok(await page.isVisible('#u_varHint'));
      assert.ok((await page.inputValue('#u_ver')).includes('2 more option'));
      await shot('76-upload-options');
      await page.click('.modal-f >> text=Upload');
      await page.waitForFunction(() => /option 3/.test(document.body.textContent), null, { timeout: 15000 });
      const d = env.call(LEADER, 'api_getTask', t.taskId).data;
      assert.strictEqual(d.deliverables.length, 3);
      const open = d.deliverables.map(x => x.versions.find(v => v.status === 'Awaiting Approval')).filter(Boolean);
      assert.strictEqual(open.length, 3, 'all three sent for approval');
      await page.goto(BASE + '/page?as=' + LEADER + '&r=task/' + t.taskId);
      await page.waitForSelector('[data-skip]');
      await shot('77-leader-options');
      const opt = name => d.deliverables.find(x => x.title === name).versions.find(v => v.status === 'Awaiting Approval').versionId;
      for (const n of ['Hamper hero — option 2', 'Hamper hero — option 3']) {
        await page.click('[data-ok="' + opt(n) + '"]');
        await page.click('.modal-f >> text=Approve');
        await page.waitForSelector('[data-ok="' + opt(n) + '"]', { state: 'detached' });
      }
      await page.click('[data-skip="' + opt('Hamper hero') + '"]');
      await page.click('.modal-f >> text=Not selected');
      await page.waitForFunction(() => { const x = document.querySelector('.page-h'); return x && /Completed/.test(x.textContent); }, null, { timeout: 8000 });
      assert.strictEqual(env.call(LEADER, 'api_getTask', t.taskId).data.task.status, 'Completed');
    });

    await step('My requests: Download all in one click + Share Drive link (view-only)', async () => {
      const s = env.call('', 'api_submitRequirement', { requesterName: 'Kavya', department: 'Category', email: 'kavya@example.org', brief: 'Oil labels', preferredDate: future(5), quantity: 2 }).data;
      const tid = env.call(LEADER, 'api_listTasks', {}).data.find(x => x.requirementId === s.requirementId).taskId;
      env.call(LEADER, 'api_assignTask', tid, { assigneeEmail: A, dueDate: future(4), priority: 'High' });
      const vs = [];
      for (const n of ['Mustard oil', 'Coconut oil']) {
        const b = await bannerPng(n, 30);
        const st = env.call(A, 'api_startUpload', { kind: 'version', taskId: tid, title: n, fileName: 'o.png', size: b.length }).data;
        vs.push(env.call(A, 'api_uploadChunk', st.uploadId, 0, b.toString('base64')).data.versionId);
      }
      env.call(A, 'api_submitForApproval', tid, vs);
      env.call('', 'api_trackApproveMany', s.trackToken, vs);
      const mail = env.state.mail.filter(m => m.to === 'kavya@example.org' && /Google Drive link/.test(m.subject)).pop();
      assert.ok(mail && /drive\.google\.com\/drive\/folders\//.test(mail.body), 'the email has the Drive link');
      const mob = await browser.newPage({ viewport: { width: 390, height: 844 }, acceptDownloads: true });
      mob.on('pageerror', e => errors.push('final files: ' + e.message));
      await mob.goto(BASE + '/page?p=my&t=' + s.trackToken);
      await mob.waitForSelector('[data-zipall="' + s.requirementId + '"]');
      const dl = mob.waitForEvent('download');
      await mob.click('[data-zipall="' + s.requirementId + '"]');
      assert.ok((await (await dl).suggestedFilename()).endsWith('.zip'));
      await mob.click('[data-drive="' + s.requirementId + '"]');
      await mob.waitForSelector('#drvUrl');
      assert.ok((await mob.inputValue('#drvUrl')).includes('drive.google.com/drive/folders/'));
      assert.ok(/can’t edit/.test(await mob.textContent('.modal')));
      await shot('78-my-requests-drive-link', mob);
      await mob.close();
    });

    await step('Leader uploads final files & completes a request without assigning anyone', async () => {
      const s = env.call('', 'api_submitRequirement', { requesterName: 'Ritu', department: 'Ops', email: 'ritu@example.org', brief: 'Quick label fix', preferredDate: future(3), quantity: 1 }).data;
      const tid = env.call(LEADER, 'api_listTasks', {}).data.find(x => x.requirementId === s.requirementId).taskId;
      await page.goto(BASE + '/page?as=' + LEADER + '&r=task/' + tid);
      await page.waitForSelector('#aSelf');
      await page.click('#aSelf');
      await page.waitForSelector('#u_title');
      await page.fill('#u_title', 'Label fix');
      const fc = page.waitForEvent('filechooser');
      await page.click('#u_drop');
      await (await fc).setFiles({ name: 'label.png', mimeType: 'image/png', buffer: await bannerPng('Label', 30) });
      await shot('79-leader-upload-complete');
      await page.click('.modal-f >> text=Upload & complete');
      await page.waitForFunction(() => { const x = document.querySelector('.page-h'); return x && /Completed/.test(x.textContent); }, null, { timeout: 15000 });
      assert.ok(env.state.mail.some(m => m.to === 'ritu@example.org' && /Google Drive link/.test(m.subject)));
    });

    await step('Leader closes a request with a reason; requester sees "Closed"', async () => {
      const s = env.call('', 'api_submitRequirement', { requesterName: 'Om', department: 'Sales', email: 'om@example.org', brief: 'Not needed', preferredDate: future(3), quantity: 1 }).data;
      const tid = env.call(LEADER, 'api_listTasks', {}).data.find(x => x.requirementId === s.requirementId).taskId;
      await page.goto(BASE + '/page?as=' + LEADER + '&r=task/' + tid);
      await page.waitForSelector('#aClose');
      await page.click('#aClose');
      await page.fill('#clR', 'Campaign dropped');
      await shot('80-close-request');
      await page.click('.modal-f >> text=Close request');
      await page.waitForFunction(() => { const x = document.querySelector('.page-h'); return x && /Cancelled/.test(x.textContent); }, null, { timeout: 10000 });
      const mob = await browser.newPage({ viewport: { width: 390, height: 844 } });
      await mob.goto(BASE + '/page?p=my&t=' + s.trackToken);
      await mob.waitForFunction(() => /Closed by the graphics team/.test(document.body.textContent));
      await mob.close();
    });

    await step('Designer shares part of the task with a teammate', async () => {
      const d = env.call(LEADER, 'api_createDirectTask', { title: 'Diwali Meta ads', assigneeEmail: A, dueDate: future(5), quantity: 10 }).data;
      await page.goto(BASE + '/page?as=' + A + '&r=task/' + d.taskId);
      await page.waitForSelector('#aShareWork');
      await page.click('#aShareWork');
      await page.waitForSelector('.swE');
      await page.selectOption('.swE', B);
      await page.fill('.swC', '4');
      await page.fill('.swN', 'Take the story sizes');
      assert.ok((await page.textContent('#swLeft')).includes('6 of 10'));
      await shot('81-share-work');
      await page.click('.modal-f >> text=Share');
      await page.waitForSelector('.toast');
      assert.ok((await page.textContent('.toast')).includes('keep 6'));
      assert.strictEqual(env.call(A, 'api_getTask', d.taskId).data.task.deliverablesRequired, '6');
    });

    await step('Designer reopens their own finished task to replace a file', async () => {
      const d = env.call(LEADER, 'api_createDirectTask', { title: 'Honey label', assigneeEmail: A, dueDate: future(3), quantity: 1 }).data;
      const b = await bannerPng('Honey', 30);
      const st = env.call(A, 'api_startUpload', { kind: 'version', taskId: d.taskId, title: 'Label', fileName: 'h.png', size: b.length }).data;
      const v = env.call(A, 'api_uploadChunk', st.uploadId, 0, b.toString('base64')).data;
      env.call(A, 'api_submitForApproval', d.taskId, [v.versionId]);
      env.call(LEADER, 'api_leaderDecision', v.versionId, 'approved', '');
      await page.goto(BASE + '/page?as=' + A + '&r=task/' + d.taskId);
      await page.waitForSelector('#aReopen');
      assert.ok((await page.textContent('#aReopen')).includes('Reopen to update'));
      await page.click('#aReopen');
      await page.fill('#roR', 'Moving the barcode up');
      await page.fill('#roD', future(1));
      await page.click('.modal-f >> text=Reopen task');
      await page.waitForFunction(() => { const x = document.querySelector('.page-h'); return x && /Changes Requested/.test(x.textContent); }, null, { timeout: 10000 });
      assert.ok(await page.$('#aUpload'), 'can upload the new file right away');
    });

    await step('Assign window: pick a campaign or create a new one', async () => {
      const s = env.call('', 'api_submitRequirement', { requesterName: 'Ila', department: 'NDP', email: 'ila@example.org', brief: 'Oil and ghee packaging', preferredDate: future(5), quantity: 1, campaign: 'Urgent oil packaging' }).data;
      const tid = env.call(LEADER, 'api_listTasks', {}).data.find(x => x.requirementId === s.requirementId).taskId;
      await page.goto(BASE + '/page?as=' + LEADER + '&r=task/' + tid);
      await page.waitForSelector('#aAssign');
      await page.click('#aAssign');
      await page.waitForSelector('#acp');
      await page.selectOption('#asg', A);
      await page.fill('#add', future(4));
      await page.selectOption('#acp', '__new');
      await page.waitForSelector('#acpN:not(.hidden)');
      await page.fill('#acpN', 'Oil Packaging 2026');
      await page.locator('#acp').scrollIntoViewIfNeeded();
      await shot('82-assign-with-campaign');
      await page.click('.modal-f >> text=Assign task');
      await page.waitForSelector('.toast');
      await page.waitForFunction(() => { const s = document.querySelector('#campSel'); return s && s.options[s.selectedIndex].text === 'Oil Packaging 2026'; }, null, { timeout: 10000 });
      assert.strictEqual(env.call(LEADER, 'api_getTask', tid).data.task.assigneeEmail, A);
    });

    await step('Upload window: leader picks a campaign; files land in its folder', async () => {
      const s = env.call('', 'api_submitRequirement', { requesterName: 'Ila', department: 'NDP', email: 'ila@example.org', brief: 'Ghee jar label', preferredDate: future(5), quantity: 1 }).data;
      const tid = env.call(LEADER, 'api_listTasks', {}).data.find(x => x.requirementId === s.requirementId).taskId;
      const camp = env.call(LEADER, 'api_saveCampaign', { name: 'Ghee Relaunch' }).data;
      await page.goto(BASE + '/page?as=' + LEADER + '&r=task/' + tid);
      await page.waitForSelector('#aSelf');
      await page.click('#aSelf');
      await page.waitForSelector('#u_cp');
      await page.fill('#u_title', 'Ghee jar front');
      await page.selectOption('#u_cp', camp.campaignId);
      const fc = page.waitForEvent('filechooser');
      await page.click('#u_drop');
      await (await fc).setFiles({ name: 'ghee.png', mimeType: 'image/png', buffer: await bannerPng('Ghee', 20) });
      await page.locator('#u_cp').scrollIntoViewIfNeeded();
      await shot('83-upload-with-campaign');
      await page.click('.modal-f >> text=Upload & complete');
      await page.waitForFunction(() => { const x = document.querySelector('.page-h'); return x && /Completed/.test(x.textContent); }, null, { timeout: 15000 });
      assert.strictEqual(env.call(LEADER, 'api_getTask', tid).data.campaign.campaignId, camp.campaignId);
      assert.strictEqual(env.call(LEADER, 'api_finalFolder', camp.campaignId, false).data.total, 1, 'file is in the campaign folder');
      const m = env.state.mail.filter(x => x.to === 'ila@example.org' && /Google Drive link/.test(x.subject)).pop();
      assert.ok(m && /Ghee Relaunch/.test(m.subject), 'requester gets the campaign link');
    });

    await step('Request form inside a frame that blocks the mic (like Google’s): recorder window opens, no file picker', async () => {
      const host = await browser.newPage({ viewport: { width: 1280, height: 860 } });
      host.on('pageerror', e => errors.push('framed form: ' + e.message));
      let picker = 0;
      host.on('filechooser', () => { picker++; });
      // An iframe with no allow="microphone", from another origin — the same as Apps Script's sandbox.
      await host.setContent('<iframe id="app" src="' + BASE + '/page" style="width:100%;height:820px;border:0"></iframe>');
      const frame = await (await host.waitForSelector('#app')).contentFrame();
      await frame.waitForSelector('#micBtn');
      assert.strictEqual(await frame.evaluate(() => recordInPage('audio')), false, 'framed page should not record in-page');
      // voice note in the recorder window
      const [pop] = await Promise.all([host.waitForEvent('popup'), frame.click('#micBtn')]);
      pop.on('pageerror', e => errors.push('recorder window: ' + e.message));
      pop.on('filechooser', () => { picker++; });
      await pop.waitForSelector('body.rec', { timeout: 10000 });
      await frame.waitForSelector('#recBar:not(.hidden)');
      await pop.waitForTimeout(2000);
      await shot('83a-recorder-window-voice', pop);
      const closed = pop.waitForEvent('close');
      await pop.click('#done');
      await closed;
      await frame.waitForSelector('.note-row audio');
      assert.ok(await frame.evaluate(() => /^Voice note 1\.(webm|m4a|ogg)$/.test(FILES[0].file.name) && FILES[0].file.size > 500), 'voice note attached');
      await frame.waitForFunction(() => document.querySelector('#recBar').classList.contains('hidden') && !document.querySelector('#micBtn').disabled);
      // video in the recorder window
      const [pop2] = await Promise.all([host.waitForEvent('popup'), frame.click('#camBtn')]);
      await pop2.waitForSelector('body.rec', { timeout: 10000 });
      await pop2.waitForTimeout(1800);
      await shot('83b-recorder-window-video', pop2);
      const closed2 = pop2.waitForEvent('close');
      await pop2.click('#done');
      await closed2;
      await frame.waitForFunction(() => document.querySelectorAll('.note-row').length === 2);
      // cancel in the recorder window throws it away
      const [pop3] = await Promise.all([host.waitForEvent('popup'), frame.click('#micBtn')]);
      await pop3.waitForSelector('body.rec', { timeout: 10000 });
      const closed3 = pop3.waitForEvent('close');
      await pop3.click('#cancel');
      await closed3;
      await frame.waitForFunction(() => !document.querySelector('#micBtn').disabled);
      assert.strictEqual(await frame.locator('.note-row').count(), 2);
      // closing the window by hand also resets the form
      const [pop4] = await Promise.all([host.waitForEvent('popup'), frame.click('#micBtn')]);
      await pop4.waitForSelector('body.rec', { timeout: 10000 });
      await pop4.close();
      await frame.waitForFunction(() => !document.querySelector('#micBtn').disabled && document.querySelector('#recBar').classList.contains('hidden'));
      assert.strictEqual(picker, 0, 'no file picker should ever open');
      await shot('83c-framed-form-with-notes', host);
      await host.close();
    });

    await step('Request form: record a voice note and a video, send with no typed brief; team plays it', async () => {
      const f = await browser.newPage({ viewport: { width: 390, height: 844 } });
      f.on('pageerror', e => errors.push('voice note: ' + e.message));
      await f.goto(BASE + '/page');
      await f.waitForSelector('#micBtn');
      await f.fill('#requesterName', 'Ila Kaushal');
      await f.fill('#email', 'ila.voice@example.org');
      await f.selectOption('#department', 'Marketing');
      await f.fill('#preferredDate', future(4));
      // voice note: tap mic, talk, Done
      await f.click('#micBtn');
      await f.waitForSelector('#recBar:not(.hidden)');
      await f.waitForTimeout(2200);
      await shot('84-recording-voice', f);
      await f.click('#recStop');
      await f.waitForSelector('.note-row audio');
      await f.waitForTimeout(3500);   // let the "added" message fade
      // video: tap, record, Done
      await f.click('#camBtn');
      await f.waitForSelector('#liveCam');
      await f.waitForTimeout(2200);
      await f.click('#recStop');
      await f.waitForFunction(() => document.querySelectorAll('.note-row').length === 2);
      await shot('85-form-with-notes', f);
      // a recording can be thrown away
      await f.click('#micBtn'); await f.waitForTimeout(800); await f.click('#recCancel');
      await f.waitForFunction(() => !document.querySelector('#recBar') || document.querySelector('#recBar').classList.contains('hidden'));
      assert.strictEqual(await f.locator('.note-row').count(), 2);
      await f.click('#submitBtn');
      await f.waitForSelector('.ref-id', { timeout: 20000 });
      const req = (await f.textContent('.ref-id')).trim();
      await f.close();
      const tid = env.call(LEADER, 'api_listTasks', {}).data.find(x => x.requirementId === req).taskId;
      const att = env.call(LEADER, 'api_getTask', tid).data.attachments.map(a => a.fileName).sort();
      assert.ok(att.some(n => /^Voice note 1\.(webm|m4a|ogg)$/.test(n)) && att.some(n => /^Video note 1\.(webm|mp4)$/.test(n)), att.join(','));
      // team side: tap the note to play it
      await page.goto(BASE + '/page?as=' + LEADER + '&r=task/' + tid);
      await page.waitForSelector('[data-note]');
      await shot('86-task-voice-notes');
      await page.click('[data-note][data-audio="1"]');
      await page.waitForSelector('.modal audio[src^="blob:"]', { timeout: 10000 });
      await page.click('.modal-f >> text=Close');
    });

    await step('Upload window: one file fails → the others are still sent for approval; retry sends the rest', async () => {
      const d = env.call(LEADER, 'api_createDirectTask', { title: 'Two banners', assigneeEmail: A, dueDate: future(3), quantity: 2 }).data;
      await page.goto(BASE + '/page?as=' + A + '&r=task/' + d.taskId);
      await page.waitForSelector('#aUpload');
      // the second file's upload is refused once (as when Google is briefly unavailable and retries run out)
      await page.evaluate(() => {
        const real = window.api; window.__fail = 1;
        window.api = function (name, c) {
          if (name === 'api_startUpload' && c && c.fileName === 'b2.png' && window.__fail) { window.__fail = 0; return Promise.reject({ code: 'VALIDATION', message: 'Test failure.' }); }
          return real.apply(null, arguments);
        };
      });
      await page.click('#aUpload');
      await page.fill('#u_title', 'Banner');
      const fc = page.waitForEvent('filechooser');
      await page.click('#u_drop');
      await (await fc).setFiles([{ name: 'b1.png', mimeType: 'image/png', buffer: await bannerPng('B1', 10) }, { name: 'b2.png', mimeType: 'image/png', buffer: await bannerPng('B2', 40) }]);
      await page.click('.modal-f >> text=Upload');
      await page.waitForSelector('[data-form-error]:not(.hidden)', { timeout: 15000 });
      assert.match(await page.textContent('[data-form-error]'), /1 of 2 file\(s\) didn’t upload: Test failure\. The others were uploaded and sent for approval/);
      let t = env.call(A, 'api_getTask', d.taskId).data;
      assert.deepStrictEqual(t.deliverables.map(x => x.status), ['Awaiting Approval'], 'the good file went for approval, not left as draft');
      await page.click('.modal-f >> text=Upload');
      await page.waitForFunction(() => !document.querySelector('.modal'), null, { timeout: 15000 });
      t = env.call(A, 'api_getTask', d.taskId).data;
      assert.deepStrictEqual(t.deliverables.map(x => x.status), ['Awaiting Approval', 'Awaiting Approval']);
    });

    await step('Change status: leader marks a reopened task "Completed — fully approved"', async () => {
      const d = env.call(LEADER, 'api_createDirectTask', { title: 'Category banners winter', assigneeEmail: A, dueDate: future(3), quantity: 1 }).data;
      const b = await bannerPng('Winter', 200);
      const st = env.call(A, 'api_startUpload', { kind: 'version', taskId: d.taskId, title: 'Category Banner', fileName: 'w.png', size: b.length }).data;
      const v = env.call(A, 'api_uploadChunk', st.uploadId, 0, b.toString('base64')).data;
      env.call(A, 'api_submitForApproval', d.taskId, [v.versionId]);
      env.call(LEADER, 'api_leaderDecision', v.versionId, 'changes', 'Use the new size');
      await page.goto(BASE + '/page?as=' + LEADER + '&r=task/' + d.taskId);
      await page.waitForSelector('#aStatus');
      await page.click('#aStatus');
      await page.waitForSelector('#sto');
      const labels = await page.$$eval('#sto option', os => os.map(o => o.textContent));
      assert.ok(labels.includes('Completed — fully approved'), labels.join(' | '));
      await page.selectOption('#sto', '__full');
      await page.waitForSelector('#stfull:not(.hidden)');
      assert.ok((await page.textContent('#stfull')).includes('1 creative(s)'));
      await shot('90-status-fully-approved');
      await page.click('.modal-f >> text=Update status');
      await page.waitForFunction(() => { const x = document.querySelector('.page-h'); return x && /Completed/.test(x.textContent); }, null, { timeout: 15000 });
      const t = env.call(LEADER, 'api_getTask', d.taskId).data;
      assert.strictEqual(t.task.status, 'Completed');
      assert.strictEqual(t.deliverables[0].status, 'Approved');
    });

    await step('Responsive: no horizontal overflow at tablet and phone widths', async () => {
      for (const [w, hgt, tag] of [[820, 1180, 'tablet'], [390, 844, 'mobile']]) {
        for (const [as, extra, name] of [[LEADER, '', 'leader'], [A, '', 'designer'], ['', '', 'form']]) {
          const p = await browser.newPage({ viewport: { width: w, height: hgt } });
          p.on('pageerror', e => errors.push(tag + ' pageerror: ' + e.message));
          await p.goto(BASE + '/page' + (as ? '?as=' + as : '') + extra);
          await p.waitForSelector(as ? '.kpis' : '#f');
          await p.waitForTimeout(200);
          const overflow = await p.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
          let culprit = '';
          if (overflow > 1) culprit = await p.evaluate(() => { const W = window.innerWidth; let worst = null; document.querySelectorAll('body *').forEach(e => { const r = e.getBoundingClientRect(); if (r.right > W + 1 && (!worst || r.width < worst.w)) { let c = [], x = e; while (x && x !== document.body) { c.push(x.tagName + '.' + String(x.className).split(' ')[0] + '(' + Math.round(x.getBoundingClientRect().width) + ')'); x = x.parentElement; } worst = { w: r.width, d: c.join(' < ') + ' :: ' + (e.parentElement.textContent || '').slice(0, 80) }; } }); return worst ? worst.d : ''; });
          assert.ok(overflow <= 1, name + ' @' + w + 'px overflows by ' + overflow + 'px ' + culprit);
          await shot('18-' + name + '-' + tag, p);
          await p.close();
        }
      }
    });

    assert.deepStrictEqual(errors, [], 'browser errors');
    console.log('\nBrowser walkthrough\n' + steps.join('\n') + '\n\nScreenshots: ' + OUT);
  } catch (e) {
    console.log(steps.join('\n'));
    console.error('  ✗ ' + (e.stack || e));
    if (errors.length) console.error('Browser errors:\n' + errors.join('\n'));
    try { await shot('zz-failure'); } catch (x) { /* ignore */ }
    process.exitCode = 1;
  } finally {
    await browser.close();
    server.close();
  }
})();
