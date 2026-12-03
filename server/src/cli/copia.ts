#!/usr/bin/env node
// Hace una copia de seguridad completa de la base de datos.
// Uso: npm run copia -- [--archivo ruta] [--subir] [--sin-cifrar]
//   (sin opciones)   guarda ./peluqueria-AAAAMMDDTHHMMSSZ.peluqueria-backup en la carpeta actual
//   --archivo ruta   guarda la copia en esa ruta
//   --subir          la sube al almacenamiento configurado y aplica la retención; con --archivo hace las dos cosas
//   --sin-cifrar     el archivo local va sin cifrar aunque haya clave (lo que se sube siempre se cifra si hay clave)
import path from 'node:path';
import { prisma } from '../lib/db.js';
import { backupFileName, encryptionEnabled, loadBackupConfig, runFileBackup, runS3Backup } from '../services/backup/index.js';

const args = process.argv.slice(2);
const i = args.findIndex((a) => a === '--archivo' || a === '--out');
const out = i >= 0 ? args[i + 1] : null;
const subir = args.includes('--subir');
const sinCifrar = args.includes('--sin-cifrar');
if (i >= 0 && (!out || out.startsWith('--'))) {
  console.error('Uso: npm run copia -- [--archivo ruta] [--subir] [--sin-cifrar]');
  process.exit(1);
}
const mb = (n: number) => `${(n / 1048576).toLocaleString('es-ES', { maximumFractionDigits: 1 })} MB`;

try {
  await loadBackupConfig(); // la configuración de la pantalla (o las variables BACKUP_*)
  if (out || !subir) {
    const encrypt = encryptionEnabled() && !sinCifrar;
    const file = path.resolve(out || backupFileName(new Date(), encrypt));
    const r = await runFileBackup(file, { encrypt });
    console.log(`Copia guardada en ${r.file} · ${mb(r.size)} · ${r.summary.total.toLocaleString('es-ES')} registros${encrypt ? ' · cifrada' : ''}`);
  }
  if (subir) {
    const r = await runS3Backup({ trigger: 'cli' });
    console.log(`Copia subida: ${r.objectKey} · ${mb(r.sizeBytes)}${r.removed.length ? ` · ${r.removed.length} copia(s) antigua(s) borrada(s)` : ''}`);
  }
} catch (e) {
  console.error('Error en la copia de seguridad:', (e as Error).message);
  process.exitCode = 1;
} finally {
  await prisma.$disconnect();
}
