import { Router, type NextFunction, type Request, type Response } from 'express';
import { forbidden } from '../lib/errors.js';
import { z } from 'zod';
import { requireAuth } from '../lib/auth.js';
import { prisma } from '../lib/db.js';
import {
  cancelAppointment, cancelSeries, completeOnlinePayment, completeSeriesPayment, createAppointment, createSeries,
  previewSeries, rescheduleAppointment, startOnlinePayment, startSeriesPayment, withRelations,
} from '../services/appointments.js';
import { withCalendarUrl } from '../services/calendar.js';
import { actor, h } from './util.js';

export const appointmentsRouter = Router();
appointmentsRouter.use(requireAuth);

/** Reservar es cosa de clientes; el admin crea citas desde la Agenda del panel. */
const clientOnly = (req: Request, _res: Response, next: NextFunction) =>
  req.user?.role === 'ADMIN' ? next(forbidden('Los administradores no reservan citas propias. Usa la Agenda para reservar a un cliente.')) : next();

appointmentsRouter.get('/', h(async (req, res) => {
  const appointments = await prisma.appointment.findMany({
    where: { clientId: req.user!.id, NOT: { status: 'CANCELLED', cancelledBy: 'SYSTEM' } },
    include: withRelations,
    orderBy: { startAt: 'desc' },
    take: 2000, // el historial se filtra por año y mes en la web
  });
  // Solo el cliente recibe el enlace del calendario (.ics) de sus citas.
  res.json(appointments.map(withCalendarUrl));
}));

const createSchema = z.object({
  serviceId: z.string(),
  startAt: z.string(),
  paymentMethod: z.string(),
  notes: z.string().max(500).optional(),
});

appointmentsRouter.post('/', clientOnly, h(async (req, res) => {
  const data = createSchema.parse(req.body);
  // Un cliente siempre reserva para sí mismo.
  res.status(201).json(withCalendarUrl(await createAppointment({ ...actor(req), role: 'CLIENT' }, data)));
}));

appointmentsRouter.patch('/:id', h(async (req, res) => {
  const data = z.object({ startAt: z.string(), serviceId: z.string().optional(), notes: z.string().max(500).optional() }).parse(req.body);
  res.json(withCalendarUrl(await rescheduleAppointment({ ...actor(req), role: 'CLIENT' }, req.params.id, data)));
}));

appointmentsRouter.post('/:id/cancel', h(async (req, res) => {
  const { reason } = z.object({ reason: z.string().max(300).optional() }).parse(req.body ?? {});
  const r = await cancelAppointment({ ...actor(req), role: 'CLIENT' }, req.params.id, { reason });
  res.json({ ...r, appointment: withCalendarUrl(r.appointment) });
}));

// --- Citas periódicas (varias de una vez) ---
export const seriesPreviewSchema = z.object({
  firstStart: z.string(),
  intervalDays: z.number().int().min(1).max(365),
  count: z.number().int().min(2).optional(),
  until: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
});

appointmentsRouter.post('/series/preview', h(async (req, res) => {
  res.json(await previewSeries(seriesPreviewSchema.parse(req.body)));
}));

export const seriesCreateSchema = z.object({
  serviceId: z.string(),
  intervalDays: z.number().int().min(1).max(365),
  starts: z.array(z.string()).min(2).max(200),
  paymentMethod: z.string(),
  notes: z.string().max(500).optional(),
});

appointmentsRouter.post('/series', clientOnly, h(async (req, res) => {
  const r = await createSeries({ ...actor(req), role: 'CLIENT' }, seriesCreateSchema.parse(req.body));
  res.status(201).json({ ...r, appointments: r.appointments.map(withCalendarUrl) });
}));

appointmentsRouter.post('/series/:id/cancel', h(async (req, res) => {
  const { reason } = z.object({ reason: z.string().max(300).optional() }).parse(req.body ?? {});
  res.json(await cancelSeries({ ...actor(req), role: 'CLIENT' }, req.params.id, { reason }));
}));

appointmentsRouter.post('/series/:id/pay/start', h(async (req, res) => {
  res.json(await startSeriesPayment({ ...actor(req), role: 'CLIENT' }, req.params.id));
}));

appointmentsRouter.post('/series/:id/pay/complete', h(async (req, res) => {
  const { orderId } = z.object({ orderId: z.string() }).parse(req.body);
  const r = await completeSeriesPayment({ ...actor(req), role: 'CLIENT' }, req.params.id, orderId);
  res.json({ ...r, appointments: r.appointments.map(withCalendarUrl) });
}));

// --- Pago online (PayPal y futuros proveedores) ---
appointmentsRouter.post('/:id/pay/start', h(async (req, res) => {
  res.json(await startOnlinePayment({ ...actor(req), role: 'CLIENT' }, req.params.id));
}));

appointmentsRouter.post('/:id/pay/complete', h(async (req, res) => {
  const { orderId } = z.object({ orderId: z.string() }).parse(req.body);
  const a = await completeOnlinePayment({ ...actor(req), role: 'CLIENT' }, req.params.id, orderId);
  res.json(a ? withCalendarUrl(a) : a);
}));
