// Loaded into an app's dev server (NODE_OPTIONS=--import …, see src/apps.mjs): the server may only talk to this machine.
// Every request it makes to another host (the API calls inside getServerSideProps) is sent to the capture's own
// mock server instead, with the real host in a header. Without ONE_SOURCE_SSR_MOCK this file does nothing.
// ponytail: covers http, https and fetch — the ways these apps call APIs. Code that opens raw sockets is not covered.
const target = process.env.ONE_SOURCE_SSR_MOCK && new URL(process.env.ONE_SOURCE_SSR_MOCK);
if (target) {
	// one line per process, so a log shows which processes are guarded
	process.stderr.write(`one-source: ssr guard on (pid ${process.pid})\n`);
	const http = require('http');
	const https = require('https');
	const isLocal = (host) => !host || /^(localhost|127\.\d+\.\d+\.\d+|\[?::1\]?|0\.0\.0\.0)(:\d+)?$/.test(host);
	const plainRequest = http.request;
	const guard = (original) =>
		function request(...args) {
			const url = typeof args[0] === 'string' || args[0] instanceof URL ? new URL(args[0]) : null;
			const options = (url ? (typeof args[1] === 'object' && args[1]) : args[0]) || {};
			const callback = args.find((a) => typeof a === 'function');
			const host = url ? url.host : options.hostname || options.host;
			if (isLocal(host)) return original.apply(this, args);
			const { agent, servername, ...rest } = options;
			return plainRequest({ ...rest, protocol: 'http:', host: target.hostname, hostname: target.hostname, port: target.port, path: url ? url.pathname + url.search : options.path, headers: { ...options.headers, host: target.host, 'x-one-source-host': String(host) } }, callback);
		};
	for (const mod of [http, https]) {
		const request = guard(mod.request);
		mod.request = request;
		mod.get = (...args) => { const req = request(...args); req.end(); return req; };
	}
	const realFetch = globalThis.fetch;
	if (realFetch) {
		globalThis.fetch = (input, init) => {
			const req = new Request(input, init);
			const url = new URL(req.url);
			if (isLocal(url.host)) return realFetch(input, init);
			const moved = new Request(`${target.origin}${url.pathname}${url.search}`, req);
			moved.headers.set('x-one-source-host', url.host);
			return realFetch(moved);
		};
	}
}
