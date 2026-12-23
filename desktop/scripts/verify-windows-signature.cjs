// Kontrollerer signaturen i Windows-filer uden Windows: rigtig udgiver, uændret indhold og et gyldigt tidsstempel.
// Filen startes ikke, og netværket bruges ikke.
const fs = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');

const PUBLISHER = 'komplai ApS';
const ROOT = 'Microsoft Identity Verification Root Certificate Authority 2020';
// Typenumre (OID) i den kodning, de har i filen.
const TYPES = { signedData: '2a864886f70d010702', digest: '2a864886f70d010904', program: '2b060104018237020104', timestamp: '2b060104018237030301', time: '2a864886f70d0109100104' };
const HASHES = { '608648016503040201': 'sha256', '608648016503040202': 'sha384', '608648016503040203': 'sha512' };

// Fejlene læses af et menneske, så de skal være uden sammenligning af bytes.
function need(condition, message) { if (!condition) throw Error(message); }
const same = (left, right) => Boolean(left) && left.equals(right);

// Et element i signaturens DER-kode: mærke, indhold og alle bytes.
function element(bytes, at = 0) {
  let start = at + 2, length = bytes[at + 1];
  need(length !== 0x80, 'Signaturen bruger en ukendt kodning');
  if (length > 0x80) { const size = length & 0x7f; length = bytes.readUIntBE(start, size); start += size; }
  need(start + length <= bytes.length, 'Signaturen er afkortet');
  return { tag: bytes[at], body: bytes.subarray(start, start + length), whole: bytes.subarray(at, start + length), end: start + length };
}
function parts(node) { const found = []; for (let at = 0; at < node.body.length; at = found.at(-1).end) found.push(element(node.body, at)); return found; }
const type = node => node.body.toString('hex');
const commonName = subject => /^CN=(.*)$/m.exec(subject)?.[1];
function hashName(algorithm) { const name = HASHES[type(parts(algorithm)[0])]; need(name, 'Signaturen bruger en ukendt kontrolsum'); return name; }
function digest(algorithm, ...bytes) { const sum = crypto.createHash(hashName(algorithm)); for (const item of bytes) sum.update(item); return sum.digest(); }
function attribute(list, name) { const found = parts(list).map(parts).find(([kind]) => type(kind) === name); return found && parts(found[1])[0]; }

// Signaturen ligger sidst i filen og dækker alt andet end sig selv, sin egen adresse og filens kontrolsum.
function executable(bytes) {
  const header = bytes.length > 64 ? bytes.readUInt32LE(60) + 24 : 0;
  need(header > 24 && bytes.length > header + 152 && bytes.toString('latin1', 0, 2) === 'MZ' && bytes.toString('latin1', header - 24, header - 20) === 'PE\0\0', 'Filen er ikke et Windows-program');
  const entry = header + (bytes.readUInt16LE(header) === 0x20b ? 144 : 128), start = bytes.readUInt32LE(entry), size = bytes.readUInt32LE(entry + 4);
  if (!size) throw Object.assign(Error('Filen er ikke signeret'), { code: 'UNSIGNED' });
  need(start + size === bytes.length, 'Signaturen ligger ikke sidst i filen');
  const length = bytes.readUInt32LE(start);
  need(length > 8 && Math.ceil(length / 8) * 8 === size && bytes.readUInt32LE(start + 4) === 0x20200, 'Filen skal have netop én signatur');
  return { signature: bytes.subarray(start + 8, start + length), covered: [bytes.subarray(0, header + 64), bytes.subarray(header + 68, entry), bytes.subarray(entry + 8, start)] };
}

// Filens signatur og tidsstemplet har samme opbygning: et indhold, en underskriver og certifikaterne bag.
function signedData(bytes, kind) {
  const [outer, data] = parts(element(bytes)); need(type(outer) === TYPES.signedData, 'Signaturen har et ukendt format');
  const fields = parts(parts(data)[0]), [contentType, content] = parts(fields[2]), signers = parts(fields.at(-1));
  need(type(contentType) === kind, 'Signaturen dækker noget andet end ventet'); need(signers.length === 1, 'Signaturen skal have én underskriver');
  const certificates = parts(fields.find(field => field.tag === 0xa0)).map(item => new crypto.X509Certificate(item.whole));
  const [, id, algorithm, signed, , signature, unsigned] = parts(signers[0]), value = parts(content)[0];
  const serial = BigInt('0x' + type(parts(id)[1])), signer = certificates.find(item => BigInt('0x' + item.serialNumber) === serial);
  need(signer, 'Underskriverens certifikat mangler');
  need(same(attribute(signed, TYPES.digest)?.body, digest(algorithm, value.body)), 'Signaturens indhold er ændret');
  // Underskriften er lavet over attributterne med mærket for en mængde (0x31), ikke det mærke, de har i filen.
  need(crypto.verify(hashName(algorithm), Buffer.concat([Buffer.from([0x31]), signed.whole.subarray(1)]), signer.publicKey, signature.body), 'Underskriften er ugyldig');
  return { value, signer, certificates, signature: signature.body, unsigned };
}

// Kæden af certifikater, så langt den ligger i filen. Selve roden ligger i Windows, så her kendes den kun på navnet.
function chain({ signer, certificates }, at, root) {
  const found = [signer];
  for (let issuer; (issuer = certificates.find(item => !found.includes(item) && found.at(-1).checkIssued(item) && found.at(-1).verify(item.publicKey)));) found.push(issuer);
  for (const item of found) need(Date.parse(item.validFrom) <= at && at <= Date.parse(item.validTo), 'Certifikatet gjaldt ikke ved signeringen: ' + commonName(item.subject));
  need(commonName(found.at(-1).issuer) === root, 'Certifikatet fører ikke til Microsofts rod');
  return found.map(item => commonName(item.subject));
}

async function verify(file, { publisher = PUBLISHER, root = ROOT } = {}) {
  try {
    const bytes = await fs.readFile(file), program = executable(bytes), main = signedData(program.signature, TYPES.program);
    const [algorithm, expected] = parts(parts(main.value)[1]);
    need(same(expected.body, digest(algorithm, ...program.covered)), 'Filen er ændret efter signeringen');
    const name = commonName(main.signer.subject); need(name === publisher, `Udgiveren er ${name}, ikke ${publisher}`);
    const token = main.unsigned && attribute(main.unsigned, TYPES.timestamp); need(token, 'Tidsstemplet mangler, så signaturen udløber sammen med certifikatet');
    const stamp = signedData(token.whole, TYPES.time), [, , imprint, , time] = parts(element(stamp.value.body)), [stampAlgorithm, stamped] = parts(imprint);
    need(same(stamped.body, digest(stampAlgorithm, main.signature)), 'Tidsstemplet hører til en anden signatur');
    const signedAt = new Date(time.body.toString('latin1').replace(/^(\d{4})(\d\d)(\d\d)(\d\d)(\d\d)(\d\d)/, '$1-$2-$3T$4:$5:$6'));
    return {
      file: path.basename(file), publisher: name, signedAt: signedAt.toISOString(), sha256: crypto.createHash('sha256').update(bytes).digest('hex'),
      certificates: chain(main, signedAt, root), timestampCertificates: chain(stamp, signedAt, root),
      limitation: 'Selve rodcertifikatet og eventuel tilbagekaldelse kontrolleres kun af Windows. En gyldig signatur er ikke en godkendelse fra SmartScreen.'
    };
  } catch (error) { error.message = `${path.basename(file)}: ${error.message}`; throw error; }
}
if (require.main === module) {
  const files = process.argv.slice(2);
  if (!files.length) { console.error('Angiv en eller flere signerede Windows-filer.'); process.exitCode = 1; }
  else (async () => { for (const file of files) console.log(JSON.stringify(await verify(path.resolve(file)))); })().catch(error => { console.error(error.message); process.exitCode = 1; });
}
module.exports = { verify, PUBLISHER, ROOT };
