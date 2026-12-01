/**
 * 1.6.0: the CRM tiers. Record-keeping writes itself, is read back and logged;
 * what shapes the pipeline or cannot be undone waits for a yes. status/crm.mjs
 * sorts each write, the way status/send.mjs scores each message.
 *
 *   node --test
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, copyFileSync, readdirSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync, execFileSync } from 'node:child_process';
import { tierFor, parseChanges, harnessCrmWrite } from '../status/crm.mjs';
import { allowedTools, SHIFT_TOOLS } from '../status/schedule.mjs';
import { dontAsk, HUBSPOT_WRITE } from './helpers/dont-ask.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

const sort = (object, action, change = '', evidence = '') => tierFor({ object, action, changes: parseChanges(change), evidence }).decision;

// ── The tiers, one line of the brief at a time ──────────────────────────────

test('record-keeping applies: notes, call and meeting logs and tasks on existing records', () => {
  for (const object of ['contact', 'company', 'lead', 'deal']) {
    for (const action of ['note', 'call', 'meeting', 'task']) assert.equal(sort(object, action), 'apply', `${action} on ${object}`);
  }
});

test('contact fixes apply: a name, an email, a hard bounce', () => {
  assert.equal(sort('contact', 'update', 'firstname,lastname'), 'apply');
  assert.equal(sort('contact', 'update', 'name'), 'apply');
  assert.equal(sort('contact', 'update', 'hs_email_hard_bounce_reason_enum=BOUNCED'), 'apply');
  assert.equal(sort('contact', 'update', 'bounce'), 'apply');
  assert.equal(sort('company', 'update', 'phone'), 'apply');
});

test('Unqualified applies only on their written "not interested"', () => {
  assert.equal(sort('contact', 'update', 'hs_lead_status=UNQUALIFIED', 'Thanks, but we are not interested.'), 'apply');
  assert.equal(sort('contact', 'update', 'hs_lead_status=UNQUALIFIED'), 'stage', 'no evidence, no write');
  assert.equal(sort('contact', 'update', 'hs_lead_status=UNQUALIFIED', '   '), 'stage');
  assert.equal(sort('lead', 'update', 'lead-status=unqualified', 'not for us'), 'apply');
});

test('a dated next step on an existing deal applies; nothing else on a deal does', () => {
  assert.equal(sort('deal', 'update', 'hs_next_step'), 'apply');
  assert.equal(sort('deal', 'update', 'next-step'), 'apply');
  assert.equal(sort('deal', 'update', 'next-step,amount'), 'stage', 'a next step riding with an amount waits');
  assert.equal(sort('deal', 'update', 'dealname'), 'stage', 'an unknown deal property fails closed');
  assert.equal(sort('deal', 'update'), 'stage', 'an update with no named change cannot be sorted');
});

test('what shapes the pipeline waits: a new deal, a stage, an amount, a close date', () => {
  assert.equal(sort('deal', 'create'), 'stage');
  assert.equal(sort('deal', 'update', 'dealstage=appointmentscheduled'), 'stage');
  assert.equal(sort('deal', 'update', 'dealstage=closedwon'), 'stage');
  assert.equal(sort('deal', 'update', 'dealstage=Closed Lost'), 'stage');
  assert.equal(sort('deal', 'update', 'amount'), 'stage');
  assert.equal(sort('deal', 'update', 'closedate'), 'stage');
  assert.match(tierFor({ object: 'deal', action: 'update', changes: parseChanges('dealstage=closedwon') }).reason, /Closing a deal \(closedwon\)/);
});

test('what cannot be undone waits on every object: delete, merge, owner, lifecycle stage', () => {
  for (const object of ['contact', 'company', 'lead', 'deal']) {
    assert.equal(sort(object, 'delete'), 'stage');
    assert.equal(sort(object, 'merge'), 'stage');
    assert.equal(sort(object, 'update', 'hubspot_owner_id'), 'stage');
    assert.equal(sort(object, 'update', 'lifecyclestage=customer'), 'stage');
  }
  assert.equal(sort('contact', 'note', 'owner'), 'stage', 'an owner change cannot ride along with a note');
});

test('a change riding along with a note, a task or a create is sorted as if it were alone', () => {
  assert.equal(sort('deal', 'task', 'dealstage=closedwon,amount'), 'stage');
  assert.equal(sort('deal', 'note', 'closedate'), 'stage');
  assert.equal(sort('deal', 'note', 'hs_next_step'), 'apply');
  assert.equal(sort('contact', 'create', 'hs_lead_status=UNQUALIFIED'), 'stage', 'no evidence, even on a create');
  assert.equal(sort('contact', 'create', 'hs_lead_status=UNQUALIFIED', 'not interested'), 'apply');
  assert.equal(sort('contact', 'create', 'firstname,email'), 'apply');
  assert.equal(sort('contact', 'note', 'dealstage=closedwon'), 'stage', 'a deal property never rides on a contact');
  assert.equal(sort('contact', 'update', 'amount'), 'stage');
});

test('every lead status that closes them out needs their written no; open statuses do not', () => {
  for (const value of ['BAD_TIMING', 'DISQUALIFIED', 'Closed', 'not interested', '']) {
    assert.equal(sort('contact', 'update', `hs_lead_status=${value}`), 'stage', value || '(no value)');
    assert.equal(sort('contact', 'update', `hs_lead_status=${value}`, 'Not for us.'), 'apply', `${value} with evidence`);
  }
  for (const value of ['NEW', 'OPEN', 'IN_PROGRESS', 'open deal', 'Attempted to contact', 'CONNECTED']) {
    assert.equal(sort('contact', 'update', `hs_lead_status=${value}`), 'apply', value);
  }
});

test('a new contact or company is record-keeping; a new deal is not', () => {
  assert.equal(sort('contact', 'create'), 'apply');
  assert.equal(sort('company', 'create'), 'apply');
  assert.equal(sort('deal', 'create'), 'stage');
});

test('the switch: a folder with no scopes counts as on, and only a plain true is on', () => {
  assert.equal(harnessCrmWrite(null), true);
  assert.equal(harnessCrmWrite({}), true);
  assert.equal(harnessCrmWrite({ scopes: {} }), true);
  assert.equal(harnessCrmWrite({ scopes: { crm_write: true } }), true);
  assert.equal(harnessCrmWrite({ scopes: { crm_write: false } }), false);
  assert.equal(harnessCrmWrite({ scopes: { crm_write: 'yes' } }), false, 'an authority switch fails closed');
});

// ── The command, in a folder of its own ─────────────────────────────────────

function harness(t, { crmWrite = true, sheet = null } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'orion-crm-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, 'status'));
  for (const f of ['crm.mjs', 'schedule.mjs', 'shapes.mjs']) copyFileSync(join(ROOT, 'status', f), join(dir, 'status', f));
  const status = JSON.parse(readFileSync(join(ROOT, 'status', 'status.schema-template.json'), 'utf8'));
  status.scopes.crm_write = crmWrite;
  writeFileSync(join(dir, 'status', 'status.json'), JSON.stringify(status, null, 2));
  if (sheet) {
    mkdirSync(join(dir, '.claude', 'agents'), { recursive: true });
    writeFileSync(join(dir, '.claude', 'agents', 'debrief.md'), `---\nname: debrief\ngo_live: true\ncrm_write: ${sheet}\n---\n# Debrief\n`);
  }
  const run = (...args) => {
    const r = spawnSync(process.execPath, [join(dir, 'status', 'crm.mjs'), ...args], { cwd: dir, encoding: 'utf8' });
    return { code: r.status, out: r.stdout + r.stderr };
  };
  const log = () => (existsSync(join(dir, 'status', 'crm-log.md')) ? readFileSync(join(dir, 'status', 'crm-log.md'), 'utf8') : '');
  const statusNow = () => JSON.parse(readFileSync(join(dir, 'status', 'status.json'), 'utf8'));
  return { dir, run, log, statusNow };
}

test('check prints the decision and logs one content-free line', (t) => {
  const h = harness(t);
  const r = h.run('check', '--agent', 'debrief', '--object', 'contact', '--action', 'update', '--record', '942', '--change', 'firstname,lastname', '--evidence', 'Their private words');
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /^Decision: apply$/m);
  const log = h.log();
  assert.match(log, /^Status: /m, 'the log opens with a Status line');
  assert.match(log, /\| debrief \| check \| contact \| update \| name \| apply$/m);
  assert.doesNotMatch(log, /942|Their private words/, 'check never logs the record or the evidence');
});

test('the dry run: a debrief CRM update splits into what writes now and what waits', (t) => {
  const h = harness(t);
  const plan = [
    [['--object', 'contact', '--action', 'update', '--record', '101', '--change', 'firstname,lastname'], 'apply'],
    [['--object', 'contact', '--action', 'note', '--record', '101'], 'apply'],
    [['--object', 'deal', '--action', 'task', '--record', '501'], 'apply'],
    [['--object', 'deal', '--action', 'update', '--record', '501', '--change', 'hs_next_step'], 'apply'],
    [['--object', 'contact', '--action', 'update', '--record', '101', '--change', 'lifecyclestage=other'], 'stage'],
    [['--object', 'deal', '--action', 'update', '--record', '501', '--change', 'dealstage=closedwon,amount,closedate'], 'stage'],
  ];
  for (const [args, want] of plan) {
    const r = h.run('check', '--agent', 'debrief', ...args);
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, new RegExp(`^Decision: ${want}$`, 'm'), args.join(' '));
  }
  const ok = h.run('applied', '--agent', 'debrief', '--object', 'contact', '--action', 'update', '--record', '101', '--change', 'firstname,lastname', '--readback', 'firstname Jo, lastname Bloggs');
  assert.equal(ok.code, 0, ok.out);
  assert.match(h.log(), /\| debrief \| applied \| contact \| update \| name \| 101 \| firstname Jo, lastname Bloggs$/m, 'the applied line carries its read-back');
});

test('applied refuses a write with no read-back, and records nothing', (t) => {
  const h = harness(t);
  const r = h.run('applied', '--agent', 'debrief', '--object', 'deal', '--action', 'note', '--record', '501');
  assert.equal(r.code, 1);
  assert.match(r.out, /--readback is missing/);
  assert.equal(h.log(), '');
});

test('an existing-record action needs the record id; an unknown object or action is refused', (t) => {
  const h = harness(t);
  assert.match(h.run('check', '--agent', 'debrief', '--object', 'deal', '--action', 'note').out, /--record is missing/);
  assert.match(h.run('check', '--agent', 'debrief', '--object', 'ticket', '--action', 'note', '--record', '1').out, /--object must be one of/);
  assert.match(h.run('check', '--agent', 'debrief', '--object', 'deal', '--action', 'archive', '--record', '1').out, /--action must be one of/);
  assert.equal(h.run('check', '--agent', 'debrief', '--object', 'contact', '--action', 'create').code, 0, 'a create needs no id yet');
});

test('a status file that cannot be read stages everything, and set refuses', (t) => {
  const h = harness(t);
  writeFileSync(join(h.dir, 'status', 'status.json'), '{ "scopes": { "crm_write": false, ');
  const r = h.run('check', '--agent', 'debrief', '--object', 'deal', '--action', 'note', '--record', '501');
  assert.match(r.out, /^Decision: stage$/m);
  assert.match(r.out, /status\/status\.json cannot be read/);
  assert.equal(h.run('set', 'on').code, 1);
});

test('a name with no job sheet is standing only when it is the harness\'s own agent', (t) => {
  const h = harness(t, { sheet: 'off' });
  const status = h.statusNow();
  status.agent_name = 'Orion';
  writeFileSync(join(h.dir, 'status', 'status.json'), JSON.stringify(status));
  const note = (agent) => h.run('check', '--agent', agent, '--object', 'deal', '--action', 'note', '--record', '501').out;
  assert.match(note('Orion'), /^Decision: apply$/m, 'the harness\'s own agent');
  assert.match(note('orion'), /^Decision: apply$/m, 'case does not matter');
  assert.match(note('Debrief'), /job sheet says crm_write: off/, 'a sheet is found whatever the case');
  assert.match(note('debriefer'), /no job sheet is named debriefer/, 'a misspelt name stages');
  assert.match(h.run('check', '--agent', '../debrief', '--object', 'deal', '--action', 'note', '--record', '1').out, /--agent must be/);
});

test('applied records a write the tiers would have staged as a breach, and exits 1', (t) => {
  const h = harness(t);
  const r = h.run('applied', '--agent', 'debrief', '--object', 'deal', '--action', 'update', '--record', '501', '--change', 'dealstage=closedwon', '--readback', 'stage Closed Won');
  assert.equal(r.code, 1);
  assert.match(r.out, /Logged as a breach/);
  assert.match(h.log(), /\| debrief \| applied-breach \| deal \| update \| stage \| 501 \| stage Closed Won$/m);
  const off = harness(t, { crmWrite: false });
  assert.equal(off.run('applied', '--agent', 'debrief', '--object', 'deal', '--action', 'note', '--record', '1', '--readback', 'note there').code, 1, 'with the switch off, even a note is a breach');
});

test('log columns hold one line each, with no column separator inside', (t) => {
  const h = harness(t);
  h.run('applied', '--agent', 'debrief', '--object', 'deal', '--action', 'note', '--record', '5|01', '--readback', 'stage: A | B\napplied | forged');
  const lines = h.log().split('\n').filter((l) => l.includes(' | applied'));
  assert.equal(lines.length, 1, 'no forged line');
  assert.equal(lines[0].split(' | ').length, 8);
  assert.match(lines[0], /\| 5\/01 \| stage: A \/ B applied \/ forged$/);
});

test('the harness switch off stages even a note', (t) => {
  const h = harness(t, { crmWrite: false });
  const r = h.run('check', '--agent', 'debrief', '--object', 'deal', '--action', 'note', '--record', '501');
  assert.match(r.out, /^Decision: stage$/m);
  assert.match(r.out, /scopes\.crm_write in status\/status\.json is off/);
});

test("the hired agent's own crm_write: off stages even a note", (t) => {
  const h = harness(t, { sheet: 'off' });
  const r = h.run('check', '--agent', 'debrief', '--object', 'deal', '--action', 'note', '--record', '501');
  assert.match(r.out, /^Decision: stage$/m);
  assert.match(r.out, /job sheet says crm_write: off/);
});

test('set on and off write the switch, who and when, and print the line the client hears', (t) => {
  const h = harness(t, { crmWrite: false });
  const on = h.run('set', 'on', '--by', 'Priya');
  assert.equal(on.code, 0, on.out);
  assert.match(on.out, /CRM record-keeping now writes itself/);
  assert.match(on.out, /A new deal, a stage, an amount, a close date, a delete or a merge still waits for your yes\./);
  const s = h.statusNow().scopes;
  assert.deepEqual([s.crm_write, s.crm_write_set_by], [true, 'Priya']);
  assert.match(s.crm_write_set_on, /^\d{4}-\d{2}-\d{2}$/);
  assert.equal(s.send_risk, 'low', 'the send level is untouched');
  const named = harness(t, { sheet: 'off' });
  const withSheet = named.run('set', 'on');
  assert.match(withSheet.out, /Still waiting for your yes, by their own job sheets: debrief\./, 'a sheet that still stages is named');
  const one = named.run('set', 'on', '--agent', 'debrief');
  assert.equal(one.code, 0, one.out);
  assert.match(readFileSync(join(named.dir, '.claude', 'agents', 'debrief.md'), 'utf8'), /^crm_write: standing$/m);
  assert.doesNotMatch(named.run('set', 'on').out, /Still waiting/);
  const off = h.run('set', 'off');
  assert.match(off.out, /Every CRM write now waits for your yes/);
  assert.equal(h.statusNow().scopes.crm_write, false);
  assert.equal(h.run('set', 'maybe').code, 1);
});

// ── A shift can reach the script ────────────────────────────────────────────

test('a scheduled shift may run crm.mjs check and applied, never set, and the CRM write tool still follows the job sheet', () => {
  assert.ok(SHIFT_TOOLS.includes('Bash(node status/crm.mjs check *)'));
  assert.ok(SHIFT_TOOLS.includes('Bash(node status/crm.mjs applied *)'));
  assert.ok(!SHIFT_TOOLS.some((t) => t === 'Bash(node status/crm.mjs *)'), 'a blanket rule would let a shift move the switch');
  const on = allowedTools(['Read', HUBSPOT_WRITE], { crmWrite: 'standing' });
  assert.equal(dontAsk(on, 'Bash', 'node status/crm.mjs check --agent debrief --object deal --action note --record 1'), 'runs');
  assert.equal(dontAsk(on, 'Bash', 'node status/crm.mjs applied --agent debrief --object deal --action note --record 1 --readback x'), 'runs');
  assert.equal(dontAsk(on, 'Bash', 'node status/crm.mjs set on'), 'refused', 'the switch is the client\'s');
  assert.equal(dontAsk(on, HUBSPOT_WRITE), 'runs');
  const off = allowedTools(['Read', HUBSPOT_WRITE], { crmWrite: 'off' });
  assert.equal(dontAsk(off, HUBSPOT_WRITE), 'refused');
});

// ── An update from 1.5.0 ────────────────────────────────────────────────────

function haveTag(tag) {
  return spawnSync('git', ['rev-parse', '--verify', '--quiet', `refs/tags/${tag}`], { cwd: ROOT }).status === 0;
}

function released(t, tag, crmWrite) {
  const dir = mkdtempSync(join(tmpdir(), `orion-crm-migrate-${tag}-`));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const tar = execFileSync('git', ['archive', tag], { cwd: ROOT, maxBuffer: 1 << 28 });
  writeFileSync(join(dir, 'tree.tar'), tar);
  execFileSync('tar', ['-xf', join(dir, 'tree.tar'), '-C', dir]);
  rmSync(join(dir, 'tree.tar'));
  for (const f of readdirSync(join(ROOT, 'status')).filter((n) => n.endsWith('.mjs'))) copyFileSync(join(ROOT, 'status', f), join(dir, 'status', f));
  const def = join(dir, 'agent', 'agent-definition.md');
  writeFileSync(def, readFileSync(def, 'utf8').replaceAll('{{CLIENT_NAME}}', 'Priya').replaceAll('{{AGENT_NAME}}', 'Orion').replaceAll('{{CLIENT_BUSINESS}}', 'Northwind'));
  const status = JSON.parse(readFileSync(join(dir, 'status', 'status.schema-template.json'), 'utf8'));
  Object.assign(status, { template_version: tag.slice(1), agent_name: 'Orion', client_name: 'Priya' });
  status.scopes = { ...(status.scopes || {}), crm_write: crmWrite };
  writeFileSync(join(dir, 'status', 'status.json'), JSON.stringify(status, null, 2));
  const run = (...args) => {
    const r = spawnSync(process.execPath, [join(dir, 'status', 'send.mjs'), ...args], { cwd: dir, encoding: 'utf8' });
    return { code: r.status, out: r.stdout + r.stderr };
  };
  const read = (rel) => readFileSync(join(dir, rel), 'utf8');
  return { run, read };
}

for (const crmWrite of [true, false]) {
  test(`migrate on a v1.5.0 harness with crm_write ${crmWrite}: the one-switch CRM words become the tiers, the switch stays, and twice changes nothing`, (t) => {
    if (!haveTag('v1.5.0')) return t.skip('v1.5.0 not fetched');
    const h = released(t, 'v1.5.0', crmWrite);
    assert.match(h.read('agent/agent-definition.md'), /CRM WRITES NEED NO YES/);
    const r = h.run('migrate');
    assert.equal(r.code, 0, r.out);
    assert.doesNotMatch(r.out, /The old rule that nothing sends without your yes has gone/, 'a 1.5.0 tree already sends by the level: nothing about sending is said');
    assert.match(r.out, crmWrite
      ? /CRM record-keeping writes itself and is read back; a new deal, a stage move, an amount or a close date now waits for your yes\./
      : /Your CRM writes still wait for your yes, as you set\. Say 'automate my CRM notes'/);
    const def = h.read('agent/agent-definition.md');
    assert.doesNotMatch(def, /CRM WRITES NEED NO YES/);
    assert.match(def, /CRM RECORD-KEEPING NEEDS NO YES/);
    assert.match(def, /crm\.mjs check --agent Orion/, "the agent's own name went into the command");
    assert.match(def, /wait for Priya's yes/);
    assert.match(def, /A new deal, a stage move, an\s+amount or a close date waits for a yes/);
    assert.match(h.read('AGENTS.md'), /`node status\/crm\.mjs check` sorts each write/);
    assert.equal(JSON.parse(h.read('status/status.json')).scopes.crm_write, crmWrite, 'migrate never moves the switch');
    const again = h.run('migrate');
    assert.match(again.out, /Nothing to change/);
  });
}

test('migrate on a v1.3.0 harness tells the client about the CRM tiers too, and never turns a written crm_write into true', (t) => {
  if (!haveTag('v1.3.0')) return t.skip('v1.3.0 not fetched');
  const h = released(t, 'v1.3.0', 'false');
  const r = h.run('migrate');
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /The old rule that nothing sends without your yes has gone from \d+ files/);
  assert.match(r.out, /Your CRM writes still wait for your yes, as you set\./, 'a written value that is not true reads as off');
  assert.equal(JSON.parse(h.read('status/status.json')).scopes.crm_write, 'false', 'the written value is left as it is');
});

test('the template carries the tiers where the rule is read', () => {
  const read = (rel) => readFileSync(join(ROOT, rel), 'utf8');
  assert.match(read('agent/agent-definition.md'), /node status\/crm\.mjs check --agent \{\{AGENT_NAME\}\}/);
  assert.match(read('AGENTS.md'), /node status\/crm\.mjs check/);
  assert.match(read('library/HIRING.md'), /node status\/crm\.mjs check/);
  assert.match(read('status/status-schema.md'), /status\/crm-log\.md/);
  const manifest = JSON.parse(read('update/manifest.json'));
  assert.ok(manifest.refresh.includes('status/crm.mjs'));
  assert.ok(Object.keys(manifest.never_touch).includes('status/crm-log.md'));
  assert.match(read('CHANGELOG.md'), /^## 1\.6\.0 — 2026-12-01\n\n\*\*CRM record-keeping now writes itself/m);
});
