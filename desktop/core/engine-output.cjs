// Slutningen af en kommandos output. OpenCode 1.19.x stopper sin læser, så snart kommandoen er lukket, også når læseren ikke er
// færdig. Slutter et program lige efter sin sidste linje (git, grep, cat, make), får AI'en derfor et svar uden slutning, og intet
// siger det. I målingerne med 1.19.6 uden sandkasse blev 228 KB afkortet i næsten 9 af 10 tilfælde og en fejlet make i hvert andet,
// og så manglede netop fejlen. Er kommandoen slut, før læseren er kommet i gang, kan hele svaret mangle.
//
// Aura retter det med et plugin i motoren. OpenCode læser kommandoens output fra et mellemlager, der fyldes fra begyndelsen, og får
// først at vide, at kommandoen er lukket (close), når mellemlageret er læst. OpenCodes egen rettelse i 2.x bygger på det samme.
// Kommandoens tekst, godkendelseskortet, slutkoden og processerne er de samme.
// - Kun AI'ens kommandoer (skal som tekst, egen procesgruppe, intet input). Motorens egne git, rg og MCP-servere røres ikke.
// - Ventetiden er 0,03 sekund og 0,2 sekund ved over 50 KB. Bliver læseren ikke færdig, gives der op efter ét sekund, så en læser,
//   der sidder fast, ikke holder på kommandoen.
// - Stopper OpenCode selv kommandoen (Stop eller tidsgrænsen), ventes der slet ikke. Efter Stop giver motoren den kun 250 ms til at
//   aflevere det output, den nåede; ellers får AI'en kun at vide, at kommandoen blev afbrudt.
// - Windows er ikke med: Dér er det hverken målt eller prøvet.
// Fejlen er rettet i OpenCode 2.1 (anomalyco/opencode, pull 46463 og 56321). Skifter Aura til 2.x, skal filen her fjernes.
const fs = require('node:fs/promises');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

// Kører i OpenCodes Bun som tekst (toString) og direkte i prøverne. Den må derfor ikke bruge navne uden for sig selv.
// large er OpenCodes egen grænse: Så meget af slutningen får AI'en vist, og er der mere, skriver OpenCode det hele til en fil.
function guardOutput(childProcess, process, Readable, { step = 5, calm = 6, calmLarge = 40, longest = 1000, large = 50 * 1024, backlog = 1024 * 1024 } = {}) {
  const spawn = childProcess.spawn, kill = process.kill, running = new Map();
  // OpenCode stopper en kommando ved at sende et signal til dens procesgruppe.
  process.kill = function (pid, signal) {
    const command = running.get(-pid); if (command && signal !== 0) command.stopped = true;
    return kill.apply(this, arguments);
  };
  childProcess.spawn = function (file, args, options) {
    const child = spawn.apply(this, arguments);
    if (typeof options?.shell !== 'string' || !options.detached || child.stdin || !child.stdout || !child.stderr) return child;
    const command = { bytes: 0, ended: false, stopped: false }; running.set(child.pid, command);
    const buffers = ['stdout', 'stderr'].map(name => {
      const pipe = child[name], buffer = new Readable({ read: () => pipe.resume() }), read = buffer.read;
      // OpenCode husker 100 KB og smider hele stykker væk. Et stort stykke deles, så de sidste 50 KB altid er deres eget stykke.
      // Ellers kan én kort linje til sidst skubbe resten ud, og så er den linje alt, hvad AI'en får vist.
      buffer.read = size => { const before = buffer.readableLength - large; return read.call(buffer, size ?? (before > 0 ? before : undefined)); };
      // Er mellemlageret fuldt, venter kommandoen, som når røret er fuldt. Er kommandoen slut, tages resten af røret med, også uden
      // en læser, så den altid kan lukke. Grænsen gælder et program, der er efterladt i baggrunden og stadig skriver.
      const room = () => command.ended && buffer.readableLength < backlog;
      // Et program, der skriver linje for linje, giver hundredvis af små stykker, og OpenCode bruger næsten ét ms på hvert. Så er den
      // langt bagud, når kommandoen er slut. Små stykker samles derfor i op til 5 ms. Skifter programmet mellem stdout og stderr,
      // gives det samlede videre med det samme, så linjerne beholder deres rækkefølge.
      let held = [], size = 0, timer = null;
      const give = () => {
        clearTimeout(timer); timer = null; if (!size) return;
        const piece = Buffer.concat(held); held = []; size = 0; if (!buffer.push(piece) && !room()) pipe.pause();
      };
      pipe.on('data', piece => {
        if (command.give !== give) { command.give?.(); command.give = give; }
        command.bytes += piece.length; held.push(piece); size += piece.length; if (size >= large) give(); else timer ??= setTimeout(give, step);
      });
      pipe.on('end', () => { give(); buffer.push(null); }); pipe.on('error', error => buffer.destroy(error));
      buffer.on('close', () => pipe.destroy()); buffer.on('error', () => {});
      child.once('exit', () => { command.ended = true; pipe.resume(); });
      Object.defineProperty(child, name, { value: buffer, configurable: true });
      return buffer;
    });
    const done = buffer => (buffer.readableEnded || buffer.destroyed) && !buffer.listenerCount('readable');
    const emit = child.emit;
    child.emit = function (name, ...rest) {
      if (name !== 'close') return emit.call(this, name, ...rest);
      // Når læseren har sluppet begge mellemlagre, mangler OpenCode kun at gemme det sidste stykke. Over 50 KB skriver den også en
      // fil, og det tog op til 37 ms på en travl Mac. Der tælles i omgange og ikke i tid, så en travl motor også når det.
      // Slipper læseren dem ikke, gives der op efter ét sekund. Der skal også være gået 40 omgange: Har motoren stået stille, fx
      // fordi Mac'en sov, er sekundet gået, før læseren har fået en eneste.
      const from = performance.now(); let turns = 0, rounds = 0;
      const wait = () => {
        const read = buffers.every(done); turns++; rounds = read ? rounds + 1 : 0;
        const enough = read ? rounds >= (command.bytes > large ? calmLarge : calm) : turns > calmLarge && performance.now() - from >= longest;
        if (!enough && !command.stopped) return void setTimeout(wait, step);
        running.delete(child.pid); emit.call(this, name, ...rest);
      };
      wait();
      return true;
    };
    return child;
  };
}

function pluginSource() {
  return `import childProcess from 'node:child_process';
import { Readable } from 'node:stream';
// Genereret af Aura (desktop/core/engine-output.cjs). Venter med at melde en kommando lukket, til dens output er læst.
const installed = Symbol.for('aura.engine.output');
if (!globalThis[installed]) { globalThis[installed] = true; (${guardOutput.toString()})(childProcess, globalThis.process, Readable); }
export const AuraEngineOutput = async () => ({});
`;
}
async function writePlugin(directory) {
  const pluginPath = path.join(directory, 'engine-output.mjs');
  await fs.writeFile(pluginPath, pluginSource(), { mode: 0o600 });
  return { pluginURL: pathToFileURL(pluginPath).href };
}

module.exports = { guardOutput, pluginSource, writePlugin };
