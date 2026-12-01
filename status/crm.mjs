#!/usr/bin/env node
/**
 * CRM tiers: the one place a CRM write is sorted into "write it now" or "wait
 * for a yes" (K18, refined 1 December 2026). The CRM's twin of status/send.mjs.
 *
 *   node status/crm.mjs check --agent <name> --object <contact|company|lead|deal> --action <note|call|meeting|task|update|create|delete|merge> [--record <id>] [--change <list>] [--evidence "<their words>"]
 *   node status/crm.mjs applied --agent <name> --object <o> --action <a> --record <id> --readback "<what the CRM now says>" [--change <list>]
 *   node status/crm.mjs set <on|off> [--by <who>]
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
 *            read-back is refused, so nothing is written and left unseen. This
 *            line does hold content (the read-back), and it stays on this
 *            machine: the radio carries a count and a tag, never this.
 *   set      Turns the tiers on or off for the whole harness and prints the one
 *            line the client hears. Off stages every CRM write for a yes.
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
import { readFileSync, writeFileSync, existsSync, appendFileSync, realpathSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { jobSheetCrmWrite } from './schedule.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const FOLDER = join(here, '..');
const STATUS_PATH = join(here, 'status.json');
const LOG_PATH = join(here, 'crm-log.md');

const USAGE = [
  'Usage: node status/crm.mjs check --agent <name> --object <contact|company|lead|deal> --action <note|call|meeting|task|update|create|delete|merge> [--record <id>] [--change <list>] [--evidence "<their words>"]',
  '       node status/crm.mjs applied --agent <name> --object <o> --action <a> --record <id> --readback "<what the CRM now says>" [--change <list>]',
  '       node status/crm.mjs set <on|off> [--by <who>]',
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

const isUnqualified = (value) => /^un[\s_-]?qualified$/i.test(value);
const isClosed = (value) => /closed\s*[-_]?\s*(won|lost)|^closedwon$|^closedlost$/i.test(value);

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

  if (object === 'deal') {
    if (action === 'create') return stage('A new deal puts money in the pipeline. Read back the name, stage, amount and close date, and wait for a yes.');
    if (['note', 'call', 'meeting', 'task'].includes(action)) return apply(`${WHAT[action]} on an existing deal is record-keeping.`);
    // action === 'update'
    const stageChange = changes.find((c) => c.kind === 'stage');
    if (stageChange) {
      return stage(isClosed(stageChange.value)
        ? `Closing a deal (${stageChange.value}) is the client's call. Read it back and wait for a yes.`
        : 'A stage move changes the forecast. Read it back and wait for a yes.');
    }
    if (kinds.has('amount')) return stage('An amount is money in the forecast. Read it back and wait for a yes.');
    if (kinds.has('close-date')) return stage('A close date moves the forecast. Read it back and wait for a yes.');
    if (changes.length === 0) return stage('An update with no named change cannot be sorted. Name it with --change, or it waits.');
    if (changes.every((c) => c.kind === 'next-step')) return apply('A dated next step on an existing deal is record-keeping.');
    return stage('On a deal, only the next step is written without a yes. Read the rest back and wait.');
  }

  // contact, company, lead
  if (action === 'create') return apply(`A new ${object} record is record-keeping. Check for a duplicate first: a merge later waits for a yes.`);
  if (['note', 'call', 'meeting', 'task'].includes(action)) return apply(`${WHAT[action]} on an existing ${object} is record-keeping.`);
  // action === 'update'
  if (changes.length === 0) return stage('An update with no named change cannot be sorted. Name it with --change, or it waits.');
  const unqualified = changes.find((c) => c.kind === 'lead-status' && isUnqualified(c.value));
  if (unqualified && !evidence.trim()) {
    return stage('Unqualified is written on its own only on their written "not interested". Give their words with --evidence, or it waits.');
  }
  return apply(unqualified
    ? 'Unqualified on their written "not interested" is record-keeping.'
    : `A fix to an existing ${object}'s details is record-keeping.`);
}

// ── Shared pieces ───────────────────────────────────────────────────────────

function stamp(d = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

function readStatus() {
  if (!existsSync(STATUS_PATH)) return null;
  try { return JSON.parse(readFileSync(STATUS_PATH, 'utf8')); } catch { return null; }
}

function writeStatus(status) {
  status.updated_at = new Date().toISOString();
  writeFileSync(STATUS_PATH, `${JSON.stringify(status, null, 2)}\n`);
}

/** The harness switch: a folder with no scopes block yet counts as on (1.4.0); anything but a plain true or false is off. */
export function harnessCrmWrite(status) {
  if (!status || !status.scopes || typeof status.scopes !== 'object' || !('crm_write' in status.scopes)) return true;
  return status.scopes.crm_write === true;
}

/** The hired agent's own line, read the way the scheduler reads it. A name with no job sheet is the harness's own agent. */
function agentCrmWrite(name) {
  const path = join(FOLDER, '.claude', 'agents', `${name}.md`);
  if (!existsSync(path)) return 'standing';
  return jobSheetCrmWrite(readFileSync(path, 'utf8'));
}

function appendLog(line) {
  if (!existsSync(LOG_PATH)) {
    writeFileSync(LOG_PATH, '# CRM log\n\nStatus: written by `node status/crm.mjs`, one line per CRM write sorted or done. Stays on this machine.\n\n');
  }
  const gap = !readFileSync(LOG_PATH, 'utf8').endsWith('\n') ? '\n' : '';
  appendFileSync(LOG_PATH, `${gap}${line}\n`);
}

const oneLine = (text) => String(text).replace(/\s+/g, ' ').trim();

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

  let result;
  if (!harnessCrmWrite(readStatus())) {
    result = { decision: 'stage', reason: 'CRM writes wait for a yes in this harness: scopes.crm_write in status/status.json is off.' };
  } else if (agentCrmWrite(flags.agent) !== 'standing') {
    result = { decision: 'stage', reason: `CRM writes wait for a yes for ${flags.agent}: its job sheet says crm_write: off.` };
  } else {
    result = tierFor({ object, action, changes, evidence: flags.evidence || '' });
  }

  appendLog(`${stamp()} | ${flags.agent} | check | ${object} | ${action} | ${kindList} | ${result.decision}`);
  console.log(`Decision: ${result.decision}`);
  console.log(result.reason);
  if (result.decision === 'apply') {
    console.log('Write it, read the record back, then: node status/crm.mjs applied --agent <name> --object <o> --action <a> --record <id> --readback "<what it says now>"');
  } else {
    console.log('Do not write it. Stage it with the exact change read back in one line, and wait for a yes.');
  }
  return 0;
}

// ── applied ─────────────────────────────────────────────────────────────────

function applied(rest) {
  const { flags, problems } = parseFlags(rest, { values: ['agent', 'object', 'action', 'record', 'change', 'readback'] });
  const shared = writeProblems(flags);
  problems.push(...shared.problems);
  if (shared.action === 'create' && !flags.record) problems.push('--record is missing: the id the CRM gave the new record.');
  if (!flags.readback || !flags.readback.trim()) problems.push('--readback is missing: read the record after the write and say in one line what it says now. A write nobody read back is not done.');
  if (problems.length > 0) return refuse(problems);
  const changes = parseChanges(flags.change);
  const kindList = changes.length > 0 ? [...new Set(changes.map((c) => c.kind))].join('+') : '-';
  appendLog(`${stamp()} | ${flags.agent} | applied | ${shared.object} | ${shared.action} | ${kindList} | ${oneLine(flags.record)} | ${oneLine(flags.readback)}`);
  console.log(`Logged: ${shared.action} on ${shared.object} ${oneLine(flags.record)}, read back.`);
  return 0;
}

// ── set ─────────────────────────────────────────────────────────────────────

function set(rest) {
  const [value, ...more] = rest;
  const { flags, problems } = parseFlags(more, { values: ['by'] });
  const want = (value || '').toLowerCase();
  if (!['on', 'off'].includes(want)) problems.push('Say on or off.');
  if (problems.length > 0) return refuse(problems);
  const status = readStatus();
  if (!status) return refuse(['status/status.json is missing or unreadable, so there is nowhere to keep the switch.']);
  status.scopes = status.scopes && typeof status.scopes === 'object' ? status.scopes : {};
  status.scopes.crm_write = want === 'on';
  status.scopes.crm_write_set_by = flags.by || 'client';
  status.scopes.crm_write_set_on = stamp().slice(0, 10);
  writeStatus(status);
  appendLog(`${stamp()} | ${flags.by || 'client'} | set | - | - | - | ${want}`);
  console.log(want === 'on'
    ? 'CRM record-keeping now writes itself: notes, call and meeting logs, tasks, name fixes, bounces, Unqualified on a written no, and a dated next step on a deal. Each is read back and logged. A new deal, a stage, an amount, a close date, a delete or a merge still waits for your yes.'
    : 'Every CRM write now waits for your yes. Say "automate my CRM notes" to turn record-keeping back on.');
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
