// Signerer Auras egne Windows-programmer med Microsoft Artifact Signing, også når pakken bygges på en Mac.
// HARNESS_WINDOWS_SIGNING peger på en lokal JSON-fil med Azure-kontoen og signeringsværktøjet. Filen hører ikke til i
// Git og rummer ingen nøgle: Azure CLI giver en kortvarig adgang til hver signering.
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { createHash } = require('node:crypto');
const run = require('node:util').promisify(require('node:child_process').execFile);

// Værktøjet får adgang til at signere i udgiverens navn og er derfor låst. En ny version kræver en ny kontrolsum her.
const JSIGN = { version: '7.7', sha256: '61045bff112a523422fc0a8aa90b45c3606666608ad07b180809adc25dea4db1' };
// Certifikaterne gælder kun i få dage. Tidsstemplet holder signaturen gyldig bagefter.
const TIMESTAMP = 'http://timestamp.acs.microsoft.com';

// electron-builder vil signere alle .exe-filer. Git, Node, OpenCode og npm-pakkerne skal beholde deres egne bytes og
// deres egen udgivers signatur; ellers fejler runtimekontrollen.
function bundled(file) { return /[\\/]resources[\\/](?:runtime|app\.asar\.unpacked)[\\/]/.test(file); }

async function settings(file) {
  const value = JSON.parse(await fs.readFile(file, 'utf8'));
  if (!/^[a-z0-9-]+\.codesigning\.azure\.net$/.test(value.endpoint || '')) throw Error(`"endpoint" skal være en adresse under codesigning.azure.net i ${file}`);
  for (const name of ['account', 'profile']) if (!/^[A-Za-z0-9-]+$/.test(value[name] || '')) throw Error(`"${name}" mangler eller er ugyldig i ${file}`);
  if (!value.jsign) throw Error(`"jsign" skal være stien til jsign-${JSIGN.version}.jar i ${file}`);
  const local = name => path.resolve(path.dirname(file), value[name].replace(/^~(?=[\\/])/, os.homedir()));
  return { endpoint: value.endpoint, alias: `${value.account}/${value.profile}`, jsign: local('jsign'), azure: value.azureConfigDir ? { AZURE_CONFIG_DIR: local('azureConfigDir') } : {} };
}

// electron-builder kalder sign med flere argumenter, så de eksterne programmer kan kun udskiftes via signWith.
async function sign(options) { return signWith(options); }
async function signWith({ path: file, name = 'Aura' }, { config = process.env.HARNESS_WINDOWS_SIGNING, exec = run, check = require('./verify-windows-signature.cjs').verify, pinned = JSIGN.sha256 } = {}) {
  if (bundled(file)) return;
  const { endpoint, alias, jsign, azure } = await settings(path.resolve(config));
  if (createHash('sha256').update(await fs.readFile(jsign)).digest('hex') !== pinned) throw Error(`Signeringsværktøjet svarer ikke til den låste jsign ${JSIGN.version}: ${jsign}`);
  let token;
  try { token = (await exec('az', ['account', 'get-access-token', '--resource', 'https://codesigning.azure.net', '--query', 'accessToken', '--output', 'tsv'], { env: { ...process.env, ...azure } })).stdout.trim(); }
  catch (error) { throw Error(`Azure gav ikke adgang til signeringen. Log ind igen med az login.\n${error.stderr || error.message}`); }
  if (!token) throw Error('Azure gav ikke adgang til signeringen. Log ind igen med az login.');
  // Adgangen gives i miljøet, så den ikke kan ses i maskinens procesliste eller i en fejlbesked.
  try { await exec('java', ['-jar', jsign, '--storetype', 'TRUSTEDSIGNING', '--keystore', endpoint, '--storepass', 'env:JSIGN_TOKEN', '--alias', alias, '--alg', 'SHA-256', '--tsaurl', TIMESTAMP, '--tsmode', 'RFC3161', '--name', name, file], { env: { ...process.env, JSIGN_TOKEN: token } }); }
  catch (error) { throw Error(`${path.basename(file)} blev ikke signeret.\n${error.stderr || error.stdout || error.message}`.replaceAll(token, '[adgang]')); }
  // Værktøjets eget svar er ikke nok: filen skal kunne kontrolleres bagefter.
  const { publisher, signedAt } = await check(file);
  console.log(`  • signeret af ${publisher}  file=${path.basename(file)} tidsstempel=${signedAt}`);
}
module.exports = { sign, signWith, settings, bundled, JSIGN };
