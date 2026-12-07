import type { FastifyInstance, FastifyReply } from 'fastify';
import type {
  UnlockRentalResponse,
  ReturnUnlockRentalResponse,
  ApiErrorResponse,
  DoorStatus,
  PlanType,
  RentalStatus,
  User,
} from '../../shared/types.js';
import { db, insertDoorEvent, runImmediateTransaction } from '../db/connection.js';
import { requireAuthenticatedUser } from '../db/auth-helper.js';
import {
  sendDoorUnlockCommand,
  broadcastCatalogStockUpdated,
  sendRentalStatusUpdated,
} from '../ws/broker.js';

/**
 * Rotas de Acionamento Físico IoT: Destravamento para Retirada e Devolução (RF06, RF08, RN03, RN04, RNF01, RNF05)
 * Responsável Exclusivo: Dev 3 (Backend B) — Cards BE2-03 e BE2-04
 */

const INSPECTION_WINDOW_MS = 120_000; // 2 minutos (RF10)

interface UnlockRentalRow {
  rental_id: string;
  user_id: string;
  status: RentalStatus;
  plan_type: PlanType;
  paid_at: string | null;
  first_unlocked_at: string | null;
  picked_up_at: string | null;
  expected_return_at: string | null;
  locker_id: string;
  door_id: string;
  door_number: number;
  door_status: DoorStatus;
  item_name: string;
}

function loadRental(rentalId: string): UnlockRentalRow | undefined {
  return db
    .prepare(
      `SELECT r.id AS rental_id, r.user_id, r.status, r.plan_type, r.paid_at,
              r.first_unlocked_at, r.picked_up_at, r.expected_return_at,
              r.locker_id, d.id AS door_id, d.door_number, d.status AS door_status,
              i.name AS item_name
         FROM rentals r
         JOIN doors d ON d.id = r.door_id
         JOIN items i ON i.id = r.item_id
        WHERE r.id = ?`,
    )
    .get(rentalId) as UnlockRentalRow | undefined;
}

function sendError(
  reply: FastifyReply,
  statusCode: number,
  error: string,
  message: string,
): FastifyReply {
  return reply.status(statusCode).send({ error, message } satisfies ApiErrorResponse);
}

const pad = (n: number) => String(n).padStart(2, '0');

function dispatchUnlock(
  row: UnlockRentalRow,
  user: User,
  actionContext: 'PICKUP' | 'RETURN',
): boolean {
  const delivered = sendDoorUnlockCommand({
    lockerId: row.locker_id,
    doorId: row.door_id,
    doorNumber: row.door_number,
    lockState: 'UNLOCKED',
    actionContext,
    rentalId: row.rental_id,
    itemName: row.item_name,
    triggeredBy: { userId: user.id, userName: user.name, role: user.role },
    playSoundEffect: true,
  });
  return delivered > 0;
}

export async function unlockRoutes(app: FastifyInstance): Promise<void> {
  /**
   * POST /api/rentals/:rentalId/unlock — Comando Remoto de Retirada (RF06, RN03, RNF01, RNF05)
   * - Só o titular, autenticado por Bearer token.
   * - Só após PIX confirmado (PAID_READY_FOR_PICKUP), ou reabertura em IN_USE dentro da janela de vistoria.
   */
  app.post<{
    Params: { rentalId: string };
    Reply: UnlockRentalResponse | ApiErrorResponse;
  }>('/api/rentals/:rentalId/unlock', async (request, reply) => {
    const user = requireAuthenticatedUser(request, reply);
    if (!user) return reply;

    const rentalId = request.params.rentalId;
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();

    const result = runImmediateTransaction(() => {
      const row = loadRental(rentalId);
      if (!row) return { error: 404 as const };
      if (row.user_id !== user.id) return { error: 403 as const };

      const reopeningWithinInspection =
        row.status === 'IN_USE' &&
        row.first_unlocked_at !== null &&
        nowMs - Date.parse(row.first_unlocked_at) <= INSPECTION_WINDOW_MS;

      if (row.status !== 'PAID_READY_FOR_PICKUP' && !reopeningWithinInspection) {
        return { error: 403 as const };
      }

      db.prepare(`UPDATE doors SET lock_state = 'UNLOCKED', updated_at = ? WHERE id = ?`).run(
        nowIso,
        row.door_id,
      );
      db.prepare(
        `UPDATE rentals SET first_unlocked_at = COALESCE(first_unlocked_at, ?) WHERE id = ?`,
      ).run(nowIso, row.rental_id);
      insertDoorEvent({
        doorId: row.door_id,
        rentalId: row.rental_id,
        userId: user.id,
        eventType: 'UNLOCK_PICKUP',
        details: { reopen: reopeningWithinInspection },
        createdAt: nowIso,
      });
      return { row: { ...row, first_unlocked_at: row.first_unlocked_at ?? nowIso } };
    });

    if ('error' in result) {
      if (result.error === 404) {
        return sendError(reply, 404, 'RENTAL_NOT_FOUND', 'Locação não encontrada.');
      }
      return sendError(
        reply,
        403,
        'UNLOCK_NOT_AUTHORIZED',
        'O destravamento só é permitido para o titular após a confirmação do pagamento PIX.',
      );
    }

    const row = result.row;
    const wsDispatched = dispatchUnlock(row, user, 'PICKUP');
    const inspectionWindowEndsAt = new Date(
      Date.parse(row.first_unlocked_at) + INSPECTION_WINDOW_MS,
    ).toISOString();

    sendRentalStatusUpdated(user.id, {
      rentalId: row.rental_id,
      status: row.status,
      doorId: row.door_id,
      doorNumber: row.door_number,
      doorStatus: row.door_status,
      lockState: 'UNLOCKED',
      paidAt: row.paid_at,
      pickedUpAt: row.picked_up_at,
      expectedReturnAt: row.expected_return_at,
      inspectionWindowEndsAt,
    });

    return reply.status(200).send({
      success: true,
      rentalId: row.rental_id,
      doorId: row.door_id,
      doorNumber: row.door_number,
      lockState: 'UNLOCKED',
      wsDispatched,
      inspectionWindowEndsAt,
      message: `Comando enviado! Porta #${pad(row.door_number)} destravada. Retire seu objeto e feche a porta.`,
    });
  });

  /**
   * POST /api/rentals/:rentalId/return-unlock — Devolução na Porta de Origem (RF08, RN04)
   * - Só o titular, com locação IN_USE.
   * - Abre exclusivamente a porta de origem; o contrato termina no DOOR_CLOSED_EVENT (broker.ts).
   */
  app.post<{
    Params: { rentalId: string };
    Reply: ReturnUnlockRentalResponse | ApiErrorResponse;
  }>('/api/rentals/:rentalId/return-unlock', async (request, reply) => {
    const user = requireAuthenticatedUser(request, reply);
    if (!user) return reply;

    const rentalId = request.params.rentalId;
    const nowIso = new Date().toISOString();

    const result = runImmediateTransaction(() => {
      const row = loadRental(rentalId);
      if (!row) return { error: 404 as const };
      if (row.user_id !== user.id) return { error: 403 as const };
      if (row.status !== 'IN_USE') return { error: 409 as const, status: row.status };

      db.prepare(`UPDATE rentals SET status = 'AWAITING_RETURN_CLOSE' WHERE id = ?`).run(
        row.rental_id,
      );
      db.prepare(`UPDATE doors SET lock_state = 'UNLOCKED', updated_at = ? WHERE id = ?`).run(
        nowIso,
        row.door_id,
      );
      insertDoorEvent({
        doorId: row.door_id,
        rentalId: row.rental_id,
        userId: user.id,
        eventType: 'UNLOCK_RETURN',
        createdAt: nowIso,
      });
      return { row };
    });

    if ('error' in result) {
      if (result.error === 404) {
        return sendError(reply, 404, 'RENTAL_NOT_FOUND', 'Locação não encontrada.');
      }
      if (result.error === 403) {
        return sendError(
          reply,
          403,
          'UNLOCK_NOT_AUTHORIZED',
          'Somente o titular da locação pode destravar a porta para devolução.',
        );
      }
      return sendError(
        reply,
        409,
        'INVALID_RENTAL_STATE',
        `A devolução só pode ser iniciada com a locação em uso (status atual: ${result.status}).`,
      );
    }

    const row = result.row;
    dispatchUnlock(row, user, 'RETURN');

    sendRentalStatusUpdated(user.id, {
      rentalId: row.rental_id,
      status: 'AWAITING_RETURN_CLOSE',
      doorId: row.door_id,
      doorNumber: row.door_number,
      doorStatus: row.door_status,
      lockState: 'UNLOCKED',
      paidAt: row.paid_at,
      pickedUpAt: row.picked_up_at,
      expectedReturnAt: row.expected_return_at,
    });
    broadcastCatalogStockUpdated({
      lockerId: row.locker_id,
      door: {
        id: row.door_id,
        doorNumber: row.door_number,
        status: row.door_status,
        lockState: 'UNLOCKED',
        currentRentalId: row.rental_id,
        expectedReturnAt: row.expected_return_at,
      },
    });

    return reply.status(200).send({
      success: true,
      rentalId: row.rental_id,
      rentalStatus: 'AWAITING_RETURN_CLOSE',
      doorId: row.door_id,
      doorNumber: row.door_number,
      lockState: 'UNLOCKED',
      message: `Porta #${pad(row.door_number)} destravada para devolução! Coloque o objeto no armário e feche a porta.`,
    });
  });
}
