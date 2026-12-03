import type { Owner } from './types';

// VITE_SAME_ORIGIN: la web la sirve el propio servidor, así que la API está en la misma dirección.
const BASE = import.meta.env.VITE_SAME_ORIGIN ? '' : (import.meta.env.VITE_API_URL ?? 'http://localhost:4000').replace(/\/$/, '');
const TOKEN_KEY = 'pa_token';

/** URL absoluta de un recurso servido por la API (p. ej. fotos de perfil). */
export const assetUrl = (path: string) => `${BASE}${path}`;

export const tokenStore = {
  get: () => { try { return localStorage.getItem(TOKEN_KEY); } catch { return null; } },
  set: (t: string | null) => { try { t ? localStorage.setItem(TOKEN_KEY, t) : localStorage.removeItem(TOKEN_KEY); } catch { /* sin almacenamiento */ } },
};

export class ApiError extends Error {
  constructor(public status: number, message: string, public code?: string, public details?: { bookedBy?: Owner[] }) { super(message); }
}

let onUnauthorized: () => void = () => {};
export const setUnauthorizedHandler = (fn: () => void) => { onUnauthorized = fn; };

async function request<T>(method: string, path: string, body?: unknown): Promise<T> {
  const token = tokenStore.get();
  let res: Response;
  try {
    res = await fetch(`${BASE}/api${path}`, {
      method,
      headers: { 'Content-Type': 'application/json', ...(token && { Authorization: `Bearer ${token}` }) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch {
    throw new ApiError(0, 'No hay conexión con el servidor');
  }
  if (res.status === 204) return undefined as T;
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    if (res.status === 401 || data.code === 'USER_BLOCKED') onUnauthorized();
    throw new ApiError(res.status, data.error ?? 'Error inesperado', data.code, data.details);
  }
  return data as T;
}

/** Descarga un recurso protegido (con el token) como blob, p. ej. una imagen o una copia de seguridad. */
async function blob(path: string, body?: unknown): Promise<Blob> {
  const token = tokenStore.get();
  let res: Response;
  try {
    res = await fetch(`${BASE}/api${path}`, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch {
    throw new ApiError(0, 'No hay conexión con el servidor');
  }
  if (!res.ok) {
    const data = await res.json().catch(() => ({}));
    throw new ApiError(res.status, data.error ?? 'Error inesperado', data.code);
  }
  return res.blob();
}

/** Descarga un recurso protegido y lo guarda con el nombre indicado. */
async function download(path: string, filename: string, body?: unknown) {
  const b = await blob(path, body);
  const url = URL.createObjectURL(b);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  URL.revokeObjectURL(url);
}

/** Sube un archivo tal cual (sin formulario), p. ej. una copia de seguridad para restaurar. */
async function upload<T>(path: string, file: File): Promise<T> {
  const token = tokenStore.get();
  let res: Response;
  try {
    res = await fetch(`${BASE}/api${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/octet-stream', 'x-nombre': encodeURIComponent(file.name), ...(token && { Authorization: `Bearer ${token}` }) },
      body: file,
    });
  } catch {
    throw new ApiError(0, 'No hay conexión con el servidor');
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new ApiError(res.status, data.error ?? 'Error inesperado', data.code);
  return data as T;
}

export const api = {
  blob,
  download,
  upload,
  get: <T>(p: string) => request<T>('GET', p),
  post: <T>(p: string, b?: unknown) => request<T>('POST', p, b ?? {}),
  put: <T>(p: string, b: unknown) => request<T>('PUT', p, b),
  patch: <T>(p: string, b: unknown) => request<T>('PATCH', p, b),
  del: <T>(p: string) => request<T>('DELETE', p),
};
