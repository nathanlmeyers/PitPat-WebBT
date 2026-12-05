// Run with Node.js and a local Chrome/Chromium executable:
// node tools/ble-browser-check.mjs "<browser executable>" "<scratch directory>"
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { dirname, extname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { HEARTBEAT, SOUND_ON, SOUND_OFF, makePacket } from '../lib/protocol.js';

const [browser, scratch] = process.argv.slice(2);
assert.ok(browser && scratch, 'Provide the browser executable and a scratch directory.');
const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
const mime = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml' };
const server = createServer(async (req, res) => {
    const pathname = new URL(req.url, 'http://localhost').pathname;
    const file = resolve(root, pathname === '/' ? 'index.html' : '.' + pathname);
    if (!file.startsWith(root + sep) || pathname === '/sw.js') return res.writeHead(404).end();
    try {
        res.setHeader('Content-Type', mime[extname(file)] ?? 'application/octet-stream');
        res.end(await readFile(file));
    } catch {
        res.writeHead(404).end();
    }
});

// Injected into the page before the app loads. Each connection gets its own
// mock characteristic, so detached promises can settle independently.
function installBluetoothMock() {
    const device = new EventTarget();
    const writes = [];
    const held = new Map();
    const active = new Set();
    let connection = 0;
    let overlaps = 0;
    let notify;
    let nextWrite;
    device.gatt = {
        connected: false,
        async connect() {
            this.connected = true;
            const transport = ++connection;
            notify = new EventTarget();
            notify.startNotifications = async () => notify;
            const writer = {
                async writeValue(bytes) {
                    if (active.has(transport)) {
                        overlaps++;
                        throw new Error('Overlapping writes on one transport');
                    }
                    active.add(transport);
                    writes.push([...bytes]);
                    const mode = nextWrite;
                    nextWrite = null;
                    try {
                        if (mode === 'reject') throw new Error('Simulated write failure');
                        if (mode) {
                            await new Promise((resolve, reject) => held.set(mode, { resolve, reject }));
                        }
                    } finally {
                        active.delete(transport);
                    }
                },
            };
            const notifyChar = notify;
            return {
                async getPrimaryService() {
                    return { async getCharacteristic(uuid) { return uuid.startsWith('0000fba2') ? notifyChar : writer; } };
                },
            };
        },
        disconnect() {
            this.connected = false;
            device.dispatchEvent(new Event('gattserverdisconnected'));
        },
    };
    Object.defineProperty(navigator, 'bluetooth', { value: { requestDevice: async () => device } });
    const el = id => document.getElementById(id);
    window.sim = {
        el, writes,
        overlaps: () => overlaps,
        click: id => el(id).click(),
        sound: value => el('soundToggle').querySelector(`[data-value="${value}"]`).click(),
        status: () => [el('soundStatus').textContent, ...[...el('soundToggle').querySelectorAll('button')]
            .map(b => [b.disabled, b.getAttribute('aria-pressed') === 'true'])],
        retry: () => document.querySelector('#toast button'),
        drop: () => device.gatt.disconnect(),
        next: mode => { nextWrite = mode; },
        settle(name, reject = false) {
            const write = held.get(name);
            held.delete(name);
            if (reject) write.reject(new Error('Late write failure'));
            else write.resolve();
        },
        tick() {
            const bytes = new Uint8Array(50);
            bytes[0] = 0x68;
            bytes[1] = bytes.length;
            bytes[25] = 27;
            bytes[47] = 1; // Reports buzzer on. The app must ignore this bit.
            bytes[48] = bytes.subarray(1, 48).reduce((xor, byte) => xor ^ byte, 0);
            bytes[49] = 0x43;
            notify.value = new DataView(bytes.buffer);
            notify.dispatchEvent(new Event('characteristicvaluechanged'));
        },
    };
}

// Chrome DevTools pipe avoids an automation package or a debugging port.
function devTools(chrome) {
    let buffer = '';
    let nextId = 0;
    let stderr = '';
    const requests = new Map();
    const exceptions = [];
    chrome.stderr.on('data', chunk => { stderr += chunk; });
    chrome.stdio[4].setEncoding('utf8').on('data', chunk => {
        const messages = (buffer + chunk).split('\0');
        buffer = messages.pop();
        for (const item of messages) {
            const message = JSON.parse(item);
            if (message.method === 'Runtime.exceptionThrown') exceptions.push(message.params.exceptionDetails);
            requests.get(message.id)?.(message);
        }
    });
    const send = (method, params, sessionId) => new Promise((resolve, reject) => {
        const id = ++nextId;
        const timer = setTimeout(() => {
            requests.delete(id);
            reject(new Error(`Chrome timed out on ${method}\n${stderr}`));
        }, 8000);
        requests.set(id, message => {
            requests.delete(id);
            clearTimeout(timer);
            if (message.error) reject(new Error(JSON.stringify(message.error)));
            else resolve(message.result);
        });
        chrome.stdio[3].write(JSON.stringify({ id, method, params, sessionId }) + '\0');
    });
    return { send, exceptions };
}

async function verify(chrome) {
    const { send, exceptions } = devTools(chrome);
    const { targetId } = await send('Target.createTarget', { url: 'about:blank' });
    const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
    const page = (method, params) => send(method, params, sessionId);
    async function evaluate(expression) {
        const response = await page('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
        assert.equal(response.exceptionDetails, undefined, JSON.stringify(response.exceptionDetails));
        return response.result.value;
    }
    const run = code => evaluate(`(async () => { ${code}; await new Promise(r => setTimeout(r, 0)); })()`);
    const tick = () => run('sim.tick()');
    const count = () => evaluate('sim.writes.length');
    const retry = () => evaluate('!!sim.retry()');
    async function frame(bytes, message) {
        assert.deepEqual(await evaluate('sim.writes.at(-1)'), [...bytes], message);
    }
    async function state(label, disabled, pressed) {
        assert.deepEqual(await evaluate('sim.status()'), [label, [disabled, pressed === 'on'], [disabled, pressed === 'off']]);
    }
    const stop = makePacket('stop');
    await page('Page.enable');
    await page('Runtime.enable');
    await page('Page.addScriptToEvaluateOnNewDocument', { source: `(${installBluetoothMock})()` });
    await page('Page.navigate', { url: `http://127.0.0.1:${server.address().port}` });
    await evaluate(`new Promise(resolve => {
        if (document.readyState === 'complete' && window.sim) resolve();
        else window.addEventListener('load', resolve, { once: true });
    })`);
    await state('Connect to change sound', true);
    for (const width of [960, 375]) {
        await page('Emulation.setDeviceMetricsOverride', { width, height: 800, deviceScaleFactor: 1, mobile: false });
        assert.equal(await evaluate(`(() => {
            sim.click('settingsBtn');
            const toggle = sim.el('soundToggle');
            const row = toggle.closest('.sound-setting');
            const left = selector => document.querySelector(selector).getBoundingClientRect().left;
            return document.querySelectorAll('#soundToggle').length === 1 && !!toggle.closest('#settingsModal')
                && row.previousElementSibling.classList.contains('tile-checks')
                && row.nextElementSibling.textContent === 'Incline calibration'
                && Math.abs(left('#soundToggle') - left('label:has(#tileCalories)')) < 1
                && Math.abs(left('#soundLabel') - left('label[for="weightInput"]')) < 1;
        })()`), true, `Settings placement and alignment at ${width}px`);
        await run('sim.click("settingsCancelBtn")');
    }
    await run('sim.click("connectBtn")');
    await run('sim.tick(); sim.click("settingsBtn")');
    await state('Status unknown', false);
    await tick();
    await frame(HEARTBEAT, 'Idle connection sends no sound command');

    await run('sim.sound("off"); sim.sound("on"); sim.next("sound"); sim.tick()');
    await state('Sending…', true);
    await frame(SOUND_ON, 'The latest queued sound wins');
    let before = await count();
    await run('sim.click("stopBtn"); sim.click("speedUpBtn"); sim.click("startBtn"); sim.tick(); sim.tick()');
    assert.equal(await count(), before, 'A held sound write serializes ticks on the same connection');
    await run('sim.settle("sound")');
    await state('On (sent)', false, 'on');
    await tick();
    await frame(stop, 'Stop survives later speed and Start input');
    await tick();
    await frame(HEARTBEAT, 'Motion input discarded behind Stop is never replayed');

    await run('sim.sound("off"); sim.click("stopBtn"); sim.tick()');
    await frame(stop, 'Stop wins when Stop and sound share a tick');
    await run('sim.next("reject"); sim.tick()');
    await frame(SOUND_OFF);
    await state('On (sent)', false, 'on');
    assert.equal(await retry(), true);
    await run('sim.el("settingsSaveBtn").focus()');
    for (const [key, code, windowsVirtualKeyCode] of [['Tab', 'Tab', 9], [' ', 'Space', 32]]) {
        await page('Input.dispatchKeyEvent', { type: 'keyDown', key, code, windowsVirtualKeyCode, text: key === ' ' ? key : undefined });
        await page('Input.dispatchKeyEvent', { type: 'keyUp', key, code, windowsVirtualKeyCode });
    }
    assert.equal(await retry(), false, 'Retry is reachable and activatable by keyboard');
    await tick();
    await frame(SOUND_OFF, 'Retry requeues the failed sound command');
    await state('Off (sent)', false, 'off');

    await run('sim.click("stopBtn"); sim.next("reject"); sim.tick()');
    assert.equal(await retry(), false, 'Motion failures offer no replay action');
    await run('sim.sound("on"); sim.next("reject"); sim.tick()');
    assert.equal(await retry(), true);
    await run('sim.drop()');
    assert.equal(await retry(), false);
    await state('Connect to change sound', true);
    await run('sim.click("connectBtn")');
    await run('sim.sound("on"); sim.drop(); sim.click("connectBtn")');
    await tick();
    await tick();
    await frame(HEARTBEAT, 'Disconnect drops queued sound');

    await run('sim.sound("on"); sim.next("old"); sim.tick(); sim.drop(); sim.click("connectBtn")');
    await state('Status unknown', false);
    await run('sim.click("stopBtn"); sim.next("new"); sim.tick()');
    await frame(stop, 'An unresolved detached write does not block Stop after reconnect');
    before = await count();
    await run('sim.settle("old", true); sim.tick()');
    assert.equal(await retry(), false, 'A late error cannot offer Retry on the new connection');
    assert.equal(await count(), before, 'Old settlement leaves the new in-flight write guarded');
    await state('Status unknown', false);
    await run('sim.settle("new"); await new Promise(r => setTimeout(r, 0)); sim.tick()');
    await frame(HEARTBEAT, 'New transport resumes heartbeat after its own write settles');
    assert.equal(await evaluate('sim.overlaps()'), 0);
    assert.deepEqual(exceptions, []);
    await send('Browser.close');
}

const scratchDirectory = await realpath(scratch);
const profile = await mkdtemp(join(scratchDirectory, 'pitpat-ble-'));
let chrome;
let exited;
try {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    chrome = spawn(resolve(browser), [
        '--headless=new', '--disable-gpu', '--disable-background-networking', '--no-first-run',
        '--remote-debugging-pipe', `--user-data-dir=${profile}`, 'about:blank',
    ], { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe', 'pipe', 'pipe'] });
    exited = once(chrome, 'close');
    const started = once(chrome, 'spawn');
    await Promise.race([started, exited]);
    await verify(chrome);
    console.log('PASS: Settings layout, BLE sequencing, Stop priority, sound Retry, and disconnect/reconnect.');
} finally {
    server.close();
    if (chrome?.exitCode === null) chrome.kill();
    await exited?.catch(() => {});
    const profileDirectory = await realpath(profile);
    assert.equal(dirname(profileDirectory), scratchDirectory);
    await rm(profileDirectory, { recursive: true, maxRetries: 5, force: true });
}
