import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import test from 'node:test';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';

test('auth, booking payment, and rights operate through real database transactions', async (t) => {
  const databaseUrl = new URL(process.env.DATABASE_URL!);
  const databaseName = databaseUrl.pathname.replace(/^\//, '');
  const schemaName = databaseUrl.searchParams.get('schema') || 'public';
  assert.ok(
    /(^|[_-])test([_-]|$)/i.test(databaseName) || /(^|[_-])test([_-]|$)/i.test(schemaName),
    'integration database or schema must contain a standalone test segment',
  );

  const [{ app }, { prisma }, { issuePasswordResetToken }] = await Promise.all([
    Promise.resolve(require('../app') as typeof import('../app')),
    Promise.resolve(require('../lib/prisma') as typeof import('../lib/prisma')),
    Promise.resolve(require('../lib/passwordResetToken') as typeof import('../lib/passwordResetToken')),
  ]);

  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => server.once('listening', resolve));
  t.after(async () => {
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    await prisma.$disconnect();
  });

  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`;
  const request = async (path: string, init: RequestInit = {}) => {
    const response = await fetch(`${baseUrl}${path}`, {
      ...init,
      headers: { 'content-type': 'application/json', ...(init.headers || {}) },
    });
    const body = await response.json() as any;
    return { response, body };
  };

  const runId = `${Date.now()}-${Math.random().toString(16).slice(2)}`;
  const studio = await prisma.studio.upsert({
    where: { slug: 'dreamz-music-lab' },
    update: {},
    create: { slug: 'dreamz-music-lab', name: 'Integration Studio' },
  });
  const room = await prisma.room.create({ data: { studio_id: studio.id, name: 'Integration Room', hourly_rate: 50 } });
  const service = await prisma.serviceOffering.create({
    data: { studio_id: studio.id, category: 'RECORDING', name: 'Integration Recording', min_price_usd: 50, max_price_usd: 50, unit: 'hour' },
  });

  const password = 'IntegrationPass123!';
  const enteredEmail = `entered-${runId}@example.test`;
  const entered = await request('/auth/enter', { method: 'POST', body: JSON.stringify({ email: enteredEmail, password }) });
  assert.equal(entered.response.status, 201);
  assert.equal(entered.body.created, true);
  assert.equal(Number(entered.body.user.artist.wallet.balance_usd), 0, 'public account creation must not invent wallet value');
  assert.equal(await prisma.walletTransaction.count({ where: { wallet_id: entered.body.user.artist.wallet.id } }), 0);

  const email = `artist-${runId}@example.test`;
  const signup = await request('/auth/signup', { method: 'POST', body: JSON.stringify({ email, password, name: 'Integration Artist', role: 'ARTIST' }) });
  assert.equal(signup.response.status, 201);
  assert.ok(signup.body.token);
  const artistToken = signup.body.token as string;
  const artistId = signup.body.user.artist.id as string;
  const passportCode = signup.body.user.artist.passport.passport_code as string;

  // location must stay private until the artist explicitly opts in â€” this
  // is the exact gap the geo-foundation work closed on the public endpoint.
  const setLocation = await request('/passport/portfolio', {
    method: 'PATCH',
    headers: { authorization: `Bearer ${artistToken}` },
    body: JSON.stringify({ location: 'Freetown, Sierra Leone' }),
  });
  assert.equal(setLocation.response.status, 200);
  assert.equal(setLocation.body.location_public, false, 'location_public must default to false');

  const publicBeforeOptIn = await request(`/passport/public/${passportCode}`);
  assert.equal(publicBeforeOptIn.response.status, 200);
  assert.equal(publicBeforeOptIn.body.artist.passport.location, null, 'location must not be public before opt-in');

  const optIn = await request('/passport/portfolio', {
    method: 'PATCH',
    headers: { authorization: `Bearer ${artistToken}` },
    body: JSON.stringify({ location_public: true }),
  });
  assert.equal(optIn.response.status, 200);

  const publicAfterOptIn = await request(`/passport/public/${passportCode}`);
  assert.equal(publicAfterOptIn.body.artist.passport.location, 'Freetown, Sierra Leone', 'location must appear once published');

  const login = await request('/auth/login', { method: 'POST', body: JSON.stringify({ email, password }) });
  assert.equal(login.response.status, 200);
  assert.equal(login.body.user.email, email);

  await prisma.wallet.update({ where: { artist_id: artistId }, data: { balance_usd: 500 } });
  const producerUser = await prisma.user.create({
    data: { email: `producer-${runId}@example.test`, role: 'PRODUCER', password_hash: await bcrypt.hash(password, 4), producer: { create: { name: 'Integration Producer' } } },
    include: { producer: true },
  });
  const producerLogin = await request('/auth/login', { method: 'POST', body: JSON.stringify({ email: producerUser.email, password }) });
  assert.equal(producerLogin.response.status, 200);

  const creativeSignup = await request('/auth/signup', {
    method: 'POST',
    body: JSON.stringify({
      email: `creative-${runId}@example.test`, password, name: 'Integration Multi Creative', role: 'PRODUCER',
      primary_discipline: 'SONGWRITER', disciplines: ['SONGWRITER', 'VOCALIST'],
    }),
  });
  assert.equal(creativeSignup.response.status, 201);
  assert.equal(creativeSignup.body.user.producer.primary_discipline, 'SONGWRITER');
  assert.deepEqual(creativeSignup.body.user.producer.disciplines, ['SONGWRITER', 'VOCALIST']);
  assert.equal(creativeSignup.body.user.producer.onboarding_complete, false);
  const creativeProfileUpdate = await request('/producer/me', {
    method: 'PATCH', headers: { authorization: `Bearer ${creativeSignup.body.token}` },
    body: JSON.stringify({ primary_discipline: 'VOCALIST', disciplines: ['SONGWRITER', 'VOCALIST'], services: ['Songwriting', 'Session performance'], location: 'Remote', onboarding_complete: true }),
  });
  assert.equal(creativeProfileUpdate.response.status, 200);
  assert.equal(creativeProfileUpdate.body.primary_discipline, 'VOCALIST');
  const invalidPrimary = await request('/producer/me', {
    method: 'PATCH', headers: { authorization: `Bearer ${creativeSignup.body.token}` },
    body: JSON.stringify({ primary_discipline: 'MIX_ENGINEER', disciplines: ['SONGWRITER'] }),
  });
  assert.equal(invalidPrimary.response.status, 400);
  const project = await prisma.project.create({ data: { producer_id: producerUser.producer!.id, artist_id: artistId, title: 'Integration Project' } });

  const startsAt = new Date(Date.now() + 14 * 24 * 60 * 60 * 1000);
  startsAt.setMinutes(0, 0, 0);
  const endsAt = new Date(startsAt.getTime() + 60 * 60 * 1000);
  const bookingResult = await request('/bookings', {
    method: 'POST',
    headers: { authorization: `Bearer ${artistToken}` },
    body: JSON.stringify({ studio_id: studio.id, room_id: room.id, service_id: service.id, project_id: project.id, starts_at: startsAt.toISOString(), ends_at: endsAt.toISOString() }),
  });
  assert.equal(bookingResult.response.status, 201);
  const bookingId = bookingResult.body.id as string;
  const persistedBooking = await prisma.booking.findUniqueOrThrow({ where: { id: bookingId }, include: { payment: true } });
  assert.equal(persistedBooking.payment?.provider, 'wallet');
  assert.equal(persistedBooking.payment?.status, 'PAID');
  assert.equal(Number((await prisma.wallet.findUniqueOrThrow({ where: { artist_id: artistId } })).balance_usd), 450);
  const bookingLedger = await prisma.financialTransaction.findUnique({ where: { source_type_source_id: { source_type: 'BOOKING_PAYMENT', source_id: persistedBooking.payment!.id } }, include: { entries: true } });
  assert.ok(bookingLedger);
  assert.equal(bookingLedger.entries.reduce((sum, entry) => sum + (entry.direction === 'DEBIT' ? Number(entry.amount_usd) : -Number(entry.amount_usd)), 0), 0);

  const adminUser = await prisma.user.create({
    data: {
      email: `operator-${runId}@example.test`,
      role: 'STUDIO_ADMIN',
      password_hash: await bcrypt.hash(password, 4),
      active_studio_id: studio.id,
      studio_staff: { create: { studio_id: studio.id, role: 'STUDIO_ADMIN' } },
    },
  });
  const adminLogin = await request('/auth/login', { method: 'POST', body: JSON.stringify({ email: adminUser.email, password }) });
  assert.equal(adminLogin.response.status, 200);

  // Multi-studio tenant boundary: a second operator, artist, booking and
  // engineer must remain invisible to the first studio's staff endpoints.
  const secondStudio = await prisma.studio.create({
    data: { slug: `tenant-b-${runId}`, name: 'Tenant B Studio' },
  });
  const secondArtistUser = await prisma.user.create({
    data: {
      email: `tenant-b-artist-${runId}@example.test`,
      role: 'ARTIST',
      password_hash: await bcrypt.hash(password, 4),
      artist: { create: { name: 'Tenant B Artist' } },
    },
    include: { artist: true },
  });
  const secondRoom = await prisma.room.create({ data: { studio_id: secondStudio.id, name: 'Tenant B Room', hourly_rate: 75 } });
  const secondService = await prisma.serviceOffering.create({
    data: { studio_id: secondStudio.id, category: 'RECORDING', name: 'Tenant B Recording', min_price_usd: 75, max_price_usd: 75, unit: 'hour' },
  });
  const secondBooking = await prisma.booking.create({
    data: {
      studio_id: secondStudio.id,
      artist_id: secondArtistUser.artist!.id,
      room_id: secondRoom.id,
      service_id: secondService.id,
      starts_at: startsAt,
      ends_at: endsAt,
      total_usd: 75,
    },
  });
  await prisma.engineer.create({ data: { studio_id: secondStudio.id, name: 'Tenant B Engineer' } });

  const scopedArtists = await request('/artists', { headers: { authorization: `Bearer ${adminLogin.body.token}` } });
  assert.equal(scopedArtists.response.status, 200);
  assert.ok(scopedArtists.body.data.some((item: any) => item.id === artistId));
  assert.ok(!scopedArtists.body.data.some((item: any) => item.id === secondArtistUser.artist!.id));

  const forbiddenCard = await request(`/bookings/${secondBooking.id}/card.png`, {
    headers: { authorization: `Bearer ${adminLogin.body.token}` },
  });
  assert.equal(forbiddenCard.response.status, 404);

  const scopedEngineers = await request('/engineers', { headers: { authorization: `Bearer ${adminLogin.body.token}` } });
  assert.equal(scopedEngineers.response.status, 200);
  assert.ok(!scopedEngineers.body.some((item: any) => item.name === 'Tenant B Engineer'));

  const scopedClock = await request('/studio-clock', { headers: { authorization: `Bearer ${adminLogin.body.token}` } });
  assert.equal(scopedClock.response.status, 200);
  assert.equal(scopedClock.body.studioLoad, 0);

  const policy = await request('/studio-policies', {
    method: 'POST', headers: { authorization: `Bearer ${adminLogin.body.token}` },
    body: JSON.stringify({ domain: 'PAYMENT', subject: 'BOOKING_DEPOSIT', name: 'Integration deposit standard', conditions: {}, default_outcome: { requirements: [{ field: 'payment.deposit_percent', operator: 'GTE', value: 50 }], consequence: { outstanding_balance: true } }, enforcement: 'CONTROLLED', override_capability: 'WAIVE_DEPOSIT' }),
  });
  assert.equal(policy.response.status, 201);
  const evaluation = await request('/studio-policies/evaluate', {
    method: 'POST', headers: { authorization: `Bearer ${adminLogin.body.token}` },
    body: JSON.stringify({ context: {}, proposed: { payment: { deposit_percent: 0 } } }),
  });
  assert.equal(evaluation.response.status, 200);
  assert.equal(evaluation.body.decisions[0].result, 'OVERRIDE_REQUIRED');
  const exception = await request('/studio-policies/exceptions', {
    method: 'POST', headers: { authorization: `Bearer ${adminLogin.body.token}` },
    body: JSON.stringify({ policy_id: policy.body.id, target_type: 'ARTIST_BOOKING', target_id: artistId, normal_values: { deposit_percent: 50 }, requested_values: { deposit_percent: 0 }, consequence: { outstanding_balance: 50 }, reason: 'Trusted integration client' }),
  });
  assert.equal(exception.response.status, 201);
  const approvedException = await request(`/studio-policies/exceptions/${exception.body.id}/decision`, {
    method: 'PATCH', headers: { authorization: `Bearer ${adminLogin.body.token}` }, body: JSON.stringify({ decision: 'APPROVE', note: 'Approved in isolated integration test' }),
  });
  assert.equal(approvedException.response.status, 200);
  assert.equal(approvedException.body.status, 'APPROVED');

  const completion = await request(`/bookings/${bookingId}/complete`, {
    method: 'POST',
    headers: { authorization: `Bearer ${adminLogin.body.token}`, 'idempotency-key': `integration-${runId}` },
    body: JSON.stringify({
      session_notes: { notes: 'Integration completion', quality_rating: 5, tracks_worked: ['Test Track'] },
      rights: {
        agreement_type: 'MASTER',
        shares: [
          { holder_name: 'Integration Artist', holder_type: 'ARTIST', holder_ref_id: artistId, role: 'Master owner', percentage: 70 },
          { holder_name: 'Integration Producer', holder_type: 'PRODUCER', holder_ref_id: producerUser.producer!.id, role: 'Producer', percentage: 30 },
        ],
      },
    }),
  });
  assert.equal(completion.response.status, 200);
  assert.equal(completion.body.updatedBooking.status, 'COMPLETED');
  assert.equal(completion.body.rightsAgreement.shares.length, 2);
  assert.equal(completion.body.rightsAgreement.decisions.length, 2);

  // Oiano Weave: completing a booking must derive a RECORDED_AT connection
  // between the Artist and Studio Nodes, with this booking as its evidence.
  // syncConnectionFromBooking runs fire-and-forget from the completion
  // route, so poll briefly rather than assume it's already landed.
  const weaveConnection = await (async () => {
    for (let attempt = 0; attempt < 20; attempt += 1) {
      const found = await prisma.weaveConnection.findUnique({
        where: { source_node_id_target_node_id_type: { source_node_id: artistId, target_node_id: studio.id, type: 'RECORDED_AT' } },
        include: { evidence: true },
      });
      if (found) return found;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    return null;
  })();
  assert.ok(weaveConnection, 'expected a RECORDED_AT WeaveConnection between the artist and studio after completion');
  assert.equal(weaveConnection!.activity_count, 1);
  assert.ok(weaveConnection!.evidence.some((row) => row.booking_id === bookingId));
  const artistNode = await prisma.weaveNode.findUnique({ where: { id: artistId } });
  const studioNode = await prisma.weaveNode.findUnique({ where: { id: studio.id } });
  assert.equal(artistNode?.type, 'ARTIST');
  assert.equal(studioNode?.type, 'STUDIO');

  // Calling the sync again for the same booking must not double-count â€”
  // idempotency is the whole point of deriving Connections from truth
  // rather than incrementally tracking them.
  const { syncConnectionFromBooking } = await Promise.resolve(require('../lib/weave/sync') as typeof import('../lib/weave/sync'));
  await syncConnectionFromBooking(bookingId);
  const resynced = await prisma.weaveConnection.findUnique({ where: { id: weaveConnection!.id }, include: { evidence: true } });
  assert.equal(resynced?.activity_count, 1, 're-syncing the same completed booking must not inflate activity_count');
  assert.equal(resynced?.evidence.length, 1, 're-syncing the same completed booking must not create duplicate evidence');
  assert.equal(await prisma.sessionCompletionRequest.count({ where: { booking_id: bookingId } }), 1);

  const artistMetrics = await request('/network-metrics', { headers: { authorization: `Bearer ${artistToken}` } });
  assert.equal(artistMetrics.response.status, 200);
  assert.equal(artistMetrics.body.pole, 'ARTIST');
  assert.ok(artistMetrics.body.metrics.some((metric: any) => metric.key === 'completed_sessions' && metric.value >= 1));

  const producerMetrics = await request('/network-metrics', { headers: { authorization: `Bearer ${producerLogin.body.token}` } });
  assert.equal(producerMetrics.response.status, 200);
  assert.equal(producerMetrics.body.pole, 'CREATIVE');
  assert.ok(producerMetrics.body.metrics.some((metric: any) => metric.key === 'active_projects' && metric.value >= 1));

  const invitation = await request(`/producer/projects/${project.id}/participants`, {
    method: 'POST',
    headers: { authorization: `Bearer ${producerLogin.body.token}` },
    body: JSON.stringify({ display_name: 'Integration Artist', email, role: 'SONGWRITER' }),
  });
  assert.equal(invitation.response.status, 201);
  assert.equal(invitation.body.status, 'INVITED');
  // Holding an account at the invited address binds nothing; the link does.
  assert.equal(invitation.body.participant_ref_id, null);
  const claimedContribution = await request('/contributions/claim', {
    method: 'POST',
    headers: { authorization: `Bearer ${artistToken}` },
    body: JSON.stringify({ token: new URL(invitation.body.invite_url).searchParams.get('token') }),
  });
  assert.equal(claimedContribution.response.status, 200);

  const contributionInbox = await request('/contributions/inbox', { headers: { authorization: `Bearer ${artistToken}` } });
  assert.equal(contributionInbox.response.status, 200);
  assert.ok(contributionInbox.body.some((item: any) => item.id === invitation.body.id && item.status === 'INVITED' && item.participant_ref_id === artistUserIdFromToken(artistToken)));
  const acceptedContribution = await request(`/contributions/${invitation.body.id}/respond`, {
    method: 'PATCH',
    headers: { authorization: `Bearer ${artistToken}` },
    body: JSON.stringify({ decision: 'ACCEPT' }),
  });
  assert.equal(acceptedContribution.response.status, 200);
  assert.equal(acceptedContribution.body.status, 'ACTIVE');
  const contributionWorkspace = await request(`/contributions/${invitation.body.id}/workspace`, { headers: { authorization: `Bearer ${artistToken}` } });
  assert.equal(contributionWorkspace.response.status, 200);
  assert.equal(contributionWorkspace.body.project.id, project.id);
  assert.equal(contributionWorkspace.body.role, 'SONGWRITER');

  const draftCredit = await request(`/producer/projects/${project.id}/credits`, {
    method: 'POST',
    headers: { authorization: `Bearer ${producerLogin.body.token}` },
    body: JSON.stringify({ credited_name: 'Integration Artist', role: 'SONGWRITER', scope: 'Words and topline', participant_id: invitation.body.id }),
  });
  assert.equal(draftCredit.response.status, 201);
  const confirmedCredit = await request(`/contributions/credits/${draftCredit.body.id}/respond`, {
    method: 'PATCH',
    headers: { authorization: `Bearer ${artistToken}` },
    body: JSON.stringify({ decision: 'CONFIRM' }),
  });
  assert.equal(confirmedCredit.response.status, 200);
  assert.equal(confirmedCredit.body.status, 'CONFIRMED');
  assert.equal(confirmedCredit.body.is_public, true);

  const operatorAnalytics = await request('/admin/analytics', { headers: { authorization: `Bearer ${adminLogin.body.token}` } });
  assert.equal(operatorAnalytics.response.status, 200);
  const operatorMetrics = await request('/network-metrics', { headers: { authorization: `Bearer ${adminLogin.body.token}` } });
  assert.equal(operatorMetrics.response.status, 200);
  assert.equal(operatorMetrics.body.pole, 'STUDIO');
  assert.ok(operatorMetrics.body.metrics.some((metric: any) => metric.key === 'completed_sessions'));
  const artistAdminAttempt = await request('/admin/analytics', { headers: { authorization: `Bearer ${artistToken}` } });
  assert.equal(artistAdminAttempt.response.status, 403);
  const creativeAdminAttempt = await request('/admin/analytics', { headers: { authorization: `Bearer ${creativeSignup.body.token}` } });
  assert.equal(creativeAdminAttempt.response.status, 403);
  const operatorProducerAttempt = await request('/producer/me', { headers: { authorization: `Bearer ${adminLogin.body.token}` } });
  assert.equal(operatorProducerAttempt.response.status, 403);

  const maintenanceUser = await prisma.user.create({
    data: { email: `maintenance-${runId}@example.test`, role: 'OIANO_ADMIN', password_hash: await bcrypt.hash(password, 4) },
  });
  const maintenanceToken = jwt.sign(
    { sub: maintenanceUser.id, role: maintenanceUser.role, ver: maintenanceUser.auth_version },
    process.env.JWT_SECRET!,
    { expiresIn: '5m' },
  );
  const maintenanceSummary = await request('/maintenance/summary', { headers: { authorization: `Bearer ${maintenanceToken}` } });
  assert.equal(maintenanceSummary.response.status, 200);
  assert.ok(maintenanceSummary.body.network.studios >= 1);
  const maintenanceMetrics = await request('/network-metrics', { headers: { authorization: `Bearer ${maintenanceToken}` } });
  assert.equal(maintenanceMetrics.response.status, 200);
  assert.equal(maintenanceMetrics.body.pole, 'OIANO');
  assert.ok(maintenanceMetrics.body.metrics.some((metric: any) => metric.key === 'trusted_records'));
  const oianoTrustedBefore = maintenanceMetrics.body.metrics
    .find((metric: any) => metric.key === 'trusted_records').value as number;

  // Rights agreements and promotional consents both settle on APPROVED. Three
  // network counters used to query 'ACCEPTED' â€” a value nothing in this system
  // has ever written â€” so every approved agreement and consent was silently
  // excluded from the "trusted records" totals. Asserting the key exists (just
  // above) never caught it, because the key existed and the value was wrong.
  // Drive both lifecycles through the real endpoints and assert the totals move.
  const pulseBefore = await request('/network/pulse', { headers: { authorization: `Bearer ${artistToken}` } });
  assert.equal(pulseBefore.response.status, 200);
  const pulseTrustedBefore = pulseBefore.body.trusted_records as number;

  const agreementId = completion.body.rightsAgreement.id as string;
  const artistRightsApproval = await request(`/artist-projects/${project.id}/rights-agreements/${agreementId}`, {
    method: 'PATCH',
    headers: { authorization: `Bearer ${artistToken}` },
    body: JSON.stringify({ action: 'APPROVE' }),
  });
  assert.equal(artistRightsApproval.response.status, 200);
  // One holder approving is not enough â€” the agreement only settles once every
  // named holder has answered, so it must still be PROPOSED here.
  assert.equal(artistRightsApproval.body.status, 'PROPOSED');

  // The producer holds the second named share. Settle it through the same
  // production path the routes use, so the persisted value is produced by
  // agreementStatusFromDecisions rather than by a literal in this test.
  const producerDecision = await prisma.rightsDecision.findFirstOrThrow({
    where: { agreement_id: agreementId, status: 'PENDING' },
  });
  const { respondToNamedRightsShare } = await Promise.resolve(require('../lib/rightsDecision') as typeof import('../lib/rightsDecision'));
  const settledAgreement = await respondToNamedRightsShare({
    agreementId, userId: producerDecision.holder_user_id, action: 'APPROVE',
  });
  assert.equal(settledAgreement.status, 'APPROVED', 'a fully approved agreement must persist APPROVED, never ACCEPTED');
  assert.equal(await prisma.rightsAgreement.count({ where: { id: agreementId, status: 'ACCEPTED' } }), 0);

  const consentRequest = await request(`/producer/projects/${project.id}/promotional-consents`, {
    method: 'POST',
    headers: { authorization: `Bearer ${producerLogin.body.token}` },
    body: JSON.stringify({ subject: 'Integration Artist', purpose: 'Announce the release', channels: ['INSTAGRAM'], assets: ['NAME'] }),
  });
  assert.equal(consentRequest.response.status, 201);
  assert.equal(consentRequest.body.status, 'REQUESTED');

  // Only the project's own artist may answer a promotional consent request.
  const foreignConsentAttempt = await request(`/artist-projects/${project.id}/promotional-consents/${consentRequest.body.id}`, {
    method: 'PATCH',
    headers: { authorization: `Bearer ${entered.body.token}` },
    body: JSON.stringify({ action: 'APPROVE' }),
  });
  assert.equal(foreignConsentAttempt.response.status, 404);

  const consentApproval = await request(`/artist-projects/${project.id}/promotional-consents/${consentRequest.body.id}`, {
    method: 'PATCH',
    headers: { authorization: `Bearer ${artistToken}` },
    body: JSON.stringify({ action: 'APPROVE' }),
  });
  assert.equal(consentApproval.response.status, 200);
  assert.equal(consentApproval.body.status, 'APPROVED', 'granted promotional consent must persist APPROVED, never ACCEPTED');
  assert.equal(await prisma.promotionalConsent.count({ where: { id: consentRequest.body.id, status: 'ACCEPTED' } }), 0);

  // Approving again from the settled state is not a valid transition.
  const repeatConsentApproval = await request(`/artist-projects/${project.id}/promotional-consents/${consentRequest.body.id}`, {
    method: 'PATCH',
    headers: { authorization: `Bearer ${artistToken}` },
    body: JSON.stringify({ action: 'APPROVE' }),
  });
  assert.equal(repeatConsentApproval.response.status, 409);

  // Both counters must now see the records they previously could never match.
  const pulseAfter = await request('/network/pulse', { headers: { authorization: `Bearer ${artistToken}` } });
  assert.equal(pulseAfter.response.status, 200);
  assert.equal(pulseAfter.body.trusted_records, pulseTrustedBefore + 1, 'an approved rights agreement must count as a trusted record');

  const oianoMetricsAfter = await request('/network-metrics', { headers: { authorization: `Bearer ${maintenanceToken}` } });
  assert.equal(oianoMetricsAfter.response.status, 200);
  const oianoTrustedAfter = oianoMetricsAfter.body.metrics
    .find((metric: any) => metric.key === 'trusted_records').value as number;
  assert.equal(oianoTrustedAfter, oianoTrustedBefore + 2, 'approved rights and consent must both reach the OIANO trusted-records total');

  // Completing a booking by delivering files is a third completion path, and it
  // used to record none of the consequences the other two did: no
  // session.completed event, so nothing reached the artist's feed or SSE, and no
  // studio-circle update, so the projection under-counted their sessions. All
  // three paths now go through recordBookingCompleted, so assert the delivery
  // path produces the same facts rather than trusting that it still calls it.
  const circleBefore = await prisma.studioCircleMember.findUnique({
    where: { studio_id_artist_id: { studio_id: studio.id, artist_id: artistId } },
    select: { session_count: true },
  });

  const deliveryStart = new Date(Date.now() + 21 * 24 * 60 * 60 * 1000);
  deliveryStart.setMinutes(0, 0, 0);
  const deliveryBooking = await request('/bookings', {
    method: 'POST',
    headers: { authorization: `Bearer ${artistToken}` },
    body: JSON.stringify({
      studio_id: studio.id, room_id: room.id, service_id: service.id,
      starts_at: deliveryStart.toISOString(),
      ends_at: new Date(deliveryStart.getTime() + 60 * 60 * 1000).toISOString(),
    }),
  });
  assert.equal(deliveryBooking.response.status, 201);
  const deliveredBookingId = deliveryBooking.body.id as string;

  const confirmSecond = await request(`/bookings/${deliveredBookingId}/status`, {
    method: 'PATCH',
    headers: { authorization: `Bearer ${adminLogin.body.token}` },
    body: JSON.stringify({ status: 'CONFIRMED' }),
  });
  assert.equal(confirmSecond.response.status, 200);

  const delivery = await request(`/bookings/${deliveredBookingId}/deliver`, {
    method: 'POST',
    headers: { authorization: `Bearer ${adminLogin.body.token}` },
    body: JSON.stringify({ file_urls: ['https://files.example.test/mix-v1.wav'], notes: 'First mix delivered' }),
  });
  assert.equal(delivery.response.status, 200);

  const deliveredBooking = await prisma.booking.findUniqueOrThrow({ where: { id: deliveredBookingId } });
  assert.equal(deliveredBooking.status, 'COMPLETED');

  const completionEvent = await prisma.activityEvent.findFirst({
    where: { type: 'session.completed', artist_id: artistId },
    orderBy: { created_at: 'desc' },
  });
  assert.ok(completionEvent, 'delivering files must record a session.completed event');
  assert.equal((completionEvent!.payload as any)?.booking_id, deliveredBookingId);

  const circleAfter = await prisma.studioCircleMember.findUniqueOrThrow({
    where: { studio_id_artist_id: { studio_id: studio.id, artist_id: artistId } },
  });
  assert.equal(
    circleAfter.session_count,
    (circleBefore?.session_count ?? 0) + 1,
    'a delivery-completed session must count toward studio circle membership',
  );

  const deliveredEvidence = await prisma.weaveEvidence.findFirst({ where: { booking_id: deliveredBookingId } });
  assert.ok(deliveredEvidence, 'a delivery-completed booking must become Weave evidence');

  // The clock's DAW ping and the delivery flow write the same session-log
  // column. The ping used to replace it, so each save destroyed the delivered
  // notes and every earlier ping. Both writers now go through the session-log
  // domain, where appending is its own operation â€” assert the log accumulates.
  for (const take of ['take one', 'take two']) {
    const ping = await request(`/studio-clock/sessions/${deliveredBookingId}/activity`, {
      method: 'POST',
      headers: { authorization: `Bearer ${adminLogin.body.token}` },
      body: JSON.stringify({ note: take, source: 'daw' }),
    });
    assert.equal(ping.response.status, 200);
  }

  const pingedLog = await prisma.sessionLog.findUniqueOrThrow({ where: { booking_id: deliveredBookingId } });
  assert.match(pingedLog.notes ?? '', /First mix delivered/, 'a DAW ping must not destroy the delivered session notes');
  assert.match(pingedLog.notes ?? '', /take one/);
  assert.match(pingedLog.notes ?? '', /take two/, 'each ping must append rather than replace the previous one');
  assert.ok(pingedLog.started_at, 'the session log must carry the booking start time whichever writer created it');

  // Bodies are parsed at this boundary now â€” an over-long note is rejected
  // rather than concatenated into the stored column.
  const oversizedPing = await request(`/studio-clock/sessions/${deliveredBookingId}/activity`, {
    method: 'POST',
    headers: { authorization: `Bearer ${adminLogin.body.token}` },
    body: JSON.stringify({ note: 'x'.repeat(5000) }),
  });
  assert.equal(oversizedPing.response.status, 400);

  const artistMaintenanceAttempt = await request('/maintenance/summary', { headers: { authorization: `Bearer ${artistToken}` } });
  assert.equal(artistMaintenanceAttempt.response.status, 403);

  // One call answering where the caller is and what to do next. Every page used
  // to rebuild this in the browser â€” the artist dashboard runs eight queries and
  // assembles meaning client-side â€” and the only deterministic guidance in the
  // product, Pulse, is STUDIO_ADMIN-only. This is the creator's equivalent, and
  // it is deterministic: every action traces to a row, nothing is generated.
  const contextEarly = await request('/context', { headers: { authorization: `Bearer ${artistToken}` } });
  assert.equal(contextEarly.response.status, 200);
  assert.equal(contextEarly.body.who.id, (await prisma.artist.findUniqueOrThrow({ where: { id: artistId } , select: { user_id: true } })).user_id);
  assert.ok(contextEarly.body.next, 'context must always name a next action, even when nothing is urgent');
  assert.ok(contextEarly.body.next.href.startsWith('/'), 'a next action must be actionable');
  const performedSoFar = await prisma.booking.count({ where: { artist_id: artistId, status: 'COMPLETED' } });
  assert.equal(contextEarly.body.progress.sessions, performedSoFar, 'progress must count only performed work');

  // Ranking is the substance. A session that cannot be recovered once its hour
  // passes must outrank money, which must outrank anything only growing the
  // creator's own record. Give the artist a session within the window and an
  // unpaid balance at the same time, and the imminent session must win.
  const imminent = new Date(Date.now() + 6 * 60 * 60 * 1000);
  const imminentBooking = await prisma.booking.create({
    data: {
      studio_id: studio.id, artist_id: artistId, room_id: room.id, service_id: service.id,
      starts_at: imminent, ends_at: new Date(imminent.getTime() + 2 * 60 * 60 * 1000),
      status: 'CONFIRMED', total_usd: 100,
      payment: { create: { amount_usd: 100, status: 'UNPAID', provider: 'wallet' } },
    },
  });

  const contextUrgent = await request('/context', { headers: { authorization: `Bearer ${artistToken}` } });
  assert.equal(contextUrgent.response.status, 200);
  assert.equal(contextUrgent.body.next.kind, 'SESSION_IMMINENT', 'an imminent session must outrank an unpaid balance');
  assert.equal(contextUrgent.body.next.href, `/bookings/${imminentBooking.id}`);
  assert.ok(contextUrgent.body.attention.some((a: any) => a.kind === 'BALANCE_DUE'), 'the balance must still be surfaced, just not first');
  assert.equal(contextUrgent.body.money.outstanding_usd, 100, 'outstanding money must be real, not a UI total');

  // The dashboard reads these instead of deriving them from raw booking lists,
  // so the server must pick the session and count what is moving.
  assert.ok(contextUrgent.body.next_session, 'context must name the session the creator is heading toward');
  assert.equal(contextUrgent.body.next_session.id, imminentBooking.id, 'the soonest upcoming session wins');
  assert.ok(contextUrgent.body.next_session.starts_at, 'the client renders a countdown from this');
  assert.ok(contextUrgent.body.next_session.room_name !== undefined, 'room is resolved server-side, not joined in the browser');
  assert.ok(contextUrgent.body.in_motion.upcoming_sessions >= 1, 'work in motion must be counted');
  assert.equal(typeof contextUrgent.body.in_motion.active_projects, 'number');
  assert.equal(contextUrgent.body.progress.hours >= 0, true, 'studio hours come from performed work only');

  // Remove the time pressure and money becomes the most useful thing to do.
  const later = new Date(Date.now() + 60 * 86_400_000);
  await prisma.booking.update({ where: { id: imminentBooking.id }, data: { starts_at: later, ends_at: new Date(later.getTime() + 2 * 60 * 60 * 1000) } });
  const contextMoney = await request('/context', { headers: { authorization: `Bearer ${artistToken}` } });
  assert.equal(contextMoney.body.next.kind, 'BALANCE_DUE', 'with no imminent session, the balance leads');

  // Context is always about the caller. It takes no parameters, so it cannot be
  // pointed at anyone else's situation â€” a second artist sees their own.
  const otherContext = await request('/context', { headers: { authorization: `Bearer ${entered.body.token}` } });
  assert.equal(otherContext.response.status, 200);
  assert.notEqual(otherContext.body.who.id, contextUrgent.body.who.id, 'context must be scoped to the caller');
  assert.equal(otherContext.body.progress.sessions, 0, 'a creator with no performed work has none reported');

  const anonymousContext = await request('/context');
  assert.equal(anonymousContext.response.status, 401, 'context requires authentication');

  // A creator bringing someone new to OIANO. Nothing could do this before:
  // PassportConnection requires both parties to already be artists, and
  // StudioStaffInvitation only admits studio staff, so the adoption loop had no
  // INVITE stage at all.
  const invite = await request('/invitations', {
    method: 'POST',
    headers: { authorization: `Bearer ${artistToken}` },
    body: JSON.stringify({ email: `Invited-${runId}@Example.Test`, note: 'Come work on this with me' }),
  });
  assert.equal(invite.response.status, 201);
  assert.equal(invite.body.email, `invited-${runId}@example.test`, 'emails are normalised at the boundary');
  assert.ok(invite.body.invite_url.includes('invite='), 'the inviter gets a link to pass on');

  // The link is a credential: only its hash is kept, so it cannot be recovered
  // from the record afterwards.
  const storedInvite = await prisma.creatorInvitation.findFirstOrThrow({ where: { id: invite.body.id } });
  const rawToken = decodeURIComponent(invite.body.invite_url.split('invite=')[1]);
  assert.notEqual(storedInvite.token_hash, rawToken, 'the raw token must never be stored');
  assert.equal(storedInvite.token_hash.length, 64, 'the token is stored as a SHA-256 digest');

  const listed = await request('/invitations', { headers: { authorization: `Bearer ${artistToken}` } });
  assert.equal(listed.response.status, 200);
  assert.ok(listed.body.some((i: any) => i.id === invite.body.id));
  assert.equal(listed.body.every((i: any) => i.token_hash === undefined), true, 'listing must never return the token');

  // Inviting yourself is not a growth loop.
  const selfInvite = await request('/invitations', {
    method: 'POST', headers: { authorization: `Bearer ${artistToken}` },
    body: JSON.stringify({ email }),
  });
  assert.equal(selfInvite.response.status, 409);

  // Accepting your own invitation is not either.
  const selfAccept = await request('/invitations/accept', {
    method: 'POST', headers: { authorization: `Bearer ${artistToken}` },
    body: JSON.stringify({ token: rawToken }),
  });
  assert.equal(selfAccept.response.status, 409);

  // A different creator accepts it, and the arrival is recorded.
  const accepted = await request('/invitations/accept', {
    method: 'POST', headers: { authorization: `Bearer ${entered.body.token}` },
    body: JSON.stringify({ token: rawToken }),
  });
  assert.equal(accepted.response.status, 200);

  const claimedInvite = await prisma.creatorInvitation.findFirstOrThrow({ where: { id: invite.body.id } });
  assert.equal(claimedInvite.status, 'ACCEPTED');
  assert.ok(claimedInvite.accepted_at, 'the arrival is timestamped');

  // Single use. A replayed link must not be claimable twice.
  const replay = await request('/invitations/accept', {
    method: 'POST', headers: { authorization: `Bearer ${producerLogin.body.token}` },
    body: JSON.stringify({ token: rawToken }),
  });
  assert.equal(replay.response.status, 410, 'an invitation is single use');

  // Two people opening the same link at once. The sequential replay above is
  // caught by the status read, so it proves nothing about the atomic claim â€”
  // only simultaneous accepts exercise the filter on the update itself, which is
  // what stops both from succeeding.
  const raceInvite = await request('/invitations', {
    method: 'POST', headers: { authorization: `Bearer ${artistToken}` },
    body: JSON.stringify({ email: `race-${runId}@example.test` }),
  });
  assert.equal(raceInvite.response.status, 201);
  const raceToken = decodeURIComponent(raceInvite.body.invite_url.split('invite=')[1]);

  const bothAtOnce = await Promise.all([
    request('/invitations/accept', {
      method: 'POST', headers: { authorization: `Bearer ${producerLogin.body.token}` },
      body: JSON.stringify({ token: raceToken }),
    }),
    request('/invitations/accept', {
      method: 'POST', headers: { authorization: `Bearer ${creativeSignup.body.token}` },
      body: JSON.stringify({ token: raceToken }),
    }),
  ]);
  const succeeded = bothAtOnce.filter((r) => r.response.status === 200);
  assert.equal(succeeded.length, 1, 'exactly one simultaneous claim may win an invitation');

  const raced = await prisma.creatorInvitation.findFirstOrThrow({ where: { id: raceInvite.body.id } });
  assert.equal(raced.status, 'ACCEPTED');
  assert.ok(raced.accepted_by, 'the winner is recorded, and only one of them');

  // A guessed token is indistinguishable from a spent one.
  const guessed = await request('/invitations/accept', {
    method: 'POST', headers: { authorization: `Bearer ${producerLogin.body.token}` },
    body: JSON.stringify({ token: 'x'.repeat(43) }),
  });
  assert.equal(guessed.response.status, 410, 'probing must not reveal whether a token exists');

  const anonymousInvite = await request('/invitations', { method: 'POST', body: JSON.stringify({ email: 'x@example.test' }) });
  assert.equal(anonymousInvite.response.status, 401, 'only a signed-in creator may invite');

  await prisma.payment.deleteMany({ where: { booking_id: imminentBooking.id } });
  await prisma.booking.delete({ where: { id: imminentBooking.id } });

  // The passport is the accumulated proof of work performed through OIANO, so a
  // session that has not happened must never appear on it. The public passport
  // counted CONFIRMED and IN_PROGRESS bookings as delivered sessions â€” publishing
  // a booking scheduled for next month, with its hours â€” and profile_strength
  // counted every booking including cancellations. At this point in the run the
  // artist has completed sessions and also holds a future CONFIRMED booking, so
  // the two are genuinely distinguishable.
  const completedCount = await prisma.booking.count({ where: { artist_id: artistId, status: 'COMPLETED' } });
  assert.ok(completedCount > 0, 'the artist must have completed work by now');

  // Create the unperformed work explicitly rather than relying on whatever the
  // surrounding run happens to have left behind â€” a session scheduled for next
  // month, and a cancellation, neither of which is proof of anything.
  const futureStart = new Date(Date.now() + 45 * 24 * 60 * 60 * 1000);
  futureStart.setMinutes(0, 0, 0);
  await prisma.booking.create({
    data: {
      studio_id: studio.id, artist_id: artistId, room_id: room.id, service_id: service.id,
      starts_at: futureStart, ends_at: new Date(futureStart.getTime() + 4 * 60 * 60 * 1000),
      status: 'CONFIRMED', total_usd: 200,
    },
  });
  await prisma.booking.create({
    data: {
      studio_id: studio.id, artist_id: artistId, room_id: room.id, service_id: service.id,
      starts_at: new Date(futureStart.getTime() + 86_400_000),
      ends_at: new Date(futureStart.getTime() + 86_400_000 + 3 * 60 * 60 * 1000),
      status: 'CANCELLED', total_usd: 150,
    },
  });

  const publicPassport = await request(`/passport/public/${passportCode}`);
  assert.equal(publicPassport.response.status, 200);
  assert.equal(
    publicPassport.body.stats.sessions,
    completedCount,
    'the public passport must count only sessions that actually happened',
  );

  const ownPortfolio = await request('/passport/portfolio', { headers: { authorization: `Bearer ${artistToken}` } });
  assert.equal(ownPortfolio.response.status, 200);
  assert.equal(ownPortfolio.body.stats.sessions, completedCount, 'the artist\'s own view must agree');

  // profile_strength was computed from three different booking sets depending on
  // which endpoint last recalculated it. Reading two of those paths in sequence
  // must now produce the same score.
  const scoreFromPortfolio = ownPortfolio.body.score as number;
  const passportAfterRead = await request('/passport', { headers: { authorization: `Bearer ${artistToken}` } });
  assert.equal(passportAfterRead.response.status, 200);
  const persisted = await prisma.artistPassport.findFirstOrThrow({ where: { artist_id: artistId } });
  assert.equal(persisted.profile_strength, scoreFromPortfolio, 'profile strength must not depend on which endpoint last ran');

  // A studio must be able to join without anyone touching the database. Until
  // this existed, prisma.studio.create lived only in seed scripts, so every
  // studio required an operator â€” the single largest reason OIANO could not run
  // on its own.
  const studioSignup = await request('/auth/signup', {
    method: 'POST',
    body: JSON.stringify({
      email: `studio-owner-${runId}@example.test`,
      password,
      name: 'Studio Owner',
      role: 'STUDIO_ADMIN',
      studio_name: `Northside Rooms ${runId}`,
      studio_timezone: 'Europe/London',
    }),
  });
  assert.equal(studioSignup.response.status, 201);
  assert.equal(studioSignup.body.user.role, 'STUDIO_ADMIN');
  assert.ok(studioSignup.body.token, 'a registering studio must be signed in immediately');

  const registeredStudio = await prisma.studio.findFirstOrThrow({
    where: { name: `Northside Rooms ${runId}` },
  });
  assert.match(registeredStudio.slug, /^northside-rooms-/, 'slug must be derived from the studio name');
  assert.equal(registeredStudio.timezone, 'Europe/London');

  const ownerUser = await prisma.user.findUniqueOrThrow({
    where: { email: `studio-owner-${runId}@example.test` },
    include: { studio_staff: true },
  });
  assert.equal(ownerUser.studio_staff.length, 1, 'the registering operator must be staff of their own studio');
  assert.equal(ownerUser.studio_staff[0].studio_id, registeredStudio.id);
  assert.equal(ownerUser.active_studio_id, registeredStudio.id, 'the new studio must already be the active one');

  // A studio joining is a fact worth recording, and until the event subject was
  // widened beyond Artist there was nowhere to record it â€” the subject was an
  // Artist foreign key, so a studio event could not exist at all.
  const studioEvent = await prisma.activityEvent.findFirst({
    where: { type: 'studio.registered', subject_type: 'STUDIO', subject_id: registeredStudio.id },
  });
  assert.ok(studioEvent, 'registering a studio must record an event about the studio');
  assert.equal(studioEvent!.artist_id, null, 'a studio event must not be filed against an artist');
  assert.equal(studioEvent!.actor_id, ownerUser.id, 'the event must record who caused it');
  assert.equal(studioEvent!.version, 1, 'events carry a payload version');
  assert.equal((studioEvent!.payload as any).slug, registeredStudio.slug);

  // Existing artist emitters were not changed, and must still resolve their
  // subject from artist_id alone.
  const artistEvent = await prisma.activityEvent.findFirstOrThrow({
    where: { type: 'session.completed', artist_id: artistId },
  });
  assert.equal(artistEvent.subject_type, 'ARTIST', 'an artist event defaults to the artist subject');
  assert.equal(artistEvent.subject_id, artistId, 'and the subject is backfilled from artist_id');

  // The point of the whole loop: this operator can run their studio immediately,
  // with no provisioning step and no "Active studio selection required" prompt.
  const ownerClock = await request('/studio-clock', {
    headers: { authorization: `Bearer ${studioSignup.body.token}` },
  });
  assert.equal(ownerClock.response.status, 200, 'a freshly registered studio must be operable at once');

  // Two studios may legitimately share a name; the second must still get its own
  // address rather than colliding or failing.
  const twinSignup = await request('/auth/signup', {
    method: 'POST',
    body: JSON.stringify({
      email: `studio-twin-${runId}@example.test`,
      password,
      name: 'Twin Owner',
      role: 'STUDIO_ADMIN',
      studio_name: `Northside Rooms ${runId}`,
    }),
  });
  assert.equal(twinSignup.response.status, 201);
  const twinCount = await prisma.studio.count({ where: { name: `Northside Rooms ${runId}` } });
  assert.equal(twinCount, 2, 'a duplicate studio name must still register');
  const slugs = (await prisma.studio.findMany({
    where: { name: `Northside Rooms ${runId}` }, select: { slug: true },
  })).map((s) => s.slug);
  assert.equal(new Set(slugs).size, 2, 'each studio must get a distinct slug');

  // A registering studio is on OIANO's terms from its first booking. Before this,
  // platform_fee_bps defaulted to 0 and was written by no route, so the fee was
  // always zero and PLATFORM_REVENUE was never credited â€” the revenue model existed
  // in the ledger and was inert.
  assert.ok(registeredStudio.platform_fee_bps > 0, 'a self-registered studio must carry a platform fee');

  const feeRoom = await prisma.room.create({ data: { studio_id: registeredStudio.id, name: 'Fee Room', hourly_rate: 100 } });
  const feeService = await prisma.serviceOffering.create({
    data: { studio_id: registeredStudio.id, category: 'RECORDING', name: 'Fee Session', min_price_usd: 100, max_price_usd: 100, unit: 'hour' },
  });
  await prisma.wallet.update({ where: { artist_id: artistId }, data: { balance_usd: 500 } });

  const feeStart = new Date(Date.now() + 28 * 24 * 60 * 60 * 1000);
  feeStart.setMinutes(0, 0, 0);
  const feeBooking = await request('/bookings', {
    method: 'POST',
    headers: { authorization: `Bearer ${artistToken}` },
    body: JSON.stringify({
      studio_id: registeredStudio.id, room_id: feeRoom.id, service_id: feeService.id,
      starts_at: feeStart.toISOString(),
      ends_at: new Date(feeStart.getTime() + 60 * 60 * 1000).toISOString(),
    }),
  });
  assert.equal(feeBooking.response.status, 201);

  const feePayment = await prisma.payment.findFirstOrThrow({ where: { booking_id: feeBooking.body.id } });
  const feeLedger = await prisma.financialTransaction.findUniqueOrThrow({
    where: { source_type_source_id: { source_type: 'BOOKING_PAYMENT', source_id: feePayment.id } },
    include: { entries: true },
  });

  const gross = Number(feeLedger.entries.filter((e) => e.direction === 'DEBIT').reduce((s, e) => s + Number(e.amount_usd), 0));
  const platformEntry = feeLedger.entries.find((e) => e.account_code === 'PLATFORM_REVENUE');
  const studioEntry = feeLedger.entries.find((e) => e.account_code === 'STUDIO_PAYABLE');

  assert.ok(platformEntry, 'a booking at a non-zero rate must credit PLATFORM_REVENUE');
  assert.equal(platformEntry!.direction, 'CREDIT');
  assert.ok(studioEntry, 'the studio must still be credited its net');
  // The split must account for every cent: gross = studioNet + platformFee.
  assert.equal(
    Number(studioEntry!.amount_usd) + Number(platformEntry!.amount_usd),
    gross,
    'studio net plus platform fee must equal gross',
  );
  const expectedFee = Math.round(gross * registeredStudio.platform_fee_bps / 10000 * 100) / 100;
  assert.equal(Number(platformEntry!.amount_usd), expectedFee, 'the fee must match the studio rate');
  assert.equal(feeLedger.entries.filter((e) => e.account_code === 'PLATFORM_REVENUE').length, 1,
    'PLATFORM_REVENUE must be credited exactly once per payment');

  // Payouts: money leaving OIANO. STUDIO_PAYABLE accrued from the first booking
  // and had no way out. The transfer itself needs Stripe, but everything that can
  // lose money â€” the balance, the reservation, the double-payout guard and the
  // failure reversal â€” is ledger arithmetic and is proven here.
  const { outstandingPayableUsd, reserveStudioPayout, releaseFailedPayout } =
    await Promise.resolve(require('../lib/studioPayout') as typeof import('../lib/studioPayout'));

  const payableBefore = await outstandingPayableUsd(registeredStudio.id);
  assert.ok(payableBefore > 0, 'a paid booking must leave the studio a payable balance');
  assert.equal(payableBefore, Number(studioEntry!.amount_usd), 'the payable must equal the studio net credited');

  // A studio must not be able to request a payout before it can receive one.
  const noAccountPayout = await request('/payouts', {
    method: 'POST', headers: { authorization: `Bearer ${studioSignup.body.token}` },
  });
  assert.equal(noAccountPayout.response.status, 409, 'a payout needs a connected account first');

  const balanceView = await request('/payouts/balance', { headers: { authorization: `Bearer ${studioSignup.body.token}` } });
  assert.equal(balanceView.response.status, 200);
  assert.equal(balanceView.body.outstanding_usd, payableBefore);
  assert.equal(balanceView.body.payouts_enabled, false);

  // Reserving settles the payable atomically with the payout record.
  const reserved = await reserveStudioPayout({ studioId: registeredStudio.id, requestedBy: ownerUser.id });
  assert.equal(reserved.outstanding, payableBefore);
  assert.equal(await outstandingPayableUsd(registeredStudio.id), 0, 'reserving must clear the payable');

  const payoutLedger = await prisma.financialTransaction.findUniqueOrThrow({
    where: { source_type_source_id: { source_type: 'STUDIO_PAYOUT', source_id: reserved.payout.id } },
    include: { entries: true },
  });
  const payoutDebits = payoutLedger.entries.filter((e) => e.direction === 'DEBIT').reduce((s, e) => s + Number(e.amount_usd), 0);
  const payoutCredits = payoutLedger.entries.filter((e) => e.direction === 'CREDIT').reduce((s, e) => s + Number(e.amount_usd), 0);
  assert.equal(payoutDebits, payoutCredits, 'a payout transaction must balance');
  assert.equal(payoutDebits, payableBefore);

  // A later request finds nothing left, because the reservation already moved the
  // ledger. Requests at the same moment are held in money-integrity.integration.test.ts.
  await assert.rejects(
    () => reserveStudioPayout({ studioId: registeredStudio.id, requestedBy: ownerUser.id }),
    /Nothing is currently payable/,
    'the same balance must not be payable twice',
  );

  // The rail refusing must return the money to the payable, without editing the
  // original transaction.
  const released = await releaseFailedPayout(reserved.payout.id, 'card_declined');
  assert.equal(released.status, 'FAILED');
  assert.equal(await outstandingPayableUsd(registeredStudio.id), payableBefore, 'a failed payout must restore the payable');
  const originalStillIntact = await prisma.financialTransaction.findUniqueOrThrow({
    where: { source_type_source_id: { source_type: 'STUDIO_PAYOUT', source_id: reserved.payout.id } },
    include: { entries: true },
  });
  assert.equal(originalStillIntact.entries.length, payoutLedger.entries.length, 'the original payout entries must not be edited');

  // Releasing twice must not credit the studio twice.
  await releaseFailedPayout(reserved.payout.id, 'card_declined');
  assert.equal(await outstandingPayableUsd(registeredStudio.id), payableBefore, 'releasing twice must not inflate the payable');

  // Payouts are scoped to the caller's own studio â€” an artist has no balance at all.
  const artistPayoutAttempt = await request('/payouts/balance', { headers: { authorization: `Bearer ${artistToken}` } });
  assert.equal(artistPayoutAttempt.response.status, 403, 'only a studio operator may read a payout balance');

  // There is no default studio: GET /api/studio, which answered with one studio named in
  // code, is retired (C30). Commercial terms are the studio's own business, so the public
  // list of studios publishes neither the fee nor the Connect account.
  const defaultStudio = await fetch(`${baseUrl}/studio`);
  assert.equal(defaultStudio.status, 404, 'no route answers with a default studio');
  const publicStudios = await request('/studio/options');
  assert.equal(publicStudios.response.status, 200);
  assert.ok(Array.isArray(publicStudios.body) && publicStudios.body.length > 0);
  for (const listed of publicStudios.body) {
    assert.equal(listed.platform_fee_bps, undefined, 'the public studio list must not publish commercial terms');
    assert.equal(listed.stripe_account_id, undefined, 'the public studio list must never publish a Connect account id');
  }

  const ownStudioView = await request('/studio/current', { headers: { authorization: `Bearer ${studioSignup.body.token}` } });
  assert.equal(ownStudioView.response.status, 200);
  assert.equal(ownStudioView.body.platform_fee_bps, registeredStudio.platform_fee_bps, 'a studio must see the rate it is charged');
  assert.equal(ownStudioView.body.stripe_account_id, undefined);

  const artistStudioView = await request('/studio/current', { headers: { authorization: `Bearer ${artistToken}` } });
  assert.equal(artistStudioView.body?.platform_fee_bps, undefined, 'an artist must not see a studio\'s commercial terms');

  // Identity comes from OIANO, not from a studio. An artist with no bookings
  // used to be placed at the default studio, which this test's studio is.
  const newcomer = await prisma.user.create({
    data: { email: `newcomer-${runId}@example.test`, role: 'ARTIST', artist: { create: { name: 'Newcomer Artist' } } },
  });
  const newcomerToken = jwt.sign({ sub: newcomer.id, role: newcomer.role, ver: 0 }, process.env.JWT_SECRET!);
  const newcomerStudio = await request('/studio/current', { headers: { authorization: `Bearer ${newcomerToken}` } });
  assert.equal(newcomerStudio.response.status, 200);
  assert.equal(newcomerStudio.body, null, 'an artist with no bookings belongs to no studio');

  // Registering a studio without naming it is a client error, not a half-created studio.
  const namelessStudio = await request('/auth/signup', {
    method: 'POST',
    body: JSON.stringify({
      email: `studio-nameless-${runId}@example.test`, password, role: 'STUDIO_ADMIN',
    }),
  });
  assert.equal(namelessStudio.response.status, 400);
  assert.equal(await prisma.user.count({ where: { email: `studio-nameless-${runId}@example.test` } }), 0,
    'a rejected studio registration must not leave a user behind');

  const artistUser = await prisma.user.findUniqueOrThrow({ where: { email } });
  const resetToken = issuePasswordResetToken(artistUser.id, artistUser.password_hash!);
  const reset = await request('/auth/reset-password', { method: 'POST', body: JSON.stringify({ token: resetToken, password: 'ReplacementPass123!' }) });
  assert.equal(reset.response.status, 200);
  const oldSession = await request('/auth/me', { headers: { authorization: `Bearer ${artistToken}` } });
  assert.equal(oldSession.response.status, 401, 'password reset must revoke the old access token');
});

function artistUserIdFromToken(token: string): string {
  const decoded = jwt.decode(token);
  assert.ok(decoded && typeof decoded === 'object' && typeof decoded.sub === 'string');
  return decoded.sub;
}
