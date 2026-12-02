// Elección sobre cookies: se guarda en el navegador y se registra en el servidor (prueba del consentimiento).
// Para cargar en el futuro algo que no esté exento (p. ej. una analítica):
//   onGranted('analytics', () => { /* insertar el script aquí */ });
import { api } from './api';

const KEY = 'pa_consent';

export type ConsentAction = 'accept_all' | 'reject_all' | 'custom' | 'withdraw';
export type ConsentMethod = 'banner' | 'settings' | 'gpc';
export type Choices = Record<string, boolean>;

export interface CookieCategory { key: string; name: string; required: boolean; description: string }
export interface CookieItem { name: string; category: string; kind: string; owner: string; purpose: string; duration: string }
export interface CookieInfo {
  version: string; storageKey: string; validMonths: number; retentionYears: number;
  banner: { title: string; body: string }; categories: CookieCategory[]; items: CookieItem[];
}

export interface Consent { id: string; version: string; choices: Choices; savedAt: string }

const read = (): Consent | null => {
  try {
    const raw = localStorage.getItem(KEY);
    if (!raw) return null;
    const c = JSON.parse(raw) as Consent;
    return c?.id && c.version && c.choices ? c : null;
  } catch {
    return null;
  }
};

let current = read();
const listeners: Array<[string, () => void]> = [];

/** Elección vigente, solo si es de la versión actual del aviso (si no, se vuelve a preguntar). */
export const consentFor = (version: string) => (current && current.version === version ? current : null);

export const hasConsent = (category: string) => category === 'necessary' || !!current?.choices[category];

export function onGranted(category: string, fn: () => void) {
  if (hasConsent(category)) fn();
  else listeners.push([category, fn]);
}

/** Guarda la elección: la registra en el servidor y la recuerda en este navegador. */
export async function saveConsent(action: ConsentAction, method: ConsentMethod, choices: Choices = {}) {
  const r = await api.post<{ consentId: string; version: string; choices: Choices; savedAt: string }>('/public/cookies/consent', {
    consentId: current?.id ?? null, action, method, choices, page: window.location.pathname,
  });
  current = { id: r.consentId, version: r.version, choices: r.choices, savedAt: r.savedAt };
  try { localStorage.setItem(KEY, JSON.stringify(current)); } catch { /* sin almacenamiento */ }
  for (let i = listeners.length - 1; i >= 0; i--) {
    if (hasConsent(listeners[i][0])) { listeners[i][1](); listeners.splice(i, 1); }
  }
  return current;
}

/** El navegador pide que no se le rastree (Global Privacy Control). */
export const gpcEnabled = () => (navigator as Navigator & { globalPrivacyControl?: boolean }).globalPrivacyControl === true;

/** Abre el panel de configuración desde cualquier sitio (p. ej. el enlace del pie). */
export const COOKIE_SETTINGS_EVENT = 'pa:cookies';
export const openCookieSettings = () => document.dispatchEvent(new CustomEvent(COOKIE_SETTINGS_EVENT));
