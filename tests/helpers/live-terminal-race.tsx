import { createRoot } from 'react-dom/client';
import { flushSync } from 'react-dom';
import { Terminal } from '@xterm/xterm';
import LiveTerminal from '../../web/components/live-terminal';

// Exercise the real component, React and xterm. Only the transport and its scheduling are seams:
// answer the upgrade, fire the unanswered deadline, then deliver hello/scrollback/live output.
export async function race() {
  const deadlines = new Map<number, () => void>();
  const timers = window.setTimeout;
  window.setTimeout = ((callback: () => void, ms: number, ...args: unknown[]) => {
    if (ms === 2000 || ms === 250) { deadlines.set(ms, callback); return -ms; }
    return timers(callback, ms, ...args);
  }) as typeof window.setTimeout;
  const clear = window.clearTimeout;
  window.clearTimeout = id => { if (typeof id === 'number' && id < 0) deadlines.delete(-id); else clear(id); };
  const fire = (ms: number) => {
    const callback = deadlines.get(ms);
    deadlines.delete(ms);
    callback?.();
  };
  let ready!: () => void;
  const connected = new Promise<void>(resolve => { ready = resolve; });
  const sockets: Socket[] = [];
  class Socket {
    static CONNECTING = 0; static OPEN = 1;
    readyState = 0;
    onopen?: () => void;
    onclose?: () => void;
    onmessage?: (event: { data: string | ArrayBuffer }) => void;
    sent: string[] = [];
    constructor() { sockets.push(this); queueMicrotask(ready); }
    send(data: string) { this.sent.push(data); }
    close() { this.readyState = 3; this.onclose?.(); }
    open() { this.readyState = 1; this.onopen?.(); }
    message(data: object | ArrayBuffer) {
      if (this.readyState === 1) this.onmessage?.({ data: data instanceof ArrayBuffer ? data : JSON.stringify(data) });
    }
  }
  window.WebSocket = Socket as unknown as typeof WebSocket;
  let terminal!: Terminal;
  const append = document.head.append.bind(document.head);
  document.head.append = (...nodes) => {
    const script = nodes.find(node => node instanceof HTMLScriptElement) as HTMLScriptElement | undefined;
    if (!script?.src.includes('@xterm/xterm')) { append(...nodes); return; }
    (globalThis as any).Terminal = class extends Terminal {
      constructor(options: any) { super(options); terminal = this; }
    };
    script.onload?.(new Event('load'));
  };
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const states: string[] = [];
  const observer = new MutationObserver(changes => {
    for (const change of changes) states.push((change.target as Element).getAttribute('data-terminal')!);
  });
  observer.observe(host, { subtree: true, attributes: true, attributeFilter: ['data-terminal'] });
  flushSync(() => root.render(<LiveTerminal token="test" label="Live session" />));
  await connected;
  const socket = sockets[0]!;
  socket.open();
  fire(2000);
  // On the old code the deadline closes the answered socket and queues this spurious retry.
  fire(250);
  flushSync(() => socket.message({ type: 'hello', mode: 'control', session: { pane: 'w1:master', state: 'idle' } }));
  socket.message({ type: 'scrollback', data: 'output held behind the late hello\n' });
  socket.message(new TextEncoder().encode('live output').buffer);
  // Drain xterm's real write queue and render frame, without a sleep or polling loop.
  await new Promise<void>(resolve => terminal.write('', resolve));
  await new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
  const result = {
    opened: sockets.length, states: [...states],
    back: host.querySelector('.live-terminal')?.getAttribute('data-terminal') === 'control',
    output: host.querySelector('.xterm-rows')?.textContent ?? '',
  };
  // Inverse path: an actually unanswered upgrade must still close and schedule a retry.
  socket.close();
  fire(250);
  const unanswered = sockets.at(-1)!;
  fire(2000);
  const unansweredClosed = unanswered.readyState === 3;
  flushSync(() => root.unmount());
  observer.disconnect();
  return { ...result, unansweredClosed, closedOnUnmount: sockets.every(socket => socket.readyState === 3) };
}
