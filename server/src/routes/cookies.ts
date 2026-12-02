// Cookies: aviso e inventario, registro de la elección y consulta para la peluquería.
import { Router, type Request } from 'express';
import jwt from 'jsonwebtoken';
import { z } from 'zod';
import { config } from '../config.js';
import { requireAdmin, requireAuth, type AuthUser } from '../lib/auth.js';
import {
  ACTIONS, BANNER_TEXT, CATEGORIES, CONSENT_KEY, CONSENT_VALID_MONTHS, ITEMS, METHODS,
  POLICY_VERSION, RECORD_RETENTION_YEARS,
} from '../services/cookies.js';
import * as CC from '../services/cookieConsent.js';
import { h } from './util.js';

/** Id del usuario si hay sesión, sin exigirla: el aviso sale también sin iniciar sesión. */
function userIdOrNull(req: Request) {
  const header = req.headers.authorization ?? '';
  if (!header.startsWith('Bearer ')) return null;
  try {
    return (jwt.verify(header.slice(7), config.jwtSecret) as AuthUser).id;
  } catch {
    return null;
  }
}

export const cookiesRouter = Router();

// Todo lo que necesitan el aviso y la página de política.
cookiesRouter.get('/', h(async (_req, res) => {
  res.json({
    version: POLICY_VERSION, storageKey: CONSENT_KEY, validMonths: CONSENT_VALID_MONTHS,
    retentionYears: RECORD_RETENTION_YEARS, banner: BANNER_TEXT, categories: CATEGORIES, items: ITEMS,
  });
}));

const consentSchema = z.object({
  consentId: z.string().nullish(),
  action: z.enum(['accept_all', 'reject_all', 'custom', 'withdraw']),
  method: z.enum(['banner', 'settings', 'gpc']),
  choices: z.record(z.boolean()).optional(),
  page: z.string().max(300).optional(),
});

cookiesRouter.post('/preferencias', h(async (req, res) => {
  const b = consentSchema.parse(req.body);
  const row = await CC.recordConsent({
    consentId: b.consentId, action: b.action, method: b.method, choices: b.choices,
    userId: userIdOrNull(req), ip: req.ip, userAgent: req.get('user-agent'), pageUrl: b.page,
    language: req.get('accept-language')?.split(',')[0],
  });
  res.json({
    consentId: row.consentId, version: POLICY_VERSION, choices: row.choices,
    savedAt: row.createdAt, expiresAt: row.expiresAt,
  });
}));

// ---------------------------------------------------------------- Administración
export const adminCookiesRouter = Router();
adminCookiesRouter.use(requireAuth, requireAdmin);

adminCookiesRouter.get('/', h(async (req, res) => {
  const { q } = z.object({ q: z.string().max(120).optional() }).parse(req.query);
  const [data, versions] = await Promise.all([CC.consentOverview({ q: q ?? '' }), CC.policyVersions()]);
  res.json({
    ...data, versions, actions: ACTIONS, methods: METHODS, categories: CATEGORIES,
    policyVersion: POLICY_VERSION, validMonths: CONSENT_VALID_MONTHS, retentionYears: RECORD_RETENTION_YEARS,
  });
}));

adminCookiesRouter.get('/registro.csv', h(async (_req, res) => {
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="consentimientos-cookies-${new Date().toISOString().slice(0, 10)}.csv"`);
  res.send(`﻿${await CC.exportConsentsCsv()}`);
}));
