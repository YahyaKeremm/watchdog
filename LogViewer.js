const fs = require('fs');
const http = require('http');
const path = require('path');

const publicDirectory = path.join(__dirname, 'public');
const maxChunkBytes = 64 * 1024;

class LogViewer {
    #getServices;
    #getLogFilePath;
    #port;
    #server;

    constructor({ getServices, getLogFilePath, port = 3000 }) {
        this.#getServices = getServices;
        this.#getLogFilePath = getLogFilePath;
        this.#port = port;
        this.#server = null;
    }

    get port() {
        return this.#port;
    }

    async start() {
        if (this.#server?.listening) return this.#port;

        this.#server = http.createServer((request, response) => {
            this.#handleRequest(request, response);
        });
        await new Promise((resolve, reject) => {
            this.#server.once('error', reject);
            this.#server.listen(this.#port, '127.0.0.1', () => {
                this.#server.removeListener('error', reject);
                resolve();
            });
        }).catch(error => {
            this.#server = null;
            throw error;
        });
        return this.#port;
    }

    async close() {
        if (!this.#server?.listening) {
            this.#server = null;
            return;
        }
        const server = this.#server;
        this.#server = null;
        await new Promise((resolve, reject) => {
            server.close(error => error ? reject(error) : resolve());
        });
    }

    async setPort(port) {
        const wasListening = Boolean(this.#server?.listening);
        if (wasListening) await this.close();
        this.#port = port;
        if (wasListening) await this.start();
    }

    #send(response, status, contentType, body) {
        response.writeHead(status, {
            'Content-Type': contentType,
            'Cache-Control': 'no-store',
            'X-Content-Type-Options': 'nosniff',
            'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'"
        });
        response.end(body);
    }

    #handleRequest(request, response) {
        const host = request.headers.host || '';
        if (!/^(localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/i.test(host)) {
            this.#send(response, 403, 'text/plain; charset=utf-8', 'Forbidden');
            return;
        }
        if (request.method !== 'GET') {
            this.#send(response, 405, 'text/plain; charset=utf-8', 'Method not allowed');
            return;
        }

        const requestUrl = new URL(request.url, 'http://localhost');
        if (requestUrl.pathname === '/api/services') {
            const services = this.#getServices().map(service => ({
                id: service.id,
                name: service.name,
                pid: service.pid,
                running: service.running
            }));
            this.#send(response, 200, 'application/json; charset=utf-8', JSON.stringify(services));
            return;
        }

        if (requestUrl.pathname.startsWith('/api/logs/')) {
            this.#serveLog(requestUrl, response);
            return;
        }

        const assets = {
            '/': ['index.html', 'text/html; charset=utf-8'],
            '/app.css': ['app.css', 'text/css; charset=utf-8'],
            '/app.js': ['app.js', 'text/javascript; charset=utf-8']
        };
        const asset = assets[requestUrl.pathname];
        if (!asset) {
            this.#send(response, 404, 'text/plain; charset=utf-8', 'Not found');
            return;
        }
        try {
            const contents = fs.readFileSync(path.join(publicDirectory, asset[0]));
            this.#send(response, 200, asset[1], contents);
        } catch (error) {
            this.#send(response, 500, 'text/plain; charset=utf-8', `Could not read viewer asset: ${error.message}`);
        }
    }

    #serveLog(requestUrl, response) {
        let serviceId;
        try {
            serviceId = decodeURIComponent(requestUrl.pathname.slice('/api/logs/'.length));
        } catch {
            this.#send(response, 400, 'text/plain; charset=utf-8', 'Invalid service ID');
            return;
        }
        const filePath = this.#getLogFilePath(serviceId);
        if (!filePath) {
            this.#send(response, 404, 'application/json; charset=utf-8', JSON.stringify({ error: 'Unknown service' }));
            return;
        }

        const parsedOffset = Number(requestUrl.searchParams.get('offset') || 0);
        if (!Number.isSafeInteger(parsedOffset) || parsedOffset < 0) {
            this.#send(response, 400, 'application/json; charset=utf-8', JSON.stringify({ error: 'Invalid offset' }));
            return;
        }

        try {
            const stats = fs.statSync(filePath);
            const offset = parsedOffset > stats.size ? 0 : parsedOffset;
            const buffer = Buffer.alloc(Math.min(maxChunkBytes, stats.size - offset));
            let bytesRead = 0;
            if (buffer.length > 0) {
                const fd = fs.openSync(filePath, 'r');
                try {
                    bytesRead = fs.readSync(fd, buffer, 0, buffer.length, offset);
                } finally {
                    fs.closeSync(fd);
                }
            }
            const day = path.basename(path.dirname(path.dirname(filePath)));
            this.#send(response, 200, 'application/json; charset=utf-8', JSON.stringify({
                day,
                offset,
                nextOffset: offset + bytesRead,
                data: buffer.subarray(0, bytesRead).toString('base64')
            }));
        } catch (error) {
            if (error.code === 'ENOENT') {
                const day = path.basename(path.dirname(path.dirname(filePath)));
                this.#send(response, 200, 'application/json; charset=utf-8', JSON.stringify({
                    day,
                    offset: 0,
                    nextOffset: 0,
                    data: ''
                }));
                return;
            }
            this.#send(response, 500, 'application/json; charset=utf-8', JSON.stringify({ error: error.message }));
        }
    }
}

module.exports = LogViewer;
