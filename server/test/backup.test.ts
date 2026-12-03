// Copias de seguridad: formato, cifrado, retención, configuración y firma del almacenamiento.
import zlib from 'node:zlib';
import { Readable, Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { execSync } from 'node:child_process';
import { rmSync } from 'node:fs';
import { describe, expect, it, beforeAll } from 'vitest';

process.env.DATABASE_URL = 'file:./backup-test.db';
process.env.NODE_ENV = 'test';
process.env.JWT_SECRET = 'secreto-de-pruebas';
rmSync('prisma/backup-test.db', { force: true });
execSync('npx prisma db push --skip-generate', { stdio: 'ignore', env: process.env });

const { prisma } = await import('../src/lib/db.js');
const { createEncryptStream, createDecryptStream, sealSecret, openSecret, generateBackupKey, isEncrypted } = await import('../src/services/backup/crypto.js');
const { planRetention } = await import('../src/services/backup/retention.js');
const { exportBackup, readBackup, modelOrder, encodeRow, decodeRow } = await import('../src/services/backup/format.js');
const { buildBackupConfig, parseSettingsForm, normalizeEndpoint, normalizePrefix, guessProvider } = await import('../src/services/backup/settings.js');
const { signRequest, xmlValue, xmlBlocks } = await import('../src/services/backup/s3.js');
const { exportToSink, backupFileName, dateFromName, groupByDay } = await import('../src/services/backup/index.js');

/** Recoge en memoria lo que se escriba en el destino. */
const sink = () => {
  const chunks: Buffer[] = [];
  const w = new Writable({ write(c, _e, cb) { chunks.push(Buffer.from(c)); cb(); } });
  return { w, buffer: () => Buffer.concat(chunks) };
};

const leer = async (buf: Buffer, key?: string) => {
  const partes: Buffer[] = [];
  const salida = new Writable({ write(c, _e, cb) { partes.push(Buffer.from(c)); cb(); } });
  const pasos = [Readable.from(buf), ...(key ? [createDecryptStream(key)] : []), zlib.createGunzip(), salida] as [Readable, ...Writable[]];
  await pipeline(...(pasos as unknown as [Readable, Writable]));
  return Readable.from(Buffer.concat(partes));
};

beforeAll(async () => {
  const s = await prisma.service.create({ data: { name: 'Corte', priceCents: 1500 } });
  const u = await prisma.user.create({ data: { name: 'Ana', email: 'ana@test.es', avatar: Buffer.from('foto-de-prueba'), avatarMime: 'image/jpeg' } });
  const start = new Date('2027-01-15T10:00:00.000Z');
  await prisma.appointment.create({
    data: { clientId: u.id, serviceId: s.id, startAt: start, endAt: new Date(start.getTime() + 1_800_000), priceCents: 1500, paymentMethod: 'cash' },
  });
});

describe('formato de la copia', () => {
  it('exporta todas las tablas, en orden de dependencias, y se vuelve a leer igual', async () => {
    const orden = modelOrder();
    // Un cliente va antes que su cita: si no, al restaurar fallaría la clave ajena.
    expect(orden.indexOf('User')).toBeLessThan(orden.indexOf('Appointment'));
    expect(orden.indexOf('Service')).toBeLessThan(orden.indexOf('Appointment'));

    const lineas: string[] = [];
    const resumen = await exportBackup((l) => { lineas.push(l); });
    expect(resumen.tables.User).toBe(1);
    expect(resumen.tables.Appointment).toBe(1);
    expect(resumen.total).toBe(Object.values(resumen.tables).reduce((a, b) => a + b, 0));

    const cabecera = JSON.parse(lineas[0]);
    expect(cabecera.format).toBe('peluqueria-backup');
    expect(cabecera.models).toEqual(orden);

    const filas: Array<[string, Record<string, unknown>]> = [];
    const { header, summary } = await readBackup(Readable.from(lineas.join('')), (m, r) => { filas.push([m, r]); });
    expect(header.version).toBe(1);
    expect(summary.total).toBe(resumen.total);
    // La foto vuelve como los mismos bytes.
    const ana = filas.find(([m]) => m === 'User')![1];
    expect(Buffer.isBuffer(ana.avatar)).toBe(true);
    expect((ana.avatar as Buffer).toString()).toBe('foto-de-prueba');
  });

  it('avisa si la copia está cortada o no es nuestra', async () => {
    const lineas: string[] = [];
    await exportBackup((l) => { lineas.push(l); });
    const sinFinal = lineas.slice(0, -1).join('');
    await expect(readBackup(Readable.from(sinFinal))).rejects.toThrow(/incompleta/i);
    await expect(readBackup(Readable.from('{"format":"otra-cosa"}\n'))).rejects.toThrow(/no es una copia/i);
    const faltanFilas = [lineas[0], lineas.at(-1)!].join('');
    await expect(readBackup(Readable.from(faltanFilas))).rejects.toThrow(/incompleta/i);
  });

  it('los binarios y las fechas van y vuelven', () => {
    const row = { a: Buffer.from('hola'), b: new Date('2027-01-01T00:00:00.000Z'), c: null, d: 3 };
    const enc = encodeRow(row);
    expect(enc.a).toEqual({ $b64: Buffer.from('hola').toString('base64') });
    expect(enc.b).toBe('2027-01-01T00:00:00.000Z');
    const dec = decodeRow(JSON.parse(JSON.stringify(enc)));
    expect((dec.a as Buffer).toString()).toBe('hola');
    expect(dec.b).toBe('2027-01-01T00:00:00.000Z'); // Prisma acepta la fecha en ISO
  });
});

describe('copia completa', () => {
  it('se escribe comprimida y se puede volver a leer', async () => {
    const s = sink();
    const { summary, size } = await exportToSink(s.w);
    const buf = s.buffer();
    expect(size).toBe(buf.length);
    expect(buf.subarray(0, 2)).toEqual(Buffer.from([0x1f, 0x8b])); // gzip
    const { summary: leido } = await readBackup(await leer(buf));
    expect(leido.total).toBe(summary.total);
  });

  it('cifrada: no se lee sin la clave y sí con ella', async () => {
    const key = generateBackupKey();
    const s = sink();
    await exportToSink(s.w, { encrypt: true, key });
    const buf = s.buffer();
    expect(isEncrypted(buf.subarray(0, 8))).toBe(true);
    expect(buf.includes(Buffer.from('peluqueria-backup'))).toBe(false); // no hay nada en claro
    const { summary } = await readBackup(await leer(buf, key));
    expect(summary.total).toBeGreaterThan(0);
    await expect(leer(buf, generateBackupKey())).rejects.toThrow(/clave de cifrado no es la/i);
  });

  it('se guarda en un archivo local (lo que usa el comando de terminal)', async () => {
    const { runFileBackup, listRuns } = await import('../src/services/backup/index.js');
    const { mkdtempSync, statSync } = await import('node:fs');
    const os = await import('node:os');
    const path = await import('node:path');
    const file = path.join(mkdtempSync(path.join(os.tmpdir(), 'copia-cli-')), 'copia.peluqueria-backup');
    const r = await runFileBackup(file, { encrypt: false });
    expect(statSync(file).size).toBe(r.size);
    expect(r.summary.total).toBeGreaterThan(0);
    const ultima = (await listRuns(1))[0];
    expect(ultima.destination).toBe('archivo');
    expect(ultima.trigger).toBe('cli');
    expect(ultima.status).toBe('ok');
  });

  it('el nombre del archivo lleva la fecha y se puede volver a leer', () => {
    const d = new Date('2026-12-03T04:00:00.000Z');
    expect(backupFileName(d)).toBe('peluqueria-20261203T040000Z.peluqueria-backup');
    expect(backupFileName(d, true).endsWith('.enc')).toBe(true);
    expect(dateFromName(`copias/${backupFileName(d, true)}`)?.toISOString()).toBe(d.toISOString());
    expect(dateFromName('otra-cosa.zip')).toBeNull();
  });
});

describe('restaurar', () => {
  const tmp = async (buf: Buffer) => {
    const { writeFileSync, mkdtempSync } = await import('node:fs');
    const os = await import('node:os');
    const path = await import('node:path');
    const file = path.join(mkdtempSync(path.join(os.tmpdir(), 'copia-')), 'copia.bin');
    writeFileSync(file, buf);
    return file;
  };

  it('deja la base exactamente como estaba, aunque se haya cambiado todo', async () => {
    const { verifyFile, restoreFile } = await import('../src/services/backup/index.js');
    const antes = {
      usuarios: await prisma.user.findMany({ orderBy: { id: 'asc' }, omit: { avatar: false } }),
      citas: await prisma.appointment.findMany({ orderBy: { id: 'asc' } }),
      servicios: await prisma.service.findMany({ orderBy: { id: 'asc' } }),
    };

    // Copia sin cifrar, guardada en un archivo como lo haría la pantalla
    const s = sink();
    await exportToSink(s.w);
    const file = await tmp(s.buffer());

    // Se comprueba antes de tocar nada
    const info = await verifyFile(file);
    expect(info.encrypted).toBe(false);
    expect(info.summary.total).toBeGreaterThan(0);
    expect(info.preserved).toContain('BackupSettings');

    // Se destroza la base: se borran citas, se cambia un nombre y se añade un cliente que no estaba
    await prisma.appointment.deleteMany({});
    await prisma.user.update({ where: { id: antes.usuarios[0].id }, data: { name: 'NOMBRE CAMBIADO' } });
    const intruso = await prisma.user.create({ data: { name: 'No debería seguir aquí', email: 'intruso@test.es' } });
    // Y se configuran las copias: esto NO se restaura
    await prisma.backupSettings.upsert({ where: { id: 1 }, create: { id: 1, bucket: 'mi-bucket' }, update: { bucket: 'mi-bucket' } });

    const r = await restoreFile(file, { origin: 'subida' });
    expect(r.restored.User).toBe(antes.usuarios.length);
    expect(r.restored.Appointment).toBe(antes.citas.length);

    const despues = {
      usuarios: await prisma.user.findMany({ orderBy: { id: 'asc' }, omit: { avatar: false } }),
      citas: await prisma.appointment.findMany({ orderBy: { id: 'asc' } }),
      servicios: await prisma.service.findMany({ orderBy: { id: 'asc' } }),
    };
    expect(despues.usuarios).toEqual(antes.usuarios); // incluida la foto
    expect(despues.citas).toEqual(antes.citas);
    expect(despues.servicios).toEqual(antes.servicios);
    expect(despues.usuarios.find((u) => u.id === intruso.id)).toBeUndefined();
    // La configuración de las copias de esta instalación se conserva
    expect((await prisma.backupSettings.findUnique({ where: { id: 1 } }))?.bucket).toBe('mi-bucket');
    // Y queda anotado en el historial
    const { listRuns } = await import('../src/services/backup/index.js');
    const ultima = (await listRuns(1))[0];
    expect(ultima.kind).toBe('restauracion');
    expect(ultima.status).toBe('ok');
  });

  it('restaura una copia cifrada y rechaza la que no se puede abrir o está dañada', async () => {
    const { verifyFile, restoreFile } = await import('../src/services/backup/index.js');
    const key = generateBackupKey();
    const s = sink();
    await exportToSink(s.w, { encrypt: true, key });
    const file = await tmp(s.buffer());

    expect((await verifyFile(file, { key })).encrypted).toBe(true);
    await expect(verifyFile(file, { key: generateBackupKey() })).rejects.toThrow(/clave de cifrado/i);
    await expect(verifyFile(file, { key: '' })).rejects.toThrow(/cifrada y no hay clave/i);

    const antes = await prisma.appointment.count();
    await prisma.appointment.deleteMany({});
    await restoreFile(file, { origin: 'subida', key });
    expect(await prisma.appointment.count()).toBe(antes);

    // Un archivo que no es una copia nuestra
    const basura = await tmp(zlib.gzipSync(Buffer.from('{"format":"otra-cosa"}\n')));
    await expect(verifyFile(basura)).rejects.toThrow(/no es una copia/i);
  });

  it('si la copia está cortada no se toca la base', async () => {
    const { restoreFile } = await import('../src/services/backup/index.js');
    const lineas: string[] = [];
    await exportBackup((l) => { lineas.push(l); });
    const cortada = await tmp(zlib.gzipSync(Buffer.from(lineas.slice(0, -1).join(''))));
    const antes = await prisma.appointment.count();
    await expect(restoreFile(cortada, { origin: 'subida' })).rejects.toThrow(/incompleta/i);
    expect(await prisma.appointment.count()).toBe(antes); // la transacción se deshace
  });
});

describe('retención', () => {
  const dias = (n: number) => new Date(`2026-11-${String(n).padStart(2, '0')}T04:00:00Z`);

  it('guarda una por día, semana y mes, y nunca borra la última', () => {
    const items = Array.from({ length: 30 }, (_, i) => ({ key: `c-${i + 1}`, date: dias(i + 1) }));
    const { keep, remove } = planRetention(items, { daily: 7, weekly: 2, monthly: 1, tz: 'Europe/Madrid' });
    expect(keep).toContain('c-30'); // la más reciente
    expect(keep.length + remove.length).toBe(items.length);
    expect(keep.length).toBeLessThan(items.length);
    // Los 7 últimos días están todos
    for (const i of [24, 25, 26, 27, 28, 29, 30]) expect(keep).toContain(`c-${i}`);
  });

  it('con varias copias el mismo día se queda la última', () => {
    const items = [
      { key: 'a', date: new Date('2026-11-10T04:00:00Z') },
      { key: 'b', date: new Date('2026-11-10T16:00:00Z') },
    ];
    const { keep, remove } = planRetention(items, { daily: 7, weekly: 0, monthly: 0 });
    expect(keep).toEqual(['b']);
    expect(remove).toEqual(['a']);
  });

  it('si no hay copias nuevas, no se borran las viejas por el paso del tiempo', () => {
    const items = [{ key: 'vieja', date: new Date('2020-01-01T04:00:00Z') }];
    expect(planRetention(items, { daily: 1, weekly: 1, monthly: 1 }).remove).toEqual([]);
  });
});

describe('configuración', () => {
  it('manda lo guardado, luego el entorno y luego el valor por defecto', () => {
    const env = { BACKUP_S3_BUCKET: 'del-entorno', BACKUP_KEEP_DAILY: '3' } as NodeJS.ProcessEnv;
    const cfg = buildBackupConfig(null, { env, secret: 'x' });
    expect(cfg.s3.bucket).toBe('del-entorno');
    expect(cfg.sources.bucket).toBe('env');
    expect(cfg.keep.daily).toBe(3);
    expect(cfg.keep.weekly).toBe(8); // por defecto
    expect(cfg.sources.keepWeekly).toBe('default');
    expect(cfg.runAt).toBe('04:00');

    const row = { bucket: 'el-guardado', keepDaily: 5, runAt: '23:30' } as never;
    const cfg2 = buildBackupConfig(row, { env, secret: 'x' });
    expect(cfg2.s3.bucket).toBe('el-guardado');
    expect(cfg2.sources.bucket).toBe('db');
    expect(cfg2.keep.daily).toBe(5);
    expect(cfg2.runAt).toBe('23:30');
  });

  it('los secretos se guardan cifrados y no se pueden leer con otro JWT_SECRET', () => {
    const sealed = sealSecret('clave-secreta-de-s3', 'secreto-1');
    expect(sealed.startsWith('pas1:')).toBe(true);
    expect(sealed).not.toContain('clave-secreta-de-s3');
    expect(openSecret(sealed, 'secreto-1')).toBe('clave-secreta-de-s3');
    expect(() => openSecret(sealed, 'otro-secreto')).toThrow();
    // Con la clave mal, la configuración lo avisa en vez de romperse
    const cfg = buildBackupConfig({ secretKeyEnc: sealed } as never, { env: {} as NodeJS.ProcessEnv, secret: 'otro' });
    expect(cfg.problems[0]).toMatch(/JWT_SECRET/);
  });

  it('valida el formulario', () => {
    const base = buildBackupConfig(null, { env: {} as NodeJS.ProcessEnv, secret: 'x' });
    const bueno = parseSettingsForm(
      { provider: 'idrive', endpoint: 'xx.us-east-1.idrivee2-10.com', bucket: 'copias', prefix: '/peluqueria', accessKey: 'AK', secretKey: 'SK', runAt: '03:15', keepDaily: 7, keepWeekly: 4, keepMonthly: 6, alertEmail: 'a@b.es, c@d.es', enabled: true },
      base, { secret: 'x' },
    );
    expect(bueno.values.endpoint).toBe('https://xx.us-east-1.idrivee2-10.com');
    expect(bueno.values.prefix).toBe('peluqueria/');
    expect(bueno.values.alertEmail).toBe('a@b.es, c@d.es');
    expect(String(bueno.values.secretKeyEnc).startsWith('pas1:')).toBe(true);

    const malo = (body: Record<string, unknown>) => () => parseSettingsForm({ endpoint: 'https://s3.test', bucket: 'copias', accessKey: 'a', secretKey: 's', runAt: '03:00', keepDaily: 1, keepWeekly: 1, keepMonthly: 1, ...body }, base, { secret: 'x' });
    expect(malo({ runAt: '25:00' })).toThrow(/hora/i);
    expect(malo({ keepDaily: -1 })).toThrow(/entero/i);
    expect(malo({ alertEmail: 'esto-no-es-un-email' })).toThrow(/no es válido/i);
    expect(malo({ encrypt: true })).toThrow(/clave/i); // cifrar sin clave
    expect(malo({ encryptionKey: 'corta' })).toThrow(/16 caracteres/i);
    expect(malo({ bucket: 'MAL/BUCKET' })).toThrow(/bucket/i);
    expect(malo({ endpoint: 'no es una url' })).toThrow(/endpoint/i);
  });

  it('normaliza endpoint y prefijo, y adivina el proveedor', () => {
    expect(normalizeEndpoint('s3.ejemplo.com/')).toBe('https://s3.ejemplo.com');
    expect(normalizePrefix('copias')).toBe('copias/');
    expect(normalizePrefix('/copias/')).toBe('copias/');
    expect(guessProvider('https://x.us-east-1.idrivee2-10.com')).toBe('idrive');
    expect(guessProvider('https://eu-central-2.storage.impossibleapi.net')).toBe('impossible');
    expect(guessProvider('https://s3.amazonaws.com')).toBe('otro');
  });
});

describe('copia al almacenamiento, de principio a fin', () => {
  /** Almacenamiento compatible con S3 de mentira, en memoria, para probar el camino completo. */
  const fakeS3 = async () => {
    const objetos = new Map<string, Buffer>();
    const firmadas: string[] = [];
    const { createServer } = await import('node:http');
    const server = createServer(async (req, res) => {
      firmadas.push(String(req.headers.authorization || ''));
      const url = new URL(req.url!, 'http://x');
      const key = decodeURIComponent(url.pathname.replace(/^\/copias\/?/, ''));
      const cuerpo: Buffer[] = [];
      for await (const c of req) cuerpo.push(c as Buffer);
      if (req.method === 'PUT') { objetos.set(key, Buffer.concat(cuerpo)); res.setHeader('etag', '"abc"'); return void res.end(); }
      if (req.method === 'DELETE') { objetos.delete(key); return void res.end(); }
      if (req.method === 'GET' && url.searchParams.get('list-type') === '2') {
        const prefix = url.searchParams.get('prefix') ?? '';
        const items = [...objetos.entries()].filter(([k]) => k.startsWith(prefix));
        res.setHeader('content-type', 'application/xml');
        return void res.end(`<ListBucketResult><IsTruncated>false</IsTruncated>${items.map(([k, v]) =>
          `<Contents><Key>${k}</Key><Size>${v.length}</Size><LastModified>${new Date().toISOString()}</LastModified></Contents>`).join('')}</ListBucketResult>`);
      }
      if (req.method === 'GET') {
        const dato = objetos.get(key);
        if (!dato) { res.statusCode = 404; return void res.end('<Error><Code>NoSuchKey</Code></Error>'); }
        return void res.end(dato);
      }
      res.statusCode = 400;
      res.end();
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const port = (server.address() as { port: number }).port;
    return { objetos, firmadas, port, close: () => new Promise<void>((r) => { server.close(() => r()); }) };
  };

  it('sube la copia, la lista, la descarga y aplica la retención', async () => {
    const s3 = await fakeS3();
    const { runS3Backup, listS3Backups, applyRetention, s3Client, backupStatus } = await import('../src/services/backup/index.js');
    const { buildBackupConfig } = await import('../src/services/backup/settings.js');
    const cfg = buildBackupConfig(
      { endpoint: `http://127.0.0.1:${s3.port}`, bucket: 'copias', prefix: 'peluqueria/', accessKey: 'AK', secretKeyEnc: null, forcePathStyle: true, enabled: true } as never,
      { env: { BACKUP_S3_SECRET_KEY: 'SK' } as NodeJS.ProcessEnv, secret: 'x' },
    );
    try {
      const run = await runS3Backup({ trigger: 'manual', cfg });
      expect(run.status).toBe('ok');
      expect(run.totalRows).toBeGreaterThan(0);
      // Se ha subido con el nombre esperado y va firmado
      const subidas = [...s3.objetos.keys()];
      expect(subidas).toHaveLength(1);
      expect(subidas[0]).toMatch(/^peluqueria\/peluqueria-\d{8}T\d{6}Z\.peluqueria-backup$/);
      expect(s3.firmadas.every((a) => a.startsWith('AWS4-HMAC-SHA256 Credential=AK/'))).toBe(true);

      // El contenido subido es la copia de verdad
      const { summary } = await readBackup(await leer(s3.objetos.get(subidas[0])!));
      expect(summary.total).toBe(run.totalRows);

      // Listado y descarga
      const lista = await listS3Backups({ cfg });
      expect(lista).toHaveLength(1);
      expect(lista[0].encrypted).toBe(false);
      const { stream } = await s3Client(cfg).getObject(lista[0].key);
      const trozos: Buffer[] = [];
      for await (const c of stream) trozos.push(c as Buffer);
      expect(Buffer.concat(trozos).length).toBe(run.sizeBytes);

      // El historial lo refleja
      const estado = await backupStatus({ cfg });
      expect(estado.state).toBe('ok');

      // Retención: con copias viejas de sobra, se borran las que no toca guardar
      for (const d of ['20260101T040000Z', '20260102T040000Z', '20260103T040000Z']) s3.objetos.set(`peluqueria/peluqueria-${d}.peluqueria-backup`, Buffer.from('vieja'));
      const borradas = await applyRetention({ cfg: { ...cfg, keep: { daily: 1, weekly: 0, monthly: 0 } } });
      expect(borradas.length).toBe(3); // se queda solo la de hoy
      expect([...s3.objetos.keys()]).toEqual(subidas);
    } finally {
      await s3.close();
    }
  });

  it('si el almacenamiento falla, la copia queda marcada con error y avisa por correo', async () => {
    const { runS3Backup, listRuns } = await import('../src/services/backup/index.js');
    const { buildBackupConfig } = await import('../src/services/backup/settings.js');
    const { simulados } = await import('../src/notifications/email.js');
    simulados.length = 0;
    const cfg = buildBackupConfig(
      { endpoint: 'http://127.0.0.1:9', bucket: 'copias', prefix: 'peluqueria/', accessKey: 'AK', forcePathStyle: true, alertEmail: 'jefe@peluqueria.test' } as never,
      { env: { BACKUP_S3_SECRET_KEY: 'SK' } as NodeJS.ProcessEnv, secret: 'x' },
    );
    await expect(runS3Backup({ trigger: 'programada', cfg })).rejects.toThrow();
    const ultima = (await listRuns(1))[0];
    expect(ultima.status).toBe('error');
    expect(ultima.error).toBeTruthy();
    expect(simulados.some((m) => m.to === 'jefe@peluqueria.test' && /ERROR/i.test(m.subject))).toBe(true);
  }, 30_000);
});

describe('almacenamiento S3', () => {
  it('firma como AWS SigV4', () => {
    // Ejemplo de la documentación de AWS (GET con un parámetro), para comprobar la firma paso a paso.
    const url = new URL('https://examplebucket.s3.amazonaws.com/test.txt');
    const h = signRequest({
      method: 'GET', url, accessKey: 'AKIAIOSFODNN7EXAMPLE', secretKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
      region: 'us-east-1', date: new Date('2013-05-24T00:00:00Z'),
    });
    expect(h['x-amz-date']).toBe('20130524T000000Z');
    expect(h.Authorization).toContain('Credential=AKIAIOSFODNN7EXAMPLE/20130524/us-east-1/s3/aws4_request');
    expect(h.Authorization).toMatch(/Signature=[a-f0-9]{64}$/);
    // La misma petición firmada dos veces con la misma fecha da la misma firma
    const h2 = signRequest({ method: 'GET', url, accessKey: 'AKIAIOSFODNN7EXAMPLE', secretKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY', region: 'us-east-1', date: new Date('2013-05-24T00:00:00Z') });
    expect(h2.Authorization).toBe(h.Authorization);
  });

  it('lee el XML de las respuestas', () => {
    const xml = `<?xml version="1.0"?><ListBucketResult><IsTruncated>false</IsTruncated>
      <Contents><Key>peluqueria/a.backup</Key><Size>120</Size><LastModified>2026-12-01T04:00:00.000Z</LastModified></Contents>
      <Contents><Key>peluqueria/b &amp; c.backup</Key><Size>7</Size></Contents></ListBucketResult>`;
    expect(xmlValue(xml, 'IsTruncated')).toBe('false');
    const bloques = xmlBlocks(xml, 'Contents');
    expect(bloques).toHaveLength(2);
    expect(xmlValue(bloques[1], 'Key')).toBe('peluqueria/b & c.backup');
  });

  it('agrupa las copias por día de la peluquería', () => {
    const objetos = [
      { date: new Date('2026-12-02T23:30:00Z'), size: 10 }, // ya es día 3 en Madrid
      { date: new Date('2026-12-02T04:00:00Z'), size: 20 },
      { date: new Date('2026-12-01T04:00:00Z'), size: 30 },
    ];
    const dias = groupByDay(objetos, 'Europe/Madrid');
    expect(dias.map((d) => d.day)).toEqual(['2026-12-03', '2026-12-02', '2026-12-01']);
    expect(dias[0].size).toBe(10);
  });
});
