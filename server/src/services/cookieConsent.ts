// Registro de consentimientos de cookies: prueba del consentimiento (art. 7.1 RGPD).
// Cada elección o cambio se guarda como un registro nuevo e inalterable; nunca se sobrescribe.
import crypto from 'node:crypto';
import { config } from '../config.js';
import { prisma } from '../lib/db.js';
import { badRequest } from '../lib/errors.js';
import {
  ACTIONS, BANNER_TEXT, CATEGORIES, CATEGORY_KEYS, CONSENT_VALID_MONTHS, ITEMS, METHODS,
  POLICY_VERSION, RECORD_RETENTION_YEARS,
} from './cookies.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * IP seudonimizada: se trunca (último octeto IPv4 / últimos grupos IPv6) y se guarda
 * además un hash con sal, por si hay que demostrar la coincidencia con una IP concreta.
 */
export function pseudonymizeIp(ip?: string | null) {
  const raw = String(ip ?? '').replace(/^::ffff:/, '');
  if (!raw) return { truncated: null, hash: null };
  let truncated: string;
  if (raw.includes('.')) truncated = raw.split('.').slice(0, 3).concat('0').join('.');
  else {
    const [head, tail = ''] = raw.split('::');
    const h = head ? head.split(':') : [];
    const t = raw.includes('::') && tail ? tail.split(':') : [];
    const groups = raw.includes('::') ? [...h, ...Array(Math.max(0, 8 - h.length - t.length)).fill('0'), ...t] : raw.split(':');
    truncated = `${groups.slice(0, 3).map((g) => g || '0').join(':')}::`;
  }
  return { truncated, hash: crypto.createHmac('sha256', config.jwtSecret).update(raw).digest('hex') };
}

export type Choices = Record<string, boolean>;

/** Las necesarias siempre a true; el resto, solo si se marcan expresamente. */
export const normalizeChoices = (input: Choices = {}): Choices =>
  Object.fromEntries(CATEGORIES.map((c) => [c.key, c.required ? true : input[c.key] === true]));

export interface ConsentInput {
  consentId?: string | null;
  action: string;
  method: string;
  choices?: Choices;
  userId?: string | null;
  ip?: string | null;
  userAgent?: string | null;
  pageUrl?: string | null;
  language?: string | null;
}

/** Guarda una elección y devuelve el registro con el identificador del navegador. */
export async function recordConsent(input: ConsentInput) {
  if (!ACTIONS[input.action]) throw badRequest('Acción de consentimiento no válida');
  if (!METHODS[input.method]) throw badRequest('Origen del consentimiento no válido');
  const consentId = UUID.test(String(input.consentId ?? '')) ? input.consentId! : crypto.randomUUID();
  const choices = input.action === 'accept_all'
    ? Object.fromEntries(CATEGORY_KEYS.map((k) => [k, true]))
    : input.action === 'custom' ? normalizeChoices(input.choices)
    : normalizeChoices();
  // El texto que se le mostró queda archivado junto a la prueba del consentimiento.
  await archivePolicyVersion();
  const { truncated, hash } = pseudonymizeIp(input.ip);
  const expiresAt = new Date();
  expiresAt.setMonth(expiresAt.getMonth() + CONSENT_VALID_MONTHS);
  const row = await prisma.cookieConsent.create({
    data: {
      consentId, userId: input.userId ?? null, policyVersion: POLICY_VERSION,
      action: input.action, method: input.method, choices: JSON.stringify(choices),
      ipTruncated: truncated, ipHash: hash,
      userAgent: input.userAgent?.slice(0, 400) || null,
      pageUrl: input.pageUrl?.slice(0, 300) || null,
      language: input.language?.slice(0, 40) || null,
      expiresAt,
    },
  });
  return { ...row, choices };
}

/** Borra los registros que superan el plazo de conservación. */
export async function purgeOldConsents() {
  const limit = new Date();
  limit.setFullYear(limit.getFullYear() - RECORD_RETENTION_YEARS);
  const { count } = await prisma.cookieConsent.deleteMany({ where: { expiresAt: { lt: limit } } });
  return count;
}

/** Listado y totales de los últimos 30 días para la pantalla de administración. */
export async function consentOverview({ q = '', limit = 200 } = {}) {
  const rows = await prisma.cookieConsent.findMany({
    where: q ? { OR: [{ consentId: { contains: q } }, { userId: { contains: q } }] } : undefined,
    orderBy: { createdAt: 'desc' },
    take: limit,
  });
  const users = await prisma.user.findMany({
    where: { id: { in: [...new Set(rows.map((r) => r.userId).filter((id): id is string => !!id))] } },
    select: { id: true, name: true, email: true },
  });
  const byId = new Map(users.map((u) => [u.id, u]));
  const since = new Date(Date.now() - 30 * 24 * 3600 * 1000);
  const last = await prisma.cookieConsent.findMany({ where: { createdAt: { gte: since } }, select: { action: true, consentId: true } });
  const totals = {
    total: last.length,
    browsers: new Set(last.map((r) => r.consentId)).size,
    ...Object.fromEntries(Object.keys(ACTIONS).map((a) => [a, last.filter((r) => r.action === a).length])),
  };
  return {
    rows: rows.map((r) => ({
      id: r.id, consentId: r.consentId, createdAt: r.createdAt, policyVersion: r.policyVersion,
      action: r.action, method: r.method, choices: JSON.parse(r.choices) as Choices,
      ipTruncated: r.ipTruncated, userAgent: r.userAgent, pageUrl: r.pageUrl, language: r.language, expiresAt: r.expiresAt,
      user: r.userId ? byId.get(r.userId) ?? { id: r.userId, name: '(cuenta borrada)', email: null } : null,
    })),
    totals,
  };
}

const esc = (v: unknown) => {
  const s = v === null || v === undefined ? '' : v instanceof Date ? v.toISOString() : typeof v === 'object' ? JSON.stringify(v) : String(v);
  return /[;"\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

export async function exportConsentsCsv() {
  const rows = await prisma.cookieConsent.findMany({ orderBy: { createdAt: 'asc' } });
  const cols = ['createdAt', 'consentId', 'userId', 'policyVersion', 'action', 'method', 'choices', 'ipTruncated', 'ipHash', 'userAgent', 'pageUrl', 'language', 'expiresAt'] as const;
  return [cols.join(';'), ...rows.map((r) => cols.map((c) => esc(r[c])).join(';'))].join('\n');
}

/** Archiva la versión vigente del aviso (textos, categorías e inventario) con su huella SHA-256. */
export async function archivePolicyVersion() {
  const content = { version: POLICY_VERSION, banner: BANNER_TEXT, categories: CATEGORIES, items: ITEMS, validMonths: CONSENT_VALID_MONTHS };
  const sha256 = crypto.createHash('sha256').update(JSON.stringify(content)).digest('hex');
  const prev = await prisma.cookiePolicyVersion.findUnique({ where: { version: POLICY_VERSION } });
  if (!prev) await prisma.cookiePolicyVersion.create({ data: { version: POLICY_VERSION, content: JSON.stringify(content), sha256 } });
  else if (prev.sha256 !== sha256) {
    console.warn(`[cookies] El texto del aviso ${POLICY_VERSION} ha cambiado sin subir POLICY_VERSION (services/cookies.ts): súbela para archivar la versión nueva y volver a pedir el consentimiento.`);
  }
  return sha256;
}

export const policyVersions = () => prisma.cookiePolicyVersion.findMany({
  orderBy: { createdAt: 'desc' },
  select: { version: true, sha256: true, createdAt: true },
});
