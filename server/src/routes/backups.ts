// Copias de seguridad: estado, copia ahora, descarga, listado del almacenamiento y configuración.
// Solo para administradores (el router se monta detrás de requireAuth + requireAdmin).
import { Router } from 'express';
import { z } from 'zod';
import { requireAdmin, requireAuth } from '../lib/auth.js';
import { getSettings } from '../services/settings.js';
import {
  PROVIDERS, applyRetention, assertBackupKey, backupStatus, currentBackupConfig, encryptionEnabled,
  generateEncryptionKey, groupByDay, listRuns, listS3Backups, loadBackupConfig, parseS3Form, runS3Backup,
  s3Client, s3Configured, saveBackupSettings, streamDownload, testS3Connection,
  backupError, discardStaged, readStagedInfo, restoreFile, saveStagedInfo, stageFromS3, stageStream, stagedPath, verifyFile,
} from '../services/backup/index.js';
import { createS3Client } from '../services/backup/s3.js';
import { actor, h } from './util.js';

export const backupsRouter = Router();
backupsRouter.use(requireAuth, requireAdmin);

/** Configuración para la pantalla: nunca salen los secretos, solo si están puestos. */
const publicConfig = (cfg = currentBackupConfig()) => ({
  enabled: cfg.enabled, runAt: cfg.runAt, provider: cfg.provider,
  endpoint: cfg.s3.endpoint, region: cfg.s3.region, bucket: cfg.s3.bucket, prefix: cfg.s3.prefix,
  accessKey: cfg.s3.accessKey, forcePathStyle: cfg.s3.forcePathStyle,
  keep: cfg.keep, alertEmail: cfg.alertEmail.join(', '),
  encrypt: cfg.encryptRequested, hasSecret: cfg.hasSecret, hasKey: cfg.hasKey,
  keyCreatedAt: cfg.keyCreatedAt, sources: cfg.sources, envVars: cfg.envVars,
  problems: cfg.problems, configured: s3Configured(cfg), encrypting: encryptionEnabled(cfg),
  maxUploadMb: cfg.maxUploadMb, staleHours: cfg.staleHours,
  updatedAt: cfg.updatedAt, updatedBy: cfg.updatedBy, saved: cfg.saved,
});

// ---------------------------------------------------------------- Estado y listados

backupsRouter.get('/', h(async (_req, res) => {
  const cfg = await loadBackupConfig();
  const [estado, historial] = await Promise.all([backupStatus({ cfg }), listRuns(30)]);
  res.json({ config: publicConfig(cfg), status: estado, runs: historial, providers: PROVIDERS });
}));

/** Copias guardadas en el almacenamiento, agrupadas por día. */
backupsRouter.get('/archivos', h(async (_req, res) => {
  const cfg = currentBackupConfig();
  if (!s3Configured(cfg)) return void res.json({ days: [], total: 0, configured: false });
  const tz = (await getSettings()).timezone;
  const copias = await listS3Backups({ cfg });
  res.json({
    configured: true,
    total: copias.length,
    totalSize: copias.reduce((n, c) => n + (c.size || 0), 0),
    days: groupByDay(copias, tz),
  });
}));

// ---------------------------------------------------------------- Copias

/** Copia ahora y la sube al almacenamiento. */
backupsRouter.post('/ahora', h(async (req, res) => {
  const run = await runS3Backup({ trigger: 'manual', userId: actor(req).id });
  res.json({ ok: true, run });
}));

/** Descarga directa al navegador (sin pasar por el almacenamiento). */
backupsRouter.post('/descargar', h(async (req, res) => {
  const { cifrar } = z.object({ cifrar: z.boolean().default(false) }).parse(req.body ?? {});
  await streamDownload(res, { encrypt: cifrar, userId: actor(req).id });
}));

/** Enlace temporal para bajarse una copia del almacenamiento desde el navegador. */
backupsRouter.get('/archivo', h(async (req, res) => {
  const { key } = z.object({ key: z.string() }).parse(req.query);
  const cfg = currentBackupConfig();
  const { stream, size } = await s3Client(cfg).getObject(assertBackupKey(key, cfg));
  res.setHeader('Content-Type', 'application/octet-stream');
  res.setHeader('Content-Disposition', `attachment; filename="${key.slice(cfg.s3.prefix.length)}"`);
  if (size) res.setHeader('Content-Length', String(size));
  stream.pipe(res);
}));

/** Aplica la retención a mano (normalmente va sola después de cada copia). */
backupsRouter.post('/limpiar', h(async (_req, res) => {
  res.json({ removed: await applyRetention() });
}));

// ---------------------------------------------------------------- Configuración

const formSchema = z.object({
  provider: z.string().optional(),
  endpoint: z.string().optional(), region: z.string().optional(), bucket: z.string().optional(), prefix: z.string().optional(),
  accessKey: z.string().optional(), secretKey: z.string().optional(), forcePathStyle: z.boolean().optional(),
  enabled: z.boolean().optional(), runAt: z.string().optional(),
  keepDaily: z.union([z.number(), z.string()]).optional(),
  keepWeekly: z.union([z.number(), z.string()]).optional(),
  keepMonthly: z.union([z.number(), z.string()]).optional(),
  alertEmail: z.string().optional(), encrypt: z.boolean().optional(), encryptionKey: z.string().optional(),
});

backupsRouter.put('/configuracion', h(async (req, res) => {
  const cfg = await saveBackupSettings(formSchema.parse(req.body ?? {}), { userId: actor(req).id });
  res.json({ ok: true, config: publicConfig(cfg) });
}));

/** Prueba la conexión con lo que hay en el formulario (sin guardar nada). */
backupsRouter.post('/probar', h(async (req, res) => {
  const cfg = currentBackupConfig();
  const { s3 } = parseS3Form(formSchema.parse(req.body ?? {}), cfg);
  res.json(await testS3Connection({ ...s3, fetch: undefined }, { client: s3.secretKey ? createS3Client({ ...s3, timeout: 20_000, retries: 1 }) : undefined }));
}));

/** Genera una clave de cifrado nueva. Se devuelve en claro una sola vez. */
backupsRouter.post('/clave', h(async (req, res) => {
  const key = await generateEncryptionKey({ userId: actor(req).id });
  res.json({ key, config: publicConfig() });
}));

// ---------------------------------------------------------------- Restauración
// Subir el archivo va en su propio router (se monta antes del parser de JSON, como las fotos de la agenda).

export const backupUploadRouter = Router();
backupUploadRouter.use(requireAuth, requireAdmin);

/** Recibe el archivo, lo guarda en una carpeta temporal y lo comprueba sin tocar la base de datos. */
backupUploadRouter.post('/subir', h(async (req, res) => {
  const { token, file, size } = await stageStream(req);
  try {
    const info = await verifyFile(file);
    const name = decodeURIComponent(String(req.get('x-nombre') ?? 'copia')).slice(0, 120);
    saveStagedInfo(token, { ...info, origin: 'subida', name, size });
    res.json({ token, ...info, origin: 'subida', name, size });
  } catch (e) {
    discardStaged(token);
    throw e;
  }
}));

/** Prepara una copia del almacenamiento para restaurarla (la descarga y la comprueba). */
backupsRouter.post('/preparar', h(async (req, res) => {
  const { key } = z.object({ key: z.string() }).parse(req.body ?? {});
  const cfg = currentBackupConfig();
  const { token, file, size } = await stageFromS3(assertBackupKey(key, cfg), { cfg });
  try {
    const info = await verifyFile(file);
    saveStagedInfo(token, { ...info, origin: 's3', name: key.slice(cfg.s3.prefix.length), objectKey: key, size });
    res.json({ token, ...info, origin: 's3', objectKey: key });
  } catch (e) {
    discardStaged(token);
    throw e;
  }
}));

/** Lo que se va a restaurar, para la pantalla de confirmación. */
backupsRouter.get('/restaurar/:token', h(async (req, res) => {
  const info = readStagedInfo(req.params.token);
  if (!info) return void res.status(404).json({ error: 'Esa copia ya no está preparada: vuelve a subirla.' });
  res.json(info);
}));

backupsRouter.delete('/restaurar/:token', h(async (req, res) => {
  discardStaged(req.params.token);
  res.status(204).end();
}));

/** Restaura de verdad. Hay que repetir el nombre de la peluquería para confirmar. */
backupsRouter.post('/restaurar/:token', h(async (req, res) => {
  const { confirmacion } = z.object({ confirmacion: z.string() }).parse(req.body ?? {});
  const file = stagedPath(req.params.token);
  const info = readStagedInfo(req.params.token);
  if (!file || !info) throw backupError('Esa copia ya no está preparada: vuelve a subirla.');
  const s = await getSettings();
  if (confirmacion.trim().toLowerCase() !== s.shopName.trim().toLowerCase()) throw backupError(`Para restaurar hay que escribir «${s.shopName}».`);
  const r = await restoreFile(file, { origin: info.origin === 's3' ? 's3' : 'subida', objectKey: info.objectKey ?? null, userId: actor(req).id });
  discardStaged(req.params.token);
  res.json({ ok: true, ...r });
}));
