import { Router } from 'express';
import Stripe from 'stripe';
import { authenticate } from '../middleware/auth.middleware';
import { prisma } from '../lib/prisma';
import { AppError } from '../lib/errors';
import { z } from 'zod';
import { resolveStaffStudio } from '../middleware/studioScope.middleware';
import { Prisma } from '@prisma/client';
import { checkoutEligibility, planCheckout } from '../lib/checkoutEligibility';
import { isWalletEnabled } from '../lib/walletFreeze';

export const paymentsRouter = Router();
paymentsRouter.use(authenticate);

const TOP_UP_PRESETS = [50, 100, 200, 500];
const TOP_UP_MIN = 10;
const TOP_UP_MAX = 5000;

const CheckoutSchema = z.object({
  booking_id: z.string().uuid(),
}).strict();

const TopUpSchema = z.object({
  amount_usd: z.coerce.number().finite(),
}).strict();

function getStripe() {
  const key = process.env.STRIPE_SECRET_KEY;
  // A key alone does not switch card payments on; STRIPE_ENABLED does.
  if (process.env.STRIPE_ENABLED !== 'true' || !key) throw new AppError('Stripe is not configured', 503);
  return new Stripe(key, { apiVersion: '2026-11-18.endive' });
}

// ── POST /api/payments/stripe/checkout-session ────────────────────────────────
// Artist pays for a booking via Stripe checkout
paymentsRouter.post('/stripe/checkout-session', async (req: any, res, next) => {
  try {
    const { booking_id } = CheckoutSchema.parse(req.body);

    const booking = await prisma.booking.findUnique({
      where: { id: booking_id },
      include: { service: true, studio: { select: { name: true } }, artist: { include: { user: true } }, payment: true },
    });
    if (!booking) throw new AppError('Booking not found', 404);

    // Artists may only initiate payment for their own bookings. Studio admins
    // can assist with a checkout, but every other role is denied.
    if (req.userRole === 'STUDIO_ADMIN') {
      const studio = await resolveStaffStudio(req.userId);
      if (booking.studio_id !== studio.id) throw new AppError('Booking not found', 404);
    } else {
      if (req.userRole !== 'ARTIST' || booking.artist?.user_id !== req.userId) {
        throw new AppError('Booking not found', 404);
      }
    }
    const eligibility = checkoutEligibility(booking.status, booking.payment?.status ?? null);
    if (!eligibility.ok) throw new AppError(eligibility.message, eligibility.status);

    const stripe = getStripe();
    const frontendUrl = process.env.FRONTEND_URL ?? 'http://localhost:5173';
    const amountCents = Math.round(Number(booking.total_usd) * 100);
    if (!Number.isSafeInteger(amountCents) || amountCents <= 0) throw new AppError('Booking amount is invalid', 409);

    // One payable session per booking. A checkout started earlier may still be open,
    // and two open sessions for the same booking can both be paid (A03).
    const previousRef = booking.payment?.status === 'PROCESSING' ? booking.payment.provider_ref : null;
    const previous = previousRef ? await stripe.checkout.sessions.retrieve(previousRef) : null;
    const previousStatus = previous && (previous.status === 'open' || previous.status === 'complete' || previous.status === 'expired') ? (previous.status as 'open' | 'complete' | 'expired') : null;
    const plan = planCheckout(previous && { status: previousStatus, amountTotal: previous.amount_total }, amountCents);
    if (plan === 'IN_FLIGHT') throw new AppError('A payment for this booking is already being processed', 409);
    if (plan === 'REUSE' && previous?.url) {
      return res.json({ checkout_url: previous.url, booking_id, session_id: previous.id });
    }
    if ((plan === 'REUSE' || plan === 'REPLACE') && previous) await stripe.checkout.sessions.expire(previous.id);

    const session = await stripe.checkout.sessions.create({
      allowed_payment_method_types: ['card'],
      mode: 'payment',
      customer_email: booking.artist?.user?.email ?? undefined,
      line_items: [
        {
          price_data: {
            currency: 'usd',
            unit_amount: amountCents,
            product_data: {
              name: booking.service?.name ?? 'Studio Session',
              description: `Booking ${booking.id.slice(0, 8).toUpperCase()} — ${booking.studio.name}`,
            },
          },
          quantity: 1,
        },
      ],
      metadata: {
        type:       'booking_payment',
        booking_id: booking.id,
        artist_id:  booking.artist_id,
      },
      success_url: `${frontendUrl}/bookings/${booking.id}?payment=success`,
      cancel_url:  `${frontendUrl}/bookings/${booking.id}?payment=cancelled`,
    });

    // Record this session against the payment only if the payment is exactly as it was
    // read. If another checkout for the same booking got there first, expire the session
    // just opened rather than leave a second payable one behind.
    const superseded = async () => {
      await stripe.checkout.sessions.expire(session.id).catch((e: any) =>
        console.error('[payments] could not expire a superseded checkout:', e?.message));
      return new AppError('Another checkout for this booking started at the same time. Refresh and try again.', 409);
    };
    if (booking.payment) {
      const claimed = await prisma.payment.updateMany({
        where: { id: booking.payment.id, status: booking.payment.status, provider_ref: booking.payment.provider_ref },
        data:  { provider_ref: session.id, status: 'PROCESSING' },
      });
      if (claimed.count !== 1) throw await superseded();
    } else {
      try {
        await prisma.payment.create({
          data: { booking_id, provider: 'stripe', provider_ref: session.id, amount_usd: booking.total_usd, status: 'PROCESSING' },
        });
      } catch (err) {
        if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') throw await superseded();
        throw err;
      }
    }

    res.json({ checkout_url: session.url, booking_id, session_id: session.id });
  } catch (err) { next(err); }
});

// ── POST /api/payments/wallet/top-up ─────────────────────────────────────────
// Artist tops up their wallet via Stripe checkout
paymentsRouter.post('/wallet/top-up', async (req: any, res, next) => {
  try {
    const userId = req.userId as string;
    if (!isWalletEnabled()) throw new AppError('Wallet top-ups are not available', 409);
    const { amount_usd } = TopUpSchema.parse(req.body);

    const amt = Math.round(Number(amount_usd) * 100) / 100; // round to cents
    if (isNaN(amt) || amt < TOP_UP_MIN || amt > TOP_UP_MAX) {
      throw new AppError(`Amount must be between $${TOP_UP_MIN} and $${TOP_UP_MAX}`, 400);
    }

    const artist = await prisma.artist.findUnique({
      where: { user_id: userId },
      include: { wallet: true, user: true },
    });
    if (!artist?.wallet) throw new AppError('Wallet not found', 404);

    const stripe = getStripe();
    const frontendUrl = process.env.FRONTEND_URL ?? 'http://localhost:5173';

    const session = await stripe.checkout.sessions.create({
      allowed_payment_method_types: ['card'],
      mode: 'payment',
      customer_email: artist.user?.email ?? undefined,
      line_items: [
        {
          price_data: {
            currency:   'usd',
            unit_amount: amt * 100,
            product_data: {
              name:        'OIANO Studio Credits',
              description: `$${amt} added to your OIANO wallet`,
            },
          },
          quantity: 1,
        },
      ],
      metadata: {
        type:      'wallet_topup',
        wallet_id: artist.wallet.id,
        artist_id: artist.id,
        user_id:   userId,
      },
      success_url: `${frontendUrl}/dashboard?topup=success&amount=${amt}`,
      cancel_url:  `${frontendUrl}/dashboard?topup=cancelled`,
    });

    // Record pending top-up
    await prisma.walletTopUp.create({
      data: {
        wallet_id:   artist.wallet.id,
        provider_ref: session.id,
        amount_usd:  amt,
        status:      'PENDING',
      },
    });

    res.json({ checkout_url: session.url, session_id: session.id });
  } catch (err) { next(err); }
});

// ── GET /api/payments/wallet/transactions ─────────────────────────────────────
// Artist views their wallet ledger
paymentsRouter.get('/wallet/transactions', async (req: any, res, next) => {
  try {
    const userId = req.userId as string;
    const artist = await prisma.artist.findUnique({
      where: { user_id: userId },
      include: { wallet: { include: { transactions: { orderBy: { created_at: 'desc' }, take: 50 }, top_ups: { orderBy: { created_at: 'desc' }, take: 20 } } } },
    });
    if (!artist?.wallet) throw new AppError('Wallet not found', 404);

    res.json({
      balance_usd:  Number(artist.wallet.balance_usd),
      transactions: artist.wallet.transactions,
      top_ups:      artist.wallet.top_ups,
    });
  } catch (err) { next(err); }
});
