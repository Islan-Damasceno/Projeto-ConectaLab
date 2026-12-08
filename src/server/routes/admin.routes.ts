import type { FastifyInstance } from 'fastify';
import type {
  AdminDashboardSummaryResponse,
  AdminMasterUnlockResponse,
  AdminUpdateDoorStatusRequest,
  AdminUpdateDoorStatusResponse,
  ApiErrorResponse,
  CatalogItem,
  DoorEventLog,
  DoorEventType,
  DoorStatus,
  DoorWithItem,
  ItemCategory,
  LockState,
  Locker,
  UserRole,
} from '../../shared/types.js';
import { db, insertDoorEvent, resetDatabaseWithSeeds } from '../db/connection.js';
import { resolveAuthenticatedUser } from '../db/auth-helper.js';
import { expireOverdueReservations } from '../workers/ttl-worker.js';
import { sendDoorUnlockCommand, broadcastCatalogStockUpdated } from '../ws/broker.js';

/**
 * Rotas Administrativas, Estoque, Higienização/Recarga e Master Unlock (RF14, RF15, RF16, RF17)
 * Responsável Exclusivo: Dev 3 (Backend B) — Card BE2-05
 *
 * Observação: o painel /admin roda no PC do apresentador e a SPEC não define login de admin;
 * as rotas seguem abertas como no scaffold. Se houver token, ele identifica quem acionou.
 */

/** Operador padrão (seed) usado quando o painel não envia token. */
const DEFAULT_ADMIN = { userId: 'usr-admin-01', userName: 'Mariana Costa (Admin)', role: 'ADMIN' as UserRole };

/** Status que o admin pode aplicar manualmente (RF14, RF15, RF17). */
const ADMIN_SETTABLE_STATUSES: readonly DoorStatus[] = ['AVAILABLE', 'MAINTENANCE', 'IN_PREPARATION'];

interface AdminDoorRow {
  id: string;
  locker_id: string;
  door_number: number;
  status: DoorStatus;
  lock_state: LockState;
  current_rental_id: string | null;
  updated_at: string;
  item_id: string | null;
  item_sku: string | null;
  item_name: string | null;
  item_category: ItemCategory | null;
  item_description: string | null;
  hourly_price_cents: number | null;
  daily_price_cents: number | null;
  requires_preparation: number | null;
  image_url: string | null;
  expected_return_at: string | null;
  occupant_name: string | null;
  occupant_ra: string | null;
}

const DOOR_SELECT = `
  SELECT d.id, d.locker_id, d.door_number, d.status, d.lock_state, d.current_rental_id, d.updated_at,
         i.id AS item_id, i.sku AS item_sku, i.name AS item_name, i.category AS item_category,
         i.description AS item_description, i.hourly_price_cents, i.daily_price_cents,
         i.requires_preparation, i.image_url,
         r.expected_return_at, u.name AS occupant_name, u.ra AS occupant_ra
    FROM doors d
    LEFT JOIN items i ON i.id = d.item_id
    LEFT JOIN rentals r ON r.id = d.current_rental_id
    LEFT JOIN users u ON u.id = r.user_id`;

function mapDoor(row: AdminDoorRow): DoorWithItem {
  const item: CatalogItem | null = row.item_id
    ? {
        id: row.item_id,
        sku: row.item_sku!,
        name: row.item_name!,
        category: row.item_category!,
        description: row.item_description!,
        hourlyPriceCents: Number(row.hourly_price_cents),
        dailyPriceCents: Number(row.daily_price_cents),
        requiresPreparation: Boolean(row.requires_preparation),
        imageUrl: row.image_url ?? null,
      }
    : null;
  return {
    id: row.id,
    lockerId: row.locker_id,
    doorNumber: Number(row.door_number),
    status: row.status,
    lockState: row.lock_state,
    currentRentalId: row.current_rental_id ?? null,
    currentOccupantName: row.current_rental_id ? (row.occupant_name ?? null) : null,
    currentOccupantRa: row.current_rental_id ? (row.occupant_ra ?? null) : null,
    expectedReturnAt: row.current_rental_id ? (row.expected_return_at ?? null) : null,
    updatedAt: row.updated_at,
    item,
  };
}

function loadDoor(doorId: string): DoorWithItem | null {
  const row = db.prepare(`${DOOR_SELECT} WHERE d.id = ?`).get(doorId) as AdminDoorRow | undefined;
  return row ? mapDoor(row) : null;
}

function resolveOperator(request: Parameters<typeof resolveAuthenticatedUser>[0]) {
  if (!request.headers.authorization) return DEFAULT_ADMIN;
  const auth = resolveAuthenticatedUser(request);
  return auth.ok ? { userId: auth.user.id, userName: auth.user.name, role: auth.user.role } : DEFAULT_ADMIN;
}

const pad = (n: number) => String(n).padStart(2, '0');

export async function adminRoutes(app: FastifyInstance): Promise<void> {
  /**
   * GET /api/admin/dashboard — Visão Geral de Portas, Estoque e Logs de Auditoria (RF14)
   */
  app.get<{
    Reply: AdminDashboardSummaryResponse;
  }>('/api/admin/dashboard', async (_request, reply) => {
    const lockerRows = db
      .prepare(
        `SELECT l.id, l.code, l.name, l.building_location, l.is_online,
                COUNT(d.id) AS total_doors_count,
                COALESCE(SUM(CASE WHEN d.status = 'AVAILABLE' THEN 1 ELSE 0 END), 0) AS available_doors_count
           FROM lockers l
           LEFT JOIN doors d ON d.locker_id = l.id
          GROUP BY l.id
          ORDER BY l.rowid ASC`,
      )
      .all() as Array<{
      id: string;
      code: string;
      name: string;
      building_location: string;
      is_online: number;
      total_doors_count: number;
      available_doors_count: number;
    }>;

    const lockers: Locker[] = lockerRows.map((l) => ({
      id: l.id,
      code: l.code,
      name: l.name,
      buildingLocation: l.building_location,
      isOnline: Boolean(l.is_online),
      totalDoorsCount: Number(l.total_doors_count),
      availableDoorsCount: Number(l.available_doors_count),
    }));

    const doors = (
      db.prepare(`${DOOR_SELECT} ORDER BY d.locker_id ASC, d.door_number ASC`).all() as AdminDoorRow[]
    ).map(mapDoor);

    const recentEvents: DoorEventLog[] = (
      db
        .prepare(
          `SELECT e.id, e.door_id, d.door_number, l.code AS locker_code, e.rental_id, e.user_id,
                  u.name AS user_name, e.event_type, e.details_json, e.created_at
             FROM door_events e
             JOIN doors d ON d.id = e.door_id
             JOIN lockers l ON l.id = d.locker_id
             LEFT JOIN users u ON u.id = e.user_id
            ORDER BY e.created_at DESC, e.id DESC
            LIMIT 30`,
        )
        .all() as Array<{
        id: number;
        door_id: string;
        door_number: number;
        locker_code: string;
        rental_id: string | null;
        user_id: string | null;
        user_name: string | null;
        event_type: DoorEventType;
        details_json: string | null;
        created_at: string;
      }>
    ).map((e) => ({
      id: e.id,
      doorId: e.door_id,
      doorNumber: e.door_number,
      lockerCode: e.locker_code,
      rentalId: e.rental_id,
      userId: e.user_id,
      userName: e.user_name,
      eventType: e.event_type,
      detailsJson: e.details_json,
      createdAt: e.created_at,
    }));

    return reply.status(200).send({ lockers, doors, recentEvents });
  });

  /**
   * POST /api/admin/doors/:doorId/master-unlock — Abertura Master de Contingência (RF15)
   */
  app.post<{
    Params: { doorId: string };
    Reply: AdminMasterUnlockResponse | ApiErrorResponse;
  }>('/api/admin/doors/:doorId/master-unlock', async (request, reply) => {
    const operator = resolveOperator(request);
    const door = db
      .prepare(
        `SELECT d.id, d.locker_id, d.door_number, d.current_rental_id, i.name AS item_name
           FROM doors d LEFT JOIN items i ON i.id = d.item_id
          WHERE d.id = ?`,
      )
      .get(request.params.doorId) as
      | {
          id: string;
          locker_id: string;
          door_number: number;
          current_rental_id: string | null;
          item_name: string | null;
        }
      | undefined;
    if (!door) {
      return reply.status(404).send({ error: 'DOOR_NOT_FOUND', message: 'Porta não encontrada.' });
    }

    const nowIso = new Date().toISOString();
    db.prepare(`UPDATE doors SET lock_state = 'UNLOCKED', updated_at = ? WHERE id = ?`).run(nowIso, door.id);
    insertDoorEvent({
      doorId: door.id,
      rentalId: door.current_rental_id,
      userId: operator.userId,
      eventType: 'MASTER_UNLOCK',
      details: { operator: operator.userName },
      createdAt: nowIso,
    });

    sendDoorUnlockCommand({
      lockerId: door.locker_id,
      doorId: door.id,
      doorNumber: door.door_number,
      lockState: 'UNLOCKED',
      actionContext: 'MASTER_OVERRIDE',
      rentalId: door.current_rental_id,
      itemName: door.item_name ?? 'Porta vazia',
      triggeredBy: operator,
      playSoundEffect: true,
    });

    const updated = loadDoor(door.id);
    if (updated) broadcastCatalogStockUpdated({ lockerId: door.locker_id, door: updated });

    return reply.status(200).send({
      success: true,
      doorId: door.id,
      doorNumber: door.door_number,
      lockerId: door.locker_id,
      lockState: 'UNLOCKED',
      message: `Master Unlock: porta #${pad(door.door_number)} destravada pelo administrador.`,
    });
  });

  /**
   * PATCH /api/admin/doors/:doorId/status — Liberação Pós-Higienização/Recarga ou Manutenção (RF14, RF15, RF17)
   */
  app.patch<{
    Params: { doorId: string };
    Body: AdminUpdateDoorStatusRequest;
    Reply: AdminUpdateDoorStatusResponse | ApiErrorResponse;
  }>('/api/admin/doors/:doorId/status', async (request, reply) => {
    const operator = resolveOperator(request);
    const newStatus = request.body?.status;
    if (!newStatus || !ADMIN_SETTABLE_STATUSES.includes(newStatus)) {
      return reply.status(400).send({
        error: 'INVALID_STATUS',
        message: `Status inválido. Use um destes: ${ADMIN_SETTABLE_STATUSES.join(', ')}.`,
      });
    }

    const current = db
      .prepare('SELECT id, locker_id, status, current_rental_id FROM doors WHERE id = ?')
      .get(request.params.doorId) as
      | { id: string; locker_id: string; status: DoorStatus; current_rental_id: string | null }
      | undefined;
    if (!current) {
      return reply.status(404).send({ error: 'DOOR_NOT_FOUND', message: 'Porta não encontrada.' });
    }
    if (current.current_rental_id) {
      return reply.status(409).send({
        error: 'DOOR_HAS_ACTIVE_RENTAL',
        message: 'A porta tem uma locação em andamento e não pode mudar de status agora.',
      });
    }

    const nowIso = new Date().toISOString();
    db.prepare('UPDATE doors SET status = ?, updated_at = ? WHERE id = ?').run(newStatus, nowIso, current.id);
    insertDoorEvent({
      doorId: current.id,
      userId: operator.userId,
      eventType: 'STATUS_CHANGE',
      details: { from: current.status, to: newStatus, operator: operator.userName },
      createdAt: nowIso,
    });

    const door = loadDoor(current.id)!;
    broadcastCatalogStockUpdated({ lockerId: current.locker_id, door });

    const label: Record<string, string> = {
      AVAILABLE: 'liberada para locação',
      MAINTENANCE: 'colocada em manutenção',
      IN_PREPARATION: 'enviada para higienização/recarga',
    };
    return reply.status(200).send({
      success: true,
      door,
      message: `Porta #${pad(door.doorNumber)} ${label[newStatus]}.`,
    });
  });

  /**
   * POST /api/admin/maintenance/expire-ttl — Acionamento Manual de Expiração de Reserva (RF16)
   */
  app.post('/api/admin/maintenance/expire-ttl', async (_request, reply) => {
    const expiredCount = expireOverdueReservations();
    return reply.status(200).send({
      success: true,
      expiredCount,
      message: `${expiredCount} reserva(s) vencida(s) expirada(s) com sucesso.`,
    });
  });

  /**
   * POST /api/admin/demo/reset — Reset Rápido do Banco para Apresentação Ao Vivo
   */
  app.post('/api/admin/demo/reset', async (_request, reply) => {
    resetDatabaseWithSeeds();

    // Avisa todas as telas (celulares, simulador e admin) para recarregarem as portas na hora:
    // depois do reset nenhuma porta aparece mais como alugada.
    const doorRows = db.prepare('SELECT id, locker_id FROM doors').all() as { id: string; locker_id: string }[];
    for (const row of doorRows) {
      const door = loadDoor(row.id);
      if (door) broadcastCatalogStockUpdated({ lockerId: row.locker_id, door });
    }

    return reply.status(200).send({
      success: true,
      message: 'Banco de dados restaurado para o estado inicial da demonstração.',
    });
  });
}
