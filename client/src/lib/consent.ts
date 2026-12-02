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

/** `pending`: la elección no se pudo registrar en el servidor; se reintenta en la próxima visita. */
export interface Consent {
  id: string; version: string; choices: Choices; savedAt: string;
  pending?: { action: ConsentAction; method: ConsentMethod };
}

/**
 * Si el navegador bloquea la petición (escudos de Brave, bloqueadores) se usa esto:
 * el aviso sale igualmente y la elección se respeta, aunque no se pueda registrar.
 * La versión vacía hace que se vuelva a preguntar cuando el aviso real sí cargue.
 */
const RESPALDO: CookieInfo = {
  version: '', storageKey: KEY, validMonths: 12, retentionYears: 3,
  banner: {
    title: 'Tu privacidad',
    body: 'Esta web solo guarda en tu navegador lo imprescindible para funcionar (tu sesión, el tema que eliges y esta misma elección). Con tu permiso podría usar también preferencias o analíticas; ahora mismo no se usa ninguna ni hay cookies de terceros.',
  },
  categories: [
    { key: 'necessary', name: 'Técnicas o necesarias', required: true, description: 'Imprescindibles para que la web funcione o para lo que pides tú. No se pueden desactivar.' },
    { key: 'preferences', name: 'Preferencias o personalización', required: false, description: 'Recordarían opciones como el idioma. Ahora mismo no se usa ninguna.' },
    { key: 'analytics', name: 'Analíticas o de medición', required: false, description: 'Servirían para saber de forma agregada cómo se usa la web. Ahora mismo no se usa ninguna.' },
  ],
  items: [],
};

/** Textos e inventario del aviso; si no se pueden pedir, los de respaldo. */
export const loadCookieInfo = async (): Promise<CookieInfo> => {
  try {
    return await api.get<CookieInfo>('/public/privacidad');
  } catch {
    return RESPALDO;
  }
};

const read = (): Consent | null => {
  try {
    const raw = localStorage.getItem(KEY);
    if (!raw) return null;
    const c = JSON.parse(raw) as Consent;
    // La versión puede estar vacía (se eligió sin poder cargar el aviso): sigue siendo válida.
    return c?.id && typeof c.version === 'string' && c.choices ? c : null;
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

const store = (c: Consent) => { try { localStorage.setItem(KEY, JSON.stringify(c)); } catch { /* sin almacenamiento */ } };
const uuid = () => (crypto.randomUUID ? crypto.randomUUID() : `${Date.now().toString(16)}-${Math.random().toString(16).slice(2)}`);

/** Lo que se guardaría si el servidor no contesta: las necesarias siempre, el resto según la acción. */
const localChoices = (action: ConsentAction, choices: Choices, categories: string[]): Choices =>
  Object.fromEntries(categories.map((k) => [k, k === 'necessary' || (action === 'accept_all' ? true : action === 'custom' ? choices[k] === true : false)]));

const registrar = (c: Consent, action: ConsentAction, method: ConsentMethod, choices: Choices, page = window.location.pathname) =>
  api.post<{ consentId: string; version: string; choices: Choices; savedAt: string }>('/public/privacidad/preferencias', {
    consentId: c.id, action, method, choices, page,
  });

/**
 * Guarda la elección: la registra en el servidor y la recuerda en este navegador.
 * Si el navegador bloquea la petición (escudos, bloqueadores) o no hay conexión, la
 * elección se respeta igualmente y el registro se reintenta en la próxima visita.
 */
export async function saveConsent(action: ConsentAction, method: ConsentMethod, choices: Choices, version: string, categories: string[]) {
  const id = current?.id ?? uuid();
  try {
    const r = await registrar({ ...current, id } as Consent, action, method, choices);
    current = { id: r.consentId, version: r.version, choices: r.choices, savedAt: r.savedAt };
  } catch {
    current = { id, version, choices: localChoices(action, choices, categories), savedAt: new Date().toISOString(), pending: { action, method } };
  }
  store(current);
  for (let i = listeners.length - 1; i >= 0; i--) {
    if (hasConsent(listeners[i][0])) { listeners[i][1](); listeners.splice(i, 1); }
  }
  return current;
}

/** Reintenta en segundo plano el registro que quedó pendiente. */
export async function retryPending() {
  if (!current?.pending) return;
  const { action, method } = current.pending;
  // Si se eligió con el aviso de respaldo, queda anotado: el texto mostrado no era el de la versión.
  const page = `${window.location.pathname}${current.version ? '' : ' · elección hecha con el aviso de respaldo'}`;
  try {
    const r = await registrar(current, action, method, current.choices, page);
    current = { id: r.consentId, version: r.version, choices: r.choices, savedAt: r.savedAt };
    store(current);
  } catch { /* se volverá a intentar */ }
}

/** El navegador pide que no se le rastree (Global Privacy Control). */
export const gpcEnabled = () => (navigator as Navigator & { globalPrivacyControl?: boolean }).globalPrivacyControl === true;

/** Abre el panel de configuración desde cualquier sitio (p. ej. el enlace del pie). */
export const COOKIE_SETTINGS_EVENT = 'pa:cookies';
export const openCookieSettings = () => document.dispatchEvent(new CustomEvent(COOKIE_SETTINGS_EVENT));
