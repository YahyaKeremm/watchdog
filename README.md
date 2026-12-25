# Watchdog

Watchdog runs and monitors configured processes through an interactive command-line interface (CLI). It supports a simple standalone mode for one machine and a Master/Slave pair that shares service configuration and coordinates failover.

## Getting Started

Install Node.js, get a copy of the repository, open a terminal in the repository folder, and run:

```powershell
npm run setup
```

Setup saves machine-specific settings in `startup.json`, which is excluded from Git. Choose the mode for this copy of Watchdog. Setup can also enable the local log webpage and configure its port. Start the configured Watchdog with:

```powershell
npm start
```

### Standalone Mode

Standalone is a local process manager. It runs services on one machine without Master/Slave heartbeats or failover and does not need a shared channel folder. During setup, select `standalone`. Then run `npm start`.

If no enabled startup configuration or explicit mode is supplied, Watchdog defaults to standalone. Its data and state are stored in the current working directory from which Watchdog is launched.

### Master/Slave Mode

Use Master/Slave mode when two machines should share a service registry. The Master normally owns the active lock and runs services; the Slave watches shared state and may take over when the Master stops updating it. This requires a shared folder both machines can access. Each machine also keeps its own copy of the repository.

A practical layout is:

```text
\\fileserver\watchdog\
  channel\   shared service definitions and coordination state
  master\    repository working copy used on the Master machine
  slave\     repository working copy used on the Slave machine
```

On the primary machine, run `npm run setup` from its `master` repository copy, choose `master`, enter the shared `channel` path, and use a stable node ID such as `watchdog-master`. On the backup machine, run setup from its `slave` repository copy, choose `slave`, enter the exact same channel path, and use a different ID such as `watchdog-slave`. Then run `npm start` from each repository copy.

The channel may be any folder both machines can access; it does not have to be inside the repository or share. Keep both repository copies on the same Watchdog version. Service definitions are shared, so service commands, working directories, scripts, and their input/output paths must be valid on both machines. A shared service folder or consistent drive/path mapping is recommended.

To bypass setup, launch with `node main.js --master` or `node main.js --slave`. You may also pass `--channel-dir <path>` and `--node-id <id>`. Explicit command-line values override environment variables, which override enabled `startup.json` values. Set `"use": false` in `startup.json` to ignore its saved settings. Without enabled settings or mode flags, startup is standalone.

## Adding Services

At the Watchdog prompt, type `add` and answer the prompts:

1. Service name: a unique, readable name.
2. Working directory: the directory in which the command should run. Relative script paths resolve from here.
3. Command: the executable, for example `python`, `node`, or `powershell.exe`.
4. Arguments: each argument is passed as its own process argument; do not add shell pipes or command chaining here.

Arguments can be entered as comma-separated values or as a string array. JSON with double quotes is recommended, especially for arguments containing spaces or commas; a single-quoted array such as `['--mode', 'daily']` is also accepted. Do not use an unquoted JavaScript expression or a mixture of array and comma-separated formats.

Python example command:

```text
python --before-args arg0 xx.py --after-args1 arg1 --after-args2 arg2
```

Enter `python` for the command and the following for arguments:

```json
["--before-args", "arg0", "xx.py", "--after-args1", "arg1", "--after-args2", "arg2"]
```

Node.js example command:

```text
node --before-args arg0 xx.js --after-args1 arg1 --after-args2=arg2
```

Enter `node` for the command and:

```json
["--before-args", "arg0", "xx.js", "--after-args1", "arg1", "--after-args2=arg2"]
```

To split a complete command line into the command and arguments fields, run:

```powershell
npm run desargs
```

Enter the full command when prompted. The helper prints the command field and pasteable JSON arguments, plus comma-separated arguments when that representation is safe.

After a service is added, Watchdog prints its stable four-character hexadecimal ID. `list` shows the ID again with the service details. Use this ID for configuration and removal. Service names can also be used for starting and stopping.

## CLI Commands

Type `help` in the running Watchdog CLI to see command usage. Tab completion is available for some command arguments, but not every command or value.

| Command | Purpose |
| --- | --- |
| `help` | List commands and usage. |
| `add` | Interactively add and persist a service. |
| `list` | List configured services, IDs, process status, and PIDs. |
| `available` | Alias for listing available services. |
| `status` | Show active-node and service status information. |
| `start <id-or-name>` | Start one configured service. |
| `start all` | Start all configured services, including scheduled services. |
| `stop <id-or-name>` | Stop one service and wait for its process to exit. |
| `stop all` | Stop all managed services. |
| `remove <id>` | Stop and remove a service by its stable ID. |
| `get config` | Show a table of all services and their configuration values. |
| `get config <id>` | Show every config value for one service. |
| `get config <id> <key>` | Print one configuration value. |
| `config get [id] [key]` | Alternative syntax for reading configuration. |
| `config set <id> <key> <value>` | Change and persist a configuration value. |
| `logs on [port]` | Enable the local log webpage, optionally on a chosen port. |
| `logs off` | Disable the webpage. |
| `logs status` | Show whether the webpage is enabled and its URL. |
| `logs port <port>` | Change the port; if already enabled, keep the webpage enabled. |
| `print <text...>` | Print text; useful for checking CLI input/output. |
| `exit` | Shut down Watchdog and close the CLI. |

## Service Configuration

Use `get config` to see all services and configuration values. The service ID is shown in the `id` column and in `list` output. For example, if a service ID is `7hf3`:

```text
get config
get config 7hf3
get config 7hf3 autoRun
config set 7hf3 dailyRunAt 09:00
```

Available settings:

| Key | Type and default | Behavior |
| --- | --- | --- |
| `autoRun` | Boolean; `false` | When `true`, Watchdog starts the service during active-node startup and takeover. |
| `restartOnFailure` | Boolean; `false` | Restart the service after it exits unexpectedly. |
| `restartDelay` | Number of milliseconds; `5000` | Delay before an automatic restart. Must be zero or greater. |
| `dailyRunAt` | Local `HH:mm`; disabled (`null`) | Schedule a daily run at the specified local time. |

For example, `config set 7hf3 autoRun true` enables startup for that service. `config set 7hf3 restartOnFailure true` enables restart after unexpected exit. To schedule it daily at 9:00 AM local time, use `config set 7hf3 dailyRunAt 09:00`. Use `config set 7hf3 dailyRunAt off` to disable the daily schedule.

Daily scheduling uses the machine's local clock. The scheduled service is started at its configured time; if it is already running then, Watchdog stops it and starts it again. A time already passed at Watchdog startup is skipped until the next day. `start all` starts every service immediately, so use it only when that is intended.

## Logs

Service stdout and stderr are stored under `logs/YYYY-MM-DD/<node-id>/<service-id>.log` inside the selected data/channel folder. The interactive CLI does not mirror service output, so busy services do not overwrite the prompt.

Enable the local, read-only log webpage with `logs on` (default port `3000`), check it with `logs status`, and open the displayed `http://127.0.0.1:<port>` address on that machine. `logs on 3001` selects another port. The service sidebar lists configured services whether they are running or stopped, so logs remain selectable after a process exits. Check a service to open its log tab; close tabs with the `x` control. The browser's `Auto-open on start` checkbox is remembered on that browser and opens logs when a service starts or restarts. The page also supports split panes, selectable output, and common ANSI/Blessed screen controls. It is not a complete terminal emulator and cannot send input to a service process.

## Contributing

Watchdog is open to improvements and updates. To contribute, fork the repository, create a branch for your change, push that branch to your fork, and open a pull request for review. Keep changes focused and include or update tests when behavior changes. If you are unfamiliar with GitHub's fork-and-pull-request workflow, an AI coding assistant can help you through the steps.

Run the test suite with `npm test` before submitting changes.
