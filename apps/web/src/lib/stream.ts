// A session's live event stream. EventSource cannot send an Authorization header, so this reads the SSE response
// with fetch, keeps the last event id, and reconnects from it (the server resumes with Last-Event-ID), so a dropped
// connection never loses or repeats an event.
import { useEffect, useRef, useState } from 'react';
import { authHeader, type SessionEvent } from './api.ts';

export type StreamState = 'connecting' | 'live' | 'reconnecting';

export function useSessionEvents(sessionId: string, onEvent?: (e: SessionEvent) => void): { events: SessionEvent[]; state: StreamState } {
  const [events, setEvents] = useState<SessionEvent[]>([]);
  const [state, setState] = useState<StreamState>('connecting');
  const cb = useRef(onEvent);
  cb.current = onEvent;

  useEffect(() => {
    setEvents([]);
    setState('connecting');
    const ctrl = new AbortController();
    let last = '0';
    let delay = 500;
    let pending: SessionEvent[] = [];
    let frame = 0;
    const flush = () => { frame = 0; const batch = pending; pending = []; setEvents((cur) => cur.concat(batch)); };

    const run = async () => {
      while (!ctrl.signal.aborted) {
        try {
          const res = await fetch(`/api/v1/sessions/${sessionId}/stream`, { headers: { ...authHeader(), accept: 'text/event-stream', 'last-event-id': last }, signal: ctrl.signal });
          if (!res.ok || !res.body) throw new Error(`stream ${res.status}`);
          setState('live');
          delay = 500;
          const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
          let buf = '';
          for (;;) {
            const { value, done } = await reader.read();
            if (done) break;
            buf += value;
            let i: number;
            while ((i = buf.indexOf('\n\n')) >= 0) {
              const block = buf.slice(0, i);
              buf = buf.slice(i + 2);
              const data = block.split('\n').filter((l) => l.startsWith('data: ')).map((l) => l.slice(6)).join('\n');
              if (!data) continue;
              const ev = JSON.parse(data) as SessionEvent;
              if (Number(ev.id) <= Number(last)) continue;
              last = ev.id;
              pending.push(ev);
              cb.current?.(ev);
              if (!frame) frame = requestAnimationFrame(flush);
            }
          }
        } catch {
          if (ctrl.signal.aborted) return;
        }
        setState('reconnecting');
        await new Promise((r) => setTimeout(r, delay));
        delay = Math.min(delay * 2, 10_000);
      }
    };
    void run();
    return () => { ctrl.abort(); if (frame) cancelAnimationFrame(frame); };
  }, [sessionId]);

  return { events, state };
}
