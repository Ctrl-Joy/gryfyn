import { Loader2 } from 'lucide-react';
import type { ButtonHTMLAttributes, ReactNode } from 'react';

const cx = (...c: (string | false | null | undefined)[]) => c.filter(Boolean).join(' ');
export { cx };

type Variant = 'primary' | 'secondary' | 'danger' | 'ghost';
const VARIANTS: Record<Variant, string> = {
  primary: 'bg-violet-600 text-white hover:bg-violet-500 disabled:bg-violet-600/50',
  secondary: 'bg-slate-800 text-slate-100 hover:bg-slate-700 border border-slate-700 disabled:opacity-50',
  danger: 'bg-rose-600/90 text-white hover:bg-rose-500 disabled:opacity-50',
  ghost: 'text-slate-300 hover:bg-slate-800 hover:text-white disabled:opacity-40',
};

export function Button({ variant = 'secondary', busy, className, children, ...rest }: ButtonHTMLAttributes<HTMLButtonElement> & { variant?: Variant; busy?: boolean }) {
  return (
    <button
      {...rest}
      disabled={rest.disabled || busy}
      className={cx('inline-flex items-center justify-center gap-1.5 rounded-md px-3 py-1.5 text-sm font-medium transition-colors focus-visible:outline-2 focus-visible:outline-violet-400 disabled:cursor-not-allowed', VARIANTS[variant], className)}
    >
      {busy && <Loader2 className="size-3.5 animate-spin" aria-hidden />}
      {children}
    </button>
  );
}

const TONES: Record<string, string> = {
  green: 'bg-emerald-500/15 text-emerald-300 ring-emerald-500/30',
  blue: 'bg-sky-500/15 text-sky-300 ring-sky-500/30',
  amber: 'bg-amber-500/15 text-amber-300 ring-amber-500/30',
  red: 'bg-rose-500/15 text-rose-300 ring-rose-500/30',
  violet: 'bg-violet-500/15 text-violet-300 ring-violet-500/30',
  slate: 'bg-slate-500/15 text-slate-300 ring-slate-500/30',
};
export function Badge({ tone = 'slate', children, ...rest }: { tone?: keyof typeof TONES; children: ReactNode; 'data-testid'?: string }) {
  return <span {...rest} className={cx('inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-xs font-medium ring-1 ring-inset', TONES[tone])}>{children}</span>;
}

const STATUS_TONE: Record<string, keyof typeof TONES> = {
  ready: 'green', running: 'violet', pending: 'blue', provisioning: 'blue', pausing: 'amber', paused: 'amber', resuming: 'blue',
  stopping: 'slate', stopped: 'slate', failed: 'red',
};
export function StatusBadge({ status }: { status: string }) {
  return (
    <Badge tone={STATUS_TONE[status] ?? 'slate'} data-testid="session-status">
      {status === 'running' && <span className="size-1.5 animate-pulse rounded-full bg-violet-300" aria-hidden />}
      {status}
    </Badge>
  );
}

export function Card({ title, actions, children, className, ...rest }: { title?: ReactNode; actions?: ReactNode; children: ReactNode; className?: string; 'data-testid'?: string }) {
  return (
    <section {...rest} className={cx('rounded-lg border border-slate-800 bg-slate-900/60', className)}>
      {(title || actions) && (
        <header className="flex items-center justify-between gap-2 border-b border-slate-800 px-3 py-2">
          <h2 className="text-xs font-semibold uppercase tracking-wide text-slate-400">{title}</h2>
          {actions}
        </header>
      )}
      <div className="p-3">{children}</div>
    </section>
  );
}

export function Spinner({ label }: { label?: string }) {
  return <div className="flex items-center gap-2 text-sm text-slate-400"><Loader2 className="size-4 animate-spin" aria-hidden />{label}</div>;
}

export function ErrorNote({ error }: { error: unknown }) {
  if (!error) return null;
  return <p role="alert" className="rounded-md border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-sm text-rose-200">{error instanceof Error ? error.message : String(error)}</p>;
}

export const inputClass = 'w-full rounded-md border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-slate-100 placeholder:text-slate-500 focus:border-violet-500 focus:outline-none focus:ring-1 focus:ring-violet-500';

const DOT: Record<string, string> = {
  running: 'bg-violet-400 animate-pulse', ready: 'bg-emerald-400', pending: 'bg-sky-400', provisioning: 'bg-sky-400 animate-pulse',
  resuming: 'bg-sky-400', pausing: 'bg-amber-400', paused: 'bg-amber-400/70', stopping: 'bg-slate-500', stopped: 'bg-slate-600', failed: 'bg-rose-500',
};
export const StatusDot = ({ status }: { status: string }) => <span className={cx('size-2 shrink-0 rounded-full', DOT[status] ?? 'bg-slate-600')} title={status} aria-label={status} />;
