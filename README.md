# Watchdog

Watchdog manages configured processes from an interactive CLI. Use standalone mode for one machine, or Master/Slave mode for two machines that share service configuration and coordinate failover.

## Getting Started

Install Node.js, obtain the repository, and run setup from its folder:

```powershell
npm run setup
```

### Standalone

Standalone is a local process manager. It does not run heartbeat or failover logic and needs no shared folder. In setup, choose `standalone`, then start it with:

```powershell
npm start
```

Without an enabled `startup.json` or explicit mode, `npm start` also defaults to standalone. Its service data is stored in the current working directory.

### Master and Slave

Master and Slave are separate Watchdog processes on separate machines. Master normally owns and runs the services; Slave watches shared state and can take over. Each machine needs its own repository working copy. A simple layout is:

```text
\\fileserver\watchdog\
	channel\   shared service definitions and coordination state
	master\    repository working copy used by the Master machine
	slave\     repository working copy used by the Slave machine
```

Run `npm run setup` from the Master working copy. Choose `master`, enter `\\fileserver\watchdog\channel`, and give it a stable ID such as `watchdog-master`. Run setup separately from the Slave working copy; choose `slave`, enter the exact same channel path, and use a different ID such as `watchdog-slave`. Then run `npm start` in each working copy.

The channel can be any folder both machines can access, not necessarily a subfolder of the repository. It must be the same shared location for both nodes. Keep the two repository copies updated to the same version. Service definitions are shared, so the configured service command and working directory must resolve on either machine; use a shared service path or consistent path mapping.

To start a mode without setup, use `node main.js --master` or `node main.js --slave`. `--channel-dir <path>` and `--node-id <id>` can be passed explicitly. Command-line values override environment variables, which override saved `startup.json` values. Set `"use": false` in `startup.json` to ignore its saved settings.

## Add a Service

At the Watchdog prompt, enter `add` and answer the name, working directory, command, and arguments prompts. Arguments can be entered as comma-separated values or a JSON array. For example, to run:

```text
python --before-args arg0 xx.py --after-args1 arg1 --after-args2 arg2
```

Enter `python` as the command and this JSON array at the arguments prompt:

```json
["--before-args", "arg0", "xx.py", "--after-args1", "arg1", "--after-args2", "arg2"]
```

For Node.js:

```text
node --before-args arg0 xx.js --after-args1 arg1 --after-args2=arg2
```

Enter `node` as the command and:

```json
["--before-args", "arg0", "xx.js", "--after-args1", "arg1", "--after-args2=arg2"]
```

You can also run the interactive helper to extract command and arguments for this flow:

```powershell
npm run desargs
```

Enter the full command line when prompted, for example `node --before-args arg0 xx.js --after-args1 arg1 --after-args2=arg2`. The helper prints the executable for the add flow's command prompt and a JSON argument array to paste into its arguments prompt. It also prints a comma-separated form when the arguments contain no commas. After adding, `list` shows services; `start <id-or-name>`, `stop <id-or-name>`, and `remove <id>` manage them. Use `help` to see CLI commands.

## Logs

Service output is saved under `logs/YYYY-MM-DD/<node-id>/<service-id>.log` in the selected data/channel folder. Enable the local read-only webpage with `logs on` (default port `3000`), check it with `logs status`, and open `http://127.0.0.1:3000`. The page supports tabs, split panes, selectable output, and common ANSI/Blessed screen controls; it is not a complete terminal emulator and does not send input to services.
