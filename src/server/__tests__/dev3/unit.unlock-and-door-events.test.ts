import { cleanupTestDb } from '../dev2/setup-test-db.js';
import { after, afterEach, before, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import Fastify, { type FastifyInstance } from 'fastify';
import { db, resetDatabaseWithSeeds } from '../../db/connection.js';
import { signAuthToken } from '../../db/auth-helper.js';
import { handleDoorClosedEvent, handleDoorOpenedAck } from '../../ws/broker.js';
import { stopTtlWorker } from '../../workers/ttl-worker.js';
import { rentalsRoutes } from '../../routes/rentals.routes.js';
import { paymentsRoutes } from '../../routes/payments.routes.js';
import { unlockRoutes } from '../../routes/unlock.routes.js';
import { adminRoutes } from '../../routes/admin.routes.js';
import { createWsSpyClient, type WsSpyClient } from '../dev2/ws-test-spy.js';
import type { CreateRentalResponse } from '../../../shared/types.js';

/**
 * Testes do Dev 3 (Backend B): BE2-02 (eventos do Simulador), BE2-03 (destravar retirada),
 * BE2-04 (destravar devolução) e BE2-05 (painel admin).
 */
describe('Dev 3 — Destravamento IoT, eventos de porta e painel admin (BE2-02..05)', () => {
  let app: FastifyInstance;
  let spies: WsSpyClient[] = [];

  const lucas = signAuthToken({
    id: 'usr-student-01',
    name: 'Lucas Andrade',
    ra: '11202410457',
    email: 'lucas.andrade@aluno.ufabc.edu.br',
    role: 'STUDENT',
  });
  const beatriz = signAuthToken({
    id: 'usr-student-02',
    name: 'Beatriz Silva',
    ra: '11202308921',
    email: 'beatriz.silva@aluno.ufabc.edu.br',
    role: 'STUDENT',
  });

  before(async () => {
    app = Fastify({ logger: false });
    await app.register(rentalsRoutes);
    await app.register(paymentsRoutes);
    await app.register(unlockRoutes);
    await app.register(adminRoutes);
    await app.ready();
  });

  beforeEach(() => {
    stopTtlWorker();
    resetDatabaseWithSeeds();
  });

  afterEach(() => {
    for (const s of spies) s.close();
    spies = [];
  });

  after(async () => {
    stopTtlWorker();
    await app.close();
    cleanupTestDb(db);
  });

  const auth = (token: string) => ({ authorization: `Bearer ${token}` });

  async function reserveJaleco(): Promise<string> {
    const res = await app.inject({
      method: 'POST',
      url: '/api/rentals',
      headers: auth(lucas),
      payload: { doorId: 'door-b-02', planType: 'HOURLY', durationUnits: 2 },
    });
    assert.equal(res.statusCode, 201, res.body);
    return (res.json() as CreateRentalResponse).rental.id;
  }

  async function pay(rentalId: string): Promise<void> {
    const res = await app.inject({
      method: 'POST',
      url: '/api/payments/pix-mock-webhook',
      payload: { rentalId },
    });
    assert.equal(res.statusCode, 200, res.body);
  }

  const door = (id = 'door-b-02') =>
    db.prepare('SELECT status, lock_state, current_rental_id FROM doors WHERE id = ?').get(id) as {
      status: string;
      lock_state: string;
      current_rental_id: string | null;
    };
  const rental = (id: string) =>
    db.prepare('SELECT * FROM rentals WHERE id = ?').get(id) as Record<string, string | null>;
  const closeDoor = (doorId: string, doorNumber: number, rentalId?: string) =>
    handleDoorClosedEvent({ lockerId: 'locker-bloco-b', doorId, doorNumber, lockState: 'LOCKED', rentalId });

  // ------------------------------------------------------------------ BE2-03 / BE2-04

  it('RN03: nega destravar antes do pagamento PIX (403)', async () => {
    const rentalId = await reserveJaleco();
    const res = await app.inject({ method: 'POST', url: `/api/rentals/${rentalId}/unlock`, headers: auth(lucas) });
    assert.equal(res.statusCode, 403);
    assert.equal(res.json().error, 'UNLOCK_NOT_AUTHORIZED');
    assert.equal(door().lock_state, 'LOCKED');
  });

  it('RNF05: nega destravar locação de outro aluno (403) e exige login (401)', async () => {
    const rentalId = await reserveJaleco();
    await pay(rentalId);
    const other = await app.inject({ method: 'POST', url: `/api/rentals/${rentalId}/unlock`, headers: auth(beatriz) });
    assert.equal(other.statusCode, 403);
    const anonymous = await app.inject({ method: 'POST', url: `/api/rentals/${rentalId}/unlock` });
    assert.equal(anonymous.statusCode, 401);
    assert.equal(door().lock_state, 'LOCKED');
  });

  it('404 para locação inexistente', async () => {
    const res = await app.inject({ method: 'POST', url: '/api/rentals/rnt-nao-existe/unlock', headers: auth(lucas) });
    assert.equal(res.statusCode, 404);
  });

  it('Jornada completa: pagar -> destravar -> fechar (IN_USE) -> devolver -> fechar (COMPLETED + higienização)', async () => {
    const locker = createWsSpyClient({ clientType: 'LOCKER', lockerId: 'locker-bloco-b' });
    const phone = createWsSpyClient({ clientType: 'STUDENT', userId: 'usr-student-01' });
    spies.push(locker, phone);

    const rentalId = await reserveJaleco();
    await pay(rentalId);

    const unlock = await app.inject({ method: 'POST', url: `/api/rentals/${rentalId}/unlock`, headers: auth(lucas) });
    assert.equal(unlock.statusCode, 200, unlock.body);
    assert.equal(unlock.json().wsDispatched, true);
    assert.equal(door().lock_state, 'UNLOCKED');
    assert.ok(rental(rentalId).first_unlocked_at);
    const cmd = locker.getByEvent('DOOR_UNLOCK_COMMAND');
    assert.equal(cmd.length, 1);
    assert.equal(cmd[0].payload.actionContext, 'PICKUP');

    handleDoorOpenedAck({
      lockerId: 'locker-bloco-b',
      doorId: 'door-b-02',
      doorNumber: 2,
      rentalId,
      audioPlayed: true,
      renderLatencyMs: 37,
    });
    const ack = db
      .prepare(`SELECT details_json FROM door_events WHERE event_type = 'DOOR_OPENED_ACK'`)
      .get() as { details_json: string };
    assert.equal(JSON.parse(ack.details_json).renderLatencyMs, 37);

    assert.equal(closeDoor('door-b-02', 2, rentalId).kind, 'PICKUP_COMPLETE');
    const inUse = rental(rentalId);
    assert.equal(inUse.status, 'IN_USE');
    assert.equal(Date.parse(inUse.expected_return_at!) - Date.parse(inUse.picked_up_at!), 2 * 60 * 60_000);
    assert.deepEqual(door(), { status: 'OCCUPIED_RENTED', lock_state: 'LOCKED', current_rental_id: rentalId });
    assert.equal(phone.getByEvent('RENTAL_STATUS_UPDATED').at(-1)?.payload.status, 'IN_USE');

    const stranger = await app.inject({ method: 'POST', url: `/api/rentals/${rentalId}/return-unlock`, headers: auth(beatriz) });
    assert.equal(stranger.statusCode, 403);

    locker.clear();
    const ret = await app.inject({ method: 'POST', url: `/api/rentals/${rentalId}/return-unlock`, headers: auth(lucas) });
    assert.equal(ret.statusCode, 200, ret.body);
    assert.equal(ret.json().rentalStatus, 'AWAITING_RETURN_CLOSE');
    const retCmd = locker.getByEvent('DOOR_UNLOCK_COMMAND');
    assert.equal(retCmd[0].payload.actionContext, 'RETURN');
    assert.equal(retCmd[0].payload.doorId, 'door-b-02');

    assert.equal(closeDoor('door-b-02', 2, rentalId).kind, 'RETURN_COMPLETE');
    assert.equal(rental(rentalId).status, 'COMPLETED');
    assert.deepEqual(door(), { status: 'IN_PREPARATION', lock_state: 'LOCKED', current_rental_id: null });

    const again = await app.inject({ method: 'POST', url: `/api/rentals/${rentalId}/return-unlock`, headers: auth(lucas) });
    assert.equal(again.statusCode, 409);
  });

  // ------------------------------------------------------------------ BE2-02

  it('Fechar uma porta que não foi destravada não conclui a retirada', async () => {
    const rentalId = await reserveJaleco();
    await pay(rentalId);
    assert.equal(closeDoor('door-b-02', 2, rentalId).kind, 'IGNORED');
    assert.equal(rental(rentalId).status, 'PAID_READY_FOR_PICKUP');
  });

  it('Fechar porta sem locação ativa apenas tranca (ex.: Master Unlock)', () => {
    db.prepare(`UPDATE doors SET lock_state = 'UNLOCKED' WHERE id = 'door-b-01'`).run();
    assert.equal(closeDoor('door-b-01', 1).kind, 'LOCKED_ONLY');
    assert.deepEqual(door('door-b-01'), { status: 'AVAILABLE', lock_state: 'LOCKED', current_rental_id: null });
  });

  it('Armário fica online ao conectar e offline ao desconectar', () => {
    db.prepare(`UPDATE lockers SET is_online = 0 WHERE id = 'locker-bloco-a'`).run();
    const spy = createWsSpyClient({ clientType: 'LOCKER', lockerId: 'locker-bloco-a' });
    const online = () =>
      (db.prepare(`SELECT is_online FROM lockers WHERE id = 'locker-bloco-a'`).get() as { is_online: number }).is_online;
    assert.equal(online(), 1);
    spy.close();
    assert.equal(online(), 0);
  });

  // ------------------------------------------------------------------ BE2-05

  it('Admin: dashboard traz armários, portas com item/ocupante e eventos recentes', async () => {
    const rentalId = await reserveJaleco();
    await pay(rentalId);
    await app.inject({ method: 'POST', url: `/api/rentals/${rentalId}/unlock`, headers: auth(lucas) });

    const res = await app.inject({ method: 'GET', url: '/api/admin/dashboard' });
    assert.equal(res.statusCode, 200);
    const body = res.json();
    assert.ok(body.lockers.length >= 1);
    assert.ok(body.doors.length >= 1);
    const jaleco = body.doors.find((d: { id: string }) => d.id === 'door-b-02');
    assert.equal(jaleco.currentOccupantName, 'Lucas Andrade');
    assert.equal(jaleco.item.requiresPreparation, true);
    assert.equal(body.recentEvents[0].eventType, 'UNLOCK_PICKUP');
    assert.ok(body.recentEvents.length <= 30);
  });

  it('Admin: Master Unlock abre a porta no simulador e registra auditoria', async () => {
    const locker = createWsSpyClient({ clientType: 'LOCKER', lockerId: 'locker-bloco-b' });
    spies.push(locker);
    const res = await app.inject({ method: 'POST', url: '/api/admin/doors/door-b-01/master-unlock' });
    assert.equal(res.statusCode, 200, res.body);
    assert.equal(door('door-b-01').lock_state, 'UNLOCKED');
    const cmd = locker.getByEvent('DOOR_UNLOCK_COMMAND');
    assert.equal(cmd[0].payload.actionContext, 'MASTER_OVERRIDE');
    assert.equal(cmd[0].payload.playSoundEffect, true);
    const ev = db.prepare(`SELECT COUNT(*) AS n FROM door_events WHERE event_type = 'MASTER_UNLOCK'`).get() as { n: number };
    assert.equal(ev.n, 1);

    const missing = await app.inject({ method: 'POST', url: '/api/admin/doors/door-x/master-unlock' });
    assert.equal(missing.statusCode, 404);
  });

  it('Admin: libera porta após higienização e avisa o catálogo em tempo real', async () => {
    const student = createWsSpyClient({ clientType: 'STUDENT', userId: 'usr-student-02' });
    spies.push(student);
    db.prepare(`UPDATE doors SET status = 'IN_PREPARATION' WHERE id = 'door-b-02'`).run();

    const res = await app.inject({
      method: 'PATCH',
      url: '/api/admin/doors/door-b-02/status',
      payload: { status: 'AVAILABLE' },
    });
    assert.equal(res.statusCode, 200, res.body);
    assert.equal(res.json().door.status, 'AVAILABLE');
    assert.equal(door().status, 'AVAILABLE');
    assert.equal(student.getByEvent('CATALOG_STOCK_UPDATED').at(-1)?.payload.door.status, 'AVAILABLE');

    const invalid = await app.inject({
      method: 'PATCH',
      url: '/api/admin/doors/door-b-02/status',
      payload: { status: 'OCCUPIED_RENTED' },
    });
    assert.equal(invalid.statusCode, 400);
  });

  it('Admin: não muda status de porta com locação em andamento (409)', async () => {
    const rentalId = await reserveJaleco();
    await pay(rentalId);
    const res = await app.inject({
      method: 'PATCH',
      url: '/api/admin/doors/door-b-02/status',
      payload: { status: 'MAINTENANCE' },
    });
    assert.equal(res.statusCode, 409);
  });
});
