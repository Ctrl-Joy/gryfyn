import { useState, type FormEvent } from 'react';
import { useNavigate } from 'react-router-dom';
import { api, clearToken, setToken } from '../lib/api.ts';
import { Button, ErrorNote, inputClass } from '../components/ui.tsx';

export function LoginPage() {
  const navigate = useNavigate();
  const [token, setValue] = useState('');
  const [remember, setRemember] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    setToken(token.trim(), remember);
    try {
      await api('GET', '/api/v1/sessions?limit=1');
      navigate('/');
    } catch (err) {
      clearToken();
      setError((err as { status?: number }).status === 401 ? new Error('That token was not accepted.') : err);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="grid h-full place-items-center p-6">
      <form onSubmit={submit} className="w-full max-w-sm space-y-4 rounded-xl border border-white/15 bg-white/[0.03] p-6 shadow-2xl backdrop-blur">
        <div className="flex items-center gap-3">
          <img src="/favicon.svg" alt="" className="size-9" />
          <div>
            <h1 className="text-lg font-semibold tracking-[-0.03em] text-white">GRYFYN</h1>
            <p className="text-sm text-slate-400">Your <em className="accent-serif text-[1.08em]">AI software engineer</em> on NAV</p>
          </div>
        </div>
        <label className="block space-y-1.5">
          <span className="text-sm text-slate-300">API token</span>
          <input
            type="password" autoComplete="current-password" required value={token} onChange={(e) => setValue(e.target.value)}
            className={inputClass} placeholder="GRYFYN_API_TOKEN" data-testid="token-input"
          />
        </label>
        <label className="flex items-center gap-2 text-sm text-slate-400">
          <input type="checkbox" checked={remember} onChange={(e) => setRemember(e.target.checked)} className="accent-violet-500" />
          Stay signed in on this device
        </label>
        <ErrorNote error={error} />
        <Button type="submit" variant="primary" busy={busy} className="w-full" data-testid="sign-in">Sign in</Button>
        <a href="/landing/" className="block text-center text-xs text-slate-500 hover:text-white">Back to gryfyn</a>
      </form>
    </div>
  );
}
