// Prøver signeringen uden Azure, netværk og rigtige nøgler: et lille syntetisk Windows-program med egne testcertifikater.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { signWith, bundled } = require('../scripts/sign-windows.cjs');
const { verify } = require('../scripts/verify-windows-signature.cjs');

const PUBLISHER = 'komplai ApS', ROOT = 'Microsoft Identity Verification Root Certificate Authority 2020', TIME = '20261223171135.5Z';
const tlv = (tag, ...items) => { const body = Buffer.concat(items), n = body.length; return Buffer.concat([Buffer.from(n < 128 ? [tag, n] : n < 256 ? [tag, 0x81, n] : [tag, 0x82, n >> 8, n & 255]), body]); };
const seq = (...items) => tlv(0x30, ...items), set = (...items) => tlv(0x31, ...items), octets = bytes => tlv(4, bytes), number = value => tlv(2, Buffer.from([value]));
// Typenumrene står i punktform her og kodes på ny, så prøven ikke gentager kontrollens egne konstanter.
function oid(text) {
  const [first, second, ...rest] = text.split('.').map(Number), bytes = [first * 40 + second];
  for (const value of rest) { const groups = [value & 127]; for (let left = value >>> 7; left; left >>>= 7) groups.unshift(left & 127 | 128); bytes.push(...groups); }
  return tlv(6, Buffer.from(bytes));
}
const sha256 = seq(oid('2.16.840.1.101.3.4.2.1'), tlv(5)), rsa = seq(oid('1.2.840.113549.1.1.11'), tlv(5));
const hash = (...items) => { const sum = crypto.createHash('sha256'); for (const item of items) sum.update(item); return sum.digest(); };
const name = text => seq(set(seq(oid('2.5.4.3'), tlv(12, Buffer.from(text)))));
const day = text => tlv(0x17, Buffer.from(text.slice(2).replaceAll('-', '') + '000000Z'));

function certificate(subject, serial, issuer) {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 }), by = issuer || { subject, privateKey };
  const body = seq(tlv(0xa0, number(2)), number(serial), rsa, name(by.subject), seq(day('2026-12-20'), day('2026-12-30')), name(subject), publicKey.export({ type: 'spki', format: 'der' }));
  return { subject, serial, issuer: by.subject, privateKey, der: seq(body, rsa, tlv(3, Buffer.from([0]), crypto.sign('sha256', body, by.privateKey))) };
}
const root = certificate(ROOT, 1), middle = certificate('Mellemled', 2, root), publisher = certificate(PUBLISHER, 3, middle), clock = certificate('Testur', 4, root), other = certificate('En anden ApS', 5, root);

function signedData(kind, value, signer, certificates, unsigned) {
  const attributes = seq(oid('1.2.840.113549.1.9.4'), set(octets(hash(value.body))));
  const signature = crypto.sign('sha256', set(attributes), signer.privateKey);
  const info = seq(number(1), seq(name(signer.issuer), number(signer.serial)), sha256, tlv(0xa0, attributes), rsa, octets(signature), ...(unsigned ? [tlv(0xa1, unsigned(signature))] : []));
  return seq(oid('1.2.840.113549.1.7.2'), tlv(0xa0, seq(number(1), set(sha256), seq(oid(kind), tlv(0xa0, tlv(value.tag, value.body))), tlv(0xa0, ...certificates.map(item => item.der)), set(info))));
}
const timestamp = (time = TIME) => signature => seq(oid('1.3.6.1.4.1.311.3.3.1'), set(signedData('1.2.840.113549.1.9.16.1.4', { tag: 4, body: seq(number(1), oid('1.2.3'), seq(sha256, octets(hash(signature))), number(7), tlv(0x18, Buffer.from(time))) }, clock, [clock])));

// PE32+: hovedet ligger ved 64, filens kontrolsum ved 152 og signaturens adresse ved 232.
function program() { const bytes = Buffer.alloc(512, 'Auras program '); bytes.fill(0, 0, 240); bytes.write('MZ'); bytes.writeUInt32LE(64, 60); bytes.write('PE', 64); bytes.writeUInt16LE(0x20b, 88); return bytes; }
function sign(bytes, { signer = publisher, certificates = [publisher, middle], stamp = timestamp() } = {}) {
  const covered = hash(bytes.subarray(0, 152), bytes.subarray(156, 232), bytes.subarray(240));
  const blob = signedData('1.3.6.1.4.1.311.2.1.4', { tag: 0x30, body: Buffer.concat([seq(oid('1.3.6.1.4.1.311.2.1.15')), seq(sha256, octets(covered))]) }, signer, certificates, stamp);
  const table = Buffer.alloc(Math.ceil((blob.length + 8) / 8) * 8); table.writeUInt32LE(blob.length + 8); table.writeUInt32LE(0x20200, 4); blob.copy(table, 8);
  const file = Buffer.concat([bytes, table]); file.writeUInt32LE(bytes.length, 232); file.writeUInt32LE(table.length, 236); return file;
}
async function folder(t) { const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'aura-signering-')); t.after(() => fs.rm(directory, { recursive: true, force: true })); return directory; }

test('signaturkontrollen læser udgiver, tidspunkt og certifikater i selve filen', async t => {
  const file = path.join(await folder(t), 'Aura.exe'), bytes = sign(program());
  bytes.writeUInt32LE(123, 152); // Filens egen kontrolsum er ikke dækket af signaturen.
  await fs.writeFile(file, bytes);
  const { limitation, ...result } = await verify(file);
  assert.deepEqual(result, { file: 'Aura.exe', publisher: PUBLISHER, signedAt: '2026-12-23T17:11:35.500Z', sha256: hash(bytes).toString('hex'), certificates: [PUBLISHER, 'Mellemled'], timestampCertificates: ['Testur'] });
  assert.match(limitation, /kun af Windows/);
});

test('signaturkontrollen afviser usignerede, ændrede og forkert signerede filer', async t => {
  const file = path.join(await folder(t), 'Aura.exe'), good = sign(program()), changed = Buffer.from(good); changed[400] ^= 1;
  for (const [bytes, message] of [
    [program(), /Aura\.exe: Filen er ikke signeret/],
    [changed, /ændret efter signeringen/],
    [sign(program(), { signer: { ...publisher, privateKey: other.privateKey } }), /Underskriften er ugyldig/],
    [sign(program(), { signer: other, certificates: [other] }), /Udgiveren er En anden ApS, ikke komplai ApS/],
    [sign(program(), { certificates: [publisher] }), /fører ikke til Microsofts rod/],
    [sign(program(), { certificates: [middle] }), /certifikat mangler/],
    [sign(program(), { stamp: null }), /Tidsstemplet mangler/],
    [sign(program(), { stamp: () => timestamp()(Buffer.from('en anden signatur')) }), /hører til en anden signatur/],
    [sign(program(), { stamp: timestamp('20261231120000Z') }), /gjaldt ikke ved signeringen: komplai ApS/],
    [Buffer.concat([good, Buffer.alloc(8)]), /ikke sidst i filen/],
    [good.subarray(0, -8), /ikke sidst i filen/],
    [Buffer.from('MZ er ikke nok'), /ikke et Windows-program/],
  ]) { await fs.writeFile(file, bytes); await assert.rejects(verify(file), message); }
  // Pakkekontrollen skelner en usigneret fil fra en fil med en forkert signatur.
  await fs.writeFile(file, program()); await assert.rejects(verify(file), { code: 'UNSIGNED' });
});

const TOKEN = 'syntetisk-adgang';
async function setup(t, changes = {}) {
  const directory = await folder(t), config = path.join(directory, 'signering.json'), file = path.join(directory, 'Aura.exe'), calls = [];
  await fs.writeFile(path.join(directory, 'jsign.jar'), 'syntetisk værktøj'); await fs.writeFile(file, program());
  await fs.writeFile(config, JSON.stringify({ endpoint: 'neu.codesigning.azure.net', account: 'konto', profile: 'profil', azureConfigDir: 'azure', jsign: 'jsign.jar', ...changes }));
  const exec = async (command, args, { env }) => {
    calls.push({ command, args, env });
    if (command === 'az') return { stdout: TOKEN + '\n' };
    await fs.writeFile(args.at(-1), sign(await fs.readFile(args.at(-1)))); return { stdout: '' };
  };
  t.mock.method(console, 'log', () => {});
  return { directory, file, calls, exec, options: { config, exec, pinned: hash('syntetisk værktøj').toString('hex') } };
}

test('signeringen giver kun adgangen videre i miljøet og kontrollerer filen bagefter', async t => {
  const { directory, file, calls, options } = await setup(t);
  await signWith({ path: file, name: 'Aura' }, options);
  assert.deepEqual(calls.map(call => call.command), ['az', 'java']);
  const [azure, tool] = calls;
  assert.equal(azure.env.AZURE_CONFIG_DIR, path.join(directory, 'azure'));
  assert.equal(tool.env.JSIGN_TOKEN, TOKEN); assert.ok(!tool.args.join(' ').includes(TOKEN));
  for (const [flag, value] of Object.entries({ '-jar': path.join(directory, 'jsign.jar'), '--storetype': 'TRUSTEDSIGNING', '--keystore': 'neu.codesigning.azure.net', '--storepass': 'env:JSIGN_TOKEN', '--alias': 'konto/profil', '--alg': 'SHA-256', '--tsmode': 'RFC3161', '--name': 'Aura' })) assert.equal(tool.args[tool.args.indexOf(flag) + 1], value, flag);
  assert.equal((await verify(file)).publisher, PUBLISHER);
});

test('kun Auras egne programmer signeres; de medfølgende værktøjer røres ikke', async () => {
  const exec = () => assert.fail('Et medfølgende værktøj må ikke signeres.');
  for (const file of ['/b/win-unpacked/resources/runtime/git/cmd/git.exe', 'C:\\b\\win-unpacked\\resources\\runtime\\node\\node.exe', '/b/win-unpacked/resources/app.asar.unpacked/node_modules/x/y.exe']) await signWith({ path: file }, { exec });
  for (const file of ['/b/win-unpacked/Aura.exe', '/tmp/elevate-staging-1/resources/elevate.exe', '/b/Aura-1.0.0-win-x64.exe', '/b/Aura-1.0.0-win-x64.__uninstaller.exe', 'C:\\b\\win-unpacked\\Aura.exe']) assert.equal(bundled(file), false, file);
});

test('signeringen stopper ved forkert værktøj, forkert adresse, manglende login, en fejl og en fil uden signatur', async t => {
  const { file, calls, exec, options } = await setup(t);
  await assert.rejects(signWith({ path: file }, { ...options, pinned: '0'.repeat(64) }), /låste jsign/);
  const elsewhere = await setup(t, { endpoint: 'codesigning.azure.net.example.com' });
  await assert.rejects(signWith({ path: elsewhere.file }, elsewhere.options), /"endpoint"/);
  assert.equal(calls.length + elsewhere.calls.length, 0, 'Adgangen må ikke hentes, før opsætningen er kontrolleret.');
  const fail = (command, stderr) => (name, ...rest) => name === command ? Promise.reject(Object.assign(Error('fejl'), { stderr })) : exec(name, ...rest);
  await assert.rejects(signWith({ path: file }, { ...options, exec: fail('az', 'Please run az login') }), /Log ind igen med az login\.\nPlease run/);
  await assert.rejects(signWith({ path: file }, { ...options, exec: fail('java', 'afvist: ' + TOKEN) }), error => { assert.match(error.message, /Aura\.exe blev ikke signeret\.\nafvist: \[adgang\]/); assert.ok(!error.message.includes(TOKEN)); return true; });
  await assert.rejects(signWith({ path: file }, { ...options, exec: async name => ({ stdout: name === 'az' ? TOKEN : 'signeret' }) }), /Filen er ikke signeret/);
});

test('Windows-pakken signeres kun, når den lokale opsætning er angivet, og så skal det lykkes', t => {
  const file = require.resolve('../electron-builder.cjs'), before = process.env.HARNESS_WINDOWS_SIGNING;
  const load = value => { if (value === undefined) delete process.env.HARNESS_WINDOWS_SIGNING; else process.env.HARNESS_WINDOWS_SIGNING = value; delete require.cache[file]; return require(file).win; };
  t.after(() => { load(before); delete require.cache[file]; });
  assert.deepEqual(load(), { icon: 'packaging/icon.png', target: ['nsis'], signAndEditExecutable: true });
  const { forceCodeSigning, signtoolOptions } = load('/lokal/signering.json');
  assert.equal(forceCodeSigning, true);
  assert.deepEqual(signtoolOptions, { sign: require('../scripts/sign-windows.cjs').sign, signingHashAlgorithms: ['sha256'], publisherName: null });
});
