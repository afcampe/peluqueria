#!/usr/bin/env node
// Restaura una copia de seguridad en la base de datos configurada. BORRA lo que haya.
// Uso: npm run restaurar -- <archivo> [--si]
// Primero comprueba el archivo entero sin tocar nada y enseña un resumen; después pide escribir RESTAURAR
// (con --si no pregunta). Todo va en una transacción: si algo falla, la base se queda como estaba.
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline/promises';
import { prisma } from '../lib/db.js';
import { loadBackupConfig, restoreFile, verifyFile } from '../services/backup/index.js';

const args = process.argv.slice(2);
const si = args.includes('--si') || args.includes('-s');
const file = args.find((a) => !a.startsWith('-'));
if (!file) { console.error('Uso: npm run restaurar -- <archivo> [--si]'); process.exit(1); }
if (!fs.existsSync(file)) { console.error(`No existe el archivo ${file}`); process.exit(1); }

try {
  await loadBackupConfig();
  console.log(`Base de datos de destino: ${String(process.env.DATABASE_URL ?? '').replace(/\/\/[^@]*@/, '//***@')}`);
  console.log('Comprobando la copia…');
  const s = await verifyFile(file);
  const tablas = Object.entries(s.summary.tables).filter(([, n]) => n > 0).sort((a, b) => b[1] - a[1]);
  console.log(`Copia del ${new Date(s.header.createdAt).toLocaleString('es-ES')} · ${tablas.length} tablas · ${s.summary.total.toLocaleString('es-ES')} registros${s.encrypted ? ' · cifrada' : ''}`);
  for (const [t, n] of tablas) console.log(`  ${t.padEnd(24)} ${String(n).padStart(8)}`);
  console.log(`No se tocan: ${s.preserved.join(', ')} (la configuración de las copias de esta instalación).`);
  if (!si) {
    // Sin terminal (script, cron) no se puede preguntar: mejor parar que restaurar por error.
    if (!process.stdin.isTTY) { console.error('No hay terminal para confirmar. Repite con --si si de verdad quieres restaurar.'); process.exit(1); }
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    const respuesta = await rl.question('\nSe BORRARÁ toda la información actual y se sustituirá por la de la copia.\nEscribe RESTAURAR para continuar: ');
    rl.close();
    if (respuesta.trim() !== 'RESTAURAR') { console.log('Cancelado. No se ha tocado nada.'); process.exit(0); }
  }
  console.log('Restaurando…');
  const r = await restoreFile(file, { origin: 'archivo', objectKey: path.basename(file), trigger: 'cli' });
  const total = Object.values(r.restored).reduce((a, b) => a + b, 0);
  console.log(`Restaurada: ${total.toLocaleString('es-ES')} registros. Reinicia el servidor si estaba en marcha.`);
} catch (e) {
  console.error('Error en la restauración:', (e as Error).message);
  process.exitCode = 1;
} finally {
  await prisma.$disconnect();
}
