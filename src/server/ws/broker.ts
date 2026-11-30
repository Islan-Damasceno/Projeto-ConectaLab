import type { WebSocket } from 'ws';
import crypto from 'node:crypto';
import type {
  WsClientType,
  WsEnvelope,
  WsEventName,
  WsEventPayloadMap,
  CatalogStockUpdatedPayload,
  RentalStatusUpdatedPayload,
  DoorUnlockCommandPayload,
  DoorOpenedAckPayload,
  DoorClosedEventPayload,
  DoorStatus,
  PlanType,
  RentalStatus,
} from '../../shared/types.js';
import { db, insertDoorEvent, runImmediateTransaction } from '../db/connection.js';

/**
 * Representa um cliente conectado ao Broker WebSocket
 */
export interface ConnectedWsClient {
  id: string;
  socket: WebSocket;
  clientType: WsClientType;
  lockerId?: string;
  userId?: string;
  connectedAt: string;
}

export interface ClientTargetFilter {
  clientType?: WsClientType;
  lockerId?: string;
  userId?: string;
}

const clients = new Map<string, ConnectedWsClient>();

/**
 * Cria o envelope JSON padronizado do protocolo Real-Time ConectaLab (Seção 5 do ADT.md)
 */
export function createWsEnvelope<K extends WsEventName>(
  event: K,
  payload: WsEventPayloadMap[K],
  correlationId?: string,
): WsEnvelope<K> {
  return {
    event,
    timestamp: new Date().toISOString(),
    correlationId: correlationId ?? `evt-${crypto.randomUUID().slice(0, 8)}`,
    payload,
  };
}

/**
 * Envia um evento tipado para TODOS os clientes conectados (Broadcast).
 * Seguro para ser chamado pelo Dev 2 mesmo se nenhum cliente WS estiver conectado.
 */
export function broadcastEvent<K extends WsEventName>(
  event: K,
  payload: WsEventPayloadMap[K],
  correlationId?: string,
): number {
  const envelope = createWsEnvelope(event, payload, correlationId);
  const serialized = JSON.stringify(envelope);
  let sentCount = 0;

  for (const client of clients.values()) {
    if (client.socket.readyState === 1 /* OPEN */) {
      client.socket.send(serialized);
      sentCount++;
    }
  }

  console.log(`[WS Broadcast] Evento=${event} | Destinatários=${sentCount}`);
  return sentCount;
}

/**
 * Envia um evento tipado apenas para os clientes que correspondem ao filtro (LOCKER, STUDENT ou ADMIN).
 * Seguro (Null-Safe) para uso imediato pelo Dev 2 e Dev 3.
 */
export function sendToClient<K extends WsEventName>(
  target: ClientTargetFilter,
  event: K,
  payload: WsEventPayloadMap[K],
  correlationId?: string,
): number {
  const envelope = createWsEnvelope(event, payload, correlationId);
  const serialized = JSON.stringify(envelope);
  let sentCount = 0;

  for (const client of clients.values()) {
    if (client.socket.readyState !== 1 /* OPEN */) continue;

    const matchesType = !target.clientType || client.clientType === target.clientType;
    const matchesLocker = !target.lockerId || client.lockerId === target.lockerId;
    const matchesUser = !target.userId || client.userId === target.userId;

    if (matchesType && matchesLocker && matchesUser) {
      client.socket.send(serialized);
      sentCount++;
    }
  }

  console.log(
    `[WS Targeted] Evento=${event} | Filtro=${JSON.stringify(target)} | Entregues=${sentCount}`,
  );
  return sentCount;
}

/**
 * Helper de alto nível para o Dev 2 (Backend A):
 * Notifica todas as telas (/app, /locker, /admin) que o status de uma porta mudou.
 */
export function broadcastCatalogStockUpdated(payload: CatalogStockUpdatedPayload): void {
  broadcastEvent('CATALOG_STOCK_UPDATED', payload);
}

/**
 * Helper de alto nível para o Dev 2 (Backend A) e Dev 3 (Backend B):
 * Notifica o celular do aluno e o painel Admin sobre mudança no status da locação.
 */
export function sendRentalStatusUpdated(
  userId: string,
  payload: RentalStatusUpdatedPayload,
): void {
  sendToClient({ clientType: 'STUDENT', userId }, 'RENTAL_STATUS_UPDATED', payload);
  sendToClient({ clientType: 'ADMIN' }, 'RENTAL_STATUS_UPDATED', payload);
}

/**
 * Helper de alto nível para o Dev 3 (Backend B):
 * Dispara comando de destravamento em < 500ms para o Simulador do Armário no Projetor.
 */
export function sendDoorUnlockCommand(payload: DoorUnlockCommandPayload): number {
  const deliveredToLocker = sendToClient(
    { clientType: 'LOCKER', lockerId: payload.lockerId },
    'DOOR_UNLOCK_COMMAND',
    payload,
  );
  // Também envia para qualquer tela /locker aberta sem filtro de lockerId específico e para o Admin
  if (deliveredToLocker === 0) {
    return sendToClient({ clientType: 'LOCKER' }, 'DOOR_UNLOCK_COMMAND', payload);
  }
  return deliveredToLocker;
}

// ---------------------------------------------------------------------------
// BE2-02: Handlers dos eventos enviados pelo Simulador do Armário (/locker)
// ---------------------------------------------------------------------------

const HOUR_MS = 60 * 60_000;

/** Prazo de devolução a partir da retirada, na unidade do plano contratado. */
function computeExpectedReturnAt(pickedUpAtMs: number, planType: PlanType, units: number): string {
  const hours = planType === 'DAILY' ? units * 24 : units;
  return new Date(pickedUpAtMs + hours * HOUR_MS).toISOString();
}

/** Marca o armário como online/offline no SQLite (painel admin e catálogo). */
export function setLockerOnline(lockerId: string | undefined, online: boolean): void {
  if (!lockerId) return;
  try {
    db.prepare('UPDATE lockers SET is_online = ? WHERE id = ?').run(online ? 1 : 0, lockerId);
  } catch (err) {
    console.error('[WS Locker] Falha ao atualizar is_online:', err);
  }
}

/** RF12: telemetria da abertura (latência de renderização + som) registrada em door_events. */
export function handleDoorOpenedAck(payload: DoorOpenedAckPayload): void {
  if (!payload?.doorId) return;
  const door = db.prepare('SELECT id, current_rental_id FROM doors WHERE id = ?').get(payload.doorId) as
    | { id: string; current_rental_id: string | null }
    | undefined;
  if (!door) {
    console.warn(`[WS ACK] Porta desconhecida: ${payload.doorId}`);
    return;
  }
  insertDoorEvent({
    doorId: door.id,
    rentalId: payload.rentalId ?? door.current_rental_id,
    eventType: 'DOOR_OPENED_ACK',
    details: {
      renderLatencyMs: payload.renderLatencyMs,
      audioPlayed: payload.audioPlayed,
      doorNumber: payload.doorNumber,
    },
  });
}

interface DoorClosedRow {
  door_id: string;
  lock_state: 'LOCKED' | 'UNLOCKED';
  locker_id: string;
  door_number: number;
  current_rental_id: string | null;
  requires_preparation: number | null;
  rental_id: string | null;
  rental_status: RentalStatus | null;
  user_id: string | null;
  user_name: string | null;
  plan_type: PlanType | null;
  duration_units: number | null;
  paid_at: string | null;
  first_unlocked_at: string | null;
}

export type DoorClosedOutcome =
  | { kind: 'IGNORED'; reason: string }
  | { kind: 'LOCKED_ONLY'; doorId: string }
  | { kind: 'PICKUP_COMPLETE'; rentalId: string; expectedReturnAt: string }
  | { kind: 'RETURN_COMPLETE'; rentalId: string; doorStatus: DoorStatus };

/**
 * RF13 / RF07 / RF08 / RF17: fechamento físico da porta (sensor magnético simulado).
 * - Retirada (PAID_READY_FOR_PICKUP) -> locação IN_USE, porta OCCUPIED_RENTED, inicia o prazo.
 * - Devolução (AWAITING_RETURN_CLOSE) -> locação COMPLETED, porta IN_PREPARATION ou AVAILABLE.
 * - Sem locação (ex.: Master Unlock) -> apenas tranca a porta.
 * Só conta se a porta estava destravada (evita concluir a retirada sem abrir).
 */
export function handleDoorClosedEvent(payload: DoorClosedEventPayload): DoorClosedOutcome {
  if (!payload?.doorId) return { kind: 'IGNORED', reason: 'MISSING_DOOR_ID' };

  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();

  const outcome = runImmediateTransaction((): DoorClosedOutcome & { row?: DoorClosedRow } => {
    const row = db
      .prepare(
        `SELECT d.id AS door_id, d.lock_state, d.locker_id, d.door_number, d.current_rental_id,
                i.requires_preparation,
                r.id AS rental_id, r.status AS rental_status, r.user_id, u.name AS user_name,
                r.plan_type, r.duration_units, r.paid_at, r.first_unlocked_at
           FROM doors d
           LEFT JOIN items i ON i.id = d.item_id
           LEFT JOIN rentals r ON r.id = d.current_rental_id
           LEFT JOIN users u ON u.id = r.user_id
          WHERE d.id = ?`,
      )
      .get(payload.doorId) as DoorClosedRow | undefined;

    if (!row) return { kind: 'IGNORED', reason: 'DOOR_NOT_FOUND' };
    if (row.lock_state !== 'UNLOCKED') return { kind: 'IGNORED', reason: 'DOOR_ALREADY_LOCKED' };

    if (row.rental_id && row.rental_status === 'PAID_READY_FOR_PICKUP') {
      const expectedReturnAt = computeExpectedReturnAt(
        nowMs,
        row.plan_type ?? 'HOURLY',
        row.duration_units ?? 1,
      );
      db.prepare(
        `UPDATE rentals SET status = 'IN_USE', picked_up_at = ?, expected_return_at = ? WHERE id = ?`,
      ).run(nowIso, expectedReturnAt, row.rental_id);
      db.prepare(
        `UPDATE doors SET lock_state = 'LOCKED', status = 'OCCUPIED_RENTED', updated_at = ? WHERE id = ?`,
      ).run(nowIso, row.door_id);
      insertDoorEvent({
        doorId: row.door_id,
        rentalId: row.rental_id,
        userId: row.user_id,
        eventType: 'DOOR_CLOSED_PICKUP_COMPLETE',
        createdAt: nowIso,
      });
      return { kind: 'PICKUP_COMPLETE', rentalId: row.rental_id, expectedReturnAt, row };
    }

    if (row.rental_id && row.rental_status === 'AWAITING_RETURN_CLOSE') {
      const doorStatus: DoorStatus = row.requires_preparation ? 'IN_PREPARATION' : 'AVAILABLE';
      db.prepare(`UPDATE rentals SET status = 'COMPLETED', returned_at = ? WHERE id = ?`).run(
        nowIso,
        row.rental_id,
      );
      db.prepare(
        `UPDATE doors SET lock_state = 'LOCKED', status = ?, current_rental_id = NULL, updated_at = ? WHERE id = ?`,
      ).run(doorStatus, nowIso, row.door_id);
      insertDoorEvent({
        doorId: row.door_id,
        rentalId: row.rental_id,
        userId: row.user_id,
        eventType: 'DOOR_CLOSED_RETURN_COMPLETE',
        details: { doorStatus },
        createdAt: nowIso,
      });
      return { kind: 'RETURN_COMPLETE', rentalId: row.rental_id, doorStatus, row };
    }

    // Fechamento sem transição de contrato (Master Unlock, reabertura na vistoria etc.)
    db.prepare(`UPDATE doors SET lock_state = 'LOCKED', updated_at = ? WHERE id = ?`).run(
      nowIso,
      row.door_id,
    );
    insertDoorEvent({
      doorId: row.door_id,
      rentalId: row.rental_id,
      eventType: 'STATUS_CHANGE',
      details: { lockState: 'LOCKED', source: 'DOOR_CLOSED_EVENT' },
      createdAt: nowIso,
    });
    return { kind: 'LOCKED_ONLY', doorId: row.door_id, row };
  });

  // Notificações em tempo real somente após o COMMIT
  if (outcome.kind === 'IGNORED' || !outcome.row) return outcome;
  const row = outcome.row;
  const door = db
    .prepare('SELECT status, lock_state, current_rental_id FROM doors WHERE id = ?')
    .get(row.door_id) as { status: DoorStatus; lock_state: 'LOCKED' | 'UNLOCKED'; current_rental_id: string | null };

  const expectedReturnAt = outcome.kind === 'PICKUP_COMPLETE' ? outcome.expectedReturnAt : null;

  broadcastCatalogStockUpdated({
    lockerId: row.locker_id,
    door: {
      id: row.door_id,
      doorNumber: row.door_number,
      status: door.status,
      lockState: door.lock_state,
      currentRentalId: door.current_rental_id,
      currentOccupantName: outcome.kind === 'PICKUP_COMPLETE' ? row.user_name : null,
      expectedReturnAt,
    },
  });

  if ((outcome.kind === 'PICKUP_COMPLETE' || outcome.kind === 'RETURN_COMPLETE') && row.user_id) {
    sendRentalStatusUpdated(row.user_id, {
      rentalId: outcome.rentalId,
      status: outcome.kind === 'PICKUP_COMPLETE' ? 'IN_USE' : 'COMPLETED',
      doorId: row.door_id,
      doorNumber: row.door_number,
      doorStatus: door.status,
      lockState: door.lock_state,
      paidAt: row.paid_at,
      pickedUpAt: outcome.kind === 'PICKUP_COMPLETE' ? nowIso : undefined,
      expectedReturnAt: expectedReturnAt ?? undefined,
      returnedAt: outcome.kind === 'RETURN_COMPLETE' ? nowIso : undefined,
      inspectionWindowEndsAt: row.first_unlocked_at
        ? new Date(Date.parse(row.first_unlocked_at) + 120_000).toISOString()
        : null,
    });
  }

  const { row: _omit, ...publicOutcome } = outcome;
  void _omit;
  return publicOutcome as DoorClosedOutcome;
}

/**
 * Registra uma nova conexão WebSocket recebida em GET /ws
 * Armários (LOCKER) ficam online enquanto conectados; mensagens do Simulador são
 * roteadas para os handlers BE2-02 acima.
 */
export function registerWsConnection(
  socket: WebSocket,
  query: { clientType?: string; lockerId?: string; userId?: string },
): void {
  const clientId = crypto.randomUUID();
  const clientType = (query.clientType as WsClientType) || 'STUDENT';

  const client: ConnectedWsClient = {
    id: clientId,
    socket,
    clientType,
    lockerId: query.lockerId,
    userId: query.userId,
    connectedAt: new Date().toISOString(),
  };

  clients.set(clientId, client);
  console.log(
    `[WS Connect] Cliente=${clientId} | Tipo=${clientType} | Locker=${query.lockerId ?? '-'} | User=${query.userId ?? '-'}`,
  );

  if (clientType === 'LOCKER') {
    setLockerOnline(query.lockerId ?? 'locker-bloco-b', true);
    const handshake = createWsEnvelope('LOCKER_CONNECTED', {
      lockerId: query.lockerId ?? 'locker-bloco-b',
      lockerCode: query.lockerId === 'locker-bloco-a' ? 'BLOCO-A-01' : 'BLOCO-B-01',
      status: 'ONLINE',
      doorsCount: 4,
    });
    socket.send(JSON.stringify(handshake));
  }

  socket.on('message', (rawBuffer) => {
    try {
      const message = JSON.parse(rawBuffer.toString()) as WsEnvelope;
      console.log(`[WS Incoming] Evento=${message.event}`, message.payload);
      switch (message.event) {
        case 'DOOR_OPENED_ACK':
          handleDoorOpenedAck(message.payload as DoorOpenedAckPayload);
          break;
        case 'DOOR_CLOSED_EVENT':
          handleDoorClosedEvent(message.payload as DoorClosedEventPayload);
          break;
        default:
          // Demais eventos são apenas Server -> Cliente
          break;
      }
    } catch (err) {
      console.error('[WS Error] Falha ao processar mensagem JSON:', err);
    }
  });

  socket.on('close', () => {
    clients.delete(clientId);
    if (clientType === 'LOCKER') {
      const lockerId = query.lockerId ?? 'locker-bloco-b';
      const stillConnected = [...clients.values()].some(
        (c) => c.clientType === 'LOCKER' && (c.lockerId ?? 'locker-bloco-b') === lockerId,
      );
      if (!stillConnected) setLockerOnline(lockerId, false);
    }
    console.log(`[WS Disconnect] Cliente=${clientId} (${clientType}) desconectado.`);
  });
}
