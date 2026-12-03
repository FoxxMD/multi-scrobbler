// Docker HEALTHCHECK for the distroless image, which has no shell or curl
// https://www.mattknight.io/blog/docker-healthchecks-in-distroless-node-js
//
// Exits 0 when GET /api/version responds 2xx, otherwise 1.
// Kept dependency-free so it starts fast and does not load the app.
//
// shortcut: only reads BASE_URL from env, not `baseUrl` from config.json (AIO). If that is used the healthcheck must be overridden in compose.

import http from 'node:http';

const port = process.env.PORT ?? 9078;

// only the pathname of BASE_URL matters, the server is always reached at localhost:PORT
// mirrors generateBaseURL in src/backend/utils/NetworkUtils.ts: trim, unwrap quotes, scheme optional
let basePath = '';
const rawBase = (process.env.BASE_URL ?? '').trim().replace(/^(['"])(.*)\1$/, '$2').trim();
if (rawBase !== '') {
    try {
        const u = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(rawBase) ? rawBase : `http://${rawBase}`);
        basePath = u.pathname.replace(/\/+$/, '');
    } catch (e) {
        console.error(`Could not parse BASE_URL '${rawBase}': ${e.message}`);
        process.exit(1);
    }
}

const req = http.get({host: 'localhost', port, path: `${basePath}/api/version`, timeout: 5000}, (res) => {
    res.resume();
    const ok = res.statusCode >= 200 && res.statusCode < 300;
    if (!ok) {
        console.error(`Unhealthy, ${basePath}/api/version returned ${res.statusCode}`);
    }
    process.exit(ok ? 0 : 1);
});
req.on('timeout', () => req.destroy(new Error('Request timed out')));
req.on('error', (err) => {
    console.error(`Healthcheck request failed: ${err.message || err.code}`);
    process.exit(1);
});
