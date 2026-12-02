// Inventario de cookies y almacenamiento local, y versión del aviso.
// Al añadir una cookie o una herramienta nueva (p. ej. analítica), regístrala aquí en su
// categoría y sube POLICY_VERSION: a todos se les vuelve a pedir el consentimiento.

export const POLICY_VERSION = '2026-12-02.2';

/** Dónde guarda el navegador la elección (almacenamiento técnico, exento de consentimiento). */
export const CONSENT_KEY = 'pa_consent';

export interface Category { key: string; name: string; required: boolean; description: string }

export const CATEGORIES: Category[] = [
  {
    key: 'necessary',
    name: 'Técnicas o necesarias',
    required: true,
    description: 'Imprescindibles para que la web funcione o para lo que tú mismo pides: mantener la sesión iniciada, recordar el tema claro u oscuro, la vista de la agenda en administración y tu elección sobre cookies. No necesitan tu consentimiento y no se pueden desactivar.',
  },
  {
    key: 'preferences',
    name: 'Preferencias o personalización',
    required: false,
    description: 'Servirían para recordar opciones como el idioma o la región. Ahora mismo la web de la peluquería no usa ninguna de este tipo (el tema claro u oscuro lo eliges tú y se recuerda como almacenamiento técnico).',
  },
  {
    key: 'analytics',
    name: 'Analíticas o de medición',
    required: false,
    description: 'Servirían para saber de forma agregada cómo se usa la web (páginas vistas, tiempo de uso) y así mejorarla. Ahora mismo la peluquería no usa ninguna; si algún día se añaden, solo se activarán si las aceptas.',
  },
];

export const CATEGORY_KEYS = CATEGORIES.map((c) => c.key);

/** Lo que se guarda en tu navegador, con su finalidad y duración (se muestra en la política). */
export interface Item { name: string; category: string; kind: string; owner: string; purpose: string; duration: string }

export const ITEMS: Item[] = [
  { name: 'pa_token', category: 'necessary', kind: 'Almacenamiento local', owner: 'Peluquería Armando (propia)', purpose: 'Mantener la sesión iniciada para que no tengas que escribir la contraseña en cada página.', duration: '30 días o hasta que cierres la sesión' },
  { name: 'pa_theme', category: 'necessary', kind: 'Almacenamiento local', owner: 'Peluquería Armando (propia)', purpose: 'Recordar si prefieres el tema claro u oscuro (preferencia de interfaz que pides tú).', duration: 'Hasta que la borres' },
  { name: CONSENT_KEY, category: 'necessary', kind: 'Almacenamiento local', owner: 'Peluquería Armando (propia)', purpose: 'Recordar tu elección sobre cookies, la versión del aviso aceptada y la fecha.', duration: '12 meses' },
  { name: 'pa_agenda_view', category: 'necessary', kind: 'Almacenamiento local', owner: 'Peluquería Armando (propia)', purpose: 'Recordar si la agenda se ve en lista, semana o mes. Solo para la peluquería.', duration: 'Hasta que la borres' },
];

/** Texto de la primera capa (se archiva con cada versión para acreditar lo que se informó). */
export const BANNER_TEXT = {
  title: 'Tu privacidad',
  body: 'Esta web usa solo almacenamiento propio y técnico, necesario para que funcione: mantener tu sesión iniciada, recordar el tema que eliges y esta misma elección. Con tu permiso podríamos usar también cookies de preferencias o analíticas para mejorar el servicio; ahora mismo no usamos ninguna, no hay cookies de terceros ni se elaboran perfiles. Puedes aceptarlas, rechazarlas o elegir por categorías, y cambiar de opinión cuando quieras desde «Configurar cookies», en el pie de la página.',
};

/** Validez del consentimiento: pasado el plazo se vuelve a preguntar (la AEPD recomienda 24 meses como máximo). */
export const CONSENT_VALID_MONTHS = 12;

/**
 * Conservación de los registros de prueba: mientras el consentimiento es válido y 3 años más
 * (prescripción de las infracciones muy graves de la LSSI, art. 45), para poder defenderse.
 */
export const RECORD_RETENTION_YEARS = 3;

export const ACTIONS: Record<string, string> = {
  accept_all: 'Aceptar todas',
  reject_all: 'Rechazar todas',
  custom: 'Configuración personalizada',
  withdraw: 'Retirada del consentimiento',
};

export const METHODS: Record<string, string> = {
  banner: 'Aviso (primera capa)',
  settings: 'Panel de configuración',
  gpc: 'Señal del navegador (Global Privacy Control)',
};
