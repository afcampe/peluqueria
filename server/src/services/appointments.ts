import { randomUUID } from 'node:crypto';
import { DateTime } from 'luxon';
import type { Prisma } from '@prisma/client';
import { prisma } from '../lib/db.js';
import { HttpError, badRequest, conflict, forbidden, notFound } from '../lib/errors.js';
import { sendEmailSafe } from '../notifications/email.js';
import { appointmentCalendar } from './calendar.js';
import { getProvider } from '../payments/registry.js';
import { centsToAmount } from '../payments/types.js';
import { computeSlots, localDate, type Interval } from './availability.js';
import { getSettings, type Settings } from './settings.js';
import { issueOnlineTicket, rectifyRefund } from './tickets.js';

export type Actor = { id: string; role: 'CLIENT' | 'ADMIN' };
type Tx = Prisma.TransactionClient;

/** Citas que ocupan hueco: confirmadas, pasadas, o pendientes de pago con la reserva vigente. */
const occupyingWhere = (now: Date): Prisma.AppointmentWhereInput => ({
  OR: [
    { status: { in: ['CONFIRMED', 'COMPLETED', 'NO_SHOW'] } },
    { status: 'PENDING_PAYMENT', holdExpiresAt: { gt: now } },
  ],
});

async function busyIntervals(db: Tx | typeof prisma, from: Date, to: Date, excludeId?: string) {
  const now = new Date();
  const [appointments, closures] = await Promise.all([
    db.appointment.findMany({
      where: { AND: [occupyingWhere(now), { startAt: { lt: to }, endAt: { gt: from } }, excludeId ? { id: { not: excludeId } } : {}] },
      select: { id: true, startAt: true, endAt: true, client: { select: { id: true, name: true } } },
    }),
    db.closure.findMany({ where: { startAt: { lt: to }, endAt: { gt: from } }, select: { startAt: true, endAt: true } }),
  ]);
  return { appointments, closures };
}

type BusyAppt = Interval & { id?: string; client?: { id: string; name: string } };
export interface Owner { appointmentId: string; clientId: string; clientName: string }

/** Clientes con cita en un intervalo (solo para el administrador). */
const ownersAt = (appts: BusyAppt[], start: number, end: number): Owner[] =>
  appts
    .filter((a) => a.client && a.id && a.startAt.getTime() < end && start < a.endAt.getTime())
    .map((a) => ({ appointmentId: a.id!, clientId: a.client!.id, clientName: a.client!.name }));

export async function availabilityForDate(date: string, excludeId?: string, revealOwners = false) {
  const settings = await getSettings();
  const day = DateTime.fromISO(date, { zone: settings.timezone });
  if (!day.isValid) throw badRequest('Fecha no válida');
  const { appointments, closures } = await busyIntervals(
    prisma,
    day.startOf('day').toJSDate(),
    day.endOf('day').toJSDate(),
    excludeId,
  );
  const slots = computeSlots({ date, settings, appointments, closures });
  if (!revealOwners) return slots;
  return slots.map((s) =>
    s.reason === 'BOOKED' ? { ...s, bookedBy: ownersAt(appointments, new Date(s.start).getTime(), new Date(s.end).getTime()) } : s);
}

/** Huecos libres de cada día de un mes ("YYYY-MM"), para el calendario del administrador. */
export async function calendarMonth(month: string) {
  const settings = await getSettings();
  const first = DateTime.fromISO(`${month}-01`, { zone: settings.timezone });
  if (!first.isValid) throw badRequest('Mes no válido');
  const { appointments, closures } = await busyIntervals(prisma, first.startOf('month').toJSDate(), first.endOf('month').toJSDate());
  return Array.from({ length: first.daysInMonth! }, (_, i) => {
    const date = first.plus({ days: i }).toISODate()!;
    const slots = computeSlots({ date, settings, appointments, closures });
    const open = slots.filter((s) => s.reason !== 'CLOSED');
    return { date, open: open.length > 0, total: open.length, free: slots.filter((s) => s.available).length };
  });
}

/** Comprueba dentro de la transacción que el hueco sigue libre y encaja en el horario. */
async function assertSlotBookable(tx: Tx, settings: Settings, start: Date, excludeId?: string, revealOwner = false): Promise<Interval> {
  const date = localDate(start, settings.timezone);
  const day = DateTime.fromISO(date, { zone: settings.timezone });
  const { appointments, closures } = await busyIntervals(tx, day.startOf('day').toJSDate(), day.endOf('day').toJSDate(), excludeId);
  const slot = computeSlots({ date, settings, appointments, closures }).find((s) => new Date(s.start).getTime() === start.getTime());
  if (!slot) throw badRequest('Esa hora no está dentro del horario de la peluquería', 'INVALID_SLOT');
  if (!slot.available) {
    const msg = {
      PAST: 'Esa hora ya ha pasado',
      OUT_OF_RANGE: `Solo se puede reservar con ${settings.bookingHorizonDays} días de antelación como máximo`,
      CLOSED: 'La peluquería no atiende a esa hora',
      BOOKED: 'Ese hueco acaba de ser reservado por otra persona',
    }[slot.reason!];
    // El administrador ve para quién está reservada la hora; un cliente nunca ve datos de otros.
    if (slot.reason === 'BOOKED' && revealOwner) {
      const owners = ownersAt(appointments, new Date(slot.start).getTime(), new Date(slot.end).getTime());
      if (owners.length)
        throw conflict(`Esa hora ya está reservada para ${owners.map((o) => o.clientName).join(', ')}`, 'SLOT_BOOKED', { bookedBy: owners });
    }
    throw conflict(msg, `SLOT_${slot.reason}`);
  }
  return { startAt: new Date(slot.start), endAt: new Date(slot.end) };
}

/**
 * Bloquea huecos para que nadie los reserve. Si alguno tiene cita no se bloquea ninguno:
 * antes hay que mover o cancelar la cita.
 */
export async function blockSlots(starts: string[], reason?: string) {
  const settings = await getSettings();
  const times = [...new Set(starts.map((s) => new Date(s).getTime()))].sort((a, b) => a - b);
  return prisma.$transaction(async (tx) => {
    const merged: Interval[] = [];
    for (const t of times) {
      const date = localDate(new Date(t), settings.timezone);
      const day = DateTime.fromISO(date, { zone: settings.timezone });
      const closures = await tx.closure.findMany({ where: { startAt: { lt: day.endOf('day').toJSDate() }, endAt: { gt: day.startOf('day').toJSDate() } } });
      const slot = computeSlots({ date, settings, appointments: [], closures }).find((s) => new Date(s.start).getTime() === t);
      if (!slot) throw badRequest('Esa hora no está dentro del horario de la peluquería', 'INVALID_SLOT');
      if (slot.reason === 'PAST') throw conflict('Esa hora ya ha pasado', 'SLOT_PAST');
      if (slot.reason === 'CLOSED') throw conflict('Esa hora ya está bloqueada o cerrada', 'SLOT_CLOSED');
      if (slot.reason) throw badRequest('Esa hora está fuera del plazo de reserva', `SLOT_${slot.reason}`);
      const startAt = new Date(slot.start);
      const endAt = new Date(slot.end);
      // También cuentan las pendientes de pago: el cliente puede estar pagando.
      const appts = await tx.appointment.findMany({
        where: { status: { in: ['CONFIRMED', 'PENDING_PAYMENT', 'COMPLETED', 'NO_SHOW'] }, startAt: { lt: endAt }, endAt: { gt: startAt } },
        select: { id: true, startAt: true, endAt: true, client: { select: { id: true, name: true } } },
      });
      const owners = ownersAt(appts, startAt.getTime(), endAt.getTime());
      if (owners.length) throw conflict(`Esa hora tiene cita de ${owners.map((o) => o.clientName).join(', ')}. Antes muévela o cancélala.`, 'SLOT_BOOKED', { bookedBy: owners });
      const last = merged.at(-1);
      if (last && last.endAt.getTime() === t) last.endAt = endAt;
      else merged.push({ startAt, endAt });
    }
    const created = [];
    for (const m of merged) created.push(await tx.closure.create({ data: { ...m, reason: reason || null } }));
    return created;
  }, { isolationLevel: 'Serializable' });
}

const canClientChange = (settings: Settings, startAt: Date) =>
  (startAt.getTime() - Date.now()) / 60_000 >= settings.clientCancelMinNoticeMinutes;

function assertClientNotice(settings: Settings, startAt: Date, action: string) {
  if (!canClientChange(settings, startAt)) {
    const h = settings.clientCancelMinNoticeMinutes;
    const notice = h % 60 === 0 ? `${h / 60} h` : `${h} min`;
    throw forbidden(`No se puede ${action} una cita con menos de ${notice} de antelación. Llama a la peluquería.`);
  }
}

const fmt = (d: Date, tz: string) =>
  DateTime.fromJSDate(d).setZone(tz).setLocale('es').toFormat("cccc d 'de' LLLL 'a las' HH:mm");

const withRelations = {
  client: { select: { id: true, name: true, email: true, phone: true } },
  service: true,
  payments: { include: { refunds: { include: { rectification: { select: { id: true, number: true, issuedAt: true } } } }, ticket: { select: { id: true, number: true, issuedAt: true } } } },
  series: { select: { id: true, intervalDays: true } },
} as const;

/** Valida la forma de pago para quien reserva (el admin solo puede apuntar pagos en el local). */
function resolvePaymentMethod(actor: Actor, settings: Settings, method: string, clientId: string) {
  const provider = getProvider(method);
  // El admin puede apuntar citas en efectivo aunque el método esté desactivado para clientes.
  const methodAllowed = settings.paymentMethods[provider.id]?.enabled && provider.isConfigured();
  if (!methodAllowed && !(actor.role === 'ADMIN' && !provider.online)) throw badRequest('Ese método de pago no está disponible');
  if (actor.role === 'ADMIN' && provider.online && clientId !== actor.id)
    throw badRequest('El pago online lo debe hacer el propio cliente. Usa "efectivo" para citas creadas desde el panel.');
  return provider;
}

export async function createAppointment(
  actor: Actor,
  input: { clientId?: string; serviceId: string; startAt: string; paymentMethod: string; notes?: string },
  // Importación de la agenda en papel: hay citas apuntadas hasta un año vista
  // (más allá del límite de reserva) y no se manda email de confirmación.
  opts: { ignoreHorizon?: boolean; notify?: boolean } = {},
) {
  const base = await getSettings();
  const settings = opts.ignoreHorizon && actor.role === 'ADMIN' ? { ...base, bookingHorizonDays: Math.max(base.bookingHorizonDays, 800) } : base;
  const clientId = actor.role === 'ADMIN' && input.clientId ? input.clientId : actor.id;
  const provider = resolvePaymentMethod(actor, settings, input.paymentMethod, clientId);

  const start = new Date(input.startAt);
  if (Number.isNaN(start.getTime())) throw badRequest('Fecha no válida');

  const appointment = await prisma.$transaction(async (tx) => {
    const client = await tx.user.findUnique({ where: { id: clientId } });
    if (!client || client.status === 'DELETED') throw notFound('Cliente no encontrado');
    if (client.role !== 'CLIENT') throw badRequest('Las cuentas de administrador no tienen citas. Elige un cliente.');
    const service = await tx.service.findFirst({ where: { id: input.serviceId, active: true } });
    if (!service) throw badRequest('Servicio no disponible');
    const { startAt, endAt } = await assertSlotBookable(tx, settings, start, undefined, actor.role === 'ADMIN');

    return tx.appointment.create({
      data: {
        clientId,
        serviceId: service.id,
        startAt,
        endAt,
        priceCents: service.priceCents,
        paymentMethod: provider.id,
        notes: input.notes,
        status: provider.online ? 'PENDING_PAYMENT' : 'CONFIRMED',
        holdExpiresAt: provider.online ? new Date(Date.now() + settings.paymentHoldMinutes * 60_000) : null,
      },
      include: withRelations,
    });
  }, { isolationLevel: 'Serializable' });

  if (appointment.status === 'CONFIRMED' && opts.notify !== false) void notifyConfirmed(appointment, settings);
  return appointment;
}

/** El .ics de la cita como adjunto. Si fallara, el email se manda igual: lo importante es el aviso. */
async function icsAttachment(id: string) {
  const cal = await appointmentCalendar(id).catch((e) => { console.error('[calendario] no se pudo adjuntar el .ics', e); return null; });
  return cal ? [{ filename: cal.filename, content: cal.ics, contentType: 'text/calendar; charset=utf-8; method=PUBLISH' }] : [];
}

/** Email de confirmación, con el .ics para añadir la cita al calendario del cliente. */
async function notifyConfirmed(a: { id: string; startAt: Date; client: { email: string | null; name: string }; service: { name: string }; paymentMethod: string }, settings: Settings) {
  if (!a.client.email) return;
  const pago = a.paymentMethod === 'cash' ? 'Pagarás en el local.' : 'El pago se ha realizado correctamente.';
  const adj = await icsAttachment(a.id);
  sendEmailSafe(
    a.client.email,
    'Cita reservada',
    `Hola ${a.client.name},\n\nTu cita de ${a.service.name} es el ${fmt(a.startAt, settings.timezone)}.\n${pago}\n\nPuedes modificarla o cancelarla desde la app hasta ${settings.clientCancelMinNoticeMinutes} minutos antes.${adj.length ? '\n\nTe adjuntamos el archivo para añadirla a tu calendario.' : ''}`,
    adj,
  );
}

/** Email de cambio de hora, con el .ics actualizado (mismo UID: el calendario mueve la cita). */
async function notifyRescheduled(a: { id: string; startAt: Date; client: { email: string | null; name: string } }, settings: Settings) {
  if (!a.client.email) return;
  const adj = await icsAttachment(a.id);
  sendEmailSafe(
    a.client.email,
    'Cita modificada',
    `Hola ${a.client.name},\n\nTu cita se ha cambiado al ${fmt(a.startAt, settings.timezone)}.${adj.length ? '\n\nTe adjuntamos el archivo actualizado para tu calendario: al abrirlo se moverá la cita que ya tenías.' : ''}`,
    adj,
  );
}

async function loadForActor(actor: Actor, id: string) {
  const a = await prisma.appointment.findUnique({ where: { id }, include: withRelations });
  if (!a) throw notFound('Cita no encontrada');
  if (actor.role !== 'ADMIN' && a.clientId !== actor.id) throw notFound('Cita no encontrada');
  return a;
}

export async function rescheduleAppointment(actor: Actor, id: string, input: { startAt: string; serviceId?: string; notes?: string }) {
  const settings = await getSettings();
  const current = await loadForActor(actor, id);
  if (!['CONFIRMED', 'PENDING_PAYMENT'].includes(current.status)) throw badRequest('Solo se pueden modificar citas activas');
  if (actor.role === 'CLIENT') assertClientNotice(settings, current.startAt, 'modificar');
  // Cambiar de servicio cambiaría el importe ya cobrado: solo se permite en citas sin pago online.
  if (input.serviceId && input.serviceId !== current.serviceId && current.payments.some((p) => p.status !== 'FAILED'))
    throw badRequest('No se puede cambiar el servicio de una cita ya pagada. Cancélala y reserva de nuevo.');

  const start = new Date(input.startAt);
  if (Number.isNaN(start.getTime())) throw badRequest('Fecha no válida');

  const updated = await prisma.$transaction(async (tx) => {
    const { startAt, endAt } = await assertSlotBookable(tx, settings, start, id, actor.role === 'ADMIN');
    let priceCents = current.priceCents;
    if (input.serviceId && input.serviceId !== current.serviceId) {
      const s = await tx.service.findFirst({ where: { id: input.serviceId, active: true } });
      if (!s) throw badRequest('Servicio no disponible');
      priceCents = s.priceCents;
    }
    return tx.appointment.update({
      where: { id },
      // Con la hora nueva hay que volver a confirmar la asistencia.
      data: { startAt, endAt, priceCents, serviceId: input.serviceId ?? current.serviceId, notes: input.notes ?? current.notes, attendance: null, attendanceAt: null, attendanceBy: null },
      include: withRelations,
    });
  }, { isolationLevel: 'Serializable' });

  // El .ics adjunto lleva el mismo UID con un SEQUENCE mayor: el calendario mueve la cita, no la duplica.
  if (updated.status === 'CONFIRMED') void notifyRescheduled(updated, settings);
  return updated;
}

/** Reembolsa (total o parcialmente) un pago. Devuelve el reembolso creado. */
export async function refundPayment(paymentId: string, opts: { amountCents?: number; reason?: string; requestedBy: 'CLIENT' | 'ADMIN' | 'SYSTEM' }) {
  const payment = await prisma.payment.findUnique({ where: { id: paymentId } });
  if (!payment) throw notFound('Pago no encontrado');
  if (!['COMPLETED', 'PARTIALLY_REFUNDED'].includes(payment.status) || !payment.providerCaptureId)
    throw badRequest('Este pago no admite reembolso');
  const remaining = payment.amountCents - payment.refundedCents;
  const amount = opts.amountCents ?? remaining;
  if (!Number.isInteger(amount) || amount <= 0 || amount > remaining)
    throw badRequest(`Importe no válido. Máximo reembolsable: ${centsToAmount(remaining)} ${payment.currency}`);

  const provider = getProvider(payment.provider);
  if (!provider.refund) throw badRequest(`${provider.label} no admite reembolsos automáticos`);
  const { refundId } = await provider.refund({
    captureId: payment.providerCaptureId,
    amountCents: amount,
    currency: payment.currency,
    idempotencyKey: randomUUID(),
    note: opts.reason,
  });

  const refundedCents = payment.refundedCents + amount;
  const [refund] = await prisma.$transaction([
    prisma.refund.create({ data: { paymentId, amountCents: amount, providerRefundId: refundId, reason: opts.reason, requestedBy: opts.requestedBy } }),
    prisma.payment.update({
      where: { id: paymentId },
      data: { refundedCents, status: refundedCents >= payment.amountCents ? 'REFUNDED' : 'PARTIALLY_REFUNDED' },
    }),
  ]);
  await rectifyRefund(refund.id);
  return refund;
}

type PaymentLike = { status: string; provider: string };
const isActivePayment = (p: PaymentLike) => ['COMPLETED', 'PARTIALLY_REFUNDED'].includes(p.status);

/**
 * Devuelve desde el panel un pago online sin cancelar la cita:
 * - «No vino»: el administrador decide devolver todo o parte;
 * - «Corregir cobro» de una cita que aún no ha terminado (p. ej. cobro duplicado o importe
 *   equivocado), con motivo. Si se devuelve todo, la cita sigue en pie y se cobrará en el local.
 * Las citas ya realizadas no se reembolsan.
 */
export async function refundWithoutCancel(appointmentId: string, opts: { amountCents?: number; reason?: string }) {
  const settings = await getSettings();
  const a = await prisma.appointment.findUniqueOrThrow({ where: { id: appointmentId }, include: withRelations });
  const correcting = a.status === 'CONFIRMED' && a.endAt > new Date();
  if (!correcting && a.status !== 'NO_SHOW') throw badRequest('Las citas realizadas o canceladas no se reembolsan');
  if (correcting && !opts.reason?.trim()) throw badRequest('Indica el motivo de la corrección');
  const p = a.payments.find((x) => x.providerCaptureId && isActivePayment(x));
  if (!p) throw badRequest('Esta cita no tiene un pago online que reembolsar');
  const refund = await refundPayment(p.id, { amountCents: opts.amountCents, reason: opts.reason?.trim() || 'Devolución del importe', requestedBy: 'ADMIN' });
  const full = p.refundedCents + refund.amountCents >= p.amountCents;
  if (correcting && full) await prisma.appointment.update({ where: { id: appointmentId }, data: { paymentMethod: 'cash' } });
  sendEmailSafe(
    a.client.email,
    'Reembolso de tu cita',
    `Hola ${a.client.name},\n\nTe hemos devuelto ${centsToAmount(refund.amountCents)} ${settings.currency} de tu cita del ${fmt(a.startAt, settings.timezone)} a la cuenta con la que pagaste. Puede tardar unos días en aparecer.${opts.reason ? `\nMotivo: ${opts.reason}` : ''}${correcting ? `\n\nTu cita sigue en pie.${full ? ' Pagarás en el local.' : ''}` : ''}`,
  );
  return { appointment: await prisma.appointment.findUniqueOrThrow({ where: { id: appointmentId }, include: withRelations }), refundedCents: refund.amountCents };
}

/**
 * Cancela una cita. Si está pagada online se devuelve el dinero a la vez: el cliente siempre
 * recibe todo; el administrador puede devolver una parte (`refundCents`) o nada (`refund: false`).
 * Si está cobrada en el local solo la cancela el administrador a propósito (`allowCashPaid`),
 * devolviendo el dinero en mano; las cancelaciones en bloque se la saltan.
 */
export async function cancelAppointment(
  actor: Actor | { id: null; role: 'SYSTEM' },
  id: string,
  opts: { reason?: string; refund?: boolean; refundCents?: number; notify?: boolean; allowCashPaid?: boolean } = {},
) {
  const settings = await getSettings();
  const a =
    actor.role === 'SYSTEM'
      ? await prisma.appointment.findUniqueOrThrow({ where: { id }, include: withRelations })
      : await loadForActor(actor as Actor, id);
  if (!['CONFIRMED', 'PENDING_PAYMENT'].includes(a.status)) throw badRequest('La cita ya no está activa');
  if (a.endAt <= new Date()) throw badRequest('La cita ya ha terminado y no se puede cancelar');
  if (actor.role === 'CLIENT') assertClientNotice(settings, a.startAt, 'cancelar');

  // El cliente siempre recibe reembolso completo; admin/sistema deciden (por defecto sí).
  const doRefund = actor.role === 'CLIENT' ? true : opts.refund ?? true;
  const cashPaid = a.payments.filter((p) => p.provider === 'cash' && isActivePayment(p));
  if (cashPaid.length && !opts.allowCashPaid) {
    throw conflict(
      actor.role === 'CLIENT'
        ? 'Esta cita ya está cobrada en el local. Para cancelarla, habla con la peluquería.'
        : 'La cita está cobrada en el local: cancélala desde la Agenda para devolver el dinero en mano.',
      'PAID_IN_SHOP',
    );
  }
  const online = a.payments.filter((p) => p.providerCaptureId && isActivePayment(p));
  if (opts.refundCents !== undefined && online.length !== 1) throw badRequest('Esta cita no tiene un pago online que devolver');
  let refundedCents = 0;
  if (doRefund) {
    // Primero se devuelve el dinero: si PayPal falla, la cita no se cancela.
    for (const p of online) {
      try {
        const r = await refundPayment(p.id, { amountCents: opts.refundCents, reason: opts.reason ?? 'Cancelación de cita', requestedBy: actor.role });
        refundedCents += r.amountCents;
      } catch (e) {
        if (e instanceof HttpError && e.status < 500) throw e;
        console.error('[reembolso]', e);
        throw new HttpError(502, actor.role === 'CLIENT'
          ? 'No hemos podido devolverte el dinero, así que la cita no se ha cancelado. Inténtalo de nuevo o llama a la peluquería.'
          : `No se ha podido devolver el dinero, así que la cita no se ha cancelado. ${e instanceof Error ? e.message : ''}`.trim(), 'REFUND_FAILED');
      }
    }
  }
  const returnedCash = doRefund ? cashPaid : [];
  const cashCents = returnedCash.reduce((n, p) => n + p.amountCents - p.refundedCents, 0);
  if (returnedCash.length) {
    for (const p of returnedCash) {
      const [refund] = await prisma.$transaction([
        prisma.refund.create({ data: { paymentId: p.id, amountCents: p.amountCents - p.refundedCents, reason: opts.reason ?? 'Cancelación de cita', requestedBy: actor.role } }),
        prisma.payment.update({ where: { id: p.id }, data: { status: 'REFUNDED', refundedCents: p.amountCents } }),
      ]);
      await rectifyRefund(refund.id);
    }
  }

  const cancelled = await prisma.appointment.update({
    where: { id },
    data: { status: 'CANCELLED', cancelledAt: new Date(), cancelledBy: actor.role, cancelReason: opts.reason, holdExpiresAt: null },
    include: withRelations,
  });

  if (a.status === 'CONFIRMED' && opts.notify !== false) {
    const refundText = (refundedCents ? `\nTe hemos devuelto ${centsToAmount(refundedCents)} ${settings.currency} a la cuenta con la que pagaste. Puede tardar unos días en aparecer.` : '')
      + (cashCents ? `\nTe devolvemos ${centsToAmount(cashCents)} ${settings.currency} en mano.` : '');
    const who = actor.role === 'CLIENT' ? 'Has cancelado' : 'La peluquería ha cancelado';
    sendEmailSafe(
      a.client.email,
      'Cita cancelada',
      `Hola ${a.client.name},\n\n${who} tu cita del ${fmt(a.startAt, settings.timezone)}.${opts.reason && actor.role !== 'CLIENT' ? `\nMotivo: ${opts.reason}` : ''}${refundText}`,
    );
  }
  return { appointment: cancelled, refundedCents, cashRefundedCents: cashCents };
}

/** Libera los huecos de pagos online que no se completaron a tiempo. */
export async function expirePendingPayments() {
  const res = await prisma.appointment.updateMany({
    where: { status: 'PENDING_PAYMENT', holdExpiresAt: { lte: new Date() } },
    data: { status: 'CANCELLED', cancelledAt: new Date(), cancelledBy: 'SYSTEM', cancelReason: 'Pago no completado a tiempo' },
  });
  return res.count;
}

// ============================================================== Pago online

type ApptWithRelations = Awaited<ReturnType<typeof loadForActor>>;

/** Crea un único pedido online para una o varias citas pendientes (p. ej. una serie). */
async function startPaymentFor(appts: ApptWithRelations[], reference: string, description: string) {
  const settings = await getSettings();
  if (!appts.length) throw badRequest('No hay citas pendientes de pago');
  const now = new Date();
  if (appts.some((a) => a.status !== 'PENDING_PAYMENT' || !a.holdExpiresAt || a.holdExpiresAt <= now))
    throw badRequest('La reserva ha caducado. Vuelve a elegir hora.');
  const provider = getProvider(appts[0].paymentMethod);
  if (!provider.createOrder) throw badRequest('Este método no requiere pago online');
  const total = appts.reduce((sum, a) => sum + a.priceCents, 0);
  const { orderId } = await provider.createOrder({ reference, description, amountCents: total, currency: settings.currency });
  // Un registro de pago por cita (comparten pedido y cobro) para poder reembolsar cada una por separado.
  await prisma.payment.createMany({
    data: appts.map((a) => ({ appointmentId: a.id, provider: provider.id, providerOrderId: orderId, amountCents: a.priceCents, currency: settings.currency })),
  });
  return { orderId, amountCents: total };
}

/** Inicia el pago online de una cita pendiente. */
export async function startOnlinePayment(actor: Actor, appointmentId: string) {
  const settings = await getSettings();
  const a = await loadForActor(actor, appointmentId);
  return startPaymentFor([a], a.id, `${a.service.name} - ${fmt(a.startAt, settings.timezone)}`);
}

/** Inicia el pago conjunto de todas las citas pendientes de una serie. */
export async function startSeriesPayment(actor: Actor, seriesId: string) {
  const series = await loadSeriesForActor(actor, seriesId);
  const appts = await prisma.appointment.findMany({ where: { seriesId: series.id, status: 'PENDING_PAYMENT' }, include: withRelations, orderBy: { startAt: 'asc' } });
  return startPaymentFor(appts, series.id, `${appts.length} citas de ${appts[0]?.service.name ?? 'peluquería'} (cada ${series.intervalDays} días)`);
}

/**
 * Cobra un pedido aprobado por el cliente y confirma todas sus citas.
 * Si alguna cita perdió el hueco mientras se pagaba, se le devuelve su parte.
 */
async function completeOrder(actor: Actor, orderId: string) {
  const settings = await getSettings();
  const payments = await prisma.payment.findMany({
    where: { providerOrderId: orderId, ...(actor.role !== 'ADMIN' && { appointment: { clientId: actor.id } }) },
  });
  if (!payments.length) throw notFound('Pago no encontrado');

  if (payments.some((p) => p.status !== 'COMPLETED')) {
    const provider = getProvider(payments[0].provider);
    const capture = await provider.captureOrder!(orderId);
    const expected = payments.reduce((sum, p) => sum + p.amountCents, 0);
    if (capture.amountCents !== expected) {
      await prisma.payment.updateMany({ where: { providerOrderId: orderId }, data: { status: 'FAILED' } });
      throw badRequest('El importe cobrado no coincide');
    }
    await prisma.payment.updateMany({
      where: { providerOrderId: orderId },
      data: { status: 'COMPLETED', providerCaptureId: capture.captureId, payerEmail: capture.payer?.email ?? null, payerId: capture.payer?.id ?? null, capturedAt: new Date() },
    });
  }

  const confirmed: string[] = [];
  const lost: string[] = [];
  for (const p of payments) {
    const ok = await prisma.$transaction(async (tx) => {
      const fresh = await tx.appointment.findUniqueOrThrow({ where: { id: p.appointmentId } });
      if (fresh.status === 'CONFIRMED') return true; // ya confirmada (reintento)
      if (fresh.status === 'CANCELLED') {
        if (fresh.cancelledBy !== 'SYSTEM') return false; // la canceló una persona: no se revive
        try {
          await assertSlotBookable(tx, settings, fresh.startAt, fresh.id);
        } catch {
          return false;
        }
      }
      await tx.appointment.update({ where: { id: fresh.id }, data: { status: 'CONFIRMED', holdExpiresAt: null, cancelledAt: null, cancelledBy: null, cancelReason: null } });
      return true;
    }, { isolationLevel: 'Serializable' });
    (ok ? confirmed : lost).push(p.appointmentId);
  }

  let lostRefundCents = 0;
  for (const id of lost) {
    const p = await prisma.payment.findFirstOrThrow({ where: { providerOrderId: orderId, appointmentId: id } });
    if (p.refundedCents < p.amountCents) {
      lostRefundCents += (await refundPayment(p.id, { requestedBy: 'SYSTEM', reason: 'El hueco ya no estaba disponible' })).amountCents;
    }
    await prisma.appointment.update({ where: { id }, data: { status: 'CANCELLED', cancelledBy: 'SYSTEM', cancelReason: 'El hueco ya no estaba disponible al completar el pago' } });
  }

  // Ticket de compra automático para lo que se ha cobrado online.
  try {
    await issueOnlineTicket(orderId, confirmed);
  } catch (e) {
    console.error(`No se pudo emitir el ticket del pedido ${orderId}:`, e); // el admin puede emitirlo después
  }

  const appointments = await prisma.appointment.findMany({ where: { id: { in: confirmed } }, include: withRelations, orderBy: { startAt: 'asc' } });
  if (appointments.length === 1) void notifyConfirmed(appointments[0], settings);
  else if (appointments.length > 1) notifySeriesConfirmed(appointments, settings);
  return { appointments, lostCount: lost.length, lostRefundCents };
}

/** Confirma el pago online de una cita suelta. */
export async function completeOnlinePayment(actor: Actor, appointmentId: string, orderId: string) {
  const a = await loadForActor(actor, appointmentId);
  if (!a.payments.some((p) => p.providerOrderId === orderId)) throw notFound('Pago no encontrado');
  const r = await completeOrder(actor, orderId);
  if (r.lostCount) throw conflict('El hueco ya no estaba disponible. Te hemos devuelto el importe íntegro.');
  return r.appointments[0];
}

/** Confirma el pago conjunto de una serie. */
export async function completeSeriesPayment(actor: Actor, seriesId: string, orderId: string) {
  await loadSeriesForActor(actor, seriesId);
  return completeOrder(actor, orderId);
}

// ============================================================== Citas periódicas

async function loadSeriesForActor(actor: Actor, id: string) {
  const series = await prisma.appointmentSeries.findUnique({ where: { id } });
  if (!series || (actor.role !== 'ADMIN' && series.clientId !== actor.id)) throw notFound('Serie no encontrada');
  return series;
}

export interface Occurrence {
  /** Quién tiene ya la hora pedida (solo para el administrador). */
  bookedBy?: Owner[];
  /** Hora pedida según la periodicidad. */
  requested: string;
  /** Hora propuesta (igual a la pedida o la alternativa más cercana); null si no hay hueco. */
  start: string | null;
  status: 'OK' | 'MOVED' | 'UNAVAILABLE';
  reason?: string;
}

const reasonText: Record<string, string> = {
  BOOKED: 'Ocupado a esa hora',
  CLOSED: 'No se atiende a esa hora',
  PAST: 'Hora ya pasada',
  OUT_OF_RANGE: 'Fuera del plazo de reserva',
};

/**
 * Calcula las fechas de una serie: cada `intervalDays` días a la misma hora,
 * hasta `until` (fecha local) o `count` citas, sin pasar del horizonte de reserva.
 * Si la hora pedida no está libre propone la más cercana ese día o en los 3 días siguientes.
 */
export async function previewSeries(input: { firstStart: string; intervalDays: number; count?: number; until?: string }, revealOwners = false) {
  const settings = await getSettings();
  const first = DateTime.fromISO(input.firstStart, { zone: settings.timezone });
  if (!first.isValid) throw badRequest('Fecha no válida');
  if (!Number.isInteger(input.intervalDays) || input.intervalDays < 1 || input.intervalDays > 365) throw badRequest('La periodicidad debe estar entre 1 y 365 días');
  const max = settings.recurringMaxAppointments;
  const horizon = DateTime.now().setZone(settings.timezone).endOf('day').plus({ days: settings.bookingHorizonDays });
  const until = input.until ? DateTime.fromISO(input.until, { zone: settings.timezone }).endOf('day') : horizon;
  const limit = Math.min(input.count ?? max, max);

  // Fechas pedidas. `plus({ days })` conserva la hora local aunque cambie el horario de verano.
  const requested: DateTime[] = [];
  for (let i = 0; requested.length < limit; i++) {
    const d = first.plus({ days: i * input.intervalDays });
    if (d > until || d > horizon) break;
    requested.push(d);
  }

  // Una sola consulta para todo el periodo.
  const from = first.startOf('day').toJSDate();
  const to = (requested.at(-1) ?? first).plus({ days: 4 }).endOf('day').toJSDate();
  const { appointments, closures } = await busyIntervals(prisma, from, to);
  const busy: BusyAppt[] = [...appointments];

  const slotsFor = (day: DateTime) => computeSlots({ date: day.toISODate()!, settings, appointments: busy, closures });
  const minutesOfDay = (d: DateTime) => d.hour * 60 + d.minute;

  const result: Occurrence[] = requested.map((req) => {
    const daySlots = slotsFor(req);
    const exact = daySlots.find((sl) => DateTime.fromISO(sl.start).toMillis() === req.toMillis());
    let start: string | null = null;
    let status: Occurrence['status'] = 'UNAVAILABLE';
    let reason: string | undefined;
    const bookedBy = revealOwners && exact?.reason === 'BOOKED'
      ? ownersAt(busy, new Date(exact.start).getTime(), new Date(exact.end).getTime())
      : [];

    if (exact?.available) {
      start = exact.start;
      status = 'OK';
    } else {
      reason = exact?.reason ? reasonText[exact.reason] : daySlots.length ? 'Hora fuera del horario' : 'Cerrado ese día';
      // Buscar el hueco libre más cercano a la misma hora: ese día y, si no, los 3 siguientes.
      for (let shift = 0; shift <= 3 && !start; shift++) {
        const day = req.plus({ days: shift });
        const target = minutesOfDay(req);
        const free = (shift === 0 ? daySlots : slotsFor(day))
          .filter((sl) => sl.available)
          .sort((a, b) =>
            Math.abs(minutesOfDay(DateTime.fromISO(a.start, { zone: settings.timezone })) - target) -
            Math.abs(minutesOfDay(DateTime.fromISO(b.start, { zone: settings.timezone })) - target));
        if (free[0]) {
          start = free[0].start;
          status = 'MOVED';
        }
      }
    }
    // Reservar en memoria el hueco elegido para que dos fechas de la serie no coincidan.
    if (start) busy.push({ startAt: new Date(start), endAt: new Date(new Date(start).getTime() + settings.slotMinutes * 60_000) });
    return { requested: req.toUTC().toISO()!, start, status, ...(reason && { reason }), ...(bookedBy.length && { bookedBy }) };
  });

  return { occurrences: result, maxAppointments: max, truncated: requested.length === max && (input.count ?? Infinity) > max };
}

/** Reserva todas las citas de una serie de una vez: o se crean todas o ninguna. */
export async function createSeries(
  actor: Actor,
  input: { clientId?: string; serviceId: string; intervalDays: number; starts: string[]; paymentMethod: string; notes?: string },
) {
  const settings = await getSettings();
  if (!settings.recurringEnabled && actor.role !== 'ADMIN') throw badRequest('Las reservas periódicas no están disponibles');
  const clientId = actor.role === 'ADMIN' && input.clientId ? input.clientId : actor.id;
  const provider = resolvePaymentMethod(actor, settings, input.paymentMethod, clientId);

  const starts = [...new Set(input.starts)].map((x) => new Date(x)).sort((a, b) => a.getTime() - b.getTime());
  if (starts.some((d) => Number.isNaN(d.getTime()))) throw badRequest('Alguna fecha no es válida');
  if (starts.length < 2) throw badRequest('Una serie necesita al menos 2 citas');
  if (starts.length > settings.recurringMaxAppointments) throw badRequest(`Como máximo se pueden reservar ${settings.recurringMaxAppointments} citas a la vez`);

  const created = await prisma.$transaction(async (tx) => {
    const client = await tx.user.findUnique({ where: { id: clientId } });
    if (!client || client.status === 'DELETED') throw notFound('Cliente no encontrado');
    if (client.role !== 'CLIENT') throw badRequest('Las cuentas de administrador no tienen citas. Elige un cliente.');
    const service = await tx.service.findFirst({ where: { id: input.serviceId, active: true } });
    if (!service) throw badRequest('Servicio no disponible');
    const series = await tx.appointmentSeries.create({ data: { clientId, intervalDays: input.intervalDays } });
    const holdExpiresAt = provider.online ? new Date(Date.now() + settings.paymentHoldMinutes * 60_000) : null;

    for (const start of starts) {
      let slot: Interval;
      try {
        // Las citas ya creadas en esta transacción cuentan como ocupadas.
        slot = await assertSlotBookable(tx, settings, start, undefined, actor.role === 'ADMIN');
      } catch (e) {
        (e as Error).message = `Cita del ${fmt(start, settings.timezone)}: ${(e as Error).message}`;
        throw e;
      }
      await tx.appointment.create({
        data: {
          clientId, serviceId: service.id, seriesId: series.id, startAt: slot.startAt, endAt: slot.endAt,
          priceCents: service.priceCents, paymentMethod: provider.id, notes: input.notes,
          status: provider.online ? 'PENDING_PAYMENT' : 'CONFIRMED', holdExpiresAt,
        },
      });
    }
    return series;
  }, { isolationLevel: 'Serializable', timeout: 20_000 });

  const appointments = await prisma.appointment.findMany({ where: { seriesId: created.id }, include: withRelations, orderBy: { startAt: 'asc' } });
  if (!provider.online) notifySeriesConfirmed(appointments, settings);
  return {
    series: created,
    appointments,
    totalCents: appointments.reduce((sum, a) => sum + a.priceCents, 0),
    pendingPayment: provider.online,
  };
}

function notifySeriesConfirmed(appts: { startAt: Date; client: { email: string | null; name: string }; service: { name: string }; paymentMethod: string }[], settings: Settings) {
  const a = appts[0];
  const list = appts.map((x) => `  • ${fmt(x.startAt, settings.timezone)}`).join('\n');
  const pago = a.paymentMethod === 'cash' ? 'Pagarás cada cita en el local.' : 'El pago se ha realizado correctamente.';
  sendEmailSafe(
    a.client.email,
    `${appts.length} citas reservadas`,
    `Hola ${a.client.name},\n\nHemos reservado ${appts.length} citas de ${a.service.name}:\n\n${list}\n\n${pago}\nPuedes cambiar o cancelar cada una desde la app hasta ${settings.clientCancelMinNoticeMinutes} minutos antes.`,
  );
}

/**
 * Cancela las citas activas de una serie (todas las futuras, o desde una cita concreta).
 * Al cliente se le saltan las que ya no cumplen la antelación mínima.
 */
export async function cancelSeries(actor: Actor, seriesId: string, opts: { fromAppointmentId?: string; reason?: string; refund?: boolean; notify?: boolean } = {}) {
  const settings = await getSettings();
  await loadSeriesForActor(actor, seriesId);
  let from = new Date();
  if (opts.fromAppointmentId) {
    const a = await prisma.appointment.findFirst({ where: { id: opts.fromAppointmentId, seriesId } });
    if (!a) throw notFound('Cita no encontrada en la serie');
    from = a.startAt;
  }
  const appts = await prisma.appointment.findMany({
    where: { seriesId, status: { in: ['CONFIRMED', 'PENDING_PAYMENT'] }, startAt: { gte: from } },
    orderBy: { startAt: 'asc' },
    include: { client: { select: { name: true, email: true } } },
  });

  const cancelled: Date[] = [];
  let skipped = 0;
  let refundedCents = 0;
  for (const a of appts) {
    if (actor.role === 'CLIENT' && !canClientChange(settings, a.startAt)) {
      skipped++;
      continue;
    }
    let r;
    try {
      r = await cancelAppointment(actor, a.id, { reason: opts.reason, refund: opts.refund, notify: false });
    } catch (e) {
      if (isPaidInShop(e)) { skipped++; continue; } // cobrada en el local: se deja como está
      throw e;
    }
    refundedCents += r.refundedCents;
    if (a.status === 'CONFIRMED') cancelled.push(a.startAt);
  }

  if (cancelled.length && opts.notify !== false) {
    const who = actor.role === 'CLIENT' ? 'Has cancelado' : 'La peluquería ha cancelado';
    const refundText = refundedCents ? `\n\nTe hemos devuelto ${centsToAmount(refundedCents)} ${settings.currency}. Puede tardar unos días en aparecer.` : '';
    sendEmailSafe(
      appts[0].client.email,
      `${cancelled.length} citas canceladas`,
      `Hola ${appts[0].client.name},\n\n${who} estas citas:\n\n${cancelled.map((d) => `  • ${fmt(d, settings.timezone)}`).join('\n')}${opts.reason && actor.role !== 'CLIENT' ? `\n\nMotivo: ${opts.reason}` : ''}${refundText}`,
    );
  }
  return { cancelled: appts.length - skipped, skipped, refundedCents };
}

export const isPaidInShop = (e: unknown) => e instanceof HttpError && e.code === 'PAID_IN_SHOP';

export { withRelations };
