import type { FormEvent, ReactNode } from 'react';
import { KeyRound, ShieldCheck, X, type LucideIcon } from 'lucide-react';
import { useFocusTrap } from '../hooks/useFocusTrap';
import type { ConflictDetails } from '../services/workspace';

interface ButtonProps {
  children: ReactNode;
  onClick?: () => void;
  variant?: 'primary' | 'secondary' | 'quiet' | 'danger';
  icon?: LucideIcon;
  type?: 'button' | 'submit';
  disabled?: boolean;
  className?: string;
  title?: string;
  form?: string;
}

export function Button({ children, onClick, variant = 'secondary', icon: Icon, type = 'button', disabled = false, className = '', title, form }: ButtonProps) {
  return <button type={type} form={form} title={title} className={`btn btn-${variant} ${className}`} onClick={onClick} disabled={disabled}>{Icon && <Icon size={15} strokeWidth={1.9} />}{children}</button>;
}

export function IconButton({ label, icon: Icon, onClick, className = '', disabled = false, title }: { label: string; icon: LucideIcon; onClick?: () => void; className?: string; disabled?: boolean; title?: string }) {
  return <button type="button" className={`icon-btn ${className}`} aria-label={label} title={title ?? label} onClick={onClick} disabled={disabled}><Icon size={16} strokeWidth={1.9} /></button>;
}

export function Panel({ children, className = '' }: { children: ReactNode; className?: string }) {
  return <section className={`panel ${className}`}>{children}</section>;
}

export function PanelHead({ title, subtitle, action }: { title: string; subtitle?: string; action?: ReactNode }) {
  return <div className="panel-head"><div><h2>{title}</h2>{subtitle && <p>{subtitle}</p>}</div>{action && <div className="panel-action">{action}</div>}</div>;
}

export function Eyebrow({ children }: { children: ReactNode }) {
  return <div className="eyebrow"><span className="eyebrow-rule" />{children}</div>;
}

export function PageHeading({ eyebrow, title, description, actions }: { eyebrow: string; title: string; description?: string; actions?: ReactNode }) {
  return <header className="page-heading"><div><Eyebrow>{eyebrow}</Eyebrow><h1>{title}</h1>{description && <p>{description}</p>}</div>{actions && <div className="heading-actions">{actions}</div>}</header>;
}

export function TextLink({ children, onClick, danger = false }: { children: ReactNode; onClick?: () => void; danger?: boolean }) {
  return <button type="button" className={`text-link ${danger ? 'danger' : ''}`} onClick={onClick}>{children}</button>;
}

export function Badge({ children, tone = 'neutral' }: { children: ReactNode; tone?: 'neutral' | 'accent' | 'success' | 'warning' | 'danger' }) {
  return <span className={`badge badge-${tone}`}>{children}</span>;
}

export function Progress({ value, color, className = '', label = 'Progress' }: { value: number; color?: string; className?: string; label?: string }) {
  const safe = Math.max(0, Math.min(100, Number.isFinite(value) ? value : 0));
  return <div className={`progress ${className}`} role="progressbar" aria-label={label} aria-valuenow={safe} aria-valuemin={0} aria-valuemax={100}><i style={{ width: `${safe}%`, background: color }} /></div>;
}

export function EmptyState({ title, text, action, icon: Icon }: { title: string; text: string; action?: ReactNode; icon?: LucideIcon }) {
  return <div className="empty-state"><span className="empty-mark">{Icon && <Icon size={20} strokeWidth={1.7} />}</span><b>{title}</b><p>{text}</p>{action}</div>;
}

export function Avatar({ name, className = '' }: { name: string; className?: string }) {
  const letters = name.split(/\s+/).filter(Boolean).slice(0, 2).map((part) => part[0]?.toUpperCase()).join('') || '?';
  return <span className={`avatar ${className}`} aria-hidden="true">{letters}</span>;
}

export function StatusPill({ status }: { status: string }) {
  return <span className={`status-pill status-${status}`}><i />{humanize(status)}</span>;
}

export function PriorityPill({ priority }: { priority: string }) {
  return <span className={`priority-pill priority-${priority}`}><i />{humanize(priority)}</span>;
}

function humanize(value: string) {
  return value.replaceAll('_', ' ').replace(/\b\w/g, (letter) => letter.toUpperCase());
}

export function Modal({ eyebrow = 'SEMESTER 5 WORKSPACE', title, onClose, children, footer, wide = false }: { eyebrow?: string; title: string; onClose: () => void; children: ReactNode; footer?: ReactNode; wide?: boolean }) {
  const ref = useFocusTrap<HTMLDivElement>();
  return <div className="scrim" onMouseDown={(event) => { if (event.target === event.currentTarget) onClose(); }}>
    <div className={`dialog ${wide ? 'dialog-wide' : ''}`} role="dialog" aria-modal="true" aria-label={title} ref={ref} tabIndex={-1}>
      <div className="dialog-head"><div><Eyebrow>{eyebrow}</Eyebrow><h2>{title}</h2></div><IconButton label="Close dialog" icon={X} onClick={onClose} /></div>
    <div className="dialog-body">{children}</div>
    {footer && <div className="dialog-foot">{footer}</div>}
    </div>
  </div>;
}

export function ConflictDialog({ details, label, busy = false, onRetry, onDiscard }: { details: ConflictDetails; label?: string; busy?: boolean; onRetry: () => void; onDiscard: () => void }) {
  const current = details.current ?? {};
  const submitted = details.submitted ?? {};
  const keys = Array.from(new Set([...Object.keys(current), ...Object.keys(submitted)]))
    .filter((key) => key !== 'actor' && key !== 'expectedUpdatedAt')
    .sort();
  const rows = keys.map((key) => ({ key, current: displayValue(current[key]), yours: displayValue(submitted[key]) }))
    .filter((row) => row.current !== row.yours);
  return <Modal eyebrow="SAVE CONFLICT" title="Review conflicting changes" wide onClose={onDiscard}
    footer={<><Button onClick={onDiscard} disabled={busy}>Discard</Button><Button variant="primary" onClick={onRetry} disabled={busy}>Retry with latest</Button></>}>
    <p className="conflict-intro">{label ? `“${label}” was updated elsewhere. ` : ''}Compare the saved value with your change before retrying.</p>
    {rows.length ? <div className="conflict-diff" role="table" aria-label="Conflict differences">
      <div className="conflict-diff-head" role="row"><span role="columnheader">Field</span><span role="columnheader">Current value</span><span role="columnheader">Your change</span></div>
      {rows.map((row) => <div className="conflict-diff-row" role="row" key={row.key}>
        <span role="cell"><b>{humanize(row.key)}</b></span><span role="cell" className="conflict-current">{row.current}</span><span role="cell" className="conflict-yours">{row.yours}</span>
      </div>)}
    </div> : <p className="conflict-intro">The record changed in metadata only. Retrying will use the latest version.</p>}
    <p className="conflict-timestamps">Expected {details.expectedUpdatedAt ? formatTimestamp(details.expectedUpdatedAt) : 'unknown'} · Current {details.currentUpdatedAt ? formatTimestamp(details.currentUpdatedAt) : 'unknown'}</p>
  </Modal>;
}

function displayValue(value: unknown): string {
  if (value === undefined || value === null || value === '') return '—';
  if (Array.isArray(value)) return value.map((entry) => typeof entry === 'object' ? JSON.stringify(entry) : String(entry)).join(', ') || '—';
  if (typeof value === 'object') return JSON.stringify(value);
  return String(value);
}

function formatTimestamp(value: string): string {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString();
}

export function AccessGate({ busy = false, error, initialCode = '', onVerify }: { busy?: boolean; error?: string; initialCode?: string; onVerify: (code: string) => void }) {
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const code = String(new FormData(event.currentTarget).get('code') ?? '').trim();
    if (code) onVerify(code);
  };
  return <main id="main-content" className="access-gate">
    <div className="access-gate-card">
      <span className="access-gate-icon"><KeyRound size={24} /></span>
      <div className="eyebrow"><span className="eyebrow-rule" />CLOUD WORKSPACE</div>
      <h1>Enter your invite code</h1>
      <p>This shared workspace is invite-only. Verify your code to view and edit with your assigned role.</p>
      <form onSubmit={submit} className="access-gate-form">
        <label className="field"><span>Invite code</span><input name="code" required autoFocus autoComplete="one-time-code" defaultValue={initialCode} placeholder="Paste your invite code" aria-describedby={error ? 'gate-error' : 'gate-hint'} /></label>
        {error ? <p className="access-gate-error" id="gate-error" role="alert">{error}</p> : <p className="access-gate-hint" id="gate-hint">Codes are kept in this browser session only.</p>}
        <Button type="submit" variant="primary" disabled={busy}>{busy ? 'Verifying…' : 'Verify invite'}</Button>
      </form>
      <p className="access-gate-foot"><ShieldCheck size={13} /> Your role is verified by the server, not by a reported teammate name.</p>
    </div>
  </main>;
}
