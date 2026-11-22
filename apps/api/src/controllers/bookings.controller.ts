// apps/api/src/controllers/bookings.controller.ts
import { Request, Response, NextFunction } from 'express';
import { z } from 'zod';
import type { Prisma } from '@prisma/client';
import { prisma } from '../lib/prisma';
import { AppError } from '../lib/errors';
import { emitActivityEvent } from '../lib/activityEvents';
import { broadcastToUser } from '../routes/notifications.routes';
import { publishBookingUpdate } from '../services/liveUpdates';
import {
  sendBookingConfirmed,
  sendSessionComplete,
  sendBookingCancelled,
} from '../services/email.service';
import { createNotification } from '../routes/notifications.routes';
import { resolveStaffStudio } from '../middleware/studioScope.middleware';
import { requireStudioCapability } from '../lib/staffPermission';
import { recordBookingCompleted } from '../lib/bookingCompletion';
import { requireTransition, transitionBookingStatus } from '../lib/bookingTransitions';
import { upsertSessionLog } from '../lib/sessionLog';
import { assertEngineerFree } from '../lib/engineerSchedule';
import { findRoomClash, isRoomClash } from '../lib/roomSchedule';
import { studioDate, studioTime, studioWhenLabel, weeklyOccurrences } from '../lib/studioClock';
import { addDeliverableVersion, recordDeliverableReview } from '../lib/deliverableVersions';
import { applyWalletDelta } from '../lib/walletLedger';
import { isWalletEnabled } from '../lib/walletFreeze';
import { recordBookingPayment } from '../lib/financialLedger';
import { getNextAction, getSessionSummary } from '../intelligence/intelligence.service';
import { buildNextActionContext, buildSessionSummaryContext } from '../intelligence/context/context-builder';
import { evaluateStudioPolicies, type PolicyContract } from '../lib/studioPolicyEngine';

const CreateBookingSchema = z.object({
  // Room/service/engineer ids are plain strings, not enforced-UUID â€” the
  // seeded rooms, services, and engineers all use human-readable ids like
  // "room-studio-a", "svc-recording", "eng-marcus" (see prisma/seed.ts).
  // Requiring .uuid() here rejected every real booking against seed data.
  room_id: z.string().min(1),
  studio_id: z.string().min(1),
  service_id: z.string().min(1),
  // The studio assigns the session engineer after booking.
  starts_at: z.string().datetime(),
  ends_at: z.string().datetime(),
  notes: z.string().optional(),
  repeat_weeks: z.number().int().min(1).max(12).optional().default(1),
  project_id: z.string().uuid().optional(),
  policy_exception_ids: z.array(z.string().uuid()).max(10).optional().default([]),
}).strict().refine(
  (value) => new Date(value.ends_at).getTime() > new Date(value.starts_at).getTime(),
  { message: 'ends_at must be after starts_at', path: ['ends_at'] },
);

const UpdateStatusSchema = z.object({
  status: z.enum(['PENDING', 'CONFIRMED', 'IN_PROGRESS', 'COMPLETED', 'CANCELLED', 'NO_SHOW']),
});
const AssignEngineerSchema = z.object({ engineer_id: z.string().min(1).nullable() });

export async function assignBookingEngineer(req: Request, res: Response, next: NextFunction) {
  try {
    const { engineer_id } = AssignEngineerSchema.parse(req.body);
    const studio = await resolveStaffStudio((req as any).userId);
    // Placing staff on a booking is managing it (C34): the membership decides, not the role.
    await requireStudioCapability((req as any).userId, studio.id, 'MANAGE_BOOKINGS', 'Booking management permission required');
    const booking = await prisma.booking.findFirst({ where: { id: String(req.params.id), studio_id: studio.id } });
    if (!booking) throw new AppError('Booking not found', 404);
    if (['COMPLETED', 'CANCELLED', 'NO_SHOW'].includes(booking.status)) throw new AppError('Engineer assignment is closed for this booking', 409);
    if (engineer_id) {
      const engineer = await prisma.engineer.findFirst({ where: { id: engineer_id, studio_id: studio.id } });
      if (!engineer) throw new AppError('Engineer not found at this studio', 404);
    }
    // The booking row is locked before the engineer's, as on every path that places an
    // engineer, so its time and status cannot change while the engineer is checked.
    const updated = await prisma.$transaction(async (tx) => {
      const [current] = await tx.$queryRaw<Array<{ starts_at: Date; ends_at: Date; status: string }>>`
        SELECT starts_at, ends_at, status::text AS status FROM bookings WHERE id = ${booking.id} FOR UPDATE
      `;
      if (['COMPLETED', 'CANCELLED', 'NO_SHOW'].includes(current.status)) throw new AppError('Engineer assignment is closed for this booking', 409);
      if (engineer_id) await assertEngineerFree(tx, { engineerId: engineer_id, startsAt: current.starts_at, endsAt: current.ends_at, exceptBookingId: booking.id });
      return tx.booking.update({
        where: { id: booking.id },
        data: { engineer_id },
        include: { artist: true, room: true, engineer: true, service: true, payment: true },
      });
    });
    res.json(updated);
  } catch (error) { next(error); }
}

// What a producer reads of a session on their project: when and where it is, who
// works it, and the artist's public name. Not the artist's account, the artist's
// booking notes, the engineer's login or rate, the studio's internals, or the
// payment record. The calendar and the status bar read only these.
const producerBookingSelect = {
  id: true, studio_id: true, artist_id: true, room_id: true, engineer_id: true, service_id: true,
  project_id: true, starts_at: true, ends_at: true, status: true,
  artist: { select: { id: true, name: true, alias: true, avatar_url: true } },
  studio: { select: { id: true, name: true, timezone: true } },
  room: { select: { id: true, name: true } },
  engineer: { select: { id: true, name: true } },
  service: { select: { id: true, name: true } },
  project: { select: { id: true, title: true, phase: true } },
} satisfies Prisma.BookingSelect;

// The single session adds what BookingDetailPage shows every viewer: the total and
// payment status, the engineer's session log of the work, the project's producer and
// the deliverables the artist's attach opened to the producer.
const producerBookingDetailSelect = {
  ...producerBookingSelect,
  total_usd: true,
  payment: { select: { status: true } },
  session_log: { select: { notes: true, tracks_worked: true } },
  project: { select: { id: true, title: true, phase: true, producer: { select: { id: true, name: true, alias: true } } } },
  deliverables: {
    include: { versions: { orderBy: { version_number: 'desc' } }, reviews: { orderBy: { created_at: 'desc' } } },
    orderBy: { created_at: 'desc' },
  },
} satisfies Prisma.BookingSelect;

// GET /api/bookings
export async function getBookings(req: Request, res: Response, next: NextFunction) {
  try {
    const userId = (req as any).userId;
    const role = (req as any).userRole;

    const take = Math.min(100, Math.max(1, parseInt(String(req.query.limit ?? '100'))));
    const skip = (Math.max(1, parseInt(String(req.query.page ?? '1'))) - 1) * take;

    const staffStudio = ['STUDIO_ADMIN', 'ENGINEER'].includes(role)
      ? await resolveStaffStudio(userId)
      : null;

    let bookings: unknown[];
    let total: number;

    // Optional date-range filter â€” used by calendar view
    const fromParam = req.query.from as string | undefined;
    const toParam   = req.query.to   as string | undefined;
    const dateRange = fromParam && toParam
      ? { starts_at: { gte: new Date(fromParam), lte: new Date(toParam) } }
      : {};

    // Shared include shape â€” every role except ARTIST also gets `artist`
    // (an artist already knows who they are; everyone else needs it).
    // The studio's zone comes with every booking so its times read in the
    // studio's clock wherever the viewer is.
    const studioZone = { select: { id: true, name: true, timezone: true } };
    const staffInclude = { artist: true, studio: studioZone, room: true, engineer: true, service: true, payment: true, project: { select: { id: true, title: true, phase: true } } };
    const artistInclude = { studio: studioZone, room: true, engineer: true, service: true, payment: true, project: { select: { id: true, title: true, phase: true } } };

    if (role === 'STUDIO_ADMIN' || role === 'ENGINEER') {
      const where = { studio_id: staffStudio!.id, ...dateRange };
      [bookings, total] = await Promise.all([
        prisma.booking.findMany({ where, include: staffInclude, orderBy: { starts_at: 'asc' }, take, skip }),
        prisma.booking.count({ where }),
      ]);
    } else if (role === 'PRODUCER') {
      // A Producer has no bookings of their own â€” only bookings the artist
      // attached to a project they own (artist-projects.routes.ts).
      const producer = await prisma.producer.findUnique({ where: { user_id: userId } });
      if (!producer) throw new AppError('Producer profile not found', 404);
      const where = { project: { producer_id: producer.id }, ...dateRange };
      [bookings, total] = await Promise.all([
        prisma.booking.findMany({ where, select: producerBookingSelect, orderBy: { starts_at: 'asc' }, take, skip }),
        prisma.booking.count({ where }),
      ]);
    } else if (role === 'OIANO_ADMIN') {
      // Network-wide superuser â€” no studio filter, same as maintenance.routes.ts.
      const where = { ...dateRange };
      [bookings, total] = await Promise.all([
        prisma.booking.findMany({ where, include: staffInclude, orderBy: { starts_at: 'asc' }, take, skip }),
        prisma.booking.count({ where }),
      ]);
    } else if (role === 'ARTIST') {
      const artist = await prisma.artist.findUnique({ where: { user_id: userId } });
      if (!artist) throw new AppError('Artist not found', 404);
      const where = { artist_id: artist.id, ...dateRange };
      [bookings, total] = await Promise.all([
        prisma.booking.findMany({ where, include: artistInclude, orderBy: { starts_at: 'asc' }, take, skip }),
        prisma.booking.count({ where }),
      ]);
    } else {
      // Every real role is handled explicitly above â€” this only fires for a
      // JWT with a role string that doesn't match any known role, which
      // shouldn't happen in practice. Fail loudly rather than silently
      // guessing "must be an artist" (the previous behavior, AUD-015).
      throw new AppError('Unsupported role for booking list', 403);
    }

    const page = Math.max(1, parseInt(String(req.query.page ?? '1')));
    res.json({ data: bookings, total, page, limit: take, hasMore: skip + take < total });
  } catch (err) {
    next(err);
  }
}

// GET /api/bookings/:id
export async function getBookingById(req: Request, res: Response, next: NextFunction) {
  try {
    const userId   = (req as any).userId   as string;
    const userRole = (req as any).userRole as string;

    const booking = await prisma.booking.findUnique({
      where: { id: String(req.params.id) },
      include: {
        // Only what a booking view needs. `user: true` returned the whole User row,
        // password hash and encrypted MFA secret included.
        artist: { include: { user: { select: { id: true, email: true } } } }, studio: true, room: true, engineer: true, service: true, payment: true, session_log: true,
        project: { include: {
          producer: { select: { id: true, user_id: true, name: true, alias: true } },
          participants: {
            where: { status: 'ACTIVE', participant_ref_id: { not: null } },
            select: { id: true, display_name: true, participant_ref_id: true },
          },
        } },
        deliverables: {
          include: { versions: { orderBy: { version_number: 'desc' } }, reviews: { orderBy: { created_at: 'desc' } } },
          orderBy: { created_at: 'desc' },
        },
      },
    });
    if (!booking) throw new AppError('Booking not found', 404);

    // Ownership guard: ARTISTs can only see their own bookings
    if (userRole === 'ARTIST' && booking.artist?.user_id !== userId) {
      throw new AppError('Booking not found', 404); // 404 not 403 â€” don't reveal existence
    }
    if (['STUDIO_ADMIN', 'ENGINEER'].includes(userRole)) {
      const studio = await resolveStaffStudio(userId);
      if (booking.studio_id !== studio.id) throw new AppError('Booking not found', 404);
    }
    // A producer reaches a booking only through a project they own, the rule
    // GET /api/bookings already applies to lists. Without it, any producer
    // account could read any booking by id.
    if (userRole === 'PRODUCER' && booking.project?.producer?.user_id !== userId) {
      throw new AppError('Booking not found', 404);
    }
    // The project makes a producer a party to the work, not to the artist's account:
    // the artist's email and account, their booking notes and the studio's internals
    // stay with the artist and the studio they booked.
    if (userRole === 'PRODUCER') {
      return res.json(await prisma.booking.findUnique({ where: { id: booking.id }, select: producerBookingDetailSelect }));
    }

    res.json(booking);
  } catch (err) {
    next(err);
  }
}

// GET /api/bookings/:id/next-action â€” intelligence layer, V1 capability 1.
// Read-only: suggests, never performs. Same ownership/studio-scope guard as
// getBookingById above, deliberately duplicated rather than shared, so this
// endpoint's authorization can never silently drift from the endpoint it
// mirrors just because someone edits one and not the other. If AI is
// disabled or unavailable this returns {enabled:false}/{enabled:true,
// result:null} â€” never an error â€” so the frontend has a normal, always-safe
// state to render.
export async function getBookingNextAction(req: Request, res: Response, next: NextFunction) {
  try {
    const userId   = (req as any).userId   as string;
    const userRole = (req as any).userRole as string;

    const booking = await prisma.booking.findUnique({
      where: { id: String(req.params.id) },
      select: {
        id: true, studio_id: true, status: true, starts_at: true, ends_at: true,
        artist: { select: { user_id: true } },
        payment: { select: { status: true } },
        session_log: { select: { notes: true, quality_rating: true } },
        deliverables: { select: { status: true } },
        project: {
          select: {
            id: true,
            producer: { select: { user_id: true } },
            credits: { select: { status: true } },
            rights_agreements: { select: { status: true } },
          },
        },
      },
    });
    if (!booking) throw new AppError('Booking not found', 404);

    // Ownership guard: ARTISTs can only see their own bookings
    if (userRole === 'ARTIST' && booking.artist?.user_id !== userId) {
      throw new AppError('Booking not found', 404); // 404 not 403 â€” don't reveal existence
    }
    if (['STUDIO_ADMIN', 'ENGINEER'].includes(userRole)) {
      const studio = await resolveStaffStudio(userId);
      if (booking.studio_id !== studio.id) throw new AppError('Booking not found', 404);
    }
    // A producer reaches a booking only through a project they own, the rule
    // GET /api/bookings already applies to lists. Without it, any producer
    // account could read any booking by id.
    if (userRole === 'PRODUCER' && booking.project?.producer?.user_id !== userId) {
      throw new AppError('Booking not found', 404);
    }

    const context = buildNextActionContext({
      id: booking.id,
      status: booking.status,
      starts_at: booking.starts_at,
      ends_at: booking.ends_at,
      payment_status: booking.payment?.status ?? null,
      has_session_notes: Boolean(booking.session_log?.notes),
      quality_rating: booking.session_log?.quality_rating ?? null,
      deliverable_statuses: booking.deliverables.map((d) => d.status),
      has_project: booking.project !== null,
      credit_statuses: booking.project?.credits.map((c) => c.status) ?? [],
      rights_statuses: booking.project?.rights_agreements.map((r) => r.status) ?? [],
    });

    const result = await getNextAction(context);
    if (!result.ok && result.reason === 'disabled') {
      return res.json({ enabled: false, result: null });
    }
    res.json({ enabled: true, result: result.ok ? result.data : null, reason: result.ok ? undefined : result.reason });
  } catch (err) {
    next(err);
  }
}

// GET /api/bookings/:id/session-summary â€” intelligence layer, V1 capability 2.
// Same guard as getBookingNextAction, deliberately duplicated for the same
// drift-proofing reason. Passes only structured facts (statuses, counts,
// track titles) into context â€” never booking/session notes free text, which
// stays out of scope for V1 exactly as the Stage 1 audit specified.
export async function getBookingSessionSummary(req: Request, res: Response, next: NextFunction) {
  try {
    const userId   = (req as any).userId   as string;
    const userRole = (req as any).userRole as string;

    const booking = await prisma.booking.findUnique({
      where: { id: String(req.params.id) },
      select: {
        id: true, studio_id: true, status: true, starts_at: true, ends_at: true,
        artist: { select: { user_id: true } },
        service: { select: { name: true } },
        room: { select: { name: true } },
        payment: { select: { status: true } },
        session_log: { select: { quality_rating: true, tracks_worked: true } },
        deliverables: { select: { status: true } },
        project: {
          select: {
            id: true,
            producer: { select: { user_id: true } },
            credits: { select: { status: true } },
            rights_agreements: { select: { status: true } },
          },
        },
      },
    });
    if (!booking) throw new AppError('Booking not found', 404);

    if (userRole === 'ARTIST' && booking.artist?.user_id !== userId) {
      throw new AppError('Booking not found', 404);
    }
    if (['STUDIO_ADMIN', 'ENGINEER'].includes(userRole)) {
      const studio = await resolveStaffStudio(userId);
      if (booking.studio_id !== studio.id) throw new AppError('Booking not found', 404);
    }
    // A producer reaches a booking only through a project they own, the rule
    // GET /api/bookings already applies to lists. Without it, any producer
    // account could read any booking by id.
    if (userRole === 'PRODUCER' && booking.project?.producer?.user_id !== userId) {
      throw new AppError('Booking not found', 404);
    }

    const context = buildSessionSummaryContext({
      id: booking.id,
      status: booking.status,
      starts_at: booking.starts_at,
      ends_at: booking.ends_at,
      service_name: booking.service?.name ?? null,
      room_name: booking.room?.name ?? null,
      payment_status: booking.payment?.status ?? null,
      quality_rating: booking.session_log?.quality_rating ?? null,
      tracks_worked: booking.session_log?.tracks_worked ?? [],
      deliverable_statuses: booking.deliverables.map((d) => d.status),
      has_project: booking.project !== null,
      credit_statuses: booking.project?.credits.map((c) => c.status) ?? [],
      rights_statuses: booking.project?.rights_agreements.map((r) => r.status) ?? [],
    });

    const result = await getSessionSummary(context);
    if (!result.ok && result.reason === 'disabled') {
      return res.json({ enabled: false, result: null });
    }
    res.json({ enabled: true, result: result.ok ? result.data : null, reason: result.ok ? undefined : result.reason });
  } catch (err) {
    next(err);
  }
}

// POST /api/bookings
export async function createBooking(req: Request, res: Response, next: NextFunction) {
  try {
    const userId = (req as any).userId;
    const data = CreateBookingSchema.parse(req.body);

    const artist = await prisma.artist.findUnique({ where: { user_id: userId } });
    if (!artist) throw new AppError('Artist profile not found', 404);

    // Only the authenticated artist may connect a booking to one of their
    // active projects. Never trust a client-supplied project id on its own.
    if (data.project_id) {
      const project = await prisma.project.findFirst({
        where: { id: data.project_id, artist_id: artist.id, is_active: true },
        select: { id: true },
      });
      if (!project) throw new AppError('Active project not found for this artist', 404);
    }

    const studio = await prisma.studio.findUnique({ where: { id: data.studio_id } });
    if (!studio) throw new AppError('Studio not found', 404);

    const service = await prisma.serviceOffering.findFirst({ where: { id: data.service_id, studio_id: studio.id } });
    if (!service) throw new AppError('Service not found', 404);
    const room = await prisma.room.findFirst({ where: { id: data.room_id, studio_id: studio.id } });
    if (!room) throw new AppError('Room not found at selected studio', 404);

    // Calculate price
    const hours =
      (new Date(data.ends_at).getTime() - new Date(data.starts_at).getTime()) / (1000 * 60 * 60);
    const total = Number(service.min_price_usd) * (service.unit === 'hour' ? hours : 1);

    // Evaluate the studio's active operating standards against this booking.
    // Existing studios with no configured policies retain today's behaviour.
    // Controlled departures require a previously approved, identity-bound
    // exception; hard boundaries remain non-overridable.
    const now = new Date();
    const activePolicies = await prisma.studioPolicy.findMany({
      where: { studio_id: studio.id, status: 'ACTIVE', effective_from: { lte: now }, OR: [{ effective_until: null }, { effective_until: { gt: now } }] },
      orderBy: { priority: 'asc' },
    });
    const endHour = Number(new Intl.DateTimeFormat('en-GB', { timeZone: studio.timezone, hour: '2-digit', hourCycle: 'h23' }).format(new Date(data.ends_at)));
    const walletPays = isWalletEnabled();
    const policyDecisions = evaluateStudioPolicies(activePolicies as unknown as PolicyContract[], {
      service: { id: service.id, category: service.category, unit: service.unit }, room: { id: room.id, capacity: room.capacity }, artist: { id: artist.id },
    }, {
      payment: walletPays
        ? { deposit_percent: 100, timing: 'UPFRONT', method: 'WALLET' }
        : { deposit_percent: 0, timing: 'AT_STUDIO', method: 'CASH' },
      pricing: { hourly_rate: service.unit === 'hour' ? Number(service.min_price_usd) : total },
      booking: { end_hour: endHour, duration_hours: hours, repeat_weeks: data.repeat_weeks ?? 1 },
    });
    const approvedExceptions = data.policy_exception_ids.length ? await prisma.policyException.findMany({
      where: { id: { in: data.policy_exception_ids }, studio_id: studio.id, target_type: 'ARTIST_BOOKING', target_id: artist.id, status: 'APPROVED', OR: [{ expires_at: null }, { expires_at: { gt: now } }] },
      select: { id: true, policy_id: true },
    }) : [];
    const approvedPolicyIds = new Set(approvedExceptions.map(item => item.policy_id));
    const denied = policyDecisions.filter(decision => decision.result === 'DENIED');
    if (denied.length) throw new AppError(`Booking conflicts with a hard studio boundary: ${denied.map(item => item.policy_name).join(', ')}`, 409);
    const missingOverrides = policyDecisions.filter(decision => decision.result === 'OVERRIDE_REQUIRED' && !approvedPolicyIds.has(decision.policy_id));
    if (missingOverrides.length) throw new AppError(`Studio policy exception required: ${missingOverrides.map(item => item.policy_name).join(', ')}`, 409);

    const repeatWeeks = data.repeat_weeks ?? 1;
    const totalCost = total * repeatWeeks;

    // While the wallet is frozen a booking takes no money. It is settled at the studio,
    // and staff record that through POST /api/admin/bookings/:id/cash-payment, which is
    // what posts to the ledger.
    const wallet = walletPays ? await prisma.wallet.findUnique({ where: { artist_id: artist.id } }) : null;
    if (walletPays) {
      if (!wallet || Number(wallet.balance_usd) < total) {
        throw new AppError('Insufficient wallet balance', 402);
      }

      // Re-check wallet for full recurring cost
      if (Number(wallet.balance_usd) < totalCost) {
        throw new AppError(`Insufficient wallet balance for ${repeatWeeks} week(s)`, 402);
      }
    }

    // Build list of (starts_at, ends_at) for each occurrence, at the same
    // studio-local time every week. Adding 7 Ã— 24 hours to the first instant
    // moved every session after a clock change by an hour.
    const occurrences = weeklyOccurrences(new Date(data.starts_at), new Date(data.ends_at), repeatWeeks, studio.timezone);
    // Only a session lying across a spring-forward gap can collapse here
    // (01:00 to 02:00 in London that night names no time at all).
    const collapsed = occurrences.find((occ) => occ.ends_at <= occ.starts_at);
    if (collapsed) {
      throw new AppError(`This session does not exist on ${studioDate(collapsed.starts_at, studio.timezone)} because the clocks change`, 409);
    }

    // Create all bookings + deduct wallet in a single atomic transaction
    const txLabel = repeatWeeks > 1
      ? `${repeatWeeks} recurring sessions (${service.name})`
      : `Studio session: ${service.name}`;

    const bookings = await prisma.$transaction(async (tx) => {
      // Every occurrence must be free in the room, checked in one query under the room's
      // lock before anything is charged.
      const recurringConflict = await findRoomClash(tx, {
        roomId: data.room_id,
        slots: occurrences.map((occ) => ({ startsAt: occ.starts_at, endsAt: occ.ends_at })),
      });
      if (recurringConflict) {
        // Named on the studio's clock; the server's own zone means nothing to the artist.
        const clash = `${studioDate(recurringConflict.starts_at, studio.timezone)}, ${studioTime(recurringConflict.starts_at, studio.timezone)}â€“${studioTime(recurringConflict.ends_at, studio.timezone)}`;
        throw new AppError(`Time slot not available on ${clash} (${studio.timezone})`, 409);
      }

      if (wallet) await applyWalletDelta(tx, wallet.id, -totalCost, 'debit', txLabel);

      const created = [];
      for (const occ of occurrences) {
        const createdBooking = await tx.booking.create({
          data: {
            studio_id: studio.id,
            artist_id: artist.id,
            project_id: data.project_id ?? undefined,
            room_id: data.room_id,
            engineer_id: undefined,
            service_id: data.service_id,
            starts_at: occ.starts_at,
            ends_at: occ.ends_at,
            total_usd: total,
            notes: data.notes,
            status: 'PENDING',
            payment: {
              create: walletPays
                ? { provider: 'wallet', amount_usd: total, status: 'PAID', paid_at: new Date() }
                : { provider: 'cash', amount_usd: total, status: 'UNPAID' },
            },
          },
          include: { room: true, service: true, payment: true },
        });
        if (walletPays) await recordBookingPayment(tx, { paymentId: createdBooking.payment!.id, provider: 'wallet', amountUsd: total, platformFeeBps: studio.platform_fee_bps, artistId: artist.id, studioId: studio.id, bookingId: createdBooking.id });
        created.push(createdBooking);
      }

      if (approvedExceptions.length) await tx.policyException.updateMany({
        where: { id: { in: approvedExceptions.map(item => item.id) }, status: 'APPROVED' },
        data: { status: 'APPLIED', applied_at: new Date() },
      });

      return created;
    }, {
      isolationLevel: 'Serializable',
      maxWait: 10_000,
      timeout: 30_000,
    });

    // One session.booked per reserved slot â€” separate from session.completed
    for (const b of bookings) {
      emitActivityEvent('session.booked', {
        artist_id: artist.id,
        booking_id: b.id,
        room_id: b.room_id,
        starts_at: b.starts_at,
        ends_at: b.ends_at,
      }).catch((e) => console.error('[activity] session.booked emit failed:', e?.message));
    }

    const booking = bookings[0];
    res.status(201).json(
      repeatWeeks > 1
        ? { booking, recurring: true, total_created: bookings.length }
        : booking
    );
  } catch (err) {
    if (isRoomClash(err)) {
      return next(new AppError('Time slot is no longer available; please choose another slot', 409));
    }
    next(err);
  }
}

// PATCH /api/bookings/:id/status
export async function updateBookingStatus(req: Request, res: Response, next: NextFunction) {
  try {
    const { status } = UpdateStatusSchema.parse(req.body);
    const studio = await resolveStaffStudio((req as any).userId);
    // Confirming, cancelling or closing a booking needs MANAGE_BOOKINGS on the membership (C34).
    await requireStudioCapability((req as any).userId, studio.id, 'MANAGE_BOOKINGS', 'Booking management permission required');

    // Scope to studio slug â€” prevents cross-studio mutations
    const existing = await prisma.booking.findFirst({
      where: { id: String(req.params.id), studio_id: studio.id },
      include: {
        artist: {
          include: { user: { select: { email: true } } },
        },
        service: { select: { name: true } },
        room:    { select: { name: true } },
      },
    });
    if (!existing) throw new AppError('Booking not found', 404);

    const transition = requireTransition(
      await transitionBookingStatus(prisma, { bookingId: existing.id, to: status, studioId: studio.id }),
    );
    const booking = await prisma.booking.findUniqueOrThrow({ where: { id: existing.id } });

    // Asking for the status a booking already has changes nothing, so nothing
    // repeats: no second completion, notification, email or broadcast (A02).
    if (transition.outcome !== 'APPLIED') return res.json(booking);

    // Auto-create SessionLog on completion
    if (status === 'COMPLETED') {
      await upsertSessionLog(booking, { ended_at: new Date() });
      await recordBookingCompleted(booking);
    }

    if (status === 'CONFIRMED') {
      emitActivityEvent('booking.confirmed', {
        artist_id: booking.artist_id,
        booking_id: booking.id,
      }).catch((e) => console.error('[activity] booking.confirmed emit failed:', e?.message));
    }
    if (status === 'CANCELLED') {
      emitActivityEvent('booking.cancelled', {
        artist_id: booking.artist_id,
        booking_id: booking.id,
      }).catch((e) => console.error('[activity] booking.cancelled emit failed:', e?.message));
    }

    // On COMPLETED â€” update project's last_session_at if booking is tied to one
    if (status === 'COMPLETED' && existing.project_id) {
      prisma.project.update({
        where: { id: existing.project_id },
        data:  { last_session_at: new Date() },
      }).catch(() => {});
    }

    // Live update for everyone who can read this booking, and nobody else (A01).
    await publishBookingUpdate(booking.id, status);

    // Send transactional email (fire-and-forget â€” don't block response)
    const artistEmail = existing.artist?.user?.email;
    const artistName  = existing.artist?.name ?? 'Artist';
    const service     = existing.service?.name ?? 'Session';
    const room        = existing.room?.name ?? 'Studio';
    const totalUsd    = Number(existing.total_usd);

    // Persist notification to DB so the inbox shows it even after SSE reconnect
    if (existing.artist?.user_id) {
      // The studio's date and time, with its zone; the server's zone is nobody's.
      const startsLabel = studioWhenLabel(existing.starts_at, studio.timezone);
      const notifMap: Record<string, { title: string; body: string }> = {
        CONFIRMED:   { title: 'Session confirmed',        body: `Your session on ${startsLabel} is confirmed. See you in the studio.` },
        CANCELLED:   { title: 'Session cancelled',        body: `Your session on ${startsLabel} has been cancelled.` },
        COMPLETED:   { title: 'Session complete',         body: `Your session on ${startsLabel} is marked complete. Check your profile.` },
        IN_PROGRESS: { title: 'Session in progress',      body: `Your session is live right now.` },
        NO_SHOW:     { title: 'Marked as no-show',        body: `Your session on ${startsLabel} was marked as no-show. Contact the studio if this is an error.` },
      };
      const notifData = notifMap[status];
      if (notifData) {
        createNotification({
          user_id: existing.artist.user_id,
          type:    `booking_${status.toLowerCase()}`,
          title:   notifData.title,
          body:    notifData.body,
          payload: { booking_id: booking.id },
        }).catch(() => {});
      }
    }

    if (artistEmail) {
      if (status === 'CONFIRMED') {
        sendBookingConfirmed({
          to: artistEmail, artistName, service, room,
          startsAt: existing.starts_at.toISOString(),
          endsAt:   existing.ends_at.toISOString(),
          bookingId: existing.id,
          timeZone: studio.timezone,
          totalUsd,
        }).catch((e) => console.error('[email] confirmed failed:', e?.message));
      } else if (status === 'COMPLETED') {
        sendSessionComplete({
          to: artistEmail, artistName, service,
          startsAt: existing.starts_at.toISOString(),
          endsAt:   existing.ends_at.toISOString(),
          bookingId: existing.id,
          timeZone: studio.timezone,
          totalUsd,
        }).catch((e) => console.error('[email] complete failed:', e?.message));
      } else if (status === 'CANCELLED') {
        sendBookingCancelled({
          to: artistEmail, artistName, service,
          startsAt: existing.starts_at.toISOString(),
          bookingId: existing.id,
          timeZone: studio.timezone,
        }).catch((e) => console.error('[email] cancelled failed:', e?.message));
      }
    }

    res.json(booking);
  } catch (err) {
    next(err);
  }
}

// POST /api/bookings/:id/deliver â€” engineer marks files as delivered
const DeliverSchema = z.object({
  file_urls: z.array(z.string().url()).min(1, 'At least one file URL is required'),
  notes: z.string().optional(),
});

export async function deliverSessionFiles(req: Request, res: Response, next: NextFunction) {
  try {
    const data = DeliverSchema.parse(req.body);
    const studio = await resolveStaffStudio((req as any).userId);
    const booking = await prisma.booking.findFirst({
      where:   { id: String(req.params.id), studio_id: studio.id },
      include: { artist: { include: { user: true } }, service: true },
    });
    if (!booking) throw new AppError('Booking not found', 404);
    // Delivery belongs to a session that happened or is happening. A cancelled or
    // no-show booking refuses it, as the completion screen already did.
    if (booking.status === 'CANCELLED' || booking.status === 'NO_SHOW') {
      throw new AppError(`Cannot deliver files for a ${booking.status} booking`, 409);
    }

    // Delivery URLs belong to immutable deliverable versions, not the list of
    // track titles worked during a session. Keep those two data domains apart.
    await upsertSessionLog(booking, { notes: data.notes ?? undefined, ended_at: new Date() });

    // Every delivery is an immutable version. Re-delivery never overwrites the
    // artist's review history or the files attached to an earlier version.
    const deliverable = await prisma.$transaction((tx) => addDeliverableVersion(tx, {
      bookingId: booking.id,
      userId: (req as any).userId,
      file_urls: data.file_urls,
      notes: data.notes,
      title: `${booking.service?.name ?? 'Session'} files`,
    }));

    // Delivery completes a session that was confirmed or under way. Deciding that at the
    // moment of writing means it never re-completes, or revives, a booking another
    // request moved in the meantime (A02).
    const completion = await transitionBookingStatus(prisma, {
      bookingId: booking.id, to: 'COMPLETED', studioId: studio.id, onlyFrom: ['CONFIRMED', 'IN_PROGRESS'],
    });
    if (completion.outcome === 'APPLIED') await recordBookingCompleted(booking);

    // In-app notification to artist
    if (booking.artist?.user_id) {
      await prisma.notification.create({
        data: {
          user_id: booking.artist.user_id,
          title:   'Your session files are ready',
          body:    `${data.file_urls.length} file${data.file_urls.length > 1 ? 's' : ''} delivered for your ${booking.service?.name ?? 'session'}.`,
          type:    'SESSION_DELIVERED',
        },
      });
      broadcastToUser(booking.artist.user_id, { type: 'session_delivered', bookingId: booking.id });
    }

    // Email delivery notification
    const { sendDeliveryEmail } = await Promise.resolve(require('../services/email.service') as typeof import('../services/email.service'));
    const artistEmail = booking.artist?.user?.email;
    const artistName  = booking.artist?.name ?? 'Artist';
    if (artistEmail) {
      sendDeliveryEmail(artistEmail, artistName, booking.id, data.file_urls).catch((e) =>
        console.error('[email] delivery failed:', e?.message),
      );
    }

    res.json({ success: true, files_delivered: data.file_urls.length, deliverable });
  } catch (err) { next(err); }
}

const DeliverableReviewSchema = z.object({
  decision: z.enum(['APPROVED', 'CHANGES_REQUESTED']),
  note: z.string().trim().max(1500).optional(),
  // The version the artist was looking at. Optional so an older page still works;
  // without it the review applies to the version current when the request is read.
  version_number: z.number().int().positive().optional(),
}).refine(value => value.decision !== 'CHANGES_REQUESTED' || Boolean(value.note), {
  message: 'Tell the studio what should change', path: ['note'],
});

export async function reviewDeliverable(req: Request, res: Response, next: NextFunction) {
  try {
    const data = DeliverableReviewSchema.parse(req.body);
    const artist = await prisma.artist.findUnique({ where: { user_id: (req as any).userId } });
    if (!artist) throw new AppError('Artist profile not found', 404);
    const deliverable = await prisma.deliverable.findFirst({
      where: { id: String(req.params.deliverableId), booking: { id: String(req.params.id), artist_id: artist.id } },
      include: { booking: { include: { studio: { include: { staff: true } } } } },
    });
    if (!deliverable) throw new AppError('Deliverable not found', 404);

    const versionNumber = data.version_number ?? deliverable.current_version;
    const updated = await prisma.$transaction((tx) => recordDeliverableReview(tx, {
      deliverableId: deliverable.id,
      versionNumber,
      decision: data.decision,
      note: data.note,
      reviewedBy: (req as any).userId,
    }));

    const staffUserIds = deliverable.booking.studio.staff.map(staff => staff.user_id);
    if (staffUserIds.length) {
      await prisma.notification.createMany({
        data: staffUserIds.map(user_id => ({
          user_id,
          type: data.decision === 'APPROVED' ? 'DELIVERABLE_APPROVED' : 'DELIVERABLE_CHANGES_REQUESTED',
          title: data.decision === 'APPROVED' ? 'Deliverable approved' : 'Artist requested changes',
          body: data.decision === 'APPROVED'
            ? `Version ${versionNumber} of ${deliverable.title} was approved.`
            : `Revision requested for version ${versionNumber} of ${deliverable.title}.`,
          payload: { booking_id: String(req.params.id), deliverable_id: deliverable.id },
        })),
      });
      staffUserIds.forEach(userId => broadcastToUser(userId, {
        type: 'deliverable_reviewed', bookingId: String(req.params.id), deliverableId: deliverable.id, decision: data.decision,
      }));
    }
    res.json(updated);
  } catch (err) { next(err); }
}
