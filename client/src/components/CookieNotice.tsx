import { useCallback, useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import {
  COOKIE_SETTINGS_EVENT, consentFor, gpcEnabled, loadCookieInfo, retryPending, saveConsent,
  type Choices, type ConsentAction, type CookieInfo,
} from '../lib/consent';
import { Alert, Modal, errMsg } from './ui';

/**
 * Aviso de cookies en dos capas: la primera con aceptar, rechazar o configurar, y
 * la segunda con las categorías. Mientras no se elija, solo funciona lo técnico.
 *
 * Las clases llevan «pnotice» y no «cookie»: los escudos de Brave y los bloqueadores
 * ocultan por defecto los elementos cuyo id o clase contiene esa palabra.
 */
export function CookieNotice() {
  const [info, setInfo] = useState<CookieInfo | null>(null);
  const [showBanner, setShowBanner] = useState(false);
  const [panel, setPanel] = useState(false);
  const [choices, setChoices] = useState<Choices>({});
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const [flash, setFlash] = useState('');
  const gpc = useRef(gpcEnabled()).current;

  /** Pone las casillas como esté la elección guardada (al abrir el panel o al cargar). */
  const syncChoices = useCallback((i: CookieInfo) => {
    const saved = consentFor(i.version);
    setChoices(Object.fromEntries(i.categories.map((c) => [c.key, c.required || !!saved?.choices[c.key]])));
    return saved;
  }, []);

  useEffect(() => {
    loadCookieInfo().then((r) => {
      setInfo(r);
      // Sin elección válida (nueva o de una versión anterior del aviso), se pregunta.
      setShowBanner(!syncChoices(r));
      // Elección que no se pudo registrar en su momento: se reintenta sin molestar.
      retryPending();
    });
  }, [syncChoices]);

  // Mientras se ve el aviso, el pie necesita hueco para no quedar tapado.
  useEffect(() => {
    document.body.classList.toggle('has-pnotice', showBanner);
    return () => document.body.classList.remove('has-pnotice');
  }, [showBanner]);

  const openPanel = useCallback(() => { setError(''); if (info) syncChoices(info); setPanel(true); }, [info, syncChoices]);
  useEffect(() => {
    document.addEventListener(COOKIE_SETTINGS_EVENT, openPanel);
    return () => document.removeEventListener(COOKIE_SETTINGS_EVENT, openPanel);
  }, [openPanel]);

  if (!info) return null;

  const choose = async (action: ConsentAction, from: 'banner' | 'settings') => {
    setBusy(action); setError('');
    try {
      const saved = await saveConsent(action, from, choices, info.version, info.categories.map((c) => c.key));
      setChoices({ ...saved.choices });
      setShowBanner(false); setPanel(false);
      setFlash({
        accept_all: 'Has aceptado todas las cookies',
        reject_all: 'Has rechazado las cookies que no son necesarias',
        custom: 'Tu configuración de cookies se ha guardado',
        withdraw: 'Has retirado tu consentimiento',
      }[action]);
      setTimeout(() => setFlash(''), 4000);
    } catch (e) {
      setError(errMsg(e));
    }
    setBusy('');
  };

  const saved = consentFor(info.version);

  return (
    <>
      {showBanner && (
        <div className="pa-pnotice" role="dialog" aria-modal="false" aria-label={info.banner.title}>
          <div className="pa-pnotice-inner">
            <div>
              <h2>{info.banner.title}</h2>
              <p>{info.banner.body} <Link to="/cookies">Más información</Link>.</p>
              {gpc && <p className="muted small">Tu navegador envía la señal «Global Privacy Control»: se respeta y no se activará nada opcional mientras no lo aceptes aquí.</p>}
              <Alert>{error}</Alert>
            </div>
            <div className="pa-pnotice-actions">
              <button type="button" className="btn btn-primary" disabled={!!busy} onClick={() => choose('accept_all', 'banner')}>
                {busy === 'accept_all' ? 'Guardando…' : 'Aceptar todas'}
              </button>
              <button type="button" className="btn" disabled={!!busy} onClick={() => choose('reject_all', 'banner')}>
                {busy === 'reject_all' ? 'Guardando…' : 'Rechazar todas'}
              </button>
              <button type="button" className="link" disabled={!!busy} onClick={openPanel}>Configurar</button>
            </div>
          </div>
        </div>
      )}

      {panel && (
        <Modal title="Configuración de cookies" onClose={() => setPanel(false)}>
          <p className="muted small">
            Elige qué permites. Las técnicas no se pueden desactivar porque sin ellas la web no funciona.
            Tu elección se guarda {info.validMonths} meses y puedes cambiarla cuando quieras desde «Configurar cookies», en el pie.
          </p>
          {gpc && <Alert kind="info">Tu navegador envía la señal «Global Privacy Control»; si no cambias nada, no se activa ninguna cookie opcional.</Alert>}
          <ul className="pa-pprefs">
            {info.categories.map((c) => (
              <li key={c.key}>
                <label className="check">
                  <input type="checkbox" checked={c.required || !!choices[c.key]} disabled={c.required}
                    onChange={(e) => setChoices((p) => ({ ...p, [c.key]: e.target.checked }))} />
                  <strong>{c.name}</strong>{c.required && <span className="muted small"> · siempre activas</span>}
                </label>
                <p className="muted small">{c.description}</p>
              </li>
            ))}
          </ul>
          {saved && (
            <p className="muted small">
              Última elección: {new Date(saved.savedAt).toLocaleDateString('es-ES', { day: 'numeric', month: 'long', year: 'numeric' })}
              {' · '}versión del aviso {saved.version}
            </p>
          )}
          <Alert>{error}</Alert>
          <p className="muted small"><Link to="/cookies" onClick={() => setPanel(false)}>Ver la política de cookies</Link></p>
          <div className="actions">
            <button type="button" className="btn btn-primary" disabled={!!busy} onClick={() => choose('custom', 'settings')}>
              {busy === 'custom' ? 'Guardando…' : 'Guardar mi elección'}
            </button>
            <button type="button" className="btn" disabled={!!busy} onClick={() => choose('accept_all', 'settings')}>Aceptar todas</button>
            {/* Si ya había alguna opcional aceptada, rechazarlas es retirar el consentimiento. */}
            <button type="button" className="btn" disabled={!!busy}
              onClick={() => choose(saved && Object.entries(saved.choices).some(([k, v]) => v && k !== 'necessary') ? 'withdraw' : 'reject_all', 'settings')}>
              Rechazar todas
            </button>
          </div>
        </Modal>
      )}

      {flash && <div className="pa-pflash" role="status">{flash}</div>}
    </>
  );
}
