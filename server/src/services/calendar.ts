import jwt from 'jsonwebtoken';
import { DateTime } from 'luxon';
import { config } from '../config.js';
import { prisma } from '../lib/db.js';
import { notFound } from '../lib/errors.js';
import { getSettings } from './settings.js';

// ---------------------------------------------------------------- Enlace firmado

// Ámbito propio: una firma de ticket no vale para el calendario ni al revés.
const linkSecret = () => `${config.jwtSecret}:calendar`;

/**
 * Ruta relativa ya firmada del .ics de una cita. Sin caducidad: el cliente puede
 * volver a añadirla a su calendario más adelante (el id de la cita es aleatorio).
 */
export function calendarPath(appointmentId: string) {
  // Sin marca de tiempo: así el enlace de una cita es siempre el mismo y el navegador puede cachearlo.
  const sig = jwt.sign({ aid: appointmentId, scope: 'calendar' }, linkSecret(), { noTimestamp: true });
  return `/api/public/citas/${appointmentId}/calendario.ics?sig=${encodeURIComponent(sig)}`;
}

export function verifyCalendarSig(appointmentId: string, sig: string) {
  try {
    const p = jwt.verify(sig, linkSecret()) as { aid?: string; scope?: string };
    return p.scope === 'calendar' && p.aid === appointmentId;
  } catch {
    return false;
  }
}

type ApptLink = { id: string; status: string; endAt: Date };

/**
 * Enlace del .ics, o null si no hay nada que añadir: cita cancelada, no se presentó,
 * ya terminada, o pendiente de pago (esa hora todavía puede liberarse sola).
 */
export const calendarUrl = (a: ApptLink): string | null =>
  ['CANCELLED', 'NO_SHOW', 'PENDING_PAYMENT'].includes(a.status) || a.endAt.getTime() <= Date.now() ? null : calendarPath(a.id);

/** Añade `calendarUrl` a una cita. Solo en lo que recibe el cliente, no el administrador. */
export const withCalendarUrl = <T extends ApptLink>(a: T) => ({ ...a, calendarUrl: calendarUrl(a) });

// ---------------------------------------------------------------- Formato iCalendar (RFC 5545)

const CRLF = '\r\n';

/** Escapa los caracteres con significado propio en un valor de texto. */
const esc = (s: string) =>
  s.replace(/\\/g, '\\\\').replace(/;/g, '\\;').replace(/,/g, '\\,').replace(/\r\n|\r|\n/g, '\\n');

/** Pliega las líneas de más de 75 octetos: continúan con un espacio delante. */
function fold(line: string) {
  const bytes = Buffer.from(line, 'utf8');
  if (bytes.length <= 75) return line;
  const parts: string[] = [];
  let i = 0;
  let max = 75;
  while (i < bytes.length) {
    let end = Math.min(i + max, bytes.length);
    // No cortar un carácter UTF-8 por la mitad.
    while (end > i + 1 && end < bytes.length && (bytes[end] & 0xc0) === 0x80) end--;
    parts.push(bytes.subarray(i, end).toString('utf8'));
    i = end;
    max = 74; // el espacio de continuación también cuenta
  }
  return parts.join(`${CRLF} `);
}

/** Fecha y hora en UTC, como pide el estándar: AAAAMMDDTHHMMSSZ. */
const utc = (d: Date) => DateTime.fromJSDate(d).toUTC().toFormat("yyyyMMdd'T'HHmmss'Z'");

const money = (cents: number, currency: string) =>
  new Intl.NumberFormat('es-ES', { style: 'currency', currency }).format(cents / 100).replace(/\u00a0/g, ' ');

function durationText(minutes: number) {
  if (minutes < 60) return `${minutes} minutos`;
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return `${h} h${m ? ` ${m} min` : ''}`;
}

// ---------------------------------------------------------------- VCALENDAR de una cita

export interface CalendarEvent {
  /** Contenido del archivo .ics. */
  ics: string;
  /** Nombre sugerido para la descarga. */
  filename: string;
}

/** Genera el .ics de una cita, con la zona horaria de Configuración. */
export async function appointmentCalendar(appointmentId: string): Promise<CalendarEvent> {
  const a = await prisma.appointment.findUnique({
    where: { id: appointmentId },
    include: { service: { select: { name: true } } },
  });
  if (!a) throw notFound('Cita no encontrada');
  const s = await getSettings();

  const local = DateTime.fromJSDate(a.startAt).setZone(s.timezone);
  const minutes = Math.max(1, Math.round((a.endAt.getTime() - a.startAt.getTime()) / 60_000));
  const misCitas = config.publicUrl ? `${config.publicUrl}/mis-citas` : '«Mis citas» en la app';

  const description = [
    `Servicio: ${a.service.name}`,
    `Duración: ${durationText(minutes)}`,
    `Precio: ${money(a.priceCents, s.currency)}`,
    '',
    `Puedes cambiarla o cancelarla en «Mis citas»: ${misCitas}`,
  ].join('\n');

  const lines = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//Peluqueria Armando//App de citas//ES',
    'CALSCALE:GREGORIAN',
    'METHOD:PUBLISH',
    'BEGIN:VEVENT',
    // Estable: el mismo archivo actualiza el evento en vez de duplicarlo.
    `UID:cita-${a.id}@peluqueria-armando`,
    `DTSTAMP:${utc(new Date())}`,
    `DTSTART:${utc(a.startAt)}`,
    `DTEND:${utc(a.endAt)}`,
    `SUMMARY:${esc(`${a.service.name} en ${s.shopName}`)}`,
    ...(s.shopAddress ? [`LOCATION:${esc(s.shopAddress)}`] : []),
    `DESCRIPTION:${esc(description)}`,
    ...(s.shopEmail ? [`ORGANIZER;CN=${esc(s.shopName)}:mailto:${s.shopEmail}`] : []),
    'STATUS:CONFIRMED',
    // Sube con cada cambio de la cita: si se cambia la hora, el calendario actualiza el evento.
    `SEQUENCE:${Math.max(0, Math.round((a.updatedAt.getTime() - a.createdAt.getTime()) / 1000))}`,
    'TRANSP:OPAQUE',
    'BEGIN:VALARM',
    'ACTION:DISPLAY',
    'TRIGGER:-PT2H',
    `DESCRIPTION:${esc(`Tu cita en ${s.shopName} es dentro de 2 horas`)}`,
    'END:VALARM',
    'END:VEVENT',
    'END:VCALENDAR',
  ];

  return {
    ics: lines.map(fold).join(CRLF) + CRLF,
    filename: `cita-${local.toFormat('yyyy-MM-dd-HHmm')}.ics`,
  };
}
