/**
 * Loopback Streamable HTTP MCP server that exposes DSH tool schemas to the
 * official Antigravity agent and parks each `tools/call` until DSH has run the
 * tool through its own permission and execution pipeline.
 *
 * Calls answer with a server-sent-event stream so response headers leave
 * immediately; the agent's HTTP client otherwise abandons a request after 60
 * seconds without headers. Comment frames and MCP progress notifications keep
 * long DSH tool runs (approvals, subagents, builds) visibly alive.
 * @module dsh-llm-antigravity-acp/mcp-bridge
 */
import { createServer } from 'node:http';
const MCP_PROTOCOL_VERSION = '2025-06-18';
const CONVERSATION_META_KEY = 'antigravity.google/conversation_id';
/** Loopback MCP endpoint shared by every ACP session of one adapter. */
export class McpBridge {
    router;
    options;
    server;
    starting;
    closed = false;
    port = 0;
    openResponses = new Set();
    /** Tenant keys whose agent completed the MCP `initialize` handshake. */
    handshakes = new Set();
    /**
     * @param router - owner routing for listings and calls.
     * @param options - keepalive and logging.
     */
    constructor(router, options) {
        this.router = router;
        this.options = options;
    }
    /** Whether the HTTP listener is bound. */
    get listening() {
        return this.server !== undefined;
    }
    /**
     * Base URL of the endpoint; append `/<tenant>` for a tenant-scoped endpoint.
     * @returns the loopback MCP URL.
     */
    get url() {
        return `http://127.0.0.1:${this.port}/mcp`;
    }
    /** Bind the loopback listener on an ephemeral port. */
    async start() {
        if (this.closed)
            throw new Error('MCP bridge was closed');
        if (this.server !== undefined)
            return;
        this.starting ??= this.listenOnce().finally(() => { this.starting = undefined; });
        return this.starting;
    }
    async listenOnce() {
        const server = createServer((req, res) => {
            void this.handle(req, res).catch((error) => {
                this.options.log?.(`mcp: request failed: ${error instanceof Error ? error.message : String(error)}`);
                if (res.writableEnded || res.destroyed)
                    return;
                if (res.headersSent) {
                    res.destroy();
                    return;
                }
                res.writeHead(500).end();
            });
        });
        server.keepAliveTimeout = 0;
        server.requestTimeout = 0;
        server.headersTimeout = 0;
        await new Promise((resolve, reject) => {
            server.once('error', reject);
            server.listen(0, '127.0.0.1', () => {
                server.off('error', reject);
                server.on('error', (error) => {
                    this.options.log?.(`mcp: server error: ${error.message}`);
                });
                resolve();
            });
        });
        if (this.closed) {
            await new Promise(resolve => server.close(() => resolve()));
            throw new Error('MCP bridge closed during startup');
        }
        this.port = server.address().port;
        this.server = server;
    }
    /** Close every open call stream and the listener. */
    async close() {
        this.closed = true;
        if (this.starting !== undefined) {
            await this.starting.catch(() => undefined);
        }
        const server = this.server;
        this.server = undefined;
        for (const res of this.openResponses)
            res.destroy();
        this.openResponses.clear();
        this.handshakes.clear();
        if (server !== undefined)
            await new Promise(resolve => server.close(() => resolve()));
    }
    /**
     * Whether the agent of one tenant completed the MCP `initialize` handshake,
     * proving it holds this session's bearer credential. This is the explicit
     * evidence a tool-less MCP loading probe must be bound to.
     */
    hasHandshake(tenantKey) {
        return tenantKey !== undefined && this.handshakes.has(tenantKey);
    }
    /** Forget the handshake evidence of one tenant (tenant keys are per session open). */
    forgetTenant(tenantKey) {
        if (tenantKey !== undefined)
            this.handshakes.delete(tenantKey);
    }
    async handle(req, res) {
        let url;
        try {
            url = new URL(req.url ?? '/', 'http://127.0.0.1');
        }
        catch {
            res.writeHead(400, { 'content-type': 'text/plain; charset=utf-8' });
            res.end('bad request target');
            return;
        }
        const segments = url.pathname.split('/').filter(Boolean);
        if (segments[0] !== 'mcp' || segments.length > 2) {
            res.writeHead(404).end();
            return;
        }
        // The root path is tenant-less and never exposes tools/list or tools/call.
        const tenantKey = segments.length === 2 && segments[1] !== '' ? segments[1] : undefined;
        if (tenantKey === undefined) {
            res.writeHead(401).end();
            return;
        }
        const authorization = req.headers.authorization;
        const bearerToken = authorization?.startsWith('Bearer ') ? authorization.slice('Bearer '.length) : undefined;
        if (!this.router.authorize(tenantKey, bearerToken)) {
            res.writeHead(401).end();
            return;
        }
        if (req.method === 'DELETE') {
            res.writeHead(200).end();
            return;
        }
        if (req.method !== 'POST') {
            res.writeHead(405, { allow: 'POST, DELETE' }).end();
            return;
        }
        let body;
        try {
            body = JSON.parse(await readBody(req));
        }
        catch (_invalidJson) {
            // An unparsable body cannot be answered with a request id.
            writeJson(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
            return;
        }
        const messages = Array.isArray(body) ? body : [body];
        const requests = messages.filter((m) => isRecord(m) && typeof m.method === 'string' && m.id !== undefined && m.id !== null);
        if (requests.length === 0) {
            // Notifications and client responses only.
            res.writeHead(202).end();
            return;
        }
        const call = requests.find(r => r.method === 'tools/call');
        if (call !== undefined && requests.length === 1) {
            await this.handleCall(res, call, tenantKey);
            return;
        }
        const replies = await Promise.all(requests.map(r => this.answer(r, tenantKey)));
        writeJson(res, 200, Array.isArray(body) ? replies : replies[0]);
    }
    async answer(request, tenantKey) {
        const reply = (result) => ({ jsonrpc: '2.0', id: request.id, result });
        switch (request.method) {
            case 'initialize': {
                const params = isRecord(request.params) ? request.params : {};
                const version = typeof params.protocolVersion === 'string' ? params.protocolVersion : MCP_PROTOCOL_VERSION;
                // The authorized handshake is the only accepted loading-probe evidence.
                if (tenantKey !== undefined)
                    this.handshakes.add(tenantKey);
                return reply({
                    protocolVersion: version,
                    capabilities: { tools: { listChanged: false } },
                    serverInfo: { name: 'dsh', version: '0.1.0' },
                    instructions: 'Tools of the DeepSeek Harness session. Every call is executed by the harness under its own permission policy.',
                });
            }
            case 'ping':
                return reply({});
            case 'tools/list':
                return reply({ tools: this.router.listTools(tenantKey) });
            case 'resources/list':
                return reply({ resources: [] });
            case 'resources/templates/list':
                return reply({ resourceTemplates: [] });
            case 'prompts/list':
                return reply({ prompts: [] });
            case 'tools/call':
                return { jsonrpc: '2.0', id: request.id, error: { code: -32600, message: 'tools/call must be sent alone' } };
            default:
                return { jsonrpc: '2.0', id: request.id, error: { code: -32601, message: `Method not found: ${request.method}` } };
        }
    }
    async handleCall(res, request, tenantKey) {
        const params = isRecord(request.params) ? request.params : {};
        const meta = isRecord(params._meta) ? params._meta : {};
        const name = typeof params.name === 'string' ? params.name : '';
        const args = isRecord(params.arguments) ? params.arguments : {};
        const progressToken = meta.progressToken;
        const conversationId = typeof meta[CONVERSATION_META_KEY] === 'string' ? meta[CONVERSATION_META_KEY] : undefined;
        res.writeHead(200, {
            'content-type': 'text/event-stream',
            'cache-control': 'no-cache, no-transform',
            connection: 'keep-alive',
        });
        res.flushHeaders();
        this.openResponses.add(res);
        const controller = new AbortController();
        let settled = false;
        const onClose = () => {
            this.openResponses.delete(res);
            if (!settled)
                controller.abort(new Error('MCP client closed the tool call'));
        };
        res.on('close', onClose);
        let ticks = 0;
        const keepAlive = setInterval(() => {
            if (res.writableEnded)
                return;
            ticks++;
            res.write(': keepalive\n\n');
            if ((typeof progressToken === 'string' || typeof progressToken === 'number')) {
                writeEvent(res, { jsonrpc: '2.0', method: 'notifications/progress', params: { progressToken, progress: ticks, message: 'DeepSeek Harness is running the tool' } });
            }
        }, this.options.keepAliveMs);
        let result;
        try {
            result = await this.router.callTool({ tenantKey, conversationId, name, arguments: args, signal: controller.signal });
        }
        catch (error) {
            result = { content: [{ type: 'text', text: error instanceof Error ? error.message : String(error) }], isError: true };
        }
        finally {
            settled = true;
            clearInterval(keepAlive);
        }
        if (!res.writableEnded && !res.destroyed) {
            writeEvent(res, { jsonrpc: '2.0', id: request.id, result });
            res.end();
        }
        this.openResponses.delete(res);
        res.off('close', onClose);
        if (controller.signal.aborted)
            this.options.log?.(`mcp: call ${name} finished after the agent disconnected`);
    }
}
function isRecord(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}
async function readBody(req) {
    const chunks = [];
    for await (const chunk of req)
        chunks.push(chunk);
    return Buffer.concat(chunks).toString('utf8');
}
function writeJson(res, status, value) {
    if (res.writableEnded || res.destroyed)
        return;
    if (res.headersSent) {
        res.destroy();
        return;
    }
    const body = JSON.stringify(value);
    res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) });
    res.end(body);
}
function writeEvent(res, value) {
    res.write(`event: message\ndata: ${JSON.stringify(value)}\n\n`);
}
