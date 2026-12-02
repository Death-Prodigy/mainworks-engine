import { useEffect, useRef, useState } from 'react';

const columns = 120, rows = 36;
type Session = { account: string | null; runtime: string | null; pane: string | null; state: string; since?: string | null };

export interface TerminalHandle {
  /** One line as bracketed paste plus Enter, as typing it; false when this page cannot type. */
  typeLine(text: string): boolean;
  /** Upload files (an image to attach) and paste their saved path into the pane, waiting out a
   *  (re)connect; resolves false when this session cannot type into the pane. */
  attach(files: File[]): Promise<boolean>;
  /** Focus the terminal when writable and nothing else holds focus (e.g. after unhiding the Live session tab). */
  focus(): void;
}
const noHandle: TerminalHandle = { typeLine: () => false, attach: async () => false, focus: () => {} };

// xterm.js loads from the CDN at a pinned exact version, checked by its hash, only on a page that
// shows a terminal: never an npm dependency of the dashboard bundle.
const xterm = 'https://cdn.jsdelivr.net/npm/@xterm/xterm@6.0.0';
/** The part of xterm.js's Terminal this page uses. */
type TerminalClass = new (options: Record<string, unknown>) => {
  open(host: HTMLElement): void; focus(): void; write(data: Uint8Array | string, callback?: () => void): void; reset(): void; resize(cols: number, rows: number): void;
  cols: number; rows: number; getSelection(): string; paste(data: string): void; scrollLines(lines: number): void; scrollToBottom(): void;
  buffer: { active: { viewportY: number; baseY: number } };
  attachCustomKeyEventHandler(handler: (event: KeyboardEvent) => boolean): void; dispose(): void;
  onData(listener: (data: string) => void): { dispose(): void };
};
/**
 * The master's program may switch its pane to the alternate screen (DEC 47/1047/1049), where a
 * terminal has no scrollback: the history the page was sent would be locked away and the wheel
 * would type arrows into the pane instead of scrolling (GY-3308). The switches are dropped from the
 * stream, so the pane's redraws land in the normal buffer and one stream stays one scrollable
 * history. Bytes are filtered as bytes: the stream is UTF-8, never decoded here.
 */
const withoutAlternateScreen = (data: string) => data.replace(/\x1b\[\?(?:47|1047|1049)[hl]/g, '');
const bytesWithoutAlternateScreen = (bytes: Uint8Array) => {
  const kept = new Uint8Array(bytes.length); let length = 0;
  for (let i = 0; i < bytes.length;) {
    let skip = -1; // ESC [ ? <digits> h|l — a private mode switch; the alternate screen's codes go.
    if (bytes[i] === 0x1b && bytes[i + 1] === 0x5b && bytes[i + 2] === 0x3f) {
      let digits = i + 3;
      while (digits < bytes.length && bytes[digits]! >= 0x30 && bytes[digits]! <= 0x39) digits++;
      if ((bytes[digits] === 0x68 || bytes[digits] === 0x6c) && ['47', '1047', '1049'].includes(String.fromCharCode(...bytes.subarray(i + 3, digits)))) skip = digits + 1;
    }
    if (skip < 0) { kept[length++] = bytes[i]!; i++; } else i = skip;
  }
  return kept.subarray(0, length);
};
let loading: Promise<TerminalClass> | undefined;
const loadTerminal = () => loading ??= new Promise((done, fail) => {
  const style = Object.assign(document.createElement('link'), { rel: 'stylesheet', href: `${xterm}/css/xterm.css`,
    integrity: 'sha384-n2n7twoohnW+d3myBKaUgl7DSiwidw6MkQy9oesGzkPpMjejKRR3XlnD+5yCdtBD', crossOrigin: 'anonymous' });
  const script = Object.assign(document.createElement('script'), { src: `${xterm}/lib/xterm.js`,
    integrity: 'sha384-f/1U6Z9wM4D71a5eRXEZnyOTMOvjqxr2XLwh+Go1OvIl3L3tOcvUrzudnhbECwl4', crossOrigin: 'anonymous',
    onload: () => done((globalThis as unknown as { Terminal: TerminalClass }).Terminal),
    onerror: () => { loading = undefined; fail(new Error('xterm.js did not load')); } });
  document.head.append(style, script);
});

/**
 * The master pane's live terminal (GY-3211), over the control plane's /api/terminal WebSocket; workers
 * run headless and show their run log on the item page instead (GY-3259). The server decides who may type —
 * the operator or an invited maintainer, on the master's pane — and says so in its first message; everyone else
 * watches. Unmounting closes the socket, which detaches without stopping the pane.
 */
export default function LiveTerminal({ token, label, onSession, handle }: { token: string; label: string; onSession?: (session: Session | null, mode: string, reason: string) => void; handle?: (api: TerminalHandle | null) => void }) {
  const host = useRef<HTMLDivElement>(null);
  const section = useRef<HTMLElement>(null);
  const sendKey = useRef<(key: string) => void>(() => {});
  const handleRef = useRef<TerminalHandle>(noHandle);
  const [state, setState] = useState('connecting');
  const [session, setSession] = useState<Session | null>(null);
  const [reason, setReason] = useState('');
  const reported = useRef(onSession);
  reported.current = onSession;
  useEffect(() => { reported.current?.(session, state, reason); }, [session, state, reason]);
  useEffect(() => {
    setSession(null); setReason(''); setState('connecting');
    if (!token) { setReason('Sign in to see the terminal.'); setState('refused'); return; }
    let live = true, stop = () => {};
    loadTerminal().then(Terminal => {
      if (!live) return;
      const terminal = new Terminal({ cols: columns, rows, scrollback: 5000, convertEol: false, cursorBlink: true, fontSize: 13 });
      terminal.open(host.current!);
      let socket: WebSocket, reconnect: ReturnType<typeof setTimeout> | undefined, delay = 250, unanswered: ReturnType<typeof setTimeout> | undefined;
      let writable = false, doubted = false, viewOnly = false, gone = false;
      // GY-4207 / GY-4357: after a pane change or dropped terminal, hold any scrollback and reset
      // in-place via CSI (\x1b[r\x1b[3J\x1b[2J\x1b[H\x1b[0m\x1b[?2004l) inside the same FIFO write
      // as the new pane's first live frame. Unlike RIS (\x1bc), this clears scrollback, viewport,
      // scroll region and attributes without firing xterm's onBufferActivate -> DomRenderer.clear(),
      // so .xterm-rows never wipes to "" before the next animation frame paints.
      let activePane: string | null = null, pendingReset = false, pendingScrollback: string | null = null;
      const encoder = new TextEncoder();
      // Images attached while the pane (re)connects wait for it rather than being dropped.
      let held: { files: File[]; done: (sent: boolean) => void }[] = [];
      const release = (sent: boolean) => { const waiting = held; held = []; for (const { files, done } of waiting) { if (sent) void deliver(files, ''); done(sent); } };
      const send = (value: unknown) => { if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify(value)); };
      const input = (data: string) => { if (writable) send({ type: 'input', data }); };
      sendKey.current = key => { input(key); terminal.focus(); };
      /** Scrolls the view by LINES. A scroll that lands on the bottom row must resume following
       *  live output: xterm clears its held-view state only when the buffer itself scrolls onto the
       *  last line, so a scroll arriving there steps one line off and back (GY-3308). */
      const scrollBy = (lines: number) => {
        if (lines > 0 && terminal.buffer.active.viewportY + lines >= terminal.buffer.active.baseY) { terminal.scrollLines(-1); lines++; }
        terminal.scrollLines(lines);
      };
      let cell = { w: 0, h: 0 }, resized = false;
      const fit = () => {
        if (!host.current || !section.current) return;
        const screen = host.current.querySelector('.xterm-screen')?.getBoundingClientRect();
        if (!screen?.width || !screen.height) return;
        // xterm 6's scrollbar overlays the text: the columns take the container's whole width (GY-3313),
        // measured unrounded, since clientWidth rounds a fractional width up past the edge. The width
        // reads the fluid section, never the host, whose width is pinned to whole cells below.
        const box = host.current.getBoundingClientRect(), fluid = section.current.getBoundingClientRect();
        // The cell size is adopted only from a render that followed the last resize (or the first
        // one), so the pair (screen, cols) is consistent; a late webfont load changes it and is
        // picked up on the next settled render.
        if (!resized) { cell = { w: screen.width / terminal.cols, h: screen.height / terminal.rows }; }
        if (!cell.w || !cell.h) return;
        // The half-pixel tolerance keeps the width snap below stable across the observer's own refits.
        const cols = Math.max(10, Math.min(500, Math.floor((fluid.width + 0.5) / cell.w)));
        const rows = Math.max(10, Math.min(500, Math.floor(box.height / cell.h)));
        resized = cols !== terminal.cols || rows !== terminal.rows;
        if (resized) terminal.resize(cols, rows);
        // The host snaps to whole cells, so the drawing meets the container's right edge exactly on
        // every width instead of leaving a fractional column (up to a whole cell) of empty host.
        const snap = Math.round(cols * cell.w);
        if (Math.abs(snap - box.width) >= 1) host.current.style.width = `${snap}px`;
        send({ type: 'resize', cols, rows });
      };
      const connect = () => {
        if (!live) return;
        writable = false;
        let opened = false, refused = false;
        const query = new URLSearchParams({ cols: String(terminal.cols), rows: String(terminal.rows) });
        const attempt = socket = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/api/terminal?${query}`, ['graphyard', token]);
        socket.binaryType = 'arraybuffer';
        // GY-4404: an attempt whose upgrade is never answered is closed and retried, never waited on for
        // good: nothing else ever closes it, so the terminal sat at 'reconnecting' after a drop.
        // GY-4495: only an unanswered upgrade. Once the server answers, its hello may land after this
        // deadline; closing that working socket counted a reconnect no drop caused, dropped the held
        // scrollback and sent the retry into the same 2 s race.
        // GY-4598: retry directly from the deadline instead of waiting for attempt.onclose and another
        // backoff delay, and cap the first unanswered-upgrade wait at 1 s (growing with backoff as
        // delay * 2). That cuts the client wait on a held first reconnect from 2.75 s (250 + 2000 + 500)
        // to 1.25 s (250 + 1000) and never stalls if a hung CONNECTING socket's close() is slow.
        clearTimeout(unanswered);
        unanswered = setTimeout(() => {
          if (!live || attempt.readyState !== WebSocket.CONNECTING) return;
          attempt.onopen = attempt.onmessage = attempt.onclose = null;
          attempt.close();
          delay = Math.min(2000, delay * 2);
          connect();
        }, Math.max(1000, delay * 2));
        socket.onopen = () => { opened = true; doubted = false; };
        socket.onmessage = event => {
          if (!live) return;
          if (typeof event.data === 'string') {
            const message = JSON.parse(event.data);
            if (message.refused) { refused = gone = true; writable = false; release(false); setReason(message.refused); setState('refused'); return; }
            if (message.type === 'scrollback') { pendingReset = true; pendingScrollback = withoutAlternateScreen(message.data.replace(/\r?\n/g, '\r\n')); return; }
            if (message.note) { setReason(message.note); return; }
            if (message.session) {
              const nextPane = message.session.pane ?? null;
              if (nextPane && nextPane !== activePane) { pendingReset = true; if (activePane !== null) pendingScrollback = null; }
              activePane = nextPane;
              // A late terminal opening can pair the vanished pane with its old working state.
              // No pane can be working; keep explicit reasons such as rate limits intact.
              setSession(!nextPane && message.session.state === 'working'
                ? { ...message.session, state: 'absent' } : message.session);
            }
            if (message.mode) {
              writable = message.mode === 'control' && !!message.session?.pane; viewOnly = !writable; setState(message.mode); setReason(''); delay = 250;
              release(writable);
              fit();
              // The pane takes focus only when nothing else has it: a late hello never pulls focus off a tab or box.
              if (writable && message.type === 'hello' && (!document.activeElement || document.activeElement === document.body)) terminal.focus();
            }
            return;
          }
          const frame = bytesWithoutAlternateScreen(new Uint8Array(event.data));
          if (pendingReset) {
            const prefix = encoder.encode(`\x1b[r\x1b[3J\x1b[2J\x1b[H\x1b[0m\x1b[?2004l${pendingScrollback ?? ''}`);
            pendingReset = false; pendingScrollback = null;
            const combined = new Uint8Array(prefix.length + frame.length);
            combined.set(prefix); combined.set(frame, prefix.length);
            // CSI erases the buffer but does not clear xterm's held viewport. An old
            // pane scroll can land while this replacement is queued; follow only after
            // xterm has parsed the new history and screen, including its new base row.
            terminal.write(combined, () => terminal.scrollToBottom());
          } else terminal.write(frame);
        };
        socket.onclose = async () => {
          clearTimeout(unanswered);
          writable = false;
          pendingReset = true; pendingScrollback = null;
          if (!live || refused) return;
          // Browsers hide HTTP upgrade refusal details. Distinguish an unavailable
          // terminal from an offline server before deciding whether to retry.
          if (!opened) {
            const response = await fetch('/api/status', { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(1500) }).catch(() => null);
            if (!live) return;
            if (response && response.status < 500) {
              // A socket that failed while the network was down answers this check once it is back,
              // looking refused: one more attempt, on the network the check just reached, decides (GY-3368).
              if (!doubted) { doubted = true; connect(); return; }
              setReason('Not available: sign in, and check the session still has a pane.'); gone = true; release(false); setState('refused'); return;
            }
          }
          // GY-4560: only a lost connection is a reconnect. A first upgrade retried after its deadline
          // (a loaded host) or failure is still connecting; calling it reconnecting counted a
          // reconnect no drop caused, and master-page-ux saw 4 after its third drop.
          setState(current => current === 'connecting' ? current : 'reconnecting');
          reconnect = setTimeout(() => { reconnect = undefined; connect(); }, delay); delay = Math.min(2000, delay * 2);
        };
      };
      // Text goes in as one bracketed paste, never a raw ^V; a file or image is uploaded and its saved path pasted.
      const deliver = async (files: File[], pasted: string) => {
        // A paste that cannot be delivered says why: a read-only viewer, or a terminal still (re)connecting.
        if (!writable) { setReason(socket?.readyState === WebSocket.OPEN ? 'Paste refused: view only' : 'Not pasted: the terminal is reconnecting; paste again once it says you can type'); return; }
        for (const file of files) {
          if (file.size > 20 * 1024 * 1024) { setReason('Not pasted: files are limited to 20 MB'); continue; }
          const data = await new Promise<string>(done => { const reader = new FileReader(); reader.onload = () => done(String(reader.result).split(',')[1] ?? ''); reader.readAsDataURL(file); });
          send({ type: 'upload', name: file.name || 'file', data });
        }
        if (pasted) input(`\x1b[200~${pasted.replace(/\x1b/g, '').replace(/\r?\n/g, '\r')}\x1b[201~`);
        terminal.focus();
      };
      const paste = (event: ClipboardEvent) => { event.preventDefault(); event.stopPropagation(); void deliver([...event.clipboardData?.files ?? []], event.clipboardData?.getData('text/plain') ?? ''); };
      const drop = (event: DragEvent) => { event.preventDefault(); void deliver([...event.dataTransfer?.files ?? []], ''); };
      const over = (event: DragEvent) => event.preventDefault();
      // The page's message box (GY-3602): one line as a bracketed paste with Enter, and attached images.
      handleRef.current = {
        typeLine: line => { if (!writable) return false; input(`\x1b[200~${line.replace(/\x1b/g, '').replace(/\r?\n/g, ' ')}\x1b[201~`); input('\r'); terminal.focus(); return true; },
        attach: files => {
          if (writable) { void deliver(files, ''); return Promise.resolve(true); }
          if (viewOnly || gone) return Promise.resolve(false);
          return new Promise(done => { held.push({ files, done }); });
        },
        focus: () => { if (writable && (!document.activeElement || document.activeElement === document.body)) terminal.focus(); },
      };
      handle?.(handleRef.current);
      const readClipboard = async () => {
        try {
          const files: File[] = []; let pasted = '';
          for (const item of await navigator.clipboard.read()) for (const type of item.types) {
            const blob = await item.getType(type);
            if (type === 'text/plain') pasted = await blob.text(); else if (type.startsWith('image/')) files.push(new File([blob], `image.${type.slice(6)}`, { type }));
          }
          await deliver(files, files.length ? '' : pasted);
        } catch { setReason('Clipboard access unavailable. Use Ctrl/Cmd+V.'); }
      };
      terminal.attachCustomKeyEventHandler(event => {
        // Shift+PageUp/PageDown walk the history: xterm binds no scroll keys of its own (GY-3308).
        if (event.type === 'keydown' && event.shiftKey && (event.key === 'PageUp' || event.key === 'PageDown')) {
          event.preventDefault(); scrollBy(event.key === 'PageUp' ? -(terminal.rows - 1) : terminal.rows - 1); return false;
        }
        // Ctrl/Cmd+V (with or without Shift) is left to the browser, whose paste event the page handles above.
        if ((event.ctrlKey || event.metaKey) && event.key.toUpperCase() === 'V') return false;
        if ((event.ctrlKey || event.metaKey) && event.shiftKey && event.key.toUpperCase() === 'C' && navigator.clipboard) {
          if (event.type === 'keydown') void navigator.clipboard.writeText(terminal.getSelection()).catch(() => setReason('Use your browser’s Copy command.'));
          event.preventDefault(); return false;
        }
        return true;
      });
      // A finger drag scrolls the history, as every phone reader expects: the screen has no wheel
      // and no PageUp (GY-3308). The pane itself is untouched; this moves only the view.
      let fingerY = 0;
      const touchStart = (event: TouchEvent) => { fingerY = event.touches[0]?.clientY ?? fingerY; };
      const touchMove = (event: TouchEvent) => {
        const y = event.touches[0]?.clientY;
        if (y === undefined) return;
        const cell = element.querySelector('.xterm-rows')?.firstElementChild?.getBoundingClientRect().height || 16;
        const lines = Math.round((fingerY - y) / cell);
        if (!lines) return;
        fingerY = y; scrollBy(lines); event.preventDefault();
      };
      const context = (event: MouseEvent) => { if (event.shiftKey || !navigator.clipboard) return; event.preventDefault(); void readClipboard(); };
      const element = host.current!;
      element.addEventListener('paste', paste, true); element.addEventListener('drop', drop); element.addEventListener('dragover', over); element.addEventListener('contextmenu', context);
      element.addEventListener('touchstart', touchStart, { passive: true }); element.addEventListener('touchmove', touchMove, { passive: false });
      const typing = terminal.onData(input);
      const observer = new ResizeObserver(fit); observer.observe(section.current!);
      // Back on the page after another tab or app sized the pane, the pane is fitted to this page again (GY-3313).
      const visible = () => { if (document.visibilityState === 'visible') fit(); };
      const onOnline = () => { if (!live || !reconnect) return; clearTimeout(reconnect); reconnect = undefined; delay = 250; connect(); };
      window.addEventListener('resize', fit); document.addEventListener('visibilitychange', visible); window.addEventListener('online', onOnline);
      fit(); connect();
      stop = () => {
        release(false); clearTimeout(reconnect); clearTimeout(unanswered); reconnect = undefined; observer.disconnect(); window.removeEventListener('resize', fit); document.removeEventListener('visibilitychange', visible); window.removeEventListener('online', onOnline);
        element.removeEventListener('paste', paste, true); element.removeEventListener('drop', drop); element.removeEventListener('dragover', over); element.removeEventListener('contextmenu', context);
        element.removeEventListener('touchstart', touchStart); element.removeEventListener('touchmove', touchMove);
        typing.dispose(); socket.close(); terminal.dispose(); sendKey.current = () => {}; handleRef.current = noHandle; handle?.(null);
      };
    }, () => { if (live) { setReason('xterm.js did not load. Reload to try again.'); setState('refused'); } });
    return () => { live = false; stop(); };
  }, [token]);
  return <section ref={section} className={`live-terminal${session?.state === 'working' ? ' working' : ''}`} aria-label={label} data-terminal={state}>
    <div className="terminal-info" role="status">
      {session && <span className="terminal-session" title={`${session.account ?? 'Account unknown'} · ${session.runtime ?? 'Runtime unknown'} · ${session.pane ?? 'No pane'}`}>{session.state === 'absent' ? 'Lead is restarting…' : `${session.state.charAt(0).toUpperCase()}${session.state.slice(1)}`}</span>}
      <span>{state === 'connecting' ? 'Connecting…' : state === 'reconnecting' ? 'Reconnecting…' : state === 'control' ? 'You can type here' : state === 'observe' ? 'View only' : reason}</span>
      {reason && state !== 'refused' && <span>{reason}</span>}
    </div>
    <div ref={host} className="terminal-host"/>
    <div className="terminal-keys" role="group" aria-label="Terminal keys">
      {([['Esc', '\x1b'], ['Tab', '\t'], ['Ctrl-C', '\x03'], ['←', '\x1b[D'], ['↓', '\x1b[B'], ['↑', '\x1b[A'], ['→', '\x1b[C'], ['Enter', '\r']] as const).map(([name, key]) =>
        <button type="button" key={name} disabled={state !== 'control' || !session?.pane} onPointerDown={event => event.preventDefault()} onClick={() => sendKey.current(key)}>{name}</button>)}
    </div>
  </section>;
}
