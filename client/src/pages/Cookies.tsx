import { useEffect, useState } from 'react';
import { loadCookieInfo, openCookieSettings, type CookieInfo } from '../lib/consent';
import { useSession } from '../lib/session';
import { Alert, Spinner } from '../components/ui';

/** Política de cookies (segunda capa del aviso): qué se guarda, para qué y cómo cambiarlo. */
export function Cookies() {
  const { config } = useSession();
  const [info, setInfo] = useState<CookieInfo | null>(null);
  useEffect(() => { loadCookieInfo().then(setInfo); }, []);

  const shop = config?.shop.name ?? 'Peluquería Armando';
  if (!info) return <Spinner />;
  const name = (key: string) => info.categories.find((c) => c.key === key)?.name ?? key;

  return (
    <article className="legal">
      <h1>Política de cookies</h1>
      <p className="muted small">Versión {info.version || '(no se ha podido cargar)'}</p>
      {!info.items.length && (
        <Alert kind="info">
          Tu navegador está bloqueando la parte de la web que trae este detalle (es habitual con escudos o bloqueadores
          de anuncios). Abajo verás un resumen; para ver la lista completa, desactiva el bloqueo en esta página.
        </Alert>
      )}

      <p>
        Esta página explica qué guarda {shop} en tu navegador cuando usas la web de reservas, para qué sirve
        y cómo puedes cambiar tu elección en cualquier momento.
      </p>

      <h2>Qué son</h2>
      <p>
        Son pequeños datos que una web guarda en tu dispositivo para reconocerte entre páginas. Aquí se usan
        cookies en sentido amplio: en realidad la web no crea cookies de navegador, sino que usa el
        <strong> almacenamiento local</strong>, que cumple la misma función y está sujeto a las mismas reglas
        (art. 22.2 de la LSSI). Para lo que es imprescindible o lo que pides tú no hace falta tu permiso;
        para todo lo demás, sí.
      </p>

      <h2>Qué se usa en esta web</h2>
      <p>
        Todo lo que hay ahora mismo es <strong>propio y técnico</strong>. No se usan cookies de terceros,
        no se comparte nada con otras empresas, no hay publicidad ni se elaboran perfiles.
      </p>
      <div className="table-wrap" hidden={!info.items.length}>
        <table className="table">
          <thead>
            <tr><th>Nombre</th><th>Tipo</th><th>Categoría</th><th>Responsable</th><th>Finalidad</th><th>Duración</th></tr>
          </thead>
          <tbody>
            {info.items.map((i) => (
              <tr key={i.name}>
                <td><code>{i.name}</code></td>
                <td>{i.kind}</td>
                <td>{name(i.category)}</td>
                <td>{i.owner}</td>
                <td>{i.purpose}</td>
                <td>{i.duration}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <h2>Categorías</h2>
      <dl className="legal-list">
        {info.categories.map((c) => (
          <div key={c.key}>
            <dt>{c.name}{c.required && ' (siempre activas)'}</dt>
            <dd>{c.description}</dd>
          </div>
        ))}
      </dl>

      <h2>Tu elección</h2>
      <p>
        La primera vez que entras te preguntamos qué permites. Puedes aceptar todo, rechazar todo lo que no sea
        necesario o elegir por categorías, y cambiar de opinión cuando quieras:{' '}
        <button type="button" className="link" onClick={openCookieSettings}>configurar cookies</button>.
        Rechazar no tiene ninguna consecuencia: la web funciona igual.
      </p>
      <p>
        Tu elección se guarda <strong>{info.validMonths} meses</strong>; después se vuelve a preguntar. También se
        pregunta otra vez si cambia esta política. Si tu navegador envía la señal «Global Privacy Control»,
        se respeta y no se activa nada opcional.
      </p>

      <h2>Prueba del consentimiento</h2>
      <p>
        Para poder demostrar que nos diste (o no) tu permiso, cada elección se guarda en nuestro servidor con la
        fecha, la versión de este aviso, qué elegiste, desde qué página, el navegador y tu dirección IP
        <strong> truncada</strong> (nunca entera). Estos registros se conservan mientras el consentimiento es válido
        y {info.retentionYears} años más, y después se borran solos.
      </p>

      <h2>Cómo borrarlas desde el navegador</h2>
      <p>
        Puedes borrar en cualquier momento lo que la web guarda desde las opciones de tu navegador (Chrome, Firefox,
        Safari o Edge: ajustes de privacidad, «datos de sitios web»). Si lo haces, se te volverá a preguntar y
        tendrás que iniciar sesión otra vez.
      </p>

      <h2>Dudas</h2>
      <p>
        Si quieres preguntar algo sobre esta política, escribe o llama a {shop}
        {config?.shop.email && <> ({config.shop.email})</>}
        {config?.shop.phone && <>, teléfono {config.shop.phone}</>}.
      </p>
    </article>
  );
}
