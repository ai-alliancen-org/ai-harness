const { spawn, execFile } = require('node:child_process');
const { promisify, isDeepStrictEqual } = require('node:util');
const { RULES, createPathClassifier, classify, isProtected, toOpenCodeGlobs, toOpenCodeAliasGlobs } = require('./protected-paths.cjs');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { randomBytes } = require('node:crypto');
const { pathToFileURL } = require('node:url');
const run = promisify(execFile);
const { EngineEvents } = require('./engine-events.cjs');
const engineSecrets = require('./engine-secrets.cjs');
const engineOutput = require('./engine-output.cjs');
const { setTimeout: delay } = require('node:timers/promises');
// Skal svare til opencode i runtime-lock.json. En unit-test holder de to ens, så motoren ikke afvises af sin egen version.
const VERSION = '1.19.6';

// Første opstart kan være langsom, fordi macOS eller et antivirusprogram kontrollerer motoren, før den må køre.
const VERSION_CHECK_MS = 120000;
const SUMMARIZE_TIMEOUT_MS = 20 * 60 * 1000;
let verified = null;
// Vagtprocessen tager kun en fuld sti eller programnavnet opencode. Et andet programnavn, fx fra HARNESS_OPENCODE_PATH,
// slås op i PATH, så vagtprocessen får den fulde sti.
async function guardedProgram(executable) {
  if (path.isAbsolute(executable) || executable === 'opencode') return executable;
  if (executable.includes(path.sep)) return path.resolve(executable);
  for (const directory of (process.env.PATH || '').split(path.delimiter).filter(entry => path.isAbsolute(entry))) {
    const candidate = path.join(directory, executable);
    try { await fs.access(candidate, require('node:fs').constants.X_OK); return candidate; } catch { /* Prøv næste mappe. */ }
  }
  throw new Error('AI-motoren blev ikke fundet: ' + executable);
}
async function findExecutable({ bundled = require('./runtime.cjs').get(), timeout = VERSION_CHECK_MS, signal } = {}) {
  const binary = process.platform === 'win32' ? 'opencode.exe' : 'opencode';
  // Under udvikling bruges den version, `npm run runtime:prepare` har hentet og kontrolleret, før en eventuel egen installation.
  const prepared = path.join(__dirname, '..', '.runtime', `${process.platform}-${process.arch}`, 'opencode', 'bin', binary);
  const candidates = bundled ? [bundled.opencode] : [process.env.HARNESS_OPENCODE_PATH, prepared, path.join(os.homedir(), '.opencode', 'bin', binary), 'opencode'].filter(Boolean);
  let slow = false;
  for (const file of candidates) {
    signal?.throwIfAborted();
    if (file === verified) return file;
    try { const result = await run(file, ['--version'], { timeout, windowsHide: true, signal }); signal?.throwIfAborted(); if (result.stdout.trim() === VERSION) return (verified = file); }
    catch (error) { signal?.throwIfAborted(); if (error.killed) slow = true; /* Prøv næste eksplicitte installationsplacering. */ }
  }
  // Den pakkede app har sin egen motor. Brugeren skal have en forklaring, de kan handle på, ikke en udviklerkommando.
  if (bundled) throw new Error(slow
    ? 'Aura kunne ikke starte sin AI-motor i tide. Computeren kan være travl, eller et antivirusprogram kan være ved at kontrollere programmet. Vent lidt, og prøv igen.'
    : 'Aura kan ikke starte sin AI-motor. Installer appen igen fra det link, du fik.');
  throw new Error(`OpenCode ${VERSION} blev ikke fundet. Kør npm run runtime:prepare, eller angiv HARNESS_OPENCODE_PATH ved start. Din eksisterende installation ændres ikke.`);
}
const SKILL_NAME = /^harness-[a-z0-9]+(-[a-z0-9]+)*$/;
const SKILL_FILE = /^(SKILL\.md|references\/[a-z0-9-]+\.md)$/;
// OpenCode sammenligner fil- og læsetilladelser med stien i forhold til projektets Git-rod, eller til computerens rod uden Git.
// En mappe spærres derfor både som "mappe/…" og "…/mappe/…"; en fuld sti ville aldrig blive ramt. Sidste regel, der passer, gælder.
// Aktive skills ligger i motorens egen konfigurationsmappe uden for projektet. Mappens navn er projektets nøgle, så mønsteret kun rammer den.
// Kommandobeskyttelsens indstillinger spærres med hele deres egen sti. Et mappenavn alene ('policy') ramte ellers enhver
// projektsti som public/policy/privatliv.html. OpenCode kan vise stien relativt, så den fulde sti står både med og uden foranstillet skråstreg.
const trustedPolicyPatterns = sandbox => {
  const dir = path.dirname(sandbox.policyPath).replace(/\\/g, '/').replace(/\/+$/, '');
  return [`*${dir}/*`, ...(dir.startsWith('/') ? [`${dir.slice(1)}/*`] : [])];
};
const skillPattern = directory => `*/${path.basename(directory)}/config/skills/*`;
function permissions(root, references, mode = 'free', skills = null) {
  // Rækkefølge: navne-alias først, så undtagelsen for stier uden for projektet ("../*"), og til sidst de egentlige nægtelser.
  // Ellers afviser mønstret "*./*" en godkendt læsning eller skrivning uden for et Git-projekt.
  const alias = new Set(toOpenCodeAliasGlobs()), all = toOpenCodeGlobs();
  const denyOnly = list => Object.fromEntries(list.map(pattern => [pattern, 'deny']));
  const withOutside = (base, middle = {}) => ({ ...denyOnly(all.filter(pattern => alias.has(pattern))), '../*': base, ...middle, ...denyOnly(all.filter(pattern => !alias.has(pattern))) });
  const denials = withOutside('ask');
  // Motorens egne data spærres for read og external_directory. Sidste passende regel gælder: reglerne står efter "../*" (ellers gør
  // den en læsning uden for projektet tilladt igen) og før navnebeskyttelsen. Undtagelserne (valgte skills og tool-output, som OpenCode
  // selv beder modellen læse) står efter nægtelsen. Mønstrene har en stjerne og en sti uden foranstillet skråstreg som i trustedPolicyPatterns.
  const engineRules = {}, externalRules = {};
  if (skills?.directory) {
    const normal = value => value.replace(/\\/g, '/').replace(/\/+$/, '');
    const engineDir = normal(skills.directory), parent = path.dirname(engineDir), closed = path.basename(parent) === 'runtime' ? path.dirname(parent) : engineDir;
    const forms = base => [`*${base}/*`, ...(base.startsWith('/') ? [`${base.slice(1)}/*`] : [])];
    for (const pattern of forms(closed)) engineRules[pattern] = externalRules[pattern] = 'deny';
    // En samtalekopi ligger i appens mappe og er stadig projektet: læsning som før, og mappeadgang spørger som før.
    const workspace = normal(root);
    if (workspace.startsWith(closed + '/')) for (const pattern of forms(workspace)) { engineRules[pattern] = 'allow'; externalRules[pattern] = 'ask'; }
    for (const pattern of [...forms(`${engineDir}/data/opencode/tool-output`), ...forms(`${engineDir}/config/skills`)]) engineRules[pattern] = externalRules[pattern] = 'allow';
  }
  const read = { '*': 'allow', ...withOutside('allow', engineRules) };
  // Udvalgte referencer kan åbnes, men kan aldrig frigive nøgler eller private metadata.
  for (const file of references) if (!isProtected(file, { references: false })) for (const pattern of [file, `*/${file}`]) read[pattern] = 'allow';
  const external = { '*': 'ask', ...externalRules };
  let skill = 'deny';
  if (skills?.names.length) {
    const pattern = skillPattern(skills.directory);
    read[pattern] = 'allow'; external[pattern] = 'allow';
    // Kun de skills, brugerens funktioner har slået til, kan hentes. OpenCodes egne skills er skjult.
    skill = { '*': 'deny', ...Object.fromEntries(skills.names.map(name => [name, 'allow'])) };
  }
  // doom_loop står eksplicit til 'ask' her: ellers rammer '*': 'deny' gentagelsesvagten, og opgaven stopper uden et svar. Aura svarer selv (chat-session.cjs).
  if (['chat', 'plan'].includes(mode)) return { '*': 'deny', read, glob: 'allow', list: 'allow', grep: 'ask', webfetch: 'ask', doom_loop: 'ask', external_directory: external, skill, question: 'allow' };
  const edit = { '*': 'ask', ...denials };
  if (skills?.names.length) edit[skillPattern(skills.directory)] = 'deny';
  return { '*': 'ask', read, glob: 'allow', grep: 'ask', list: 'allow', edit, bash: 'ask', external_directory: external, webfetch: 'ask', websearch: 'deny', task: 'deny', skill, lsp: 'deny', question: 'deny', todowrite: 'allow', todoread: 'allow' };
}
// Motorens skillmappe skrives forfra ved hver start, så en fravalgt skill eller en gammel tilpasning ikke bliver liggende.
async function writeSkills(directory, skills) {
  const root = path.join(directory, 'config', 'skills');
  await fs.rm(root, { recursive: true, force: true });
  for (const skill of skills) {
    if (!SKILL_NAME.test(skill.name) || !skill.files.some(file => file.path === 'SKILL.md')) throw new Error(`Skillen ${skill.name} er ugyldig.`);
    for (const file of skill.files) {
      if (!SKILL_FILE.test(file.path) || typeof file.content !== 'string') throw new Error(`Skillen ${skill.name} indeholder en ugyldig fil.`);
      const target = path.join(root, skill.name, file.path);
      await fs.mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
      const references = skill.files.filter(item => item.path.startsWith('references/'));
      const content = file.path === 'SKILL.md' && references.length
        ? file.content + '\n\n## Referencefiler i denne kørsel\n\nLæs referencer med read-værktøjet og disse præcise filstier. De er en del af denne skill, ikke projektets private references-mappe.\n' + references.map(item => `- ${JSON.stringify(path.join(root, skill.name, item.path))}`).join('\n') + '\n'
        : file.content;
      await fs.writeFile(target, content, { mode: 0o600 });
    }
  }
}
// Én motor kan tjene alle arbejdsmåder: den skrivebeskyttede agent (plan) bruges til Samtale og Planlæg, den skrivbare (build) til Byg, og
// agenten vælges for hver besked. Uden en skrivbar tilladelse er motoren som før skrivebeskyttet.
function engineConfig(provider, model, permission, buildPermission = null) {
  return { $schema: 'https://opencode.ai/config.json', model: `harness/${model.id}`, small_model: `harness/${model.id}`, enabled_providers: ['harness'], provider: { harness: provider }, permission, agent: { plan: { permission }, laes: { mode: 'primary', description: 'Skrivebeskyttet: læser og svarer, men ændrer ikke noget.', permission }, ...(buildPermission ? { build: { permission: buildPermission } } : {}) }, share: 'disabled', autoupdate: false, snapshot: false, plugin: [], mcp: {}, lsp: false, formatter: false };
}
// Motorens startmiljø uden hemmeligheder. Adgangskoden og gatewaynøglen kommer ad en anden vej (engine-secrets.cjs).
function isolatedEnv(directory, config, { commandIsolation = false, tempRoot = null } = {}) {
  const env = {};
  for (const key of ['PATH', 'HOME', 'USERPROFILE', 'SystemRoot', 'WINDIR', 'COMSPEC', 'PATHEXT', 'TEMP', 'TMP', 'TMPDIR', 'LANG']) if (process.env[key]) env[key] = process.env[key];
  // Selve motorprocessen (Bun udpakker et bibliotek på 4,8 MB ved hver start) har sin egen temp-mappe i appdata, aldrig i
  // projektet. AI'ens kommandoer får .aura/tmp gennem pluginets shell.env.
  env.TEMP = env.TMP = env.TMPDIR = path.join(directory, 'tmp');
  for (const [key, sub] of Object.entries({ XDG_CONFIG_HOME: 'config', XDG_DATA_HOME: 'data', XDG_CACHE_HOME: 'cache', XDG_STATE_HOME: 'state' })) env[key] = path.join(directory, sub);
  // OpenCode søger altid også i HOME/.opencode, selv med projektkonfiguration slået fra.
  // Motorens plugins, pakker og hjælpeprocesser må kun bruge Auras egne mapper.
  env.HOME = path.join(directory, 'home'); env.USERPROFILE = env.HOME;
  Object.assign(env, { OPENCODE_CONFIG_CONTENT: JSON.stringify(config), OPENCODE_CONFIG_DIR: path.join(directory, 'config'), OPENCODE_SERVER_USERNAME: 'harness', OPENCODE_CLIENT: 'harness' });
  if (process.platform !== 'win32' && commandIsolation) env.SHELL = '/bin/bash';
  for (const flag of ['DISABLE_PROJECT_CONFIG', 'DISABLE_DEFAULT_PLUGINS', 'DISABLE_EXTERNAL_SKILLS', 'DISABLE_CLAUDE_CODE', 'DISABLE_AUTOUPDATE', 'DISABLE_MODELS_FETCH', 'DISABLE_LSP_DOWNLOAD', 'DISABLE_SHARE', 'DISABLE_EMBEDDED_WEB_UI']) env[`OPENCODE_${flag}`] = 'true';
  // OpenCode tilbyder kun spørgeværktøjet til sine egne klienter. Aura viser spørgsmålene selv, ét ad gangen med klikbare svar.
  env.OPENCODE_ENABLE_QUESTION_TOOL = 'true';
  // OpenCode 1.x sender højst 32.000 tokens pr. svar, uanset modellen. En tænkende model kunne bruge hele loftet på at
  // tænke og stoppe uden svar. Loftet hæves til Auras højeste, så modellens egen grænse i opsætningen bestemmer.
  env.OPENCODE_EXPERIMENTAL_OUTPUT_TOKEN_MAX = String(require('./connections.cjs').OUTPUT_CEILING);
  return require('./runtime.cjs').gitEnvironment(env);
}
// Plugin-SDK'et findes, som Node selv finder en pakke fra denne fil: i desktop/node_modules under udvikling og i appen (app.asar.unpacked),
// og i en npm-installeret CLI-pakke i den node_modules, npm har lagt det i (typisk over pakken). require.resolve kan ikke bruges, fordi
// SDK'ets exports kun har import-betingelser. Kun mapperne over denne fil gennemsøges, ikke NODE_PATH eller globale mapper.
async function pluginModules() {
  for (const folder of module.paths) {
    const candidate = folder.replace(/app\.asar([/\\])/, 'app.asar.unpacked$1');
    if (await fs.access(path.join(candidate, '@opencode-ai', 'plugin', 'package.json')).then(() => true, () => false)) return candidate;
  }
  throw new Error('Plugin-understøttelsen til Auras AI-motor mangler. Installer Aura igen.');
}
async function pluginRuntimeFiles() {
  const seen = new Set(), modules = await pluginModules();
  async function visit(folder) {
    folder = await fs.realpath(folder); if (seen.has(folder)) return; seen.add(folder);
    const manifest = JSON.parse(await fs.readFile(path.join(folder, 'package.json'), 'utf8'));
    for (const name of Object.keys(manifest.dependencies || {})) {
      let base = folder, target;
      while (true) {
        target = path.join(base, 'node_modules', name);
        if (await fs.access(path.join(target, 'package.json')).then(() => true, () => false)) break;
        const parent = path.dirname(base); if (parent === base) throw new Error('En låst plugin-afhængighed mangler: ' + name); base = parent;
      }
      await visit(target);
    }
  }
  await visit(path.join(modules, '@opencode-ai', 'plugin'));
  return [...seen];
}
async function pluginRuntimePatterns() {
  const files = await pluginRuntimeFiles(), patterns = new Set();
  for (const folder of files) {
    const { name } = JSON.parse(await fs.readFile(path.join(folder, 'package.json'), 'utf8'));
    // electron-builder kan flytte en nested afhængighed til node_modules-roden.
    // Den eksterne motor kan ikke falde tilbage til en kopi inde i app.asar.
    patterns.add(path.relative(path.join(__dirname, '..'), folder).split(path.sep).join('/') + '/**/*');
    patterns.add(`node_modules/${name}/**/*`);
    patterns.add(`node_modules/**/node_modules/${name}/**/*`);
  }
  return [...patterns];
}
async function writePluginRuntime(directory) {
  const modules = await fs.realpath(await pluginModules());
  const sdk = JSON.parse(await fs.readFile(path.join(modules, '@opencode-ai', 'plugin', 'package.json'), 'utf8'));
  if (sdk.version !== VERSION) throw new Error('Plugin-understøttelsen matcher ikke Auras AI-motor. Installer appen igen.');
  // OpenCode venter på npm-installation før enhver lokal plugin. Den låste SDK følger med appen;
  // et lokalt modul-link og en tilhørende lockfil gør denne opstart uafhængig af nettet.
  for (const folder of [path.join(directory, 'config'), path.join(directory, 'config', 'opencode')]) {
    await fs.mkdir(folder, { recursive: true, mode: 0o700 });
    const target = path.join(folder, 'node_modules');
    const previous = await fs.lstat(target).catch(error => { if (error.code !== 'ENOENT') throw error; return null; });
    if (previous && await fs.realpath(target).catch(() => null) !== modules) await fs.rm(target, { recursive: true, force: true });
    if (!previous || await fs.realpath(target).catch(() => null) !== modules) await fs.symlink(modules, target, process.platform === 'win32' ? 'junction' : 'dir');
    const dependencies = { '@opencode-ai/plugin': VERSION };
    for (const name of ['package.json', 'package-lock.json']) await fs.readFile(path.join(folder, name), 'utf8').catch(error => { if (error.code !== 'ENOENT') throw error; });
    await fs.writeFile(path.join(folder, 'package.json'), JSON.stringify({ name: 'aura-agent-plugins', private: true, dependencies }), { mode: 0o600 });
    await fs.writeFile(path.join(folder, 'package-lock.json'), JSON.stringify({ name: 'aura-agent-plugins', lockfileVersion: 3, packages: { '': { dependencies }, 'node_modules/@opencode-ai/plugin': { version: VERSION } } }), { mode: 0o600 });
  }
}
// Funktionen indlejres i en lokal plugin, så kontrollen sker før OpenCodes read.
// Den bruger kun Nodes indbyggede moduler og virker også uden kommandosandbox.
function createReadGuard({ fs, path, root, references = [], selectedFiles = [], classifyPath = classify, engineRoot = null, storeRoot = null }) {
  const selected = new Set([...references.map(file => path.resolve(root, file)), ...selectedFiles]);
  // Motorens egne data (opencode.db med -wal og -shm, andre projekters runtime og appens store.json) er ikke projektets filer. De spærres, undtagen
  // projektmappen selv (en samtalekopi ligger i appens mappe), de valgte skills og data/opencode/tool-output, som OpenCode selv beder modellen læse.
  const inside = (base, target) => { const rel = path.relative(base, target); return rel === '' || (rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel)); };
  const closed = [engineRoot, storeRoot].filter(value => typeof value === 'string' && value);
  const open = engineRoot ? [path.join(engineRoot, 'config', 'skills'), path.join(engineRoot, 'data', 'opencode', 'tool-output')] : [];
  const engineData = file => !inside(root, file) && closed.some(base => inside(base, file)) && !open.some(base => inside(base, file));
  const protectedFile = file => {
    // Kun stien inde i projektet tæller: mapperne over projektet (fx "secrets-app") gør ikke projektets filer beskyttede.
    const rel = path.relative(root, file);
    const result = classifyPath(rel && rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel) ? rel : file);
    if (result.invalid || result.credentials || result.metadata) throw new Error('Aura beskytter denne fil.');
    return result.references;
  };
  return async (input, output) => {
    if (input.tool !== 'read') return;
    const file = output.args?.filePath;
    if (typeof file !== 'string' || !file || /[\0\r\n]/.test(file)) throw new Error('Aura beskytter denne fil: stien kan ikke læses sikkert.');
    const requested = path.resolve(root, file);
    if (engineData(requested)) throw new Error('Aura beskytter denne fil.');
    // En valgt reference må kun åbne præcis den valgte fil, ikke et nyt linkmål.
    if (protectedFile(requested) && !selected.has(requested)) throw new Error('Aura beskytter denne fil.');
    const actual = await fs.realpath(requested);
    if (engineData(actual)) throw new Error('Aura beskytter denne fil.');
    if ((protectedFile(requested) || protectedFile(actual)) && !selected.has(actual)) throw new Error('Aura beskytter denne fil.');
    // OpenCodes egen eksterne-mappekontrol og læsetilladelse ser det faktiske mål.
    output.args.filePath = actual;
  };
}
// Skrivevagten nægter kun ved positivt bevis for en sti uden for projektet, eller når en kæde af links ikke kan følges. Som plugin giver afvisningen en almindelig
// værktøjsfejl, ikke et godkendelseskort, og den lukker ikke andre ventende kort (beslutning for beta 2).
function createWriteGuard({ fs, path, root }) {
  const inside = (base, target) => { const rel = path.relative(base, target); return rel === '' || (rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel)); };
  // En sti, der ikke findes endnu, afgøres af den nærmeste mappe over den, som findes. Et hængende link (fx projekt/ny.txt -> /uden/for/ny.txt)
  // følges til sit mål, fordi skrivningen lander dér. En løkke af links eller en for lang kæde kan ikke afgøres og giver null.
  const real = async (file, depth = 0) => {
    if (depth > 40) return null;
    let current = file; const rest = [];
    for (;;) {
      try { return path.join(await fs.realpath(current), ...rest.reverse()); }
      catch {
        const link = await fs.readlink(current).catch(() => null);
        if (link !== null) return real(path.join(path.resolve(path.dirname(current), link), ...rest.reverse()), depth + 1);
        const parent = path.dirname(current); if (parent === current) return file; rest.push(path.basename(current)); current = parent;
      }
    }
  };
  const refuse = () => { throw new Error('Skriv ikke uden for projektmappen. Brug mappen .aura/tmp til midlertidige filer, og læg alt andet i projektet.'); };
  // Den faktiske sti afgør: et link i projektet, der peger ud, nægtes, mens en sti gennem et link til projektet (fx /var/… for
  // /private/var/… på macOS) går igennem, fordi skrivningen lander i projektet.
  const check = async file => {
    if (typeof file !== 'string' || !file || /[\0\r\n]/.test(file)) return;
    const actual = await real(path.resolve(root, file));
    if (actual === null || !inside(root, actual)) refuse();
  };
  return async (input, output) => {
    if (input.tool === 'write' || input.tool === 'edit') return check(output.args?.filePath);
    if (input.tool === 'apply_patch') {
      for (const line of String(output.args?.patchText || '').split('\n')) {
        const match = /^\*\*\* (?:Add File|Update File|Delete File|Move to):\s*(.+?)\s*$/.exec(line);
        if (match) await check(match[1]);
      }
    }
  };
}
// Søgning (grep) i projektet må kun ske uden kort, hvis resultatet beviseligt ikke indeholder beskyttede filer. OpenCode spørger, før
// stien er kendt, og søger også i skjulte filer som .env. Vagten fjerner derfor hele blokke for beskyttede filer (også via links)
// fra resultatet, før modellen ser det, og regner antallet om. Ukendte linjer i resultatet gør, at alt skjules (fail closed).
// Den indlejres i pluginet som createReadGuard og bruger kun de indbyggede moduler.
function createGrepGuard({ fs, path, root, classifyPath = classify, engineRoot = null, storeRoot = null }) {
  const refusal = 'Aura skjuler søgeresultater, som ikke kan kontrolleres for beskyttede filer.';
  const inside = (base, target) => { const rel = path.relative(base, target); return rel === '' || (rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel)); };
  const rooted = file => { const rel = path.relative(root, file); return rel && rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel) ? rel : file; };
  const hidden = file => { const result = classifyPath(rooted(file)); return result.invalid || result.credentials || result.metadata || result.references; };
  const protectedTarget = async file => {
    if (hidden(file)) return true;
    try { return hidden(await fs.realpath(file)); } catch { return true; }
  };
  // Motorens egne data skjules som i createReadGuard, også i en godkendt søgning uden for projektet. Projektmappen (en samtalekopi ligger i
  // appens mappe), de valgte skills og tool-output, som OpenCode selv beder modellen søge i, er undtaget.
  const closed = [engineRoot, storeRoot].filter(value => typeof value === 'string' && value);
  const open = engineRoot ? [path.join(engineRoot, 'config', 'skills'), path.join(engineRoot, 'data', 'opencode', 'tool-output')] : [];
  const engineData = file => !inside(root, file) && closed.some(base => inside(base, file)) && !open.some(base => inside(base, file));
  // Søgningens eget mål afgør, hvad der må vises. En søgning i projektet (også uden sti) kan ske uden kort, så alt uden for projektet
  // skjules, fx gennem et link. Ligger målet uden for projektet, har brugeren godkendt netop det mål på et kort: OpenCode spørger altid,
  // og «Godkend alt» dækker ikke søgning. Så vises resultaterne inde i målet. Kendes målet ikke, gælder projektets grænse (fail closed).
  const scope = async requested => {
    if (typeof requested !== 'string' || !requested || /[\0\r\n]/.test(requested)) return root;
    try { const real = await fs.realpath(path.resolve(root, requested)); return inside(root, real) ? root : real; } catch { return root; }
  };
  // Målet afgøres i tool.execute.before, før OpenCode spørger og før søgningen kører, og gemmes pr. kald. tool.execute.after bruger det
  // gemte mål og ikke stien, som den ser ud efter søgningen: skiftes en mappe i projektet til et link ud af projektet, efter at søgningen
  // er godkendt uden kort, viser resultatet stadig kun projektet. Uden et gemt mål gælder projektets grænse.
  const scopes = new Map(), call = input => `${input?.sessionID}\0${input?.callID}`;
  const visible = async (file, base) => {
    if (await protectedTarget(file)) return false;
    try { const real = await fs.realpath(file); return inside(base, real) && !engineData(real); } catch { return false; }
  };
  const before = async (input, output) => {
    if (input.tool !== 'grep') return;
    const requested = output.args?.path;
    if (requested !== undefined && requested !== null && requested !== '' && (typeof requested !== 'string' || /[\0\r\n]/.test(requested) || await protectedTarget(path.resolve(root, requested)))) throw new Error('Aura beskytter denne fil.');
    if (typeof input.callID !== 'string' || !input.callID) return;
    scopes.set(call(input), await scope(requested));
    // Et kald, der aldrig når tool.execute.after (fx en fejl i søgningen), må ikke hobe sig op.
    if (scopes.size > 100) scopes.delete(scopes.keys().next().value);
  };
  const after = async (input, output) => {
    if (input.tool !== 'grep') return;
    const base = scopes.get(call(input)) || root; scopes.delete(call(input));
    const text = output?.output;
    if (typeof text !== 'string') { output.output = refusal; return; }
    if (text.trim() === 'No files found') return;
    const lines = text.split('\n'), kept = [];
    let header = false, hide = false, matches = 0, suffix = '';
    for (const line of lines) {
      if (!header) { const found = /^Found \d+ matches( \(more matches available\))?$/.exec(line); if (!found) { output.output = refusal; return; } suffix = found[1] || ''; header = true; continue; }
      if (line === '') { if (!hide) kept.push(line); continue; }
      if (line.startsWith('  Line ')) { if (!hide) { kept.push(line); matches++; } continue; }
      if (line.endsWith(':') && path.isAbsolute(line.slice(0, -1))) { hide = !(await visible(line.slice(0, -1), base)); if (!hide) kept.push(line); continue; }
      if (/^\(Results truncated\.[^\n]*\)$/.test(line)) { kept.push(line); continue; }
      output.output = refusal; return;
    }
    output.output = matches ? [`Found ${matches} matches${suffix}`, ...kept].join('\n') : 'No files found';
  };
  return { before, after };
}
async function writeReadGuard(directory, root, references, skills = [], { tempRoot = null } = {}) {
  root = await fs.realpath(root);
  // Motorens mappe ligger i <appens mappe>/runtime/<nøgle>. Er det tilfældet, spærres hele appens mappe (store.json og de andre projekters runtime).
  const engineRoot = await fs.realpath(directory), parent = path.dirname(engineRoot), storeRoot = path.basename(parent) === 'runtime' ? path.dirname(parent) : null;
  const pluginPath = path.join(directory, 'read-guard.mjs'), readyPath = path.join(directory, 'read-guard-ready.json'), token = randomBytes(32).toString('hex');
  const selectedFiles = skills.flatMap(skill => skill.files.map(file => path.join(directory, 'config', 'skills', skill.name, file.path)));
  await fs.rm(readyPath, { force: true });
  const source = `import fs from 'node:fs/promises';\nimport path from 'node:path';\nconst classify = (${createPathClassifier.toString()})(${JSON.stringify(RULES)});\nconst guard = (${createReadGuard.toString()})({ fs, path, root: ${JSON.stringify(root)}, references: ${JSON.stringify(references)}, selectedFiles: ${JSON.stringify(selectedFiles)}, classifyPath: classify, engineRoot: ${JSON.stringify(engineRoot)}, storeRoot: ${JSON.stringify(storeRoot)} });\nconst grepGuard = (${createGrepGuard.toString()})({ fs, path, root: ${JSON.stringify(root)}, classifyPath: classify, engineRoot: ${JSON.stringify(engineRoot)}, storeRoot: ${JSON.stringify(storeRoot)} });\nconst writeGuard = (${createWriteGuard.toString()})({ fs, path, root: ${JSON.stringify(root)} });\nconst tempRoot = ${JSON.stringify(tempRoot)};\nexport const AuraReadProtection = async () => {\n await fs.writeFile(${JSON.stringify(readyPath)}, ${JSON.stringify(JSON.stringify({ token }))}, { mode: 0o600 });\n return {\n 'shell.env': async (_input, output) => {\n  // AI'ens kommandoer arver ikke motorens opsætning, adgangskode, gatewaynøgle eller forhåndsvisningens nøgle, heller ikke en kommando,\n  // der kører uden sandkasse. Miljøet lægges oven på motorens eget, så værdierne tømmes. Nøglepluginet har allerede slettet de tre\n  // nøgler fra motorens miljø (engine-secrets.cjs); tømningen her er en ekstra sikring.\n  output.env = { ...output.env, OPENCODE_CONFIG_CONTENT: '', OPENCODE_SERVER_PASSWORD: '', OPENCODE_SERVER_USERNAME: '', AURA_GATEWAY_TOKEN: '', AURA_PREVIEW_TOKEN: '' };\n  // AI'ens kommandoer bruger projektets .aura/tmp. Sandkassens plugin kommer efter og overskriver miljøet helt.\n  if (tempRoot && !output.env.TMPDIR) output.env = { ...output.env, TMPDIR: tempRoot, TMP: tempRoot, TEMP: tempRoot, NODE_DISABLE_COMPILE_CACHE: '1' };\n },\n 'tool.execute.before': async (input, output) => { await guard(input, output); await writeGuard(input, output); await grepGuard.before(input, output); },\n  'tool.execute.after': async (input, output) => { await grepGuard.after(input, output); }\n };\n};\n`;
  await fs.writeFile(pluginPath, source, { mode: 0o600 });
  return { pluginURL: pathToFileURL(pluginPath).href, readyPath, token };
}
const ownsMessage = (info, promptID) => Boolean(info?.id) && (info.id === promptID || info.parentID === promptID || info.id > promptID);
// Motoren plejer at starte på få sekunder. Under belastning er der målt 21 til 30 sekunder. Grænsen er uændret, men en langsom
// start forklares i almindeligt dansk i stedet for at sige, at installationen skal kontrolleres.
const START_TIMEOUT_MS = 30000, SLOW_START_MS = 10000;
const SLOW_START_TEXT = 'AI-motoren brugte længere tid end normalt på at starte. Computeren kan være travl, eller et antivirusprogram kan være ved at kontrollere programmet. Vent lidt, og prøv igen.';
class OpenCodeEngine {
  // resume: en tidligere OpenCode-session for samme samtale. Findes den ikke længere, oprettes en ny.
  constructor({ root, directory, provider, model, references = [], mode = 'free', skills = [], resume = null, sandbox = null, detached = false, recovery = {}, tempRoot = null, preview = null, startTimeout = START_TIMEOUT_MS, slowStartMs = SLOW_START_MS, requireHiddenSecrets = process.platform === 'darwin', onEvent = () => {} }) { Object.assign(this, { startTimeout, slowStartMs, requireHiddenSecrets, tempRoot, preview, root, directory, provider, model, references, mode, skills, resume, sandbox, detached, recovery, onEvent }); this.promptEpoch = 0; this.closedPermissions = new Set(); this.closedQuestions = new Set(); this.pendingQuestions = new Map(); this.pending = new Map(); this.active = false; this.resumed = false; }
  async request(url, method = 'GET', body, signal) {
    const requestSignal = signal || AbortSignal.timeout(15000);
    const response = await fetch(`${this.url}${url}`, { method, headers: { authorization: this.auth, 'content-type': 'application/json', 'x-opencode-directory': encodeURIComponent(this.root) }, body: body === undefined ? undefined : JSON.stringify(body), signal: this.startup ? AbortSignal.any([this.startup.signal, requestSignal]) : requestSignal, redirect: 'error' });
    if (!response.ok) throw Object.assign(new Error(`Agentmotoren afviste handlingen (HTTP ${response.status}).`), { status: response.status });
    if (response.status === 204) return null;
    return response.json();
  }
  // Fortsætter samtalens tidligere OpenCode-session, hvis motoren stadig kender den; ellers oprettes en ny.
  async openSession() {
    this.resumed = false;
    if (typeof this.resume === 'string' && /^[A-Za-z0-9_-]{1,100}$/.test(this.resume)) {
      try { const session = await this.request(`/session/${this.resume}`); if (session?.id === this.resume) { this.session = session; this.resumed = true; } } catch { /* Sessionen findes ikke længere. */ }
    }
    this.startup?.signal.throwIfAborted();
    if (!this.resumed) this.session = await this.request('/session', 'POST', { title: 'Aura' });
    return this.session;
  }
  async start() {
    if (this.startup) throw new Error('Agentmotoren er allerede ved at starte.');
    const startup = this.startup = new AbortController();
    try { return await this.startProcess(startup.signal); }
    finally { if (this.startup === startup) this.startup = null; }
  }
  async startProcess(signal) {
    await this.closing;
    signal.throwIfAborted();
    const executable = await findExecutable({ signal });
    signal.throwIfAborted();
    await fs.mkdir(this.directory, { recursive: true, mode: 0o700 });
    this.directory = await fs.realpath(this.directory);
    await fs.mkdir(path.join(this.directory, 'home'), { recursive: true, mode: 0o700 });
    // Motorens egen temp-mappe ryddes ved start, så udpakkede biblioteker fra tidligere starter ikke hober sig op.
    await fs.rm(path.join(this.directory, 'tmp'), { recursive: true, force: true }); await fs.mkdir(path.join(this.directory, 'tmp'), { recursive: true, mode: 0o700 });
    await writeSkills(this.directory, this.skills);
    signal.throwIfAborted();
    await writePluginRuntime(this.directory);
    signal.throwIfAborted();
    const readGuard = await writeReadGuard(this.directory, this.root, this.references, this.skills, { tempRoot: this.tempRoot });
    signal.throwIfAborted();
    const secretsPlugin = await engineSecrets.writePlugin(this.directory);
    signal.throwIfAborted();
    // Uden pluginet kan AI'en miste slutningen af en kommandos output (engine-output.cjs). Windows er ikke målt og får det ikke.
    const outputPlugin = process.platform === 'win32' ? null : await engineOutput.writePlugin(this.directory);
    signal.throwIfAborted();
    const password = randomBytes(32).toString('hex');
    this.auth = `Basic ${Buffer.from(`harness:${password}`).toString('base64')}`;
    const skillSet = { directory: this.directory, names: this.skills.map(skill => skill.name) };
    const permission = permissions(this.root, this.references, 'plan', skillSet), buildPermission = permissions(this.root, this.references, 'build', skillSet);
    if (this.sandbox) {
      for (const set of [permission, buildPermission]) for (const trustedPattern of trustedPolicyPatterns(this.sandbox)) {
        set.read[trustedPattern] = 'deny';
        if (typeof set.edit === 'object') set.edit[trustedPattern] = 'deny';
        set.external_directory[trustedPattern] = 'deny';
      }
    }
    this.config = engineConfig(this.provider, this.model, permission, buildPermission);
    // Værktøjet aura_preview lader AI'en starte forhåndsvisningen gennem Aura. Kun i arbejdsmåder, hvor der kan bygges.
    // Broens nøgle står ikke i pluginfilen; den kommer med motorens andre hemmeligheder (engine-secrets.cjs).
    let previewURL = null;
    if (this.preview) {
      const file = path.join(this.directory, 'config', 'opencode', 'preview-tool.mjs');
      await fs.writeFile(file, require('./preview-bridge.cjs').pluginSource({ url: this.preview.url, root: this.preview.root }), { mode: 0o600 }); previewURL = pathToFileURL(file).href;
    }
    // Nøglepluginet indlæses først, så motorens hemmeligheder er skjult og slettet fra dens miljø, før noget andet kører.
    this.config.plugin = [secretsPlugin.pluginURL, readGuard.pluginURL, ...(outputPlugin ? [outputPlugin.pluginURL] : []), ...(previewURL ? [previewURL] : []), ...(this.sandbox ? [this.sandbox.pluginURL] : [])];
    if (/\{(?:env|file):/.test(JSON.stringify(this.config))) throw new Error('Konfigurationen indeholder en ikke tilladt variabelhenvisning.');
    // Terminalklienten styrer Stop via API'et; dens Ctrl+C må ikke også ramme motorens procesgruppe.
    const args = ['serve', '--hostname', '127.0.0.1', '--port', '0'], env = isolatedEnv(this.directory, engineSecrets.withoutToken(this.config), { commandIsolation: Boolean(this.sandbox), tempRoot: this.tempRoot });
    const secrets = engineSecrets.secretEnv(password, this.provider?.options?.apiKey, this.preview?.token);
    this.enginePID = null; const startedAt = Date.now(); this.startMs = null; this.slowStart = false;
    signal.throwIfAborted();
    // Windows har ingen vagtproces; dér står hemmelighederne i motorens startmiljø, indtil nøglepluginet sletter dem fra dens kopi.
    if (process.platform === 'win32') this.child = spawn(executable, args, { cwd: this.root, env: { ...env, ...secrets }, detached: this.detached, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    else {
      // På macOS og Linux startes OpenCode gennem en vagtproces, så motoren også stopper, hvis Aura eller CLI'en
      // forsvinder brat. Vagtprocessen kører med appens egen Node eller Electron som Node. Efter forslag i #31.
      const guardian = path.join(__dirname, 'engine-guardian.cjs').replace(/app\.asar([/\\])/, 'app.asar.unpacked$1');
      const node = require('./runtime.cjs').get()?.node || process.execPath;
      // Vagtprocessen har sin egen procesgruppe, så et signal til hele Auras gruppe ikke rammer den og ejeren samtidig.
      // Den opdager ejerens død gennem IPC-forbindelsen.
      const program = await guardedProgram(executable);
      signal.throwIfAborted();
      this.child = spawn(node, [guardian, program, ...args], { cwd: this.root, env: { ...env, ELECTRON_RUN_AS_NODE: '1' }, detached: true, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
      // Hemmelighederne går gennem den private IPC-forbindelse, ikke gennem vagtprocessens miljø, hvor ps kunne se dem.
      // Fejler afsendelsen, er vagtprocessen allerede væk, og dens exit afviser starten.
      try { this.child.send({ type: 'secrets', env: secrets }, () => {}); } catch { /* Se ovenfor. */ }
    }
    // Ingen rå proceslogs sendes til UI; de kan indeholde projektindhold.
    const child = this.child;
    this.ownedChild = child;
    child.on('message', message => { if (this.ownedChild === child && message?.type === 'engine' && Number.isInteger(message.pid)) this.enginePID = message.pid; });
    child.stderr.resume();
    const stopped = () => {
      if (this.child !== child || !this.active) return;
      // Forsvinder vagtprocessen uventet, stoppes motorens procesgruppe her, så den ikke lever videre uden ejer.
      if (this.enginePID) { try { process.kill(-this.enginePID, 'SIGKILL'); } catch { /* Gruppen er allerede væk. */ } }
      this.active = false; this.handleEvent({ type: 'engine.error', message: 'Agentmotoren stoppede. Start opgaven igen for at oprette en ny session.', failure: { kind: 'engine' } });
    };
    child.on('exit', stopped); child.on('error', stopped);
    try {
      this.url = await new Promise((resolve, reject) => {
        const child = this.child;
        let output = '', settled = false;
        const done = (callback, value) => {
          if (settled) return; settled = true; clearTimeout(timer);
          signal.removeEventListener('abort', aborted); child.off('error', failed); child.off('exit', exited); child.stdout.off('data', data);
          callback(value);
        };
        const aborted = () => done(reject, signal.reason);
        const failed = () => done(reject, new Error('Agentmotoren kunne ikke startes.'));
        const exited = () => done(reject, new Error('Agentmotoren afsluttede under opstart.'));
        const data = chunk => { output = (output + chunk.toString()).slice(-8000); const found = output.match(/http:\/\/127\.0\.0\.1:\d+/); if (found) done(resolve, found[0]); };
        const timer = setTimeout(() => done(reject, new Error(SLOW_START_TEXT)), this.startTimeout);
        signal.addEventListener('abort', aborted, { once: true }); child.once('error', failed); child.once('exit', exited); child.stdout.on('data', data);
        if (signal.aborted) aborted();
      });
      signal.throwIfAborted();
      // Starttiden gemmes som et tal, uden stier eller nøgler, så skærmen kan sige det, når motoren var langsom.
      this.startMs = Date.now() - startedAt; this.slowStart = this.startMs >= this.slowStartMs;
      const health = await this.request('/global/health');
      if (health.version !== VERSION) throw new Error('Agentmotorens version matcher ikke den afprøvede version.');
      const effective = await this.request('/config');
      if (effective.small_model !== this.config.small_model || !isDeepStrictEqual(effective.enabled_providers, ['harness']) || effective.provider?.harness?.npm !== this.provider.npm || effective.provider?.harness?.options?.baseURL !== this.provider.options.baseURL || effective.provider?.harness?.options?.apiKey !== this.provider.options.apiKey || effective.model !== this.config.model || effective.share !== 'disabled' || effective.snapshot !== false || !isDeepStrictEqual(effective.permission, permission) || !isDeepStrictEqual(effective.agent?.plan?.permission, permission) || Object.keys(effective.mcp || {}).length || !isDeepStrictEqual(effective.plugin || [], this.config.plugin)) throw new Error('Agentens effektive indstillinger afviger. En lokal eller administreret konfiguration kan være årsagen.');
      const readReady = await fs.readFile(readGuard.readyPath, 'utf8').then(JSON.parse).catch(() => null);
      if (readReady?.token !== readGuard.token) throw new Error('Filbeskyttelsen blev ikke indlæst. Opgaven blev ikke startet.');
      this.grepGuard = true; // Pluginet med createGrepGuard er indlæst; Auras godkendelser må først nu lade søgning i projektet passere uden kort.
      if (this.sandbox) {
        const ready = await fs.readFile(this.sandbox.readyPath, 'utf8').then(JSON.parse).catch(() => null);
        if (ready?.token !== this.sandbox.readyToken || ready?.identity !== this.sandbox.identity) throw new Error('Kommandobeskyttelsen blev ikke indlæst. Opgaven blev ikke startet.');
      }
      await engineSecrets.verify(secretsPlugin, { expected: Object.keys(secrets), requireHidden: this.requireHiddenSecrets });
      signal.throwIfAborted();
      // Motoren skal kræve sin adgangskode. Har OpenCode ikke fået den, svarer den alle programmer på computeren.
      const unauthenticated = await fetch(`${this.url}/config`, { headers: { 'x-opencode-directory': encodeURIComponent(this.root) }, redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(15000)]) }).then(response => response.status, () => 0);
      signal.throwIfAborted();
      if (unauthenticated !== 401) throw new Error('Agentmotoren krævede ikke sin adgangskode. Opgaven blev ikke startet.');
      await this.openSession();
      signal.throwIfAborted();
      this.active = true;
      this.listen();
      await this.eventStream.ready;
      signal.throwIfAborted();
      return this.session.id;
    } catch (error) { const failure = signal.aborted ? signal.reason : error; await this.close(); throw failure; }
  }
  async listen() {
    this.eventStream?.close();
    this.eventStream = new EngineEvents(this, this.recovery);
    this.eventsAbort = this.eventStream.controller;
    return this.eventStream.run();
  }
  handleEvent(event) {
    const props = event.properties || {}, sessionID = props.sessionID || props.part?.sessionID || props.info?.sessionID;
    if (sessionID && sessionID !== this.session?.id) return;
    if (!this.compaction && event.type === 'session.status' && props.status?.type === 'idle') return this.handleEvent({ type: 'session.idle', properties: props });
    // A delayed snapshot/idle from the completed turn must not terminate the
    // next ChatSession while it is preparing its new prompt. Only messages owned
    // by this prompt can open/complete the turn, even in the same server session.
    if (this.promptID && !this.compaction) {
      const terminal = event.type === 'session.idle' || event.type === 'session.status' && props.status?.type === 'idle';
      const turnEvent = terminal || event.type.startsWith('message.') || event.type.startsWith('permission.') || event.type.startsWith('question.');
      if (turnEvent && this.completedPromptID === this.promptID) return;
      if (event.type === 'message.updated') {
        const info = props.info;
        // OpenCodes id'er sorterer efter tid. Beskeder nyere end prompten hører til opgaven, også dem en automatisk komprimering
        // opretter (en syntetisk besked, hvis svar har den som parentID). Ældre beskeder fra en tidligere tur holdes ude.
        if (!ownsMessage(info, this.promptID)) return;
        this.currentMessageIDs ||= new Set(); this.currentMessageIDs.add(info.id);
        if (info.role === 'assistant') this.currentReplySeen = true;
      }
      const messageID = props.part?.messageID || props.messageID;
      if (event.type.startsWith('message.part.') && messageID && !this.currentMessageIDs?.has(messageID)) return;
      if (terminal) {
        if (!this.currentReplySeen) return;
        this.completedPromptID = this.promptID;
      }
    }
    // OpenCode udsender både status-idle og session.idle. Status er også en autoritativ afslutning;
    // ChatSession deduplikerer dem med sin igangværende finalisering.
    if (event.type === 'permission.asked') {
      // Preserve the exact object bound to an in-flight approval. Reconnection
      // must neither duplicate its dialog nor re-use an already answered request.
      if (this.pending.has(props.id) || this.closedPermissions.has(props.id)) return;
      this.pending.set(props.id, props);
    }
    if (event.type === 'question.asked') { if (this.pendingQuestions.has(props.id) || this.closedQuestions.has(props.id)) return; this.pendingQuestions.set(props.id, props); }
    if (['question.replied', 'question.rejected'].includes(event.type)) { this.pendingQuestions.delete(props.requestID || props.id); this.closedQuestions.add(props.requestID || props.id); }
    if (event.type === 'permission.replied') { this.pending.delete(props.requestID); this.closedPermissions.add(props.requestID); }
    const compaction = this.compaction;
    if (!compaction && event.type === 'message.updated' && props.info?.role === 'assistant') {
      if (props.info.time?.completed && props.info.finish && props.info.finish !== 'tool-calls') this.watchCompletion(props.info.id);
      else this.cancelCompletionCheck();
    }
    if (['session.idle', 'session.error', 'engine.error'].includes(event.type)) this.cancelCompletionCheck();
    this.onEvent(compaction ? { ...event, compacting: true } : event);
    if (compaction && event.type === 'session.idle') compaction.resolve();
    if (compaction && ['session.error', 'engine.error'].includes(event.type)) compaction.reject(new Error(event.message || props.error?.data?.message || 'Samtalen kunne ikke sammenfattes.'));
  }
  async send(text, system, mode = this.mode) {
    if (!this.active) throw new Error('Agenten er ikke startet.');
    this.cancelCompletionCheck(); ++this.promptEpoch;
    // OpenCode's IDs sort by their timestamp prefix. Supply an explicit ID so a
    // lost HTTP acknowledgement can be checked without posting the prompt twice.
    const time = ((BigInt(Date.now()) * 4096n) & ((1n << 48n) - 1n)).toString(16).padStart(12, '0');
    const messageID = this.promptID = 'msg_' + time + randomBytes(7).toString('hex');
    this.currentReplySeen = false; this.currentMessageIDs = new Set([messageID]);
    const epoch = this.promptEpoch, signal = this.eventsAbort?.signal;
    try {
      return await this.request(`/session/${this.session.id}/prompt_async`, 'POST', { messageID, model: { providerID: 'harness', modelID: this.model.id }, agent: ['chat', 'plan'].includes(mode) ? 'laes' : 'build', system, parts: [{ type: 'text', text }] }, signal ? AbortSignal.any([signal, AbortSignal.timeout(15000)]) : undefined);
    } catch (error) {
      if (error.status && error.status < 500 || signal?.aborted) throw error;
      for (const wait of this.recovery.delays || [500, 1500, 3000]) {
        if (epoch !== this.promptEpoch || !this.active || signal?.aborted) throw error;
        this.handleEvent({ type: 'engine.recovery', recovery: { phase: 'checking' } });
        await delay(wait, undefined, { signal });
        try {
          const messages = await this.messages(), statuses = await this.request('/session/status');
          if (epoch !== this.promptEpoch || signal?.aborted) throw error;
          if (messages.some(m => m.info?.id === messageID && m.info.role === 'user') &&
              (statuses?.[this.session.id]?.type === 'busy' || messages.some(m => m.info?.parentID === messageID && m.info?.time?.completed))) {
            if (this.eventStream) { this.eventStream.snapshotMode = true; await this.eventStream.reconcile(); }
            this.handleEvent({ type: 'engine.recovery', recovery: { phase: 'recovered' } }); return;
          }
        } catch { /* A failed read is not permission to repeat the POST. */ }
      }
      throw new Error('Det kunne ikke bekræftes, om agenten modtog beskeden. Aura sender den ikke igen automatisk, så handlinger ikke gentages.');
    }
  }
  async abort({ starting = false } = {}) {
    ++this.promptEpoch; this.eventStream?.close(); this.cancelCompletionCheck(); this.cancelCompaction();
    if (this.startup) { await this.close(); return; }
    if (starting) {
      // Et prompt kan være modtaget, selv om dets HTTP-kvittering mangler. Lad først motoren stoppe eventuelle
      // værktøjer (også kommandoer i egne procesgrupper), men lad ikke en manglende abort-kvittering fastholde Stop.
      if (this.active && this.session && this.url) await this.request(`/session/${this.session.id}/abort`, 'POST', undefined, AbortSignal.timeout(1000)).catch(() => {});
      await this.close(); return;
    }
    if (this.session && this.url) await this.request(`/session/${this.session.id}/abort`, 'POST');
    this.pending.clear(); this.pendingQuestions.clear();
  }
  cancelCompletionCheck() { clearTimeout(this.completionTimer); this.completionTimer = null; this.completionCheck = null; }
  watchCompletion(message) {
    this.cancelCompletionCheck();
    const check = this.completionCheck = { message, errors: 0 };
    const poll = async () => {
      if (!this.active || this.compaction || this.completionCheck !== check) return;
      try { if (await this.verifyCompletion(check)) return; check.errors = 0; }
      catch {
        if (this.completionCheck !== check) return;
        if (++check.errors >= 3) { this.handleEvent({ type: 'engine.error', message: 'Svaret er modtaget, men agentens afslutning kunne ikke bekræftes. Opgaven er standset; gennemgå resultatet.', failure: { kind: 'engine' } }); await this.abort().catch(() => {}); return; }
      }
      if (this.completionCheck === check) this.completionTimer = setTimeout(poll, 1500);
    };
    this.completionTimer = setTimeout(poll, 1000);
  }
  async verifyCompletion(check) {
    const statuses = await this.request('/session/status');
    if (!this.active || this.compaction || this.completionCheck !== check || this.pending.size || this.pendingQuestions.size) return false;
    if (!statuses || typeof statuses !== 'object' || Array.isArray(statuses)) throw new Error('Ugyldig sessionsstatus.');
    // OpenCode udelader idle-sessioner fra statusoversigten. Kontrollen starter kun efter en faktisk
    // afsluttet assistant-message med finish-kode, aldrig på baggrund af tekst som "Færdig".
    const status = statuses[this.session.id];
    if (!status || status.type === 'idle') { this.handleEvent({ type: 'session.idle', recovered: true, properties: { sessionID: this.session.id } }); return true; }
    return false;
  }
  // En afvisning med en besked stopper ikke opgaven: AI'en får beskeden som rettelse og fortsætter.
  async reply(id, allow, message) { if (!this.pending.has(id)) throw new Error('Godkendelsen findes ikke længere.'); await this.request(`/permission/${encodeURIComponent(id)}/reply`, 'POST', { reply: allow ? 'once' : 'reject', ...(!allow && message ? { message } : {}) }); this.pending.delete(id); this.closedPermissions.add(id); }
  async messages() { return this.request(`/session/${this.session.id}/message`); }
  // OpenCode sammenfatter samtalen med samme model og fortsætter fra sammenfatningen. Planen og filerne røres ikke.
  async summarize({ timeout = SUMMARIZE_TIMEOUT_MS } = {}) {
    if (!this.active) throw new Error('Agenten er ikke startet.');
    if (this.compaction) throw new Error('Samtalen er allerede ved at blive sammenfattet.');
    const controller = new AbortController(), operation = { controller };
    const idle = new Promise((resolve, reject) => { operation.resolve = resolve; operation.reject = reject; });
    this.compaction = operation;
    const timer = setTimeout(() => this.cancelCompaction(new Error('Sammenfatningen tog for lang tid. Prøv igen.')), timeout);
    try {
      // summarize er et modelkald, ikke en almindelig 15-sekunders kontrol. Begge kanaler skal være afsluttet,
      // før næste prompt starter; et sent idle fra sammenfatningen må ikke afslutte brugerens nye opgave.
      const request = this.request(`/session/${this.session.id}/summarize`, 'POST', { providerID: 'harness', modelID: this.model.id, auto: false }, controller.signal).then(async result => {
        operation.httpCompleted = true;
        if (this.eventStream?.snapshotMode) await this.eventStream.settle();
        return result;
      });
      const [result] = await Promise.all([request, idle]);
      return result;
    } finally { clearTimeout(timer); controller.abort(); if (this.compaction === operation) this.compaction = null; }
  }
  cancelCompaction(error = new Error('Sammenfatningen blev stoppet.')) { if (this.compaction) { this.compaction.controller.abort(error); this.compaction.reject(error); } }
  async diff() { return this.request(`/session/${this.session.id}/diff`); }
  async close() {
    this.startup?.abort(new DOMException('Opstarten af AI-motoren blev stoppet.', 'AbortError'));
    if (this.closing) return this.closing;
    const closing = this.closeProcess(); this.closing = closing;
    try { return await closing; } finally { if (this.closing === closing) this.closing = null; }
  }
  async closeProcess() {
    ++this.promptEpoch; this.eventStream?.close(); this.pendingQuestions.clear();
    const child = this.child;
    // Er vagtprocessen allerede væk, stoppes motorens gruppe direkte.
    if (child && (child.exitCode !== null || child.signalCode) && this.enginePID) { try { process.kill(-this.enginePID, 'SIGKILL'); } catch { /* Gruppen er allerede væk. */ } }
    this.cancelCompletionCheck(); this.cancelCompaction(); this.active = false; this.eventsAbort?.abort(); this.pending.clear();
    if (child && child.exitCode === null && !child.signalCode) {
      await new Promise(resolve => {
        const timer = setTimeout(() => {
          child.kill('SIGKILL');
          if (this.enginePID) { try { process.kill(-this.enginePID, 'SIGKILL'); } catch { /* Gruppen er allerede væk. */ } }
          resolve();
        }, 3000);
        child.once('exit', () => { clearTimeout(timer); resolve(); }); child.kill();
      });
    }
    if (this.ownedChild === child) { this.ownedChild = null; this.enginePID = null; }
  }
}
module.exports = { SLOW_START_MS, SLOW_START_TEXT, createGrepGuard, trustedPolicyPatterns, createWriteGuard, OpenCodeEngine, findExecutable, isolatedEnv, permissions, engineConfig, writeSkills, writePluginRuntime, pluginRuntimeFiles, pluginRuntimePatterns, createReadGuard, writeReadGuard, VERSION, SUMMARIZE_TIMEOUT_MS };
