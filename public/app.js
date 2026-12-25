const colorTable = [
    '#111614', '#d9756d', '#9ee493', '#e6b96c', '#75a9d8', '#bd8dce', '#64c4b2', '#d7e3da',
    '#66766d', '#f08c83', '#b4f2a4', '#f5cb83', '#8dbce9', '#d8a8e8', '#80d8c6', '#ffffff'
];

function makeRows(columns, rows) {
    return Array.from({ length: rows }, () =>
        Array.from({ length: columns }, () => ({ value: ' ', fg: null, bg: null, bold: false }))
    );
}

function xtermColor(index) {
    if (index < 16) return colorTable[index];
    if (index >= 232) {
        const shade = 8 + (index - 232) * 10;
        return `rgb(${shade},${shade},${shade})`;
    }
    const value = index - 16;
    const levels = [0, 95, 135, 175, 215, 255];
    return `rgb(${levels[Math.floor(value / 36)]},${levels[Math.floor(value / 6) % 6]},${levels[value % 6]})`;
}

class TerminalScreen {
    constructor(columns = 100, rows = 30) {
        this.columns = columns;
        this.rowCount = rows;
        this.primary = makeRows(columns, rows);
        this.alternate = makeRows(columns, rows);
        this.useAlternate = false;
        this.x = 0;
        this.y = 0;
        this.saved = { x: 0, y: 0 };
        this.style = { fg: null, bg: null, bold: false };
        this.cursorVisible = true;
        this.pending = '';
    }

    get screen() {
        return this.useAlternate ? this.alternate : this.primary;
    }

    lineFeed() {
        if (this.y === this.rowCount - 1) {
            this.screen.shift();
            this.screen.push(makeRows(this.columns, 1)[0]);
        } else {
            this.y += 1;
        }
    }

    put(value) {
        if (this.x >= this.columns) {
            this.x = 0;
            this.lineFeed();
        }
        this.screen[this.y][this.x] = { value, ...this.style };
        this.x += 1;
    }

    clearScreen(mode) {
        if (mode === 2 || mode === 3) {
            this.screen.splice(0, this.rowCount, ...makeRows(this.columns, this.rowCount));
        } else if (mode === 0) {
            this.screen[this.y].fill({ value: ' ', fg: null, bg: null, bold: false }, this.x);
            for (let row = this.y + 1; row < this.rowCount; row += 1) {
                this.screen[row] = makeRows(this.columns, 1)[0];
            }
        } else if (mode === 1) {
            for (let row = 0; row < this.y; row += 1) this.screen[row] = makeRows(this.columns, 1)[0];
            this.screen[this.y].fill({ value: ' ', fg: null, bg: null, bold: false }, 0, this.x + 1);
        }
    }

    clearLine(mode) {
        const blank = () => ({ value: ' ', fg: null, bg: null, bold: false });
        if (mode === 2) this.screen[this.y] = Array.from({ length: this.columns }, blank);
        else if (mode === 1) this.screen[this.y].fill(blank(), 0, this.x + 1);
        else this.screen[this.y].fill(blank(), this.x);
    }

    setGraphicRendition(params) {
        const values = params.length ? params : [0];
        for (let index = 0; index < values.length; index += 1) {
            const code = values[index];
            if (code === 0) this.style = { fg: null, bg: null, bold: false };
            else if (code === 1) this.style.bold = true;
            else if (code === 22) this.style.bold = false;
            else if (code >= 30 && code <= 37) this.style.fg = colorTable[code - 30 + (this.style.bold ? 8 : 0)];
            else if (code >= 90 && code <= 97) this.style.fg = colorTable[code - 90 + 8];
            else if (code === 39) this.style.fg = null;
            else if (code >= 40 && code <= 47) this.style.bg = colorTable[code - 40];
            else if (code >= 100 && code <= 107) this.style.bg = colorTable[code - 100 + 8];
            else if (code === 49) this.style.bg = null;
            else if ((code === 38 || code === 48) && values[index + 1] === 5 && values[index + 2] !== undefined) {
                this.style[code === 38 ? 'fg' : 'bg'] = xtermColor(values[index + 2]);
                index += 2;
            } else if ((code === 38 || code === 48) && values[index + 1] === 2 && values[index + 4] !== undefined) {
                this.style[code === 38 ? 'fg' : 'bg'] = `rgb(${values[index + 2]},${values[index + 3]},${values[index + 4]})`;
                index += 4;
            }
        }
    }

    handleCsi(sequence, final) {
        const privateMode = sequence.startsWith('?');
        const values = (privateMode ? sequence.slice(1) : sequence)
            .split(';').map(value => value === '' ? 0 : Number(value));
        const first = values[0] || 0;
        if (privateMode && (final === 'h' || final === 'l')) {
            if (values.includes(1049) || values.includes(47) || values.includes(1047)) {
                this.useAlternate = final === 'h';
                this.x = 0;
                this.y = 0;
            }
            if (values.includes(25)) this.cursorVisible = final === 'h';
            return;
        }
        if (final === 'A') this.y = Math.max(0, this.y - (first || 1));
        else if (final === 'B') this.y = Math.min(this.rowCount - 1, this.y + (first || 1));
        else if (final === 'C') this.x = Math.min(this.columns - 1, this.x + (first || 1));
        else if (final === 'D') this.x = Math.max(0, this.x - (first || 1));
        else if (final === 'E') { this.y = Math.min(this.rowCount - 1, this.y + (first || 1)); this.x = 0; }
        else if (final === 'F') { this.y = Math.max(0, this.y - (first || 1)); this.x = 0; }
        else if (final === 'G' || final === '`') this.x = Math.max(0, Math.min(this.columns - 1, first - 1));
        else if (final === 'd') this.y = Math.max(0, Math.min(this.rowCount - 1, first - 1));
        else if (final === 'H' || final === 'f') {
            this.y = Math.max(0, Math.min(this.rowCount - 1, (values[0] || 1) - 1));
            this.x = Math.max(0, Math.min(this.columns - 1, (values[1] || 1) - 1));
        } else if (final === 'J') this.clearScreen(first);
        else if (final === 'K') this.clearLine(first);
        else if (final === 'm') this.setGraphicRendition(values);
        else if (final === 's') this.saved = { x: this.x, y: this.y };
        else if (final === 'u') { this.x = this.saved.x; this.y = this.saved.y; }
        else if (final === 'S') {
            for (let count = 0; count < (first || 1); count += 1) {
                this.screen.shift();
                this.screen.push(makeRows(this.columns, 1)[0]);
            }
        } else if (final === 'T') {
            for (let count = 0; count < (first || 1); count += 1) {
                this.screen.pop();
                this.screen.unshift(makeRows(this.columns, 1)[0]);
            }
        } else if (final === 'X') {
            this.screen[this.y].fill({ value: ' ', fg: null, bg: null, bold: false }, this.x, this.x + (first || 1));
        }
    }

    feed(text) {
        const input = this.pending + text;
        let index = 0;
        while (index < input.length) {
            const code = input.charCodeAt(index);
            if (code === 27) {
                if (index + 1 >= input.length) break;
                const next = input[index + 1];
                if (next === '[') {
                    let end = index + 2;
                    while (end < input.length && !(input.charCodeAt(end) >= 0x40 && input.charCodeAt(end) <= 0x7e)) end += 1;
                    if (end >= input.length) break;
                    this.handleCsi(input.slice(index + 2, end), input[end]);
                    index = end + 1;
                    continue;
                }
                if (next === ']') {
                    let end = index + 2;
                    while (end < input.length && input.charCodeAt(end) !== 7 && !(input[end] === '\u001b' && input[end + 1] === '\\')) end += 1;
                    if (end >= input.length) break;
                    index = input[end] === '\u001b' ? end + 2 : end + 1;
                    continue;
                }
                if (next === '7') this.saved = { x: this.x, y: this.y };
                else if (next === '8') { this.x = this.saved.x; this.y = this.saved.y; }
                else if (next === 'D') this.lineFeed();
                else if (next === 'M') this.y = Math.max(0, this.y - 1);
                else if (next === 'c') {
                    this.primary = makeRows(this.columns, this.rowCount);
                    this.alternate = makeRows(this.columns, this.rowCount);
                    this.useAlternate = false;
                    this.x = 0;
                    this.y = 0;
                    this.style = { fg: null, bg: null, bold: false };
                }
                index += 2;
                continue;
            }
            if (code === 13) this.x = 0;
            else if (code === 10) this.lineFeed();
            else if (code === 8) this.x = Math.max(0, this.x - 1);
            else if (code === 9) this.x = Math.min(this.columns - 1, (Math.floor(this.x / 8) + 1) * 8);
            else if (code >= 32) {
                const point = input.codePointAt(index);
                const value = String.fromCodePoint(point);
                this.put(value);
                if (point > 0xffff) index += 1;
            }
            index += 1;
        }
        this.pending = input.slice(index);
    }

    render(target) {
        const rows = this.screen;
        const fragment = document.createDocumentFragment();
        rows.forEach((row, rowIndex) => {
            const line = document.createElement('div');
            line.className = 'terminal-row';
            let run = null;
            let runText = '';
            const appendRun = () => {
                if (!runText) return;
                const span = document.createElement('span');
                span.textContent = runText;
                if (run.fg) span.style.color = run.fg;
                if (run.bg) span.style.backgroundColor = run.bg;
                if (run.bold) span.style.fontWeight = 'bold';
                line.appendChild(span);
                runText = '';
            };
            row.forEach((cell, columnIndex) => {
                const isCursor = this.cursorVisible && rowIndex === this.y && columnIndex === this.x;
                const key = `${cell.fg || ''}|${cell.bg || ''}|${cell.bold}|${isCursor}`;
                if (run && run.key !== key) appendRun();
                if (!run || run.key !== key) run = { key, ...cell, cursor: isCursor };
                if (isCursor) {
                    appendRun();
                    const cursor = document.createElement('span');
                    cursor.className = 'terminal-cursor';
                    cursor.textContent = cell.value || ' ';
                    line.appendChild(cursor);
                    run = null;
                } else {
                    runText += cell.value;
                }
            });
            appendRun();
            fragment.appendChild(line);
        });
        target.replaceChildren(fragment);
    }
}

const tabs = document.getElementById('service-tabs');
const panesElement = document.getElementById('panes');
const emptyState = document.getElementById('empty-state');
const emptyTitle = document.getElementById('empty-title');
const emptyDescription = document.getElementById('empty-description');
const connection = document.getElementById('connection');
const serviceCount = document.getElementById('service-count');
const splitButton = document.getElementById('split');
const serviceList = document.getElementById('service-list');
const autoOpenCheckbox = document.getElementById('auto-open');
const serviceMap = new Map();
const paneScreens = new Map();
const autoOpenStorageKey = 'watchdog.logs.autoOpen';
let autoOpenEnabled = false;
try {
    autoOpenEnabled = localStorage.getItem(autoOpenStorageKey) === 'true';
} catch {}
autoOpenCheckbox.checked = autoOpenEnabled;
let openTabIds = [];
let paneIds = [];
let activeId = null;
let refreshing = false;

function screenFor(id) {
    if (!paneScreens.has(id)) {
        paneScreens.set(id, { screen: new TerminalScreen(), offset: 0, day: null, decoder: new TextDecoder(), polling: false });
    }
    return paneScreens.get(id);
}

function setActiveService(id) {
    if (!serviceMap.has(id)) return;
    if (!openTabIds.includes(id)) openTabIds.push(id);
    activeId = id;
    if (paneIds.length <= 1) paneIds = [id];
    else if (!paneIds.includes(id)) paneIds[0] = id;
    render();
}

function makeTab(service) {
    const group = document.createElement('div');
    group.className = `service-tab-group${service.id === activeId ? ' active' : ''}`;
    const button = document.createElement('button');
    button.className = 'service-tab';
    button.type = 'button';
    const dot = document.createElement('span');
    dot.textContent = service.running ? '*' : '-';
    button.append(dot, document.createTextNode(service.name));
    button.addEventListener('click', () => setActiveService(service.id));
    const close = document.createElement('button');
    close.className = 'tab-close';
    close.type = 'button';
    close.title = `Close ${service.name} log`;
    close.setAttribute('aria-label', `Close ${service.name} log`);
    close.textContent = 'x';
    close.addEventListener('click', event => {
        event.stopPropagation();
        closeLog(service.id);
    });
    group.append(button, close);
    return group;
}

function chooseService(pane, id) {
    if (!openTabIds.includes(id)) openTabIds.push(id);
    const existing = paneIds.find(other => other !== pane.id && other === id);
    if (existing) return;
    const previousId = pane.id;
    pane.id = id;
    paneIds = paneIds.map(value => value === previousId ? id : value);
    if (activeId === previousId) activeId = id;
    render();
}

function closeLog(id) {
    openTabIds = openTabIds.filter(openId => openId !== id);
    paneIds = paneIds.filter(paneId => paneId !== id);
    if (activeId === id) activeId = openTabIds[openTabIds.length - 1] || null;
    if (!paneIds.length && activeId) paneIds = [activeId];
    if (paneIds.length === 1 && activeId) paneIds = [activeId];
    render();
}

function renderServiceChoices() {
    const choices = Array.from(serviceMap.values(), service => {
        const label = document.createElement('label');
        label.className = 'service-choice';
        const checkbox = document.createElement('input');
        checkbox.type = 'checkbox';
        checkbox.checked = openTabIds.includes(service.id);
        checkbox.setAttribute('aria-label', `Show ${service.name} log`);
        checkbox.addEventListener('change', () => {
            if (checkbox.checked) setActiveService(service.id);
            else closeLog(service.id);
        });
        const name = document.createElement('span');
        name.className = 'service-choice-name';
        name.textContent = service.name;
        const state = document.createElement('span');
        state.className = `service-state ${service.running ? 'running' : 'stopped'}`;
        state.textContent = service.running ? 'RUNNING' : 'STOPPED';
        label.append(checkbox, name, state);
        return label;
    });
    serviceList.replaceChildren(...choices);
}

function renderPane(id, index) {
    const service = serviceMap.get(id);
    if (!service) return null;
    const pane = document.createElement('article');
    pane.className = 'pane';
    const head = document.createElement('div');
    head.className = 'pane-head';
    const status = document.createElement('span');
    status.className = 'pane-status';
    const select = document.createElement('select');
    select.className = 'pane-select';
    select.setAttribute('aria-label', 'Select service log');
    for (const availableId of openTabIds) {
        const available = serviceMap.get(availableId);
        if (!available) continue;
        const option = document.createElement('option');
        option.value = available.id;
        option.textContent = available.name;
        option.selected = available.id === id;
        select.appendChild(option);
    }
    select.addEventListener('change', () => chooseService({ id }, select.value));
    const pid = document.createElement('span');
    pid.className = 'pane-pid';
    pid.textContent = service.running ? `RUNNING · PID ${service.pid}` : 'STOPPED';
    head.append(status, select, pid);
    const terminal = document.createElement('div');
    terminal.className = 'terminal';
    terminal.setAttribute('role', 'log');
    terminal.setAttribute('aria-label', `${service.name} output`);
    const stored = screenFor(id);
    stored.screen.render(terminal);
    pane.append(head, terminal);
    return pane;
}

function render() {
    tabs.replaceChildren(...openTabIds.map(id => serviceMap.get(id)).filter(Boolean).map(makeTab));
    renderServiceChoices();
    panesElement.classList.toggle('split', paneIds.length > 1);
    panesElement.replaceChildren(...paneIds.map(renderPane).filter(Boolean));
    emptyState.hidden = paneIds.length !== 0;
    emptyTitle.textContent = serviceMap.size ? 'No logs selected' : 'No configured services';
    emptyDescription.textContent = serviceMap.size
        ? 'Select a service to open its current-day log.'
        : 'Configured service logs will appear here.';
    const runningCount = Array.from(serviceMap.values()).filter(service => service.running).length;
    serviceCount.textContent = `${runningCount} RUNNING / ${serviceMap.size} CONFIGURED`;
    splitButton.textContent = paneIds.length > 1 ? 'Single view' : 'Split view';
    document.querySelectorAll('.pane').forEach((pane, index) => {
        const screen = screenFor(paneIds[index]);
        const terminal = pane.querySelector('.terminal');
        if (terminal) screen.screen.render(terminal);
    });
}

async function pollPane(id) {
    const state = screenFor(id);
    if (state.polling || !serviceMap.has(id)) return;
    state.polling = true;
    try {
        for (let count = 0; count < 4; count += 1) {
            const response = await fetch(`/api/logs/${encodeURIComponent(id)}?offset=${state.offset}`, { cache: 'no-store' });
            if (!response.ok) break;
            const result = await response.json();
            if (state.day !== null && state.day !== result.day) {
                state.screen = new TerminalScreen();
                state.decoder = new TextDecoder();
                state.offset = 0;
            }
            state.day = result.day;
            state.offset = result.offset;
            if (result.data) {
                const bytes = Uint8Array.from(atob(result.data), character => character.charCodeAt(0));
                state.screen.feed(state.decoder.decode(bytes, { stream: true }));
                state.offset = result.nextOffset;
                const terminal = Array.from(panesElement.querySelectorAll('.pane')).find((_, index) => paneIds[index] === id)?.querySelector('.terminal');
                if (terminal) state.screen.render(terminal);
            }
            if (result.nextOffset === result.offset || !result.data) break;
        }
        connection.className = 'connection online';
        connection.innerHTML = '<i></i> Connected';
    } catch {
        connection.className = 'connection offline';
        connection.innerHTML = '<i></i> Disconnected';
    } finally {
        state.polling = false;
    }
}

async function refreshServices() {
    if (refreshing) return;
    refreshing = true;
    try {
        const response = await fetch('/api/services', { cache: 'no-store' });
        if (!response.ok) throw new Error('Service list request failed');
        const services = await response.json();
        const previousServices = new Map(serviceMap);
        const signature = services.map(service => `${service.id}:${service.name}:${service.running}:${service.pid}`).join('|');
        const previousSignature = Array.from(serviceMap.values())
            .map(service => `${service.id}:${service.name}:${service.running}:${service.pid}`).join('|');
        serviceMap.clear();
        for (const service of services) serviceMap.set(service.id, service);
        const started = services.filter(service => {
            if (!service.running) return false;
            const previous = previousServices.get(service.id);
            return !previous?.running || (previous.pid && service.pid && previous.pid !== service.pid);
        });
        if (autoOpenEnabled) {
            for (const service of started) {
                if (!openTabIds.includes(service.id)) openTabIds.push(service.id);
                activeId = service.id;
                if (paneIds.length <= 1) paneIds = [service.id];
                else if (!paneIds.includes(service.id)) paneIds[0] = service.id;
            }
        }
        if (signature !== previousSignature) {
            openTabIds = openTabIds.filter(id => serviceMap.has(id));
            paneIds = paneIds.filter(id => serviceMap.has(id));
            if (!serviceMap.has(activeId)) activeId = openTabIds[openTabIds.length - 1] || null;
            if (!paneIds.length && activeId && openTabIds.length) paneIds = [activeId];
            render();
        }
        connection.className = 'connection online';
        connection.innerHTML = '<i></i> Connected';
        serviceCount.textContent = `${services.filter(service => service.running).length} RUNNING / ${services.length} CONFIGURED`;
        if (signature === previousSignature) renderServiceChoices();
    } catch {
        connection.className = 'connection offline';
        connection.innerHTML = '<i></i> Disconnected';
    } finally {
        refreshing = false;
    }
}

document.getElementById('refresh').addEventListener('click', refreshServices);
splitButton.addEventListener('click', () => {
    if (paneIds.length > 1) {
        paneIds = [activeId || paneIds[0]];
        render();
        return;
    }
    const next = openTabIds.find(id => id !== activeId);
    if (!next) return;
    paneIds = [activeId || openTabIds[0], next];
    render();
});

autoOpenCheckbox.addEventListener('change', () => {
    autoOpenEnabled = autoOpenCheckbox.checked;
    try {
        localStorage.setItem(autoOpenStorageKey, String(autoOpenEnabled));
    } catch {}
    if (autoOpenEnabled) {
        for (const service of serviceMap.values()) {
            if (!service.running || openTabIds.includes(service.id)) continue;
            openTabIds.push(service.id);
            activeId = service.id;
            if (paneIds.length <= 1) paneIds = [service.id];
        }
        render();
    }
});

setInterval(refreshServices, 2000);
setInterval(() => openTabIds.forEach(pollPane), 400);
refreshServices();
