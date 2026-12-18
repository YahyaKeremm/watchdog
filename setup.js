const fs = require('fs');
const os = require('os');
const path = require('path');
const readline = require('readline');

const startupPath = path.join(__dirname, 'startup.json');
const rl = readline.createInterface({ input: process.stdin, output: process.stdout });

function question(prompt) {
    return new Promise(resolve => rl.question(prompt, answer => resolve(answer.trim())));
}

async function main() {
    const existing = fs.existsSync(startupPath)
        ? JSON.parse(fs.readFileSync(startupPath, 'utf8'))
        : {};
    if (!existing || typeof existing !== 'object' || Array.isArray(existing)) {
        throw new Error('startup.json must contain a JSON object.');
    }
    const defaultMode = ['master', 'slave', 'standalone'].includes(existing.mode)
        ? existing.mode
        : 'standalone';
    const modeInput = await question(`Mode [master/slave/standalone] (${defaultMode}): `);
    const mode = modeInput || defaultMode;
    if (!['master', 'slave', 'standalone'].includes(mode)) {
        throw new Error('Choose master, slave, or standalone.');
    }

    const config = { ...existing, use: true, mode };
    if (mode !== 'standalone') {
        const defaultChannel = process.env.WATCHDOG_CHANNEL_DIR || existing.channelDir || '';
        const channelInput = await question(`Shared channel folder${defaultChannel ? ` (${defaultChannel})` : ''}: `);
        config.channelDir = channelInput || defaultChannel;
        if (!config.channelDir) throw new Error('A shared channel folder is required for Master/Slave mode.');

        const defaultNodeId = process.env.WATCHDOG_NODE_ID || existing.nodeId || `${mode}-${os.hostname()}`;
        const nodeInput = await question(`Unique node ID (${defaultNodeId}): `);
        config.nodeId = nodeInput || defaultNodeId;
        if (!config.nodeId.trim()) throw new Error('Node ID cannot be empty.');
    } else {
        delete config.channelDir;
        delete config.nodeId;
    }

    const environmentLogs = process.env.WATCHDOG_LOGS_ENABLED;
    if (environmentLogs !== undefined && !['true', 'false', '1', '0'].includes(environmentLogs.toLowerCase())) {
        throw new Error('WATCHDOG_LOGS_ENABLED must be true, false, 1, or 0.');
    }
    const defaultLogsEnabled = environmentLogs === undefined
        ? existing.logsEnabled === true
        : ['true', '1'].includes(environmentLogs.toLowerCase());
    const logsInput = await question(`Enable local log webpage? [y/N] (${defaultLogsEnabled ? 'Y' : 'N'}): `);
    const logsEnabled = logsInput ? ['y', 'yes'].includes(logsInput.toLowerCase()) : defaultLogsEnabled;
    if (logsInput && !['y', 'yes', 'n', 'no'].includes(logsInput.toLowerCase())) {
        throw new Error('Answer yes or no for the local log webpage.');
    }
    const defaultPort = Number(process.env.WATCHDOG_LOGS_PORT || existing.logsPort || 3000);
    const portInput = await question(`Log webpage port (${defaultPort}): `);
    const logsPort = portInput ? Number(portInput) : defaultPort;
    if (!Number.isInteger(logsPort) || logsPort < 1 || logsPort > 65535) {
        throw new Error('Log webpage port must be an integer from 1 to 65535.');
    }
    config.logsEnabled = logsEnabled;
    config.logsPort = logsPort;

    const temporaryPath = `${startupPath}.tmp`;
    fs.writeFileSync(temporaryPath, `${JSON.stringify(config, null, 2)}\n`, 'utf8');
    fs.renameSync(temporaryPath, startupPath);
    console.log(`Saved startup configuration to ${startupPath}`);
}

main()
    .catch(error => {
        console.error(error.message || error);
        process.exitCode = 1;
    })
    .finally(() => rl.close());
