const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const Manager = require('../Manager');
const {
    Service,
    ServiceManager,
    atomicWriteFileSync,
    getNextDailyRunAt
} = require('../ServiceManager');

const moduleRoot = path.resolve(__dirname, '..');
const localHostId = process.env.WATCHDOG_NODE_ID || os.hostname();
const workerSource = `
const path = require('node:path');
const fs = require('node:fs');
const role = process.argv[1];
const channelDir = process.argv[2];
const stopPaths = process.argv[3] ? JSON.parse(process.argv[3]) : null;
const offlineFlag = process.argv[4] || null;
const ServiceManager = require(path.join(process.cwd(), 'ServiceManager.js')).ServiceManager;

if (role === 'master' && offlineFlag) {
    for (const method of ['openSync', 'readFileSync', 'writeFileSync', 'renameSync', 'unlinkSync', 'mkdirSync']) {
        const original = fs[method];
        fs[method] = function (filePath, ...args) {
            if (typeof filePath === 'string' &&
                path.resolve(filePath).startsWith(path.resolve(channelDir) + path.sep) &&
                fs.existsSync(offlineFlag)) {
                const error = new Error('Simulated shared-folder access failure');
                error.code = 'EIO';
                throw error;
            }
            return original.call(this, filePath, ...args);
        };
    }
}

if (role === 'slave' && stopPaths) {
    const stopService = ServiceManager.prototype.stopService;
    ServiceManager.prototype.stopService = async function (serviceName, timeoutMs) {
        fs.writeFileSync(stopPaths.stopping, String(Date.now()));
        await new Promise(resolve => setTimeout(resolve, stopPaths.delay));
        const stopped = await stopService.call(this, serviceName, timeoutMs);
        fs.writeFileSync(stopPaths.stopped, String(Date.now()));
        return stopped;
    };
}

const Module = require(path.join(process.cwd(), role === 'master' ? 'Master.js' : 'Slave.js'));
const manager = new Module(channelDir);

process.on('message', async message => {
    if (message === 'crash') process.exit(77);
    if (message === 'inspect-services') {
        process.send({ type: 'services-snapshot', services: manager.getAllServices() });
        return;
    }
    if (message === 'stall') {
        process.send({ type: 'stalled' }, () => {
            Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 60000);
            process.send({ type: 'resumed' });
        });
        return;
    }
    if (message !== 'shutdown') return;
    try {
        await manager.shutdown();
        process.send({ type: 'shutdown-complete' }, () => process.disconnect());
    } catch (error) {
        process.send({ type: 'shutdown-error', error: error.message }, () => process.disconnect());
    }
});

(async () => {
    try {
        await manager.begin();
        process.send({
            type: 'ready',
            role,
            pid: process.pid,
            ownsLock: manager.ownsActiveLock()
        });
    } catch (error) {
        process.send({ type: 'startup-error', error: error.message });
    }
})();
`;

const delayedServiceSource = `
require('node:fs').writeFileSync(process.argv[1], String(Date.now()));
setInterval(() => {}, 1000);
`;

class Worker {
    constructor(role, channelDir, stopPaths = null, hostId = null, offlineFlag = null) {
        this.messages = [];
        this.waiters = [];
        this.stdout = '';
        this.stderr = '';
        const env = { ...process.env };
        if (hostId) env.WATCHDOG_NODE_ID = hostId;
        this.child = spawn(process.execPath, [
            '-e', workerSource, role, channelDir, stopPaths ? JSON.stringify(stopPaths) : '',
            offlineFlag || ''
        ], {
            cwd: moduleRoot,
            stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
            env
        });
        this.child.stdout.setEncoding('utf8');
        this.child.stderr.setEncoding('utf8');
        this.child.stdout.on('data', chunk => { this.stdout += chunk; });
        this.child.stderr.on('data', chunk => { this.stderr += chunk; });
        this.child.on('message', message => this.#dispatch(message));
    }

    #dispatch(message) {
        const index = this.waiters.findIndex(waiter => waiter.predicate(message));
        if (index >= 0) {
            const [waiter] = this.waiters.splice(index, 1);
            clearTimeout(waiter.timer);
            waiter.resolve(message);
        } else {
            this.messages.push(message);
        }
    }

    waitForMessage(predicate, timeoutMs = 10000) {
        const index = this.messages.findIndex(predicate);
        if (index >= 0) return Promise.resolve(this.messages.splice(index, 1)[0]);
        if (this.child.exitCode !== null || this.child.signalCode !== null) {
            return Promise.reject(new Error(
                `Worker exited before expected message. stdout: ${this.stdout}; stderr: ${this.stderr}`
            ));
        }
        return new Promise((resolve, reject) => {
            const waiter = {
                predicate,
                resolve,
                timer: setTimeout(() => {
                    this.waiters = this.waiters.filter(item => item !== waiter);
                    reject(new Error(
                        `Timed out waiting for worker message. stdout: ${this.stdout}; stderr: ${this.stderr}`
                    ));
                }, timeoutMs)
            };
            this.waiters.push(waiter);
        });
    }

    async waitForReady(timeoutMs) {
        const message = await this.waitForMessage(
            item => item.type === 'ready' || item.type === 'startup-error',
            timeoutMs
        );
        if (message.type === 'startup-error') {
            throw new Error(`Worker startup failed: ${message.error}; stderr: ${this.stderr}`);
        }
        return message;
    }

    async shutdown() {
        if (this.child.exitCode !== null || this.child.signalCode !== null) return;
        if (this.child.connected) {
            this.child.send('shutdown');
            const result = await this.waitForMessage(
                item => item.type === 'shutdown-complete' || item.type === 'shutdown-error',
                15000
            );
            if (result.type === 'shutdown-error') {
                throw new Error(`Worker shutdown failed: ${result.error}`);
            }
        }
        await waitForExit(this.child, 5000);
    }

    async inspectServices() {
        this.child.send('inspect-services');
        const message = await this.waitForMessage(item => item.type === 'services-snapshot');
        return message.services;
    }

    crash() {
        if (this.child.connected) this.child.send('crash');
        return waitForExit(this.child, 5000);
    }
}

function waitForExit(child, timeoutMs) {
    if (child.exitCode !== null || child.signalCode !== null) {
        return Promise.resolve({ code: child.exitCode, signal: child.signalCode });
    }
    return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
            child.removeListener('exit', onExit);
            reject(new Error(`Child process ${child.pid} did not exit within ${timeoutMs}ms`));
        }, timeoutMs);
        const onExit = (code, signal) => {
            clearTimeout(timer);
            resolve({ code, signal });
        };
        child.once('exit', onExit);
    });
}

function createContext(t, services = []) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'watchdog-phase4-'));
    const channelDir = path.join(root, 'channel');
    fs.mkdirSync(channelDir);
    fs.writeFileSync(path.join(channelDir, 'services.json'), JSON.stringify(services));
    const context = { root, channelDir, workers: [], extraCleanup: [] };
    t.after(async () => {
        for (const worker of context.workers.slice().reverse()) {
            try {
                await worker.shutdown();
            } catch {
                if (worker.child.exitCode === null && worker.child.signalCode === null) {
                    worker.child.kill('SIGKILL');
                    await waitForExit(worker.child, 5000).catch(() => {});
                }
            }
        }
        for (const cleanup of context.extraCleanup) await cleanup();
        fs.rmSync(context.root, { recursive: true, force: true });
    });
    return context;
}

function trackWorker(context, role, stopPaths = null, hostId = null, offlineFlag = null) {
    const worker = new Worker(role, context.channelDir, stopPaths, hostId, offlineFlag);
    context.workers.push(worker);
    return worker;
}

async function waitFor(predicate, message, timeoutMs = 10000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        const value = predicate();
        if (value) return value;
        await new Promise(resolve => setTimeout(resolve, 50));
    }
    throw new Error(`Timed out waiting for ${message}`);
}

function readJson(filePath) {
    try {
        const contents = fs.readFileSync(filePath, 'utf8');
        return contents.trim() ? JSON.parse(contents) : null;
    } catch (error) {
        if (error.code === 'ENOENT') return null;
        throw error;
    }
}

function writeServices(channelDir, services) {
    fs.writeFileSync(path.join(channelDir, 'services.json'), JSON.stringify(services, null, 2));
}

test('rejects a second Master while another Master owns the active lock', { timeout: 15000 }, async t => {
    const context = createContext(t);
    const first = trackWorker(context, 'master');
    const firstReady = await first.waitForReady();
    assert.equal(firstReady.ownsLock, true);

    const second = trackWorker(context, 'master');
    const secondResult = await second.waitForMessage(
        item => item.type === 'ready' || item.type === 'startup-error'
    );
    assert.equal(secondResult.type, 'startup-error');
    assert.match(secondResult.error, /already writes this node state/);
    assert.equal(readJson(path.join(context.channelDir, 'active.lock')).pid, firstReady.pid);
    assert.equal(readJson(path.join(context.channelDir, 'master-state.json')).pid, firstReady.pid);
});

test('waits for a delayed service exit before Master completes handover', { timeout: 25000 }, async t => {
    const context = createContext(t);
    const startedPath = path.join(context.root, 'service-started');
    const stoppingPath = path.join(context.root, 'service-stopping');
    const stoppedPath = path.join(context.root, 'service-stopped');
    writeServices(context.channelDir, [{
        id: 'delayed',
        name: 'delayed-service',
        path: context.root,
        command: process.execPath,
        args: ['-e', delayedServiceSource, startedPath],
        config: { autoRun: true, restartOnFailure: false, restartDelay: 100 }
    }]);

    const slave = trackWorker(context, 'slave', {
        stopping: stoppingPath,
        stopped: stoppedPath,
        delay: 5600
    }, 'watchdog-slave-host');
    await slave.waitForReady();
    await waitFor(() => fs.existsSync(startedPath), 'the Slave service to start');
    assert.equal(readJson(path.join(context.channelDir, 'active.lock')).owner, 'slave');

    const master = trackWorker(context, 'master', null, 'watchdog-master-host');
    await waitFor(() => fs.existsSync(stoppingPath), 'the Slave service to receive its stop request');
    await new Promise(resolve => setTimeout(resolve, 5300));
    assert.equal(readJson(path.join(context.channelDir, 'active.lock')).owner, 'slave');
    process.kill(slave.child.pid, 0);

    const masterReady = await master.waitForReady(10000);
    assert.equal(masterReady.ownsLock, true);
    assert.equal(readJson(path.join(context.channelDir, 'active.lock')).hostId, 'watchdog-master-host');
    const stoppedAt = Number(fs.readFileSync(stoppedPath, 'utf8'));
    const masterState = readJson(path.join(context.channelDir, 'master-state.json'));
    assert.ok(stoppedAt > 0, 'the child must finish its delayed shutdown');
    assert.ok(masterState.updatedAt >= stoppedAt, 'Master must acquire ownership after child exit');
    assert.equal(readJson(path.join(context.channelDir, 'active.lock')).owner, 'master');
});

test('completes two Master-to-Slave failover and failback cycles', { timeout: 40000 }, async t => {
    const context = createContext(t);
    const slave = trackWorker(context, 'slave');
    await slave.waitForReady();
    let master = trackWorker(context, 'master');
    let masterReady = await master.waitForReady();
    assert.equal(masterReady.ownsLock, true);

    for (let cycle = 1; cycle <= 2; cycle++) {
        await master.crash();
        await waitFor(() => {
            const lock = readJson(path.join(context.channelDir, 'active.lock'));
            const state = readJson(path.join(context.channelDir, 'slave-state.json'));
            return lock?.owner === 'slave' && state?.role === 'ACTIVE';
        }, `Slave promotion in cycle ${cycle}`);

        master = trackWorker(context, 'master');
        masterReady = await master.waitForReady(12000);
        assert.equal(masterReady.ownsLock, true);
        assert.equal(readJson(path.join(context.channelDir, 'active.lock')).owner, 'master');
        await waitFor(
            () => readJson(path.join(context.channelDir, 'slave-state.json'))?.role === 'STANDBY',
            `Slave standby state after cycle ${cycle}`
        );
    }
});

test('recovers ownership from a crashed Slave process', { timeout: 15000 }, async t => {
    const context = createContext(t);
    const slave = trackWorker(context, 'slave');
    await slave.waitForReady();
    await waitFor(
        () => readJson(path.join(context.channelDir, 'active.lock'))?.owner === 'slave',
        'Slave to acquire active ownership'
    );
    const oldEpoch = readJson(path.join(context.channelDir, 'active.lock')).epoch;
    await slave.crash();

    const master = trackWorker(context, 'master');
    const masterReady = await master.waitForReady(10000);
    assert.equal(masterReady.ownsLock, true);
    const lock = readJson(path.join(context.channelDir, 'active.lock'));
    assert.equal(lock.owner, 'master');
    assert.ok(lock.epoch > oldEpoch, 'recovered ownership must advance the epoch');
});

test('Slave reloads services added through Master after standby startup', {
    timeout: 40000
}, async t => {
    const context = createContext(t);
    const startedPath = path.join(context.root, 'service-added-after-standby');
    const slave = trackWorker(context, 'slave', null, 'service-test-slave');
    await slave.waitForReady();
    const master = trackWorker(context, 'master', null, 'service-test-master');
    await master.waitForReady();

    const service = {
        id: 'late-service',
        name: 'late-service',
        path: context.root,
        command: process.execPath,
        args: ['-e', delayedServiceSource, startedPath],
        config: { autoRun: true, restartOnFailure: false, restartDelay: 1000 }
    };
    writeServices(context.channelDir, [service]);

    let visibleServices = [];
    const visibilityDeadline = Date.now() + 10000;
    while (Date.now() < visibilityDeadline) {
        visibleServices = await slave.inspectServices();
        if (visibleServices.some(item => item.id === service.id)) break;
        await new Promise(resolve => setTimeout(resolve, 100));
    }
    assert.equal(visibleServices[0]?.id, service.id, 'standby should see the added service before failover');

    service.config = {
        autoRun: true,
        restartOnFailure: true,
        restartDelay: 2500,
        dailyRunAt: '23:15'
    };
    writeServices(context.channelDir, [service]);
    let updatedService;
    const configDeadline = Date.now() + 10000;
    while (Date.now() < configDeadline) {
        updatedService = (await slave.inspectServices()).find(item => item.id === service.id);
        if (updatedService?.dailyRunAt === '23:15') break;
        await new Promise(resolve => setTimeout(resolve, 100));
    }
    assert.equal(updatedService?.autoRun, true, 'standby should see the updated service config');
    assert.equal(updatedService?.restartDelay, 2500);
    assert.equal(updatedService?.dailyRunAt, '23:15');

    await master.crash();

    await waitFor(
        () => readJson(path.join(context.channelDir, 'active.lock'))?.owner === 'slave' &&
            fs.existsSync(startedPath),
        'Slave to reload the service registry and start the new auto-run service',
        25000
    );
});

test('recovers dead node and stale reaper locks without losing the epoch', { timeout: 10000 }, async t => {
    const context = createContext(t);
    fs.writeFileSync(path.join(context.channelDir, 'slave.instance.lock'), JSON.stringify({
        hostId: localHostId,
        pid: 2147483647,
        token: 'dead-instance',
        startedAt: 1
    }));
    fs.writeFileSync(path.join(context.channelDir, 'slave.instance.lock.reaper'), JSON.stringify({
        hostId: localHostId,
        pid: 2147483646,
        startedAt: 1
    }));
    fs.writeFileSync(path.join(context.channelDir, 'active.lock'), JSON.stringify({
        owner: 'slave',
        hostId: localHostId,
        pid: 2147483647,
        epoch: 7
    }));
    fs.writeFileSync(path.join(context.channelDir, 'active.lock.reaper'), JSON.stringify({
        hostId: localHostId,
        pid: 2147483646,
        startedAt: 1
    }));

    const manager = new Manager('slave', context.channelDir);
    context.extraCleanup.push(() => manager.shutdown());
    manager.fetchServicesFromFile();
    assert.equal(manager.acquireNodeInstanceLock(), true);
    assert.equal(manager.acquireActiveLock(), true);
    assert.equal(readJson(path.join(context.channelDir, 'active.lock')).epoch, 8);
    assert.equal(fs.existsSync(path.join(context.channelDir, 'active.lock.reaper')), false);
    assert.equal(fs.existsSync(path.join(context.channelDir, 'slave.instance.lock.reaper')), false);
});

test('recovers Master locks from a previous boot even when their PIDs are reused', t => {
    const context = createContext(t);
    const previousBoot = Date.now() - os.uptime() * 1000 - 10000;
    fs.writeFileSync(path.join(context.channelDir, 'master.instance.lock'), JSON.stringify({
        hostId: localHostId,
        pid: process.pid,
        token: 'previous-boot-instance',
        startedAt: previousBoot
    }));
    fs.writeFileSync(path.join(context.channelDir, 'active.lock'), JSON.stringify({
        owner: 'master',
        hostId: localHostId,
        pid: process.pid,
        epoch: 7
    }));
    fs.writeFileSync(path.join(context.channelDir, 'master-state.json'), JSON.stringify({
        node: 'master',
        hostId: localHostId,
        pid: process.pid,
        role: 'ACTIVE',
        epoch: 7,
        heartbeat: 3,
        serviceState: 'NOT_RUNNING',
        lastTransitionReason: 'previous boot',
        updatedAt: previousBoot
    }));

    const manager = new Manager('master', context.channelDir, localHostId);
    context.extraCleanup.push(() => manager.shutdown());
    assert.equal(manager.acquireNodeInstanceLock(), true);
    assert.equal(manager.acquireActiveLock(), true);
    assert.equal(readJson(path.join(context.channelDir, 'active.lock')).epoch, 8);
});

test('does not reclaim a remote active owner based on a local PID check', async t => {
    const context = createContext(t);
    const remoteHostId = 'master-remote-host';
    const remoteLock = {
        owner: 'master',
        hostId: remoteHostId,
        pid: 2147483647,
        epoch: 4
    };
    fs.writeFileSync(path.join(context.channelDir, 'active.lock'), JSON.stringify(remoteLock));
    fs.writeFileSync(path.join(context.channelDir, 'master-state.json'), JSON.stringify({
        node: 'master',
        hostId: remoteHostId,
        pid: remoteLock.pid,
        role: 'ACTIVE',
        epoch: remoteLock.epoch,
        heartbeat: 10,
        serviceState: 'RUNNING',
        lastTransitionReason: 'test',
        updatedAt: Date.now()
    }));

    const manager = new Manager('slave', context.channelDir, 'slave-local-host');
    assert.equal(manager.acquireNodeInstanceLock(), true);
    assert.equal(manager.acquireActiveLock(), false);
    assert.deepEqual(readJson(path.join(context.channelDir, 'active.lock')), remoteLock);
    assert.throws(
        () => manager.fenceStaleActiveLock(remoteLock),
        /Cannot fence active owner on remote or unknown host/
    );
    await manager.shutdown();
});

test('does not recover a remote same-role instance lock using its local PID table', t => {
    const context = createContext(t);
    const remoteInstanceLock = {
        hostId: 'master-remote-host',
        pid: 2147483647,
        token: 'remote-master-instance',
        startedAt: 1
    };
    const lockPath = path.join(context.channelDir, 'master.instance.lock');
    fs.writeFileSync(lockPath, JSON.stringify(remoteInstanceLock));

    const manager = new Manager('master', context.channelDir, 'master-local-host');
    assert.throws(
        () => manager.acquireNodeInstanceLock(),
        /remote ownership cannot be checked or reclaimed/
    );
    assert.deepEqual(readJson(lockPath), remoteInstanceLock);
});

test('loads the channel directory from WATCHDOG_CHANNEL_DIR', t => {
    const context = createContext(t);
    writeServices(context.channelDir, [{
        id: 'shared',
        name: 'shared-channel-service',
        path: context.root,
        command: process.execPath,
        args: [],
        config: { autoRun: false }
    }]);

    const previousChannelDir = process.env.WATCHDOG_CHANNEL_DIR;
    const previousNodeId = process.env.WATCHDOG_NODE_ID;
    process.env.WATCHDOG_CHANNEL_DIR = context.channelDir;
    process.env.WATCHDOG_NODE_ID = 'watchdog-shared-path-test';
    try {
        const manager = new Manager();
        assert.equal(manager.fetchServicesFromFile(), true);
        assert.equal(manager.getServiceList()[0].id, 'shared');
    } finally {
        if (previousChannelDir === undefined) delete process.env.WATCHDOG_CHANNEL_DIR;
        else process.env.WATCHDOG_CHANNEL_DIR = previousChannelDir;
        if (previousNodeId === undefined) delete process.env.WATCHDOG_NODE_ID;
        else process.env.WATCHDOG_NODE_ID = previousNodeId;
    }
});

test('requires a unique node ID when a shared channel directory is configured', t => {
    const previousChannelDir = process.env.WATCHDOG_CHANNEL_DIR;
    const previousNodeId = process.env.WATCHDOG_NODE_ID;
    process.env.WATCHDOG_CHANNEL_DIR = os.tmpdir();
    delete process.env.WATCHDOG_NODE_ID;
    try {
        assert.throws(() => new Manager(), /Set a unique WATCHDOG_NODE_ID/);
    } finally {
        if (previousChannelDir === undefined) delete process.env.WATCHDOG_CHANNEL_DIR;
        else process.env.WATCHDOG_CHANNEL_DIR = previousChannelDir;
        if (previousNodeId === undefined) delete process.env.WATCHDOG_NODE_ID;
        else process.env.WATCHDOG_NODE_ID = previousNodeId;
    }
});

test('takes over after a remote owner heartbeat remains unchanged through the grace period', {
    timeout: 35000
}, async t => {
    const context = createContext(t);
    const remoteHostId = 'stalled-master-host';
    const remotePid = 2147483647;
    writeServices(context.channelDir, []);
    fs.writeFileSync(path.join(context.channelDir, 'master-state.json'), JSON.stringify({
        node: 'master',
        hostId: remoteHostId,
        pid: remotePid,
        role: 'ACTIVE',
        epoch: 5,
        heartbeat: 20,
        serviceState: 'RUNNING',
        lastTransitionReason: 'test',
        updatedAt: Date.now()
    }));
    const remoteLock = {
        owner: 'master',
        hostId: remoteHostId,
        pid: remotePid,
        epoch: 5
    };
    fs.writeFileSync(path.join(context.channelDir, 'active.lock'), JSON.stringify(remoteLock));

    const slave = trackWorker(context, 'slave', null, 'standby-slave-host');
    await slave.waitForReady();
    await waitFor(
        () => {
            const lock = readJson(path.join(context.channelDir, 'active.lock'));
            const state = readJson(path.join(context.channelDir, 'slave-state.json'));
            return lock?.owner === 'slave' && state?.role === 'ACTIVE';
        },
        'the Slave to reclaim the expired remote Master lease',
        30000
    );
    const newLock = readJson(path.join(context.channelDir, 'active.lock'));
    assert.equal(newLock.hostId, 'standby-slave-host');
    assert.ok(newLock.epoch > remoteLock.epoch);
});

test('a recovered Master reclaims service ownership through Slave handover', {
    timeout: 50000
}, async t => {
    const context = createContext(t);
    const markerPath = path.join(context.root, 'service-starts');
    const offlineFlag = path.join(context.root, 'master-share-offline');
    writeServices(context.channelDir, [{
        id: 'shared',
        name: 'shared-channel-service',
        path: context.root,
        command: process.execPath,
        args: [
            '-e',
            "require('node:fs').appendFileSync(process.argv[1], process.pid + '\\n'); setInterval(() => {}, 1000)",
            markerPath
        ],
        config: { autoRun: true, restartOnFailure: false }
    }]);

    const master = trackWorker(context, 'master', null, 'recovering-master-host', offlineFlag);
    await master.waitForReady();
    const slave = trackWorker(context, 'slave', null, 'available-slave-host');
    await slave.waitForReady();
    await waitFor(
        () => fs.existsSync(markerPath) &&
            readJson(path.join(context.channelDir, 'active.lock'))?.owner === 'master',
        'Master to start the managed service'
    );

    fs.writeFileSync(offlineFlag, 'offline');
    await waitFor(
        () => {
            const lock = readJson(path.join(context.channelDir, 'active.lock'));
            const state = readJson(path.join(context.channelDir, 'slave-state.json'));
            return lock?.owner === 'slave' && state?.role === 'ACTIVE';
        },
        'Slave takeover after Master loses shared-folder access',
        35000
    );
    const firstMasterServicePid = Number(fs.readFileSync(markerPath, 'utf8').trim().split(/\r?\n/)[0]);
    assert.throws(() => process.kill(firstMasterServicePid, 0), error => error.code === 'ESRCH');

    fs.unlinkSync(offlineFlag);
    await waitFor(
        () => {
            const lock = readJson(path.join(context.channelDir, 'active.lock'));
            const masterState = readJson(path.join(context.channelDir, 'master-state.json'));
            const slaveState = readJson(path.join(context.channelDir, 'slave-state.json'));
            return lock?.owner === 'master' &&
                masterState?.role === 'ACTIVE' &&
                slaveState?.role === 'STANDBY' &&
                fs.readFileSync(markerPath, 'utf8').trim().split(/\r?\n/).length === 3;
        },
        'Master to return through normal Slave handover',
        20000
    );
    const servicePids = fs.readFileSync(markerPath, 'utf8').trim().split(/\r?\n/).map(Number);
    assert.equal(readJson(path.join(context.channelDir, 'active.lock')).hostId, 'recovering-master-host');
    assert.throws(() => process.kill(servicePids[1], 0), error => error.code === 'ESRCH');
    assert.doesNotThrow(() => process.kill(servicePids[2], 0));
});

test('an old Master cannot write another heartbeat after losing active ownership', async t => {
    const context = createContext(t);
    const master = new Manager('master', context.channelDir, 'master-local-host');
    master.acquireNodeInstanceLock();
    assert.equal(master.acquireActiveLock('master'), true);

    fs.writeFileSync(path.join(context.channelDir, 'active.lock'), JSON.stringify({
        owner: 'slave',
        hostId: 'slave-remote-host',
        pid: 2147483647,
        epoch: 2
    }));

    assert.throws(() => master.setHeartbeat(1), /does not hold active.lock/);
    assert.equal(readJson(path.join(context.channelDir, 'master-state.json')).heartbeat, 0);
    master.releaseNodeInstanceLock();
});

test('event-loop failures stop managed services and flag shared-storage failure', {
    timeout: 20000
}, async t => {
    const context = createContext(t);
    const service = new Service(
        'event-loop-service',
        context.root,
        process.execPath,
        ['-e', 'setInterval(() => {}, 1000)'],
        { autoRun: false }
    );
    const manager = new Manager('test', context.channelDir);
    context.extraCleanup.push(() => manager.shutdown());
    await manager.serviceManager.startServiceAndWait(service);
    const stopAllServices = manager.serviceManager.stopAllServices.bind(manager.serviceManager);
    let stopCompleted = false;
    manager.serviceManager.stopAllServices = async (...args) => {
        try {
            return await stopAllServices(...args);
        } finally {
            stopCompleted = true;
        }
    };
    manager.registerEvent(() => {
        throw new Error('simulated shared-state read failure');
    });
    manager.startEventLoop();

    await waitFor(
        () => stopCompleted,
        'the managed service to stop after the event-loop failure',
        15000
    );
    assert.equal(manager.hasSharedStorageFailure(), true);
    assert.equal(manager.serviceManager.getChildProcessCount(), 0);
});

test('flags atomic temporary-file write failures for the Fencer', t => {
    const context = createContext(t);
    const manager = new Manager('test', context.channelDir);
    const destination = path.join(context.root, 'missing-directory', 'state.json');

    assert.throws(
        () => atomicWriteFileSync(destination, '{}', manager.LF),
        error => error.code === 'ENOENT'
    );
    assert.equal(manager.LF.flags.atomicWriteFailed, true);
});

test('fences a live Master whose heartbeat remains stalled', { timeout: 45000 }, async t => {
    const context = createContext(t);
    const master = trackWorker(context, 'master');
    await master.waitForReady();
    const slave = trackWorker(context, 'slave');
    await slave.waitForReady();
    await waitFor(
        () => readJson(path.join(context.channelDir, 'master-state.json'))?.heartbeat >= 2,
        'Master heartbeats before simulating a stall'
    );

    master.child.send('stall');
    await master.waitForMessage(item => item.type === 'stalled');
    await waitFor(
        () => readJson(path.join(context.channelDir, 'active.lock'))?.owner === 'slave',
        'Slave to fence the stalled Master and acquire ownership',
        30000
    );
    await waitForExit(master.child, 5000);
    await waitFor(
        () => readJson(path.join(context.channelDir, 'slave-state.json'))?.role === 'ACTIVE',
        'Slave to finish its promotion'
    );
    assert.equal(readJson(path.join(context.channelDir, 'slave-state.json')).role, 'ACTIVE');
});

test('reports no auto-run services as NOT_RUNNING', { timeout: 10000 }, async t => {
    const context = createContext(t);
    writeServices(context.channelDir, [{
        id: 'manual',
        name: 'manual-service',
        path: context.root,
        command: process.execPath,
        args: ['-e', 'setInterval(() => {}, 1000)'],
        config: { autoRun: false }
    }]);
    const manager = new Manager('master', context.channelDir);
    context.extraCleanup.push(() => manager.shutdown());
    manager.fetchServicesFromFile();
    manager.acquireNodeInstanceLock();
    assert.equal(manager.acquireActiveLock(), true);

    const result = await manager.startAllServices(true);
    assert.equal(result.requested, 0);
    assert.equal(manager.readMasterState().serviceState, 'NOT_RUNNING');
});

test('reports successful and failed starts as DEGRADED, not RUNNING', { timeout: 10000 }, async t => {
    const context = createContext(t);
    writeServices(context.channelDir, [
        {
            id: 'valid',
            name: 'valid-service',
            path: context.root,
            command: process.execPath,
            args: ['-e', 'setInterval(() => {}, 1000)'],
            config: { autoRun: true }
        },
        {
            id: 'missing',
            name: 'missing-service',
            path: context.root,
            command: path.join(context.root, 'missing-executable.exe'),
            args: [],
            config: { autoRun: true }
        }
    ]);
    const manager = new Manager('master', context.channelDir);
    context.extraCleanup.push(() => manager.shutdown());
    manager.fetchServicesFromFile();
    manager.acquireNodeInstanceLock();
    assert.equal(manager.acquireActiveLock(), true);

    const result = await manager.startAllServices(true);
    assert.equal(result.requested, 2);
    assert.equal(result.started, 1);
    assert.equal(result.failures.length, 1);
    assert.equal(manager.readMasterState().serviceState, 'DEGRADED');
});

test('persists auto-start and daily local run configuration', { timeout: 10000 }, async t => {
    const context = createContext(t);
    const manager = new Manager('master', context.channelDir);
    context.extraCleanup.push(() => manager.shutdown());
    manager.fetchServicesFromFile();
    manager.acquireNodeInstanceLock();
    assert.equal(manager.acquireActiveLock(), true);

    const service = manager.addService({
        name: 'scheduled-service',
        path: context.root,
        command: process.execPath,
        args: ['-e', 'process.exit(0)']
    });
    manager.setConfig(service.id, 'autoRun', 'true');
    manager.setConfig(service.id, 'dailyRunAt', '08:00');

    const reloaded = new Manager('test', context.channelDir);
    reloaded.fetchServicesFromFile();
    const config = reloaded.getConfig(service.id).reduce((values, entry) => {
        values[entry.key] = entry.value;
        return values;
    }, {});
    assert.equal(config.autoRun, true);
    assert.equal(config.dailyRunAt, '08:00');
    assert.equal(JSON.parse(fs.readFileSync(path.join(context.channelDir, 'services.json'), 'utf8'))[0]
        .config.dailyRunAt, '08:00');

    manager.setConfig(service.id, 'dailyRunAt', 'off');
    assert.equal(manager.getConfig(service.id, 'dailyRunAt'), null);
});

test('computes the next local daily run and skips an elapsed time', () => {
    const beforeRun = new Date(2026, 5, 14, 7, 59, 59, 0);
    const nextMinute = getNextDailyRunAt('08:00', beforeRun);
    assert.equal(nextMinute.getFullYear(), 2026);
    assert.equal(nextMinute.getMonth(), 5);
    assert.equal(nextMinute.getDate(), 14);
    assert.equal(nextMinute.getHours(), 8);
    assert.equal(nextMinute.getMinutes(), 0);

    const afterRun = new Date(2026, 5, 14, 8, 0, 1, 0);
    const tomorrow = getNextDailyRunAt('08:00', afterRun);
    assert.equal(tomorrow.getDate(), 15);
    assert.equal(tomorrow.getHours(), 8);
    assert.throws(() => getNextDailyRunAt('25:00', beforeRun), /HH:mm/);
});

test('daily scheduling terminates an existing instance before its next run', { timeout: 35000 }, async t => {
    const context = createContext(t);
    const markerPath = path.join(context.root, 'daily-starts');
    const service = new Service(
        'daily-service',
        context.root,
        process.execPath,
        [
            '-e',
            "require('node:fs').appendFileSync(process.argv[1], Date.now() + '\\n'); setInterval(() => {}, 1000)",
            markerPath
        ],
        { dailyRunAt: '08:00' }
    );
    const serviceManager = new ServiceManager([service]);
    context.extraCleanup.push(() => serviceManager.shutdown());
    await serviceManager.startServiceAndWait(service);
    await waitFor(() => fs.existsSync(markerPath), 'the initial scheduled service instance');

    const nextMinute = new Date();
    nextMinute.setMinutes(nextMinute.getMinutes() + 1, 0, 0);
    const dailyRunAt = `${String(nextMinute.getHours()).padStart(2, '0')}:` +
        `${String(nextMinute.getMinutes()).padStart(2, '0')}`;
    service.setConfig({ dailyRunAt });
    const fakeNow = nextMinute.getTime() - 500;
    const NativeDate = global.Date;
    global.Date = class extends NativeDate {
        constructor(...args) {
            super(...(args.length ? args : [fakeNow]));
        }

        static now() {
            return fakeNow;
        }
    };
    try {
        serviceManager.scheduleDailyRuns();
    } finally {
        global.Date = NativeDate;
    }

    await waitFor(
        () => fs.readFileSync(markerPath, 'utf8').trim().split(/\r?\n/).length === 2,
        'the next daily execution',
        25000
    );
    assert.equal(serviceManager.getChildProcessCount(), 1);
});

test('shutdown waits for a scheduled stop and does not restart the service', { timeout: 35000 }, async t => {
    const context = createContext(t);
    const markerPath = path.join(context.root, 'daily-shutdown-starts');
    const service = new Service(
        'daily-shutdown-service',
        context.root,
        process.execPath,
        [
            '-e',
            "require('node:fs').appendFileSync(process.argv[1], 'start\\n'); setInterval(() => {}, 1000)",
            markerPath
        ],
        { dailyRunAt: '08:00' }
    );
    const serviceManager = new ServiceManager([service]);
    context.extraCleanup.push(() => serviceManager.shutdown());
    await serviceManager.startServiceAndWait(service);
    await waitFor(() => fs.existsSync(markerPath), 'the initial scheduled service instance');

    let scheduledStopStarted;
    const scheduledStopStartedPromise = new Promise(resolve => {
        scheduledStopStarted = resolve;
    });
    let releaseScheduledStop;
    const scheduledStopGate = new Promise(resolve => {
        releaseScheduledStop = resolve;
    });
    const stopService = serviceManager.stopService.bind(serviceManager);
    let stopCalls = 0;
    serviceManager.stopService = async (...args) => {
        stopCalls += 1;
        if (stopCalls === 1) {
            scheduledStopStarted();
            await scheduledStopGate;
            return true;
        }
        return stopService(...args);
    };

    const nextMinute = new Date();
    nextMinute.setMinutes(nextMinute.getMinutes() + 1, 0, 0);
    const dailyRunAt = `${String(nextMinute.getHours()).padStart(2, '0')}:` +
        `${String(nextMinute.getMinutes()).padStart(2, '0')}`;
    const fakeNow = nextMinute.getTime() - 500;
    const NativeDate = global.Date;
    global.Date = class extends NativeDate {
        constructor(...args) {
            super(...(args.length ? args : [fakeNow]));
        }

        static now() { return fakeNow; }
    };
    try {
        service.setConfig({ dailyRunAt });
        serviceManager.scheduleDailyRuns();
    } finally {
        global.Date = NativeDate;
    }

    await scheduledStopStartedPromise;
    const shutdown = serviceManager.shutdown();
    releaseScheduledStop();
    await shutdown;

    assert.equal(fs.readFileSync(markerPath, 'utf8').trim().split(/\r?\n/).length, 1);
    assert.equal(serviceManager.getChildProcessCount(), 0);
});

test('the CLI exit command releases ownership and terminates cleanly', { timeout: 15000 }, async t => {
    const context = createContext(t);
    const files = ['Manager.js', 'Master.js', 'Slave.js', 'ServiceManager.js', 'main.js', 'cli.js'];
    for (const file of files) {
        fs.copyFileSync(path.join(moduleRoot, file), path.join(context.root, file));
    }

    const child = spawn(process.execPath, ['main.js', '--master'], {
        cwd: context.root,
        stdio: ['pipe', 'pipe', 'pipe']
    });
    let output = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', chunk => { output += chunk; });
    child.stderr.on('data', chunk => { output += chunk; });
    context.extraCleanup.push(async () => {
        if (child.exitCode === null && child.signalCode === null) {
            child.kill('SIGKILL');
            await waitForExit(child, 5000).catch(() => {});
        }
    });

    await waitFor(
        () => readJson(path.join(context.channelDir, 'active.lock'))?.owner === 'master',
        'the copied CLI process to acquire ownership'
    );
    child.stdin.write('exit\n');
    const exit = await waitForExit(child, 7000);
    assert.equal(exit.code, 0, `CLI exited abnormally. Output: ${output}`);
    assert.equal(readJson(path.join(context.channelDir, 'active.lock')), null);
    assert.equal(readJson(path.join(context.channelDir, 'master-state.json')).role, 'STOPPED');
});

test('starts standalone by default in the current directory without a Fencer loop', {
    timeout: 25000
}, async t => {
    const context = createContext(t);
    const startedPath = path.join(context.root, 'standalone-service-started');
    writeServices(context.root, [{
        id: 'standalone-service',
        name: 'standalone-service',
        path: context.root,
        command: process.execPath,
        args: ['-e', delayedServiceSource, startedPath],
        config: { autoRun: true, restartOnFailure: false }
    }]);

    const files = ['Manager.js', 'Master.js', 'Slave.js', 'ServiceManager.js', 'main.js', 'cli.js'];
    for (const file of files) {
        fs.copyFileSync(path.join(moduleRoot, file), path.join(context.root, file));
    }

    const invalidMode = spawnSync(process.execPath, ['main.js', '--master', '--slave'], {
        cwd: context.root,
        encoding: 'utf8',
        timeout: 5000
    });
    assert.equal(invalidMode.status, 1);
    assert.match(
        `${invalidMode.stdout}${invalidMode.stderr}`,
        /Choose only one mode/
    );

    const env = { ...process.env };
    delete env.WATCHDOG_CHANNEL_DIR;
    delete env.WATCHDOG_NODE_ID;
    const child = spawn(process.execPath, ['main.js'], {
        cwd: context.root,
        stdio: ['pipe', 'pipe', 'pipe'],
        env
    });
    let output = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', chunk => { output += chunk; });
    child.stderr.on('data', chunk => { output += chunk; });
    context.extraCleanup.push(async () => {
        if (child.exitCode === null && child.signalCode === null) {
            child.kill('SIGKILL');
            await waitForExit(child, 5000).catch(() => {});
        }
    });

    await waitFor(
        () => readJson(path.join(context.root, 'active.lock'))?.owner === 'master',
        'standalone mode to acquire its local active lock'
    );
    await waitFor(() => fs.existsSync(startedPath), 'the standalone auto-run service');
    const heartbeat = readJson(path.join(context.root, 'master-state.json')).heartbeat;
    await new Promise(resolve => setTimeout(resolve, 1500));
    assert.equal(
        readJson(path.join(context.root, 'master-state.json')).heartbeat,
        heartbeat,
        'standalone mode should not run the Master heartbeat/Fencer loop'
    );

    child.stdin.write('exit\n');
    const exit = await waitForExit(child, 15000);
    assert.equal(exit.code, 0, `Standalone CLI exited abnormally. Output: ${output}`);
    assert.equal(readJson(path.join(context.root, 'active.lock')), null);
});
