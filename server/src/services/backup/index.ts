// Copias de seguridad: exportación (descarga o subida al almacenamiento), retención, historial, programación y avisos.
// El formato está en format.ts, el cifrado en crypto.ts, el cliente S3 en s3.ts, la retención en retention.ts y la
// configuración (guardada en la pantalla, con las variables BACKUP_* como respaldo) en settings.ts.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { PassThrough, Transform, type Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { DateTime } from 'luxon';
import { config } from '../../config.js';
import { prisma } from '../../lib/db.js';
import { HttpError } from '../../lib/errors.js';
import { sendEmail } from '../../notifications/email.js';
import { getSettings } from '../settings.js';
import { createDecryptStream, createEncryptStream, isEncrypted, MAGIC } from './crypto.js';
import { backupError, exportBackup, readBackup, restoreBackup, EXTENSION, PRESERVED, type BackupSummary } from './format.js';
import { planRetention } from './retention.js';
import { createS3Client, type S3Client } from './s3.js';
import { currentBackupConfig, loadBackupConfig, type BackupConfig } from './settings.js';

export * from './settings.js';
export { EXTENSION, backupError } from './format.js';

const NAME_RE = /(^|\/)peluqueria-(\d{8}T\d{6}Z)[a-z0-9-]*\.peluqueria-backup(\.enc)?$/;

export function s3Configured(cfg: BackupConfig = currentBackupConfig()) {
  const s = cfg.s3;
  return !!(s.endpoint && s.bucket && s.accessKey && s.secretKey);
}

/** ¿Se cifran las copias nuevas? Hace falta clave y no haber desactivado el cifrado. */
export const encryptionEnabled = (cfg: BackupConfig = currentBackupConfig()) => !!cfg.encryptionKey && cfg.encrypt !== false;

let client: S3Client | null = null;
let clientSig = '';

export function s3Client(cfg: BackupConfig = currentBackupConfig()) {
  if (!s3Configured(cfg)) throw backupError('El almacenamiento no está configurado: rellénalo en Copias de seguridad.');
  const sig = JSON.stringify(cfg.s3);
  if (!client || sig !== clientSig) { client = createS3Client(cfg.s3); clientSig = sig; } // se rehace si cambia la configuración
  return client;
}

/** Nombre del archivo: peluqueria-20261203T040000Z.peluqueria-backup(.enc) */
export function backupFileName(date = new Date(), encrypted = false) {
  const stamp = date.toISOString().replace(/[:-]|\.\d{3}/g, '');
  return `peluqueria-${stamp}${EXTENSION}${encrypted ? '.enc' : ''}`;
}

/** Fecha de una copia a partir de su nombre (o null si no es una copia de la peluquería). */
export function dateFromName(name: string) {
  const m = NAME_RE.exec(name || '');
  if (!m) return null;
  const s = m[2];
  return new Date(`${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}T${s.slice(9, 11)}:${s.slice(11, 13)}:${s.slice(13, 15)}Z`);
}

// ---------------------------------------------------------------- Historial

type Trigger = 'programada' | 'manual' | 'cli';

async function startRun(data: { kind?: string; trigger: Trigger; destination: string; objectKey?: string | null; encrypted?: boolean; userId?: string | null }) {
  return prisma.backupRun.create({
    data: {
      kind: data.kind ?? 'copia', trigger: data.trigger, destination: data.destination,
      objectKey: data.objectKey ?? null, encrypted: data.encrypted ?? false, userId: data.userId ?? null,
    },
  });
}

async function finishRun(id: string, data: { status: string; size?: number | null; summary?: BackupSummary | null; error?: string | null; objectKey?: string | null }) {
  await prisma.backupRun.update({
    where: { id },
    data: {
      status: data.status, finishedAt: new Date(), sizeBytes: data.size ?? null,
      rows: data.summary ? JSON.stringify(data.summary.tables) : null,
      totalRows: data.summary?.total ?? null,
      error: data.error ? String(data.error).slice(0, 2000) : null,
      ...(data.objectKey ? { objectKey: data.objectKey } : {}),
    },
  }).catch(() => {});
}

/** Últimas ejecuciones (las que llevan más de 12 h «en curso» se dan por interrumpidas). */
export async function listRuns(limit = 30) {
  await prisma.backupRun.updateMany({
    where: { status: 'running', startedAt: { lt: new Date(Date.now() - 12 * 3600_000) } },
    data: { status: 'error', finishedAt: new Date(), error: 'Interrumpida (el servidor se reinició o se cortó la conexión)' },
  });
  const runs = await prisma.backupRun.findMany({ orderBy: { startedAt: 'desc' }, take: limit });
  return runs.map((r) => ({ ...r, rows: r.rows ? (JSON.parse(r.rows) as Record<string, number>) : null }));
}

/**
 * Estado para el indicador: ok, stale (la última buena tiene más horas de la cuenta), error o none.
 * Con el almacenamiento configurado solo cuentan las copias subidas allí.
 */
export async function backupStatus({ now = new Date(), cfg = currentBackupConfig() } = {}) {
  const destination = s3Configured(cfg) ? { in: ['s3'] } : { in: ['s3', 'archivo', 'descarga'] };
  const [last, lastOk, running] = await Promise.all([
    prisma.backupRun.findFirst({ where: { kind: 'copia', status: { not: 'running' }, destination }, orderBy: { startedAt: 'desc' } }),
    prisma.backupRun.findFirst({ where: { kind: 'copia', status: 'ok', destination }, orderBy: { startedAt: 'desc' } }),
    prisma.backupRun.findFirst({ where: { status: 'running', startedAt: { gt: new Date(now.getTime() - 12 * 3600_000) } }, orderBy: { startedAt: 'desc' } }),
  ]);
  const ageHours = lastOk ? (now.getTime() - (lastOk.finishedAt ?? lastOk.startedAt).getTime()) / 3600_000 : null;
  const state = last?.status === 'error' ? 'error' : lastOk ? (ageHours! > cfg.staleHours ? 'stale' : 'ok') : 'none';
  return { state, last, lastOk, running, ageHours, staleHours: cfg.staleHours };
}

// ---------------------------------------------------------------- Exportación

export type BackupSource = AsyncIterable<Buffer | string> & { destroy?: () => void };
type Sink = Writable | ((source: BackupSource) => Promise<unknown>);

/**
 * Exporta toda la base de datos a un destino: NDJSON → gzip → (cifrado) → destino.
 * El destino puede ser un stream (respuesta HTTP, archivo) o una función (subida al almacenamiento).
 */
export async function exportToSink(sink: Sink, { encrypt = false, key = currentBackupConfig().encryptionKey } = {}) {
  if (encrypt && !key) throw backupError('No se puede cifrar: falta la clave de cifrado de las copias.');
  const source = new PassThrough({ highWaterMark: 1024 * 1024 });
  let size = 0;
  const counter = new Transform({ transform(chunk, _enc, cb) { size += chunk.length; cb(null, chunk); } });
  // NDJSON → gzip → (cifrado) → contador; de ahí lo lee el destino.
  const gzip = zlib.createGzip({ level: 6 });
  const enc = encrypt ? createEncryptStream(key) : null;
  const chain = enc ? pipeline(source, gzip, enc, counter) : pipeline(source, gzip, counter);
  let sinkResult: unknown;
  const consume = typeof sink === 'function'
    ? (async () => { sinkResult = await sink(counter as unknown as BackupSource); })()
    : pipeline(counter, sink);
  const piped = Promise.all([chain, consume]).then(() => undefined);
  // Si el destino falla, se corta la generación en vez de quedarse esperando sitio.
  piped.catch(() => { source.destroy(); counter.destroy(); });

  const write = (text: string) => new Promise<void>((resolve, reject) => {
    if (source.destroyed || source.writableEnded) return reject(new Error('La copia se ha interrumpido.'));
    if (source.write(text)) return resolve();
    const done = () => { source.off('close', gone); resolve(); };
    const gone = () => { source.off('drain', done); reject(new Error('La copia se ha interrumpido.')); };
    source.once('drain', done);
    source.once('close', gone);
  });

  let summary: BackupSummary;
  try {
    summary = await exportBackup(write);
    source.end();
  } catch (err) {
    source.destroy();
    // Si el fallo viene del destino (almacenamiento, conexión cortada), se informa de ese error, que es el de verdad.
    const pipeErr = await piped.then(() => null, (e: Error) => e);
    const msg = (err as Error).message;
    throw pipeErr && !/interrumpido/.test(pipeErr.message) && /interrumpido/.test(msg) ? pipeErr : err;
  }
  await piped;
  return { summary, size, sinkResult };
}

async function alertFailure(startedAt: Date, err: unknown, cfg: BackupConfig) {
  const to = cfg.alertEmail;
  if (!to.length) { console.error('[copias] La copia ha fallado y no hay correo de aviso configurado'); return; }
  const s = await getSettings();
  const when = DateTime.fromJSDate(startedAt).setZone(s.timezone).toFormat("d 'de' LLLL 'de' yyyy 'a las' HH:mm");
  const msg = String((err as Error)?.message || err);
  for (const email of to) {
    try {
      await sendEmail(
        email,
        'ERROR en la copia de seguridad',
        `La copia de seguridad del ${when} no se ha podido completar.\n\nError: ${msg}\n\nRevísalo en la pantalla «Copias de seguridad» de la administración.`,
        config.publicUrl ? [{ label: 'Abrir copias de seguridad', url: `${config.publicUrl}/admin/copias`, primary: true }] : [],
      );
    } catch (e) {
      console.error('[copias] No se ha podido enviar el aviso de fallo:', (e as Error).message);
    }
  }
}

/** Borra del almacenamiento las copias que ya no hay que conservar. Devuelve las borradas. */
export async function applyRetention({ cfg = currentBackupConfig(), s3 = s3Client(cfg) } = {}) {
  const tz = (await getSettings()).timezone;
  const items = (await s3.listObjects(cfg.s3.prefix))
    .map((o) => ({ key: o.key, date: dateFromName(o.key) }))
    .filter((o): o is { key: string; date: Date } => !!o.date && o.key.slice(cfg.s3.prefix.length).indexOf('/') === -1);
  const { remove } = planRetention(items, { ...cfg.keep, tz });
  const removed: string[] = [];
  for (const key of remove) {
    try { await s3.deleteObject(key); removed.push(key); } catch (e) { console.error(`[copias] No se ha podido borrar ${key}:`, (e as Error).message); }
  }
  return removed;
}

/**
 * Hace una copia y la sube al almacenamiento (cifrada si hay clave), aplica la retención y lo anota en el historial.
 * Si falla, avisa por email y relanza el error.
 */
export async function runS3Backup({ trigger = 'manual' as Trigger, userId = null as string | null, cfg = currentBackupConfig(), s3 }: { trigger?: Trigger; userId?: string | null; cfg?: BackupConfig; s3?: S3Client } = {}) {
  const c = s3 || s3Client(cfg);
  const encrypted = encryptionEnabled(cfg);
  const key = cfg.s3.prefix + backupFileName(new Date(), encrypted);
  const run = await startRun({ trigger, destination: 's3', objectKey: key, encrypted, userId });
  try {
    const { summary, size } = await exportToSink((src) => c.uploadStream(key, src), { encrypt: encrypted, key: cfg.encryptionKey });
    await finishRun(run.id, { status: 'ok', size, summary });
    let removed: string[] = [];
    try { removed = await applyRetention({ cfg, s3: c }); } catch (e) { console.error('[copias] Error al aplicar la retención:', (e as Error).message); }
    return { ...run, status: 'ok', sizeBytes: size, totalRows: summary.total, objectKey: key, removed };
  } catch (err) {
    await finishRun(run.id, { status: 'error', error: (err as Error).message });
    await alertFailure(run.startedAt, err, cfg);
    throw err;
  }
}

/** Descarga directa al navegador (respuesta HTTP en streaming). */
export async function streamDownload(res: Writable & { setHeader: (k: string, v: string) => void; headersSent: boolean; removeHeader: (k: string) => void; destroy: () => void }, { encrypt = false, userId = null as string | null } = {}) {
  const name = backupFileName(new Date(), encrypt);
  const run = await startRun({ trigger: 'manual', destination: 'descarga', objectKey: name, encrypted: encrypt, userId });
  res.setHeader('Content-Type', 'application/octet-stream');
  res.setHeader('Content-Disposition', `attachment; filename="${name}"`);
  res.setHeader('Cache-Control', 'no-store');
  try {
    const { summary, size } = await exportToSink(res, { encrypt });
    await finishRun(run.id, { status: 'ok', size, summary });
  } catch (err) {
    await finishRun(run.id, { status: 'error', error: (err as Error).message || 'Descarga interrumpida' });
    if (!res.headersSent) {
      for (const h of ['Content-Type', 'Content-Disposition', 'Cache-Control']) res.removeHeader(h);
      throw err;
    }
    res.destroy();
  }
}

/** Copias guardadas en el almacenamiento, de la más reciente a la más antigua. */
export async function listS3Backups({ cfg = currentBackupConfig(), s3 = s3Client(cfg) } = {}) {
  return (await s3.listObjects(cfg.s3.prefix))
    .map((o) => ({
      key: o.key, name: o.key.slice(cfg.s3.prefix.length), date: dateFromName(o.key) ?? o.lastModified,
      size: o.size, encrypted: o.key.endsWith('.enc'), lastModified: o.lastModified,
    }))
    .filter((o): o is typeof o & { date: Date } => !!dateFromName(o.key) && !o.name.includes('/'))
    .sort((a, b) => b.date.getTime() - a.date.getTime());
}

/** Agrupa las copias por día (hora de la peluquería), de la más reciente a la más antigua. */
export function groupByDay<T extends { date: Date; size?: number }>(objects: T[], tz: string) {
  const map = new Map<string, { day: string; items: T[]; size: number }>();
  for (const o of [...objects].sort((a, b) => b.date.getTime() - a.date.getTime())) {
    const d = DateTime.fromJSDate(o.date).setZone(tz).toISODate()!;
    if (!map.has(d)) map.set(d, { day: d, items: [], size: 0 });
    const g = map.get(d)!;
    g.items.push(o);
    g.size += o.size || 0;
  }
  return [...map.values()];
}

/** Comprueba que una clave es de las copias de este prefijo (no se descarga otra cosa del bucket). */
export function assertBackupKey(key: string, cfg: BackupConfig = currentBackupConfig()) {
  const k = String(key || '');
  if (!k.startsWith(cfg.s3.prefix) || k.slice(cfg.s3.prefix.length).includes('/') || !dateFromName(k) || k.includes('..')) throw backupError('Copia no válida.');
  return k;
}

// ---------------------------------------------------------------- Copia programada

let lastRunDay = '';
let running = false;

/**
 * Lanza la copia diaria si toca: a la hora configurada, en la zona de la peluquería y como mucho una vez al día.
 * Se llama cada minuto desde el arranque del servidor.
 */
export async function runScheduledBackup(now = new Date()) {
  if (running) return null;
  const cfg = currentBackupConfig();
  if (!cfg.enabled || !s3Configured(cfg)) return null;
  const tz = (await getSettings()).timezone;
  const local = DateTime.fromJSDate(now).setZone(tz);
  const day = local.toISODate()!;
  if (local.toFormat('HH:mm') !== cfg.runAt || lastRunDay === day) return null;
  // Si ya hay una copia de hoy (p. ej. el servidor se reinició), no se repite.
  const desde = local.startOf('day').toJSDate();
  const yaHay = await prisma.backupRun.findFirst({ where: { kind: 'copia', destination: 's3', trigger: 'programada', startedAt: { gte: desde } } });
  lastRunDay = day;
  if (yaHay) return null;
  running = true;
  try {
    return await runS3Backup({ trigger: 'programada', cfg });
  } catch (e) {
    console.error('[copias] La copia programada ha fallado:', (e as Error).message);
    return null;
  } finally {
    running = false;
  }
}

/** Al arrancar: lee la configuración guardada y deja lista la de uso. */
export const initBackups = () => loadBackupConfig();

// ---------------------------------------------------------------- Restauración

const STAGE_DIR = path.join(os.tmpdir(), 'peluqueria-restaurar');
const STAGE_TTL_MS = 2 * 3600_000;

/** Carpeta temporal de los archivos subidos o descargados para restaurar (borra los de más de 2 h). */
function stageDir() {
  fs.mkdirSync(STAGE_DIR, { recursive: true, mode: 0o700 });
  for (const f of fs.readdirSync(STAGE_DIR)) {
    const p = path.join(STAGE_DIR, f);
    try { if (Date.now() - fs.statSync(p).mtimeMs > STAGE_TTL_MS) fs.unlinkSync(p); } catch { /* ya no está */ }
  }
  return STAGE_DIR;
}

export function stagedPath(token: string) {
  if (!/^[a-f0-9]{32}$/.test(String(token || ''))) return null;
  const p = path.join(STAGE_DIR, `${token}.bin`);
  return fs.existsSync(p) ? p : null;
}

export function discardStaged(token: string) {
  const p = stagedPath(token);
  if (p) try { fs.unlinkSync(p); } catch { /* ya borrado */ }
  try { fs.unlinkSync(path.join(STAGE_DIR, `${token}.json`)); } catch { /* no había */ }
}

export function saveStagedInfo(token: string, info: unknown) {
  fs.writeFileSync(path.join(STAGE_DIR, `${token}.json`), JSON.stringify(info), { mode: 0o600 });
}

export function readStagedInfo(token: string) {
  if (!stagedPath(token)) return null;
  try { return JSON.parse(fs.readFileSync(path.join(STAGE_DIR, `${token}.json`), 'utf8')); } catch { return null; }
}

/** Guarda un stream (subida o descarga del almacenamiento) en la carpeta temporal, con tope de tamaño. */
export async function stageStream(stream: NodeJS.ReadableStream, { maxBytes = currentBackupConfig().maxUploadMb * 1024 * 1024 } = {}) {
  const token = crypto.randomBytes(16).toString('hex');
  const file = path.join(stageDir(), `${token}.bin`);
  let size = 0;
  const limit = new Transform({
    transform(chunk, _enc, cb) {
      size += chunk.length;
      if (size > maxBytes) return cb(backupError(`El archivo supera el tamaño máximo permitido (${Math.round(maxBytes / 1048576)} MB).`));
      return cb(null, chunk);
    },
  });
  try {
    await pipeline(stream, limit, fs.createWriteStream(file, { mode: 0o600 }));
  } catch (err) {
    try { fs.unlinkSync(file); } catch { /* nada */ }
    throw err instanceof HttpError ? err : backupError(`No se ha podido recibir el archivo: ${(err as Error).message}`);
  }
  if (!size) { try { fs.unlinkSync(file); } catch { /* nada */ } throw backupError('El archivo está vacío.'); }
  return { token, file, size };
}

/** Descarga una copia del almacenamiento a la carpeta temporal. */
export async function stageFromS3(key: string, { cfg = currentBackupConfig(), s3 = s3Client(cfg) } = {}) {
  const { stream } = await s3.getObject(assertBackupKey(key, cfg));
  return stageStream(stream, { maxBytes: Number.MAX_SAFE_INTEGER });
}

/** ¿Está cifrado el archivo? Se mira la marca del principio. */
export function fileIsEncrypted(file: string) {
  const fd = fs.openSync(file, 'r');
  try {
    const head = Buffer.alloc(MAGIC.length);
    fs.readSync(fd, head, 0, head.length, 0);
    return isEncrypted(head);
  } finally { fs.closeSync(fd); }
}

/** Abre el archivo de una copia: lo descifra si hace falta y lo descomprime. */
function openBackupFile(file: string, key = currentBackupConfig().encryptionKey) {
  const cifrado = fileIsEncrypted(file);
  if (cifrado && !key) throw backupError('La copia está cifrada y no hay clave de cifrado guardada: pégala en la configuración para poder abrirla.');
  const salida = new PassThrough();
  const pasos: NodeJS.ReadWriteStream[] = [...(cifrado ? [createDecryptStream(key)] : []), zlib.createGunzip()];
  const done = pasos.length === 2
    ? pipeline(fs.createReadStream(file), pasos[0], pasos[1], salida)
    : pipeline(fs.createReadStream(file), pasos[0], salida);
  return { stream: salida, done, encrypted: cifrado };
}

/** Comprueba una copia sin tocar nada y devuelve lo que trae. */
export async function verifyFile(file: string, { key = currentBackupConfig().encryptionKey } = {}) {
  const { stream, done, encrypted } = openBackupFile(file, key);
  const [{ header, summary }] = await Promise.all([readBackup(stream), done]);
  return { header, summary, encrypted, size: fs.statSync(file).size, preserved: PRESERVED };
}

/**
 * Restaura una copia ya comprobada y lo anota en el historial.
 * origen: subida (archivo del administrador) | s3 (copia guardada).
 */
export async function restoreFile(file: string, { origin = 'subida', objectKey = null as string | null, trigger = 'manual' as Trigger, userId = null as string | null, key = currentBackupConfig().encryptionKey } = {}) {
  const size = fs.statSync(file).size;
  const run = await startRun({ kind: 'restauracion', trigger, destination: origin, objectKey, userId });
  try {
    const { stream, done } = openBackupFile(file, key);
    const [r] = await Promise.all([restoreBackup(stream), done]);
    await loadBackupConfig(); // la configuración de las copias no se toca, pero se relee por si acaso
    await finishRun(run.id, { status: 'ok', size, summary: { total: Object.values(r.restored).reduce((a, b) => a + b, 0), tables: r.restored } });
    return r;
  } catch (err) {
    await finishRun(run.id, { status: 'error', size, error: (err as Error).message });
    throw err;
  }
}

/** Copia a un archivo local (para los comandos de terminal). */
export async function runFileBackup(file: string, { encrypt = encryptionEnabled(), trigger = 'cli' as Trigger, key = currentBackupConfig().encryptionKey } = {}) {
  const run = await startRun({ trigger, destination: 'archivo', objectKey: path.basename(file), encrypted: encrypt });
  try {
    const { summary, size } = await exportToSink(fs.createWriteStream(file), { encrypt, key });
    await finishRun(run.id, { status: 'ok', size, summary });
    return { file, size, summary };
  } catch (err) {
    await finishRun(run.id, { status: 'error', error: (err as Error).message });
    try { fs.unlinkSync(file); } catch { /* no llegó a crearse */ }
    throw err;
  }
}
