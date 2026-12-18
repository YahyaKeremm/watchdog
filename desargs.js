const readline = require('readline');

const rl = readline.createInterface({ input: process.stdin, output: process.stdout });

function tokenize(commandLine) {
    const tokens = [];
    let token = '';
    let quote = null;
    let tokenStarted = false;

    for (let index = 0; index < commandLine.length; index += 1) {
        const character = commandLine[index];
        if (quote && character === '\\' &&
            (commandLine[index + 1] === quote || commandLine[index + 1] === '\\')) {
            token += commandLine[index + 1];
            index += 1;
            tokenStarted = true;
        } else if (quote && character === quote) {
            quote = null;
            tokenStarted = true;
        } else if (!quote && (character === '"' || character === "'")) {
            quote = character;
            tokenStarted = true;
        } else if (!quote && /\s/.test(character)) {
            if (tokenStarted) {
                tokens.push(token);
                token = '';
                tokenStarted = false;
            }
        } else {
            token += character;
            tokenStarted = true;
        }
    }

    if (quote) throw new Error('Unclosed quote in command input.');
    if (tokenStarted) tokens.push(token);
    return tokens;
}

function main(commandLine) {
    const tokens = tokenize(commandLine);
    if (tokens.length === 0) throw new Error('Enter a command and its arguments.');
    const [command, ...args] = tokens;
    console.log(`Command to run: ${command}`);
    console.log('Arguments (paste into the add flow):');
    console.log(JSON.stringify(args));
    if (args.every(argument => !argument.includes(','))) {
        console.log('Or enter these comma-separated arguments:');
        console.log(args.join(','));
    } else {
        console.log('Use the JSON array above because one or more arguments contain commas.');
    }
}

if (process.argv.length > 2) {
    console.error('Usage: npm run desargs');
    process.exitCode = 1;
    rl.close();
} else {
    rl.question('Enter the full command line to run: ', commandLine => {
        try {
            main(commandLine);
        } catch (error) {
            console.error(error.message || error);
            process.exitCode = 1;
        } finally {
            rl.close();
        }
    });
}
