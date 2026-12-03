// Cifrado de las copias de seguridad: AES-256-GCM en streaming.
//
// Formato del archivo cifrado:
//   "PABKENC1" (8 bytes) · sal (16) · IV (12) · comprobación de clave (16) · datos cifrados · etiqueta GCM (16)
// La comprobación de clave (HMAC de la clave derivada) permite decir al momento «clave incorrecta» sin descifrar nada.
// La clave se deriva con scrypt de la clave de cifrado (Configuración o BACKUP_ENCRYPTION_KEY) y la sal de cada
// archivo, así que vale cualquier frase larga. La etiqueta va al final: al restaurar se comprueba el archivo entero
// antes de tocar la base de datos.
import crypto from 'node:crypto';
import { Transform } from 'node:stream';

export const MAGIC = Buffer.from('PABKENC1');
const SALT_LEN = 16;
const IV_LEN = 12;
const TAG_LEN = 16;
const CHECK_LEN = 16;
const HEAD_LEN = MAGIC.length + SALT_LEN + IV_LEN + CHECK_LEN;

const keyCheck = (key: Buffer) => crypto.createHmac('sha256', key).update('peluqueria-backup-key-check').digest().subarray(0, CHECK_LEN);

function deriveKey(passphrase: string, salt: Buffer) {
  if (!passphrase) throw new Error('Falta la clave de cifrado de las copias.');
  return crypto.scryptSync(String(passphrase), salt, 32, { N: 16384, r: 8, p: 1 });
}

/** ¿Empieza el archivo por la marca de copia cifrada? */
export const isEncrypted = (firstBytes: Buffer) =>
  Buffer.isBuffer(firstBytes) && firstBytes.length >= MAGIC.length && firstBytes.subarray(0, MAGIC.length).equals(MAGIC);

/** Transform que cifra todo lo que pasa por él. */
export function createEncryptStream(passphrase: string) {
  const salt = crypto.randomBytes(SALT_LEN);
  const iv = crypto.randomBytes(IV_LEN);
  const key = deriveKey(passphrase, salt);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const head = Buffer.concat([MAGIC, salt, iv, keyCheck(key)]);
  let started = false;
  return new Transform({
    transform(chunk, _enc, cb) {
      if (!started) { this.push(head); started = true; }
      const out = cipher.update(chunk);
      if (out.length) this.push(out);
      cb();
    },
    flush(cb) {
      if (!started) this.push(head);
      const last = cipher.final();
      if (last.length) this.push(last);
      this.push(cipher.getAuthTag());
      cb();
    },
  });
}

/**
 * Transform que descifra. Retiene siempre los últimos 16 bytes (la etiqueta) y la comprueba al final:
 * si el archivo se ha alterado o la clave no es la correcta, el stream termina con error.
 */
export function createDecryptStream(passphrase: string) {
  let head: Buffer | null = Buffer.alloc(0);
  let decipher: crypto.DecipherGCM | null = null;
  let tail = Buffer.alloc(0);
  return new Transform({
    transform(chunk: Buffer, _enc, cb) {
      try {
        let data = chunk;
        if (!decipher) {
          head = Buffer.concat([head!, chunk]);
          if (head.length < HEAD_LEN) return cb();
          if (!isEncrypted(head)) return cb(new Error('El archivo no es una copia cifrada de la peluquería.'));
          const salt = head.subarray(MAGIC.length, MAGIC.length + SALT_LEN);
          const iv = head.subarray(MAGIC.length + SALT_LEN, MAGIC.length + SALT_LEN + IV_LEN);
          const key = deriveKey(passphrase, salt);
          if (!crypto.timingSafeEqual(keyCheck(key), head.subarray(HEAD_LEN - CHECK_LEN, HEAD_LEN)))
            return cb(new Error('La clave de cifrado no es la que se usó para cifrar esta copia.'));
          decipher = crypto.createDecipheriv('aes-256-gcm', key, iv) as crypto.DecipherGCM;
          data = head.subarray(HEAD_LEN);
          head = null;
        }
        const all = Buffer.concat([tail, data]);
        if (all.length <= TAG_LEN) { tail = all; return cb(); }
        tail = all.subarray(all.length - TAG_LEN);
        const out = decipher.update(all.subarray(0, all.length - TAG_LEN));
        if (out.length) this.push(out);
        return cb();
      } catch (e) { return cb(e as Error); }
    },
    flush(cb) {
      try {
        if (!decipher || tail.length !== TAG_LEN) return cb(new Error('La copia cifrada está incompleta.'));
        decipher.setAuthTag(tail);
        const last = decipher.final();
        if (last.length) this.push(last);
        return cb();
      } catch {
        return cb(new Error('No se puede descifrar la copia: la clave de cifrado no es la correcta o el archivo está dañado.'));
      }
    },
  });
}

// ---------------------------------------------------------------- Secretos guardados en la base de datos
// La clave secreta de S3 y la de cifrado se guardan cifradas con una clave derivada de JWT_SECRET: quien lea la
// base de datos (o una copia) sin conocer JWT_SECRET no puede sacarlas. Formato: «pas1:» + base64(IV · etiqueta · datos).

const SEAL_PREFIX = 'pas1:';
const sealKeys = new Map<string, Buffer>();

function sealKey(secret: string) {
  if (!secret) throw new Error('Falta JWT_SECRET para cifrar los ajustes.');
  if (!sealKeys.has(secret)) sealKeys.set(secret, crypto.scryptSync(String(secret), 'peluqueria-backup-settings-v1', 32, { N: 16384, r: 8, p: 1 }));
  return sealKeys.get(secret)!;
}

/** Cifra un texto para guardarlo en la base de datos. */
export function sealSecret(plain: string, secret: string) {
  const iv = crypto.randomBytes(IV_LEN);
  const cipher = crypto.createCipheriv('aes-256-gcm', sealKey(secret), iv);
  const data = Buffer.concat([cipher.update(String(plain), 'utf8'), cipher.final()]);
  return SEAL_PREFIX + Buffer.concat([iv, cipher.getAuthTag(), data]).toString('base64');
}

/** Descifra un texto guardado con sealSecret. Falla si JWT_SECRET ha cambiado o el dato está alterado. */
export function openSecret(sealed: string, secret: string) {
  const s = String(sealed || '');
  if (!s.startsWith(SEAL_PREFIX)) throw new Error('Dato cifrado no reconocido.');
  const raw = Buffer.from(s.slice(SEAL_PREFIX.length), 'base64');
  if (raw.length < IV_LEN + TAG_LEN) throw new Error('Dato cifrado incompleto.');
  const decipher = crypto.createDecipheriv('aes-256-gcm', sealKey(secret), raw.subarray(0, IV_LEN)) as crypto.DecipherGCM;
  decipher.setAuthTag(raw.subarray(IV_LEN, IV_LEN + TAG_LEN));
  try {
    return Buffer.concat([decipher.update(raw.subarray(IV_LEN + TAG_LEN)), decipher.final()]).toString('utf8');
  } catch {
    throw new Error('No se puede descifrar el dato guardado: JWT_SECRET ha cambiado o el dato está alterado.');
  }
}

/** Clave nueva para cifrar las copias: 32 bytes aleatorios en base64url (43 caracteres). */
export const generateBackupKey = () => crypto.randomBytes(32).toString('base64url');
