// master manager
const Manager = require('./Manager');
const os = require('os');

function delayOrAbort(milliseconds, signal) {
    return new Promise(resolve => {
        let timer;
        const finish = elapsed => {
            clearTimeout(timer);
            signal.removeEventListener('abort', onAbort);
            resolve(elapsed);
        };
        const onAbort = () => finish(false);
        timer = setTimeout(() => finish(true), milliseconds);
        signal.addEventListener('abort', onAbort, { once: true });
        if (signal.aborted) onAbort();
    });
}

class Master extends Manager {
    #startupPromise;
    #maxMissedSlaveHeartbeats = 5;
    #handoverTimeoutMs = 15000;
    #heartbeatPollMs = 1000;
    #standalone;

    constructor(channelDir, hostId, { standalone = false } = {}) {
        super(
            'master',
            standalone ? channelDir || process.cwd() : channelDir,
            standalone ? hostId || process.env.WATCHDOG_NODE_ID || os.hostname() : hostId
        );
        this.#standalone = standalone;
        this.heartbeat = 0;
    }

    begin() {
        this.acquireNodeInstanceLock();
        try {
            if (!this.#standalone) this.registerEvents();
            this.fetchServicesFromFile();
            this.heartbeat = this.readMasterState().heartbeat;
        } catch (error) {
            this.releaseNodeInstanceLock();
            throw error;
        }

        const signal = this.getShutdownSignal();
        const startupFlow = this.#standalone ? Promise.resolve(true) : this.handoverFlow();
        this.#startupPromise = startupFlow.then(async success => {
            if (success && !signal.aborted) {
                if (!this.acquireActiveLock('master')) {
                    throw new Error('Another node holds active.lock; Master cannot start services');
                }
                this.setActiveNode('master');
                this.setHandoverRequested(false);
                this.setServiceState('STARTING');
                await this.startAllServices(true);
                if (!this.#standalone) this.startEventLoop();
            }
        }).catch(async error => {
            try {
                if (this.ownsActiveLock()) await this.stopAllServices();
                this.releaseActiveLock();
                this.releaseNodeInstanceLock();
            } catch (releaseError) {
                console.error('Failed to clean up after Master startup error:', releaseError);
            }
            if (!signal.aborted) {
                console.error('Master startup failed:', error);
            }
        });
        return this.#startupPromise;
    }

    async shutdown() {
        try {
            await super.shutdown();
        } finally {
            if (this.#startupPromise) await this.#startupPromise;
        }
    }

    async handoverFlow() {
        const signal = this.getShutdownSignal();
        if (signal.aborted) return false;
        return this.handoverRequest(signal);
    }

    registerEvents() {
        this.registerEvent(async () => {
            if (this.hasSharedStorageFailure()) {
                await this.#recoverSharedStorage();
                return;
            }

            const decision = this.LF.decide();
            if (decision === 'handover') {
                console.warn("Fencer triggered handover! Yielding to slave...");
                await this.stopAllServices();
                this.setActiveNode('takeover');
                this.stopEventLoop();
                return;
            }
            if (decision === 'restart') {
                console.warn('Fencer requested a service restart.');
                try {
                    await this.stopAllServices();
                    this.setServiceState('STARTING');
                    await this.startAllServices(true);
                } catch (error) {
                    this.LF.setFlag(8, true);
                    throw error;
                }
                this.heartbeat += 1;
                this.setHeartbeat(this.heartbeat);
                return;
            }

            if (decision === 'continue') {
                this.heartbeat += 1;
                this.setHeartbeat(this.heartbeat);
                return;
            }
            if (decision !== 'handover') {
                throw new Error(`Unknown Fencer decision '${decision}'`);
            }
        });
    }

    async #recoverSharedStorage() {
        await this.serviceManager.stopAllServices();
        if (this.ownsActiveLock()) {
            this.clearSharedStorageFailure();
            this.setServiceState('STARTING');
            await this.startAllServices(true);
            return;
        }

        this.forgetActiveLockReferenceIfLost();
        if (!await this.handoverFlow() || this.getShutdownSignal().aborted) return;
        if (!this.acquireActiveLock('master')) {
            throw new Error('Another node holds active.lock; Master cannot recover shared storage');
        }
        this.setActiveNode('master');
        this.setHandoverRequested(false);
        this.setServiceState('STARTING');
        await this.startAllServices(true);
        this.clearSharedStorageFailure();
    }

    async handoverRequest(signal = this.getShutdownSignal()) {
        if (signal.aborted) return false;
        const activeLock = this.readActiveLock();
        if (!activeLock) {
            return true;
        }
        if (activeLock.owner === 'master') {
            if (this.ownsActiveLock()) return true;
            if (this.reclaimIfOwnerStopped(activeLock)) return true;
            throw new Error(`Another Master process (PID ${activeLock.pid}) holds active.lock`);
        }

        if (!this.reclaimIfOwnerStopped(activeLock)) {
            const slave = this.readSlaveState();
            this.setHandoverRequested(true);
            let lastHeartbeat = slave.heartbeat;
            let missedHeartbeats = 0;
            let staleHeartbeatReported = false;
            let completed = false;

            try {
                const deadline = Date.now() + this.#handoverTimeoutMs;
                while (Date.now() < deadline) {
                    if (!await delayOrAbort(this.#heartbeatPollMs, signal)) return false;

                    const currentLock = this.readActiveLock();
                    const currentSlave = this.readSlaveState();
                    if (!currentLock && currentSlave.role === 'YIELDED') {
                        completed = true;
                        return true;
                    }
                    if (!currentLock && this.getActiveNode() === 'none') {
                        completed = true;
                        return true;
                    }
                    if (!currentLock || currentLock.owner !== 'slave' ||
                        currentLock.pid !== activeLock.pid ||
                        currentLock.epoch !== activeLock.epoch ||
                        currentLock.hostId !== activeLock.hostId) {
                        throw new Error('Slave ownership changed unexpectedly during handover');
                    }
                    if (currentSlave.heartbeat === lastHeartbeat) {
                        missedHeartbeats += 1;
                    } else {
                        lastHeartbeat = currentSlave.heartbeat;
                        missedHeartbeats = 0;
                    }

                    if (missedHeartbeats >= this.#maxMissedSlaveHeartbeats) {
                        if (this.reclaimIfOwnerStopped(currentLock)) {
                            completed = true;
                            return true;
                        }
                        const latestLock = this.readActiveLock();
                        if (!latestLock) {
                            completed = true;
                            return true;
                        }
                        if (latestLock.owner !== currentLock.owner ||
                            latestLock.pid !== currentLock.pid ||
                            latestLock.epoch !== currentLock.epoch ||
                            latestLock.hostId !== currentLock.hostId) {
                            throw new Error('Active lock changed unexpectedly during stale-owner check');
                        }
                        if (!staleHeartbeatReported) {
                            console.warn(
                                `Slave heartbeat is stale, but PID ${currentLock.pid} is alive; ` +
                                'waiting for the bounded handover deadline without stealing its lock.'
                            );
                            staleHeartbeatReported = true;
                        }
                    }
                }
                const currentLock = this.readActiveLock();
                if (!currentLock && this.readSlaveState().role === 'YIELDED') {
                    completed = true;
                    return true;
                }
                if (currentLock && currentLock.owner === 'slave' &&
                    this.reclaimIfOwnerStopped(currentLock)) {
                    completed = true;
                    return true;
                }
                const finalSlaveState = this.readSlaveState();
                if (currentLock && currentLock.owner === 'slave' &&
                    missedHeartbeats >= this.#maxMissedSlaveHeartbeats &&
                    finalSlaveState.heartbeat === lastHeartbeat &&
                    ['ACTIVE', 'YIELDED'].includes(finalSlaveState.role) &&
                    this.fenceStaleActiveLock(currentLock)) {
                    completed = true;
                    return true;
                }
                const liveness = missedHeartbeats >= this.#maxMissedSlaveHeartbeats
                    ? `; Slave heartbeat is stale and PID ${currentLock?.pid} is still alive`
                    : '';
                throw new Error(`Slave handover timed out after ${this.#handoverTimeoutMs}ms${liveness}`);
            } finally {
                if (!completed) {
                    if (signal.aborted) this.setLastTransitionReason('handover cancelled');
                    this.setHandoverRequested(false);
                }
            }
        }

        return true;
    }

    reclaimIfOwnerStopped(lock) {
        if (!this.isOwnerOnCurrentHost(lock)) return false;
        if (this.isOwnerFromPreviousBoot(lock)) {
            return this.reclaimStaleActiveLock(lock);
        }
        try {
            process.kill(lock.pid, 0);
            return false;
        } catch (error) {
            if (error.code === 'EPERM') return false;
            if (error.code !== 'ESRCH') throw error;
        }
        if (this.reclaimStaleActiveLock(lock)) return true;
        const current = this.readActiveLock();
        if (!current) return true;
        if (current.owner === lock.owner &&
            current.pid === lock.pid &&
            current.epoch === lock.epoch &&
            current.hostId === lock.hostId) {
            throw new Error('Stale active.lock could not be reclaimed; inspect active.lock.reaper');
        }
        return false;
    }
}

module.exports = Master;