// Shared Master/Slave utilities with per-node state files and exclusive active ownership.
const fs = require('fs');
const path = require('path');
const os = require('os');
const { randomBytes } = require('crypto');
const { spawnSync } = require('child_process');
const { Service, ServiceManager, atomicWriteFileSync } = require('./ServiceManager');

class Manager {
    #nodeName;
    #channelDir;
    #hostId;
    #activeLock;
    #nodeInstanceLock;
    #managerEvents = [];
    #servicesFileSnapshot = null;
    #loopRunning = false;
    #intervalMs = 1000; // Default interval for the event loop in milliseconds
    #timerId;
    #loopPromise = Promise.resolve();

    #localFencer;
    #sharedStorageFailure = false;
    #shutdownController;
    #shutdownPromise;

    constructor(
        nodeName = 'test',
        channelDir = process.env.WATCHDOG_CHANNEL_DIR || path.join(__dirname, 'channel'),
        hostId = process.env.WATCHDOG_NODE_ID
    ) {
        this.#nodeName = nodeName;
        if (typeof channelDir !== 'string' || !channelDir.trim()) {
            throw new Error('WATCHDOG_CHANNEL_DIR must be a non-empty shared-folder path');
        }
        if (process.env.WATCHDOG_CHANNEL_DIR && !hostId) {
            throw new Error('Set a unique WATCHDOG_NODE_ID when using a shared WATCHDOG_CHANNEL_DIR');
        }
        const resolvedHostId = hostId || os.hostname();
        if (typeof resolvedHostId !== 'string' || !resolvedHostId.trim()) {
            throw new Error('WATCHDOG_NODE_ID must be a non-empty unique host identifier');
        }
        this.#channelDir = path.resolve(channelDir);
        this.#hostId = resolvedHostId.trim();
        this.services = new Map(); // Map of serviceName to Service instance
        this.serviceIds = new Map(); // Map of serviceName to stable service ID
        this.serviceManager = new ServiceManager([], {
            logDirectory: path.join(this.#channelDir, 'logs'),
            nodeId: this.#hostId
        });

        this.#localFencer = new Fencer();
        this.serviceManager.setFencer(this.#localFencer);
        this.serviceManager.setStateChangeHandler(runningCount => {
            if (!this.#activeLock) return;
            try {
                this.setServiceState(runningCount ? 'RUNNING' : 'NOT_RUNNING');
            } catch (error) {
                this.#localFencer.setFlag(4, true);
                this.#sharedStorageFailure = true;
                console.error('Failed to persist service state:', error.message);
            }
        });
        this.LF = this.#localFencer; // expose the fencer for external use
        this.#shutdownController = new AbortController();
    }

    // EVENT LOOP METHODS

    async mainLoop() {
        if (!this.#loopRunning) return;

        try {
            for (const event of this.#managerEvents) {
                await event();
            }
        } catch (error) {
            console.error('Error in main loop:', error);
            this.#sharedStorageFailure = true;
            try {
                await this.serviceManager.stopAllServices();
            } catch (stopError) {
                console.error('Failed to stop services after shared-state failure:', stopError);
            }
        } finally {
            if (this.#loopRunning) {
                this.#scheduleMainLoop();
            }
        }
    }

    #scheduleMainLoop() {
        this.#timerId = setTimeout(() => {
            this.#timerId = null;
            this.#loopPromise = this.mainLoop();
        }, this.#intervalMs);
    }

    startEventLoop() {
        if (!this.#loopRunning && !this.#shutdownController.signal.aborted) {
            this.#loopRunning = true;
            this.#scheduleMainLoop();
        }
    }

    stopEventLoop() {
        if (this.#timerId) {
            clearTimeout(this.#timerId);
            this.#timerId = null;
        }
        this.#localFencer.clearFlags();
        this.#loopRunning = false;
    }

    getShutdownSignal() {
        return this.#shutdownController.signal;
    }

    hasSharedStorageFailure() {
        return this.#sharedStorageFailure;
    }

    clearSharedStorageFailure() {
        this.#sharedStorageFailure = false;
    }

    forgetActiveLockReferenceIfLost() {
        if (this.ownsActiveLock()) return false;
        this.#activeLock = null;
        return true;
    }

    shutdown() {
        if (this.#shutdownPromise) return this.#shutdownPromise;

        this.#shutdownController.abort();
        this.stopEventLoop();
        this.#shutdownPromise = (async () => {
            await this.#loopPromise;
            await this.serviceManager.shutdown();
            if (['master', 'slave'].includes(this.#nodeName) && this.#nodeInstanceLock) {
                try {
                    const lock = this.readActiveLock();
                    if (!lock || lock.owner !== this.#nodeName || this.#activeLock) {
                        try {
                            this.writeOwnState({
                                role: 'STOPPED',
                                serviceState: 'NOT_RUNNING',
                                lastTransitionReason: 'shutdown'
                            });
                        } finally {
                            this.releaseActiveLock();
                        }
                    } else {
                        this.releaseActiveLock();
                    }
                } finally {
                    this.releaseNodeInstanceLock();
                }
            }
        })();
        return this.#shutdownPromise;
    }

    registerEvent(func) {
        if (func && typeof func === 'function') {
            this.#managerEvents.push(func);
            return true;
        }
        return false;
    }

    unregisterEvent(event) {
        this.#managerEvents = this.#managerEvents.filter(cb => cb !== event);
    }

    uptime() {
        const uptimeInSeconds = process.uptime();
        return Math.floor(uptimeInSeconds);
    }

    #statePath(node) {
        return path.join(this.#channelDir, `${node}-state.json`);
    }

    #initialState(node) {
        return {
            node,
            hostId: null,
            pid: null,
            role: node === 'master' ? 'INIT' : 'STANDBY',
            epoch: 0,
            heartbeat: 0,
            serviceState: 'NOT_RUNNING',
            lastTransitionReason: 'initialized',
            updatedAt: 0
        };
    }

    #validateNodeState(state, node) {
        const validRoles = node === 'master'
            ? ['INIT', 'WAITING_HANDOVER', 'ACTIVE', 'YIELDING', 'STOPPED']
            : ['STANDBY', 'PROMOTING', 'ACTIVE', 'YIELDED', 'STOPPED'];
        const validKeys = [
            'node', 'hostId', 'pid', 'role', 'epoch', 'heartbeat',
            'serviceState', 'lastTransitionReason', 'updatedAt'
        ];
        if (!state || typeof state !== 'object' || Array.isArray(state) ||
            Object.keys(state).some(key => !validKeys.includes(key)) ||
            state.node !== node || !validRoles.includes(state.role) ||
            (state.hostId !== undefined &&
                state.hostId !== null &&
                (typeof state.hostId !== 'string' || !state.hostId.trim())) ||
            !(state.pid === null || (Number.isSafeInteger(state.pid) && state.pid > 0)) ||
            !Number.isSafeInteger(state.epoch) || state.epoch < 0 ||
            !Number.isSafeInteger(state.heartbeat) || state.heartbeat < 0 ||
            !['NOT_RUNNING', 'STARTING', 'RUNNING', 'DEGRADED'].includes(state.serviceState) ||
            typeof state.lastTransitionReason !== 'string' ||
            !Number.isFinite(state.updatedAt)) {
            throw new Error(`Invalid ${node}-state.json schema`);
        }
        return state;
    }

    #readNodeState(node) {
        let contents;
        try {
            contents = fs.readFileSync(this.#statePath(node), 'utf8');
        } catch (error) {
            if (error.code === 'ENOENT') return this.#initialState(node);
            this.#localFencer.setFlag(2, true);
            throw error;
        }
        let state;
        try {
            state = JSON.parse(contents);
        } catch (error) {
            this.#localFencer.setFlag(2, true);
            throw new Error(`Invalid JSON in ${node}-state.json: ${error.message}`);
        }
        try {
            return this.#validateNodeState(state, node);
        } catch (error) {
            this.#localFencer.setFlag(2, true);
            throw error;
        }
    }

    readMasterState() {
        return this.#readNodeState('master');
    }

    readSlaveState() {
        return this.#readNodeState('slave');
    }

    readOwnState() {
        if (!['master', 'slave'].includes(this.#nodeName)) {
            throw new Error('This Manager instance is not a Master or Slave node');
        }
        return this.#readNodeState(this.#nodeName);
    }

    writeOwnState(updates) {
        if (!['master', 'slave'].includes(this.#nodeName)) {
            throw new Error('Only Master or Slave may write node state');
        }
        if (!updates || typeof updates !== 'object' || Array.isArray(updates)) {
            throw new TypeError('Node state updates must be an object');
        }
        const state = {
            ...this.readOwnState(),
            ...updates,
            node: this.#nodeName,
            hostId: this.#hostId,
            pid: process.pid,
            updatedAt: Date.now()
        };
        this.#validateNodeState(state, this.#nodeName);
        try {
            fs.mkdirSync(this.#channelDir, { recursive: true });
            atomicWriteFileSync(this.#statePath(this.#nodeName), JSON.stringify(state, null, 2), this.#localFencer);
        } catch (error) {
            this.#localFencer.setFlag(4, true);
            throw error;
        }
        return state;
    }

    readActiveLock() {
        let contents;
        try {
            contents = fs.readFileSync(path.join(this.#channelDir, 'active.lock'), 'utf8');
        } catch (error) {
            if (error.code === 'ENOENT') return null;
            this.#localFencer.setFlag(2, true);
            throw error;
        }
        let lock;
        try {
            lock = JSON.parse(contents);
        } catch (error) {
            this.#localFencer.setFlag(2, true);
            throw new Error(`Invalid active.lock JSON: ${error.message}`);
        }
        if (!lock || !['master', 'slave'].includes(lock.owner) ||
            Object.keys(lock).some(key => !['owner', 'pid', 'epoch', 'hostId'].includes(key)) ||
            !Number.isSafeInteger(lock.pid) || lock.pid <= 0 ||
            !Number.isSafeInteger(lock.epoch) || lock.epoch < 1 ||
            (lock.hostId !== undefined &&
                (typeof lock.hostId !== 'string' || !lock.hostId.trim()))) {
            this.#localFencer.setFlag(2, true);
            throw new Error('Invalid active.lock schema');
        }
        return lock;
    }

    #isProcessAlive(pid) {
        try {
            process.kill(pid, 0);
            return true;
        } catch (error) {
            if (error.code === 'ESRCH') return false;
            if (error.code === 'EPERM') return true;
            throw error;
        }
    }

    isProcessAlive(pid) {
        if (!Number.isSafeInteger(pid) || pid <= 0) {
            throw new TypeError('PID must be a positive safe integer');
        }
        return this.#isProcessAlive(pid);
    }

    isOwnerOnCurrentHost(lock) {
        return Boolean(lock && typeof lock.hostId === 'string' && lock.hostId === this.#hostId);
    }

    #isBeforeCurrentBoot(timestamp) {
        return timestamp < Date.now() - os.uptime() * 1000;
    }

    isOwnerFromPreviousBoot(lock) {
        if (!this.isOwnerOnCurrentHost(lock)) return false;
        const state = lock.owner === 'master'
            ? this.readMasterState()
            : this.readSlaveState();
        return state.hostId === lock.hostId &&
            state.pid === lock.pid &&
            state.epoch === lock.epoch &&
            this.#isBeforeCurrentBoot(state.updatedAt);
    }

    #isStaleLocalOwner(lock) {
        return !this.#isProcessAlive(lock.pid) || this.isOwnerFromPreviousBoot(lock);
    }

    #readJsonFileWhileBeingCreated(filePath, label) {
        const deadline = Date.now() + 1000;
        let lastError;
        while (Date.now() < deadline) {
            let contents;
            try {
                contents = fs.readFileSync(filePath, 'utf8');
            } catch (error) {
                if (error.code === 'ENOENT') return null;
                throw error;
            }
            if (contents.trim()) {
                try {
                    return { contents, value: JSON.parse(contents) };
                } catch (error) {
                    lastError = error;
                }
            }
            Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
        }
        if (lastError) throw new Error(`Invalid ${label} JSON: ${lastError.message}`);
        return null;
    }

    #removeStaleReaper(reaperPath) {
        const firstRead = this.#readJsonFileWhileBeingCreated(reaperPath, path.basename(reaperPath));
        if (!firstRead) return false;
        const reaper = firstRead.value;
        if (!reaper || !Number.isSafeInteger(reaper.pid) || reaper.pid <= 0 ||
            !Number.isFinite(reaper.startedAt) || typeof reaper.hostId !== 'string') {
            throw new Error(`Invalid ${path.basename(reaperPath)} schema`);
        }
        if (!this.isOwnerOnCurrentHost(reaper)) return false;
        if (this.#isProcessAlive(reaper.pid) &&
            !this.#isBeforeCurrentBoot(reaper.startedAt)) return false;

        const current = this.#readJsonFileWhileBeingCreated(reaperPath, path.basename(reaperPath));
        if (!current || current.contents !== firstRead.contents ||
            !this.isOwnerOnCurrentHost(current.value) ||
            (this.#isProcessAlive(current.value.pid) &&
                !this.#isBeforeCurrentBoot(current.value.startedAt))) {
            return false;
        }
        fs.unlinkSync(reaperPath);
        return true;
    }

    acquireNodeInstanceLock() {
        if (!['master', 'slave'].includes(this.#nodeName)) {
            throw new Error('Only Master or Slave may acquire a node instance lock');
        }
        if (this.#nodeInstanceLock) return true;

        fs.mkdirSync(this.#channelDir, { recursive: true });
        const lockPath = path.join(this.#channelDir, `${this.#nodeName}.instance.lock`);
        const reaperPath = `${lockPath}.reaper`;
        for (let attempt = 0; attempt < 3; attempt++) {
            const lock = {
                hostId: this.#hostId,
                pid: process.pid,
                token: randomBytes(16).toString('hex'),
                startedAt: Date.now()
            };
            let fd;
            try {
                fd = fs.openSync(lockPath, 'wx');
            } catch (error) {
                if (error.code !== 'EEXIST') throw error;
                const existing = this.#readJsonFileWhileBeingCreated(lockPath, path.basename(lockPath));
                if (!existing) continue;
                if (!existing.value || !Number.isSafeInteger(existing.value.pid) ||
                    existing.value.pid <= 0 || typeof existing.value.token !== 'string' ||
                    !Number.isFinite(existing.value.startedAt) ||
                    (existing.value.hostId !== undefined &&
                        (typeof existing.value.hostId !== 'string' || !existing.value.hostId.trim()))) {
                    throw new Error(`Invalid ${path.basename(lockPath)} schema`);
                }
                if (!this.isOwnerOnCurrentHost(existing.value)) {
                    throw new Error(
                        `A ${this.#nodeName} instance lock belongs to host ` +
                        `'${existing.value.hostId || 'unknown'}'; remote ownership cannot be checked or reclaimed`
                    );
                }
                if (this.#isProcessAlive(existing.value.pid) &&
                    !this.#isBeforeCurrentBoot(existing.value.startedAt)) {
                    throw new Error(
                        `Another ${this.#nodeName} process on this host (PID ${existing.value.pid}) ` +
                        'already writes this node state'
                    );
                }

                let reaperFd;
                try {
                    reaperFd = fs.openSync(reaperPath, 'wx');
                } catch (reaperError) {
                    if (reaperError.code !== 'EEXIST') throw reaperError;
                    if (this.#removeStaleReaper(reaperPath)) continue;
                    throw new Error(`Node lock recovery is already in progress: ${reaperPath}`);
                }
                try {
                    fs.writeFileSync(reaperFd, JSON.stringify({
                        hostId: this.#hostId,
                        pid: process.pid,
                        startedAt: Date.now()
                    }));
                    fs.fsyncSync(reaperFd);
                    fs.closeSync(reaperFd);
                    reaperFd = undefined;

                    const current = this.#readJsonFileWhileBeingCreated(lockPath, path.basename(lockPath));
                    if (current && current.contents === existing.contents &&
                        current.value.token === existing.value.token &&
                        this.isOwnerOnCurrentHost(current.value) &&
                        (!this.#isProcessAlive(current.value.pid) ||
                            this.#isBeforeCurrentBoot(current.value.startedAt))) {
                        fs.unlinkSync(lockPath);
                    }
                } finally {
                    if (reaperFd !== undefined) fs.closeSync(reaperFd);
                    fs.unlinkSync(reaperPath);
                }
                continue;
            }

            try {
                fs.writeFileSync(fd, JSON.stringify(lock, null, 2));
                fs.fsyncSync(fd);
                fs.closeSync(fd);
                fd = undefined;
                this.#nodeInstanceLock = lock;
                return true;
            } catch (error) {
                if (fd !== undefined) fs.closeSync(fd);
                fs.unlinkSync(lockPath);
                throw error;
            }
        }
        throw new Error(`Could not acquire ${this.#nodeName} instance lock after recovery attempts`);
    }

    releaseNodeInstanceLock() {
        if (!this.#nodeInstanceLock) return false;
        const lockPath = path.join(this.#channelDir, `${this.#nodeName}.instance.lock`);
        const current = this.#readJsonFileWhileBeingCreated(lockPath, path.basename(lockPath));
        if (!current) {
            this.#nodeInstanceLock = null;
            return false;
        }
        if (current.value.pid !== this.#nodeInstanceLock.pid ||
            current.value.hostId !== this.#nodeInstanceLock.hostId ||
            current.value.token !== this.#nodeInstanceLock.token) {
            throw new Error(`Refusing to release another ${this.#nodeName} instance lock`);
        }
        fs.unlinkSync(lockPath);
        this.#nodeInstanceLock = null;
        return true;
    }

    fenceStaleActiveLock(expectedLock) {
        const current = this.readActiveLock();
        if (!current || !expectedLock ||
            current.owner !== expectedLock.owner ||
            current.pid !== expectedLock.pid ||
            current.epoch !== expectedLock.epoch ||
            current.hostId !== expectedLock.hostId) {
            return false;
        }
        if (!this.isOwnerOnCurrentHost(current)) {
            throw new Error(
                `Cannot fence active owner on remote or unknown host '${current.hostId || 'unknown'}'; ` +
                'configure remote fencing before automatic takeover'
            );
        }
        if (!this.#isProcessAlive(current.pid) || this.isOwnerFromPreviousBoot(current)) {
            return this.reclaimStaleActiveLock(current);
        }
        if (current.pid === process.pid) {
            throw new Error('Refusing to fence the current process');
        }
        const ownerState = current.owner === 'master'
            ? this.readMasterState()
            : this.readSlaveState();
        const validOwnerRoles = current.owner === 'slave'
            ? ['ACTIVE', 'YIELDED']
            : ['ACTIVE'];
        if (ownerState.hostId !== current.hostId || ownerState.pid !== current.pid ||
            !validOwnerRoles.includes(ownerState.role)) {
            throw new Error('Refusing to fence an owner whose node state does not match active.lock');
        }
        if (process.platform !== 'win32') {
            throw new Error(
                'Live-owner process-tree fencing is supported only on Windows; ' +
                'configure external fencing before running this deployment elsewhere'
            );
        }

        const processStart = spawnSync('powershell.exe', [
            '-NoProfile',
            '-NonInteractive',
            '-Command',
            `$p=Get-Process -Id ${current.pid} -ErrorAction SilentlyContinue; ` +
                'if($p){[Console]::Write($p.StartTime.ToUniversalTime().ToFileTimeUtc())}'
        ], {
            encoding: 'utf8',
            windowsHide: true,
            timeout: 5000
        });
        const fileTime = Number((processStart.stdout || '').trim());
        if (processStart.error || processStart.status !== 0 || !Number.isFinite(fileTime)) {
            throw new Error(`Could not verify the creation time of active owner PID ${current.pid}`);
        }
        const processStartedAt = fileTime / 10000 - 11644473600000;
        if (processStartedAt > ownerState.updatedAt + 1000) {
            throw new Error(`Active owner PID ${current.pid} was reused by a newer process`);
        }

        const result = spawnSync('taskkill.exe', [
            '/PID', String(current.pid), '/T', '/F'
        ], {
            encoding: 'utf8',
            windowsHide: true,
            timeout: 10000
        });
        if (result.error) {
            throw new Error(`Could not run taskkill for active owner PID ${current.pid}: ${result.error.message}`);
        }
        if (this.#isProcessAlive(current.pid)) {
            const details = (result.stderr || result.stdout || '').trim();
            throw new Error(
                `Could not fence active owner PID ${current.pid}` +
                (details ? `: ${details}` : '')
            );
        }
        return this.reclaimStaleActiveLock(current);
    }

    acquireActiveLock(owner = this.#nodeName) {
        if (!['master', 'slave'].includes(owner) || owner !== this.#nodeName) {
            throw new Error('A node may only acquire the active lock for itself');
        }
        if (!this.#nodeInstanceLock) {
            throw new Error('Acquire the node instance lock before active ownership');
        }
        if (this.#activeLock) {
            const current = this.readActiveLock();
            return Boolean(current &&
                current.owner === this.#activeLock.owner &&
                current.hostId === this.#activeLock.hostId &&
                current.pid === this.#activeLock.pid &&
                current.epoch === this.#activeLock.epoch);
        }

        const masterState = this.readMasterState();
        const slaveState = this.readSlaveState();
        const epoch = Math.max(masterState.epoch, slaveState.epoch) + 1;
        const lock = { owner, hostId: this.#hostId, pid: process.pid, epoch };
        const lockPath = path.join(this.#channelDir, 'active.lock');
        fs.mkdirSync(this.#channelDir, { recursive: true });

        let fd;
        try {
            fd = fs.openSync(lockPath, 'wx');
        } catch (error) {
            if (error.code !== 'EEXIST') throw error;
            const existing = this.readActiveLock();
            if (existing && this.isOwnerOnCurrentHost(existing) &&
                this.#isStaleLocalOwner(existing)) {
                if (this.reclaimStaleActiveLock(existing)) {
                    return this.acquireActiveLock(owner);
                }
                const current = this.readActiveLock();
                if (current &&
                    current.owner === existing.owner &&
                    current.hostId === existing.hostId &&
                    current.pid === existing.pid &&
                    current.epoch === existing.epoch) {
                    throw new Error('Could not safely reclaim stale active.lock; inspect active.lock.reaper');
                }
            }
            return false;
        }

        try {
            fs.writeFileSync(fd, JSON.stringify(lock, null, 2));
            fs.fsyncSync(fd);
            fs.closeSync(fd);
            fd = undefined;
            this.#activeLock = lock;
            this.writeOwnState({ epoch });
            return true;
        } catch (error) {
            if (fd !== undefined) {
                try {
                    fs.closeSync(fd);
                } catch (closeError) {
                    error.message += `; failed to close active.lock: ${closeError.message}`;
                }
            }
            try {
                fs.unlinkSync(lockPath);
            } catch (cleanupError) {
                if (cleanupError.code !== 'ENOENT') {
                    error.message += `; failed to clean up active.lock: ${cleanupError.message}`;
                }
            }
            this.#activeLock = null;
            throw error;
        }
    }

    reclaimStaleActiveLock(expectedLock) {
        if (!expectedLock || !this.isOwnerOnCurrentHost(expectedLock) ||
            !this.#isStaleLocalOwner(expectedLock)) return false;

        return this.#reclaimActiveLock(expectedLock, null);
    }

    reclaimExpiredActiveLock(expectedLock, expectedHeartbeat) {
        if (!expectedLock || this.isOwnerOnCurrentHost(expectedLock) ||
            !Number.isSafeInteger(expectedHeartbeat) || expectedHeartbeat < 0) {
            return false;
        }
        return this.#reclaimActiveLock(expectedLock, expectedHeartbeat);
    }

    #reclaimActiveLock(expectedLock, expectedHeartbeat) {
        const lockPath = path.join(this.#channelDir, 'active.lock');
        const reaperPath = `${lockPath}.reaper`;
        let reaperFd;
        try {
            reaperFd = fs.openSync(reaperPath, 'wx');
        } catch (error) {
            if (error.code === 'EEXIST') {
                if (this.#removeStaleReaper(reaperPath)) {
                    return this.#reclaimActiveLock(expectedLock, expectedHeartbeat);
                }
                return false;
            }
            throw error;
        }

        try {
            fs.writeFileSync(reaperFd, JSON.stringify({
                hostId: this.#hostId,
                pid: process.pid,
                startedAt: Date.now()
            }));
            fs.fsyncSync(reaperFd);
            fs.closeSync(reaperFd);
            reaperFd = undefined;

            const current = this.readActiveLock();
            if (!current ||
                current.owner !== expectedLock.owner ||
                current.pid !== expectedLock.pid ||
                current.epoch !== expectedLock.epoch ||
                current.hostId !== expectedLock.hostId) {
                return false;
            }
            if (expectedHeartbeat === null) {
                if (!this.isOwnerOnCurrentHost(current) || !this.#isStaleLocalOwner(current)) return false;
            } else {
                if (this.isOwnerOnCurrentHost(current)) return false;
                const ownerState = current.owner === 'master'
                    ? this.readMasterState()
                    : this.readSlaveState();
                const validRoles = current.owner === 'slave'
                    ? ['ACTIVE', 'YIELDED']
                    : ['ACTIVE'];
                if (ownerState.hostId !== current.hostId ||
                    ownerState.pid !== current.pid ||
                    ownerState.epoch !== current.epoch ||
                    ownerState.heartbeat !== expectedHeartbeat ||
                    !validRoles.includes(ownerState.role)) {
                    return false;
                }
            }
            const ownState = this.readOwnState();
            if (ownState.epoch < current.epoch) {
                this.writeOwnState({
                    epoch: current.epoch,
                    lastTransitionReason: `reclaimed stale ${current.owner} lock`
                });
            }
            fs.unlinkSync(lockPath);
            return true;
        } finally {
            if (reaperFd !== undefined) fs.closeSync(reaperFd);
            fs.unlinkSync(reaperPath);
        }
    }

    releaseActiveLock() {
        if (!this.#activeLock) return false;
        const lockPath = path.join(this.#channelDir, 'active.lock');
        const current = this.readActiveLock();
        if (!current) {
            this.#activeLock = null;
            return false;
        }
        if (current.owner !== this.#activeLock.owner ||
            current.pid !== this.#activeLock.pid ||
            current.epoch !== this.#activeLock.epoch ||
            current.hostId !== this.#activeLock.hostId) {
            throw new Error('Refusing to release active.lock owned by another node or epoch');
        }
        fs.unlinkSync(lockPath);
        this.#activeLock = null;
        return true;
    }

    assertActiveLockHeld() {
        const current = this.readActiveLock();
        if (!this.#activeLock || !current ||
            current.owner !== this.#activeLock.owner ||
            current.pid !== this.#activeLock.pid ||
            current.epoch !== this.#activeLock.epoch ||
            current.hostId !== this.#activeLock.hostId ||
            current.owner !== this.#nodeName) {
            throw new Error('This node does not hold active.lock');
        }
    }

    ownsActiveLock() {
        if (!this.#activeLock) return false;
        const current = this.readActiveLock();
        return Boolean(current &&
            current.owner === this.#activeLock.owner &&
            current.hostId === this.#activeLock.hostId &&
            current.pid === this.#activeLock.pid &&
            current.epoch === this.#activeLock.epoch &&
            current.owner === this.#nodeName);
    }

    getStatus() {
        const status = this.getStatusRaw();
        return {
            'Active Node': status.activeNode,
            'Service State': status.serviceState,
            Heartbeat: status.heartbeat,
            'Handover Requested': status.handoverRequested,
            'Last Transition Reason': status.lastTransitionReason,
            'Handover Acknowledged': status.handoverAcknowledged,
            'Running Since': `${this.uptime()} seconds`,
            'Services Count': this.services.size,
            Services: Array.from(this.services.keys())
        };
    }

    getStatusRaw() {
        const master = this.readMasterState();
        const slave = this.readSlaveState();
        const lock = this.readActiveLock();
        const activeState = lock && lock.owner === 'master' ? master : slave;
        return {
            activeNode: lock ? lock.owner : 'none',
            serviceState: lock ? activeState.serviceState : 'NOT_RUNNING',
            heartbeat: master.heartbeat,
            handoverRequested: master.role === 'WAITING_HANDOVER',
            lastTransitionReason: master.role === 'WAITING_HANDOVER' ? master.lastTransitionReason :
                lock ? activeState.lastTransitionReason : master.lastTransitionReason,
            handoverAcknowledged: slave.role === 'YIELDED',
            masterRole: master.role,
            slaveRole: slave.role,
            slaveHeartbeat: slave.heartbeat,
            runningSince: this.uptime(),
            servicesCount: this.services.size,
            services: Array.from(this.services.keys())
        };
    }

    // GET FUNCTIONS
    
    getActiveNode() {
        let status = this.getStatusRaw();
        return status ? status.activeNode : null;
    }

    getServiceState() {
        let status = this.getStatusRaw();
        return status ? status.serviceState : null;
    }

    // this will be used by the slave to read the heartbeat from the status file
    getHeartbeat() {
        let status = this.getStatusRaw();
        return status ? status.heartbeat : null;
    }

    getHandoverRequested() {
        let status = this.getStatusRaw();
        return status ? status.handoverRequested : null;
    }

    getHandoverAcknowledged() {
        let status = this.getStatusRaw();
        return status ? status.handoverAcknowledged : null;
    }

    getLastTransitionReason() {
        let status = this.getStatusRaw();
        return status ? status.lastTransitionReason : null;
    }

    getServicesCount() {
        let status = this.getStatusRaw();
        return status ? status.servicesCount : null;
    }

    getServices() {
        let status = this.getStatusRaw();
        return status ? status.services : null;
    }

    getServiceList() {
        return Array.from(this.services.entries()).map(([name, service]) => ({
            id: this.serviceIds.get(name),
            name,
            path: service.getPath(),
            command: service.getCommand(),
            args: service.getArgs(),
            running: Boolean(this.serviceManager.getChildProcessByName(name)),
            pid: this.serviceManager.getChildProcessByName(name)?.pid || null
        }));
    }

    getAvailableServices() {
        return this.getServiceList();
    }

    resolveServiceName(identifier) {
        if (this.services.has(identifier)) {
            return identifier;
        }
        const serviceEntry = Array.from(this.serviceIds.entries())
            .find(([, id]) => id === identifier);
        return serviceEntry ? serviceEntry[0] : null;
    }

    async startService(identifier) {
        this.#assertCanManageServices();
        const name = this.resolveServiceName(identifier);
        const service = name && this.services.get(name);
        if (!service) {
            throw new Error(`Unknown service '${identifier}'`);
        }

        const child = await this.serviceManager.startServiceAndWait(service);
        return { id: this.serviceIds.get(name), name, pid: child.pid };
    }

    async stopService(identifier) {
        this.#assertCanManageServices();
        const name = this.resolveServiceName(identifier);
        if (!name) {
            throw new Error(`Service '${identifier}' is not running`);
        }
        if (!await this.serviceManager.stopService(name)) {
            throw new Error(`Service '${identifier}' is not running`);
        }
        return { id: this.serviceIds.get(name), name, stopped: true };
    }

    async stopAllServices() {
        this.#assertCanManageServices();
        await this.serviceManager.stopAllServices();
        this.setServiceState('NOT_RUNNING');
    }

    // Returns a tabular view of each service and its editable config.
    getAllServices() {
        return Array.from(this.services.entries()).map(([name, service]) => ({
            id: this.serviceIds.get(name),
            name,
            ...service.getConfig()
        }));
    }

    getServiceNameById(serviceId) {
        const serviceEntry = Array.from(this.serviceIds.entries())
            .find(([, id]) => id === serviceId);
        return serviceEntry ? serviceEntry[0] : null;
    }

    getConfig(serviceId, key = undefined) {
        if (serviceId === undefined) {
            return this.getAllServices();
        }

        const serviceName = this.getServiceNameById(serviceId);
        if (!serviceName) {
            throw new Error(`Unknown service ID '${serviceId}'`);
        }

        const service = this.services.get(serviceName);
        if (!service) {
            throw new Error(`Unknown service '${serviceName}'`);
        }
        const config = service.getConfig();
        if (key === undefined) {
            return Object.entries(config).map(([configKey, value]) => ({
                key: configKey,
                value
            }));
        }
        if (!Object.prototype.hasOwnProperty.call(config, key)) {
            throw new Error(`Unknown config key '${key}' for service '${serviceName}'`);
        }
        return config[key];
    }

    // this will change editable values of a service from services.json
    // available keys are for "config": "autoRun", "restartOnFailure (optional)", "restartDelay (optional)"
    availableKeys = {
        "autoRun": 'boolean',
        "restartOnFailure": 'boolean',
        "restartDelay": 'number',
        "dailyRunAt": 'string'
    };

    normalizeServiceConfig(config = {}) {
        if (!config || typeof config !== 'object' || Array.isArray(config)) {
            throw new Error('Service config must be an object');
        }

        const defaults = {
            autoRun: false,
            restartOnFailure: false,
            restartDelay: 5000,
            dailyRunAt: null
        };
        const normalized = {};
        for (const [key, expectedType] of Object.entries(this.availableKeys)) {
            const value = Object.prototype.hasOwnProperty.call(config, key)
                ? config[key]
                : defaults[key];
            if (key === 'dailyRunAt') {
                if (value !== null &&
                    (typeof value !== 'string' || !/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(value))) {
                    throw new Error("Config key dailyRunAt must be null or a local 24-hour time in 'HH:mm' format");
                }
                normalized[key] = value;
                continue;
            }
            if (typeof value !== expectedType ||
                (expectedType === 'number' && !Number.isFinite(value))) {
                throw new Error(`Invalid value type for config key '${key}'. Expected ${expectedType}`);
            }
            if (key === 'restartDelay' && value < 0) {
                throw new Error('Config key restartDelay must be zero or greater');
            }
            normalized[key] = value;
        }
        return normalized;
    }

    /**
     * Sets a configuration value for a specific service.
     * @param {string} serviceId 
     * @param {string} key 
     * @param {boolean|number} value 
     * @returns {object} The updated configuration for the service
     * @throws {Error} If the service ID is unknown, the key is invalid, or the value type is incorrect
     */
    setConfig(serviceId, key, value) {
        this.assertActiveLockHeld();
        if (!key || value === undefined) {
            throw new Error('Config requires a service ID, key and value');
        }
        if (!Object.keys(this.availableKeys).includes(key)) {
            throw new Error(
                `Invalid config key '${key}'. Valid keys are: ${Object.keys(this.availableKeys).join(', ')}`
            );
        }

        const expectedType = this.availableKeys[key];
        let parsedValue = value;
        if (typeof value === 'string' && expectedType === 'boolean') {
            if (value.toLowerCase() === 'true') {
                parsedValue = true;
            } else if (value.toLowerCase() === 'false') {
                parsedValue = false;
            }
        } else if (typeof value === 'string' && expectedType === 'number' && value.trim()) {
            parsedValue = Number(value);
        } else if (key === 'dailyRunAt' && typeof value === 'string' &&
            value.toLowerCase() === 'off') {
            parsedValue = null;
        }
        if ((key === 'dailyRunAt'
            ? parsedValue !== null &&
                (typeof parsedValue !== 'string' || !/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(parsedValue))
            : typeof parsedValue !== expectedType) ||
            (expectedType === 'number' && !Number.isFinite(parsedValue))) {
            throw new Error(`Invalid value type for config key '${key}'. Expected ${expectedType}`);
        }
        if (key === 'restartDelay' && parsedValue < 0) {
            throw new Error('Config key restartDelay must be zero or greater');
        }

        const serviceName = this.getServiceNameById(serviceId);
        if (!serviceName) {
            throw new Error(`Unknown service ID '${serviceId}'`);
        }
        const service = this.services.get(serviceName);
        if (!service) {
            throw new Error(`Unknown service '${serviceName}'`);
        }
        const updatedConfig = { ...service.getConfig(), [key]: parsedValue };
        const updatedService = new Service(
            service.getName(),
            service.getPath(),
            service.getCommand(),
            service.getArgs(),
            updatedConfig
        );
        const candidateServices = new Map(this.services);
        candidateServices.set(serviceName, updatedService);
        this.saveServicesToFile(candidateServices, this.serviceIds);
        service.setConfig(updatedConfig);
        this.serviceManager.scheduleDailyRuns();
        return { id: serviceId, name: serviceName, key, value: parsedValue };
    }

    
    // SET FUNCTIONS

    setActiveNode(node) {
        if (!['master', 'slave', 'none', 'takeover'].includes(node)) {
            throw new Error(`Unknown active node '${node}'`);
        }
        if (!['master', 'slave'].includes(this.#nodeName)) return;

        if (node === 'takeover') {
            if (this.#nodeName !== 'master') throw new Error('Only Master can yield to takeover');
            this.writeOwnState({ role: 'YIELDING' });
            this.releaseActiveLock();
            return;
        }
        if ((node === 'master' && this.#nodeName !== 'master') ||
            (node === 'slave' && this.#nodeName !== 'slave')) {
            throw new Error(`Node '${this.#nodeName}' cannot claim role '${node}'`);
        }

        const role = node === 'master'
            ? 'ACTIVE'
            : node === 'slave'
                ? 'ACTIVE'
                : this.#nodeName === 'master' ? 'STOPPED' : 'STANDBY';
        if (role === 'ACTIVE') this.assertActiveLockHeld();
        this.writeOwnState({ role });
        if (node === 'none') this.releaseActiveLock();
    }

    setServiceState(state) {
        if (!['NOT_RUNNING', 'STARTING', 'RUNNING', 'DEGRADED'].includes(state)) {
            throw new Error(`Unknown service state '${state}'`);
        }
        if (['master', 'slave'].includes(this.#nodeName)) {
            const mustHoldActiveLock = Boolean(this.#activeLock);
            if (mustHoldActiveLock) this.assertActiveLockHeld();
            this.writeOwnState({ serviceState: state });
            if (mustHoldActiveLock) this.assertActiveLockHeld();
        }
    }

    setHeartbeat(heartbeat) {
        if (this.#nodeName !== 'master') throw new Error('Only Master may update its heartbeat');
        if (!Number.isSafeInteger(heartbeat) || heartbeat < 0) {
            throw new Error('Heartbeat must be a non-negative integer');
        }
        this.assertActiveLockHeld();
        this.writeOwnState({ heartbeat });
        this.assertActiveLockHeld();
    }

    setSlaveHeartbeat(heartbeat) {
        if (this.#nodeName !== 'slave') throw new Error('Only Slave may update its heartbeat');
        if (!Number.isSafeInteger(heartbeat) || heartbeat < 0) {
            throw new Error('Heartbeat must be a non-negative integer');
        }
        const mustHoldActiveLock = ['ACTIVE', 'PROMOTING'].includes(this.readOwnState().role);
        if (mustHoldActiveLock) {
            this.assertActiveLockHeld();
        }
        this.writeOwnState({ heartbeat });
        if (mustHoldActiveLock) this.assertActiveLockHeld();
    }

    setHandoverRequested(requested) {
        if (this.#nodeName !== 'master') throw new Error('Only Master may request handover');
        if (typeof requested !== 'boolean') throw new TypeError('Handover request must be boolean');
        const state = this.readOwnState();
        const role = requested
            ? 'WAITING_HANDOVER'
            : state.role === 'WAITING_HANDOVER'
                ? this.#activeLock ? 'ACTIVE' : 'INIT'
                : state.role;
        this.writeOwnState({ role });
    }

    setHandoverAcknowledged(acknowledged) {
        if (this.#nodeName !== 'slave') throw new Error('Only Slave may acknowledge handover');
        if (typeof acknowledged !== 'boolean') throw new TypeError('Handover acknowledgement must be boolean');
        if (acknowledged) {
            this.writeOwnState({
                role: 'YIELDED',
                serviceState: 'NOT_RUNNING',
                lastTransitionReason: 'yielded to master'
            });
            this.releaseActiveLock();
        } else {
            const state = this.readOwnState();
            this.writeOwnState({ role: state.role === 'YIELDED' ? 'STANDBY' : state.role });
        }
    }

    setLastTransitionReason(reason) {
        if (typeof reason !== 'string') throw new TypeError('Transition reason must be a string');
        if (['master', 'slave'].includes(this.#nodeName)) {
            this.writeOwnState({ lastTransitionReason: reason });
        }
    }

    updateServicesCount() {
        return this.services.size;
    }

    // SERVICE MANAGEMENT METHODS

    // Both nodes read this registry; only the active lock holder may write it.

    refreshServicesFromFileIfChanged() {
        let contents;
        try {
            contents = fs.readFileSync(path.join(this.#channelDir, 'services.json'), 'utf8');
        } catch (error) {
            if (error.code !== 'ENOENT') throw error;
            if (this.#servicesFileSnapshot === null) return false;
            this.fetchServicesFromFile();
            return true;
        }
        if (contents === this.#servicesFileSnapshot) return false;
        this.fetchServicesFromFile();
        return true;
    }

    fetchServicesFromFile() {
        let servicesArray;
        let servicesFileContents;
        try {
            servicesFileContents = fs.readFileSync(
                path.join(this.#channelDir, 'services.json'),
                'utf8'
            );
            servicesArray = JSON.parse(servicesFileContents);
        } catch (error) {
            if (error.code === 'ENOENT') {
                this.services = new Map();
                this.serviceIds = new Map();
                this.serviceManager.setServices([]);
                this.#servicesFileSnapshot = null;
                return false;
            }
            if (error instanceof SyntaxError) {
                throw new Error(`Invalid JSON in services.json: ${error.message}`);
            }
            throw error;
        }

        if (!Array.isArray(servicesArray)) {
            throw new Error('services.json must contain an array');
        }

        const candidateServices = new Map();
        const candidateIds = new Map();
        const seenIds = new Set();
        servicesArray.forEach((service, index) => {
            const label = `services.json entry ${index}`;
            if (!service || typeof service !== 'object' || Array.isArray(service)) {
                throw new Error(`${label} must be an object`);
            }
            if (typeof service.id !== 'string' || !service.id.trim()) {
                throw new Error(`${label} requires a non-empty string id`);
            }
            const allowedServiceKeys = [
                'id', 'name', 'path', 'command', 'args', 'config',
                ...Object.keys(this.availableKeys)
            ];
            if (Object.keys(service).some(key => !allowedServiceKeys.includes(key))) {
                throw new Error(`${label} contains an unknown property`);
            }
            if (seenIds.has(service.id)) {
                throw new Error(`${label} duplicates service id '${service.id}'`);
            }
            if (typeof service.name !== 'string' || !service.name.trim()) {
                throw new Error(`${label} requires a non-empty string name`);
            }
            if (candidateServices.has(service.name)) {
                throw new Error(`${label} duplicates service name '${service.name}'`);
            }
            if (typeof service.path !== 'string' || !service.path.trim()) {
                throw new Error(`${label} ('${service.name}') requires a working directory path`);
            }
            if (typeof service.command !== 'string' || !service.command.trim()) {
                throw new Error(`${label} ('${service.name}') requires a command`);
            }
            if (service.args !== undefined &&
                (!Array.isArray(service.args) || service.args.some(argument => typeof argument !== 'string'))) {
                throw new Error(`${label} ('${service.name}') args must be an array of strings`);
            }

            const persistedConfig = {};
            for (const key of Object.keys(this.availableKeys)) {
                if (Object.prototype.hasOwnProperty.call(service, key)) {
                    persistedConfig[key] = service[key];
                }
            }
            if (service.config !== undefined) {
                if (!service.config || typeof service.config !== 'object' || Array.isArray(service.config)) {
                    throw new Error(`${label} ('${service.name}') config must be an object`);
                }
                for (const key of Object.keys(service.config)) {
                    if (!Object.prototype.hasOwnProperty.call(this.availableKeys, key)) {
                        throw new Error(`${label} ('${service.name}') has unknown config key '${key}'`);
                    }
                }
                Object.assign(persistedConfig, service.config);
            }
            const config = this.normalizeServiceConfig(persistedConfig);
            candidateServices.set(
                service.name,
                new Service(service.name, service.path, service.command, service.args || [], config, service.id)
            );
            candidateIds.set(service.name, service.id);
            seenIds.add(service.id);
        });

        this.services = candidateServices;
        this.serviceIds = candidateIds;
        this.serviceManager.setServices(Array.from(this.services.values()));
        this.#servicesFileSnapshot = servicesFileContents;
        return true;
    }

    createServiceId() {
        let id;
        do {
            id = randomBytes(2).toString('hex');
        } while (Array.from(this.serviceIds.values()).includes(id));
        return id;
    }

    saveServicesToFile(services = this.services, serviceIds = this.serviceIds) {
        this.assertActiveLockHeld();
        const servicesArray = Array.from(services.values()).map(service => ({
            id: serviceIds.get(service.getName()),
            name: service.getName(),
            path: service.getPath(),
            command: service.getCommand(),
            args: service.getArgs(),
            config: service.getConfig()
        }));
        const contents = JSON.stringify(servicesArray, null, 2);
        fs.mkdirSync(this.#channelDir, { recursive: true });
        atomicWriteFileSync(
            path.join(this.#channelDir, 'services.json'),
            contents,
            this.#localFencer
        );
        this.#servicesFileSnapshot = contents;
    }

    addService(service) {
        this.assertActiveLockHeld();
        if (!service || typeof service.name !== 'string' || !service.name.trim()) {
            throw new Error('Service requires a name');
        }
        if (this.services.has(service.name)) {
            throw new Error(`Service '${service.name}' already exists`);
        }
        if (typeof service.path !== 'string' || !service.path) {
            throw new Error('Service requires a working directory path');
        }
        if (typeof service.command !== 'string' || !service.command) {
            throw new Error('Service requires a command');
        }
        if (service.args !== undefined &&
            (!Array.isArray(service.args) || service.args.some(argument => typeof argument !== 'string'))) {
            throw new Error('Service arguments must be an array of strings');
        }
        const serviceId = this.createServiceId();
        if (service.config && Object.keys(service.config).some(key =>
            !Object.prototype.hasOwnProperty.call(this.availableKeys, key))) {
            throw new Error('Service config contains an unknown key');
        }
        const config = this.normalizeServiceConfig(
            service.config === undefined ? {} : service.config
        );
        const candidateServices = new Map(this.services);
        const candidateIds = new Map(this.serviceIds);
        candidateServices.set(
            service.name,
            new Service(service.name, service.path, service.command, service.args || [], config, serviceId)
        );
        candidateIds.set(service.name, serviceId);
        this.saveServicesToFile(candidateServices, candidateIds);
        this.services = candidateServices;
        this.serviceIds = candidateIds;
        this.serviceManager.setServices(Array.from(this.services.values()));
        this.serviceManager.scheduleDailyRuns();
        this.updateServicesCount();
        return { id: serviceId, name: service.name };
    }

    // Remove a service by its stable ID
    async removeService(serviceId) {
        this.assertActiveLockHeld();
        const serviceEntry = Array.from(this.serviceIds.entries())
            .find(([, id]) => id === serviceId);
        const serviceName = serviceEntry ? serviceEntry[0] : null;
        if (!serviceName) {
            throw new Error(`Unknown service ID '${serviceId}'`);
        }
        await this.serviceManager.stopService(serviceName);
        const candidateServices = new Map(this.services);
        const candidateIds = new Map(this.serviceIds);
        candidateServices.delete(serviceName);
        candidateIds.delete(serviceName);
        this.saveServicesToFile(candidateServices, candidateIds);
        this.services = candidateServices;
        this.serviceIds = candidateIds;
        this.serviceManager.setServices(Array.from(this.services.values()));
        this.serviceManager.scheduleDailyRuns();
        this.updateServicesCount();
        return { id: serviceId, name: serviceName, removed: true };
    }

    async startAllServices(autoRunOnly = false) {
        this.#assertCanManageServices();
        const result = await this.serviceManager.startAllServices(autoRunOnly);
        const state = result.requested === 0
            ? 'NOT_RUNNING'
            : result.failures.length > 0
                ? 'DEGRADED'
                : this.serviceManager.getChildProcessCount() > 0
                    ? 'RUNNING'
                    : 'NOT_RUNNING';
        this.setServiceState(state);
        this.serviceManager.scheduleDailyRuns();
        return result;
    }

    #assertCanManageServices() {
        if (['master', 'slave'].includes(this.#nodeName)) {
            this.assertActiveLockHeld();
        }
    }

}

class Fencer {
    restarted = 0; // independent flag
    flags = {
        "atomicWriteFailed": false, // 000X
        "fileReadFailed": false, // 00X0
        "fileWriteFailed": false, // 0X00
        "serviceStartFailed": false, // X000
    } // this will be passed by outside functions as sum of bits:
    // decimal table:
    // 0: no error
    // 1: atomicWriteFailed
    // 2: fileReadFailed
    // 4: fileWriteFailed
    // 8: serviceStartFailed
    // 3: atomicWriteFailed + fileReadFailed
    // 5: atomicWriteFailed + fileWriteFailed
    // 6: fileReadFailed + fileWriteFailed
    // etc. up to 15: all errors

    setFlag(flag, value) {
        if (flag === 1) {
            this.flags.atomicWriteFailed = value;
        } else if (flag === 2) {
            this.flags.fileReadFailed = value;
        } else if (flag === 4) {
            this.flags.fileWriteFailed = value;
        } else if (flag === 8) {
            this.flags.serviceStartFailed = value;
        }
    }

    clearFlags() {
        this.decimalToFlags(0);
        this.restarted = 0;
    }

    decimalToFlags(decimal) {
        this.flags.atomicWriteFailed = (decimal & 1) !== 0;
        this.flags.fileReadFailed = (decimal & 2) !== 0;
        this.flags.fileWriteFailed = (decimal & 4) !== 0;
        this.flags.serviceStartFailed = (decimal & 8) !== 0;
    }

    flagsToDecimal() {
        let decimal = 0;
        if (this.flags.atomicWriteFailed) decimal |= 1;
        if (this.flags.fileReadFailed) decimal |= 2;
        if (this.flags.fileWriteFailed) decimal |= 4;
        if (this.flags.serviceStartFailed) decimal |= 8;
        return decimal;
    }

    // conditions for hand over and restart:
    // if at least 3 flags are raised, then the fencer will decide to hand over directly to slave.
    // if at least 2 flags are raised, then the fencer will decide to restart the service twice,
    // if restarted flag is >= 2, then the fencer will decide to hand over to slave.
    // if less than 2 flags are raised, then the fencer will decide to continue running.
    // end of conditions.
    decide() {
        const errorCount = Object.values(this.flags).filter(flag => flag).length;
        if (errorCount >= 3) {
            return 'handover';
        }
        if (errorCount >= 2) {
            if (this.restarted < 2) {
                this.restarted += 1;
                return 'restart';
            } else {
                return 'handover';
            }
        }
        return 'continue';
    }

    constructor() {
        this.decimalToFlags(0);
        this.restarted = 0;
    }
}

module.exports = Manager;