// Silence only wait’s signal diagnostic: killing the sleep before its shell handles TERM
// otherwise appends "Terminated" to the fixture’s exact 100-line workload (GY-4561).
// 100 lines in pure sh (no Node startup latency under host load), then waits for SIGTERM (or exits 3) without ever listening.
export const printer = (exit: boolean) => exit
  ? 'i=1; while [ "$i" -le 100 ]; do printf "serve line %d\\n" "$i"; i=$((i + 1)); done; exit 3\n'
  : 'trap \'kill $pid 2>/dev/null; exit 0\' TERM INT\ni=1; while [ "$i" -le 100 ]; do printf "serve line %d\\n" "$i"; i=$((i + 1)); done\nsleep 60 >/dev/null 2>&1 &\npid=$!\nwait "$pid" 2>/dev/null\n';
