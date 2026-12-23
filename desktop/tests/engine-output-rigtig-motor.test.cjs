// Slutningen af en kommandos output (engine-output.cjs), målt mod den rigtige OpenCode (den låste version) gennem Auras gateway med en
// lokal falsk model og UDEN sandkasse. Kommandoerne skriver op til 5 MB og slutter med det samme. Uden Auras plugin mister OpenCode
// 1.19.6 slutningen i mange af dem, så otte i træk er nok til at vise det. Tre af dem slutter med en kort linje for sig selv: Dem kan
// OpenCode også svare på med kun den linje. Prøven kræver den forberedte runtime (npm run runtime:prepare); uden den springes den
// over. Intet forlader maskinen.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { OpenCodeEngine } = require('../core/engine.cjs');
const { startGateway } = require('../core/gateway.cjs');
const connections = require('../core/connections.cjs');

const binary = path.join(__dirname, '..', '.runtime', `${process.platform}-${process.arch}`, 'opencode', 'bin', process.platform === 'win32' ? 'opencode.exe' : 'opencode');
const real = { skip: process.platform === 'win32' || !require('node:fs').existsSync(binary) ? 'den forberedte OpenCode-runtime findes ikke' : false, timeout: 120_000 };
const SLUT = 'fejlen står i den sidste linje', KOMMANDOER = [...Array(4).fill('cat stor.txt'), ...Array(3).fill(`cat mellem.txt; echo '${SLUT}'`), 'cat stor.txt; exit 3'];

function ramme(delta, finish) {
  const base = { id: 'x', object: 'chat.completion.chunk', created: 1, model: 'falsk', choices: [{ index: 0, delta: { role: 'assistant', ...delta }, finish_reason: null }] };
  return 'data: ' + JSON.stringify(base) + '\n\n' + 'data: ' + JSON.stringify({ ...base, choices: [{ index: 0, delta: {}, finish_reason: finish }], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } }) + '\n\ndata: [DONE]\n\n';
}
// Falsk model: beder om én kommando ad gangen og gemmer det svar, den får på hver af dem.
async function falskModel(svar) {
  const server = http.createServer(async (req, res) => {
    let raw = ''; for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw);
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    if (!Array.isArray(body.tools) || !body.tools.length) return res.end(ramme({ content: 'Prøve' }, 'stop'));
    const kørt = body.messages.filter(message => message.role === 'tool');
    svar.splice(0, svar.length, ...kørt.map(message => typeof message.content === 'string' ? message.content : message.content.map(part => part.text || '').join('')));
    if (kørt.length >= KOMMANDOER.length) return res.end(ramme({ content: 'Kommandoerne er kørt.' }, 'stop'));
    res.end(ramme({ tool_calls: [{ index: 0, id: `kald-${kørt.length}`, type: 'function', function: { name: 'bash', arguments: JSON.stringify({ command: KOMMANDOER[kørt.length], description: `Læser en stor fil (${kørt.length + 1})` }) } }] }, 'tool_calls'));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return server;
}

test('AI’en får slutningen af et langt output, også når kommandoen slutter med det samme', real, async t => {
  const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'aura-output-'))); t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const root = path.join(dir, 'projekt'); await fs.mkdir(root);
  const linje = 'en almindelig linje fra en kommando\n';
  await fs.writeFile(path.join(root, 'stor.txt'), linje.repeat(140_000) + SLUT + '\n'); await fs.writeFile(path.join(root, 'mellem.txt'), linje.repeat(4300));
  const svar = [], server = await falskModel(svar); t.after(() => { server.closeAllConnections(); server.close(); });
  const forbindelse = { id: 'f', name: 'Lokal', kind: 'compatible', baseURL: `http://127.0.0.1:${server.address().port}/v1` }, valgt = { id: 'falsk', name: 'falsk' };
  const gateway = await startGateway(forbindelse, valgt, '', null, () => {}); t.after(() => gateway.close());
  const godkendt = [], koder = new Map(), hændelser = []; let afslut; const færdig = new Promise(resolve => { afslut = resolve; });
  const engine = new OpenCodeEngine({ root, directory: path.join(dir, 'motor'), provider: connections.engineProvider(forbindelse, valgt, gateway.url, gateway.token), model: valgt, mode: 'free', sandbox: null, onEvent: event => {
    hændelser.push(event.type); const part = event.properties?.part;
    if (part?.type === 'tool' && part.state?.status === 'completed') koder.set(part.callID, part.state.metadata?.exit);
    if (event.type === 'permission.asked' && event.properties?.permission === 'bash') { godkendt.push(event.properties.metadata?.command); engine.reply(event.properties.id, true).catch(afslut); }
    if (['session.idle', 'session.error', 'engine.error'].includes(event.type)) afslut(event.type);
  } });
  t.after(() => engine.close());
  await engine.start();
  await engine.send('Læs filerne.', 'Prøve.');
  let vagt; const slutning = await Promise.race([færdig, new Promise(resolve => { vagt = setTimeout(() => resolve('hang'), 90_000); })]); clearTimeout(vagt);
  assert.equal(slutning, 'session.idle', JSON.stringify(hændelser.slice(-20)));
  assert.equal(svar.length, KOMMANDOER.length);
  const uden = svar.flatMap((tekst, index) => tekst.trimEnd().endsWith(SLUT) ? [] : [index + 1]);
  assert.deepEqual(uden, [], `svar uden slutning: ${uden.length} af ${svar.length}`);
  assert.deepEqual(svar.flatMap((tekst, index) => tekst.length < 45_000 ? [index + 1] : []), [], 'AI’en får de sidste 50 KB og ikke kun den sidste linje');
  assert.deepEqual(godkendt, KOMMANDOER, 'godkendelseskortet viser kommandoen, som AI’en skrev den');
  assert.deepEqual([...koder.values()], [0, 0, 0, 0, 0, 0, 0, 3], 'slutkoderne er kommandoernes egne');
});
