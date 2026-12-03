// Formato de las copias de seguridad: NDJSON (una línea por registro) comprimido con gzip y, si se quiere, cifrado.
//
//   {"format":"peluqueria-backup","version":1,"createdAt":"…","models":[…]}   ← cabecera
//   {"m":"User","r":{…}}                                                      ← un registro
//   …
//   {"end":true,"total":1234,"tables":{"User":42,…}}                          ← resumen final
//
// Se exporta tabla por tabla con Prisma, así que vale igual para SQLite y para PostgreSQL. Los campos binarios
// (las fotos de perfil) viajan como {"$b64":"…"} y las fechas en ISO. Las tablas van en orden de dependencias
// (primero las que no dependen de nadie) para poder restaurarlas en ese mismo orden.
import { Prisma } from '@prisma/client';
import { OMITTED, prisma as appPrisma } from '../../lib/db.js';
import { HttpError } from '../../lib/errors.js';

export const FORMAT = 'peluqueria-backup';
export const VERSION = 1;
export const EXTENSION = '.peluqueria-backup';

/** Error de copia de seguridad: el mensaje se le enseña al administrador tal cual. */
export const backupError = (message: string) => new HttpError(400, message, 'BACKUP');

type Db = typeof appPrisma;
type Delegate = { findMany: (args: unknown) => Promise<Record<string, unknown>[]>; count: () => Promise<number> };

const models = Prisma.dmmf.datamodel.models;

/** Nombre del campo identificador de un modelo (todos los del proyecto tienen uno). */
function idField(model: (typeof models)[number]) {
  const id = model.fields.find((f) => f.isId);
  if (!id) throw backupError(`La tabla ${model.name} no tiene identificador y no se puede copiar.`);
  return id.name;
}

/** Nombre del delegado de Prisma para un modelo: User → user. */
const delegateName = (name: string) => name.charAt(0).toLowerCase() + name.slice(1);

/**
 * Deshace las omisiones del cliente (lib/db.ts) para que la copia lleve también esos campos,
 * como la foto de perfil, que no se carga en los listados normales.
 */
function omitNothing(model: string) {
  const omitted = (OMITTED as Record<string, Record<string, boolean>>)[delegateName(model)];
  if (!omitted) return {};
  return { omit: Object.fromEntries(Object.keys(omitted).map((f) => [f, false])) };
}

/**
 * Tablas en orden de dependencias: una tabla va después de aquellas a las que apunta.
 * Así la restauración puede insertarlas en este orden sin romper las claves ajenas.
 */
export function modelOrder(): string[] {
  const deps = new Map<string, Set<string>>();
  for (const m of models) {
    const set = new Set<string>();
    for (const f of m.fields) {
      if (f.kind === 'object' && f.relationFromFields?.length && f.type !== m.name) set.add(f.type);
    }
    deps.set(m.name, set);
  }
  const out: string[] = [];
  const pending = new Set(deps.keys());
  while (pending.size) {
    const libres = [...pending].filter((n) => [...deps.get(n)!].every((d) => !pending.has(d)));
    // Si hubiera un ciclo, se saca el primero para no quedarse colgado.
    const tanda = libres.length ? libres : [[...pending][0]];
    for (const n of tanda.sort()) { out.push(n); pending.delete(n); }
  }
  return out;
}

/** Convierte lo que no entiende JSON: binarios a base64 y fechas a ISO. */
export function encodeRow(row: Record<string, unknown>) {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(row)) {
    if (v instanceof Date) out[k] = v.toISOString();
    else if (Buffer.isBuffer(v)) out[k] = { $b64: v.toString('base64') };
    else if (v instanceof Uint8Array) out[k] = { $b64: Buffer.from(v).toString('base64') };
    else out[k] = v;
  }
  return out;
}

/** Deshace encodeRow: deja los binarios como Buffer y las fechas como string ISO (Prisma las acepta). */
export function decodeRow(row: Record<string, unknown>) {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(row)) {
    const b64 = v && typeof v === 'object' && '$b64' in (v as object) ? (v as { $b64: string }).$b64 : null;
    out[k] = b64 === null ? v : Buffer.from(b64, 'base64');
  }
  return out;
}

export interface BackupSummary { total: number; tables: Record<string, number> }

/**
 * Escribe la copia entera llamando a `write` línea a línea (NDJSON).
 * Lee cada tabla por bloques para no cargarla entera en memoria.
 */
export async function exportBackup(write: (line: string) => Promise<void> | void, { db = appPrisma as Db, chunk = 500 } = {}): Promise<BackupSummary> {
  const order = modelOrder();
  await write(`${JSON.stringify({ format: FORMAT, version: VERSION, createdAt: new Date().toISOString(), models: order })}\n`);
  const tables: Record<string, number> = {};
  let total = 0;
  for (const name of order) {
    const model = models.find((m) => m.name === name)!;
    const id = idField(model);
    const delegate = (db as unknown as Record<string, Delegate>)[delegateName(name)];
    if (!delegate) continue; // modelo sin delegado (no debería pasar)
    let cursor: unknown = null;
    let n = 0;
    for (;;) {
      const page = await delegate.findMany({
        take: chunk,
        orderBy: { [id]: 'asc' },
        ...omitNothing(name),
        ...(cursor ? { cursor: { [id]: cursor }, skip: 1 } : {}),
      });
      if (!page.length) break;
      for (const row of page) await write(`${JSON.stringify({ m: name, r: encodeRow(row) })}\n`);
      n += page.length;
      cursor = page[page.length - 1][id];
      if (page.length < chunk) break;
    }
    tables[name] = n;
    total += n;
  }
  await write(`${JSON.stringify({ end: true, total, tables })}\n`);
  return { total, tables };
}

/**
 * Tablas que NO se restauran: se conserva lo que haya en esta instalación. Si se restaurara la
 * configuración de las copias de una instalación antigua, se perdería el acceso al almacenamiento.
 */
export const PRESERVED = ['BackupSettings', 'BackupRun'];

export interface BackupHeader { format: string; version: number; createdAt: string; models: string[] }

/**
 * Recorre una copia ya descomprimida y descifrada, línea a línea.
 * Llama a `onRow` con cada registro y devuelve la cabecera y el resumen final.
 */
export async function readBackup(
  source: AsyncIterable<Buffer | string>,
  onRow?: (model: string, row: Record<string, unknown>) => Promise<void> | void,
): Promise<{ header: BackupHeader; summary: BackupSummary; counted: Record<string, number> }> {
  let header: BackupHeader | null = null;
  let summary: BackupSummary | null = null;
  const counted: Record<string, number> = {};
  let rest = '';
  let lineNo = 0;

  const handle = async (line: string) => {
    if (!line.trim()) return;
    lineNo++;
    let obj: Record<string, unknown>;
    try { obj = JSON.parse(line); } catch {
      throw backupError(`La copia está dañada: la línea ${lineNo} no es válida.`);
    }
    if (!header) {
      if (obj.format !== FORMAT) throw backupError('El archivo no es una copia de seguridad de la peluquería.');
      if (Number(obj.version) > VERSION) throw backupError(`La copia es de una versión más nueva de la aplicación (${obj.version}).`);
      header = obj as unknown as BackupHeader;
      return;
    }
    if (obj.end) { summary = { total: Number(obj.total) || 0, tables: (obj.tables as Record<string, number>) || {} }; return; }
    const model = String(obj.m || '');
    if (!model || typeof obj.r !== 'object' || obj.r === null) throw backupError(`La copia está dañada: la línea ${lineNo} no tiene un registro válido.`);
    counted[model] = (counted[model] ?? 0) + 1;
    if (onRow) await onRow(model, decodeRow(obj.r as Record<string, unknown>));
  };

  for await (const part of source) {
    rest += typeof part === 'string' ? part : part.toString('utf8');
    let nl = rest.indexOf('\n');
    while (nl !== -1) {
      await handle(rest.slice(0, nl));
      rest = rest.slice(nl + 1);
      nl = rest.indexOf('\n');
    }
  }
  if (rest.trim()) await handle(rest);

  // Se asignan dentro de handle(), así que hay que recordarle a TypeScript que pueden tener valor.
  const head = header as BackupHeader | null;
  const sum = summary as BackupSummary | null;
  if (!head) throw backupError('La copia está vacía o no es una copia de la peluquería.');
  if (!sum) throw backupError('La copia está incompleta: le falta el final (puede que se cortara al hacerla).');
  const faltan = Object.entries(sum.tables).filter(([t, n]) => (counted[t] ?? 0) !== n);
  if (faltan.length) throw backupError(`La copia está incompleta: en ${faltan[0][0]} hay ${counted[faltan[0][0]] ?? 0} registros y deberían ser ${faltan[0][1]}.`);
  return { header: head, summary: sum, counted };
}

/**
 * Restaura una copia: vacía las tablas y las vuelve a escribir con lo que trae el archivo.
 * Todo ocurre dentro de una transacción: si algo falla, la base se queda como estaba.
 * El archivo tiene que estar ya comprobado (verifyBackup) antes de llamar aquí.
 */
export async function restoreBackup(source: AsyncIterable<Buffer | string>, { db = appPrisma as Db, chunk = 500, timeout = 120_000 } = {}) {
  const order = modelOrder();
  const preserved = new Set(PRESERVED);
  let resumen!: { header: BackupHeader; summary: BackupSummary; counted: Record<string, number> };

  await (db as unknown as { $transaction: (fn: (tx: Db) => Promise<void>, o: object) => Promise<void> }).$transaction(async (tx) => {
    // Se vacía en orden inverso al de dependencias: primero las que apuntan a otras.
    for (const name of [...order].reverse()) {
      if (preserved.has(name)) continue;
      const delegate = (tx as unknown as Record<string, { deleteMany: (a?: unknown) => Promise<unknown> }>)[delegateName(name)];
      if (delegate) await delegate.deleteMany({});
    }
    // Y se escribe en el orden del archivo, por lotes.
    let actual = '';
    let lote: Record<string, unknown>[] = [];
    const volcar = async () => {
      if (!actual || !lote.length) { lote = []; return; }
      const delegate = (tx as unknown as Record<string, { createMany: (a: unknown) => Promise<unknown> }>)[delegateName(actual)];
      if (delegate) await delegate.createMany({ data: lote });
      lote = [];
    };
    resumen = await readBackup(source, async (model, row) => {
      if (preserved.has(model)) return; // la configuración de las copias es la de esta instalación
      if (model !== actual) { await volcar(); actual = model; }
      lote.push(row);
      if (lote.length >= chunk) await volcar();
    });
    await volcar();
  }, { timeout, maxWait: 10_000 });

  const restored = Object.fromEntries(Object.entries(resumen.counted).filter(([m]) => !preserved.has(m)));
  return { header: resumen.header, summary: resumen.summary, restored, preserved: PRESERVED };
}
