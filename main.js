const {
    initCLI,
    registerCommand,
    promptUser,
    closeCLI,
    setCloseHandler,
    setCompletionProvider
} = require('./cli');
const fs = require('fs');
const path = require('path');
const Manager = require('./Manager');
const MasterModule = require('./Master');
const SlaveModule = require('./Slave');
const LogViewer = require('./LogViewer');
const startupPath = path.join(__dirname, 'startup.json');

let manager;
let running = true;
let shutdownPromise;
let startupConfiguration = {};
let runtimeMode;
let runtimeChannelDir;
let runtimeNodeId;
let logViewer;
let logViewerEnabled = false;
let logViewerPort = 3000;

function getManager() {
    if (!manager) {
        throw new Error('Manager is not initialized. Start with --master, --slave, or --test.');
    }
    return manager;
}

function shutdown() {
    if (shutdownPromise) return shutdownPromise;
    running = false;
    shutdownPromise = (async () => {
        try {
            if (manager) await manager.shutdown();
        } finally {
            if (logViewer) await logViewer.close();
        }
    })();
    return shutdownPromise;
}

function saveLogViewerSettings(enabled, port) {
    if (runtimeMode === 'test') return;
    const config = { ...startupConfiguration };
    if (config.use !== true) {
        config.use = true;
        config.mode = runtimeMode || 'standalone';
        if (runtimeMode !== 'standalone') {
            if (runtimeChannelDir) config.channelDir = runtimeChannelDir;
            if (runtimeNodeId) config.nodeId = runtimeNodeId;
        }
    }
    config.logsEnabled = enabled;
    config.logsPort = port;
    const temporaryPath = `${startupPath}.tmp`;
    fs.writeFileSync(temporaryPath, `${JSON.stringify(config, null, 2)}\n`, 'utf8');
    fs.renameSync(temporaryPath, startupPath);
    startupConfiguration = config;
}

function createLogViewer(port) {
    if (!logViewer) {
        logViewer = new LogViewer({
            port,
            getServices: () => manager.getServiceList(),
            getLogFilePath: serviceId => manager.serviceManager.getLogFilePath(serviceId)
        });
    }
    return logViewer;
}

async function applyLogViewer(enabled, port) {
    const viewer = createLogViewer(port);
    await viewer.setPort(port);
    if (enabled) await viewer.start();
    else await viewer.close();
    logViewerEnabled = enabled;
    logViewerPort = port;
}

function handleProcessSignal(signal) {
    shutdown()
        .catch(error => {
            console.error(`Shutdown failed after ${signal}:`, error);
            process.exitCode = 1;
        })
        .finally(() => closeCLI());
}

process.once('SIGINT', () => handleProcessSignal('SIGINT'));
process.once('SIGTERM', () => handleProcessSignal('SIGTERM'));

initCLI();

registerCommand('list', () => getManager().getServiceList(), 'list');
registerCommand('status', () => getManager().getStatus(), 'status');
registerCommand('available', () => getManager().getAvailableServices(), 'available');
registerCommand('start', async serviceIdOrName => {
    if (serviceIdOrName === 'all') {
        const result = await getManager().startAllServices();
        return {
            started: result.started,
            requested: result.requested,
            failures: result.failures.map(failure => ({
                name: failure.name,
                error: failure.error.message
            }))
        };
    }
    return getManager().startService(serviceIdOrName);
}, 'start <service-id-or-name>');
registerCommand('stop', async serviceIdOrName => {
    if (serviceIdOrName === 'all') {
        await getManager().stopAllServices();
        return 'All services stopped.';
    }
    return getManager().stopService(serviceIdOrName);
}, 'stop <service-id-or-name>');
registerCommand('remove', serviceId => getManager().removeService(serviceId), 'remove <service-id>');

function parseServiceArguments(input) {
    const trimmed = input.trim();
    if (!trimmed) return [];

    if (!trimmed.startsWith('[')) {
        return trimmed.split(',').map(argument => argument.trim());
    }

    try {
        const parsed = JSON.parse(trimmed);
        if (Array.isArray(parsed) && parsed.every(argument => typeof argument === 'string')) {
            return parsed;
        }
    } catch {
        // Accept the common single-quoted array form below without evaluating input.
    }

    let index = 0;
    const skipWhitespace = () => {
        while (/\s/.test(trimmed[index] || '')) index += 1;
    };
    const fail = () => {
        throw new Error('Arguments must be a JSON string array, such as ["script.py", "--mode", "daily"].');
    };

    skipWhitespace();
    if (trimmed[index++] !== '[') fail();
    const args = [];
    skipWhitespace();
    if (trimmed[index] !== "'") fail();
    if (trimmed[index] === ']') {
        index += 1;
    } else {
        let arrayClosed = false;
        while (index < trimmed.length) {
            skipWhitespace();
            const quote = trimmed[index++];
            if (quote !== "'") fail();

            let argument = '';
            let closed = false;
            while (index < trimmed.length) {
                const character = trimmed[index++];
                if (character === quote) {
                    if (quote === "'" && trimmed[index] === "'") {
                        argument += "'";
                        index += 1;
                        continue;
                    }
                    closed = true;
                    break;
                }
                if (character !== '\\' || quote === "'") {
                    argument += character;
                    continue;
                }

                if (index >= trimmed.length) fail();
                const escaped = trimmed[index++];
                const escapes = { n: '\n', r: '\r', t: '\t', b: '\b', f: '\f' };
                if (Object.prototype.hasOwnProperty.call(escapes, escaped)) {
                    argument += escapes[escaped];
                } else if (escaped === quote || escaped === '\\' || escaped === '"' || escaped === "'") {
                    argument += escaped;
                } else {
                    argument += `\\${escaped}`;
                }
            }
            if (!closed) fail();
            args.push(argument);
            skipWhitespace();
            if (trimmed[index] === ']') {
                index += 1;
                arrayClosed = true;
                break;
            }
            if (trimmed[index++] !== ',') fail();
        }
        if (!arrayClosed) fail();
    }
    skipWhitespace();
    if (index !== trimmed.length) fail();
    return args;
}

registerCommand('add', async () => {
    const name = await promptUser('Service name (* to cancel): ');
    if (name === null || name.trim() === '*') return 'Service addition cancelled.';

    const servicePath = await promptUser('Service working directory (* to cancel): ');
    if (servicePath === null || servicePath.trim() === '*') return 'Service addition cancelled.';

    const command = await promptUser('Command to run (* to cancel): ');
    if (command === null || command.trim() === '*') return 'Service addition cancelled.';

    const argsInput = await promptUser(
        'Arguments (JSON string array or comma-separated; blank for none; * to cancel): '
    );
    if (argsInput === null || argsInput.trim() === '*') return 'Service addition cancelled.';

    const args = parseServiceArguments(argsInput);
    return getManager().addService({
        name: name.trim(),
        path: servicePath.trim(),
        command: command.trim(),
        args
    });
}, 'add (interactive service setup)');

function getConfigFromArgs(args) {
    if (args.length > 2) {
        throw new Error('Usage: get config [service-id] [key]');
    }
    return getManager().getConfig(args[0], args[1]);
}

registerCommand('get', (...args) => {
    if (args[0] !== 'config') {
        throw new Error('Usage: get config [service-id] [key]');
    }
    return getConfigFromArgs(args.slice(1));
}, 'get config [service-id] [key]');

registerCommand('config', (...args) => {
    if (args.length === 1 && typeof args[0] === 'string') {
        args = args[0].trim().split(/\s+/);
    }
    const [operation, ...operationArgs] = args;
    const activeManager = getManager();
    if (operation === 'set') {
        const [serviceId, key, ...valueParts] = operationArgs;
        if (!serviceId || !key || valueParts.length === 0) {
            throw new Error('Usage: config set <service-id> <key> <value>');
        }
        return activeManager.setConfig(serviceId, key, valueParts.join(' '));
    }
    if (operation === 'get') {
        return getConfigFromArgs(operationArgs);
    }
    throw new Error('Usage: config <get [service-id] [key] | set <service-id> <key> <value>>');
}, 'config <get [service-id] [key] | set <service-id> <key> <value>>');

registerCommand('print', (...values) => values.join(' '), 'print <text...>');

registerCommand('logs', async (operation, value) => {
    if (operation === 'status') {
        return { enabled: logViewerEnabled, port: logViewerPort, url: `http://127.0.0.1:${logViewerPort}` };
    }
    if (!['on', 'off', 'port'].includes(operation)) {
        throw new Error('Usage: logs <on [port] | off | status | port <port>>');
    }
    if (operation === 'port' && value === undefined) {
        throw new Error('Usage: logs port <port>');
    }
    if (operation === 'off' && value !== undefined) {
        throw new Error('Usage: logs off');
    }
    const nextPort = operation === 'port' || (operation === 'on' && value !== undefined)
        ? Number(value)
        : logViewerPort;
    if (!Number.isInteger(nextPort) || nextPort < 1 || nextPort > 65535) {
        throw new Error('Log viewer port must be an integer from 1 to 65535.');
    }
    const enabled = operation === 'on' || (operation === 'port' && logViewerEnabled);
    await applyLogViewer(enabled, nextPort);
    saveLogViewerSettings(enabled, nextPort);
    return enabled
        ? `Log viewer listening at http://127.0.0.1:${nextPort}`
        : 'Log viewer disabled.';
}, 'logs <on [port] | off | status | port <port>>');

setCompletionProvider((line, lastWord) => {
    if (!manager || /["']/.test(lastWord)) {
        return [];
    }

    const trimmedLine = line.trimStart();
    const tokens = trimmedLine.trim().split(/\s+/);
    const command = tokens[0];
    const args = tokens.slice(1);
    const trailingSpace = /\s$/.test(line);
    const argumentPosition = trailingSpace ? args.length : args.length - 1;
    const serviceIds = manager.getServiceList().map(service => service.id);
    const configKeys = Object.keys(manager.availableKeys);
    let candidates = [];

    if (['start', 'stop', 'remove'].includes(command) && argumentPosition === 0) {
        candidates = command === 'remove'
            ? serviceIds
            : manager.getServiceList().flatMap(service => [service.id, service.name]);
    } else if (command === 'get') {
        if (argumentPosition === 0) {
            candidates = ['config'];
        } else if (args[0] === 'config' && argumentPosition === 1) {
            candidates = serviceIds;
        } else if (args[0] === 'config' && argumentPosition === 2) {
            candidates = configKeys;
        }
    } else if (command === 'config') {
        if (argumentPosition === 0) {
            candidates = ['get', 'set'];
        } else if (['get', 'set'].includes(args[0]) && argumentPosition === 1) {
            candidates = serviceIds;
        } else if (['get', 'set'].includes(args[0]) && argumentPosition === 2) {
            candidates = configKeys;
        } else if (args[0] === 'set' && argumentPosition === 3 &&
            ['autoRun', 'restartOnFailure'].includes(args[2])) {
            candidates = ['true', 'false'];
        }
    }

    return candidates.filter(value => value.startsWith(lastWord));
});

registerCommand('exit', async () => {
    try {
        await shutdown();
        return 'Exiting...';
    } finally {
        closeCLI();
    }
});

setCloseHandler(() => {
    shutdown().catch(error => {
        console.error('Watchdog shutdown failed:', error);
        process.exitCode = 1;
    });
});

async function main() {
    const args = process.argv.slice(2);
    let cliMode;
    let channelDirArg;
    let nodeIdArg;
    let cliLogsEnabled;
    let cliLogsPort;
    let testAutoRun = false;
    const unknownArguments = [];

    for (let index = 0; index < args.length; index += 1) {
        const argument = args[index];
        if (['--master', '--slave', '--test'].includes(argument)) {
            if (cliMode) throw new Error('Choose only one mode: --master, --slave, or --test.');
            cliMode = argument.slice(2);
        } else if (argument === '--auto-run') {
            testAutoRun = true;
        } else if (argument === '--logs') {
            cliLogsEnabled = true;
        } else if (argument === '--no-logs') {
            cliLogsEnabled = false;
        } else if (argument === '--channel-dir' || argument === '--node-id') {
            const value = args[index + 1];
            if (!value || value.startsWith('--')) {
                throw new Error(`${argument} requires a value.`);
            }
            if (argument === '--channel-dir') channelDirArg = value;
            else nodeIdArg = value;
            index += 1;
        } else if (argument === '--logs-port') {
            const value = args[index + 1];
            if (!value || value.startsWith('--')) throw new Error('--logs-port requires a value.');
            cliLogsPort = Number(value);
            index += 1;
        } else {
            unknownArguments.push(argument);
        }
    }

    if (unknownArguments.length > 0) {
        throw new Error(`Unknown argument(s): ${unknownArguments.join(', ')}`);
    }
    if (testAutoRun && cliMode !== 'test') {
        throw new Error('--auto-run can only be used with --test.');
    }
    if (args.includes('--logs') && args.includes('--no-logs')) {
        throw new Error('Choose either --logs or --no-logs.');
    }

    let startup = null;
    if (fs.existsSync(startupPath)) {
        startup = JSON.parse(fs.readFileSync(startupPath, 'utf8'));
        if (startup && startup.use === true &&
            !['master', 'slave', 'standalone'].includes(startup.mode)) {
            throw new Error('startup.json: mode must be master, slave, or standalone when use is true.');
        }
        if (startup?.use === true && startup.logsEnabled !== undefined &&
            typeof startup.logsEnabled !== 'boolean') {
            throw new Error('startup.json: logsEnabled must be true or false.');
        }
        if (startup?.use === true && startup.logsPort !== undefined &&
            (!Number.isInteger(startup.logsPort) || startup.logsPort < 1 || startup.logsPort > 65535)) {
            throw new Error('startup.json: logsPort must be an integer from 1 to 65535.');
        }
    }

    const activeStartup = startup?.use === true ? startup : null;
    const mode = cliMode || activeStartup?.mode || 'standalone';
    const channelDir = channelDirArg || process.env.WATCHDOG_CHANNEL_DIR || activeStartup?.channelDir;
    const startupNodeId = activeStartup?.mode === mode ? activeStartup.nodeId : undefined;
    const nodeId = nodeIdArg || process.env.WATCHDOG_NODE_ID || startupNodeId;
    const envLogsEnabled = process.env.WATCHDOG_LOGS_ENABLED;
    if (envLogsEnabled !== undefined && !['true', 'false', '1', '0'].includes(envLogsEnabled.toLowerCase())) {
        throw new Error('WATCHDOG_LOGS_ENABLED must be true, false, 1, or 0.');
    }
    const logsEnabled = cliLogsEnabled !== undefined
        ? cliLogsEnabled
        : envLogsEnabled !== undefined
            ? ['true', '1'].includes(envLogsEnabled.toLowerCase())
            : activeStartup?.logsEnabled === true;
    const logsPort = cliLogsPort !== undefined
        ? cliLogsPort
        : process.env.WATCHDOG_LOGS_PORT !== undefined
            ? Number(process.env.WATCHDOG_LOGS_PORT)
            : activeStartup?.logsPort || 3000;
    if (!Number.isInteger(logsPort) || logsPort < 1 || logsPort > 65535) {
        throw new Error('Log viewer port must be an integer from 1 to 65535.');
    }
    startupConfiguration = startup || {};
    runtimeMode = mode;
    runtimeChannelDir = channelDir;
    runtimeNodeId = nodeId;
    logViewerEnabled = logsEnabled;
    logViewerPort = logsPort;

    const startConfiguredViewer = async () => {
        if (!logsEnabled) return;
        try {
            await applyLogViewer(true, logsPort);
            console.log(`Log viewer listening at http://127.0.0.1:${logsPort}`);
        } catch (error) {
            logViewerEnabled = false;
            console.error(`Could not start log viewer: ${error.message}`);
        }
    };

    if (mode === 'test') {
        console.log('Running in test mode');
        manager = new Manager('test', channelDir, nodeId);
        manager.fetchServicesFromFile();
        if (testAutoRun) {
            console.log('Starting services marked for autoRun');
            await manager.serviceManager.startAllServices(true);
            manager.serviceManager.scheduleDailyRuns();
        }
        await startConfiguredViewer();
    } else if (mode === 'master') {
        console.log('Running in master mode');
        manager = new MasterModule(channelDir, nodeId);
        const startup = manager.begin();
        await startConfiguredViewer();
        await startup;
    } else if (mode === 'slave') {
        console.log('Running in slave mode');
        manager = new SlaveModule(channelDir, nodeId);
        await manager.begin();
        await startConfiguredViewer();
    } else {
        console.log('Running in standalone mode');
        manager = new MasterModule(channelDir, nodeId, { standalone: true });
        const startup = manager.begin();
        await startConfiguredViewer();
        await startup;
    }

    while (running) {
        await new Promise(resolve => setTimeout(resolve, 250));
    }
}

main().catch(async error => {
    console.error(error.message || error);
    try {
        await shutdown();
    } catch (shutdownError) {
        console.error('Watchdog shutdown failed:', shutdownError);
    }
    closeCLI();
    process.exitCode = 1;
});
