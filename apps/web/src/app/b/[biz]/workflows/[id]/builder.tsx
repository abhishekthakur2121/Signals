'use client';

import {
  audienceText, BUSINESS_HOURS, cloneWithNewIds, conditionText, dayList, defaultStep, delayText, EVENT_TEXT, EVENT_TYPES, flattenSteps,
  goalText, indexSteps, insertStep, LEAD_STATUS_TEXT, LEAD_STATUS_VALUES, moveStep, removeStep, replaceStep, reviewWorkflow, STEP_TEXT,
  stepTitle, triggerText,
  type AudienceCondition, type Condition, type Goal, type ParentRef, type ReviewIssue, type Step, type StepType, type Trigger,
  type WorkflowDefinition, type WorkflowMeta,
} from '@signal/db/workflow-graph';
import { useRouter } from 'next/navigation';
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Icon, type IconName } from '@/components/ui';
import { audienceCountAction, autosaveWorkflowAction, turnOnWorkflowAction, type CountResult } from '../custom-actions';

/**
 * Visual workflow builder. A vertical canvas (trigger on top, steps joined by connectors, "+" to insert
 * between steps, if/then branches side by side) and a side panel that edits the selected item (a bottom
 * sheet on phones). Edits autosave; the last 50 changes can be undone (Ctrl/Cmd+Z).
 */

interface StepStat { entered: number; done: number; waiting: number; skipped: number; yes: number; no: number; queued: number; sent: number; genuine_clicks: number; replies: number }

export interface BuilderProps {
  biz: string;
  workflowId: string;
  canEdit: boolean;
  status: 'draft' | 'active' | 'paused' | 'archived';
  hasPending: boolean;
  meta: WorkflowMeta;
  def: WorkflowDefinition;
  mailboxes: { id: string; address: string; name: string; status: string }[];
  templates: { id: string; name: string; subject: string }[];
  owners: { id: string; name: string; active: boolean }[];
  workflows: { id: string; name: string; status: string }[];
  campaigns: { id: string; name: string }[];
  tags: string[];
  fields: string[];
  timezones: string[];
  audienceCount: number;
  stepStats: Record<string, StepStat>;
}

type Sel = { kind: 'trigger' } | { kind: 'goal' } | { kind: 'step'; id: string } | null;
type SaveState = 'saved' | 'dirty' | 'saving' | 'error';

const STEP_ICON: Record<StepType, IconName> = {
  delay: 'history', branch: 'flow', send_email: 'campaign', add_tag: 'plus', remove_tag: 'x', set_lead_status: 'target',
  assign_owner: 'contacts', notify_owner: 'bell', create_task: 'check', enroll_workflow: 'flow', goto: 'chevR', exit: 'logout',
};
const STEP_TONE: Partial<Record<StepType, string>> = { send_email: 'mail', branch: 'logic', delay: 'time', exit: 'stop', goto: 'stop' };
const GROUPS = ['Email', 'Timing', 'Logic', 'Contact', 'CRM', 'Flow'] as const;
const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

export function WorkflowBuilder(p: BuilderProps) {
  const router = useRouter();
  const [def, setDef] = useState<WorkflowDefinition>(p.def);
  const [meta, setMeta] = useState<WorkflowMeta>(p.meta);
  const [sel, setSel] = useState<Sel>(p.def.steps.length ? null : { kind: 'trigger' });
  const [save, setSave] = useState<SaveState>('saved');
  const [savedAt, setSavedAt] = useState<string | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [history, setHistory] = useState<{ def: WorkflowDefinition; meta: WorkflowMeta }[]>([]);
  const [reviewOpen, setReviewOpen] = useState(false);
  const [adding, setAdding] = useState<{ parent: ParentRef; index: number } | null>(null);
  const lastPush = useRef(0);
  const first = useRef(true);
  // On narrow screens branches make the canvas wider than the view: start centred on the main column.
  const canvasRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const c = canvasRef.current;
    if (c && c.scrollWidth > c.clientWidth) c.scrollLeft = (c.scrollWidth - c.clientWidth) / 2;
  }, []);
  const readOnly = !p.canEdit || p.status === 'archived';

  // ── state changes with undo ──
  const commit = useCallback((next: { def?: WorkflowDefinition; meta?: WorkflowMeta }) => {
    if (readOnly) return;
    const now = Date.now();
    if (now - lastPush.current > 700) {
      setHistory((h) => [...h.slice(-49), { def, meta }]);
    }
    lastPush.current = now;
    if (next.def) setDef(next.def);
    if (next.meta) setMeta(next.meta);
  }, [def, meta, readOnly]);
  const undo = useCallback(() => {
    setHistory((h) => {
      const last = h[h.length - 1];
      if (!last) return h;
      setDef(last.def);
      setMeta(last.meta);
      lastPush.current = 0;
      return h.slice(0, -1);
    });
  }, []);
  const setSteps = (steps: Step[]) => commit({ def: { ...def, steps } });
  const patchStep = (id: string, next: Step) => setSteps(replaceStep(def.steps, id, next));

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && !e.shiftKey && e.key.toLowerCase() === 'z') {
        const t = e.target as HTMLElement | null;
        if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA') ) return; // native undo inside fields
        e.preventDefault();
        undo();
      }
      if (e.key === 'Escape') { setAdding(null); setSel(null); }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [undo]);

  // ── autosave ──
  const flush = useCallback(async () => {
    setSave('saving');
    const r = await autosaveWorkflowAction(p.biz, p.workflowId, { meta, def });
    if (r.ok) { setSave('saved'); setSavedAt(r.savedAt); setSaveError(null); } else { setSave('error'); setSaveError(r.error); }
    return r.ok;
  }, [p.biz, p.workflowId, meta, def]);
  useEffect(() => {
    if (first.current) { first.current = false; return; }
    if (readOnly) return;
    setSave('dirty');
    const t = setTimeout(() => { void flush(); }, 1200);
    return () => clearTimeout(t);
  }, [def, meta, readOnly, flush]);
  useEffect(() => {
    const warn = (e: BeforeUnloadEvent) => { if (save === 'dirty' || save === 'saving') { e.preventDefault(); } };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [save]);

  // ── review ──
  const issues = useMemo(() => reviewWorkflow(def, {
    selfId: p.workflowId, mailboxes: p.mailboxes, templates: p.templates, owners: p.owners, workflows: p.workflows,
  }), [def, p.workflowId, p.mailboxes, p.templates, p.owners, p.workflows]);
  const errors = issues.filter((i) => i.level === 'error');
  const issuesByStep = useMemo(() => {
    const m = new Map<string, ReviewIssue[]>();
    for (const i of issues) if (i.stepId) m.set(i.stepId, [...(m.get(i.stepId) ?? []), i]);
    return m;
  }, [issues]);

  const idx = useMemo(() => indexSteps(def.steps), [def.steps]);
  const sendNames = useMemo(() => new Map(flattenSteps(def.steps).filter((s) => s.type === 'send_email').map((s) => [s.id, stepTitle(s)] as const)), [def.steps]);
  const campaignNames = useMemo(() => new Map(p.campaigns.map((c) => [c.id, c.name] as const)), [p.campaigns]);
  const ownerNames = useMemo(() => new Map(p.owners.map((o) => [o.id, o.name] as const)), [p.owners]);
  const selectedStep = sel?.kind === 'step' ? idx.get(sel.id)?.step ?? null : null;

  const insert = (type: StepType) => {
    if (!adding) return;
    const st = defaultStep(type, { mailboxId: p.mailboxes.find((m) => m.status === 'active')?.id ?? p.mailboxes[0]?.id ?? null });
    setSteps(insertStep(def.steps, adding.parent, adding.index, st));
    setAdding(null);
    setSel({ kind: 'step', id: st.id });
  };

  const primaryLabel = p.status === 'draft' ? 'Review and turn on' : p.status === 'paused' ? 'Review and resume' : 'Review and publish';
  const showPrimary = !readOnly && (p.status !== 'active' || p.hasPending || history.length > 0);

  // ── rendering helpers ──
  const plus = (parent: ParentRef, index: number) => {
    const open = adding && adding.parent?.branchId === parent?.branchId && adding.parent?.path === parent?.path && adding.index === index;
    return (
      <div className="wfb-conn" key={`plus-${index}`}>
        {!readOnly && (
          <button type="button" className={`wfb-plus ${open ? 'on' : ''}`} aria-label="Add a step here" aria-expanded={!!open}
            onClick={(e) => { e.stopPropagation(); setAdding(open ? null : { parent, index }); }}>
            <Icon n="plus" s={13} w={2.4} />
          </button>
        )}
        {open && <AddMenu onPick={insert} onClose={() => setAdding(null)} />}
      </div>
    );
  };

  const card = (st: Step) => {
    const on = sel?.kind === 'step' && sel.id === st.id;
    const errs = issuesByStep.get(st.id)?.filter((i) => i.level === 'error').length ?? 0;
    const warns = issuesByStep.get(st.id)?.length ?? 0;
    const stat = p.stepStats[st.id];
    return (
      <button type="button" className={`wfb-card ${STEP_TONE[st.type] ?? ''} ${on ? 'on' : ''} ${errs ? 'bad' : ''}`}
        onClick={(e) => { e.stopPropagation(); setSel({ kind: 'step', id: st.id }); setAdding(null); }} aria-pressed={on}>
        <span className="wfb-ic"><Icon n={STEP_ICON[st.type]} s={14} /></span>
        <span className="wfb-tx">
          <span className="wfb-k">{STEP_TEXT[st.type].label}{errs ? <span className="wfb-err" title={`${errs} problem(s)`}>!</span> : warns ? <span className="wfb-warn" title="Check this step">•</span> : null}</span>
          <span className="wfb-t">{summary(st, { sendNames, ownerNames, mailboxes: p.mailboxes, templates: p.templates, workflows: p.workflows, idx })}</span>
          {stat && stat.entered > 0 && (
            <span className="wfb-stat">
              {stat.entered} entered{stat.waiting ? ` · ${stat.waiting} waiting` : ''}
              {st.type === 'send_email' ? ` · ${stat.sent} sent · ${stat.genuine_clicks} genuine click${stat.genuine_clicks === 1 ? '' : 's'}${stat.replies ? ` · ${stat.replies} repl${stat.replies === 1 ? 'y' : 'ies'}` : ''}` : ''}
              {st.type === 'branch' ? ` · ${stat.yes} yes / ${stat.no} no` : ''}
            </span>
          )}
        </span>
      </button>
    );
  };

  const list = (seq: Step[], parent: ParentRef): ReactNode => (
    <>
      {seq.map((st, i) => (
        <div key={st.id} className="wfb-item">
          {plus(parent, i)}
          {card(st)}
          {st.type === 'branch' && (
            <div className="wfb-split">
              {(['yes', 'no'] as const).map((path) => (
                <div key={path} className={`wfb-path ${path}`}>
                  <div className="wfb-path-h"><span className={`wfb-badge ${path}`}>{path === 'yes' ? 'Yes' : 'No'}</span></div>
                  {list(st[path], { branchId: st.id, path })}
                  {st[path].length === 0 && <div className="wfb-empty-path">{readOnly ? 'Nothing: continues below' : 'Empty: continues below'}</div>}
                </div>
              ))}
            </div>
          )}
          {st.type === 'branch' && <div className="wfb-merge" aria-hidden="true" />}
        </div>
      ))}
      {plus(parent, seq.length)}
    </>
  );

  return (
    <div className="wfb" onClick={() => setAdding(null)}>
      <div className="wfb-bar">
        <input className="input wfb-name" aria-label="Workflow name" value={meta.name} maxLength={120} disabled={readOnly}
          onChange={(e) => commit({ meta: { ...meta, name: e.target.value } })} />
        <span className={`wfb-save ${save}`} role="status" aria-live="polite">
          {readOnly ? (p.canEdit ? 'Archived: read only' : 'View only') : save === 'saving' ? 'Saving…' : save === 'dirty' ? 'Unsaved changes' : save === 'error' ? (saveError ?? 'Not saved') : savedAt ? `Saved ${new Date(savedAt).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })}` : p.hasPending ? 'Unpublished changes' : 'All changes saved'}
        </span>
        {(p.status === 'active' || p.status === 'paused') && (p.hasPending || history.length > 0) && !readOnly && (
          <span className="pill warn" title="People in the workflow keep following the published version until you publish.">Draft changes not live yet</span>
        )}
        <div className="wfb-bar-r">
          {!readOnly && <button type="button" className="btn" onClick={undo} disabled={history.length === 0} title="Undo (Ctrl+Z)"><Icon n="history" s={14} />Undo</button>}
          <button type="button" className="btn" onClick={() => setSel({ kind: 'goal' })}><Icon n="settings" s={14} />Goal and settings</button>
          {showPrimary && (
            <button type="button" className="btn primary" onClick={async () => { if (save !== 'saved') await flush(); setReviewOpen(true); }}>
              <Icon n="check" s={14} />{primaryLabel}{errors.length ? <span className="wfb-count">{errors.length}</span> : null}
            </button>
          )}
        </div>
      </div>

      <div className={`wfb-body ${sel ? 'has-panel' : ''}`}>
        <div ref={canvasRef} className="wfb-canvas" onClick={() => { setSel(null); setAdding(null); }}>
          <div className="wfb-col">
            <button type="button" className={`wfb-card trig ${sel?.kind === 'trigger' ? 'on' : ''} ${issues.some((i) => !i.stepId && (i.area === 'trigger' || i.area === 'audience') && i.level === 'error') ? 'bad' : ''}`}
              onClick={(e) => { e.stopPropagation(); setSel({ kind: 'trigger' }); }}>
              <span className="wfb-ic"><Icon n="target" s={14} /></span>
              <span className="wfb-tx">
                <span className="wfb-k">Enrollment trigger</span>
                <span className="wfb-t">{triggerText(def.trigger, campaignNames)}</span>
                <span className="wfb-sub">{def.trigger.type === 'manual' && def.audience.conditions.length === 0 ? 'Anyone you add by hand' : `Audience: ${audienceText(def.audience, ownerNames)}`}</span>
              </span>
            </button>
            {list(def.steps, null)}
            <button type="button" className={`wfb-end ${sel?.kind === 'goal' ? 'on' : ''}`} onClick={(e) => { e.stopPropagation(); setSel({ kind: 'goal' }); }}>
              <Icon n="check" s={13} />End · Goal: {goalText(def.goal)}
            </button>
          </div>
        </div>

        {sel && (
          <>
            <div className="wfb-scrim" onClick={() => setSel(null)} />
            <aside className="wfb-panel" aria-label="Edit">
              <div className="wfb-panel-h">
                <b>{sel.kind === 'trigger' ? 'Enrollment trigger' : sel.kind === 'goal' ? 'Goal and settings' : selectedStep ? STEP_TEXT[selectedStep.type].label : 'Step'}</b>
                <button type="button" className="btn icon ghost" aria-label="Close" onClick={() => setSel(null)}><Icon n="x" s={14} /></button>
              </div>
              <fieldset className="wfb-panel-b" disabled={readOnly}>
                {sel.kind === 'trigger' && (
                  <TriggerPanel biz={p.biz} def={def} p={p} onChange={(d) => commit({ def: d })} issues={issues.filter((i) => !i.stepId && (i.area === 'trigger' || i.area === 'audience'))} />
                )}
                {sel.kind === 'goal' && <GoalPanel def={def} meta={meta} p={p} onChange={(d) => commit({ def: d })} onMeta={(m) => commit({ meta: m })} issues={issues.filter((i) => !i.stepId && (i.area === 'goal' || i.area === 'settings'))} />}
                {sel.kind === 'step' && selectedStep && (
                  <>
                    {(issuesByStep.get(selectedStep.id) ?? []).map((i, k) => (
                      <div key={k} className={`banner ${i.level === 'error' ? 'warn' : ''}`} style={{ marginBottom: 10 }}><Icon n="alert" s={13} /><span>{i.message}</span></div>
                    ))}
                    <StepPanel st={selectedStep} p={p} def={def} sendNames={sendNames} onChange={(n) => patchStep(selectedStep.id, n)} />
                    {!readOnly && (
                      <div className="wfb-panel-actions">
                        <button type="button" className="btn" onClick={() => setSteps(moveStep(def.steps, selectedStep.id, -1))}>Move up</button>
                        <button type="button" className="btn" onClick={() => setSteps(moveStep(def.steps, selectedStep.id, 1))}>Move down</button>
                        <button type="button" className="btn" onClick={() => {
                          const pos = idx.get(selectedStep.id);
                          if (!pos) return;
                          const [copy] = cloneWithNewIds([selectedStep]);
                          setSteps(insertStep(def.steps, pos.parent, pos.index + 1, copy!));
                          setSel({ kind: 'step', id: copy!.id });
                        }}>Duplicate</button>
                        <button type="button" className="btn" style={{ color: 'var(--crit)' }} onClick={() => {
                          if (selectedStep.type === 'branch' && (selectedStep.yes.length || selectedStep.no.length) && !confirm('Delete this if/then and every step on both of its paths?')) return;
                          setSteps(removeStep(def.steps, selectedStep.id));
                          setSel(null);
                        }}>Delete</button>
                      </div>
                    )}
                    {p.status !== 'draft' && <p className="faint" style={{ fontSize: 11.5, marginTop: 12 }}>Editing a live workflow is safe: people already past this step are not affected, and people waiting here continue with the new settings once you publish.</p>}
                  </>
                )}
              </fieldset>
            </aside>
          </>
        )}
      </div>

      {reviewOpen && (
        <ReviewDialog p={p} def={def} meta={meta} issues={issues} audienceCount={p.audienceCount}
          onClose={() => setReviewOpen(false)}
          onPick={(i) => { setReviewOpen(false); setSel(i.stepId ? { kind: 'step', id: i.stepId } : i.area === 'goal' || i.area === 'settings' ? { kind: 'goal' } : { kind: 'trigger' }); }}
          onDone={() => { setReviewOpen(false); setHistory([]); router.refresh(); }} />
      )}
    </div>
  );
}

// ───────────────────────── canvas text ─────────────────────────

function summary(st: Step, c: {
  sendNames: Map<string, string>; ownerNames: Map<string, string>; mailboxes: BuilderProps['mailboxes']; templates: BuilderProps['templates'];
  workflows: BuilderProps['workflows']; idx: ReturnType<typeof indexSteps>;
}): string {
  switch (st.type) {
    case 'delay': return delayText(st);
    case 'branch': return conditionText(st.condition, c.sendNames);
    case 'send_email': {
      const what = st.source === 'template' ? `Template: ${c.templates.find((t) => t.id === st.templateId)?.name ?? 'not chosen'}` : st.subject || 'No subject yet';
      return st.name ? `${st.name} · ${what}` : what;
    }
    case 'add_tag': return `Add tag "${st.tag || '…'}"`;
    case 'remove_tag': return `Remove tag "${st.tag || '…'}"`;
    case 'set_lead_status': return `Lead status → ${LEAD_STATUS_TEXT[st.status]}`;
    case 'assign_owner': return `${st.mode === 'specific' ? `Assign to ${c.ownerNames.get(st.ownerId ?? '') ?? '…'}` : 'Round robin'}${st.onlyIfUnassigned ? ' (if no owner yet)' : ''}`;
    case 'notify_owner': return st.message.split('\n')[0]!.slice(0, 90) || 'Email the owner';
    case 'create_task': return `${st.title || 'Task'} · due in ${st.dueInHours} h`;
    case 'enroll_workflow': return c.workflows.find((w) => w.id === st.workflowId)?.name ?? 'Choose a workflow';
    case 'goto': {
      const t = st.target ? c.idx.get(st.target)?.step : null;
      return t ? `Go to "${stepTitle(t)}"` : 'Choose where to go';
    }
    case 'exit': return 'Leave the workflow here';
  }
}

function AddMenu({ onPick, onClose }: { onPick: (t: StepType) => void; onClose: () => void }) {
  return (
    <div className="wfb-menu" role="menu" onClick={(e) => e.stopPropagation()}>
      <div className="wfb-menu-h"><b>Add a step</b><button type="button" className="btn icon ghost" aria-label="Close" onClick={onClose}><Icon n="x" s={13} /></button></div>
      {GROUPS.map((g) => (
        <div key={g}>
          <div className="menu-lbl">{g}</div>
          {(Object.keys(STEP_TEXT) as StepType[]).filter((t) => STEP_TEXT[t].group === g).map((t) => (
            <button key={t} type="button" role="menuitem" className="menu-i" onClick={() => onPick(t)}>
              <span className={`wfb-ic sm ${STEP_TONE[t] ?? ''}`}><Icon n={STEP_ICON[t]} s={12} /></span>{STEP_TEXT[t].label}
            </button>
          ))}
        </div>
      ))}
    </div>
  );
}

// ───────────────────────── panels ─────────────────────────

const F = ({ label, children, hint }: { label: string; children: ReactNode; hint?: ReactNode }) => (
  <label className="field" style={{ marginBottom: 12 }}><span>{label}</span>{children}{hint && <small>{hint}</small>}</label>
);

function Seg<T extends string>({ value, options, onChange }: { value: T; options: [T, string][]; onChange: (v: T) => void }) {
  return (
    <div className="seg" role="radiogroup" style={{ marginBottom: 12, flexWrap: 'wrap' }}>
      {options.map(([v, l]) => <button key={v} type="button" role="radio" aria-checked={value === v} className={value === v ? 'on' : ''} onClick={() => onChange(v)}>{l}</button>)}
    </div>
  );
}

function TagInput({ value, onChange, tags, id }: { value: string; onChange: (v: string) => void; tags: string[]; id: string }) {
  return (
    <>
      <input className="input" list={id} value={value} maxLength={60} placeholder="e.g. pharmacy" onChange={(e) => onChange(e.target.value)} />
      <datalist id={id}>{tags.map((t) => <option key={t} value={t} />)}</datalist>
    </>
  );
}

function StatusChecks({ values, onChange, withNone }: { values: string[]; onChange: (v: string[]) => void; withNone?: boolean }) {
  const all = [...(withNone ? ['none'] : []), ...LEAD_STATUS_VALUES] as (keyof typeof LEAD_STATUS_TEXT)[];
  return (
    <div className="filters" style={{ marginBottom: 12 }}>
      {all.map((s) => {
        const on = values.includes(s);
        return <button key={s} type="button" className={`chip ${on ? 'on' : ''}`} aria-pressed={on} onClick={() => onChange(on ? values.filter((x) => x !== s) : [...values, s])}>{LEAD_STATUS_TEXT[s]}</button>;
      })}
    </div>
  );
}

function DayChecks({ days, onChange }: { days: number[]; onChange: (d: number[]) => void }) {
  return (
    <div className="filters" style={{ marginBottom: 12 }}>
      {DAYS.map((d, i) => {
        const on = days.includes(i);
        return <button key={d} type="button" className={`chip ${on ? 'on' : ''}`} aria-pressed={on} onClick={() => onChange(on ? days.filter((x) => x !== i) : [...days, i].sort())}>{d}</button>;
      })}
    </div>
  );
}

function TriggerPanel({ biz, def, p, onChange, issues }: { biz: string; def: WorkflowDefinition; p: BuilderProps; onChange: (d: WorkflowDefinition) => void; issues: ReviewIssue[] }) {
  const t = def.trigger;
  const setT = (trigger: Trigger) => onChange({ ...def, trigger });
  const [count, setCount] = useState<CountResult | null>({ ok: true, count: p.audienceCount, sample: [] });
  const [loading, setLoading] = useState(false);
  const audKey = JSON.stringify(def.audience);
  useEffect(() => {
    let live = true;
    setLoading(true);
    const h = setTimeout(async () => {
      const r = await audienceCountAction(biz, JSON.parse(audKey));
      if (live) { setCount(r); setLoading(false); }
    }, 450);
    return () => { live = false; clearTimeout(h); };
  }, [biz, audKey]);

  return (
    <div>
      {issues.map((i, k) => <div key={k} className={`banner ${i.level === 'error' ? 'warn' : ''}`} style={{ marginBottom: 10 }}><Icon n="alert" s={13} /><span>{i.message}</span></div>)}
      <div className="sec-t">Who enrolls</div>
      <Seg value={t.type} options={[['segment', 'Audience'], ['event', 'When something happens'], ['manual', 'By hand']]}
        onChange={(v) => setT(v === 'segment' ? { type: 'segment', enrollExisting: true } : v === 'event' ? { type: 'event', event: 'genuine_click', campaignId: null, status: null, tag: null } : { type: 'manual' })} />
      {t.type === 'segment' && (
        <label className="check" style={{ marginBottom: 12 }}>
          <input type="checkbox" checked={t.enrollExisting} onChange={(e) => setT({ ...t, enrollExisting: e.target.checked })} />
          <span>Also enroll people who already match when it is turned on. Otherwise only people who join the audience afterwards.</span>
        </label>
      )}
      {t.type === 'event' && (
        <>
          <F label="When a contact"><select className="input" value={t.event} onChange={(e) => setT({ ...t, event: e.target.value as typeof t.event })}>
            {EVENT_TYPES.map((ev) => <option key={ev} value={ev}>{EVENT_TEXT[ev]}</option>)}
          </select></F>
          {t.event === 'genuine_click' && (
            <F label="In" hint="Only genuine clicks count: scanners and bots never trigger this."><select className="input" value={t.campaignId ?? ''} onChange={(e) => setT({ ...t, campaignId: e.target.value || null })}>
              <option value="">Any email (campaigns and workflows)</option>
              {p.campaigns.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
            </select></F>
          )}
          {t.event === 'lead_status_changed' && (
            <F label="Changes to"><select className="input" value={t.status ?? ''} onChange={(e) => setT({ ...t, status: (e.target.value || null) as typeof t.status })}>
              <option value="">Any status</option>
              {LEAD_STATUS_VALUES.map((s) => <option key={s} value={s}>{LEAD_STATUS_TEXT[s]}</option>)}
            </select></F>
          )}
          {t.event === 'tag_added' && <F label="Tag"><TagInput id="trig-tags" value={t.tag ?? ''} tags={p.tags} onChange={(v) => setT({ ...t, tag: v || null })} /></F>}
        </>
      )}
      {t.type === 'manual' && <p className="faint" style={{ fontSize: 12 }}>Add people from the Enrollment history tab (paste email addresses). The audience filter below is not applied to manual enrollment.</p>}

      <div className="sec-t" style={{ marginTop: 6 }}>{t.type === 'segment' ? 'Audience' : 'Only if they also match'}</div>
      <AudienceEditor conds={def.audience.conditions} p={p} onChange={(conditions) => onChange({ ...def, audience: { conditions } })} />
      <div className="wfb-count-box" aria-live="polite">
        <b className="num">{count?.ok ? count.count.toLocaleString('en-GB') : '—'}</b>
        <span>{loading ? 'counting…' : 'active contacts match right now'}</span>
        {count?.ok && count.sample.length > 0 && (
          <ul>{count.sample.map((s) => <li key={s.email}>{s.name ?? s.email}{s.company ? <span className="faint"> · {s.company}</span> : null}</li>)}</ul>
        )}
        <small className="faint">Unsubscribed, bounced and suppressed people are never enrolled, and every email still goes through the pre-send check.</small>
      </div>
    </div>
  );
}

function AudienceEditor({ conds, p, onChange }: { conds: AudienceCondition[]; p: BuilderProps; onChange: (c: AudienceCondition[]) => void }) {
  const set = (i: number, c: AudienceCondition) => onChange(conds.map((x, k) => (k === i ? c : x)));
  const blank: Record<AudienceCondition['kind'], AudienceCondition> = {
    tags: { kind: 'tags', op: 'any', values: [] }, company: { kind: 'company', op: 'contains', value: '' },
    lead_status: { kind: 'lead_status', op: 'in', values: [] }, owner: { kind: 'owner', op: 'any', ownerId: null },
    timezone: { kind: 'timezone', op: 'in', values: [] }, field: { kind: 'field', field: '', op: 'equals', value: '' },
    created: { kind: 'created', op: 'within_days', value: '30' },
  };
  const LABEL: Record<AudienceCondition['kind'], string> = { tags: 'Tags', company: 'Company', lead_status: 'Lead status', owner: 'Owner', timezone: 'Time zone', field: 'Custom field', created: 'Date added' };
  return (
    <div className="wfb-conds">
      {conds.length === 0 && <p className="faint" style={{ fontSize: 12, margin: '0 0 8px' }}>No conditions: every active contact.</p>}
      {conds.map((c, i) => (
        <div key={i} className="wfb-cond">
          <div className="wfb-cond-h">
            <select className="input" value={c.kind} aria-label="Condition" onChange={(e) => set(i, blank[e.target.value as AudienceCondition['kind']])}>
              {(Object.keys(LABEL) as AudienceCondition['kind'][]).map((k) => <option key={k} value={k}>{LABEL[k]}</option>)}
            </select>
            <button type="button" className="btn icon ghost" aria-label="Remove condition" onClick={() => onChange(conds.filter((_, k) => k !== i))}><Icon n="x" s={13} /></button>
          </div>
          {c.kind === 'tags' && (
            <>
              <Seg value={c.op} options={[['any', 'has any of'], ['all', 'has all of'], ['none', 'has none of']]} onChange={(op) => set(i, { ...c, op })} />
              <input className="input" list={`tags-${i}`} placeholder="pharmacy, global (comma separated)" defaultValue={c.values.join(', ')}
                onBlur={(e) => set(i, { ...c, values: [...new Set(e.target.value.split(',').map((x) => x.trim().toLowerCase().replace(/\s+/g, '-')).filter(Boolean))] })} />
              <datalist id={`tags-${i}`}>{p.tags.map((t) => <option key={t} value={t} />)}</datalist>
              {p.tags.length > 0 && <div className="filters" style={{ marginTop: 6 }}>{p.tags.slice(0, 12).map((t) => (
                <button key={t} type="button" className={`chip ${c.values.includes(t) ? 'on' : ''}`} onClick={() => set(i, { ...c, values: c.values.includes(t) ? c.values.filter((x) => x !== t) : [...c.values, t] })}>{t}</button>
              ))}</div>}
            </>
          )}
          {(c.kind === 'company' || c.kind === 'field') && (
            <>
              {c.kind === 'field' && (
                <>
                  <input className="input" list={`fields-${i}`} placeholder="Field name, e.g. region" value={c.field} onChange={(e) => set(i, { ...c, field: e.target.value })} style={{ marginBottom: 6 }} />
                  <datalist id={`fields-${i}`}>{p.fields.map((f) => <option key={f} value={f} />)}</datalist>
                </>
              )}
              <Seg value={c.op} options={[['equals', 'is'], ['contains', 'contains'], ['is_set', 'is known'], ['not_set', 'is unknown']]} onChange={(op) => set(i, { ...c, op } as AudienceCondition)} />
              {(c.op === 'equals' || c.op === 'contains') && <input className="input" value={c.value} maxLength={200} onChange={(e) => set(i, { ...c, value: e.target.value } as AudienceCondition)} />}
            </>
          )}
          {c.kind === 'lead_status' && (
            <>
              <Seg value={c.op} options={[['in', 'is one of'], ['not_in', 'is not']]} onChange={(op) => set(i, { ...c, op })} />
              <StatusChecks withNone values={c.values} onChange={(v) => set(i, { ...c, values: v as typeof c.values })} />
            </>
          )}
          {c.kind === 'owner' && (
            <>
              <Seg value={c.op} options={[['any', 'has an owner'], ['none', 'has no owner'], ['is', 'is']]} onChange={(op) => set(i, { ...c, op })} />
              {c.op === 'is' && <select className="input" value={c.ownerId ?? ''} onChange={(e) => set(i, { ...c, ownerId: e.target.value || null })}>
                <option value="">Choose…</option>{p.owners.map((o) => <option key={o.id} value={o.id}>{o.name}</option>)}
              </select>}
            </>
          )}
          {c.kind === 'timezone' && (
            <>
              <Seg value={c.op} options={[['in', 'is one of'], ['not_set', 'is unknown']]} onChange={(op) => set(i, { ...c, op })} />
              {c.op === 'in' && <input className="input" list={`tz-${i}`} placeholder="Europe/London, America/New_York" defaultValue={c.values.join(', ')}
                onBlur={(e) => set(i, { ...c, values: e.target.value.split(',').map((x) => x.trim()).filter(Boolean) })} />}
              <datalist id={`tz-${i}`}>{p.timezones.map((t) => <option key={t} value={t} />)}</datalist>
            </>
          )}
          {c.kind === 'created' && (
            <>
              <Seg value={c.op} options={[['within_days', 'in the last'], ['older_than_days', 'more than'], ['after', 'after'], ['before', 'before']]}
                onChange={(op) => set(i, { ...c, op, value: op === 'within_days' || op === 'older_than_days' ? '30' : '' })} />
              {c.op === 'within_days' || c.op === 'older_than_days'
                ? <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}><input className="input" type="number" min={1} max={3650} value={c.value} onChange={(e) => set(i, { ...c, value: e.target.value })} style={{ width: 100 }} /><span className="faint">days{c.op === 'older_than_days' ? ' ago' : ''}</span></div>
                : <input className="input" type="date" value={c.value} onChange={(e) => set(i, { ...c, value: e.target.value })} />}
            </>
          )}
        </div>
      ))}
      <button type="button" className="btn" onClick={() => onChange([...conds, blank.tags])}><Icon n="plus" s={13} />Add condition</button>
      {conds.length > 1 && <span className="faint" style={{ fontSize: 11.5, marginLeft: 8 }}>All conditions must match.</span>}
    </div>
  );
}

function GoalPanel({ def, meta, p, onChange, onMeta, issues }: { def: WorkflowDefinition; meta: WorkflowMeta; p: BuilderProps; onChange: (d: WorkflowDefinition) => void; onMeta: (m: WorkflowMeta) => void; issues: ReviewIssue[] }) {
  const g = def.goal;
  const s = def.settings;
  const setG = (goal: Goal) => onChange({ ...def, goal });
  const setS = (patch: Partial<WorkflowDefinition['settings']>) => onChange({ ...def, settings: { ...s, ...patch } });
  return (
    <div>
      {issues.map((i, k) => <div key={k} className={`banner ${i.level === 'error' ? 'warn' : ''}`} style={{ marginBottom: 10 }}><Icon n="alert" s={13} /><span>{i.message}</span></div>)}
      <div className="sec-t">Goal</div>
      <F label="The workflow has worked when the contact"><select className="input" value={g.kind} onChange={(e) => {
        const k = e.target.value as Goal['kind'];
        setG(k === 'lead_status' ? { kind: k, statuses: ['qualified'] } : k === 'has_tag' ? { kind: k, tag: '' } : { kind: k } as Goal);
      }}>
        <option value="none">No goal</option><option value="replied">Replies</option><option value="lead_status">Becomes a lead with status…</option><option value="has_tag">Gets a tag…</option>
      </select></F>
      {g.kind === 'lead_status' && <StatusChecks values={g.statuses} onChange={(v) => setG({ kind: 'lead_status', statuses: v as typeof g.statuses })} />}
      {g.kind === 'has_tag' && <F label="Tag"><TagInput id="goal-tag" value={g.tag} tags={p.tags} onChange={(v) => setG({ kind: 'has_tag', tag: v })} /></F>}
      <label className="check" style={{ marginBottom: 16 }}><input type="checkbox" checked={s.unenrollOnGoal} onChange={(e) => setS({ unenrollOnGoal: e.target.checked })} /><span>Take people out as soon as they meet the goal (no more emails)</span></label>

      <div className="sec-t">Enrollment</div>
      <label className="check" style={{ marginBottom: 10 }}><input type="checkbox" checked={s.reenroll} onChange={(e) => setS({ reenroll: e.target.checked })} /><span>Allow re-enrollment after someone finishes (when the trigger happens again)</span></label>
      <F label="Daily enrollment limit" hint="Leave empty for no limit. Extra people wait for the next day.">
        <input className="input" type="number" min={1} max={100000} value={s.dailyCap ?? ''} placeholder="No limit" onChange={(e) => setS({ dailyCap: e.target.value ? Math.max(1, Number(e.target.value)) : null })} />
      </F>
      <div className="sec-t">Suppression</div>
      <F label="Never enroll contacts tagged" hint="Comma separated, e.g. customer, do-not-nurture">
        <input className="input" defaultValue={s.excludeTags.join(', ')} onBlur={(e) => setS({ excludeTags: [...new Set(e.target.value.split(',').map((x) => x.trim().toLowerCase().replace(/\s+/g, '-')).filter(Boolean))] })} />
      </F>
      <F label="Never enroll people currently in">
        <div className="wfb-checklist">
          {p.workflows.filter((w) => w.id !== p.workflowId).length === 0 && <span className="faint">No other workflows yet.</span>}
          {p.workflows.filter((w) => w.id !== p.workflowId).map((w) => (
            <label key={w.id} className="check"><input type="checkbox" checked={s.excludeWorkflowIds.includes(w.id)}
              onChange={(e) => setS({ excludeWorkflowIds: e.target.checked ? [...s.excludeWorkflowIds, w.id] : s.excludeWorkflowIds.filter((x) => x !== w.id) })} /><span>{w.name}</span></label>
          ))}
        </div>
      </F>
      <div className="sec-t">Sending times</div>
      <label className="check" style={{ marginBottom: 10 }}><input type="checkbox" checked={!!s.sendWindow} onChange={(e) => setS({ sendWindow: e.target.checked ? { ...BUSINESS_HOURS } : null })} /><span>Only send emails on business days and hours, in each contact's time zone</span></label>
      {s.sendWindow && (
        <>
          <DayChecks days={s.sendWindow.days} onChange={(days) => setS({ sendWindow: { ...s.sendWindow!, days } })} />
          <div style={{ display: 'flex', gap: 8, alignItems: 'center', marginBottom: 12 }}>
            <input className="input" type="time" value={s.sendWindow.start} onChange={(e) => setS({ sendWindow: { ...s.sendWindow!, start: e.target.value } })} />
            <span className="faint">to</span>
            <input className="input" type="time" value={s.sendWindow.end} onChange={(e) => setS({ sendWindow: { ...s.sendWindow!, end: e.target.value } })} />
          </div>
          <small className="faint" style={{ display: 'block', marginBottom: 12 }}>{dayList(s.sendWindow.days)}, {s.sendWindow.start}–{s.sendWindow.end}. Emails reached outside these hours wait for the next window.</small>
        </>
      )}
      <div className="sec-t">Details</div>
      <F label="Folder" hint="Group workflows, e.g. Pharmacy or Global"><input className="input" value={meta.folder ?? ''} maxLength={60} onChange={(e) => onMeta({ ...meta, folder: e.target.value || null })} /></F>
      <F label="Description"><textarea className="input" rows={3} value={meta.description} maxLength={1000} onChange={(e) => onMeta({ ...meta, description: e.target.value })} style={{ minHeight: 70 }} /></F>
    </div>
  );
}

function StepPanel({ st, p, def, sendNames, onChange }: { st: Step; p: BuilderProps; def: WorkflowDefinition; sendNames: Map<string, string>; onChange: (s: Step) => void }) {
  switch (st.type) {
    case 'delay':
      return (
        <div>
          <Seg value={st.mode} options={[['duration', 'For a time'], ['until', 'Until a day and time']]}
            onChange={(m) => onChange(m === 'until' ? { id: st.id, type: 'delay', mode: 'until', days: [1, 2, 3, 4, 5], time: '09:00' } : { id: st.id, type: 'delay', mode: 'duration', amount: 2, unit: 'days' })} />
          {st.mode === 'duration' ? (
            <div style={{ display: 'flex', gap: 8 }}>
              <input className="input" type="number" min={1} max={100000} value={st.amount} aria-label="Amount" onChange={(e) => onChange({ ...st, amount: Math.max(1, Number(e.target.value) || 1) })} style={{ width: 110 }} />
              <select className="input" value={st.unit} aria-label="Unit" onChange={(e) => onChange({ ...st, unit: e.target.value as typeof st.unit })}>
                <option value="minutes">minutes</option><option value="hours">hours</option><option value="days">days</option>
              </select>
            </div>
          ) : (
            <>
              <DayChecks days={st.days} onChange={(days) => onChange({ ...st, days })} />
              <F label="At (contact's local time)" hint="Uses the contact's time zone, or the business time zone when unknown."><input className="input" type="time" value={st.time} onChange={(e) => onChange({ ...st, time: e.target.value || '09:00' })} /></F>
            </>
          )}
          <p className="faint" style={{ fontSize: 12 }}>{delayText(st)}.</p>
        </div>
      );
    case 'branch': {
      const c = st.condition;
      const setC = (condition: Condition) => onChange({ ...st, condition });
      return (
        <div>
          <F label="Check whether the contact"><select className="input" value={c.kind} onChange={(e) => {
            const k = e.target.value as Condition['kind'];
            setC(k === 'clicked' || k === 'opened' ? { kind: k, stepId: null } : k === 'has_tag' ? { kind: k, tag: '' } : k === 'lead_status' ? { kind: k, statuses: [] } : k === 'field' ? { kind: k, field: '', op: 'equals', value: '' } : { kind: 'replied' });
          }}>
            <option value="clicked">Genuinely clicked an email from this workflow</option>
            <option value="opened">Opened an email (person, not a pre-load)</option>
            <option value="replied">Replied since enrolling</option>
            <option value="has_tag">Has a tag</option>
            <option value="lead_status">Has a lead status</option>
            <option value="field">Has a field value</option>
          </select></F>
          {(c.kind === 'clicked' || c.kind === 'opened') && (
            <F label="Which email" hint={c.kind === 'clicked' ? 'Bot and scanner clicks never count as a click.' : 'Needs open tracking; Apple Mail pre-loads do not count.'}><select className="input" value={c.stepId ?? ''} onChange={(e) => setC({ ...c, stepId: e.target.value || null })}>
              <option value="">Any email in this workflow</option>
              {[...sendNames].map(([sid, name]) => <option key={sid} value={sid}>{name}</option>)}
            </select></F>
          )}
          {c.kind === 'has_tag' && <F label="Tag"><TagInput id="br-tag" value={c.tag} tags={p.tags} onChange={(v) => setC({ ...c, tag: v })} /></F>}
          {c.kind === 'lead_status' && <StatusChecks withNone values={c.statuses} onChange={(v) => setC({ ...c, statuses: v as typeof c.statuses })} />}
          {c.kind === 'field' && (
            <>
              <F label="Field"><input className="input" list="br-fields" value={c.field} onChange={(e) => setC({ ...c, field: e.target.value })} /></F>
              <datalist id="br-fields">{p.fields.map((f) => <option key={f} value={f} />)}</datalist>
              <Seg value={c.op} options={[['equals', 'is'], ['contains', 'contains'], ['is_set', 'is known']]} onChange={(op) => setC({ ...c, op })} />
              {c.op !== 'is_set' && <input className="input" value={c.value} onChange={(e) => setC({ ...c, value: e.target.value })} />}
            </>
          )}
          <p className="faint" style={{ fontSize: 12 }}>“Yes” and “No” each get their own steps. When a path ends, the contact continues with whatever comes after this if/then. Put a delay before this step so people have time to engage.</p>
        </div>
      );
    }
    case 'send_email': {
      const mailbox = p.mailboxes.find((m) => m.id === st.mailboxId);
      const tpl = p.templates.find((t) => t.id === st.templateId);
      return (
        <div>
          <F label="Name (shown on the canvas and in reports)"><input className="input" value={st.name} maxLength={80} placeholder="e.g. Pharmacy intro" onChange={(e) => onChange({ ...st, name: e.target.value })} /></F>
          <F label="Send from" hint={mailbox && mailbox.status !== 'active' ? 'This mailbox is paused: emails wait until it is resumed.' : 'Warm-up, daily limits and auto-pause apply as usual.'}>
            <select className="input" value={st.mailboxId ?? ''} onChange={(e) => onChange({ ...st, mailboxId: e.target.value || null })}>
              <option value="">Choose a mailbox…</option>
              {p.mailboxes.map((m) => <option key={m.id} value={m.id}>{m.name} &lt;{m.address}&gt;{m.status !== 'active' ? ` (${m.status})` : ''}</option>)}
            </select>
          </F>
          <Seg value={st.source} options={[['custom', 'Write it here'], ['template', 'Use a template']]} onChange={(source) => onChange({ ...st, source })} />
          {st.source === 'template' ? (
            <F label="Template" hint={tpl ? `Subject: ${tpl.subject}` : p.templates.length ? undefined : 'No templates yet: create one under Email templates.'}>
              <select className="input" value={st.templateId ?? ''} onChange={(e) => onChange({ ...st, templateId: e.target.value || null })}>
                <option value="">Choose a template…</option>{p.templates.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
              </select>
            </F>
          ) : (
            <>
              <F label="Subject"><input className="input" value={st.subject} maxLength={250} onChange={(e) => onChange({ ...st, subject: e.target.value })} /></F>
              <F label="Message (plain text)" hint={'Placeholders: {{first_name|there}}, {{company}}, {{sender_name}}. Links are tracked; the unsubscribe link and hidden bot-trap link are added automatically.'}>
                <textarea className="input" rows={10} value={st.body} maxLength={10000} onChange={(e) => onChange({ ...st, body: e.target.value })} />
              </F>
              <details className="more" style={{ marginBottom: 12 }}>
                <summary>Preview with an example contact</summary>
                <div className="card-b"><div style={{ fontWeight: 600, marginBottom: 8 }}>{preview(st.subject)}</div><pre className="pre" style={{ maxHeight: 260 }}>{preview(st.body)}</pre></div>
              </details>
            </>
          )}
          <p className="faint" style={{ fontSize: 12 }}>Every workflow email goes through the same pre-send check as campaigns: consent, suppression, warm-up, daily limits and auto-pause. In test mode it lands in the Test inbox.</p>
        </div>
      );
    }
    case 'add_tag': case 'remove_tag':
      return <F label="Tag"><TagInput id="step-tag" value={st.tag} tags={p.tags} onChange={(v) => onChange({ ...st, tag: v })} /></F>;
    case 'set_lead_status':
      return (
        <F label="Set the lead status to" hint="Creates a lead for the contact if they are not one yet.">
          <select className="input" value={st.status} onChange={(e) => onChange({ ...st, status: e.target.value as typeof st.status })}>
            {LEAD_STATUS_VALUES.map((s) => <option key={s} value={s}>{LEAD_STATUS_TEXT[s]}</option>)}
          </select>
        </F>
      );
    case 'assign_owner':
      return (
        <div>
          <Seg value={st.mode} options={[['round_robin', 'Round robin'], ['specific', 'A specific person']]} onChange={(mode) => onChange({ ...st, mode })} />
          {st.mode === 'specific' && (
            <F label="Owner"><select className="input" value={st.ownerId ?? ''} onChange={(e) => onChange({ ...st, ownerId: e.target.value || null })}>
              <option value="">Choose…</option>{p.owners.map((o) => <option key={o.id} value={o.id}>{o.name}{o.active ? '' : ' (inactive)'}</option>)}
            </select></F>
          )}
          <label className="check"><input type="checkbox" checked={st.onlyIfUnassigned} onChange={(e) => onChange({ ...st, onlyIfUnassigned: e.target.checked })} /><span>Only if they do not have an owner yet</span></label>
        </div>
      );
    case 'notify_owner':
      return (
        <F label="Message to the lead owner" hint="Sent by email with the contact's details and a link to the lead. Skipped if there is no owner yet (add an Assign owner step first).">
          <textarea className="input" rows={5} value={st.message} maxLength={2000} onChange={(e) => onChange({ ...st, message: e.target.value })} />
        </F>
      );
    case 'create_task':
      return (
        <div>
          <F label="Task"><input className="input" value={st.title} maxLength={300} onChange={(e) => onChange({ ...st, title: e.target.value })} /></F>
          <F label="Due in (hours)"><input className="input" type="number" min={1} max={2160} value={st.dueInHours} onChange={(e) => onChange({ ...st, dueInHours: Math.max(1, Number(e.target.value) || 1) })} /></F>
          <p className="faint" style={{ fontSize: 12 }}>The task appears on the lead page and is emailed to the owner.</p>
        </div>
      );
    case 'enroll_workflow':
      return (
        <F label="Enroll in" hint="Their own exclusions and re-enrollment rules still apply.">
          <select className="input" value={st.workflowId ?? ''} onChange={(e) => onChange({ ...st, workflowId: e.target.value || null })}>
            <option value="">Choose a workflow…</option>
            {p.workflows.filter((w) => w.id !== p.workflowId).map((w) => <option key={w.id} value={w.id}>{w.name}{w.status !== 'active' ? ` (${w.status})` : ''}</option>)}
          </select>
        </F>
      );
    case 'goto': {
      const all = flattenSteps(def.steps).filter((x) => x.id !== st.id);
      return (
        <F label="Go to" hint="Loops are limited to 25 rounds per person.">
          <select className="input" value={st.target ?? ''} onChange={(e) => onChange({ ...st, target: e.target.value || null })}>
            <option value="">Choose a step…</option>
            {all.map((x, i) => <option key={x.id} value={x.id}>{i + 1}. {STEP_TEXT[x.type].label}: {stepTitle(x) === STEP_TEXT[x.type].label ? '' : stepTitle(x)}</option>)}
          </select>
        </F>
      );
    }
    case 'exit':
      return <p className="faint" style={{ fontSize: 12.5 }}>People who reach this step leave the workflow (counted as completed).</p>;
  }
}

const preview = (s: string) => s.replace(/\{\{\s*(?:contact\.)?([a-z_]+)\s*(?:\|\s*(?:default:\s*)?(?:"([^"}]*)"|([^}]*?)))?\s*\}\}/gi, (_m, k: string) => (
  ({ first_name: 'Dana', last_name: 'Okafor', name: 'Dana Okafor', company: 'Northway Pharmacy', email: 'dana@example.com', sender_name: 'Your team' } as Record<string, string>)[k.toLowerCase()] ?? ''));

// ───────────────────────── review dialog ─────────────────────────

function ReviewDialog({ p, def, meta, issues, audienceCount, onClose, onPick, onDone }: {
  p: BuilderProps; def: WorkflowDefinition; meta: WorkflowMeta; issues: ReviewIssue[]; audienceCount: number;
  onClose: () => void; onPick: (i: ReviewIssue) => void; onDone: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  const [serverIssues, setServerIssues] = useState<ReviewIssue[] | null>(null);
  const shown = serverIssues ?? issues;
  const errors = shown.filter((i) => i.level === 'error');
  const warnings = shown.filter((i) => i.level === 'warning');
  const emails = flattenSteps(def.steps).filter((s) => s.type === 'send_email').length;
  const verb = p.status === 'draft' ? 'Turn on' : p.status === 'paused' ? 'Resume' : 'Publish changes';
  const checks: [boolean, string][] = [
    [def.steps.length > 0, `${flattenSteps(def.steps).length} step${flattenSteps(def.steps).length === 1 ? '' : 's'}`],
    [!issues.some((i) => i.level === 'error' && i.message.includes('mailbox')), emails ? `${emails} email${emails === 1 ? '' : 's'} with a mailbox, subject and message` : 'No emails in this workflow'],
    [!issues.some((i) => i.level === 'error' && i.message.includes('branch')), 'If/then branches have steps'],
    [def.goal.kind !== 'none', `Goal: ${goalText(def.goal)}`],
    [!!def.settings.sendWindow || emails === 0, def.settings.sendWindow ? `Sends ${dayList(def.settings.sendWindow.days)} ${def.settings.sendWindow.start}–${def.settings.sendWindow.end}` : 'Sends at any hour'],
  ];
  return (
    <div className="drawer-scrim" onClick={onClose}>
      <div className="wfb-dialog" role="dialog" aria-modal="true" aria-label={`${verb}: review`} onClick={(e) => e.stopPropagation()}>
        <div className="wfb-panel-h"><b>{verb} “{meta.name}”</b><button type="button" className="btn icon ghost" aria-label="Close" onClick={onClose}><Icon n="x" s={14} /></button></div>
        <div className="wfb-panel-b">
          <ul className="wfb-review">
            {checks.map(([ok, text], i) => <li key={i} className={ok ? 'ok' : 'no'}><Icon n={ok ? 'check' : 'alert'} s={13} w={2.4} />{text}</li>)}
          </ul>
          {p.status === 'draft' && def.trigger.type === 'segment' && (
            <div className="banner info" style={{ marginTop: 12 }}><Icon n="info" s={14} /><span>
              {def.trigger.enrollExisting
                ? <><b>{audienceCount.toLocaleString('en-GB')}</b> contacts match now and will start enrolling within a minute{def.settings.dailyCap ? ` (at most ${def.settings.dailyCap} a day)` : ''}.</>
                : <>The {audienceCount.toLocaleString('en-GB')} contacts who match now are skipped; only people who join the audience from now on are enrolled.</>}
            </span></div>
          )}
          {p.status !== 'draft' && <div className="banner" style={{ marginTop: 12 }}><Icon n="info" s={14} /><span>People already in the workflow keep their place. Steps they have passed do not run again.</span></div>}
          {errors.length > 0 && <div className="sec-t" style={{ marginTop: 16 }}>Fix before turning on</div>}
          {errors.map((i, k) => <button key={k} type="button" className="wfb-issue error" onClick={() => onPick(i)}><Icon n="alert" s={13} />{i.message}<Icon n="chevR" s={12} /></button>)}
          {warnings.length > 0 && <div className="sec-t" style={{ marginTop: 16 }}>Worth checking</div>}
          {warnings.map((i, k) => <button key={k} type="button" className="wfb-issue" onClick={() => onPick(i)}><Icon n="info" s={13} />{i.message}<Icon n="chevR" s={12} /></button>)}
          {msg && <div className="banner warn" style={{ marginTop: 12 }}><Icon n="alert" s={14} /><span>{msg}</span></div>}
          <div className="form-actions">
            <button type="button" className="btn primary lg" disabled={busy || errors.length > 0} onClick={async () => {
              setBusy(true);
              const r = await turnOnWorkflowAction(p.biz, p.workflowId, { meta, def });
              setBusy(false);
              if (r.ok) onDone();
              else { setMsg(r.error); if (r.issues) setServerIssues(r.issues); }
            }}>{busy ? 'Working…' : verb}</button>
            <button type="button" className="btn lg" onClick={onClose}>Keep editing</button>
          </div>
        </div>
      </div>
    </div>
  );
}
