import { QueryClient, QueryClientProvider, useQuery } from '@tanstack/react-query';
import { StrictMode, useEffect, useMemo, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { Navigate, NavLink, Outlet, RouterProvider, createBrowserRouter, useNavigate, useParams } from 'react-router-dom';
import { LogOut, PanelLeftClose, PanelLeftOpen, Plus, Search, Workflow, List } from 'lucide-react';
import './index.css';
import { ApiError, api, clearToken, getToken, type Session } from './lib/api.ts';
import { ago } from './lib/format.ts';
import { StatusDot, cx } from './components/ui.tsx';
import { LoginPage } from './pages/Login.tsx';
import { HomePage } from './pages/Home.tsx';
import { SessionsPage } from './pages/Sessions.tsx';
import { SessionPage } from './pages/Session.tsx';
import { AutomationsPage } from './pages/Automations.tsx';
import { AutomationPage } from './pages/Automation.tsx';

const queryClient = new QueryClient({
  defaultOptions: {
    queries: { retry: (n, e) => !(e instanceof ApiError && e.status < 500) && n < 2, refetchOnWindowFocus: false, staleTime: 2000 },
  },
});


function Sidebar({ collapsed, onToggle }: { collapsed: boolean; onToggle: () => void }) {
  const navigate = useNavigate();
  const { id } = useParams();
  const [q, setQ] = useState('');
  const sessions = useQuery({ queryKey: ['sessions', 'sidebar'], queryFn: () => api<{ items: Session[] }>('GET', '/api/v1/sessions?top=1&limit=100'), refetchInterval: 5000 });
  const groups = useMemo(() => {
    const items = (sessions.data?.items ?? []).filter((s) => !q || `${s.title} ${s.id} ${s.repoUrl ?? ''}`.toLowerCase().includes(q.toLowerCase()));
    const live = items.filter((s) => !['stopped', 'failed', 'paused'].includes(s.status));
    const rest = items.filter((s) => ['stopped', 'failed', 'paused'].includes(s.status));
    return [['Active', live], ['Earlier', rest]] as const;
  }, [sessions.data, q]);

  if (collapsed) {
    return (
      <aside className="flex w-12 shrink-0 flex-col items-center gap-2 border-r border-white/5 bg-slate-950 py-3">
        <button onClick={onToggle} className="rounded-md p-1.5 text-slate-400 hover:bg-white/5 hover:text-white" aria-label="Expand sidebar"><PanelLeftOpen className="size-4" /></button>
        <button onClick={() => navigate('/')} className="btn-solid rounded-md p-1.5" aria-label="New session"><Plus className="size-4" /></button>
      </aside>
    );
  }
  const link = ({ isActive }: { isActive: boolean }) => cx('flex items-center gap-2 rounded-md px-2 py-1.5 text-sm', isActive ? 'bg-white/10 text-white' : 'text-slate-400 hover:bg-white/5 hover:text-white');
  return (
    <aside className="flex w-64 shrink-0 flex-col border-r border-white/5 bg-slate-950" data-testid="sidebar">
      <div className="flex items-center gap-2 px-3 pb-2 pt-3">
        <NavLink to="/" className="flex items-center gap-2 font-semibold tracking-wide text-white"><img src="/favicon.svg" alt="" className="size-6" />GRYFYN</NavLink>
        <button onClick={onToggle} className="ml-auto rounded-md p-1 text-slate-500 hover:bg-white/5 hover:text-white" aria-label="Collapse sidebar"><PanelLeftClose className="size-4" /></button>
      </div>
      <div className="space-y-2 px-3">
        <button onClick={() => navigate('/')} className="btn-solid flex w-full items-center gap-2 rounded-md px-3 py-2 text-sm font-medium" data-testid="new-session">
          <Plus className="size-4" aria-hidden />New session
        </button>
        <label className="flex items-center gap-2 rounded-md border border-white/5 bg-white/[0.03] px-2 py-1.5 text-sm text-slate-400 focus-within:border-violet-500/50">
          <Search className="size-3.5" aria-hidden />
          <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search sessions" className="w-full bg-transparent text-slate-200 placeholder:text-slate-500 focus:outline-none" />
        </label>
      </div>
      <nav className="mt-3 min-h-0 flex-1 space-y-4 overflow-y-auto px-2 scroll-thin" data-testid="session-list">
        {groups.map(([label, items]) => items.length > 0 && (
          <div key={label}>
            <p className="px-2 pb-1 text-[11px] font-medium uppercase tracking-wider text-slate-500">{label}</p>
            <ul className="space-y-0.5">
              {items.map((s) => (
                <li key={s.id}>
                  <NavLink to={`/sessions/${s.id}`} className={cx('group flex items-center gap-2 rounded-md px-2 py-1.5', s.id === id ? 'bg-white/10' : 'hover:bg-white/5')}>
                    <StatusDot status={s.status} />
                    <span className={cx('min-w-0 flex-1 truncate text-sm', s.id === id ? 'text-white' : 'text-slate-300')}>{s.title}</span>
                    <span className="hidden text-[10px] text-slate-600 group-hover:inline">{ago(s.updatedAt)}</span>
                  </NavLink>
                </li>
              ))}
            </ul>
          </div>
        ))}
        {sessions.data && sessions.data.items.length === 0 && <p className="px-2 text-xs text-slate-500">No sessions yet.</p>}
      </nav>
      <div className="space-y-0.5 border-t border-white/5 p-2">
        <NavLink to="/sessions" className={link}><List className="size-4" aria-hidden />All sessions</NavLink>
        <NavLink to="/automations" className={link}><Workflow className="size-4" aria-hidden />Automations</NavLink>
        <button className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-sm text-slate-400 hover:bg-white/5 hover:text-white"
          onClick={() => { clearToken(); queryClient.clear(); navigate('/login'); }}>
          <LogOut className="size-4" aria-hidden />Sign out
        </button>
      </div>
    </aside>
  );
}

function Shell() {
  const navigate = useNavigate();
  const [authed, setAuthed] = useState(!!getToken());
  const [collapsed, setCollapsed] = useState(() => { try { return localStorage.getItem('gryfyn.sidebar') === 'collapsed'; } catch { return false; } });
  useEffect(() => {
    const out = () => { clearToken(); queryClient.clear(); setAuthed(false); navigate('/login'); };
    window.addEventListener('gryfyn:unauthorized', out);
    return () => window.removeEventListener('gryfyn:unauthorized', out);
  }, [navigate]);
  if (!authed && !getToken()) {
    // Visitors who are not signed in see the public landing page; deep links go to sign-in.
    if (location.pathname === '/') { location.replace('/landing/'); return null; }
    return <Navigate to="/login" replace />;
  }
  const toggle = () => setCollapsed((c) => { try { localStorage.setItem('gryfyn.sidebar', c ? 'open' : 'collapsed'); } catch { /* ignore */ } return !c; });
  return (
    <div className="flex h-full">
      <Sidebar collapsed={collapsed} onToggle={toggle} />
      <main className="min-w-0 flex-1 overflow-auto scroll-thin"><Outlet /></main>
    </div>
  );
}

const router = createBrowserRouter([
  { path: '/login', element: <LoginPage /> },
  {
    element: <Shell />,
    children: [
      { path: '/', element: <HomePage /> },
      { path: '/sessions', element: <SessionsPage /> },
      { path: '/sessions/:id', element: <SessionPage /> },
      { path: '/automations', element: <AutomationsPage /> },
      { path: '/automations/:id', element: <AutomationPage /> },
      { path: '*', element: <Navigate to="/" replace /> },
    ],
  },
]);

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <QueryClientProvider client={queryClient}><RouterProvider router={router} /></QueryClientProvider>
  </StrictMode>,
);
