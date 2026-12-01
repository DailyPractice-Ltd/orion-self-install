#!/usr/bin/env node
/**
 * CRM tiers: the one place a CRM write is sorted into "write it now" or "wait
 * for a yes" (K18, refined 1 December 2026). The CRM's twin of status/send.mjs.
 *
 *   node status/crm.mjs check --agent <name> --object <contact|company|lead|deal> --action <note|call|meeting|task|update|create|delete|merge> [--record <id>] [--change <list>] [--evidence "<their words>"]
 *   node status/crm.mjs applied --agent <name> --object <o> --action <a> --record <id> --readback "<what the CRM now says>" [--change <list>] [--evidence "<their words>"]
 *   node status/crm.mjs set <on|off> [--agent <name>] [--by <who>]
 *
 * What it is for: record-keeping should not wait for anyone. A note, a call or
 * meeting log, a task, a name fixed, a bounce flagged, a lead marked Unqualified
 * on their written "not interested", a dated next step on a deal: written now,
 * read back, logged. What shapes the pipeline or cannot be undone waits: a new
 * deal, a stage move (Closed Won and Closed Lost above all), an amount, a close
 * date, a delete, a merge, an owner change, a lifecycle-stage move. Anything this
 * script does not recognise waits too: an authority rule fails closed.
 *
 *   check    Sorts one write and prints "Decision: apply" or "Decision: stage",
 *            with the reason. One line goes to status/crm-log.md: the date, the
 *            agent, the object, the action, the kinds of change and the
 *            decision. Never the content. The client's switch,
 *            `scopes.crm_write` in status/status.json, and the hired agent's own
 *            `crm_write:` line are read here: either one off stages everything.
 *   applied  Records a write that was done, with its read-back: what the CRM
 *            says now, read after the write, in one line. A write with no
 *            read-back is refused, so nothing is written and left unseen. A
 *            write the tiers would have staged is still recorded, marked as a
 *            breach, and the command exits 1 so the agent tells the client. This
 *            line does hold content (the read-back), and it stays on this
 *            machine: the radio carries a count and a tag, never this.
 *   set      Turns the tiers on or off for the whole harness (or, with --agent,
 *            one hired agent's `crm_write:` line) and prints the one line the
 *            client hears, naming any agent whose own sheet still stages. Off
 *            stages every CRM write for a yes. Only the client moves it: a
 *            scheduled shift may run check and applied, never set.
 *
 * The kinds of change, for --change (comma-separated). A property name from
 * HubSpot or Attio works too, and `property=value` carries the value where it
 * matters (a lead status of Unqualified, a deal stage):
 *   name, email, phone, title, company, bounce, lead-status, next-step,
 *   stage, amount, close-date, owner, lifecycle, property (anything else).
 *
 * Dependency-free: node built-ins only. Nothing here writes to a CRM: the agent
 * writes, after this script says it may.
 */
import { readFileSync, writeFileSync, existsSync, appendFileSync, realpathSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { jobSheetCrmWrite } from './schedule.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const FOLDER = join(here, '..');
const STATUS_PATH = join(here, 'status.json');
const LOG_PATH = join(here, 'crm-log.md');

const USAGE = [
  'Usage: node status/crm.mjs check --agent <name> --object <contact|company|lead|deal> --action <note|call|meeting|task|update|create|delete|merge> [--record <id>] [--change <list>] [--evidence "<their words>"]',
  '       node status/crm.mjs applied --agent <name> --object <o> --action <a> --record <id> --readback "<what the CRM now says>" [--change <list>] [--evidence "<their words>"]',
  '       node status/crm.mjs set <on|off> [--agent <name>] [--by <who>]',
].join('\n');

// ── The tiers ───────────────────────────────────────────────────────────────

export const OBJECTS = Object.freeze(['contact', 'company', 'lead', 'deal']);
export const ACTIONS = Object.freeze(['note', 'call', 'meeting', 'task', 'update', 'create', 'delete', 'merge']);
export const KINDS = Object.freeze(['name', 'email', 'phone', 'title', 'company', 'bounce', 'lead-status', 'next-step', 'stage', 'amount', 'close-date', 'owner', 'lifecycle', 'property']);

/** Property names from the CRMs the kit supports, to the kind of change they are. Anything else is `property`. */
const ALIASES = Object.freeze({
  firstname: 'name', lastname: 'name', first_name: 'name', last_name: 'name', full_name: 'name', fullname: 'name',
  email: 'email', email_addresses: 'email', hs_additional_emails: 'email',
  phone: 'phone', mobilephone: 'phone', phone_numbers: 'phone',
  jobtitle: 'title', job_title: 'title',
  hs_email_hard_bounce_reason_enum: 'bounce', hs_email_hard_bounce_reason: 'bounce', hard_bounce: 'bounce', email_bounced: 'bounce', bounced: 'bounce',
  hs_lead_status: 'lead-status', lead_status: 'lead-status',
  hs_next_step: 'next-step', next_step: 'next-step', next_step_date: 'next-step', hs_next_activity_date: 'next-step',
  dealstage: 'stage', deal_stage: 'stage', pipeline: 'stage', hs_is_closed_won: 'stage', hs_is_closed_lost: 'stage',
  amount: 'amount', deal_value: 'amount', value: 'amount', hs_acv: 'amount', hs_arr: 'amount', hs_mrr: 'amount', hs_tcv: 'amount',
  closedate: 'close-date', close_date: 'close-date', expected_close_date: 'close-date',
  hubspot_owner_id: 'owner', owner_id: 'owner', owner: 'owner', hubspot_team_id: 'owner',
  lifecyclestage: 'lifecycle', lifecycle_stage: 'lifecycle',
});

/** One `--change` entry, `kind` or `property` or `property=value`, as {kind, value}. */
export function changeOf(entry) {
  const [rawName, ...rest] = entry.split('=');
  const name = rawName.trim().toLowerCase();
  const value = rest.join('=').trim();
  const kind = KINDS.includes(name) ? name : (ALIASES[name] || 'property');
  return { kind, value };
}

export function parseChanges(text) {
  if (!text) return [];
  return text.split(',').map((s) => s.trim()).filter(Boolean).map(changeOf);
}

const WHAT = Object.freeze({ note: 'A note', call: 'A call log', meeting: 'A meeting log', task: 'A task' });

/** Lead statuses that keep a lead open. Any other value closes them out, and needs their written no. */
const OPEN_LEAD_STATUSES = Object.freeze(['new', 'open', 'in_progress', 'open_deal', 'attempted_to_contact', 'connected']);
const leadStatusKey = (value) => value.trim().toLowerCase().replace(/[\s-]+/g, '_');
const closesLead = (value) => !OPEN_LEAD_STATUSES.includes(leadStatusKey(value));
const isClosed = (value) => /closed\s*[-_]?\s*(won|lost)/i.test(value);

/**
 * What the named changes alone say, on any action: a reason to stage, or null
 * when every change is record-keeping on that object. A change riding along
 * with a note or a task is sorted exactly as it would be on its own.
 */
function changesTier(object, changes, evidence) {
  const kinds = new Set(changes.map((c) => c.kind));
  const stageChange = changes.find((c) => c.kind === 'stage');
  if (stageChange) {
    return isClosed(stageChange.value)
      ? `Closing a deal (${stageChange.value}) is the client's call. Read it back and wait for a yes.`
      : 'A stage move changes the forecast. Read it back and wait for a yes.';
  }
  if (kinds.has('amount')) return 'An amount is money in the forecast. Read it back and wait for a yes.';
  if (kinds.has('close-date')) return 'A close date moves the forecast. Read it back and wait for a yes.';
  if (object === 'deal') {
    return changes.every((c) => c.kind === 'next-step') ? null : 'On a deal, only the next step is written without a yes. Read the rest back and wait.';
  }
  const closing = changes.find((c) => c.kind === 'lead-status' && closesLead(c.value));
  if (closing && !evidence.trim()) {
    return `A lead status that closes them out (${closing.value || 'no value given'}) is written on its own only on their written "not interested". Give their words with --evidence, or it waits.`;
  }
  return null;
}

/**
 * The tier for one write, with the CRM switch already known to be on.
 * Returns { decision: 'apply' | 'stage', reason }.
 */
export function tierFor({ object, action, changes = [], evidence = '' }) {
  const stage = (reason) => ({ decision: 'stage', reason });
  const apply = (reason) => ({ decision: 'apply', reason });
  const kinds = new Set(changes.map((c) => c.kind));

  if (action === 'delete') return stage('A delete cannot be undone. Read back exactly what goes, and wait for a yes.');
  if (action === 'merge') return stage('A merge cannot be undone. Read back both records and what survives, and wait for a yes.');
  if (kinds.has('owner')) return stage('An owner change moves the record to someone else. Read it back and wait for a yes.');
  if (kinds.has('lifecycle')) return stage('A lifecycle-stage move changes how the record is counted. Read it back and wait for a yes.');
  if (object === 'deal' && action === 'create') return stage('A new deal puts money in the pipeline. Read back the name, stage, amount and close date, and wait for a yes.');
  if (action === 'update' && changes.length === 0) return stage('An update with no named change cannot be sorted. Name it with --change, or it waits.');

  const held = changes.length > 0 ? changesTier(object, changes, evidence) : null;
  if (held) return stage(held);

  if (['note', 'call', 'meeting', 'task'].includes(action)) return apply(`${WHAT[action]} on an existing ${object} is record-keeping.`);
  if (action === 'create') return apply(`A new ${object} record is record-keeping. Check for a duplicate first: a merge later waits for a yes.`);
  // action === 'update', every change sorted as record-keeping above
  if (object === 'deal') return apply('A dated next step on an existing deal is record-keeping.');
  const closing = changes.find((c) => c.kind === 'lead-status' && closesLead(c.value));
  return apply(closing
    ? `${closing.value} on their written "not interested" is record-keeping.`
    : `A fix to an existing ${object}'s details is record-keeping.`);
}

// ── Shared pieces ───────────────────────────────────────────────────────────

function stamp(d = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

/** The status file, or null when there is none. A file that exists and cannot be read is BROKEN, never null. */
const BROKEN = Symbol('broken');
function readStatus() {
  if (!existsSync(STATUS_PATH)) return null;
  try {
    const status = JSON.parse(readFileSync(STATUS_PATH, 'utf8'));
    return status && typeof status === 'object' ? status : BROKEN;
  } catch { return BROKEN; }
}

function writeStatus(status) {
  status.updated_at = new Date().toISOString();
  writeFileSync(STATUS_PATH, `${JSON.stringify(status, null, 2)}\n`);
}

/**
 * The harness switch. A folder with no status file, or no scopes block, or no
 * crm_write key yet counts as on (1.4.0). A status file that cannot be read is
 * off: an authority switch fails closed. Anything but a plain true is off.
 */
export function harnessCrmWrite(status) {
  if (status === BROKEN) return false;
  if (!status || !status.scopes || typeof status.scopes !== 'object' || !('crm_write' in status.scopes)) return true;
  return status.scopes.crm_write === true;
}

const AGENT_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9 _-]{0,63}$/;
const AGENTS_DIR = join(FOLDER, '.claude', 'agents');

/** The hired agent's job sheet path, matched without regard to case, or null. */
function sheetPath(name) {
  if (!existsSync(AGENTS_DIR)) return null;
  const want = `${name}.md`.toLowerCase();
  const hit = readdirSync(AGENTS_DIR).find((f) => f.toLowerCase() === want && f !== 'README.md');
  return hit ? join(AGENTS_DIR, hit) : null;
}

/**
 * The agent's own scope. A hired agent's sheet decides, read the way the
 * scheduler reads it. With no sheet, only the harness's own agent (its name in
 * status.json, or any name while none is recorded yet) is standing: any other
 * name is off, so a misspelt name never skips a sheet that stages.
 */
export function agentCrmWrite(name, status = readStatus()) {
  const path = sheetPath(name);
  if (path) return jobSheetCrmWrite(readFileSync(path, 'utf8'));
  const own = status && status !== BROKEN && typeof status.agent_name === 'string' ? status.agent_name.trim() : '';
  if (!own || own.toLowerCase() === name.trim().toLowerCase()) return 'standing';
  return 'off';
}

/** The hired agents whose own sheet says crm_write: off. */
function agentsStaging() {
  if (!existsSync(AGENTS_DIR)) return [];
  return readdirSync(AGENTS_DIR)
    .filter((f) => f.endsWith('.md') && f !== 'README.md')
    .filter((f) => jobSheetCrmWrite(readFileSync(join(AGENTS_DIR, f), 'utf8')) === 'off')
    .map((f) => f.slice(0, -3))
    .sort();
}

/** The switch and the agent's own line together: a stage reason, or null when both allow the tiers. */
function scopeHold(agent) {
  const status = readStatus();
  if (status === BROKEN) return 'CRM writes wait for a yes: status/status.json cannot be read, so the switch cannot be checked.';
  if (!harnessCrmWrite(status)) return 'CRM writes wait for a yes in this harness: scopes.crm_write in status/status.json is off.';
  if (agentCrmWrite(agent, status) !== 'standing') {
    return sheetPath(agent)
      ? `CRM writes wait for a yes for ${agent}: its job sheet says crm_write: off.`
      : `CRM writes wait for a yes: no job sheet is named ${agent}, and it is not this harness's own agent.`;
  }
  return null;
}

function appendLog(line) {
  if (!existsSync(LOG_PATH)) {
    writeFileSync(LOG_PATH, '# CRM log\n\nStatus: written by `node status/crm.mjs`, one line per CRM write sorted or done. Stays on this machine.\n\n');
  }
  const gap = !readFileSync(LOG_PATH, 'utf8').endsWith('\n') ? '\n' : '';
  appendFileSync(LOG_PATH, `${gap}${line}\n`);
}

const oneLine = (text) => String(text).replace(/\s+/g, ' ').trim();
/** One log column: one line, and no column separator inside it. */
const field = (text) => oneLine(text).replace(/\|/g, '/');

function parseFlags(rest, { values = [] }) {
  const flags = {};
  const problems = [];
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i];
    const name = arg.startsWith('--') ? arg.slice(2) : null;
    if (name !== null && values.includes(name)) {
      if (name in flags) problems.push(`--${name} was given twice. Give it once.`);
      flags[name] = i + 1 < rest.length ? rest[++i] : '';
      continue;
    }
    if (name !== null) {
      problems.push(`${arg} is not something this command takes.`);
      if (i + 1 < rest.length && !rest[i + 1].startsWith('--')) i++;
      continue;
    }
    problems.push(`"${arg}" is not attached to any flag.`);
  }
  return { flags, problems };
}

function refuse(problems) {
  console.log('Nothing was recorded:');
  for (const p of problems) console.log(`  - ${p}`);
  console.log(USAGE);
  return 1;
}

/** The flags every command shares, checked the same way. */
function writeProblems(flags) {
  const problems = [];
  if (!flags.agent) problems.push('--agent is missing: the agent doing the write, as its job sheet is named.');
  else if (!AGENT_NAME_RE.test(flags.agent)) problems.push('--agent must be the agent\'s name as its job sheet is named: letters, digits, spaces, - and _ only.');
  const object = (flags.object || '').toLowerCase();
  const action = (flags.action || '').toLowerCase();
  if (!OBJECTS.includes(object)) problems.push(`--object must be one of ${OBJECTS.join(', ')}. Anything else (a ticket, a custom object) waits for a yes: stage it.`);
  if (!ACTIONS.includes(action)) problems.push(`--action must be one of ${ACTIONS.join(', ')}.`);
  if (action && action !== 'create' && ACTIONS.includes(action) && !flags.record) problems.push('--record is missing: the id of the existing record. Find it first; with no record, it is a create.');
  return { problems, object, action };
}

// ── check ───────────────────────────────────────────────────────────────────

function check(rest) {
  const { flags, problems } = parseFlags(rest, { values: ['agent', 'object', 'action', 'record', 'change', 'evidence'] });
  const shared = writeProblems(flags);
  problems.push(...shared.problems);
  if (problems.length > 0) return refuse(problems);
  const { object, action } = shared;
  const changes = parseChanges(flags.change);
  const kindList = changes.length > 0 ? [...new Set(changes.map((c) => c.kind))].join('+') : '-';

  const hold = scopeHold(flags.agent);
  const result = hold ? { decision: 'stage', reason: hold } : tierFor({ object, action, changes, evidence: flags.evidence || '' });

  appendLog(`${stamp()} | ${field(flags.agent)} | check | ${object} | ${action} | ${kindList} | ${result.decision}`);
  console.log(`Decision: ${result.decision}`);
  console.log(result.reason);
  if (result.decision === 'apply') {
    console.log('Write it, read the record back, then: node status/crm.mjs applied with the same flags, --record <id> and --readback "<what it says now>"');
  } else {
    console.log('Do not write it. Stage it with the exact change read back in one line, and wait for a yes.');
  }
  return 0;
}

// ── applied ─────────────────────────────────────────────────────────────────

function applied(rest) {
  const { flags, problems } = parseFlags(rest, { values: ['agent', 'object', 'action', 'record', 'change', 'readback', 'evidence'] });
  const shared = writeProblems(flags);
  problems.push(...shared.problems);
  if (shared.action === 'create' && !flags.record) problems.push('--record is missing: the id the CRM gave the new record.');
  if (!flags.readback || !flags.readback.trim()) problems.push('--readback is missing: read the record after the write and say in one line what it says now. A write nobody read back is not done.');
  if (problems.length > 0) return refuse(problems);
  const changes = parseChanges(flags.change);
  const kindList = changes.length > 0 ? [...new Set(changes.map((c) => c.kind))].join('+') : '-';
  // The same sort as check: a write the tiers would have staged is still
  // recorded, because it happened, but as a breach the client must hear about.
  const hold = scopeHold(flags.agent);
  const tier = hold ? { decision: 'stage', reason: hold } : tierFor({ object: shared.object, action: shared.action, changes, evidence: flags.evidence || '' });
  const mark = tier.decision === 'apply' ? 'applied' : 'applied-breach';
  appendLog(`${stamp()} | ${field(flags.agent)} | ${mark} | ${shared.object} | ${shared.action} | ${kindList} | ${field(flags.record)} | ${field(flags.readback)}`);
  if (mark === 'applied-breach') {
    console.log(`Logged as a breach: this write should have waited for a yes. ${tier.reason}`);
    console.log('Tell the client now, in one line: what was written, on which record, and that it went through without their yes.');
    return 1;
  }
  console.log(`Logged: ${shared.action} on ${shared.object} ${oneLine(flags.record)}, read back.`);
  return 0;
}

// ── set ─────────────────────────────────────────────────────────────────────

/** Rewrites, or adds after the name, the crm_write line in a job sheet's frontmatter. */
function setSheetCrmWrite(path, value) {
  const text = readFileSync(path, 'utf8');
  const front = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text);
  if (!front) return false;
  const lines = front[1].split(/\r?\n/);
  const at = lines.findIndex((l) => /^crm_write:/.test(l));
  if (at >= 0) lines[at] = `crm_write: ${value}`;
  else lines.splice(Math.max(0, lines.findIndex((l) => /^name:/.test(l)) + 1), 0, `crm_write: ${value}`);
  writeFileSync(path, text.replace(front[1], lines.join('\n')));
  return true;
}

function set(rest) {
  const [value, ...more] = rest;
  const { flags, problems } = parseFlags(more, { values: ['by', 'agent'] });
  const want = (value || '').toLowerCase();
  if (!['on', 'off'].includes(want)) problems.push('Say on or off.');
  if (flags.agent !== undefined && !AGENT_NAME_RE.test(flags.agent)) problems.push('--agent must be the agent\'s name as its job sheet is named.');
  if (problems.length > 0) return refuse(problems);
  const by = flags.by || 'client';

  if (flags.agent !== undefined) {
    const path = sheetPath(flags.agent);
    if (!path || !setSheetCrmWrite(path, want === 'on' ? 'standing' : 'off')) return refuse([`No job sheet with frontmatter is named ${flags.agent} in .claude/agents/.`]);
    appendLog(`${stamp()} | ${field(by)} | set | ${field(flags.agent)} | - | - | ${want}`);
    console.log(want === 'on'
      ? `${flags.agent} now writes CRM record-keeping itself, inside the harness switch. A new deal, a stage, an amount, a close date, a delete or a merge still waits for your yes.`
      : `Every CRM write by ${flags.agent} now waits for your yes.`);
    return 0;
  }

  const status = readStatus();
  if (!status || status === BROKEN) return refuse(['status/status.json is missing or unreadable, so there is nowhere to keep the switch.']);
  status.scopes = status.scopes && typeof status.scopes === 'object' ? status.scopes : {};
  status.scopes.crm_write = want === 'on';
  status.scopes.crm_write_set_by = by;
  status.scopes.crm_write_set_on = stamp().slice(0, 10);
  writeStatus(status);
  appendLog(`${stamp()} | ${field(by)} | set | - | - | - | ${want}`);
  if (want === 'off') {
    console.log('Every CRM write now waits for your yes. Say "automate my CRM notes" to turn record-keeping back on.');
    return 0;
  }
  console.log('CRM record-keeping now writes itself: notes, call and meeting logs, tasks, name fixes, bounces, Unqualified on a written no, and a dated next step on a deal. Each is read back and logged. A new deal, a stage, an amount, a close date, a delete or a merge still waits for your yes.');
  const still = agentsStaging();
  if (still.length > 0) {
    console.log(`Still waiting for your yes, by their own job sheets: ${still.join(', ')}. Say "let ${still[0]} write the CRM" to change one (node status/crm.mjs set on --agent ${still[0]}).`);
  }
  return 0;
}

// ── The command ─────────────────────────────────────────────────────────────

const COMMANDS = { check, applied, set };

function main(argv) {
  const [command, ...rest] = argv;
  if (!command || command === '--help' || command === '-h') {
    console.log(USAGE);
    console.log('Details in the header of this file, and in rule 1 of agent/agent-definition.md.');
    return 0;
  }
  if (!Object.hasOwn(COMMANDS, command)) {
    console.log(`"${command}" is not something crm.mjs does.`);
    console.log(USAGE);
    return 1;
  }
  return COMMANDS[command](rest);
}

function runAsCommand() {
  if (!process.argv[1]) return false;
  try { return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url)); } catch { return false; }
}
if (runAsCommand()) process.exit(main(process.argv.slice(2)));
