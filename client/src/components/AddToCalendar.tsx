import { useEffect, useRef, useState } from 'react';
import { assetUrl } from '../lib/api';
import { useSession } from '../lib/session';
import type { Appointment } from '../lib/types';
import { IconCalendar } from './icons';

/** "2026-12-21T17:00:00.000Z" → "20261221T170000Z" (lo que espera Google Calendar). */
const compact = (iso: string) => new Date(iso).toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
/** "2026-12-21T17:00:00.000Z" → "2026-12-21T17:00:00Z" (ISO 8601 para Outlook). */
const plain = (iso: string) => new Date(iso).toISOString().replace(/\.\d{3}/, '');

const q = (params: Record<string, string>) =>
  Object.entries(params).filter(([, v]) => v).map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join('&');

/**
 * «Añadir al calendario» de una cita del cliente (nunca en la agenda del administrador).
 * Google y Outlook se abren con la cita ya rellenada; el .ics lo sirve el servidor con una
 * firma en la propia URL (`calendarUrl`), para que también funcione en el móvil.
 * Si `calendarUrl` llega null (cancelada, no vino o ya terminada) no se muestra nada.
 */
export function AddToCalendar({ appt, className = '' }: { appt: Appointment; className?: string }) {
  const { config } = useSession();
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const outside = (e: MouseEvent) => { if (!box.current?.contains(e.target as Node)) setOpen(false); };
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setOpen(false); };
    document.addEventListener('mousedown', outside);
    window.addEventListener('keydown', onKey);
    return () => { document.removeEventListener('mousedown', outside); window.removeEventListener('keydown', onKey); };
  }, [open]);

  // Sin enlace firmado (cancelada, no vino, ya terminada o pendiente de pago) no hay nada que añadir.
  if (!appt.calendarUrl) return null;

  const shop = config?.shop;
  const shopName = shop?.name || 'Peluquería';
  const title = `${appt.service.name} · ${shopName}`;
  const location = shop?.address ?? '';
  const details = `Cita de ${appt.service.name} en ${shopName}.${shop?.phone ? ` Teléfono: ${shop.phone}.` : ''}`;

  const google = `https://calendar.google.com/calendar/render?action=TEMPLATE&${q({
    text: title, dates: `${compact(appt.startAt)}/${compact(appt.endAt)}`, details, location,
  })}`;
  const outlook = (host: string) => `https://${host}/calendar/0/deeplink/compose?path=%2Fcalendar%2Faction%2Fcompose&rru=addevent&${q({
    subject: title, startdt: plain(appt.startAt), enddt: plain(appt.endAt), body: details, location,
  })}`;
  const ics = appt.calendarUrl ? assetUrl(appt.calendarUrl) : null;

  const close = () => setOpen(false);
  const item = (href: string, label: string, extra = {}) => (
    <a className="atc-item" role="menuitem" href={href} onClick={close} {...extra}>{label}</a>
  );

  return (
    <div className={`atc ${className}`} ref={box}>
      <button
        type="button" className="btn btn-sm atc-btn" aria-expanded={open} aria-haspopup="menu"
        onClick={() => setOpen(!open)}
      >
        <IconCalendar size={14} /> Añadir al calendario
      </button>
      {open && (
        <div className="atc-menu" role="menu" aria-label="Añadir la cita a tu calendario">
          {item(google, 'Google Calendar', { target: '_blank', rel: 'noreferrer' })}
          {item(outlook('outlook.live.com'), 'Outlook.com', { target: '_blank', rel: 'noreferrer' })}
          {item(outlook('outlook.office.com'), 'Outlook de trabajo (Microsoft 365)', { target: '_blank', rel: 'noreferrer' })}
          {ics && item(ics, 'Apple Calendar u otros (.ics)')}
        </div>
      )}
    </div>
  );
}
