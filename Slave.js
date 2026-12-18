const Manager = require('./Manager');

function delayOrAbort(milliseconds, signal) {
    return new Promise(resolve => {
        const timer = setTimeout(() => finish(true), milliseconds);
        const onAbort = () => finish(false);
        const finish = elapsed => {
            clearTimeout(timer);
            signal.removeEventListener('abort', onAbort);
            resolve(elapsed);
        };
        signal.addEventListener('abort', onAbort, { once: true });
        if (signal.aborted) onAbort();
    });
}

class Slave extends Manager {
    #lastHeartbeat = null;
    #missedHeartbeats = 0;
    #maxMissedHeartbeats = 5;
    #staleOwnerGraceMs = 15000;
    #isTakingOver = false;
    #lastServicesRefreshAt = 0;
    #servicesRefreshIntervalMs = 2000;

    constructor(channelDir, hostId) {
        super('slave', channelDir, hostId);
    }

    begin() {
        this.acquireNodeInstanceLock();
        try {
            this.fetchServicesFromFile();
            const activeLock = this.readActiveLock();
            if (!activeLock || activeLock.owner !== 'slave') {
                this.writeOwnState({ role: 'STANDBY', serviceState: 'NOT_RUNNING' });
            }
            this.#lastHeartbeat = this.getHeartbeat();

            this.registerEvents();
            this.startEventLoop();
        } catch (error) {
            this.releaseNodeInstanceLock();
            throw error;
        }
    }

    registerEvents() {
        this.registerEvent(async () => {
            if (this.hasSharedStorageFailure()) {
                await this.serviceManager.stopAllServices();
                if (this.ownsActiveLock()) {
                    this.clearSharedStorageFailure();
                    this.setServiceState('STARTING');
                    await this.startAllServices(true);
                } else {
                    this.forgetActiveLockReferenceIfLost();
                    this.clearSharedStorageFailure();
                }
            }

            const status = this.getStatusRaw();
            if (status.activeNode === 'master' &&
                Date.now() - this.#lastServicesRefreshAt >= this.#servicesRefreshIntervalMs) {
                this.refreshServicesFromFileIfChanged();
                this.#lastServicesRefreshAt = Date.now();
            }
            const slaveState = this.readOwnState();
            this.setSlaveHeartbeat(slaveState.heartbeat + 1);

            const {
                activeNode,
                heartbeat,
                handoverRequested,
                handoverAcknowledged,
                lastTransitionReason
            } = status;

            // cleanup
            if (activeNode === 'master' && !handoverRequested && handoverAcknowledged) {
                this.setHandoverAcknowledged(false);
            }

            if (activeNode === 'slave') {
                if (handoverRequested) {
                    console.log('Handover requested by master. Stopping services...');
                    await this.stopAllServices();
                    this.setHandoverAcknowledged(true);

                    this.#lastHeartbeat = heartbeat;
                    this.#missedHeartbeats = 0;
                } else if (handoverAcknowledged && lastTransitionReason === 'handover cancelled') {
                    this.setHandoverAcknowledged(false);
                    this.setLastTransitionReason('handover cancelled; slave resumed');
                    this.setServiceState('STARTING');
                    await this.startAllServices(true);
                }
                return;
            }

            if (activeNode === 'takeover') {
                await this.#promoteToSlave('fencer takeover from master');
                return;
            }

            if (activeNode === 'none') {
                if (handoverRequested) return;
                if (handoverAcknowledged && lastTransitionReason === 'handover cancelled') {
                    this.setHandoverAcknowledged(false);
                    this.#isTakingOver = false;
                    await this.#promoteToSlave('handover cancelled; slave resumed');
                    return;
                }
                await this.#promoteToSlave('no active master');
                return;
            }

            if (activeNode === 'master') {
                if (handoverRequested || handoverAcknowledged) {
                    if (!handoverRequested && handoverAcknowledged) {
                        this.#isTakingOver = false;
                    }
                    this.#lastHeartbeat = heartbeat;
                    this.#missedHeartbeats = 0;
                    return;
                }

                if (heartbeat !== this.#lastHeartbeat) {
                    this.#lastHeartbeat = heartbeat;
                    this.#missedHeartbeats = 0;
                } else {
                    this.#missedHeartbeats += 1;
                    console.warn(`Missed master heartbeat (${this.#missedHeartbeats}/${this.#maxMissedHeartbeats})`);

                    if (this.#missedHeartbeats >= this.#maxMissedHeartbeats) {
                        await this.#promoteToSlave('cannot access to master');
                    }
                }
            }

            if (['slave', 'takeover', 'none', 'master'].includes(activeNode) === false) {
                console.error(`Unknown active node: ${activeNode}`);
                this.setActiveNode('none');
                return;
            }
        });
    }

    async #promoteToSlave(reason) {
        if (this.#isTakingOver) return;
        this.#isTakingOver = true;
        let promoted = false;

        try {
            console.log(`Slave promoting to active node. Reason: ${reason}`);
            const activeLock = this.readActiveLock();
            if (activeLock && activeLock.owner === 'master') {
                if (!this.isOwnerOnCurrentHost(activeLock)) {
                    const observedMaster = this.readMasterState();
                    if (observedMaster.heartbeat !== this.#lastHeartbeat ||
                        this.#missedHeartbeats < this.#maxMissedHeartbeats) {
                        this.#lastHeartbeat = observedMaster.heartbeat;
                        this.#missedHeartbeats = 0;
                        return;
                    }
                    if (!await delayOrAbort(this.#staleOwnerGraceMs, this.getShutdownSignal())) {
                        return;
                    }
                    const currentMaster = this.readMasterState();
                    const currentLock = this.readActiveLock();
                    if (!currentLock || currentLock.owner !== activeLock.owner ||
                        currentLock.pid !== activeLock.pid ||
                        currentLock.epoch !== activeLock.epoch ||
                        currentLock.hostId !== activeLock.hostId) return;
                    if (currentMaster.heartbeat !== observedMaster.heartbeat ||
                        currentMaster.role !== 'ACTIVE') {
                        this.#lastHeartbeat = currentMaster.heartbeat;
                        this.#missedHeartbeats = 0;
                        return;
                    }
                    if (!this.reclaimExpiredActiveLock(activeLock, currentMaster.heartbeat)) return;
                } else if (!this.isProcessAlive(activeLock.pid)) {
                    if (!this.reclaimStaleActiveLock(activeLock)) return;
                } else {
                    const observedMaster = this.readMasterState();
                    if (observedMaster.heartbeat !== this.#lastHeartbeat ||
                        this.#missedHeartbeats < this.#maxMissedHeartbeats) {
                        this.#lastHeartbeat = observedMaster.heartbeat;
                        this.#missedHeartbeats = 0;
                        return;
                    }
                    if (!await delayOrAbort(this.#staleOwnerGraceMs, this.getShutdownSignal())) {
                        return;
                    }
                    const currentMaster = this.readMasterState();
                    const currentLock = this.readActiveLock();
                    if (!currentLock || currentLock.owner !== activeLock.owner ||
                        currentLock.pid !== activeLock.pid ||
                        currentLock.epoch !== activeLock.epoch ||
                        currentLock.hostId !== activeLock.hostId) {
                        if (currentLock) return;
                    } else if (currentMaster.heartbeat !== observedMaster.heartbeat ||
                        currentMaster.role !== 'ACTIVE') {
                        this.#lastHeartbeat = currentMaster.heartbeat;
                        this.#missedHeartbeats = 0;
                        return;
                    } else if (!this.fenceStaleActiveLock(currentLock)) {
                        return;
                    }
                }
            }

            if (!this.acquireActiveLock('slave')) {
                const activeLock = this.readActiveLock();
                if (activeLock) {
                    console.warn(
                        `Promotion deferred: ${activeLock.owner} PID ${activeLock.pid} ` +
                        `still holds active.lock at epoch ${activeLock.epoch}.`
                    );
                }
                this.#missedHeartbeats = 0;
                return;
            }
            this.fetchServicesFromFile();
            this.writeOwnState({ role: 'PROMOTING' });
            this.setLastTransitionReason(reason);
            this.setActiveNode('slave');
            this.setServiceState('STARTING');
            await this.startAllServices(true);
            this.#missedHeartbeats = 0;
            promoted = true;
        } catch (error) {
            try {
                this.releaseActiveLock();
                this.writeOwnState({ role: 'STANDBY', serviceState: 'NOT_RUNNING' });
            } catch (cleanupError) {
                console.error('Failed to clean up after Slave promotion error:', cleanupError);
            }
            console.error('Error during promotion to slave:', error);
            this.#missedHeartbeats = 0;
        } finally {
            if (!promoted) this.#isTakingOver = false;
        }
    }
}

module.exports = Slave;
