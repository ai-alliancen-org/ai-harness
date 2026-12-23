// Slutningen af en kommandos output (engine-output.cjs). Pluginet i motoren må kun flytte tidspunktet, hvor en kommando meldes
// lukket: først når læseren har fået det hele, men altid inden for en fast grænse. Slutkoden og alle andre hændelser er de samme,
// og processer, der ikke er AI'ens kommandoer, røres ikke. Den rigtige motor prøves i engine-output-rigtig-motor.test.cjs.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { PassThrough, Readable } = require('node:stream');
const { setTimeout: vent } = require('node:timers/promises');
const childProcess = require('node:child_process');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { fileURLToPath } = require('node:url');
const { guardOutput, pluginSource, writePlugin } = require('../core/engine-output.cjs');

const unix = { skip: process.platform === 'win32' };
const SKAL = { shell: '/bin/sh', detached: true, stdio: ['ignore', 'pipe', 'pipe'] };
// I prøver, der skal vise, at der stadig ventes, er grænsen så lang, at en travl computer ikke kan nå den.
const FAST = { step: 2, longest: 200 }, TÅLMODIG = { step: 2, longest: 600_000 };

function falsk(grænser, { stdin = null } = {}) {
  const child = new EventEmitter(), rør = { stdout: new PassThrough(), stderr: new PassThrough() }; Object.assign(child, { pid: 4711, stdin, ...rør });
  const signaler = [], modul = { spawn() { return child; } }, proces = { kill(...args) { signaler.push(args); return true; } };
  guardOutput(modul, proces, Readable, grænser); return { child, rør, modul, proces, signaler };
}
function rigtig(grænser) {
  const modul = { spawn: childProcess.spawn }, proces = { kill: process.kill }; guardOutput(modul, proces, Readable, grænser);
  return { proces, start: kommando => { const child = modul.spawn(kommando, [], SKAL); return { child, ...lukket(child) }; } };
}
function lukket(child) {
  const set = { args: null }, fra = performance.now();
  return { set, slut: new Promise(resolve => child.on('close', (...args) => { set.args = args; set.efter = performance.now() - fra; resolve(args); })) };
}
// Læser som OpenCode: tager det, der allerede ligger der, lytter på readable og slipper, når der ikke er mere.
const læsStykker = stream => new Promise(resolve => {
  const stykker = [], hent = () => { for (let stykke = stream.read(); stykke !== null; stykke = stream.read()) stykker.push(stykke); };
  stream.on('readable', hent); stream.once('end', () => { stream.off('readable', hent); resolve(stykker); }); hent();
});
const læs = async stream => Buffer.concat(await læsStykker(stream)).toString();

test('en kommando meldes først lukket, når læseren har fået alt fra begge rør, og med samme slutkode', async () => {
  const { child, rør, modul } = falsk(TÅLMODIG); modul.spawn('make', [], SKAL); const { set, slut } = lukket(child);
  rør.stdout.end('bygger\n'); rør.stderr.end('fejl i linje 3\n'); child.emit('close', 2, null);
  await vent(40); assert.equal(set.args, null, 'læseren er ikke kommet endnu');
  assert.equal(await læs(child.stdout), 'bygger\n'); await vent(40); assert.equal(set.args, null, 'den ene del er ikke læst');
  assert.equal(await læs(child.stderr), 'fejl i linje 3\n'); assert.deepEqual(await slut, [2, null]);
});

test('over 50 KB får OpenCode længere tid til at gemme det sidste', async () => {
  for (const [bytes, lukker] of [[50 * 1024, true], [50 * 1024 + 1, false]]) {
    const { child, rør, modul, proces } = falsk({ ...TÅLMODIG, calmLarge: Infinity }); modul.spawn('git diff', [], SKAL); const { set, slut } = lukket(child);
    rør.stdout.end(Buffer.alloc(bytes)); rør.stderr.end(); assert.equal((await læs(child.stdout)).length, bytes); await læs(child.stderr);
    child.emit('close', 0, null); if (!lukker) { await vent(100); assert.equal(set.args, null); proces.kill(-4711, 'SIGTERM'); }
    assert.deepEqual(await slut, [0, null]);
  }
});

test('en kort sidste linje skubber ikke resten ud af det, AI’en får vist', async () => {
  const { child, rør, modul } = falsk(FAST); modul.spawn('cat stor.txt; echo færdig', [], SKAL);
  const alt = Buffer.from('en almindelig linje fra en kommando\n'.repeat(4300)); // 154.800 bytes, mere end OpenCode husker
  rør.stdout.write(alt); await new Promise(setImmediate);
  const læst = læsStykker(child.stdout); await vent(20); rør.stdout.end('færdig\n'); const stykker = await læst;
  assert.equal(Buffer.concat(stykker).toString(), `${alt}færdig\n`);
  // Som i OpenCodes shell.ts: Hele stykker smides væk, når der er over 100 KB.
  const husket = []; let bytes = 0; for (const stykke of stykker) { husket.push(stykke); bytes += stykke.length; while (bytes > 100 * 1024 && husket.length > 1) bytes -= husket.shift().length; }
  assert.ok(bytes >= 50 * 1024, `${bytes} bytes tilbage`);
});

test('mange små linjer samles, så OpenCode ikke kommer bagud', async () => {
  const { child, rør, modul } = falsk({ step: 5 }); modul.spawn('npm test', [], SKAL); const linjer = Array.from({ length: 500 }, (_, i) => `linje ${i}\n`);
  const læst = læsStykker(child.stdout), fra = performance.now(); for (const linje of linjer) { rør.stdout.write(linje); await new Promise(setImmediate); }
  rør.stdout.end(); const stykker = await læst, ms = performance.now() - fra; assert.equal(Buffer.concat(stykker).toString(), linjer.join(''));
  assert.ok(stykker.length <= ms / 4 + 2, `${stykker.length} stykker på ${ms.toFixed(0)} ms`); // højst ét stykke for hver omgang på 5 ms
});

test('linjer fra stdout og stderr beholder deres rækkefølge, selv om små stykker samles', async () => {
  const { child, rør, modul } = falsk({ step: 50 }); modul.spawn('make', [], SKAL); const set = [];
  for (const navn of ['stdout', 'stderr']) child[navn].on('readable', () => { const stykke = child[navn].read(); if (stykke) set.push(String(stykke)); });
  for (const [navn, linje] of [['stdout', 'bygger a'], ['stderr', 'fejl i a'], ['stdout', 'bygger b'], ['stdout', ' og c']]) { rør[navn].write(linje); await new Promise(setImmediate); }
  rør.stdout.end(); rør.stderr.end(); await vent(20); assert.equal(set.join('|').replace('b| og', 'b og'), 'bygger a|fejl i a|bygger b og c');
});

test('en læser, der sidder fast, holder ikke på kommandoen ud over grænsen', async () => {
  const { child, rør, modul } = falsk(FAST); modul.spawn('make', [], SKAL); const { set, slut } = lukket(child);
  child.stdout.on('readable', () => {}); rør.stdout.end('læses aldrig'); rør.stderr.end(); child.emit('close', 0, null);
  assert.deepEqual(await slut, [0, null]); assert.ok(set.efter >= FAST.longest - 5, `lukket efter ${set.efter} ms`);
});

test('har motoren stået stille ud over grænsen, får læseren stadig sin tur', async () => {
  const { child, rør, modul } = falsk(FAST); modul.spawn('git diff', [], SKAL); const { slut } = lukket(child); let antal = 0, vedLukning = null;
  child.on('close', () => { vedLukning = antal; }); rør.stdout.end(Buffer.alloc(900_000)); rør.stderr.end(); await vent(10);
  child.emit('close', 0, null); const til = performance.now() + FAST.longest + 20; while (performance.now() < til); // som når Mac'en sover
  // Læseren tager ét stykke, hver gang motoren har en omgang.
  læs(child.stderr); (function hent() { antal += child.stdout.read(16_384)?.length ?? 0; if (vedLukning === null) setImmediate(hent); })();
  assert.deepEqual(await slut, [0, null]); assert.equal(vedLukning, 900_000);
});

test('er læseren færdig, får OpenCode tid til at gemme det sidste, også når grænsen er nået', async () => {
  const { child, rør, modul } = falsk({ step: 2, calm: 50, calmLarge: 1, longest: 0 }); modul.spawn('git status', [], SKAL);
  rør.stdout.end('intet at gemme\n'); rør.stderr.end(); await Promise.all([læs(child.stdout), læs(child.stderr)]);
  const { set, slut } = lukket(child); child.emit('close', 0, null); assert.deepEqual(await slut, [0, null]); assert.ok(set.efter >= 40, `lukket efter ${set.efter} ms`);
});

test('et fuldt mellemlager får kommandoen til at vente, men er den slut, tages resten med uden en læser', async () => {
  const { child, rør, modul } = falsk(FAST); modul.spawn('cat stor.txt', [], SKAL);
  rør.stdout.write(Buffer.alloc(70_000)); await vent(10); rør.stdout.write(Buffer.alloc(30_000)); await vent(10); assert.equal(child.stdout.readableLength, 70_000);
  child.emit('exit', 0, null); await vent(10); assert.equal(child.stdout.readableLength, 100_000);
});

test('andre hændelser kommer frem med det samme', () => {
  const { child, modul } = falsk(FAST); modul.spawn('sleep 60', [], SKAL);
  const set = []; for (const navn of ['spawn', 'exit', 'error']) child.on(navn, (...args) => set.push([navn, ...args]));
  assert.equal(child.emit('spawn'), true); assert.equal(child.emit('exit', null, 'SIGTERM'), true); child.emit('error', 'fejl');
  assert.deepEqual(set, [['spawn'], ['exit', null, 'SIGTERM'], ['error', 'fejl']]);
});

test('en kommando, som OpenCode selv stopper, meldes lukket uden ventetid', () => {
  const { child, modul, proces, signaler } = falsk(TÅLMODIG); modul.spawn('npm test', [], SKAL); const { set } = lukket(child);
  assert.equal(proces.kill(-4711, 'SIGTERM'), true); assert.deepEqual(signaler, [[-4711, 'SIGTERM']], 'signalet sendes uændret');
  child.emit('close', 0, null); assert.deepEqual(set.args, [0, null], 'med det samme, også når programmet selv slutter med en kode');
});

test('Stop, mens der ventes på læseren, afbryder ventetiden, og et signal til en anden proces gør ikke', async () => {
  const { child, modul, proces } = falsk(TÅLMODIG); modul.spawn('npm test', [], SKAL); const { set, slut } = lukket(child); child.emit('close', 0, null);
  proces.kill(-99, 'SIGTERM'); proces.kill(-4711, 0); await vent(40); assert.equal(set.args, null);
  proces.kill(-4711, 'SIGTERM'); assert.deepEqual(await slut, [0, null]);
});

test('processer, der ikke er AI’ens kommandoer, røres ikke', () => {
  for (const [navn, options, stdin] of [
    ['git og rg uden skal', { detached: true }, null],
    ['skal valgt med true', { shell: true, detached: true }, null],
    ['uden egen procesgruppe', { shell: '/bin/sh' }, null],
    ['en server, der tager imod input', { shell: '/bin/sh', detached: true }, new PassThrough()],
    ['uden indstillinger', undefined, null],
  ]) {
    const { child, rør, modul } = falsk(FAST, { stdin }), emit = child.emit;
    assert.equal(modul.spawn('x', [], options), child, navn);
    assert.equal(child.emit, emit, navn); assert.equal(child.stdout, rør.stdout, navn); assert.equal(rør.stdout.listenerCount('data'), 0, navn); assert.equal(child.listenerCount('exit'), 0, navn);
  }
  const uden = new EventEmitter(), modul = { spawn() { return uden; } }; Object.assign(uden, { stdin: null, stdout: null, stderr: null });
  guardOutput(modul, { kill() {} }, Readable, FAST); assert.equal(modul.spawn('x', [], SKAL), uden); assert.equal(uden.listenerCount('exit'), 0);
});

// Rigtige processer.
test('output fra en kommando, der er slut, før læseren kommer, er der stadig', unix, async () => {
  const { child, slut } = rigtig().start('echo først; echo fejl >&2; exit 3');
  await new Promise(resolve => child.once('exit', resolve)); await vent(50);
  assert.deepEqual(await Promise.all([læs(child.stdout), læs(child.stderr)]), ['først\n', 'fejl\n']);
  assert.deepEqual(await slut, [3, null]);
});

test('en kommando uden læser lukker alligevel, også når mellemlageret er fuldt', unix, async () => {
  assert.deepEqual(await rigtig(FAST).start('head -c 100000 /dev/zero').slut, [0, null]);
});

test('en kommando venter på en langsom læser, så outputtet ikke hober sig op', unix, async () => {
  const { child, slut } = rigtig().start('head -c 5000000 /dev/zero'); let ude = false; child.once('exit', () => { ude = true; });
  await vent(200); assert.equal(ude, false, 'kommandoen er ikke færdig, før nogen læser');
  assert.ok(child.stdout.readableLength < 500_000, String(child.stdout.readableLength));
  const [ud] = await Promise.all([læs(child.stdout), læs(child.stderr)]); assert.equal(ud.length, 5_000_000); assert.deepEqual(await slut, [0, null]);
});

test('et program i baggrunden kommer med, og kan ikke fylde hukommelsen, når kommandoen er slut', unix, async () => {
  const { child, slut } = rigtig().start('(sleep 0.1; head -c 5000000 /dev/zero) & echo straks');
  await new Promise(resolve => child.once('exit', resolve)); await vent(400);
  assert.ok(child.stdout.readableLength < 1_500_000, String(child.stdout.readableLength));
  const [ud] = await Promise.all([læs(child.stdout), læs(child.stderr)]); assert.ok(ud.startsWith('straks\n')); assert.equal(ud.length, 5_000_007); assert.deepEqual(await slut, [0, null]);
});

test('en kommando, der stoppes, melder signalet', unix, async () => {
  const { proces, start } = rigtig(TÅLMODIG), { child, slut } = start('sleep 60');
  await new Promise(resolve => child.once('spawn', resolve)); proces.kill(-child.pid, 'SIGTERM');
  assert.deepEqual(await slut, [null, 'SIGTERM']);
});

test('pluginet skrives i motorens mappe og sættes kun i én gang pr. proces', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'aura-engine-output-')); t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const { pluginURL } = await writePlugin(dir), file = fileURLToPath(pluginURL);
  assert.equal(path.dirname(file), dir); assert.equal(await fs.readFile(file, 'utf8'), pluginSource());
  // Indlæses i sin egen proces, så prøvens egen childProcess ikke ændres.
  const kode = `import cp from 'node:child_process'; const før = cp.spawn, stop = process.kill; const a = await import(${JSON.stringify(pluginURL)}); const efter = cp.spawn; const stop2 = process.kill; await import(${JSON.stringify(`${pluginURL}?igen`)}); console.log(JSON.stringify([før !== efter, stop !== stop2, efter === cp.spawn && stop2 === process.kill, await a.AuraEngineOutput()]));`;
  assert.equal(childProcess.execFileSync(process.execPath, ['--input-type=module', '-e', kode], { encoding: 'utf8' }).trim(), '[true,true,true,{}]');
});
