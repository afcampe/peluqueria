import { Fragment, useCallback, useEffect, useMemo, useState } from 'react';
import { BlockModal } from '../../components/BlockModal';
import { RecurrencePlanner, type SeriesPlan } from '../../components/RecurrencePlanner';
import { EmailReminderButton } from '../../components/EmailReminderButton';
import { TomorrowReminders } from '../../components/TomorrowReminders';
import { SlotPicker } from '../../components/SlotPicker';
import { TicketButtons } from '../../components/TicketButton';
import { Link } from 'react-router-dom';
import { Alert, Badge, ErrorAlert, Modal, Spinner, confirmDialog, errMsg } from '../../components/ui';
import { canCorrectCharge, canIssueTicket, canMarkNoShow, cashPayment, onlinePayment, paymentInfo, ticketOf, ticketsOf } from '../../lib/payment';
import { api } from '../../lib/api';
import { addDays, addMonths, attendanceText, contactLine, dateLong, dateShort, isoToLocalDate, isoWeekday, isBooked, localISODate, methodLabel, money, monthLabel, startOfMonth, startOfWeek, shownStatus, statusLabel, time, weekLabel } from '../../lib/format';
import { isBlock } from '../../lib/blocks';
import { useSession } from '../../lib/session';
import type { Appointment, Closure, PublicConfig, User } from '../../lib/types';
import { IconChevronLeft, IconChevronRight, IconRepeat, IconTicket } from '../../components/icons';
const waUrl = (phone: string | null, text: string) => {
  if (!phone) return null;
  let d = phone.replace(/\D/g, '');
  if (d.length === 9) d = `34${d}`;
  return `https://wa.me/${d}?text=${encodeURIComponent(text)}`;
};

type View = 'list' | 'week' | 'month';
type ModalState = { kind: 'new' | 'move' | 'cancel' | 'refund' | 'cash' | 'detail'; appt?: Appointment };
const VIEW_KEY = 'pa_agenda_view';
const readView = (): View => { try { const v = localStorage.getItem(VIEW_KEY); return v === 'week' || v === 'month' ? v : 'list'; } catch { return 'list'; } };

export function Agenda() {
  const { config } = useSession();
  const [view, setViewState] = useState<View>(readView);
  const [from, setFrom] = useState(localISODate());
  const [to, setTo] = useState(localISODate());
  const [anchor, setAnchor] = useState(localISODate()); // día de referencia de las vistas semana y mes
  const [selectedDay, setSelectedDay] = useState(localISODate());
  const [status, setStatus] = useState('');
  const [list, setList] = useState<Appointment[] | null>(null);
  const [closures, setClosures] = useState<Closure[]>([]);
  const [error, setError] = useState('');
  const [flash, setFlash] = useState('');
  const [modal, setModal] = useState<ModalState | null>(null);
  const [blockDay, setBlockDay] = useState<string | null>(null); // ventana «Bloquear horas»
  const [blockVersion, setBlockVersion] = useState(0);
  const [slot, setSlot] = useState<string | null>(null); // franja elegida en la vista Semana: «AAAA-MM-DD HH:MM»

  const setView = (v: View) => { setSlot(null); setViewState(v); try { localStorage.setItem(VIEW_KEY, v); } catch { /* sin almacenamiento */ } };

  // Rango que se pide al servidor según la vista
  const range = useMemo(() => {
    if (view === 'week') { const s = startOfWeek(anchor); return { from: s, to: addDays(s, 6) }; }
    if (view === 'month') { const s = startOfWeek(startOfMonth(anchor)); return { from: s, to: addDays(s, 41) }; }
    return { from, to };
  }, [view, anchor, from, to]);

  // soft: recarga sin vaciar la vista (tras una acción, para no perder la posición)
  const load = useCallback((soft = false) => {
    if (!soft) setList(null);
    const q = new URLSearchParams({ from: range.from, to: range.to, ...(status && { status }) });
    api.get<Appointment[]>(`/admin/appointments?${q}`).then(setList).catch((e) => setError(e.message));
  }, [range.from, range.to, status]);
  useEffect(() => { load(); }, [load]);
  const loadClosures = useCallback(() => { api.get<Closure[]>('/admin/closures').then(setClosures).catch(() => {}); }, []);
  useEffect(() => { loadClosures(); }, [loadClosures]);

  const done = (msg: string) => { setModal(null); setSlot(null); setError(''); setFlash(msg); load(true); setBlockVersion((v) => v + 1); };
  const unblock = async (c: Closure) => {
    const ok = await confirmDialog({
      title: 'Desbloquear', confirmLabel: 'Desbloquear',
      message: `${dateShort(c.startAt)}, de ${time(c.startAt)} a ${time(c.endAt)}${c.reason ? ` (${c.reason})` : ''}. Los clientes podrán volver a reservar.`,
    });
    if (!ok) return;
    try { await api.del(`/admin/closures/${c.id}`); done('Horas desbloqueadas'); } catch (e) { setError(errMsg(e)); }
    loadClosures();
  };
  const act: CardActions = {
    open: (kind, a) => setModal({ kind, appt: a }),
    setStatus: async (a, s) => {
      try { await api.patch(`/admin/appointments/${a.id}`, { status: s }); done(s === 'NO_SHOW' ? `Apuntado: ${a.client.name} no vino` : `Corregido: ${a.client.name} sí vino`); } catch (e) { setError(errMsg(e)); }
    },
    attendance: async (a, answer) => {
      try { await api.post(`/admin/appointments/${a.id}/attendance`, { answer }); done(answer === 'YES' ? `Asistencia de ${a.client.name} confirmada` : `Confirmación de ${a.client.name} quitada`); } catch (e) { setError(errMsg(e)); }
    },
    issueTicket: async (a) => {
      try {
        const r = await api.post<Appointment>(`/admin/appointments/${a.id}/ticket`);
        done(`Ticket ${ticketOf(r)?.number} generado para ${a.client.name}`);
      } catch (e) { setError(errMsg(e)); }
    },
  };
  const quick = (days: number) => { const d = localISODate(new Date(), days); setFrom(d); setTo(d); };

  // En semana y mes las canceladas solo se ven si se filtran expresamente.
  const shown = (list ?? []).filter((a) => view === 'list' || status === 'CANCELLED' || a.status !== 'CANCELLED');
  const byDay = new Map<string, Appointment[]>();
  shown.forEach((a) => { const k = isoToLocalDate(a.startAt); byDay.set(k, [...(byDay.get(k) ?? []), a]); });

  // Horas bloqueadas por día (si se filtra por estado, en las listas solo salen citas).
  const blocksOn = (d: string) => (status ? [] : closures.filter((c) => isBlock(c) && isoToLocalDate(c.startAt) === d));
  const listDays = [...new Set([...byDay.keys(), ...(status ? [] : closures.filter(isBlock).map((c) => isoToLocalDate(c.startAt)).filter((d) => d >= range.from && d <= range.to))])].sort();

  // Con «Mañana» elegido: botones para recordar de una vez todas las citas reservadas de mañana.
  const tomorrow = localISODate(new Date(), 1);
  const remindable = view === 'list' && from === tomorrow && to === tomorrow
    ? (list ?? []).filter((a) => a.status === 'CONFIRMED' && a.attendance !== 'NO').length : 0;

  // «Nueva cita» empieza en el día seleccionado del mes, si en él se puede reservar.
  const newApptDay = view === 'month' && selectedDay >= localISODate() && selectedDay <= localISODate(new Date(), config?.bookingHorizonDays ?? 365) ? selectedDay : undefined;

  const step = (dir: 1 | -1) => { setSlot(null); setAnchor(view === 'week' ? addDays(anchor, 7 * dir) : addMonths(anchor, dir)); };
  const goToday = () => { setSlot(null); setAnchor(localISODate()); setSelectedDay(localISODate()); };
  const title = view === 'week' ? weekLabel(startOfWeek(anchor)) : monthLabel(anchor);

  return (
    <div>
      <div className="page-head">
        <h1>Agenda</h1>
        <div className="actions">
          <button className="btn" onClick={() => setBlockDay(view === 'list' ? from : view === 'month' ? selectedDay : anchor)}>Bloquear horas</button>
          <button className="btn btn-primary" onClick={() => setModal({ kind: 'new' })}>
            Nueva cita{slot && ` · ${dateShort(`${slot.slice(0, 10)}T12:00:00Z`)}, ${slot.slice(11)}`}
          </button>
        </div>
      </div>

      <div className="agenda-toolbar">
        <div className="segmented" role="tablist" aria-label="Vista de la agenda">
          {([['list', 'Lista'], ['week', 'Semana'], ['month', 'Mes']] as const).map(([v, label]) => (
            <button key={v} role="tab" aria-selected={view === v} className={view === v ? 'active' : ''} onClick={() => setView(v)}>{label}</button>
          ))}
        </div>
        {view !== 'list' && (
          <div className="cal-nav">
            <button className="btn-icon" aria-label={view === 'week' ? 'Semana anterior' : 'Mes anterior'} onClick={() => step(-1)}><IconChevronLeft size={20} /></button>
            <strong className="cal-title">{title}</strong>
            <button className="btn-icon" aria-label={view === 'week' ? 'Semana siguiente' : 'Mes siguiente'} onClick={() => step(1)}><IconChevronRight size={20} /></button>
            <button className="btn btn-sm" onClick={goToday}>Hoy</button>
          </div>
        )}
        <label className="inline">Estado
          <select value={status} onChange={(e) => { setSlot(null); setStatus(e.target.value); }}>
            <option value="">Todos</option>
            {Object.entries(statusLabel).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
          </select>
        </label>
      </div>

      {view === 'list' && (
        <div className="filters">
          <button className="btn btn-sm" onClick={() => quick(0)}>Hoy</button>
          <button className="btn btn-sm" onClick={() => quick(1)}>Mañana</button>
          <button className="btn btn-sm" onClick={() => { setFrom(localISODate()); setTo(localISODate(new Date(), 7)); }}>7 días</button>
          <label>Desde<input type="date" value={from} onChange={(e) => setFrom(e.target.value)} /></label>
          <label>Hasta<input type="date" value={to} onChange={(e) => setTo(e.target.value)} /></label>
        </div>
      )}

      {remindable > 0 && <TomorrowReminders count={remindable} />}

      <Alert kind="ok">{flash}</Alert>
      <Alert>{error}</Alert>
      {!list && <Spinner />}

      {list && view === 'list' && (
        <>
          {listDays.length === 0 && <p className="empty">No hay citas en este periodo.</p>}
          {listDays.map((day) => <DayList key={day} day={day} appts={byDay.get(day) ?? []} blocks={blocksOn(day)} onUnblock={unblock} act={act} />)}
        </>
      )}

      {list && view === 'week' && config && (
        <WeekView start={startOfWeek(anchor)} byDay={byDay} config={config} closures={closures} onOpen={(a) => setModal({ kind: 'detail', appt: a })} onUnblock={unblock}
          slot={slot} onSlot={status ? null : setSlot} />
      )}

      {list && view === 'month' && config && (
        <>
          <MonthView anchor={anchor} byDay={byDay} config={config} closures={closures} selected={selectedDay}
            onSelect={(d) => { setSelectedDay(d); if (d.slice(0, 7) !== anchor.slice(0, 7)) setAnchor(d); }} />
          <p className="legend small mo-legend">
            <span><span className="mo-unpaid static">2</span> Citas pendientes de cobro</span>
            <span><i className="swatch swatch-closed" /> Cerrado</span>
            <span className="muted">Pulsa un día para ver sus citas.</span>
          </p>
          <div id="dia-seleccionado">
            {(byDay.get(selectedDay)?.length ?? 0) + blocksOn(selectedDay).length > 0
              ? <DayList day={selectedDay} appts={byDay.get(selectedDay) ?? []} blocks={blocksOn(selectedDay)} onUnblock={unblock} act={act} />
              : <><h2 className="day-title">{dateLong(`${selectedDay}T12:00:00Z`)}</h2><p className="empty">No hay citas este día.</p></>}
          </div>
        </>
      )}

      {blockDay && (
        <BlockModal initialDate={blockDay} version={blockVersion} onAppt={(kind, appt) => setModal({ kind, appt })}
          onClose={() => setBlockDay(null)} onDone={(m) => { setBlockDay(null); done(m); loadClosures(); }} />
      )}
      {modal?.kind === 'detail' && (
        <Modal title={`Cita de ${modal.appt!.client.name}`} onClose={() => setModal(null)}>
          <p className="muted">{dateLong(modal.appt!.startAt)}</p>
          <AppointmentCard a={modal.appt!} act={act} />
        </Modal>
      )}
      {modal?.kind === 'new' && (
        <NewAppointmentModal initialDate={newApptDay} initialStart={slot ? new Date(`${slot.slice(0, 10)}T${slot.slice(11)}`).toISOString() : null}
          onClose={() => setModal(null)} onDone={done} />
      )}
      {modal?.kind === 'move' && <MoveModal appt={modal.appt!} onClose={() => setModal(null)} onDone={done} />}
      {modal?.kind === 'cancel' && <CancelModal appt={modal.appt!} onClose={() => setModal(null)} onDone={done} />}
      {modal?.kind === 'refund' && <OnlineRefundModal appt={modal.appt!} onClose={() => setModal(null)} onDone={done} />}
      {modal?.kind === 'cash' && <CashModal appt={modal.appt!} onClose={() => setModal(null)} onDone={done} />}
    </div>
  );
}

// ================================================================ Tarjeta de cita

interface CardActions {
  open: (kind: 'move' | 'cancel' | 'refund' | 'cash', a: Appointment) => void;
  setStatus: (a: Appointment, s: string) => void;
  attendance: (a: Appointment, answer: 'YES' | 'NO' | null) => void;
  issueTicket: (a: Appointment) => void;
}

function DayList({ day, appts, blocks, onUnblock, act }: { day: string; appts: Appointment[]; blocks: Closure[]; onUnblock: (c: Closure) => void; act: CardActions }) {
  const rows = [...appts.map((a) => ({ at: a.startAt, a, c: null })), ...blocks.map((c) => ({ at: c.startAt, a: null, c }))].sort((x, y) => Date.parse(x.at) - Date.parse(y.at));
  return (
    <section>
      <h2 className="day-title">{dateLong(`${day}T12:00:00Z`)} <small className="muted">({[['RESERVED', 'reservadas'], ['CONFIRMED', 'confirmadas'], ['COMPLETED', 'realizadas']].map(([k, l]) => [appts.filter((a) => shownStatus(a) === k).length, l] as const).filter(([n]) => n).map(([n, l]) => `${n} ${n === 1 ? l.slice(0, -1) : l}`).join(' · ') || 'sin citas activas'})</small></h2>
      <div className="agenda">{rows.map(({ a, c }) => a ? <AppointmentCard key={a.id} a={a} act={act} /> : <BlockCard key={c!.id} c={c!} onUnblock={onUnblock} />)}</div>
    </section>
  );
}

function BlockCard({ c, onUnblock }: { c: Closure; onUnblock: (c: Closure) => void }) {
  return (
    <article className="card agenda-item agenda-block">
      <div className="agenda-time">{time(c.startAt)}<small>{time(c.endAt)}</small></div>
      <div className="agenda-main"><strong>Bloqueada</strong>{c.reason && ` · ${c.reason}`}</div>
      <div className="actions"><button className="btn btn-sm" onClick={() => onUnblock(c)}>Desbloquear</button></div>
    </article>
  );
}

function AppointmentCard({ a, act }: { a: Appointment; act: CardActions }) {
  const pay = paymentInfo(a);
  const online = onlinePayment(a);
  const active = isBooked(a) || (a.status === 'PENDING_PAYMENT' && new Date(a.endAt) > new Date()); // las ya terminadas no se mueven ni se cancelan
  const wa = waUrl(a.client.phone, `Hola ${a.client.name}, te escribimos de la peluquería por tu cita del ${dateShort(a.startAt)} a las ${time(a.startAt)}.`);
  return (
    <article className={`card agenda-item ${a.status === 'CANCELLED' ? 'dim' : ''}`}>
      <div className="agenda-time">{time(a.startAt)}<small>{time(a.endAt)}</small></div>
      <div className="agenda-main">
        <Link to={`/admin/usuarios/${a.client.id}`}><strong>{a.client.name}</strong></Link> <span className="muted small">{contactLine(a.client)}</span>
        <div>{a.service.name} · {money(a.priceCents)} · {methodLabel(a.paymentMethod)} · <span className={`pay pay-${pay.kind}`}>{pay.label}</span></div>
        {a.notes && <div className="muted small">Nota: {a.notes}</div>}
        {a.cancelReason && <div className="muted small">Motivo: {a.cancelReason} ({a.cancelledBy === 'CLIENT' ? 'cliente' : 'peluquería'})</div>}
        <Badge status={shownStatus(a)}>{statusLabel[shownStatus(a)]}</Badge>
        {a.attendance && a.status === 'CONFIRMED' && <div className="muted small">{attendanceText(a)}</div>}
        {a.series && <span className="series-badge"><IconRepeat size={14} /> cada {a.series.intervalDays} días</span>}
      </div>
      <div className="actions">
        {isBooked(a) && (a.attendance === 'YES'
          ? <button className="btn btn-sm" onClick={() => act.attendance(a, null)}>Quitar confirmación</button>
          : <button className="btn btn-sm btn-ok" onClick={() => act.attendance(a, 'YES')}>Confirmar asistencia</button>)}
        {active && <button className="btn btn-sm" onClick={() => act.open('move', a)}>Cambiar hora</button>}
        {canMarkNoShow(a) && <button className="btn btn-sm" onClick={() => act.setStatus(a, 'NO_SHOW')}>No vino</button>}
        {a.status === 'NO_SHOW' && <button className="btn btn-sm" onClick={() => act.setStatus(a, 'CONFIRMED')}>Sí vino</button>}
        {a.paymentMethod === 'cash' && !['CANCELLED', 'NO_SHOW'].includes(a.status) && !cashPayment(a) && (
          <button className="btn btn-sm" onClick={() => act.open('cash', a)}>Marcar cobrada</button>
        )}
        <TicketButtons tickets={ticketsOf(a)} />
        {canIssueTicket(a) && (
          <button className="btn btn-sm btn-ticket" onClick={() => act.issueTicket(a)}><IconTicket size={16} /> Generar ticket</button>
        )}
        {a.status === 'NO_SHOW' && online && <button className="btn btn-sm btn-refund" onClick={() => act.open('refund', a)}>Reembolsar</button>}
        {canCorrectCharge(a) && <button className="btn btn-sm" onClick={() => act.open('refund', a)}>Corregir cobro</button>}
        {active && <button className="btn btn-sm btn-danger" onClick={() => act.open('cancel', a)}>Cancelar</button>}
        {wa && <a className="btn btn-sm btn-wa" href={wa} target="_blank" rel="noreferrer">WhatsApp</a>}
        <EmailReminderButton appointmentId={a.id} disabledReason={!a.client.email ? 'El cliente no tiene email'
          : a.status !== 'CONFIRMED' || new Date(a.startAt) <= new Date() ? 'Solo para citas reservadas que aún no han pasado' : undefined} />
      </div>
    </article>
  );
}

// ================================================================ Vista semanal

const WEEKDAYS_SHORT = ['Lun', 'Mar', 'Mié', 'Jue', 'Vie', 'Sáb', 'Dom'];
const toMin = (hhmm: string) => Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3, 5));
const toHHMM = (m: number) => `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;

/** ¿Está la hora local `day hh:mm` dentro de algún cierre? */
const inClosure = (closures: Closure[], day: string, hhmm: string) => {
  const k = `${day} ${hhmm}`;
  return closures.some((c) => `${isoToLocalDate(c.startAt)} ${time(c.startAt)}` <= k && k < `${isoToLocalDate(c.endAt)} ${time(c.endAt)}`);
};
const dayClosed = (closures: Closure[], day: string) =>
  closures.some((c) => !isBlock(c) && isoToLocalDate(c.startAt) <= day && day <= isoToLocalDate(c.endAt));

function WeekView({ start, byDay, config, closures, onOpen, onUnblock, slot, onSlot }: {
  start: string; byDay: Map<string, Appointment[]>; config: PublicConfig; closures: Closure[]; onOpen: (a: Appointment) => void; onUnblock: (c: Closure) => void;
  // Franja elegida para la nueva cita («AAAA-MM-DD HH:MM»); con onSlot a null no se pueden elegir huecos.
  slot: string | null; onSlot: ((s: string | null) => void) | null;
}) {
  const days = Array.from({ length: 7 }, (_, i) => addDays(start, i));
  const step = config.slotMinutes;
  const isOpen = (day: string, hhmm: string) =>
    (config.weeklySchedule[String(isoWeekday(day))] ?? []).some((r) => r.start <= hhmm && hhmm < r.end) && !inClosure(closures, day, hhmm);

  const blockOn = (day: string, m: number) =>
    closures.find((c) => isBlock(c) && isoToLocalDate(c.startAt) === day && toMin(time(c.startAt)) < m + step && m < toMin(time(c.endAt)));

  // Filas: todas las franjas del horario semanal más las horas de citas que no encajen (p. ej. si cambió la duración).
  const rows = new Set<number>();
  Object.values(config.weeklySchedule).flat().forEach((r) => { for (let m = toMin(r.start); m + step <= toMin(r.end); m += step) rows.add(m); });
  const cell = new Map<string, Appointment[]>();
  days.forEach((d) => (byDay.get(d) ?? []).forEach((a) => {
    const m = toMin(time(a.startAt));
    rows.add(m);
    const k = `${d} ${toHHMM(m)}`;
    cell.set(k, [...(cell.get(k) ?? []), a]);
  }));
  const sorted = [...rows].sort((a, b) => a - b);
  const today = localISODate();

  if (!sorted.length) return <p className="empty">No hay horario configurado.</p>;
  return (
    <div className="week-scroll">
      <div className="week-grid" style={{ gridTemplateColumns: `64px repeat(7, minmax(110px, 1fr))` }}>
        <div className="wk-corner" />
        {days.map((d, i) => (
          <div key={d} className={`wk-head ${d === today ? 'is-today' : ''}`}>
            <span>{WEEKDAYS_SHORT[i]}</span><strong>{Number(d.slice(8))}</strong>
            <small>{(byDay.get(d) ?? []).length || ''}</small>
          </div>
        ))}
        {sorted.map((m, ri) => {
          const hhmm = toHHMM(m);
          const gap = ri > 0 && m - sorted[ri - 1] > step;
          return (
            <Fragment key={m}>
              <div className={`wk-time ${gap ? 'gap' : ''}`}>{hhmm}</div>
              {days.map((d) => {
                const appts = cell.get(`${d} ${hhmm}`) ?? [];
                const inHours = (config.weeklySchedule[String(isoWeekday(d))] ?? []).some((r) => r.start <= hhmm && hhmm < r.end);
                const block = inHours ? blockOn(d, m) : undefined;
                // Hueco libre que aún no ha pasado: se puede elegir para la nueva cita.
                const key = `${d} ${hhmm}`;
                const free = !!onSlot && isOpen(d, hhmm) && !appts.length && !block && new Date(`${d}T${hhmm}`) > new Date();
                return (
                  <div key={d} className={`wk-cell ${isOpen(d, hhmm) ? '' : 'closed'} ${gap ? 'gap' : ''} ${d === today ? 'is-today' : ''}`}>
                    {appts.map((a) => {
                      const pay = paymentInfo(a);
                      return (
                        <button key={a.id} type="button" className={`cal-appt st-${shownStatus(a)} pay-${pay.kind}`} onClick={() => onOpen(a)}
                          title={`${time(a.startAt)}–${time(a.endAt)} · ${a.client.name} · ${a.service.name} · ${pay.label} · ${statusLabel[shownStatus(a)]}`}>
                          <strong>{shownStatus(a) === 'CONFIRMED' ? '✓ ' : shownStatus(a) === 'DECLINED' ? '✕ ' : ''}{a.client.name}</strong>
                          <span>{a.service.name}</span>
                          <i className="pay-dot" aria-label={pay.label} />
                        </button>
                      );
                    })}
                    {block && !appts.length && (
                      <button type="button" className="wk-block" onClick={() => onUnblock(block)} title={`${time(block.startAt)}–${time(block.endAt)} · Bloqueada${block.reason ? ` · ${block.reason}` : ''}`}>
                        <strong>Bloqueada</strong>{block.reason && <span>{block.reason}</span>}
                      </button>
                    )}
                    {free && (
                      <button type="button" className={`wk-pick ${slot === key ? 'selected' : ''}`} aria-pressed={slot === key}
                        onClick={() => onSlot?.(slot === key ? null : key)}
                        title={`${dateShort(`${d}T12:00:00Z`)}, ${hhmm} · elegir esta hora para una cita nueva`}>
                        <span>{slot === key ? `✓ ${hhmm}` : '+'}</span>
                      </button>
                    )}
                  </div>
                );
              })}
            </Fragment>
          );
        })}
      </div>
      <p className="legend small">
        <span><i className="pay-dot pay-paid" /> Pagada</span>
        <span><i className="pay-dot pay-unpaid" /> Pendiente de cobro</span>
        <span><i className="swatch swatch-closed" /> Cerrado</span>
        <span className="muted">Pulsa una cita para ver sus opciones{onSlot && ', o un hueco libre para elegir el día y la hora de una cita nueva'}.</span>
      </p>
    </div>
  );
}

// ================================================================ Vista mensual

function MonthView({ anchor, byDay, config, closures, selected, onSelect }: {
  anchor: string; byDay: Map<string, Appointment[]>; config: PublicConfig; closures: Closure[]; selected: string; onSelect: (d: string) => void;
}) {
  const gridStart = startOfWeek(startOfMonth(anchor));
  const month = anchor.slice(0, 7);
  const today = localISODate();
  const days = Array.from({ length: 42 }, (_, i) => addDays(gridStart, i));
  return (
    <div className="month-grid" role="grid" aria-label={monthLabel(anchor)}>
      {WEEKDAYS_SHORT.map((w) => <div key={w} className="mo-head">{w}</div>)}
      {days.map((d) => {
        const appts = byDay.get(d) ?? [];
        const closed = !(config.weeklySchedule[String(isoWeekday(d))] ?? []).length || dayClosed(closures, d);
        const unpaid = appts.filter((a) => paymentInfo(a).kind === 'unpaid' && a.status !== 'CANCELLED').length;
        return (
          <button key={d} type="button" role="gridcell" aria-selected={d === selected}
            className={`mo-day ${d.slice(0, 7) !== month ? 'other' : ''} ${d === today ? 'is-today' : ''} ${d === selected ? 'selected' : ''} ${closed ? 'closed' : ''}`}
            onClick={() => { onSelect(d); setTimeout(() => document.getElementById('dia-seleccionado')?.scrollIntoView({ behavior: 'smooth', block: 'start' }), 50); }}>
            <span className="mo-num">{Number(d.slice(8))}</span>
            {appts.length > 0 && (
              <>
                <span className="mo-count">{appts.length} {appts.length === 1 ? 'cita' : 'citas'}</span>
                <ul className="mo-list">
                  {appts.slice(0, 3).map((a) => <li key={a.id} className={`st-${shownStatus(a)}`}>{time(a.startAt)} {a.client.name}</li>)}
                  {appts.length > 3 && <li className="muted">+{appts.length - 3} más</li>}
                </ul>
                {unpaid > 0 && <span className="mo-unpaid" title={`${unpaid} sin cobrar`}>{unpaid}</span>}
              </>
            )}
          </button>
        );
      })}
    </div>
  );
}

// ================================================================ Cobro en efectivo

export function CashModal({ appt, onClose, onDone }: { appt: Appointment; onClose: () => void; onDone: (m: string) => void }) {
  const [ticket, setTicket] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  return (
    <Modal title="Cobrar en el local" onClose={onClose}>
      <p><strong>{appt.client.name}</strong> — {appt.service.name}, {dateShort(appt.startAt)} {time(appt.startAt)}</p>
      <p className="total">{money(appt.priceCents)} en efectivo</p>
      <Alert>{error}</Alert>
      <label className="check"><input type="checkbox" checked={ticket} onChange={(e) => setTicket(e.target.checked)} /> Generar ticket de compra</label>
      <p className="muted small">El ticket recibe el siguiente número de la serie del año y el cliente lo podrá descargar desde sus citas. El cobro es definitivo: no se puede deshacer.</p>
      <button className="btn btn-primary" disabled={busy} onClick={async () => {
        setBusy(true);
        try {
          const r = await api.post<Appointment>(`/admin/appointments/${appt.id}/mark-paid`, { ticket });
          const t = ticketOf(r);
          onDone(`Cita de ${appt.client.name} cobrada${t ? ` · ticket ${t.number} generado` : ''}.`);
        } catch (e) { setError(errMsg(e)); setBusy(false); }
      }}>{ticket ? 'Cobrar y generar ticket' : 'Marcar como cobrada'}</button>
    </Modal>
  );
}

export function NewAppointmentModal({ onClose, onDone, initialStart = null, initialDate }: { onClose: () => void; onDone: (m: string) => void; initialStart?: string | null; initialDate?: string }) {
  const { config } = useSession();
  const [q, setQ] = useState('');
  const [users, setUsers] = useState<User[]>([]);
  const [client, setClient] = useState<User | null>(null);
  const [serviceId, setServiceId] = useState(config?.services[0]?.id ?? '');
  const [start, setStart] = useState<string | null>(initialStart);
  const [repeat, setRepeat] = useState(false);
  const [plan, setPlan] = useState<SeriesPlan | null>(null);
  const [notes, setNotes] = useState('');
  const [error, setError] = useState<unknown>(null);
  const service = config?.services.find((s) => s.id === serviceId);

  useEffect(() => {
    const t = setTimeout(() => api.get<User[]>(`/admin/users?status=ACTIVE&role=CLIENT&q=${encodeURIComponent(q)}`).then(setUsers).catch(() => {}), 250);
    return () => clearTimeout(t);
  }, [q]);

  const save = async () => {
    try {
      if (repeat && plan) {
        await api.post('/admin/appointments/series', { clientId: client!.id, serviceId, intervalDays: plan.intervalDays, starts: plan.starts, paymentMethod: 'cash', notes: notes || undefined });
        onDone(`${plan.starts.length} citas creadas para ${client!.name}`);
      } else {
        await api.post('/admin/appointments', { clientId: client!.id, serviceId, startAt: start, paymentMethod: 'cash', notes: notes || undefined });
        onDone(`Cita creada para ${client!.name}`);
      }
    } catch (e) { setError(e); }
  };

  return (
    <Modal title="Nueva cita" onClose={onClose}>
      <ErrorAlert error={error} />
      {!client ? (
        <>
          <label>Buscar cliente<input autoFocus placeholder="Nombre, email o teléfono" value={q} onChange={(e) => setQ(e.target.value)} /></label>
          <ul className="pick-list">
            {users.map((u) => <li key={u.id}><button className="link" onClick={() => setClient(u)}>{u.name} <small className="muted">{contactLine(u)}{!u.hasAccount && ' · sin cuenta'}</small></button></li>)}
          </ul>
          <p className="muted small">¿No existe? Créalo antes en Usuarios.</p>
        </>
      ) : (
        <>
          <p>Cliente: <strong>{client.name}</strong> <button className="link" onClick={() => setClient(null)}>cambiar</button></p>
          <label>Servicio
            <select value={serviceId} onChange={(e) => setServiceId(e.target.value)}>
              {config?.services.map((s) => <option key={s.id} value={s.id}>{s.name} — {money(s.priceCents)}</option>)}
            </select>
          </label>
          <SlotPicker admin value={start} onPick={setStart} initialDate={initialStart ? isoToLocalDate(initialStart) : initialDate} />
          {start && (
            <label className="check"><input type="checkbox" checked={repeat} onChange={(e) => setRepeat(e.target.checked)} /> Repetir periódicamente</label>
          )}
          {start && repeat && service && <RecurrencePlanner admin firstStart={start} priceCents={service.priceCents} onChange={setPlan} />}
          <label>Notas<input value={notes} onChange={(e) => setNotes(e.target.value)} /></label>
          <p className="muted small">Las citas creadas desde el panel se pagan en el local.</p>
          <button className="btn btn-primary" disabled={!start || (repeat && !plan)} onClick={save}>
            {repeat && plan ? `Crear ${plan.starts.length} citas` : 'Crear cita'}
          </button>
        </>
      )}
    </Modal>
  );
}

function MoveModal({ appt, onClose, onDone }: { appt: Appointment; onClose: () => void; onDone: (m: string) => void }) {
  const [start, setStart] = useState<string | null>(null);
  const [error, setError] = useState<unknown>(null);
  return (
    <Modal title={`Cambiar cita de ${appt.client.name}`} onClose={onClose}>
      <ErrorAlert error={error} />
      <SlotPicker admin value={start} onPick={setStart} excludeId={appt.id} initialDate={isoToLocalDate(appt.startAt)} />
      <button className="btn btn-primary" disabled={!start} onClick={async () => {
        try { await api.patch(`/admin/appointments/${appt.id}`, { startAt: start }); onDone('Cita movida. Se ha avisado al cliente por email.'); } catch (e) { setError(e); }
      }}>Guardar</button>
    </Modal>
  );
}

export function CancelModal({ appt, onClose, onDone }: { appt: Appointment; onClose: () => void; onDone: (m: string) => void }) {
  const paid = onlinePayment(appt);
  const cash = cashPayment(appt);
  const max = paid ? paid.amountCents - paid.refundedCents : 0;
  const [reason, setReason] = useState('');
  const [mode, setMode] = useState<'full' | 'part' | 'none'>('full');
  const [amount, setAmount] = useState((max / 100).toFixed(2));
  const [notify, setNotify] = useState(true);
  const [wholeSeries, setWholeSeries] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const cents = Math.round(Number(amount.replace(',', '.')) * 100);
  const part = mode === 'part' && !wholeSeries;
  const badAmount = part && !(cents > 0 && cents <= max);
  return (
    <Modal title="Cancelar cita" onClose={onClose}>
      <p>{appt.client.name} — {dateShort(appt.startAt)} {time(appt.startAt)}</p>
      <Alert>{error}</Alert>
      <label>Motivo (se incluye en el email)<input value={reason} onChange={(e) => setReason(e.target.value)} /></label>
      {paid && (
        <fieldset className="radio-group">
          <legend>Pagada por {methodLabel(paid.provider)}: {money(max)}{paid.payerEmail && ` (${paid.payerEmail})`}</legend>
          <label className="check"><input type="radio" name="refund" checked={mode === 'full'} onChange={() => setMode('full')} /> Devolver todo ({money(max)})</label>
          {!wholeSeries && <label className="check"><input type="radio" name="refund" checked={mode === 'part'} onChange={() => setMode('part')} /> Devolver otra cantidad</label>}
          {part && <label>Importe a devolver (máx. {money(max)})<input type="number" step="0.01" min="0.01" max={max / 100} value={amount} onChange={(e) => setAmount(e.target.value)} /></label>}
          <label className="check"><input type="radio" name="refund" checked={mode === 'none'} onChange={() => setMode('none')} /> No devolver nada</label>
          <p className="muted small">{mode === 'none' ? 'El cliente no recibirá ningún reembolso.' : `El dinero vuelve automáticamente a la cuenta de ${methodLabel(paid.provider)} con la que pagó.${paid.ticket ? ' Se emitirá un ticket rectificativo.' : ''}`}</p>
        </fieldset>
      )}
      {cash && (
        wholeSeries
          ? <Alert kind="info">Las citas cobradas en el local no se cancelan con la serie: cancélalas una a una.</Alert>
          : <label className="check"><input type="checkbox" checked={mode !== 'none'} onChange={(e) => setMode(e.target.checked ? 'full' : 'none')} /> Devolver {money(cash.amountCents - cash.refundedCents)} en mano (se cobró en el local){cash.ticket && mode !== 'none' && '. Se emitirá un ticket rectificativo'}</label>
      )}
      <label className="check"><input type="checkbox" checked={notify} onChange={(e) => setNotify(e.target.checked)} /> Avisar al cliente por email</label>
      {appt.series && (
        <label className="check"><input type="checkbox" checked={wholeSeries} onChange={(e) => { setWholeSeries(e.target.checked); if (mode === 'part') setMode('full'); }} /> Cancelar también las siguientes citas de esta serie (cada {appt.series.intervalDays} días)</label>
      )}
      <button className="btn btn-danger" disabled={busy || badAmount} onClick={async () => {
        setBusy(true); setError('');
        try {
          const body = { reason: reason || undefined, refund: mode !== 'none', notify };
          if (wholeSeries && appt.series) {
            const r = await api.post<{ cancelled: number; skipped: number; refundedCents: number }>(`/admin/series/${appt.series.id}/cancel`, { ...body, fromAppointmentId: appt.id });
            onDone(`${r.cancelled} cita(s) cancelada(s)${r.refundedCents ? ` y ${money(r.refundedCents)} reembolsados` : ''}.${r.skipped ? ` ${r.skipped} cobrada(s) en el local siguen activas.` : ''}`);
          } else {
            const r = await api.post<{ refundedCents: number; cashRefundedCents: number }>(`/admin/appointments/${appt.id}/cancel`, { ...body, ...(part && { refundCents: cents }) });
            onDone(`Cita cancelada${r.refundedCents ? ` y ${money(r.refundedCents)} reembolsados` : ''}.${r.cashRefundedCents ? ` Devuelve ${money(r.cashRefundedCents)} en mano.` : ''}`);
          }
        } catch (e) { setError(errMsg(e)); setBusy(false); }
      }}>{busy ? 'Cancelando…' : wholeSeries ? 'Cancelar esta y las siguientes' : paid && mode !== 'none' && !badAmount ? `Cancelar y devolver ${money(part ? cents : max)}` : 'Cancelar cita'}</button>
    </Modal>
  );
}

/** Devuelve un pago online sin cancelar la cita: «No vino» o «Corregir cobro» (con motivo) en una cita próxima. */
export function OnlineRefundModal({ appt, onClose, onDone }: { appt: Appointment; onClose: () => void; onDone: (m: string) => void }) {
  const payment = onlinePayment(appt)!;
  const max = payment.amountCents - payment.refundedCents;
  const correcting = appt.status !== 'NO_SHOW';
  const [amount, setAmount] = useState((max / 100).toFixed(2));
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const cents = Math.round(Number(amount.replace(',', '.')) * 100);
  const when = payment.capturedAt ? `${dateShort(payment.capturedAt)} ${time(payment.capturedAt)}` : null;

  return (
    <Modal title={correcting ? 'Corregir cobro' : `Reembolsar por ${methodLabel(payment.provider)}`} onClose={onClose}>
      <p><strong>{appt.client.name}</strong> — {appt.service.name}, {dateShort(appt.startAt)} {time(appt.startAt)}{!correcting && ' · no vino'}</p>
      {correcting && <Alert kind="info">Para errores del cobro online (duplicado, importe equivocado…). La cita no se cancela{cents === max ? ' y quedará pendiente de cobro en el local' : ''}. Si el cliente no va a venir, usa Cancelar.</Alert>}
      <dl className="payment-data">
        <dt>Pagado</dt><dd>{money(payment.amountCents)}{when && ` el ${when}`}</dd>
        {payment.refundedCents > 0 && <><dt>Ya reembolsado</dt><dd>{money(payment.refundedCents)}</dd></>}
        {payment.payerEmail && <><dt>Cuenta {methodLabel(payment.provider)}</dt><dd>{payment.payerEmail}</dd></>}
        {payment.providerCaptureId && <><dt>Id. de la transacción</dt><dd><code>{payment.providerCaptureId}</code></dd></>}
        {payment.providerOrderId && <><dt>Pedido</dt><dd><code>{payment.providerOrderId}</code></dd></>}
        {payment.ticket && <><dt>Ticket</dt><dd>{payment.ticket.number}</dd></>}
      </dl>
      <Alert>{error}</Alert>
      <label>Importe a devolver (máx. {money(max)})
        <input type="number" step="0.01" min="0.01" max={max / 100} value={amount} onChange={(e) => setAmount(e.target.value)} />
      </label>
      <label>{correcting ? 'Motivo (obligatorio; lo verá el cliente)' : 'Nota para el cliente'}<input value={reason} onChange={(e) => setReason(e.target.value)} /></label>
      <p className="muted small">El dinero se devuelve a la cuenta de {methodLabel(payment.provider)} con la que se pagó.{payment.ticket && ' Se emitirá un ticket rectificativo.'}</p>
      <button className="btn btn-refund" disabled={busy || !(cents > 0 && cents <= max) || (correcting && !reason.trim())} onClick={async () => {
        setBusy(true); setError('');
        try {
          const r = await api.post<{ refundedCents: number }>(`/admin/appointments/${appt.id}/refund`, { amountCents: cents, reason: reason.trim() || undefined });
          onDone(`Reembolsados ${money(r.refundedCents)} a ${appt.client.name}.`);
        } catch (e) { setError(errMsg(e)); setBusy(false); }
      }}>{busy ? 'Devolviendo…' : `${correcting ? 'Devolver' : 'Reembolsar'} ${cents > 0 ? money(cents) : ''}`}</button>
    </Modal>
  );
}
