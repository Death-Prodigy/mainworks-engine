// The exclusive lock on inherited fd 3 that host accounts and verification slots take: flock(1) on
// Linux; on macOS, which has flock(2) but no flock command, the same call from Python. Either way the
// lock belongs to the open file description the caller keeps, so it holds after the helper exits and
// the kernel drops it when the caller dies. Exit 1: the lock is held elsewhere.
const darwinFlock = 'import fcntl, sys, time\nwait = float(sys.argv[1]); end = time.time() + wait\nwhile True:\n    try:\n        fcntl.flock(3, fcntl.LOCK_EX | fcntl.LOCK_NB); sys.exit(0)\n    except BlockingIOError:\n        if wait < 0 or time.time() >= end: sys.exit(1)\n        time.sleep(0.1)';

/** The command that locks fd 3 exclusively: at once (`waitSeconds` null) or within `waitSeconds`. */
export function flockCommand(waitSeconds: number | null, platform: string = process.platform): [string, string[]] {
  if (platform === 'darwin') return ['/usr/bin/python3', ['-I', '-S', '-c', darwinFlock, String(waitSeconds ?? -1)]];
  return ['flock', ['--exclusive', ...(waitSeconds === null ? ['--nonblock'] : ['--wait', String(waitSeconds)]), '3']];
}
