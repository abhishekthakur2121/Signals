/**
 * Custom workflows: the definition model (trigger, enrollment audience, goal, settings, steps),
 * validation of untrusted JSON, navigation of the step tree, immutable editing helpers, the review
 * checklist shown before "Turn on", and the template gallery.
 *
 * PURE: no database or Node imports, so the web builder (a client component) imports this file
 * directly through the "@signal/db/workflow-graph" export.
 *
 * Step tree: a workflow is a list of steps. An if/then step has a `yes` and a `no` list. When a path
 * runs out, the person continues with the step after the if/then (the paths merge), unless the path
 * ends with "Exit" or "Go to". Step ids are stable across edits; that is what makes editing an
 * active workflow safe (see engine.ts, "Editing active workflows").
 */

// ───────────────────────── model ─────────────────────────

export const LEAD_STATUS_VALUES = ['engaged', 'new', 'contacted', 'qualified', 'won', 'lost'] as const;
export type LeadStatusValue = (typeof LEAD_STATUS_VALUES)[number];
export const LEAD_STATUS_TEXT: Record<LeadStatusValue | 'none', string> = {
  none: 'Not a lead', engaged: 'Warming up', new: 'New', contacted: 'Contacted', qualified: 'Qualified', won: 'Won', lost: 'Lost',
};

export type AudienceCondition =
  | { kind: 'tags'; op: 'any' | 'all' | 'none'; values: string[] }
  | { kind: 'company'; op: 'equals' | 'contains' | 'is_set' | 'not_set'; value: string }
  | { kind: 'lead_status'; op: 'in' | 'not_in'; values: (LeadStatusValue | 'none')[] }
  | { kind: 'owner'; op: 'is' | 'none' | 'any'; ownerId: string | null }
  | { kind: 'timezone'; op: 'in' | 'not_set'; values: string[] }
  | { kind: 'field'; field: string; op: 'equals' | 'contains' | 'is_set' | 'not_set'; value: string }
  | { kind: 'created'; op: 'within_days' | 'older_than_days' | 'after' | 'before'; value: string };

export interface Audience { conditions: AudienceCondition[] }

export const EVENT_TYPES = ['genuine_click', 'reply', 'became_lead', 'lead_status_changed', 'tag_added', 'form_submitted'] as const;
export type EventType = (typeof EVENT_TYPES)[number];
export const EVENT_TEXT: Record<EventType, string> = {
  genuine_click: 'Genuinely clicks a link',
  reply: 'Replies to an email',
  became_lead: 'Becomes a lead',
  lead_status_changed: 'Lead status changes',
  tag_added: 'Gets a tag',
  form_submitted: 'Submits a website form',
};

export type Trigger =
  | { type: 'segment'; enrollExisting: boolean }
  | { type: 'event'; event: EventType; campaignId: string | null; status: LeadStatusValue | null; tag: string | null }
  | { type: 'manual' };

export type Goal =
  | { kind: 'none' }
  | { kind: 'replied' }
  | { kind: 'lead_status'; statuses: LeadStatusValue[] }
  | { kind: 'has_tag'; tag: string };

export interface TimeWindow { days: number[]; start: string; end: string }

export interface Settings {
  /** Let someone go through again after they finished (event triggers: on a new event; audience: when they match again). */
  reenroll: boolean;
  /** Take people out as soon as they meet the goal. */
  unenrollOnGoal: boolean;
  /** Never enroll contacts with any of these tags. */
  excludeTags: string[];
  /** Never enroll contacts who are currently in one of these workflows. */
  excludeWorkflowIds: string[];
  /** Emails are only sent in this window, in the contact's time zone (business zone if unknown). */
  sendWindow: TimeWindow | null;
  /** At most this many new enrollments per day (UTC). Null = no limit. */
  dailyCap: number | null;
}

export type DelayUnit = 'minutes' | 'hours' | 'days';

export type Condition =
  | { kind: 'clicked'; stepId: string | null }
  | { kind: 'opened'; stepId: string | null }
  | { kind: 'replied' }
  | { kind: 'has_tag'; tag: string }
  | { kind: 'lead_status'; statuses: (LeadStatusValue | 'none')[] }
  | { kind: 'field'; field: string; op: 'equals' | 'contains' | 'is_set'; value: string };

export type Step =
  | { id: string; type: 'delay'; mode: 'duration'; amount: number; unit: DelayUnit }
  | { id: string; type: 'delay'; mode: 'until'; days: number[]; time: string }
  | { id: string; type: 'branch'; condition: Condition; yes: Step[]; no: Step[] }
  | { id: string; type: 'send_email'; name: string; mailboxId: string | null; source: 'custom' | 'template'; templateId: string | null; subject: string; body: string }
  | { id: string; type: 'add_tag'; tag: string }
  | { id: string; type: 'remove_tag'; tag: string }
  | { id: string; type: 'set_lead_status'; status: LeadStatusValue }
  | { id: string; type: 'assign_owner'; mode: 'round_robin' | 'specific'; ownerId: string | null; onlyIfUnassigned: boolean }
  | { id: string; type: 'notify_owner'; message: string }
  | { id: string; type: 'create_task'; title: string; dueInHours: number }
  | { id: string; type: 'enroll_workflow'; workflowId: string | null }
  | { id: string; type: 'goto'; target: string | null }
  | { id: string; type: 'exit' };

export type StepType = Step['type'];
export type BranchStep = Extract<Step, { type: 'branch' }>;
export type SendStep = Extract<Step, { type: 'send_email' }>;

export interface WorkflowDefinition {
  trigger: Trigger;
  audience: Audience;
  goal: Goal;
  settings: Settings;
  steps: Step[];
}

export interface WorkflowMeta { name: string; description: string; folder: string | null }

export const STEP_TEXT: Record<StepType, { label: string; group: 'Timing' | 'Logic' | 'Email' | 'Contact' | 'CRM' | 'Flow' }> = {
  delay: { label: 'Delay', group: 'Timing' },
  branch: { label: 'If/then branch', group: 'Logic' },
  send_email: { label: 'Send email', group: 'Email' },
  add_tag: { label: 'Add tag', group: 'Contact' },
  remove_tag: { label: 'Remove tag', group: 'Contact' },
  set_lead_status: { label: 'Set lead status', group: 'CRM' },
  assign_owner: { label: 'Assign owner', group: 'CRM' },
  notify_owner: { label: 'Notify owner', group: 'CRM' },
  create_task: { label: 'Create task for owner', group: 'CRM' },
  enroll_workflow: { label: 'Enroll in another workflow', group: 'Flow' },
  goto: { label: 'Go to step', group: 'Flow' },
  exit: { label: 'Exit workflow', group: 'Flow' },
};

export const DEFAULT_SETTINGS: Settings = {
  reenroll: false, unenrollOnGoal: true, excludeTags: [], excludeWorkflowIds: [], sendWindow: null, dailyCap: null,
};
export const BUSINESS_HOURS: TimeWindow = { days: [1, 2, 3, 4, 5], start: '09:00', end: '17:00' };

export function emptyDefinition(): WorkflowDefinition {
  return { trigger: { type: 'segment', enrollExisting: true }, audience: { conditions: [] }, goal: { kind: 'replied' }, settings: { ...DEFAULT_SETTINGS }, steps: [] };
}

// ───────────────────────── limits & ids ─────────────────────────

export const LIMITS = {
  steps: 150, depth: 8, subject: 250, body: 10_000, text: 2_000, tag: 60, tags: 30, conditions: 20,
  delayMinutes: 60 * 24 * 365, taskHours: 24 * 90, dailyCap: 100_000, gotoLoops: 25,
} as const;

const STEP_ID = /^[A-Za-z0-9_-]{1,40}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HHMM = /^([01]\d|2[0-3]):([0-5]\d)$/;
const FIELD = /^[A-Za-z0-9_][A-Za-z0-9_ .-]{0,63}$/;
const TZ = /^[A-Za-z][A-Za-z0-9_+\-/]{0,63}$/;

let seq = 0;
/** Short, readable, collision-resistant step id. */
export function newStepId(): string {
  seq = (seq + 1) % 1296;
  return `s${Date.now().toString(36).slice(-5)}${Math.floor(Math.random() * 1296).toString(36).padStart(2, '0')}${seq.toString(36)}`;
}

// ───────────────────────── validation of untrusted JSON ─────────────────────────

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => !!v && typeof v === 'object' && !Array.isArray(v);
const s = (v: unknown, max: number) => (typeof v === 'string' ? v.trim().slice(0, max) : '');
const body = (v: unknown, max: number) => (typeof v === 'string' ? v.replace(/\r\n/g, '\n').slice(0, max) : '');
const uuidOrNull = (v: unknown) => (typeof v === 'string' && UUID.test(v) ? v.toLowerCase() : null);
const intIn = (v: unknown, lo: number, hi: number, def: number) => {
  const n = Math.round(Number(v));
  return Number.isFinite(n) ? Math.min(Math.max(n, lo), hi) : def;
};
const pickOne = <T extends string>(v: unknown, allowed: readonly T[], def: T): T => (allowed.includes(v as T) ? (v as T) : def);
export const normTag = (v: unknown) => s(v, LIMITS.tag).toLowerCase().replace(/\s+/g, '-');
const tagList = (v: unknown) => [...new Set((Array.isArray(v) ? v : []).map(normTag).filter(Boolean))].slice(0, LIMITS.tags);
const days = (v: unknown) => [...new Set((Array.isArray(v) ? v : []).map(Number))].filter((d) => Number.isInteger(d) && d >= 0 && d <= 6).sort();
const statusList = <T extends string>(v: unknown, allowed: readonly T[]) => [...new Set((Array.isArray(v) ? v : []).filter((x): x is T => allowed.includes(x as T)))];
const minutesOf = (hhmm: string) => Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3, 5));

function parseWindow(v: unknown): TimeWindow | null {
  if (!isObj(v)) return null;
  const d = days(v.days);
  const start = typeof v.start === 'string' && HHMM.test(v.start) ? v.start : '';
  const end = typeof v.end === 'string' && HHMM.test(v.end) ? v.end : '';
  if (!d.length || !start || !end || minutesOf(end) <= minutesOf(start)) return null;
  return { days: d, start, end };
}

function parseAudienceCondition(v: unknown): AudienceCondition | null {
  if (!isObj(v)) return null;
  switch (v.kind) {
    case 'tags': return { kind: 'tags', op: pickOne(v.op, ['any', 'all', 'none'] as const, 'any'), values: tagList(v.values) };
    case 'company': return { kind: 'company', op: pickOne(v.op, ['equals', 'contains', 'is_set', 'not_set'] as const, 'contains'), value: s(v.value, 120) };
    case 'lead_status': return { kind: 'lead_status', op: pickOne(v.op, ['in', 'not_in'] as const, 'in'), values: statusList(v.values, [...LEAD_STATUS_VALUES, 'none'] as const) };
    case 'owner': return { kind: 'owner', op: pickOne(v.op, ['is', 'none', 'any'] as const, 'any'), ownerId: uuidOrNull(v.ownerId) };
    case 'timezone': return { kind: 'timezone', op: pickOne(v.op, ['in', 'not_set'] as const, 'in'), values: [...new Set((Array.isArray(v.values) ? v.values : []).map((x) => s(x, 64)).filter((x) => TZ.test(x)))].slice(0, 30) };
    case 'field': {
      const field = s(v.field, 64);
      return { kind: 'field', field: FIELD.test(field) ? field : '', op: pickOne(v.op, ['equals', 'contains', 'is_set', 'not_set'] as const, 'equals'), value: s(v.value, 200) };
    }
    case 'created': {
      const op = pickOne(v.op, ['within_days', 'older_than_days', 'after', 'before'] as const, 'within_days');
      const raw = s(v.value, 40);
      const value = op === 'within_days' || op === 'older_than_days'
        ? String(intIn(raw, 1, 3650, 30))
        : /^\d{4}-\d{2}-\d{2}$/.test(raw) && !Number.isNaN(Date.parse(raw)) ? raw : '';
      return { kind: 'created', op, value };
    }
    default: return null;
  }
}

export function parseAudience(v: unknown): Audience {
  const list = isObj(v) && Array.isArray(v.conditions) ? v.conditions : [];
  return { conditions: list.map(parseAudienceCondition).filter((c): c is AudienceCondition => c !== null).slice(0, LIMITS.conditions) };
}

export function parseTrigger(v: unknown): Trigger {
  if (!isObj(v)) return { type: 'manual' };
  if (v.type === 'segment') return { type: 'segment', enrollExisting: v.enrollExisting !== false };
  if (v.type === 'event') {
    return {
      type: 'event', event: pickOne(v.event, EVENT_TYPES, 'genuine_click'), campaignId: uuidOrNull(v.campaignId),
      status: LEAD_STATUS_VALUES.includes(v.status as LeadStatusValue) ? (v.status as LeadStatusValue) : null,
      tag: normTag(v.tag) || null,
    };
  }
  return { type: 'manual' };
}

export function parseGoal(v: unknown): Goal {
  if (!isObj(v)) return { kind: 'none' };
  switch (v.kind) {
    case 'replied': return { kind: 'replied' };
    case 'lead_status': return { kind: 'lead_status', statuses: statusList(v.statuses, LEAD_STATUS_VALUES) };
    case 'has_tag': return { kind: 'has_tag', tag: normTag(v.tag) };
    default: return { kind: 'none' };
  }
}

export function parseSettings(v: unknown): Settings {
  const o = isObj(v) ? v : {};
  return {
    reenroll: o.reenroll === true,
    unenrollOnGoal: o.unenrollOnGoal !== false,
    excludeTags: tagList(o.excludeTags),
    excludeWorkflowIds: [...new Set((Array.isArray(o.excludeWorkflowIds) ? o.excludeWorkflowIds : []).map(uuidOrNull).filter((x): x is string => !!x))].slice(0, 50),
    sendWindow: parseWindow(o.sendWindow),
    dailyCap: o.dailyCap === null || o.dailyCap === undefined || o.dailyCap === '' ? null : intIn(o.dailyCap, 1, LIMITS.dailyCap, 100),
  };
}

function parseCondition(v: unknown): Condition {
  const o = isObj(v) ? v : {};
  const stepId = typeof o.stepId === 'string' && STEP_ID.test(o.stepId) ? o.stepId : null;
  switch (o.kind) {
    case 'opened': return { kind: 'opened', stepId };
    case 'replied': return { kind: 'replied' };
    case 'has_tag': return { kind: 'has_tag', tag: normTag(o.tag) };
    case 'lead_status': return { kind: 'lead_status', statuses: statusList(o.statuses, [...LEAD_STATUS_VALUES, 'none'] as const) };
    case 'field': {
      const field = s(o.field, 64);
      return { kind: 'field', field: FIELD.test(field) ? field : '', op: pickOne(o.op, ['equals', 'contains', 'is_set'] as const, 'equals'), value: s(o.value, 200) };
    }
    default: return { kind: 'clicked', stepId };
  }
}

interface ParseState { ids: Set<string>; count: number; problems: string[] }

function parseStep(v: unknown, depth: number, st: ParseState): Step | null {
  if (!isObj(v) || st.count >= LIMITS.steps) return null;
  let id = typeof v.id === 'string' && STEP_ID.test(v.id) ? v.id : newStepId();
  if (st.ids.has(id)) { st.problems.push(`Duplicate step id ${id} was renamed`); id = newStepId(); }
  st.ids.add(id);
  st.count++;
  switch (v.type) {
    case 'delay':
      return v.mode === 'until'
        ? { id, type: 'delay', mode: 'until', days: days(v.days), time: typeof v.time === 'string' && HHMM.test(v.time) ? v.time : '09:00' }
        : { id, type: 'delay', mode: 'duration', amount: intIn(v.amount, 1, 100_000, 1), unit: pickOne(v.unit, ['minutes', 'hours', 'days'] as const, 'days') };
    case 'branch': {
      if (depth >= LIMITS.depth) { st.problems.push('If/then branches are nested too deeply'); return null; }
      return { id, type: 'branch', condition: parseCondition(v.condition), yes: parseSteps(v.yes, depth + 1, st), no: parseSteps(v.no, depth + 1, st) };
    }
    case 'send_email': {
      const source = v.source === 'template' ? 'template' : 'custom';
      return {
        id, type: 'send_email', name: s(v.name, 80), mailboxId: uuidOrNull(v.mailboxId), source,
        templateId: uuidOrNull(v.templateId), subject: s(v.subject, LIMITS.subject), body: body(v.body, LIMITS.body),
      };
    }
    case 'add_tag': return { id, type: 'add_tag', tag: normTag(v.tag) };
    case 'remove_tag': return { id, type: 'remove_tag', tag: normTag(v.tag) };
    case 'set_lead_status': return { id, type: 'set_lead_status', status: pickOne(v.status, LEAD_STATUS_VALUES, 'contacted') };
    case 'assign_owner': return { id, type: 'assign_owner', mode: v.mode === 'specific' ? 'specific' : 'round_robin', ownerId: uuidOrNull(v.ownerId), onlyIfUnassigned: v.onlyIfUnassigned !== false };
    case 'notify_owner': return { id, type: 'notify_owner', message: body(v.message, LIMITS.text) };
    case 'create_task': return { id, type: 'create_task', title: s(v.title, 300), dueInHours: intIn(v.dueInHours, 1, LIMITS.taskHours, 24) };
    case 'enroll_workflow': return { id, type: 'enroll_workflow', workflowId: uuidOrNull(v.workflowId) };
    case 'goto': return { id, type: 'goto', target: typeof v.target === 'string' && STEP_ID.test(v.target) ? v.target : null };
    case 'exit': return { id, type: 'exit' };
    default:
      st.count--;
      st.problems.push('An unknown step type was dropped');
      return null;
  }
}

function parseSteps(v: unknown, depth: number, st: ParseState): Step[] {
  return (Array.isArray(v) ? v : []).map((x) => parseStep(x, depth, st)).filter((x): x is Step => x !== null);
}

export function parseSteps0(v: unknown): { steps: Step[]; problems: string[] } {
  const st: ParseState = { ids: new Set(), count: 0, problems: [] };
  const steps = parseSteps(v, 0, st);
  if (st.count >= LIMITS.steps) st.problems.push(`A workflow can have at most ${LIMITS.steps} steps`);
  return { steps, problems: st.problems };
}

/** Normalises an untrusted definition (from the builder or the database). Never throws. */
export function parseDefinition(v: unknown): { def: WorkflowDefinition; problems: string[] } {
  const o = isObj(v) ? v : {};
  const { steps, problems } = parseSteps0(o.steps);
  return {
    def: { trigger: parseTrigger(o.trigger), audience: parseAudience(o.audience), goal: parseGoal(o.goal), settings: parseSettings(o.settings), steps },
    problems,
  };
}

export function parseMeta(v: unknown): WorkflowMeta {
  const o = isObj(v) ? v : {};
  return { name: s(o.name, 120) || 'Untitled workflow', description: s(o.description, 1000), folder: s(o.folder, 60) || null };
}

// ───────────────────────── navigation ─────────────────────────

export type ParentRef = { branchId: string; path: 'yes' | 'no' } | null;

export interface StepPos { step: Step; parent: ParentRef; index: number; depth: number; seq: Step[] }

/** id -> position, for every step at every depth. */
export function indexSteps(steps: Step[]): Map<string, StepPos> {
  const map = new Map<string, StepPos>();
  const walk = (seq: Step[], parent: ParentRef, depth: number) => {
    seq.forEach((step, index) => {
      map.set(step.id, { step, parent, index, depth, seq });
      if (step.type === 'branch') {
        walk(step.yes, { branchId: step.id, path: 'yes' }, depth + 1);
        walk(step.no, { branchId: step.id, path: 'no' }, depth + 1);
      }
    });
  };
  walk(steps, null, 0);
  return map;
}

/** Every step in canvas order (depth first, yes before no). */
export function flattenSteps(steps: Step[]): Step[] {
  const out: Step[] = [];
  const walk = (seq: Step[]) => seq.forEach((st) => { out.push(st); if (st.type === 'branch') { walk(st.yes); walk(st.no); } });
  walk(steps);
  return out;
}

/** The step that follows `id` once it is done (paths merge back after their if/then). Null = the end. */
export function nextAfter(idx: Map<string, StepPos>, id: string): string | null {
  let pos = idx.get(id);
  while (pos) {
    const sib = pos.seq[pos.index + 1];
    if (sib) return sib.id;
    if (!pos.parent) return null;
    pos = idx.get(pos.parent.branchId);
  }
  return null;
}

/** First step of a branch path, or what follows the if/then when the path is empty. */
export function enterPath(idx: Map<string, StepPos>, branch: BranchStep, path: 'yes' | 'no'): string | null {
  const first = branch[path][0];
  return first ? first.id : nextAfter(idx, branch.id);
}

// ───────────────────────── immutable editing (builder) ─────────────────────────

function mapSeq(steps: Step[], parent: ParentRef, fn: (seq: Step[]) => Step[]): Step[] {
  if (!parent) return fn(steps);
  return steps.map((st) => {
    if (st.type !== 'branch') return st;
    if (st.id === parent.branchId) return { ...st, [parent.path]: fn(st[parent.path]) } as Step;
    return { ...st, yes: mapSeq(st.yes, parent, fn), no: mapSeq(st.no, parent, fn) } as Step;
  });
}

export function insertStep(steps: Step[], parent: ParentRef, index: number, step: Step): Step[] {
  return mapSeq(steps, parent, (seq) => [...seq.slice(0, index), step, ...seq.slice(index)]);
}

export function updateStep(steps: Step[], id: string, patch: Partial<Step>): Step[] {
  return steps.map((st) => {
    if (st.id === id) return { ...st, ...patch, id: st.id, type: (patch.type ?? st.type) } as Step;
    if (st.type === 'branch') return { ...st, yes: updateStep(st.yes, id, patch), no: updateStep(st.no, id, patch) };
    return st;
  });
}

export function replaceStep(steps: Step[], id: string, next: Step): Step[] {
  return steps.map((st) => {
    if (st.id === id) return next;
    if (st.type === 'branch') return { ...st, yes: replaceStep(st.yes, id, next), no: replaceStep(st.no, id, next) };
    return st;
  });
}

export function removeStep(steps: Step[], id: string): Step[] {
  return steps.filter((st) => st.id !== id).map((st) => (st.type === 'branch' ? { ...st, yes: removeStep(st.yes, id), no: removeStep(st.no, id) } : st));
}

export function moveStep(steps: Step[], id: string, dir: -1 | 1): Step[] {
  const pos = indexSteps(steps).get(id);
  if (!pos) return steps;
  const to = pos.index + dir;
  if (to < 0 || to >= pos.seq.length) return steps;
  return mapSeq(steps, pos.parent, (seq) => {
    const copy = [...seq];
    [copy[pos.index], copy[to]] = [copy[to]!, copy[pos.index]!];
    return copy;
  });
}

/** Deep copy with fresh ids (references inside the copy are remapped). */
export function cloneWithNewIds(steps: Step[]): Step[] {
  const map = new Map<string, string>();
  for (const st of flattenSteps(steps)) map.set(st.id, newStepId());
  const remap = (seq: Step[]): Step[] => seq.map((st) => {
    const id = map.get(st.id)!;
    if (st.type === 'branch') {
      const c = st.condition;
      const condition = (c.kind === 'clicked' || c.kind === 'opened') && c.stepId ? { ...c, stepId: map.get(c.stepId) ?? c.stepId } : c;
      return { ...st, id, condition, yes: remap(st.yes), no: remap(st.no) };
    }
    if (st.type === 'goto') return { ...st, id, target: st.target ? map.get(st.target) ?? st.target : null };
    return { ...st, id };
  });
  return remap(steps);
}

export function defaultStep(type: StepType, opts: { mailboxId?: string | null } = {}): Step {
  const id = newStepId();
  switch (type) {
    case 'delay': return { id, type, mode: 'duration', amount: 2, unit: 'days' };
    case 'branch': return { id, type, condition: { kind: 'clicked', stepId: null }, yes: [], no: [] };
    case 'send_email': return { id, type, name: '', mailboxId: opts.mailboxId ?? null, source: 'custom', templateId: null, subject: '', body: 'Hi {{first_name|there}},\n\n\n\nBest,\n{{sender_name}}' };
    case 'add_tag': return { id, type, tag: '' };
    case 'remove_tag': return { id, type, tag: '' };
    case 'set_lead_status': return { id, type, status: 'contacted' };
    case 'assign_owner': return { id, type, mode: 'round_robin', ownerId: null, onlyIfUnassigned: true };
    case 'notify_owner': return { id, type, message: '{{name}} ({{email}}) needs your attention.' };
    case 'create_task': return { id, type, title: 'Call {{first_name|them}}', dueInHours: 24 };
    case 'enroll_workflow': return { id, type, workflowId: null };
    case 'goto': return { id, type, target: null };
    case 'exit': return { id, type };
  }
}

// ───────────────────────── human-readable summaries ─────────────────────────

const DAY = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
export const dayList = (d: number[]) =>
  d.length === 7 ? 'every day' : d.join(',') === '1,2,3,4,5' ? 'Mon–Fri' : d.map((x) => DAY[x]).join(', ');

export function delayText(st: Extract<Step, { type: 'delay' }>): string {
  if (st.mode === 'until') return `Wait until ${dayList(st.days) || 'a chosen day'} at ${st.time} (contact's time zone)`;
  const unit = st.amount === 1 ? st.unit.replace(/s$/, '') : st.unit;
  return `Wait ${st.amount} ${unit}`;
}

export function conditionText(c: Condition, names: Map<string, string> = new Map()): string {
  const which = (id: string | null) => (id ? `"${names.get(id) ?? 'an email'}"` : 'any email in this workflow');
  switch (c.kind) {
    case 'clicked': return `Genuinely clicked ${which(c.stepId)}`;
    case 'opened': return `Opened ${which(c.stepId)} (person, not a pre-load)`;
    case 'replied': return 'Replied since enrolling';
    case 'has_tag': return `Has tag "${c.tag || '…'}"`;
    case 'lead_status': return `Lead status is ${c.statuses.map((x) => LEAD_STATUS_TEXT[x]).join(' or ') || '…'}`;
    case 'field': return `Field "${c.field || '…'}" ${c.op === 'is_set' ? 'is set' : `${c.op.replace('_', ' ')} "${c.value}"`}`;
  }
}

export function audienceText(a: Audience, owners: Map<string, string> = new Map()): string {
  if (!a.conditions.length) return 'All active contacts';
  return a.conditions.map((c) => {
    switch (c.kind) {
      case 'tags': return `${c.op === 'none' ? 'no tag' : c.op === 'all' ? 'all tags' : 'tag'} ${c.values.join(c.op === 'all' ? ' + ' : ' / ') || '…'}`;
      case 'company': return c.op === 'is_set' ? 'company set' : c.op === 'not_set' ? 'no company' : `company ${c.op} "${c.value}"`;
      case 'lead_status': return `${c.op === 'not_in' ? 'lead status not' : 'lead status'} ${c.values.map((x) => LEAD_STATUS_TEXT[x]).join('/') || '…'}`;
      case 'owner': return c.op === 'none' ? 'no owner' : c.op === 'any' ? 'has an owner' : `owner ${owners.get(c.ownerId ?? '') ?? '…'}`;
      case 'timezone': return c.op === 'not_set' ? 'no time zone' : `time zone ${c.values.join('/') || '…'}`;
      case 'field': return `${c.field || 'field'} ${c.op.replace('_', ' ')}${c.op === 'equals' || c.op === 'contains' ? ` "${c.value}"` : ''}`;
      case 'created': return c.op === 'within_days' ? `added in last ${c.value} days` : c.op === 'older_than_days' ? `added over ${c.value} days ago` : `added ${c.op} ${c.value}`;
    }
  }).join(' · ');
}

export function triggerText(t: Trigger, campaigns: Map<string, string> = new Map()): string {
  switch (t.type) {
    case 'segment': return t.enrollExisting ? 'Contacts in the audience (now and as they join)' : 'Contacts who join the audience from now on';
    case 'manual': return 'Enrolled by hand';
    case 'event': {
      let x = EVENT_TEXT[t.event];
      if (t.event === 'genuine_click' && t.campaignId) x += ` in "${campaigns.get(t.campaignId) ?? 'a campaign'}"`;
      if (t.event === 'lead_status_changed' && t.status) x = `Lead status changes to ${LEAD_STATUS_TEXT[t.status]}`;
      if (t.event === 'tag_added' && t.tag) x = `Gets the tag "${t.tag}"`;
      return x;
    }
  }
}

export function goalText(g: Goal): string {
  switch (g.kind) {
    case 'none': return 'No goal';
    case 'replied': return 'Replies';
    case 'lead_status': return `Lead becomes ${g.statuses.map((x) => LEAD_STATUS_TEXT[x]).join(' or ') || '…'}`;
    case 'has_tag': return `Gets the tag "${g.tag || '…'}"`;
  }
}

/** Display title of a step (send steps use their name or subject). */
export function stepTitle(st: Step): string {
  if (st.type === 'send_email') return st.name || st.subject || 'Email';
  return STEP_TEXT[st.type].label;
}

// ───────────────────────── review checklist ─────────────────────────

export interface ReviewContext {
  mailboxes: { id: string; status: string }[];
  templates: { id: string }[];
  owners: { id: string; active: boolean }[];
  workflows: { id: string; status: string }[];
  selfId: string | null;
}
export interface ReviewIssue { level: 'error' | 'warning'; message: string; stepId: string | null; area: 'trigger' | 'audience' | 'goal' | 'settings' | 'steps' }

/** Problems shown before "Turn on". Errors block activation; warnings do not. */
export function reviewWorkflow(def: WorkflowDefinition, ctx: ReviewContext): ReviewIssue[] {
  const out: ReviewIssue[] = [];
  const err = (area: ReviewIssue['area'], message: string, stepId: string | null = null) => out.push({ level: 'error', message, stepId, area });
  const warn = (area: ReviewIssue['area'], message: string, stepId: string | null = null) => out.push({ level: 'warning', message, stepId, area });
  const t = def.trigger;
  if (t.type === 'event' && t.event === 'tag_added' && !t.tag) err('trigger', 'Choose which tag starts the workflow.');
  if (t.type === 'segment' && def.audience.conditions.length === 0) warn('audience', 'No audience filter: every active contact in this business will be enrolled.');
  for (const c of def.audience.conditions) {
    if ((c.kind === 'tags' || c.kind === 'lead_status') && c.values.length === 0) err('audience', 'An audience condition has no values.');
    if (c.kind === 'timezone' && c.op === 'in' && c.values.length === 0) err('audience', 'The time-zone condition has no zones.');
    if (c.kind === 'field' && !c.field) err('audience', 'A custom-field condition has no field name.');
    if ((c.kind === 'company' || c.kind === 'field') && (c.op === 'equals' || c.op === 'contains') && !c.value) err('audience', 'A text condition has no value.');
    if (c.kind === 'owner' && c.op === 'is' && !c.ownerId) err('audience', 'Choose the owner in the audience filter.');
    if (c.kind === 'created' && !c.value) err('audience', 'The "added" date condition needs a date.');
  }
  if (def.goal.kind === 'lead_status' && def.goal.statuses.length === 0) err('goal', 'Choose at least one lead status for the goal.');
  if (def.goal.kind === 'has_tag' && !def.goal.tag) err('goal', 'Choose the goal tag.');
  if (ctx.selfId && def.settings.excludeWorkflowIds.includes(ctx.selfId)) warn('settings', 'The workflow excludes itself; that setting is ignored.');
  if (def.steps.length === 0) err('steps', 'Add at least one step.');

  const idx = indexSteps(def.steps);
  const activeMailbox = new Set(ctx.mailboxes.filter((m) => m.status === 'active').map((m) => m.id));
  const anyMailbox = new Set(ctx.mailboxes.map((m) => m.id));
  const templates = new Set(ctx.templates.map((x) => x.id));
  const owners = new Map(ctx.owners.map((o) => [o.id, o.active] as const));
  const sendIds = new Set(flattenSteps(def.steps).filter((x) => x.type === 'send_email').map((x) => x.id));
  let emails = 0;
  const walk = (seq: Step[]) => {
    seq.forEach((st, i) => {
      const label = stepTitle(st);
      if ((st.type === 'exit' || st.type === 'goto') && i < seq.length - 1) warn('steps', `Steps after "${label}" can never run.`, seq[i + 1]!.id);
      switch (st.type) {
        case 'send_email':
          emails++;
          if (!st.mailboxId || !anyMailbox.has(st.mailboxId)) err('steps', `"${label}": choose the mailbox it is sent from.`, st.id);
          else if (!activeMailbox.has(st.mailboxId)) warn('steps', `"${label}": the mailbox is paused, so these emails wait until it is resumed.`, st.id);
          if (st.source === 'template') {
            if (!st.templateId || !templates.has(st.templateId)) err('steps', `"${label}": choose a template.`, st.id);
          } else {
            if (!st.subject.trim()) err('steps', `"${label}": add a subject line.`, st.id);
            if (st.body.replace(/\{\{[^}]*\}\}/g, '').trim().length < 10) err('steps', `"${label}": write the email body.`, st.id);
          }
          break;
        case 'branch':
          if (st.yes.length === 0 && st.no.length === 0) err('steps', 'An if/then branch has nothing on either path.', st.id);
          else if (st.yes.length === 0 || st.no.length === 0) warn('steps', `The ${st.yes.length === 0 ? '"yes"' : '"no"'} path of "${conditionText(st.condition)}" is empty: those contacts go straight to the next step.`, st.id);
          if ((st.condition.kind === 'clicked' || st.condition.kind === 'opened') && st.condition.stepId && !sendIds.has(st.condition.stepId)) err('steps', 'An if/then checks an email step that no longer exists.', st.id);
          if (st.condition.kind === 'has_tag' && !st.condition.tag) err('steps', 'An if/then has no tag to check.', st.id);
          if (st.condition.kind === 'lead_status' && st.condition.statuses.length === 0) err('steps', 'An if/then has no lead status to check.', st.id);
          if (st.condition.kind === 'field' && !st.condition.field) err('steps', 'An if/then has no field name.', st.id);
          walk(st.yes);
          walk(st.no);
          break;
        case 'delay':
          if (st.mode === 'until' && st.days.length === 0) err('steps', 'A "wait until" delay has no weekdays.', st.id);
          break;
        case 'add_tag': case 'remove_tag':
          if (!st.tag) err('steps', `"${label}" has no tag.`, st.id);
          break;
        case 'assign_owner':
          if (st.mode === 'specific' && (!st.ownerId || !owners.has(st.ownerId))) err('steps', 'Choose who leads are assigned to.', st.id);
          else if (st.mode === 'specific' && owners.get(st.ownerId!) === false) warn('steps', 'The chosen owner is inactive, so nobody will be assigned.', st.id);
          if (st.mode === 'round_robin' && ![...owners.values()].some(Boolean)) warn('steps', 'There are no active lead owners, so round robin cannot assign anyone.', st.id);
          break;
        case 'notify_owner':
          if (!st.message.trim()) err('steps', 'The owner notification has no message.', st.id);
          break;
        case 'create_task':
          if (!st.title.trim()) err('steps', 'The task has no title.', st.id);
          break;
        case 'enroll_workflow':
          if (!st.workflowId) err('steps', 'Choose the workflow to enroll people in.', st.id);
          else if (st.workflowId === ctx.selfId) err('steps', 'A workflow cannot enroll people in itself; use "Go to" instead.', st.id);
          else {
            const w = ctx.workflows.find((x) => x.id === st.workflowId);
            if (!w || w.status === 'archived') err('steps', 'The workflow to enroll people in no longer exists.', st.id);
            else if (w.status !== 'active') warn('steps', 'The workflow to enroll people in is not turned on yet.', st.id);
          }
          break;
        case 'goto':
          if (!st.target || !idx.has(st.target)) err('steps', 'A "Go to" step has no destination.', st.id);
          else if (st.target === st.id) err('steps', 'A "Go to" step cannot go to itself.', st.id);
          break;
      }
    });
  };
  walk(def.steps);
  if (emails > 0 && def.goal.kind === 'none') warn('goal', 'No goal set: people keep getting emails even after they reply. Consider "Replies" as the goal.');
  if (emails > 0 && !def.settings.sendWindow) warn('settings', 'Emails can go out at any hour. Consider sending only on business days and hours.');
  return out;
}

// ───────────────────────── templates gallery ─────────────────────────

export interface WorkflowTemplate {
  key: string;
  name: string;
  description: string;
  folder: string | null;
  category: 'Nurture' | 'Sales' | 'Engagement' | 'Events';
  build(): WorkflowDefinition;
}

const email = (name: string, subject: string, text: string): Step => ({ id: newStepId(), type: 'send_email', name, mailboxId: null, source: 'custom', templateId: null, subject, body: text });
const wait = (amount: number, unit: DelayUnit = 'days'): Step => ({ id: newStepId(), type: 'delay', mode: 'duration', amount, unit });
const branch = (condition: Condition, yes: Step[], no: Step[]): Step => ({ id: newStepId(), type: 'branch', condition, yes, no });
const rr = (): Step => ({ id: newStepId(), type: 'assign_owner', mode: 'round_robin', ownerId: null, onlyIfUnassigned: true });
const notify = (message: string): Step => ({ id: newStepId(), type: 'notify_owner', message });
const task = (title: string, dueInHours: number): Step => ({ id: newStepId(), type: 'create_task', title, dueInHours });
const tag = (t: string): Step => ({ id: newStepId(), type: 'add_tag', tag: t });
const untag = (t: string): Step => ({ id: newStepId(), type: 'remove_tag', tag: t });
const status = (st: LeadStatusValue): Step => ({ id: newStepId(), type: 'set_lead_status', status: st });
const exit = (): Step => ({ id: newStepId(), type: 'exit' });
const nurtureSettings = (extra: Partial<Settings> = {}): Settings => ({ ...DEFAULT_SETTINGS, sendWindow: { ...BUSINESS_HOURS }, dailyCap: 200, ...extra });

export const WORKFLOW_TEMPLATES: readonly WorkflowTemplate[] = [
  {
    key: 'pharmacy_nurture', name: 'Pharmacy nurture series', folder: 'Pharmacy', category: 'Nurture',
    description: 'Contacts tagged "pharmacy" get a three-email series written for pharmacies. A genuine click hands them to an owner; replies end the series.',
    build() {
      const intro = email('Pharmacy intro', 'Helping {{company|your pharmacy}} save time on stock and compliance',
        'Hi {{first_name|there}},\n\nPharmacies like {{company|yours}} tell us the same three things eat their week: stock checks, supplier chasing and compliance paperwork.\n\nWe put together a short guide on how other independent pharmacies cut that time in half:\nhttps://example.com/pharmacy-guide\n\nWorth a look?\n\nBest,\n{{sender_name}}');
      return {
        trigger: { type: 'segment', enrollExisting: true },
        audience: { conditions: [{ kind: 'tags', op: 'any', values: ['pharmacy'] }] },
        goal: { kind: 'replied' },
        settings: nurtureSettings({ excludeTags: ['customer', 'do-not-nurture'] }),
        steps: [
          intro,
          wait(3),
          branch({ kind: 'clicked', stepId: intro.id },
            [rr(), notify('{{name}} at {{company}} genuinely clicked the pharmacy guide. Give them a call while it is fresh.'), task('Call {{first_name|them}} about the pharmacy guide', 24)],
            [email('Pharmacy case study', 'How one pharmacy saved 6 hours a week',
              'Hi {{first_name|there}},\n\nA quick example: a three-branch pharmacy group moved their stock and supplier checks into one place and got six hours a week back.\n\nThe full story is here: https://example.com/pharmacy-case-study\n\nBest,\n{{sender_name}}'),
            wait(4),
            email('Pharmacy last note', 'Should I close the loop?',
              'Hi {{first_name|there}},\n\nI do not want to fill your inbox. If saving time on stock and compliance is not a priority right now, just let me know and I will stop here.\n\nBest,\n{{sender_name}}')]),
        ],
      };
    },
  },
  {
    key: 'global_nurture', name: 'Global newsletter nurture', folder: 'Global', category: 'Nurture',
    description: 'Everyone not in a specialist segment (here: not tagged "pharmacy") gets a monthly-style value email series. Engaged readers are tagged for sales.',
    build() {
      const first = email('Global update #1', 'Three ideas worth stealing this month',
        'Hi {{first_name|there}},\n\nHere are three short ideas other teams are using right now:\n\n1. https://example.com/idea-1\n2. https://example.com/idea-2\n3. https://example.com/idea-3\n\nBest,\n{{sender_name}}');
      return {
        trigger: { type: 'segment', enrollExisting: true },
        audience: { conditions: [{ kind: 'tags', op: 'none', values: ['pharmacy'] }] },
        goal: { kind: 'lead_status', statuses: ['qualified', 'won'] },
        settings: nurtureSettings({ excludeTags: ['do-not-nurture'] }),
        steps: [
          first,
          wait(14),
          branch({ kind: 'clicked', stepId: first.id }, [tag('engaged-reader')], []),
          email('Global update #2', 'What we learned from 100 customer calls',
            'Hi {{first_name|there}},\n\nWe spoke to 100 customers this quarter. The short version is here: https://example.com/learnings\n\nBest,\n{{sender_name}}'),
          wait(14),
          email('Global update #3', 'A quick question, {{first_name|there}}',
            'Hi {{first_name|there}},\n\nIs there a topic you would like us to cover next? Just hit reply.\n\nBest,\n{{sender_name}}'),
        ],
      };
    },
  },
  {
    key: 'reengage_cold', name: 'Re-engage cold contacts', folder: null, category: 'Engagement',
    description: 'Contacts added more than 60 days ago who never became a lead get one "still interested?" email. Clickers are re-tagged; the rest are tagged cold so you can stop emailing them.',
    build() {
      const ask = email('Still interested?', 'Still interested, {{first_name|there}}?',
        'Hi {{first_name|there}},\n\nIt has been a while. If you would still like to hear from us, click here and we will keep you posted: https://example.com/stay\n\nIf not, no hard feelings.\n\nBest,\n{{sender_name}}');
      return {
        trigger: { type: 'segment', enrollExisting: true },
        audience: { conditions: [{ kind: 'lead_status', op: 'in', values: ['none', 'engaged'] }, { kind: 'created', op: 'older_than_days', value: '60' }] },
        goal: { kind: 'none' },
        settings: nurtureSettings({ excludeTags: ['cold-no-response'] }),
        steps: [ask, wait(5), branch({ kind: 'clicked', stepId: ask.id }, [untag('cold'), tag('re-engaged')], [tag('cold-no-response'), exit()])],
      };
    },
  },
  {
    key: 'hot_lead_fast_track', name: 'Hot-lead fast track', folder: 'Sales', category: 'Sales',
    description: 'The moment someone genuinely clicks (bots never count), assign an owner, email them the details and create a call task due in 2 hours.',
    build() {
      return {
        trigger: { type: 'event', event: 'genuine_click', campaignId: null, status: null, tag: null },
        audience: { conditions: [] },
        goal: { kind: 'none' },
        settings: { ...DEFAULT_SETTINGS, reenroll: false },
        steps: [rr(), notify('{{name}} ({{email}}) at {{company}} just genuinely clicked. Call them while they are looking.'), task('Call {{first_name|them}} – hot click', 2), tag('hot-click')],
      };
    },
  },
  {
    key: 'reply_handling', name: 'Reply handling', folder: 'Sales', category: 'Sales',
    description: 'When someone replies: tag them, make sure they have an owner, alert the owner and create a "reply within 4 hours" task.',
    build() {
      return {
        trigger: { type: 'event', event: 'reply', campaignId: null, status: null, tag: null },
        audience: { conditions: [] },
        goal: { kind: 'none' },
        settings: { ...DEFAULT_SETTINGS, reenroll: true },
        steps: [tag('replied'), rr(), notify('{{name}} at {{company}} replied. Every automatic email to them has stopped.'), task('Reply to {{first_name|them}}', 4), status('contacted')],
      };
    },
  },
  {
    key: 'post_event_followup', name: 'Post-event follow-up', folder: 'Events', category: 'Events',
    description: 'Tag attendees "attended-event": they get a thank-you with the slides, then either a call task (if they click) or one reminder.',
    build() {
      const thanks = email('Thanks for coming', 'Thanks for coming, {{first_name|there}} – slides inside',
        'Hi {{first_name|there}},\n\nThanks for joining us. Here are the slides and recording: https://example.com/event-slides\n\nIf you want to talk about any of it, just reply.\n\nBest,\n{{sender_name}}');
      return {
        trigger: { type: 'event', event: 'tag_added', campaignId: null, status: null, tag: 'attended-event' },
        audience: { conditions: [] },
        goal: { kind: 'replied' },
        settings: nurtureSettings(),
        steps: [
          wait(2, 'hours'), thanks, wait(3),
          branch({ kind: 'clicked', stepId: thanks.id },
            [rr(), task('Follow up with {{first_name|them}} after the event', 24)],
            [email('Event reminder', 'In case you missed the slides', 'Hi {{first_name|there}},\n\nJust making sure the slides reached you: https://example.com/event-slides\n\nBest,\n{{sender_name}}')]),
        ],
      };
    },
  },
  {
    key: 'inbound_welcome', name: 'Website enquiry welcome', folder: 'Sales', category: 'Sales',
    description: 'Someone fills in a website form: they get a personal welcome email straight away and their owner gets a task to call within the hour.',
    build() {
      return {
        trigger: { type: 'event', event: 'form_submitted', campaignId: null, status: null, tag: null },
        audience: { conditions: [] },
        goal: { kind: 'none' },
        settings: { ...DEFAULT_SETTINGS, reenroll: true },
        steps: [
          email('Welcome', 'Thanks for getting in touch, {{first_name|there}}', 'Hi {{first_name|there}},\n\nThanks for your message. I will get back to you personally very shortly.\n\nBest,\n{{sender_name}}'),
          rr(), task('Call {{first_name|them}} about their enquiry', 1),
        ],
      };
    },
  },
];
