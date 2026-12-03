#!/bin/bash
#
# Local development server with automatic reloading.
#
#   ./serve.sh [port]     (default port: 8000)
#
# - Rebuilds on save: `tsc --build --watch` (build/components/*.js, including
#   the audio worklet) and `webpack --watch` (build/components/bundle.js)
# - Serves the repository root with Python's http.server, with caching
#   disabled so the browser always loads the latest build
# - Reloads open pages once build/ or any top-level .html file changes: each
#   HTML page gets a small script that polls /__reload for the latest
#   modification time, and reloads when it has changed and settled
#
# Open e.g. http://localhost:8000/string.html (localhost counts as a secure
# context, so AudioWorklets work).  Ctrl+C stops everything.
#
# Note: webpack runs in production mode, as `npm run build-webpack` does, so
# the committed bundle.js isn't replaced by a development build.

set -euo pipefail

PORT="${1:-8000}"
cd "$(dirname "$0")"

# Stop the watchers and server together, on Ctrl+C or if any of them exits.
# (Only this script's own jobs, not its whole process group, which may include
# whatever started it.)
cleanup() {
    trap - EXIT INT TERM
    local pids
    pids=$(jobs -p)
    if [ -n "$pids" ]; then
        kill $pids 2>/dev/null || true
        wait $pids 2>/dev/null || true
    fi
}
trap cleanup EXIT INT TERM

# Run the tools directly rather than through npx, so stopping these jobs
# stops the tools themselves (npx would leave them running)
node_modules/.bin/tsc --build --watch --preserveWatchOutput &
node_modules/.bin/webpack --watch --stats minimal &

python3 - "$PORT" <<'EOF' &
import http.server
import os
import sys
import urllib.parse

PORT = int(sys.argv[1])
ROOT = os.getcwd()
RELOAD_PATH = '/__reload'
POLL_MS = 500

# Reloads only once the modification time has stopped changing between two
# polls, so a page doesn't reload partway through a multi-file build
RELOAD_SCRIPT = f'''
<script>
(() => {{
    let initial = null;
    let previous = null;
    const poll = async () => {{
        try {{
            const response = await fetch('{RELOAD_PATH}', {{ cache: 'no-store' }});
            const latest = await response.text();
            if (initial === null) {{
                initial = latest;
            }} else if (latest !== initial && latest === previous) {{
                window.location.reload();
                return;
            }}
            previous = latest;
        }} catch (err) {{
            // server restarting; keep trying
        }}
        setTimeout(poll, {POLL_MS});
    }};
    poll();
}})();
</script>
'''.encode()


def latest_mtime() -> float:
    """Most recent modification time of anything the pages load"""
    latest = 0.0
    for dirpath, _, filenames in os.walk(os.path.join(ROOT, 'build')):
        for name in filenames:
            try:
                latest = max(latest, os.path.getmtime(os.path.join(dirpath, name)))
            except FileNotFoundError:
                pass  # removed mid-build
    for name in os.listdir(ROOT):
        if name.endswith('.html'):
            latest = max(latest, os.path.getmtime(os.path.join(ROOT, name)))
    return latest


class Handler(http.server.SimpleHTTPRequestHandler):
    def do_GET(self):
        url_path = urllib.parse.urlsplit(self.path).path

        if url_path == RELOAD_PATH:
            body = str(latest_mtime()).encode()
            self.send_response(200)
            self.send_header('Content-Type', 'text/plain')
            self.send_header('Content-Length', str(len(body)))
            self.end_headers()
            self.wfile.write(body)
            return

        file_path = self.translate_path(self.path)
        if os.path.isdir(file_path) and url_path.endswith('/'):
            file_path = os.path.join(file_path, 'index.html')

        if file_path.endswith('.html') and os.path.isfile(file_path):
            with open(file_path, 'rb') as f:
                html = f.read()
            if b'</body>' in html:
                html = html.replace(b'</body>', RELOAD_SCRIPT + b'</body>', 1)
            else:
                html += RELOAD_SCRIPT
            self.send_response(200)
            self.send_header('Content-Type', 'text/html; charset=utf-8')
            self.send_header('Content-Length', str(len(html)))
            self.end_headers()
            self.wfile.write(html)
            return

        super().do_GET()

    def end_headers(self):
        self.send_header('Cache-Control', 'no-store')
        super().end_headers()

    def log_message(self, format, *args):
        if RELOAD_PATH not in self.path:
            super().log_message(format, *args)


server = http.server.ThreadingHTTPServer(('', PORT), Handler)
print(f'Serving at http://localhost:{PORT}/string.html', flush=True)
server.serve_forever()
EOF

# Exit (and so stop everything) as soon as any one of them exits
wait -n
