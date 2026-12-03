// Configuración de las copias de seguridad: almacenamiento, programación, retención, aviso y cifrado.
//
// Se guarda desde la pantalla de administración en BackupSettings (una fila). Cada valor sale de ahí si está
// guardado; si no, de su variable BACKUP_*; si tampoco, del valor por defecto. La pantalla manda. La clave secreta
// del almacenamiento y la clave de cifrado se guardan cifradas con JWT_SECRET y nunca se devuelven a la web.
import crypto from 'node:crypto';
import { config } from '../../config.js';
import { prisma } from '../../lib/db.js';
import { getSettings } from '../settings.js';
import { openSecret, sealSecret, generateBackupKey } from './crypto.js';
import { createS3Client, type S3Client, type S3Options } from './s3.js';
import { backupError } from './format.js';

/** Proveedores con sus valores por defecto (la pantalla los rellena al elegirlos). */
export const PROVIDERS = {
  idrive: {
    label: 'iDrive e2', region: 'us-east-1', pathStyle: true, endpoint: '',
    placeholder: 'https://xxxx.<región>.idrivee2-NN.com',
    help: 'Cópialo del panel de iDrive e2 (Access Keys / Regions): es el de la región del bucket, con la forma https://xxxx.<región>.idrivee2-NN.com. Región: us-east-1 salvo que el panel indique otra.',
  },
  impossible: {
    label: 'Impossible Cloud', region: 'eu-central-2', pathStyle: true, endpoint: 'https://eu-central-2.storage.impossibleapi.net',
    placeholder: 'https://eu-central-2.storage.impossibleapi.net',
    help: 'El de la región del bucket que muestra la consola de Impossible Cloud, p. ej. https://eu-central-2.storage.impossibleapi.net. La región es la del endpoint (eu-central-2).',
  },
  otro: {
    label: 'Otro compatible con S3', region: 'us-east-1', pathStyle: true, endpoint: '',
    placeholder: 'https://s3.eu-south-2.amazonaws.com',
    help: 'La dirección del servicio S3 de tu proveedor. AWS: https://s3.<región>.amazonaws.com (desmarca «path-style»). MinIO o similares: la URL del servidor.',
  },
} as const;

export type ProviderId = keyof typeof PROVIDERS;

/** Campo → variable de entorno equivalente (se enseña en la pantalla cuando el valor viene del entorno). */
export const ENV_VARS = {
  endpoint: 'BACKUP_S3_ENDPOINT', region: 'BACKUP_S3_REGION', bucket: 'BACKUP_S3_BUCKET', prefix: 'BACKUP_S3_PREFIX',
  accessKey: 'BACKUP_S3_ACCESS_KEY', secretKey: 'BACKUP_S3_SECRET_KEY', forcePathStyle: 'BACKUP_S3_FORCE_PATH_STYLE',
  enabled: 'BACKUP_ENABLED', runAt: 'BACKUP_RUN_AT', keepDaily: 'BACKUP_KEEP_DAILY', keepWeekly: 'BACKUP_KEEP_WEEKLY',
  keepMonthly: 'BACKUP_KEEP_MONTHLY', alertEmail: 'BACKUP_ALERT_EMAIL', encryptionKey: 'BACKUP_ENCRYPTION_KEY',
} as const;

const TIME_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;
const bool = (v: unknown, d: boolean) => (v === undefined || v === null || v === '' ? d : ['1', 'true', 'yes', 'si', 'sí', 'on'].includes(String(v).toLowerCase()));
const int = (v: unknown, d: number) => { const n = parseInt(String(v), 10); return Number.isFinite(n) && n >= 0 ? n : d; };
export const normalizePrefix = (p: unknown) => String(p ?? '').trim().replace(/^\/+/, '').replace(/([^/])$/, '$1/');
const splitEmails = (s: unknown) => String(s || '').split(/[,;\s]+/).map((x) => x.trim()).filter(Boolean);
const isEmail = (s: string) => /^[^\s@,;]+@[^\s@,;]+\.[^\s@,;]+$/.test(s);

export const guessProvider = (endpoint: string): ProviderId =>
  /idrivee2/i.test(endpoint || '') ? 'idrive' : /impossibleapi|impossiblecloud/i.test(endpoint || '') ? 'impossible' : 'otro';

export type Source = 'db' | 'env' | 'default';

export interface BackupConfig {
  enabled: boolean;
  runAt: string;
  provider: ProviderId;
  s3: { endpoint: string; region: string; bucket: string; prefix: string; accessKey: string; secretKey: string; forcePathStyle: boolean };
  encrypt: boolean;
  encryptRequested: boolean;
  encryptionKey: string;
  keep: { daily: number; weekly: number; monthly: number };
  alertEmail: string[];
  maxUploadMb: number;
  staleHours: number;
  sources: Record<string, Source>;
  envVars: typeof ENV_VARS;
  hasSecret: boolean;
  hasKey: boolean;
  problems: string[];
  saved: boolean;
  updatedAt: Date | null;
  updatedBy: string | null;
  keyCreatedAt: Date | null;
}

type Row = Awaited<ReturnType<typeof prisma.backupSettings.findUnique>>;

/** Valores de las variables BACKUP_* (y cuáles están definidas). */
function fromEnv(e: NodeJS.ProcessEnv) {
  const set = (name: string) => e[name] !== undefined && String(e[name]).trim() !== '';
  const isSet = Object.fromEntries(Object.entries(ENV_VARS).map(([k, v]) => [k, set(v)])) as Record<string, boolean>;
  isSet.prefix = e.BACKUP_S3_PREFIX !== undefined; // un prefijo vacío es la raíz del bucket
  return {
    isSet,
    values: {
      endpoint: String(e.BACKUP_S3_ENDPOINT || '').trim(),
      region: String(e.BACKUP_S3_REGION || '').trim() || 'us-east-1',
      bucket: String(e.BACKUP_S3_BUCKET || '').trim(),
      prefix: normalizePrefix(e.BACKUP_S3_PREFIX ?? 'peluqueria/'),
      accessKey: String(e.BACKUP_S3_ACCESS_KEY || '').trim(),
      secretKey: String(e.BACKUP_S3_SECRET_KEY || '').trim(),
      forcePathStyle: bool(e.BACKUP_S3_FORCE_PATH_STYLE, true),
      enabled: bool(e.BACKUP_ENABLED, true),
      runAt: TIME_RE.test(String(e.BACKUP_RUN_AT || '')) ? String(e.BACKUP_RUN_AT) : '04:00',
      keepDaily: int(e.BACKUP_KEEP_DAILY, 14),
      keepWeekly: int(e.BACKUP_KEEP_WEEKLY, 8),
      keepMonthly: int(e.BACKUP_KEEP_MONTHLY, 12),
      alertEmail: splitEmails(e.BACKUP_ALERT_EMAIL).join(', '),
      encryptionKey: String(e.BACKUP_ENCRYPTION_KEY || ''),
      maxUploadMb: int(e.BACKUP_MAX_UPLOAD_MB, 200),
      staleHours: int(e.BACKUP_STALE_HOURS, 36),
    },
  };
}

/** Configuración efectiva a partir de la fila guardada (o null) y del entorno. */
export function buildBackupConfig(row: Row, { env = process.env, secret = config.jwtSecret } = {}): BackupConfig {
  const E = fromEnv(env);
  const sources: Record<string, Source> = {};
  const problems: string[] = [];
  const r = row as unknown as Record<string, unknown> | null;

  const pick = <T>(field: string, column: string, map: (v: unknown) => T): T | undefined => {
    if (r && r[column] !== null && r[column] !== undefined) { sources[field] = 'db'; return map(r[column]); }
    sources[field] = E.isSet[field] ? 'env' : 'default';
    return undefined;
  };
  const unseal = (field: string, column: string, label: string) => pick(field, column, (v) => {
    try { return openSecret(String(v), secret); } catch {
      problems.push(`No se puede leer ${label} guardada (¿ha cambiado JWT_SECRET?). Vuelve a escribirla.`);
      return '';
    }
  });

  const s3 = {
    endpoint: pick('endpoint', 'endpoint', String) ?? E.values.endpoint,
    region: pick('region', 'region', String) ?? E.values.region,
    bucket: pick('bucket', 'bucket', String) ?? E.values.bucket,
    prefix: pick('prefix', 'prefix', normalizePrefix) ?? E.values.prefix,
    accessKey: pick('accessKey', 'accessKey', String) ?? E.values.accessKey,
    secretKey: unseal('secretKey', 'secretKeyEnc', 'la clave secreta del almacenamiento') ?? E.values.secretKey,
    forcePathStyle: pick('forcePathStyle', 'forcePathStyle', Boolean) ?? E.values.forcePathStyle,
  };
  const enabled = pick('enabled', 'enabled', Boolean) ?? E.values.enabled;
  const runAtRaw = pick('runAt', 'runAt', String);
  const runAt = runAtRaw && TIME_RE.test(runAtRaw) ? runAtRaw : E.values.runAt;
  if (runAtRaw && !TIME_RE.test(runAtRaw)) sources.runAt = E.isSet.runAt ? 'env' : 'default';
  const keep = {
    daily: pick('keepDaily', 'keepDaily', Number) ?? E.values.keepDaily,
    weekly: pick('keepWeekly', 'keepWeekly', Number) ?? E.values.keepWeekly,
    monthly: pick('keepMonthly', 'keepMonthly', Number) ?? E.values.keepMonthly,
  };
  const alert = pick('alertEmail', 'alertEmail', String) ?? E.values.alertEmail;
  const encryptionKey = unseal('encryptionKey', 'encryptionKeyEnc', 'la clave de cifrado') ?? E.values.encryptionKey;
  const encryptSaved = pick('encrypt', 'encrypt', Boolean);
  if (sources.encrypt !== 'db') sources.encrypt = sources.encryptionKey;
  const savedProvider = r?.provider as ProviderId | undefined;
  const provider = savedProvider && PROVIDERS[savedProvider] ? savedProvider : guessProvider(s3.endpoint);

  return {
    enabled, runAt, provider, s3,
    encrypt: (encryptSaved ?? true) && !!encryptionKey, // sin clave no se puede cifrar
    encryptRequested: encryptSaved ?? !!encryptionKey,
    encryptionKey,
    keep,
    alertEmail: splitEmails(alert),
    maxUploadMb: E.values.maxUploadMb,
    staleHours: E.values.staleHours,
    sources,
    envVars: ENV_VARS,
    hasSecret: !!s3.secretKey,
    hasKey: !!encryptionKey,
    problems,
    saved: !!r,
    updatedAt: (r?.updatedAt as Date) ?? null,
    updatedBy: (r?.updatedBy as string) ?? null,
    keyCreatedAt: (r?.keyCreatedAt as Date) ?? null,
  };
}

// Configuración en uso (la última leída). Antes de la primera lectura, la del entorno.
let current = buildBackupConfig(null);
export const currentBackupConfig = () => current;

/** Lee la configuración guardada y la combina con el entorno. */
export async function loadBackupConfig(): Promise<BackupConfig> {
  const row = await prisma.backupSettings.findUnique({ where: { id: 1 } }).catch(() => null);
  current = buildBackupConfig(row);
  return current;
}

/** Comprueba el endpoint y lo devuelve normalizado (con https:// si no lo lleva y sin barra final). */
export function normalizeEndpoint(raw: unknown) {
  let v = String(raw || '').trim();
  if (!v) return '';
  if (!/^https?:\/\//i.test(v)) v = `https://${v}`;
  let u: URL;
  try { u = new URL(v); } catch { throw backupError('El endpoint no es una dirección válida (p. ej. https://s3.ejemplo.com).'); }
  if (!/^https?:$/.test(u.protocol) || !u.hostname || u.search || u.hash) throw backupError('El endpoint no es una dirección válida (p. ej. https://s3.ejemplo.com).');
  return `${u.protocol}//${u.host}${u.pathname.replace(/\/+$/, '')}`;
}

export interface SettingsForm {
  provider?: string; endpoint?: string; region?: string; bucket?: string; prefix?: string;
  accessKey?: string; secretKey?: string; forcePathStyle?: boolean;
  enabled?: boolean; runAt?: string; keepDaily?: number | string; keepWeekly?: number | string; keepMonthly?: number | string;
  alertEmail?: string; encrypt?: boolean; encryptionKey?: string;
}

/** Valida la parte del almacenamiento (también para «Probar conexión»). La clave secreta en blanco es la guardada. */
export function parseS3Form(body: SettingsForm, cfg: BackupConfig) {
  const t = (v: unknown, n = 300) => String(v ?? '').trim().slice(0, n);
  const provider = (body.provider && PROVIDERS[body.provider as ProviderId] ? body.provider : 'otro') as ProviderId;
  const endpoint = normalizeEndpoint(t(body.endpoint, 500));
  const region = t(body.region, 60) || PROVIDERS[provider].region;
  if (!/^[a-z0-9-]+$/i.test(region)) throw backupError('La región solo puede tener letras, números y guiones (p. ej. eu-central-2).');
  const bucket = t(body.bucket, 63);
  if (bucket && !/^[a-z0-9][a-z0-9._-]{1,62}$/i.test(bucket)) throw backupError('El nombre del bucket no es válido (letras, números, puntos y guiones; de 3 a 63 caracteres).');
  const prefix = normalizePrefix(t(body.prefix, 200));
  if (prefix.includes('..') || prefix.includes('//')) throw backupError('La carpeta (prefijo) no es válida.');
  const accessKey = t(body.accessKey, 200);
  const newSecret = String(body.secretKey ?? '').trim();
  const forcePathStyle = body.forcePathStyle !== false;
  return { provider, newSecret, s3: { endpoint, region, bucket, prefix, accessKey, secretKey: newSecret || cfg.s3.secretKey, forcePathStyle } };
}

/** Valida el formulario entero. Los campos secretos en blanco no cambian lo que ya hay. */
export function parseSettingsForm(body: SettingsForm, cfg: BackupConfig, { secret = config.jwtSecret } = {}) {
  const { provider, newSecret, s3 } = parseS3Form(body, cfg);
  const runAt = String(body.runAt ?? '').trim() || '04:00';
  if (!TIME_RE.test(runAt)) throw backupError('La hora de la copia no es válida (HH:MM).');
  const keepN = (v: unknown, label: string) => {
    const n = v === '' || v === undefined || v === null ? NaN : Number(v);
    if (!Number.isInteger(n) || n < 0 || n > 1000) throw backupError(`El número de copias ${label} debe ser un entero entre 0 y 1000.`);
    return n;
  };
  const emails = splitEmails(body.alertEmail);
  const bad = emails.find((e) => !isEmail(e));
  if (bad) throw backupError(`El correo de aviso «${bad}» no es válido.`);
  const newKey = String(body.encryptionKey ?? '').trim();
  if (newKey && newKey.length < 16) throw backupError('La clave de cifrado debe tener al menos 16 caracteres. Mejor usa «Generar clave».');
  const encrypt = body.encrypt === true;
  if (encrypt && !newKey && !cfg.encryptionKey) throw backupError('Para cifrar las copias hace falta una clave: pulsa «Generar clave» o pega la tuya.');

  const values: Record<string, unknown> = {
    provider, endpoint: s3.endpoint, region: s3.region, bucket: s3.bucket, prefix: s3.prefix, accessKey: s3.accessKey,
    forcePathStyle: s3.forcePathStyle, enabled: body.enabled === true, runAt,
    keepDaily: keepN(body.keepDaily, 'diarias'), keepWeekly: keepN(body.keepWeekly, 'semanales'), keepMonthly: keepN(body.keepMonthly, 'mensuales'),
    alertEmail: emails.join(', '), encrypt,
  };
  if (newSecret) values.secretKeyEnc = sealSecret(newSecret, secret);
  if (newKey) { values.encryptionKeyEnc = sealSecret(newKey, secret); values.keyCreatedAt = new Date(); }
  return { values, s3 };
}

async function upsert(values: Record<string, unknown>, userId: string | null) {
  await prisma.backupSettings.upsert({
    where: { id: 1 },
    create: { id: 1, ...values, updatedBy: userId },
    update: { ...values, updatedBy: userId },
  });
}

/** Guarda el formulario de configuración y devuelve la configuración nueva. */
export async function saveBackupSettings(body: SettingsForm, { userId = null as string | null } = {}) {
  const cfg = await loadBackupConfig();
  const { values } = parseSettingsForm(body, cfg);
  await upsert(values, userId);
  return loadBackupConfig();
}

/** Guarda solo la clave de cifrado (una nueva o la que se pega al restaurar). */
export async function saveEncryptionKey(key: string, { userId = null as string | null, encrypt = true } = {}) {
  await upsert({ encryptionKeyEnc: sealSecret(key, config.jwtSecret), keyCreatedAt: new Date(), encrypt }, userId);
  return loadBackupConfig();
}

/** Crea una clave de cifrado nueva, la guarda cifrada y la devuelve en claro UNA vez para que se copie. */
export async function generateEncryptionKey({ userId = null as string | null } = {}) {
  const key = generateBackupKey();
  await saveEncryptionKey(key, { userId });
  return key;
}

/** Mensaje comprensible para un error del almacenamiento. */
export function friendlyS3Error(e: unknown, s3: Partial<S3Options> = {}) {
  const err = e as { code?: string; status?: number; name?: string; message?: string; cause?: { code?: string; message?: string } };
  const code = err?.code || '';
  const cause = err?.cause?.code || err?.cause?.message || '';
  const raw = String(err?.message || e);
  if (code === 'SignatureDoesNotMatch') return 'La clave secreta no es correcta (la firma no coincide).';
  if (code === 'InvalidAccessKeyId') return 'La clave de acceso no existe en ese proveedor.';
  if (code === 'NoSuchBucket') return `El bucket «${s3.bucket || ''}» no existe en ese endpoint.`;
  if (code === 'AuthorizationHeaderMalformed' || /region/i.test(code)) return `La región «${s3.region || ''}» no es la del bucket.`;
  if (code === 'PermanentRedirect' || err?.status === 301) return 'El bucket está en otra región: usa el endpoint de su región.';
  if (code === 'AccessDenied' || err?.status === 403) return 'El proveedor ha denegado el acceso: la clave no tiene permiso de lectura y escritura en ese bucket.';
  if (err?.name === 'TimeoutError' || /timeout|aborted/i.test(raw)) return 'El endpoint no responde (tiempo de espera agotado).';
  if (/fetch failed|ENOTFOUND|ECONNREFUSED|EAI_AGAIN|ECONNRESET|certificate/i.test(raw + cause)) return `No se puede conectar con el endpoint${cause ? ` (${cause})` : ''}: revisa la dirección.`;
  return raw;
}

/** Prueba la conexión: lista el prefijo, escribe un objeto de prueba y lo borra. */
export async function testS3Connection(s3opts: S3Options & { prefix?: string }, { client }: { client?: S3Client } = {}) {
  const missing = ([['endpoint', 'el endpoint'], ['bucket', 'el bucket'], ['accessKey', 'la clave de acceso'], ['secretKey', 'la clave secreta']] as const)
    .filter(([k]) => !s3opts[k]).map(([, l]) => l);
  if (missing.length) return { ok: false as const, error: `Falta ${missing.join(', ')}.` };
  const prefix = normalizePrefix(s3opts.prefix);
  const c = client || createS3Client({ ...s3opts, timeout: 20_000, retries: 1 }); // respuesta rápida en la pantalla
  let step: 'listar' | 'escribir' | 'borrar' = 'listar';
  try {
    const page = await c.listPage(prefix, { maxKeys: 1000 });
    step = 'escribir';
    const key = `${prefix}.peluqueria-prueba-${crypto.randomBytes(6).toString('hex')}.txt`;
    await c.putObject(key, Buffer.from(`Prueba de conexión de Peluquería Armando · ${new Date().toISOString()}\n`), { contentType: 'text/plain' });
    step = 'borrar';
    await c.deleteObject(key);
    const n = page.items.length;
    return {
      ok: true as const,
      count: n,
      message: `Conexión correcta: se ha podido listar, escribir y borrar en ${s3opts.bucket}/${prefix}. Hay ${page.next ? `más de ${n}` : n} ${n === 1 && !page.next ? 'objeto' : 'objetos'} en esa carpeta.`,
    };
  } catch (e) {
    const what = { listar: 'listar', escribir: 'escribir el archivo de prueba', borrar: 'borrar el archivo de prueba' }[step];
    return { ok: false as const, error: `No se ha podido ${what}. ${friendlyS3Error(e, s3opts)}` };
  }
}

/** Zona horaria de la peluquería (para la hora de la copia y la retención). */
export const backupTimezone = async () => (await getSettings()).timezone;
