import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { api } from '../../lib/api';
import { dateShort, dateTime, time } from '../../lib/format';
import { Alert, Spinner } from '../../components/ui';

interface Row {
  id: string; consentId: string; createdAt: string; policyVersion: string; action: string; method: string;
  choices: Record<string, boolean>; ipTruncated: string | null; userAgent: string | null; pageUrl: string | null;
  language: string | null; expiresAt: string;
  user: { id: string; name: string; email: string | null } | null;
}
interface Data {
  rows: Row[];
  totals: Record<string, number>;
  versions: Array<{ version: string; sha256: string; createdAt: string }>;
  actions: Record<string, string>;
  methods: Record<string, string>;
  categories: Array<{ key: string; name: string; required: boolean }>;
  policyVersion: string; validMonths: number; retentionYears: number;
}

/** Registro de los consentimientos de cookies: la prueba de quién aceptó qué y cuándo. */
export function CookieConsents() {
  const [q, setQ] = useState('');
  const [data, setData] = useState<Data | null>(null);
  const [error, setError] = useState('');

  useEffect(() => {
    const t = setTimeout(() => {
      api.get<Data>(`/admin/privacidad?q=${encodeURIComponent(q)}`).then(setData).catch((e) => setError(e.message));
    }, 250);
    return () => clearTimeout(t);
  }, [q]);

  const download = async () => {
    setError('');
    try {
      const b = await api.blob('/admin/privacidad/registro.csv');
      const url = URL.createObjectURL(b);
      const a = document.createElement('a');
      a.href = url;
      a.download = `consentimientos-cookies-${new Date().toISOString().slice(0, 10)}.csv`;
      a.click();
      URL.revokeObjectURL(url);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'No se pudo descargar');
    }
  };

  return (
    <div>
      <div className="page-head">
        <h1>Consentimientos de cookies</h1>
        <div className="actions"><button className="btn" onClick={download}>Descargar CSV</button></div>
      </div>
      <p className="muted">
        Cada elección que hace un visitante en el aviso de cookies se guarda aquí como prueba del consentimiento.
        Los registros no se modifican nunca y se borran solos {data?.retentionYears ?? 3} años después de caducar.
        El texto que se le mostró queda archivado en la versión del aviso. La IP se guarda truncada.
      </p>
      <Alert>{error}</Alert>
      {!data && !error && <Spinner />}
      {data && (
        <>
          <div className="stats">
            <div className="stat"><strong>{data.totals.total}</strong><span>Elecciones (30 días)</span></div>
            <div className="stat"><strong>{data.totals.browsers}</strong><span>Navegadores distintos</span></div>
            <div className="stat"><strong>{data.totals.accept_all}</strong><span>Aceptaron todas</span></div>
            <div className="stat"><strong>{data.totals.reject_all + data.totals.withdraw}</strong><span>Rechazaron o retiraron</span></div>
            <div className="stat"><strong>{data.totals.custom}</strong><span>Personalizada</span></div>
          </div>

          <div className="filters">
            <label>Buscar<input value={q} placeholder="Identificador o id de cliente" onChange={(e) => setQ(e.target.value)} /></label>
          </div>

          {data.rows.length === 0 ? <p className="empty">Todavía no hay ningún consentimiento registrado.</p> : (
            <div className="table-wrap">
              <table className="table">
                <thead>
                  <tr>
                    <th>Fecha</th><th>Navegador (id)</th><th>Cliente</th><th>Elección</th><th>Dónde</th>
                    <th>Categorías aceptadas</th><th>Aviso</th><th>IP</th><th>Caduca</th>
                  </tr>
                </thead>
                <tbody>
                  {data.rows.map((r) => {
                    const yes = Object.entries(r.choices).filter(([, v]) => v).map(([k]) => data.categories.find((c) => c.key === k)?.name ?? k);
                    return (
                      <tr key={r.id}>
                        <td>{dateShort(r.createdAt)}, {time(r.createdAt)}</td>
                        <td><code className="small">{r.consentId.slice(0, 8)}…</code></td>
                        <td>{r.user ? <Link to={`/admin/usuarios/${r.user.id}`}>{r.user.name}</Link> : <span className="muted">Sin sesión</span>}</td>
                        <td>{data.actions[r.action] ?? r.action}</td>
                        <td className="muted">{data.methods[r.method] ?? r.method}{r.pageUrl && ` · ${r.pageUrl}`}</td>
                        <td>{yes.join(', ')}</td>
                        <td>{r.policyVersion}</td>
                        <td className="muted">{r.ipTruncated ?? '—'}</td>
                        <td className="muted">{dateShort(r.expiresAt)}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}

          <h2>Versiones del aviso</h2>
          <p className="muted small">
            El texto de cada versión queda archivado con su huella SHA-256. Al cambiar el aviso se sube la versión
            (en <code>server/src/services/cookies.ts</code>) y se vuelve a preguntar a todo el mundo. Versión vigente: {data.policyVersion}.
          </p>
          <div className="table-wrap">
            <table className="table">
              <thead><tr><th>Versión</th><th>Archivada</th><th>Huella</th></tr></thead>
              <tbody>
                {data.versions.map((v) => (
                  <tr key={v.version}>
                    <td>{v.version}{v.version === data.policyVersion && ' · vigente'}</td>
                    <td className="nowrap">{dateTime(v.createdAt)}</td>
                    <td><code className="small">{v.sha256.slice(0, 16)}…</code></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      )}
    </div>
  );
}
