// this will be the main service manager that will handle the starting and stopping of services,
// as well as their process management
// master and slave both will use this the same way
// who starts when will be decided by the Master.js and Slave.js main files

const { spawn } = require('child_process');
const { randomBytes } = require('crypto');
const fs = require('fs');
const path = require('path');

function getNextDailyRunAt(dailyRunAt, now = new Date()) {
    const match = /^(?:[01]\d|2[0-3]):[0-5]\d$/.exec(dailyRunAt);
    if (!match) throw new Error('Daily run time must use 24-hour HH:mm format');
    const [hour, minute] = dailyRunAt.split(':').map(Number);
    const nextRun = new Date(now);
    nextRun.setHours(hour, minute, 0, 0);
    if (nextRun <= now) nextRun.setDate(nextRun.getDate() + 1);
    return nextRun;
}

function getLocalDateKey(date = new Date()) {
    const year = date.getFullYear();
    const month = String(date.getMonth() + 1).padStart(2, '0');
    const day = String(date.getDate()).padStart(2, '0');
    return `${year}-${month}-${day}`;
}

function safePathSegment(value) {
    return String(value).replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 80) || 'unknown';
}

/**
 * Represents a service that can be started and stopped.
 */
class Service {
    #id;
    #name;
    #path;
    #command;
    #args;
    #config;

    /**
     * Creates a new service.
     * @param {string} name - The name of the service: e.g. 'MyService'
     * @param {string} path - The path to the service's working directory: e.g. 'C:\\path\\to\\service'
     * @param {string} command - The command to run the service: e.g. 'node', 'python', etc.
     * @param {string[]} args - The arguments to pass to the command: e.g. ['index.js', '--port', '3000'] -> node index.js --port 3000 | You can use [command, ...args] = "node index.js --port 3000".split(' ') to get the command and args from a string.
     * @param {object} config - Optional: The configuration for the service: { autoRun: boolean, restartOnFailure: boolean, restartDelay: number }
     */
    constructor(name, path, command, args, config = {}, id = name) {
        this.#id = id;
        this.#name = name;
        this.#path = path;
        this.#command = command;
        this.#args = args;
        if (!config || typeof config !== 'object' || Array.isArray(config)) {
            throw new TypeError('Service config must be an object');
        }
        this.#config = {
            autoRun: false,
            restartOnFailure: false,
            restartDelay: 5000,
            ...config
        };
    }

    /**
     * Gets the name of the service.
     * 
     * @returns {string} The name of the service
     */
    getName() {
        return this.#name;
    }

    getId() {
        return this.#id;
    }

    /**
     * 
     * @returns {string} The path to the service's working directory
     */
    getPath() {
        return this.#path;
    }

    /**
     * 
     * @returns {string} The command to run the service
     */
    getCommand() {
        return this.#command;
    }

    /**
     * 
     * @returns {string[]} The arguments to pass to the command
     */
    getArgs() {
        return this.#args;
    }

    /**
     * 
     * @returns {object} The configuration object for the service
     * @property {boolean} autoRun - Whether the service should be automatically started when the manager starts
     * @property {boolean} restartOnFailure - Whether the service should be restarted if it exits with a non-zero exit code
     * @property {number} restartDelay - The delay in milliseconds before restarting the service
     */
    getConfig() {
        return { ...this.#config };
    }

    setConfig(config) {
        this.#config = { ...this.#config, ...config };
    }

    isAutoRun() {
        return this.#config.autoRun;
    }
}

/**
 * Represents a service manager that can start and stop services, as well as manage their processes.
 */
class ServiceManager {
    #childProcesses;
    #intentionalStops;
    #restartTimers;
    #dailyTimers;
    #dailyRuns;
    #dailySchedulingPaused;
    #shuttingDown;
    #fencer;
    #stateChangeHandler;
    #logDirectory;
    #nodeId;
    #logStreams;

    /**
     * Creates a new service manager.
     * @param {Service[]} services - An array of Service objects to be managed 
     */
    constructor(services = [], { logDirectory = path.join(process.cwd(), 'logs'), nodeId = 'standalone' } = {}) {
        this.services = services;
        this.#childProcesses = new Map();
        this.#intentionalStops = new Set();
        this.#restartTimers = new Map();
        this.#dailyTimers = new Map();
        this.#dailyRuns = new Map();
        this.#dailySchedulingPaused = false;
        this.#shuttingDown = false;
        this.#fencer = null;
        this.#stateChangeHandler = null;
        this.#logDirectory = logDirectory;
        this.#nodeId = nodeId;
        this.#logStreams = new Map();
    }

    setFencer(fencer) {
        this.#fencer = fencer;
    }

    setStateChangeHandler(handler) {
        this.#stateChangeHandler = handler;
    }

    #notifyStateChange() {
        if (!this.#stateChangeHandler) return;
        try {
            this.#stateChangeHandler(this.#childProcesses.size);
        } catch (error) {
            console.error('Failed to update service state:', error.message);
        }
    }

    setServices(services) {
        this.services = services;
        this.#clearDailyTimers();
        const serviceNames = new Set(services.map(service => service.getName()));
        for (const serviceName of this.#restartTimers.keys()) {
            if (!serviceNames.has(serviceName)) {
                this.#clearRestartTimer(serviceName);
            }
        }
    }

    #getServiceLogPath(service, date = new Date()) {
        return path.join(
            this.#logDirectory,
            getLocalDateKey(date),
            safePathSegment(this.#nodeId),
            `${safePathSegment(service.getId())}.log`
        );
    }

    getLogFilePath(serviceId, date = new Date()) {
        const service = this.services.find(item => item.getId() === serviceId);
        return service ? this.#getServiceLogPath(service, date) : null;
    }

    #openServiceLog(service) {
        const filePath = this.#getServiceLogPath(service);
        fs.mkdirSync(path.dirname(filePath), { recursive: true });
        const stream = fs.createWriteStream(filePath, { flags: 'a' });
        stream.on('error', error => {
            this.#fencer?.setFlag(4, true);
            console.error(`Failed to write service log for '${service.getName()}': ${error.message}`);
        });
        return { service, date: getLocalDateKey(), filePath, stream };
    }

    #writeServiceOutput(source, logState, chunk) {
        const currentDate = getLocalDateKey();
        if (currentDate !== logState.date) {
            logState.stream.end();
            logState.date = currentDate;
            logState.filePath = this.#getServiceLogPath(logState.service);
            fs.mkdirSync(path.dirname(logState.filePath), { recursive: true });
            logState.stream = fs.createWriteStream(logState.filePath, { flags: 'a' });
            logState.stream.on('error', error => {
                this.#fencer?.setFlag(4, true);
                console.error(`Failed to rotate service log for '${logState.service.getName()}': ${error.message}`);
            });
        }

        if (!logState.stream.write(chunk)) {
            source.pause();
            logState.stream.once('drain', () => source.resume());
        }
    }

    /**
     * Starts a service.
     * @param {Service} service 
     * @returns {ChildProcess} The child process that was spawned for the service
     */
    startService(service) {
        if (this.#shuttingDown) {
            throw new Error('Cannot start a service while the ServiceManager is shutting down');
        }

        const name = service.getName();
        this.#clearRestartTimer(name);
        const existing = this.#childProcesses.get(name);
        if (existing && existing.exitCode === null && existing.signalCode === null) {
            if (existing.killed) {
                throw new Error(`Service '${name}' is still stopping`);
            }
            return existing;
        }

        const logState = this.#openServiceLog(service);
        let child;
        try {
            child = spawn(service.getCommand(), service.getArgs(), {
                cwd: service.getPath(),
                stdio: ['ignore', 'pipe', 'pipe'],
                detached: process.platform !== 'win32',
                env: {
                    ...process.env,
                    TERM: process.env.TERM || 'xterm-256color',
                    COLUMNS: process.env.COLUMNS || '100',
                    LINES: process.env.LINES || '30'
                }
            });
        } catch (error) {
            logState.stream.end();
            this.#fencer?.setFlag(8, true);
            throw error;
        }
        this.#childProcesses.set(name, child);
        this.#logStreams.set(child, logState);
        child.stdout?.on('data', chunk => this.#writeServiceOutput(child.stdout, logState, chunk));
        child.stderr?.on('data', chunk => this.#writeServiceOutput(child.stderr, logState, chunk));
        child.once('spawn', () => this.#notifyStateChange());
        child.once('close', () => {
            this.#logStreams.delete(child);
            logState.stream.end();
        });
        child.once('error', error => {
            this.#fencer?.setFlag(8, true);
            if (this.#childProcesses.get(name) === child) {
                this.#childProcesses.delete(name);
            }
            this.#notifyStateChange();
            console.error(`Failed to start service '${name}':`, error.message);
        });
        child.once('exit', (code, signal) => {
            const intentional = this.#intentionalStops.delete(child);
            if (this.#childProcesses.get(name) === child) {
                this.#childProcesses.delete(name);
            }
            this.#notifyStateChange();
            if (intentional) return;

            console.error(
                `Service '${name}' exited (code: ${code === null ? 'none' : code}, signal: ${signal || 'none'})`
            );
            if (code !== 0) this.#scheduleRestart(service);
        });
        return child;
    }

    #waitForSpawn(childProcess) {
        if (childProcess.pid !== undefined && childProcess.pid !== null) {
            return Promise.resolve();
        }
        return new Promise((resolve, reject) => {
            const cleanup = () => {
                childProcess.removeListener('spawn', onSpawn);
                childProcess.removeListener('error', onError);
            };
            const onSpawn = () => {
                cleanup();
                resolve();
            };
            const onError = error => {
                cleanup();
                reject(error);
            };
            childProcess.once('spawn', onSpawn);
            childProcess.once('error', onError);
            if (childProcess.pid !== undefined && childProcess.pid !== null) onSpawn();
        });
    }

    async startServiceAndWait(service) {
        const childProcess = this.startService(service);
        await this.#waitForSpawn(childProcess);
        return childProcess;
    }

    #scheduleRestart(service) {
        const name = service.getName();
        const { restartOnFailure, restartDelay } = service.getConfig();
        if (!restartOnFailure || this.#shuttingDown || !this.services.includes(service)) {
            return;
        }

        this.#clearRestartTimer(name);
        const timer = setTimeout(() => {
            this.#restartTimers.delete(name);
            if (this.#shuttingDown || !this.services.includes(service)) return;

            try {
                this.startService(service);
            } catch (error) {
                console.error(`Failed to restart service '${name}':`, error.message);
            }
        }, restartDelay);
        this.#restartTimers.set(name, timer);
    }

    #clearRestartTimer(serviceName) {
        const timer = this.#restartTimers.get(serviceName);
        if (!timer) return;
        clearTimeout(timer);
        this.#restartTimers.delete(serviceName);
    }

    #clearRestartTimers() {
        for (const serviceName of this.#restartTimers.keys()) {
            this.#clearRestartTimer(serviceName);
        }
    }

    #clearDailyTimers() {
        for (const timer of this.#dailyTimers.values()) clearTimeout(timer);
        this.#dailyTimers.clear();
    }

    #scheduleDailyRun(service) {
        const name = service.getName();
        const dailyRunAt = service.getConfig().dailyRunAt;
        if (!dailyRunAt || this.#shuttingDown ||
            this.#dailySchedulingPaused || this.#dailyTimers.has(name) ||
            this.#dailyRuns.has(name)) return;

        const nextRun = getNextDailyRunAt(dailyRunAt);
        const timer = setTimeout(async () => {
            this.#dailyTimers.delete(name);
            if (this.#shuttingDown || this.#dailySchedulingPaused ||
                !this.services.includes(service)) return;
            if (this.#dailyRuns.has(name)) return;
            const run = (async () => {
                try {
                    if (this.#childProcesses.has(name)) await this.stopService(name);
                    if (this.#shuttingDown || this.#dailySchedulingPaused ||
                        !this.services.includes(service)) return;
                    await this.startServiceAndWait(service);
                } catch (error) {
                    this.#fencer?.setFlag(8, true);
                    console.error(`Scheduled run failed for service '${name}':`, error.message);
                } finally {
                    this.#dailyRuns.delete(name);
                    if (this.services.includes(service)) this.#scheduleDailyRun(service);
                }
            })();
            this.#dailyRuns.set(name, run);
        }, nextRun.getTime() - Date.now());
        this.#dailyTimers.set(name, timer);
    }

    scheduleDailyRuns() {
        this.#clearDailyTimers();
        if (this.#shuttingDown) return;
        this.#dailySchedulingPaused = false;
        for (const service of this.services) this.#scheduleDailyRun(service);
    }

    #waitForExit(childProcess, timeoutMs) {
        return new Promise(resolve => {
            let timer;
            const finish = exited => {
                clearTimeout(timer);
                childProcess.removeListener('exit', onExit);
                resolve(exited);
            };
            const onExit = () => finish(true);
            timer = setTimeout(() => finish(false), timeoutMs);
            childProcess.once('exit', onExit);
            if (childProcess.exitCode !== null || childProcess.signalCode !== null) finish(true);
        });
    }

    #observeExit(childProcess) {
        let closed = childProcess.exitCode !== null || childProcess.signalCode !== null;
        let resolveClosed;
        const closedPromise = new Promise(resolve => {
            resolveClosed = resolve;
        });
        const onExit = () => {
            closed = true;
            resolveClosed();
        };
        if (closed) resolveClosed();
        else childProcess.once('exit', onExit);

        return {
            wait: timeoutMs => {
                if (closed) return Promise.resolve(true);
                let timer;
                return Promise.race([
                    closedPromise.then(() => true),
                    new Promise(resolve => {
                        timer = setTimeout(() => resolve(false), timeoutMs);
                    })
                ]).finally(() => {
                    clearTimeout(timer);
                    childProcess.removeListener('exit', onExit);
                });
            },
            cancel: () => childProcess.removeListener('exit', onExit)
        };
    }

    #terminateProcessTree(pid, timeoutMs) {
        const killer = spawn('taskkill.exe', ['/PID', String(pid), '/T', '/F'], {
            stdio: 'ignore',
            windowsHide: true
        });
        return new Promise((resolve, reject) => {
            let settled = false;
            const finish = error => {
                if (settled) return;
                settled = true;
                clearTimeout(timer);
                if (error) reject(error);
                else resolve();
            };
            const timer = setTimeout(() => {
                killer.kill();
                finish(new Error(`Timed out terminating service process tree rooted at PID ${pid}`));
            }, timeoutMs);
            killer.once('error', error => {
                finish(new Error(`Could not terminate service process tree PID ${pid}: ${error.message}`));
            });
            killer.once('close', code => {
                if (!this.#isProcessAlive(pid)) {
                    finish();
                    return;
                }
                finish(new Error(
                    `taskkill failed to terminate service process tree PID ${pid} (exit ${code})`
                ));
            });
        });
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

    #signalProcessGroup(childProcess, signal) {
        if (process.platform === 'win32') {
            childProcess.kill(signal);
            return;
        }
        try {
            process.kill(-childProcess.pid, signal);
        } catch (error) {
            if (error.code !== 'ESRCH') throw error;
        }
    }

    /**
     * Stops a service by its name and waits for process exit.
     * @param {string} serviceName The name of the service to stop
     * @param {number} timeoutMs Maximum wait for each termination signal
     * @returns {Promise<boolean>} Whether a running service was stopped
     */
    async stopService(serviceName, timeoutMs = 15000) {
        this.#clearRestartTimer(serviceName);
        const childProcess = this.#childProcesses.get(serviceName);
        if (!childProcess) {
            return false;
        }

        this.#intentionalStops.add(childProcess);
        if (process.platform === 'win32') {
            const exitWaiter = this.#observeExit(childProcess);
            try {
                await this.#terminateProcessTree(childProcess.pid, timeoutMs);
            } catch (error) {
                exitWaiter.cancel();
                throw error;
            }
            if (!await exitWaiter.wait(timeoutMs)) {
                throw new Error(`Service '${serviceName}' did not exit within ${timeoutMs}ms`);
            }
            return true;
        }

        const gracefulClose = this.#waitForExit(childProcess, timeoutMs);
        this.#signalProcessGroup(childProcess, 'SIGTERM');
        if (await gracefulClose) return true;

        const forcedClose = this.#waitForExit(childProcess, timeoutMs);
        if (childProcess.exitCode === null && childProcess.signalCode === null) {
            this.#signalProcessGroup(childProcess, 'SIGKILL');
        }
        if (!await forcedClose) {
            throw new Error(`Service '${serviceName}' did not exit within ${timeoutMs * 2}ms`);
        }
        return true;
    }

    /**
     * Starts all services in the services array.
     * Each service will be started in its own child process.
     */
    async startAllServices(autoRunOnly = false) {
        const services = this.services.filter(service => !autoRunOnly || service.isAutoRun());
        const results = await Promise.all(services.map(async service => {
            try {
                await this.startServiceAndWait(service);
                return { name: service.getName(), success: true };
            } catch (error) {
                return { name: service.getName(), success: false, error };
            }
        }));
        return {
            requested: services.length,
            started: results.filter(result => result.success).length,
            failures: results.filter(result => !result.success)
        };
    }

    /**
     * Stops all services that are currently running and waits for process exit.
     * Pending automatic restarts are cancelled.
     */
    async stopAllServices(timeoutMs = 15000) {
        this.#dailySchedulingPaused = true;
        this.#clearDailyTimers();
        this.#clearRestartTimers();
        await Promise.all(Array.from(this.#dailyRuns.values()));
        const serviceNames = Array.from(this.#childProcesses.keys());
        const results = await Promise.allSettled(
            serviceNames.map(serviceName => this.stopService(serviceName, timeoutMs))
        );
        const failures = results.filter(result => result.status === 'rejected');
        if (failures.length) {
            throw new AggregateError(
                failures.map(result => result.reason),
                `Failed to stop ${failures.length} service(s)`
            );
        }
    }

    async shutdown(timeoutMs = 15000) {
        this.#shuttingDown = true;
        this.#clearDailyTimers();
        this.#clearRestartTimers();
        await this.stopAllServices(timeoutMs);
    }

    // GET PROCESS INFO METHODS

    /**
     * Gets all child processes.
     * @returns {ChildProcess[]} An array of all child processes
     */
    getChildProcesses() {
        return Array.from(this.#childProcesses.values());
    }

    /**
     * Gets a child process by its name.
     * @param {string} name 
     * @returns {ChildProcess | undefined} The child process with the specified name, or undefined if not found
     */
    getChildProcessByName(name) {
        return this.#childProcesses.get(name);
    }

    /**
     * Gets a child process by its index.
     * @param {number} index 
     * @returns {ChildProcess | undefined} The child process at the specified index, or undefined if not found
     */
    getChildProcessByIndex(index) {
        return this.getChildProcesses()[index];
    }

    /**
     * Gets the number of child processes currently managed.
     * @returns {number} The number of child processes currently managed
     */
    getChildProcessCount() {
        return this.#childProcesses.size;
    }

    /**
     * Gets a child process by its PID.
     * @param {number} pid 
     * @returns {ChildProcess | undefined} The child process with the specified PID, or undefined if not found
     */
    getChildProcessByPID(pid) {
        return this.getChildProcesses().find(child => child.pid === pid);
    }
}

// have to return success or failure so that the fencer can know if the write was successful or not, and if not, it can try again
function atomicWriteFileSync(filePath, data, fencer, fencingHops = 3) {
    const tempHash = randomBytes(4).toString('hex');
    const tempFilePath = `${filePath}.${tempHash}.tmp`;
    try {
        fs.writeFileSync(tempFilePath, data);
    } catch (error) {
        fencer.setFlag(1, true);
        try {
            fs.unlinkSync(tempFilePath);
        } catch (cleanupError) {
            if (cleanupError.code !== 'ENOENT') {
                throw new AggregateError(
                    [error, cleanupError],
                    `Failed to write and clean up temporary file for ${filePath}`
                );
            }
        }
        throw error;
    }

    let lastError;
    for (let i = 0; i < fencingHops; i++) {
        try {
            fs.renameSync(tempFilePath, filePath);
            fencer.setFlag(1, false);
            return; // If successful, exit the function
        } catch (error) {
            lastError = error;
        }
    }
    fencer.setFlag(1, true);
    try {
        fs.unlinkSync(tempFilePath);
    } catch (cleanupError) {
        if (cleanupError.code !== 'ENOENT') {
            throw new AggregateError(
                [lastError, cleanupError],
                `Failed to atomically write ${filePath} and clean up its temporary file`
            );
        }
    }
    const failureDetail = lastError ? `: ${lastError.message}` : '';
    throw new Error(
        `Failed to atomically write to ${filePath} after ${fencingHops} attempts${failureDetail}`
    );
}

module.exports = { Service, ServiceManager, atomicWriteFileSync, getNextDailyRunAt };