import { useCallback, useEffect, useState } from 'react';
import { api } from '../../lib/api';
import { dateTime } from '../../lib/format';
import { Alert, ErrorAlert, Modal, Spinner, confirmDialog, errMsg } from '../../components/ui';

interface Provider { label: string; region: string; pathStyle: boolean; endpoint: string; placeholder: string; help: string }
interface Config {
  enabled: boolean; runAt: string; provider: string;
  endpoint: string; region: string; bucket: string; prefix: string; accessKey: string; forcePathStyle: boolean;
  keep: { daily: number; weekly: number; monthly: number }; alertEmail: string;
  encrypt: boolean; hasSecret: boolean; hasKey: boolean; keyCreatedAt: string | null;
  sources: Record<string, 'db' | 'env' | 'default'>; envVars: Record<string, string>;
  problems: string[]; configured: boolean; encrypting: boolean; maxUploadMb: number; staleHours: number;
  updatedAt: string | null; updatedBy: string | null; saved: boolean;
}
interface Run {
  id: string; kind: string; trigger: string; destination: string; objectKey: string | null; encrypted: boolean;
  status: string; sizeBytes: number | null; rows: Record<string, number> | null; totalRows: number | null;
  error: string | null; startedAt: string; finishedAt: string | null;
}
interface Status {
  state: 'ok' | 'stale' | 'error' | 'none';
  last: Run | null; lastOk: Run | null; running: Run | null; ageHours: number | null; staleHours: number;
}
interface Copia { key: string; name: string; date: string; size: number; encrypted: boolean }
interface Dia { day: string; items: Copia[]; size: number }

const tamaño = (n: number | null) => (n === null || n === undefined ? '—' : n < 1024 ? `${n} B` : n < 1048576 ? `${(n / 1024).toFixed(1)} KB` : `${(n / 1048576).toFixed(1)} MB`);
const estados: Record<string, string> = { ok: 'Al día', stale: 'Atrasada', error: 'Con error', none: 'Sin copias' };
const origen: Record<string, string> = { programada: 'Programada', manual: 'A mano', cli: 'Terminal' };
const destino: Record<string, string> = { s3: 'Almacenamiento', descarga: 'Descarga', archivo: 'Archivo', subida: 'Subida' };

/** Copias de seguridad: estado, copia ahora, listado del almacenamiento, configuración e historial. */
export function Backups() {
  const [data, setData] = useState<{ config: Config; status: Status; runs: Run[]; providers: Record<string, Provider> } | null>(null);
  const [copias, setCopias] = useState<{ days: Dia[]; total: number; totalSize?: number; configured: boolean } | null>(null);
  const [error, setError] = useState('');
  const [flash, setFlash] = useState('');
  const [busy, setBusy] = useState('');
  const [ajustes, setAjustes] = useState(false);

  const load = useCallback(async () => {
    try {
      const r = await api.get<NonNullable<typeof data>>('/admin/copias');
      setData(r);
      if (r.config.configured) api.get<NonNullable<typeof copias>>('/admin/copias/archivos').then(setCopias).catch(() => setCopias(null));
      else setCopias({ days: [], total: 0, configured: false });
    } catch (e) { setError(errMsg(e)); }
  }, []);
  useEffect(() => { load(); }, [load]);

  const copiaAhora = async () => {
    setBusy('ahora'); setError(''); setFlash('');
    try {
      const r = await api.post<{ run: Run }>('/admin/copias/ahora');
      setFlash(`Copia hecha: ${r.run.totalRows} registros, ${tamaño(r.run.sizeBytes)}.`);
      await load();
    } catch (e) { setError(errMsg(e)); }
    setBusy('');
  };

  const descargar = async (cifrar: boolean) => {
    setBusy('descarga'); setError(''); setFlash('');
    const nombre = `peluqueria-${new Date().toISOString().replace(/[:-]|\.\d{3}/g, '')}.peluqueria-backup${cifrar ? '.enc' : ''}`;
    try {
      await api.download('/admin/copias/descargar', nombre, { cifrar });
      setFlash('Copia descargada. Guárdala en un sitio seguro.');
      load();
    } catch (e) { setError(errMsg(e)); }
    setBusy('');
  };

  const limpiar = async () => {
    if (!await confirmDialog({ title: 'Aplicar la retención', confirmLabel: 'Aplicar', message: 'Se borrarán del almacenamiento las copias que ya no hay que conservar, según los números de la configuración. La más reciente nunca se borra.' })) return;
    setBusy('limpiar');
    try {
      const r = await api.post<{ removed: string[] }>('/admin/copias/limpiar');
      setFlash(r.removed.length ? `${r.removed.length} copia(s) antigua(s) borrada(s).` : 'No había ninguna copia que borrar.');
      await load();
      api.get<NonNullable<typeof copias>>('/admin/copias/archivos').then(setCopias).catch(() => {});
    } catch (e) { setError(errMsg(e)); }
    setBusy('');
  };

  if (!data) return error ? <Alert>{error}</Alert> : <Spinner />;
  const { config, status, runs } = data;

  return (
    <div>
      <div className="page-head">
        <h1>Copias de seguridad</h1>
        <div className="actions">
          <button className="btn" onClick={() => setAjustes(true)}>Configuración</button>
          <button className="btn btn-primary" disabled={!config.configured || !!busy} onClick={copiaAhora}
            title={config.configured ? '' : 'Configura antes el almacenamiento'}>
            {busy === 'ahora' ? 'Copiando…' : 'Copiar ahora'}
          </button>
        </div>
      </div>

      <Alert kind="ok">{flash}</Alert>
      <Alert>{error}</Alert>
      {config.problems.map((p) => <Alert key={p}>{p}</Alert>)}

      <section className={`card backup-state st-${status.state}`}>
        <div>
          <span className="eyebrow">Estado</span>
          <h2>{estados[status.state]}</h2>
          <p className="muted small">
            {status.lastOk
              ? <>Última copia correcta: {dateTime(status.lastOk.startedAt)} ({tamaño(status.lastOk.sizeBytes)}, {status.lastOk.totalRows} registros).</>
              : 'Todavía no se ha hecho ninguna copia.'}
            {status.state === 'stale' && ` Hace más de ${status.staleHours} h.`}
            {status.last?.status === 'error' && ` La última intentada falló: ${status.last.error}`}
            {status.running && ' Hay una copia en curso.'}
          </p>
          <p className="muted small">
            {config.configured
              ? <>Las copias van a <strong>{config.bucket}/{config.prefix}</strong>{config.enabled ? <> todos los días a las <strong>{config.runAt}</strong></> : ' (programación desactivada)'}
                {config.encrypting ? ', cifradas.' : ', sin cifrar.'}</>
              : 'El almacenamiento no está configurado: las copias automáticas no se hacen. Entra en Configuración.'}
          </p>
        </div>
        <div className="actions">
          <button className="btn btn-sm" disabled={!!busy} onClick={() => descargar(false)}>{busy === 'descarga' ? 'Preparando…' : 'Descargar una copia'}</button>
          {config.hasKey && <button className="btn btn-sm" disabled={!!busy} onClick={() => descargar(true)}>Descargar cifrada</button>}
        </div>
      </section>

      <section className="card">
        <div className="mc-head"><h2>Copias guardadas {copias?.total ? <small>{copias.total} · {tamaño(copias.totalSize ?? 0)}</small> : null}</h2>
          {config.configured && <button className="btn btn-sm" disabled={!!busy} onClick={limpiar}>Aplicar retención</button>}
        </div>
        {!copias ? <Spinner /> : !copias.configured ? <p className="empty">Configura el almacenamiento para guardar copias fuera del servidor.</p>
          : copias.days.length === 0 ? <p className="empty">Todavía no hay ninguna copia guardada.</p> : (
            <ul className="backup-days">
              {copias.days.map((d) => (
                <li key={d.day}>
                  <strong>{dateTime(`${d.day}T12:00:00Z`).split(',')[0]}</strong> <span className="muted small">{d.items.length} copia{d.items.length === 1 ? '' : 's'} · {tamaño(d.size)}</span>
                  <ul>
                    {d.items.map((c) => (
                      <li key={c.key}>
                        <button type="button" className="link" onClick={() => api.download(`/admin/copias/archivo?key=${encodeURIComponent(c.key)}`, c.name).catch((x) => setError(errMsg(x)))}>
                          {c.name}
                        </button>
                        <span className="muted small"> · {tamaño(c.size)}{c.encrypted ? ' · cifrada' : ''}</span>
                      </li>
                    ))}
                  </ul>
                </li>
              ))}
            </ul>
          )}
      </section>

      <section className="card">
        <h2>Historial</h2>
        {runs.length === 0 ? <p className="empty">Sin movimientos todavía.</p> : (
          <div className="table-wrap">
            <table className="table">
              <thead><tr><th>Cuándo</th><th>Qué</th><th>Origen</th><th>Destino</th><th>Estado</th><th>Tamaño</th><th>Registros</th></tr></thead>
              <tbody>
                {runs.map((r) => (
                  <tr key={r.id}>
                    <td>{dateTime(r.startedAt)}</td>
                    <td>{r.kind === 'copia' ? 'Copia' : 'Restauración'}{r.encrypted && ' · cifrada'}</td>
                    <td className="muted">{origen[r.trigger] ?? r.trigger}</td>
                    <td className="muted">{destino[r.destination] ?? r.destination}</td>
                    <td>{r.status === 'ok' ? <span className="pay pay-paid">Correcta</span> : r.status === 'running' ? 'En curso' : <span className="pay pay-unpaid" title={r.error ?? ''}>Error</span>}</td>
                    <td>{tamaño(r.sizeBytes)}</td>
                    <td>{r.totalRows ?? '—'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <RestoreSection
        copias={copias?.days.flatMap((d) => d.items) ?? []}
        maxUploadMb={config.maxUploadMb}
        onDone={(m) => { setFlash(m); load(); }}
        onError={setError}
      />

      {ajustes && <BackupSettingsModal config={config} providers={data.providers} onClose={() => setAjustes(false)} onSaved={(m) => { setAjustes(false); setFlash(m); load(); }} />}
    </div>
  );
}

// ---------------------------------------------------------------- Configuración

function BackupSettingsModal({ config, providers, onClose, onSaved }: {
  config: Config; providers: Record<string, Provider>; onClose: () => void; onSaved: (msg: string) => void;
}) {
  const [f, setF] = useState({
    provider: config.provider, endpoint: config.endpoint, region: config.region, bucket: config.bucket,
    prefix: config.prefix, accessKey: config.accessKey, secretKey: '', forcePathStyle: config.forcePathStyle,
    enabled: config.enabled, runAt: config.runAt, keepDaily: config.keep.daily, keepWeekly: config.keep.weekly,
    keepMonthly: config.keep.monthly, alertEmail: config.alertEmail, encrypt: config.encrypt, encryptionKey: '',
  });
  const [error, setError] = useState<unknown>(null);
  const [prueba, setPrueba] = useState<{ ok: boolean; message?: string; error?: string } | null>(null);
  const [clave, setClave] = useState('');
  const [busy, setBusy] = useState('');
  const set = <K extends keyof typeof f>(k: K, v: (typeof f)[K]) => setF((p) => ({ ...p, [k]: v }));
  const prov = providers[f.provider] ?? providers.otro;

  const elegirProveedor = (id: string) => {
    const p = providers[id];
    setF((prev) => ({ ...prev, provider: id, region: p.region, forcePathStyle: p.pathStyle, endpoint: prev.endpoint || p.endpoint }));
  };

  const fuente = (campo: string) => {
    const s = config.sources[campo];
    if (s === 'env') return <span className="muted small"> · viene de {config.envVars[campo]}</span>;
    return null;
  };

  const probar = async () => {
    setBusy('probar'); setPrueba(null); setError(null);
    try { setPrueba(await api.post('/admin/copias/probar', f)); } catch (e) { setError(e); }
    setBusy('');
  };

  const generarClave = async () => {
    setBusy('clave'); setError(null);
    try {
      const r = await api.post<{ key: string }>('/admin/copias/clave');
      setClave(r.key);
      setF((p) => ({ ...p, encrypt: true }));
    } catch (e) { setError(e); }
    setBusy('');
  };

  const guardar = async () => {
    setBusy('guardar'); setError(null);
    try {
      await api.put('/admin/copias/configuracion', f);
      onSaved('Configuración de las copias guardada.');
    } catch (e) { setError(e); setBusy(''); }
  };

  return (
    <Modal title="Configuración de las copias" onClose={onClose} size="xl">
      <ErrorAlert error={error} />
      {clave && (
        <Alert kind="info">
          <strong>Guarda esta clave en un sitio seguro.</strong> Es la única forma de abrir las copias cifradas y no se vuelve a mostrar:
          <code className="backup-key">{clave}</code>
        </Alert>
      )}

      <h3>Dónde se guardan</h3>
      <label>Proveedor
        <select value={f.provider} onChange={(e) => elegirProveedor(e.target.value)}>
          {Object.entries(providers).map(([id, p]) => <option key={id} value={id}>{p.label}</option>)}
        </select>
      </label>
      <label>Endpoint{fuente('endpoint')}
        <input value={f.endpoint} placeholder={prov.placeholder} onChange={(e) => set('endpoint', e.target.value)} />
      </label>
      <p className="muted small">{prov.help}</p>
      <div className="grid-2">
        <label>Región{fuente('region')}<input value={f.region} onChange={(e) => set('region', e.target.value)} /></label>
        <label>Bucket{fuente('bucket')}<input value={f.bucket} onChange={(e) => set('bucket', e.target.value)} /></label>
        <label>Carpeta{fuente('prefix')}<input value={f.prefix} onChange={(e) => set('prefix', e.target.value)} /></label>
        <label>Clave de acceso{fuente('accessKey')}<input value={f.accessKey} onChange={(e) => set('accessKey', e.target.value)} /></label>
      </div>
      <label>Clave secreta{fuente('secretKey')}
        <input type="password" value={f.secretKey} placeholder={config.hasSecret ? '•••••••• (guardada)' : ''} onChange={(e) => set('secretKey', e.target.value)} />
      </label>
      <label className="check"><input type="checkbox" checked={f.forcePathStyle} onChange={(e) => set('forcePathStyle', e.target.checked)} /> Path-style (déjalo marcado salvo en AWS)</label>
      <div className="actions">
        <button type="button" className="btn btn-sm" disabled={!!busy} onClick={probar}>{busy === 'probar' ? 'Probando…' : 'Probar conexión'}</button>
      </div>
      {prueba && <Alert kind={prueba.ok ? 'ok' : 'error'}>{prueba.ok ? prueba.message : prueba.error}</Alert>}

      <h3>Cuándo</h3>
      <label className="check"><input type="checkbox" checked={f.enabled} onChange={(e) => set('enabled', e.target.checked)} /> Hacer una copia todos los días</label>
      <label>Hora{fuente('runAt')}<input type="time" value={f.runAt} onChange={(e) => set('runAt', e.target.value)} /></label>

      <h3>Cuántas se guardan</h3>
      <p className="muted small">Se conserva la última copia de cada día, de cada semana y de cada mes; las demás se borran solas. La más reciente nunca se borra.</p>
      <div className="grid-3">
        <label>Diarias<input type="number" min={0} max={1000} value={f.keepDaily} onChange={(e) => set('keepDaily', Number(e.target.value))} /></label>
        <label>Semanales<input type="number" min={0} max={1000} value={f.keepWeekly} onChange={(e) => set('keepWeekly', Number(e.target.value))} /></label>
        <label>Mensuales<input type="number" min={0} max={1000} value={f.keepMonthly} onChange={(e) => set('keepMonthly', Number(e.target.value))} /></label>
      </div>

      <h3>Cifrado</h3>
      <label className="check"><input type="checkbox" checked={f.encrypt} onChange={(e) => set('encrypt', e.target.checked)} /> Cifrar las copias</label>
      <p className="muted small">
        {config.hasKey
          ? <>Hay una clave guardada{config.keyCreatedAt ? ` desde el ${dateTime(config.keyCreatedAt)}` : ''}. Si la pierdes, las copias cifradas no se pueden abrir.</>
          : 'Sin clave no se puede cifrar. Genera una y guárdala fuera de la aplicación.'}
      </p>
      <div className="grid-2">
        <label>Clave de cifrado (pegar una existente)
          <input type="password" value={f.encryptionKey} placeholder={config.hasKey ? '•••••••• (guardada)' : ''} onChange={(e) => set('encryptionKey', e.target.value)} />
        </label>
        <div className="actions"><button type="button" className="btn btn-sm" disabled={!!busy} onClick={generarClave}>Generar clave</button></div>
      </div>

      <h3>Avisos</h3>
      <label>Correos a los que avisar si una copia falla{fuente('alertEmail')}
        <input value={f.alertEmail} placeholder="correo@ejemplo.com, otro@ejemplo.com" onChange={(e) => set('alertEmail', e.target.value)} />
      </label>

      <div className="actions">
        <button type="button" className="btn btn-primary" disabled={!!busy} onClick={guardar}>{busy === 'guardar' ? 'Guardando…' : 'Guardar'}</button>
        <button type="button" className="btn" onClick={onClose}>Cancelar</button>
      </div>
      {config.updatedAt && <p className="muted small">Guardada por última vez el {dateTime(config.updatedAt)}.</p>}
    </Modal>
  );
}

// ---------------------------------------------------------------- Restaurar

interface Preparada {
  token: string; origin: string; name?: string; encrypted: boolean; size: number;
  header: { createdAt: string; version: number }; summary: { total: number; tables: Record<string, number> }; preserved: string[];
}

/** Restaurar una copia: subir un archivo o elegir una guardada, comprobarla y confirmar. */
function RestoreSection({ copias, maxUploadMb, onDone, onError }: {
  copias: Copia[]; maxUploadMb: number; onDone: (msg: string) => void; onError: (msg: string) => void;
}) {
  const [lista, setLista] = useState(false);
  const [prep, setPrep] = useState<Preparada | null>(null);
  const [busy, setBusy] = useState('');

  const subir = async (file: File) => {
    setBusy('subir'); onError('');
    try {
      setPrep(await api.upload<Preparada>('/admin/copias/subir', file));
    } catch (e) { onError(errMsg(e)); }
    setBusy('');
  };

  const preparar = async (key: string) => {
    setBusy(key); onError('');
    try {
      setPrep(await api.post<Preparada>('/admin/copias/preparar', { key }));
      setLista(false);
    } catch (e) { onError(errMsg(e)); }
    setBusy('');
  };

  return (
    <section className="card">
      <h2>Restaurar</h2>
      <p className="muted small">
        Al restaurar, <strong>todo lo que hay ahora se borra</strong> y se sustituye por lo que trae la copia: citas, clientes,
        tickets y configuración de la peluquería. La configuración de las copias de seguridad no se toca. Antes de hacer nada se
        comprueba el archivo entero, y si algo falla la base se queda como está.
      </p>
      <div className="actions">
        <label className="btn btn-sm">
          {busy === 'subir' ? 'Comprobando…' : 'Subir un archivo'}
          <input type="file" hidden accept=".peluqueria-backup,.enc,application/octet-stream"
            onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ''; if (f) subir(f); }} />
        </label>
        {copias.length > 0 && <button className="btn btn-sm" onClick={() => setLista((v) => !v)}>Elegir una copia guardada</button>}
        <span className="muted small">Máximo {maxUploadMb} MB</span>
      </div>

      {lista && (
        <ul className="backup-days">
          {copias.slice(0, 20).map((c) => (
            <li key={c.key}>
              <button type="button" className="link" disabled={!!busy} onClick={() => preparar(c.key)}>{c.name}</button>
              <span className="muted small"> · {tamaño(c.size)}{c.encrypted ? ' · cifrada' : ''}</span>
            </li>
          ))}
        </ul>
      )}

      {prep && <RestoreConfirm prep={prep} onClose={() => { api.del(`/admin/copias/restaurar/${prep.token}`).catch(() => {}); setPrep(null); }}
        onDone={(m) => { setPrep(null); onDone(m); }} onError={onError} />}
    </section>
  );
}

function RestoreConfirm({ prep, onClose, onDone, onError }: { prep: Preparada; onClose: () => void; onDone: (m: string) => void; onError: (m: string) => void }) {
  const [texto, setTexto] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const tablas = Object.entries(prep.summary.tables).filter(([, n]) => n > 0).sort((a, b) => b[1] - a[1]);

  const restaurar = async () => {
    setBusy(true); setError(null);
    try {
      const r = await api.post<{ restored: Record<string, number> }>(`/admin/copias/restaurar/${prep.token}`, { confirmacion: texto });
      onDone(`Copia restaurada: ${Object.values(r.restored).reduce((a, b) => a + b, 0)} registros.`);
    } catch (e) { setError(e); setBusy(false); onError(''); }
  };

  return (
    <Modal title="Restaurar esta copia" onClose={onClose}>
      <ul className="legal-list">
        <li><strong>Archivo:</strong> {prep.name ?? '(subido)'} · {tamaño(prep.size)}{prep.encrypted ? ' · cifrada' : ''}</li>
        <li><strong>Hecha el:</strong> {dateTime(prep.header.createdAt)}</li>
        <li><strong>Contenido:</strong> {prep.summary.total} registros en {tablas.length} tablas</li>
      </ul>
      <div className="table-wrap">
        <table className="table">
          <thead><tr><th>Tabla</th><th>Registros</th></tr></thead>
          <tbody>{tablas.map(([t, n]) => <tr key={t}><td>{t}</td><td>{n}</td></tr>)}</tbody>
        </table>
      </div>
      <Alert kind="info">La configuración de las copias de seguridad ({prep.preserved.join(', ')}) se conserva tal como está ahora.</Alert>
      <p><strong>Esto borra todos los datos actuales.</strong> Si quieres conservarlos, descarga antes una copia.</p>
      <label>Escribe el nombre de la peluquería para confirmar
        <input value={texto} onChange={(e) => setTexto(e.target.value)} placeholder="Peluquería Armando" />
      </label>
      <ErrorAlert error={error} />
      <div className="actions">
        <button className="btn btn-danger" disabled={busy || !texto.trim()} onClick={restaurar}>{busy ? 'Restaurando…' : 'Restaurar ahora'}</button>
        <button className="btn" disabled={busy} onClick={onClose}>Cancelar</button>
      </div>
    </Modal>
  );
}
