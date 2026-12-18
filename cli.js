const readline = require('readline');

const commands = new Map();
const commandUsage = new Map();
let closeHandler;
let questionResolver;
let isClosed = false;
let processingInput = false;
let completionProvider = () => [];

function getLastWord(line) {
    const match = line.match(/([^\s]*)$/);
    return match ? match[1] : '';
}

function completeLine(line) {
    const lastWord = getLastWord(line);
    if (questionResolver) {
        return [[], lastWord];
    }

    const commandLine = line.trimStart();
    if (!/\s/.test(commandLine)) {
        const matches = Array.from(commands.keys())
            .filter(command => command.startsWith(lastWord));
        return [matches, lastWord];
    }

    return [completionProvider(line, lastWord), lastWord];
}

const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
    prompt: '> ',
    completer: completeLine
});

const queuedInputs = [];

function registerCommand(command, handler, usage = command) {
    if (typeof command !== 'string' || typeof handler !== 'function') {
        throw new Error('Invalid command or handler');
    }
    commands.set(command, handler);
    commandUsage.set(command, usage);
}

function parseCommandLine(input) {
    const tokens = [];
    let token = '';
    let quote = null;
    let tokenStarted = false;

    for (let i = 0; i < input.length; i++) {
        const char = input[i];
        if (quote && char === '\\' && input[i + 1] === quote) {
            token += quote;
            i++;
            tokenStarted = true;
        } else if (quote && char === quote) {
            quote = null;
            tokenStarted = true;
        } else if (!quote && (char === '"' || char === "'")) {
            quote = char;
            tokenStarted = true;
        } else if (!quote && /\s/.test(char)) {
            if (tokenStarted) {
                tokens.push(token);
                token = '';
                tokenStarted = false;
            }
        } else {
            token += char;
            tokenStarted = true;
        }
    }

    if (quote) {
        throw new Error('Unclosed quote in command');
    }
    if (tokenStarted) {
        tokens.push(token);
    }
    return tokens;
}

function promptUser(question) {
    if (questionResolver) {
        return Promise.reject(new Error('A CLI prompt is already active'));
    }
    if (isClosed) {
        return Promise.reject(new Error('The CLI is closed'));
    }

    return new Promise(resolve => {
        questionResolver = resolve;
        rl.setPrompt(question);
        rl.prompt();
        if (queuedInputs.length) {
            resolveQuestion(queuedInputs.shift());
        }
    });
}

function resolveQuestion(answer) {
    if (!questionResolver) return;
    const resolve = questionResolver;
    questionResolver = null;
    rl.setPrompt('> ');
    resolve(answer);
}

async function processQueuedInputs() {
    if (processingInput || isClosed) return;
    processingInput = true;

    while (queuedInputs.length && !isClosed) {
        const input = queuedInputs.shift();
        const trimmed = input.trim();
        if (!trimmed) continue;

        let parsed;
        try {
            parsed = parseCommandLine(trimmed);
        } catch (error) {
            console.error(`[CLI Error] ${error.message}`);
            continue;
        }

        const [command, ...args] = parsed;
        const handler = commands.get(command);
        if (!handler) {
            console.error(`[CLI] Unknown command: ${command}. Use 'help' to see available commands.`);
            continue;
        }

        try {
            const result = await handler(...args);
            if (result !== undefined) {
                if (typeof result === 'object' && result !== null) {
                    console.table(result);
                } else {
                    console.log(result);
                }
            }
        } catch (error) {
            console.error(`[CLI Error] Couldn't execute command '${command}': ${error.message || error}`);
        }
    }

    processingInput = false;
    if (!questionResolver && !isClosed) {
        rl.setPrompt('> ');
        rl.prompt();
    }
}

function initCLI() {
    registerCommand('help', () => Array.from(commandUsage.entries())
        .map(([command, usage]) => ({ command, usage })), 'help');
    registerCommand('exit', () => closeCLI(), 'exit');

    rl.on('line', input => {
        if (questionResolver) {
            resolveQuestion(input);
            return;
        }
        queuedInputs.push(input);
        processQueuedInputs();
    });

    rl.on('SIGINT', () => {
        if (questionResolver) {
            resolveQuestion('*');
            return;
        }
        rl.close();
    });

    rl.on('close', () => {
        isClosed = true;
        if (questionResolver) {
            resolveQuestion(null);
        }
        if (closeHandler) closeHandler();
    });

    rl.prompt();
}

function closeCLI() {
    if (!isClosed) rl.close();
}

function setCloseHandler(handler) {
    closeHandler = handler;
}

function setCompletionProvider(provider) {
    completionProvider = provider;
}

module.exports = {
    initCLI,
    registerCommand,
    promptUser,
    closeCLI,
    setCloseHandler,
    setCompletionProvider
};
