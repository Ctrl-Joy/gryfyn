import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { StrictMode, useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { Navigate, NavLink, Outlet, RouterProvider, createBrowserRouter, useNavigate } from 'react-router-dom';
import { Bot, LogOut, Workflow } from 'lucide-react';
import './index.css';
import { ApiError, clearToken, getToken } from './lib/api.ts';
import { cx } from './components/ui.tsx';
import { LoginPage } from './pages/Login.tsx';
import { SessionsPage } from './pages/Sessions.tsx';
import { SessionPage } from './pages/Session.tsx';
import { AutomationsPage } from './pages/Automations.tsx';
import { AutomationPage } from './pages/Automation.tsx';

const queryClient = new QueryClient({
  defaultOptions: {
    queries: { retry: (n, e) => !(e instanceof ApiError && e.status < 500) && n < 2, refetchOnWindowFocus: false, staleTime: 2000 },
  },
});

function Shell() {
  const navigate = useNavigate();
  const [authed, setAuthed] = useState(!!getToken());
  useEffect(() => {
    const out = () => { clearToken(); queryClient.clear(); setAuthed(false); navigate('/login'); };
    window.addEventListener('gryfyn:unauthorized', out);
    return () => window.removeEventListener('gryfyn:unauthorized', out);
  }, [navigate]);
  if (!authed && !getToken()) return <Navigate to="/login" replace />;
  const link = ({ isActive }: { isActive: boolean }) => cx('flex items-center gap-1.5 rounded-md px-2.5 py-1.5 text-sm', isActive ? 'bg-slate-800 text-white' : 'text-slate-400 hover:text-white');
  return (
    <div className="flex h-full flex-col">
      <header className="flex h-12 shrink-0 items-center gap-4 border-b border-slate-800 bg-slate-950/80 px-4">
        <NavLink to="/" className="flex items-center gap-2 font-semibold tracking-wide text-white">
          <img src="/favicon.svg" alt="" className="size-6" /> GRYFYN
        </NavLink>
        <nav className="flex gap-1">
          <NavLink to="/" end className={link}><Bot className="size-4" aria-hidden />Sessions</NavLink>
          <NavLink to="/automations" className={link}><Workflow className="size-4" aria-hidden />Automations</NavLink>
        </nav>
        <button
          className="ml-auto flex items-center gap-1.5 text-sm text-slate-400 hover:text-white"
          onClick={() => { clearToken(); queryClient.clear(); navigate('/login'); }}
        >
          <LogOut className="size-4" aria-hidden />Sign out
        </button>
      </header>
      <main className="min-h-0 flex-1 overflow-auto scroll-thin"><Outlet /></main>
    </div>
  );
}

const router = createBrowserRouter([
  { path: '/login', element: <LoginPage /> },
  {
    element: <Shell />,
    children: [
      { path: '/', element: <SessionsPage /> },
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
