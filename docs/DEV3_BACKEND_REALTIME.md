# Dev 3 — Backend B (Servidor, Tempo Real e Armário IoT)

Responsável: Kaique Falcão Lopes · Branch: `feat/be2-realtime-iot`

## Status dos cards

| Card | O que faz | Status |
| :--- | :--- | :---: |
| BE2-01 | Servidor único na porta 3000 + `GET /api/health` + aceita POST sem corpo | ✅ |
| BE2-02 | Broker WebSocket: `DOOR_OPENED_ACK`, `DOOR_CLOSED_EVENT`, armário online/offline | ✅ |
| BE2-03 | `POST /api/rentals/:id/unlock` (destravar para retirada) | ✅ |
| BE2-04 | `POST /api/rentals/:id/return-unlock` (destravar para devolução) | ✅ |
| BE2-05 | Painel admin: dashboard, master unlock, liberar porta, expirar reservas, reset | ✅ |

## Fluxo do armário

```
PIX pago (Dev 2) ──► POST /unlock ──► DOOR_UNLOCK_COMMAND ──► Simulador abre a porta (verde + som)
                                                                     │
                                         DOOR_OPENED_ACK ◄───────────┤ (telemetria de latência)
                                                                     │
Locação IN_USE, cronômetro inicia ◄── DOOR_CLOSED_EVENT ◄────────────┘ (apresentador fecha a porta)

POST /return-unlock ──► DOOR_UNLOCK_COMMAND (mesma porta) ──► DOOR_CLOSED_EVENT
     ──► locação COMPLETED; porta IN_PREPARATION (jaleco/powerbank) ou AVAILABLE
     ──► admin: PATCH /api/admin/doors/:id/status { "status": "AVAILABLE" } libera no catálogo
```

## Rotas do admin

| Rota | Para que serve |
| :--- | :--- |
| `GET /api/admin/dashboard` | Armários, todas as portas (item, ocupante, prazo) e os 30 últimos eventos |
| `POST /api/admin/doors/:id/master-unlock` | Abre qualquer porta no simulador (contingência) |
| `PATCH /api/admin/doors/:id/status` | `AVAILABLE`, `MAINTENANCE` ou `IN_PREPARATION` (bloqueado se houver locação ativa) |
| `POST /api/admin/maintenance/expire-ttl` | Expira reservas vencidas na hora |
| `POST /api/admin/demo/reset` | Volta o banco para o estado inicial da demo |

## Regras de segurança

- Só o titular da locação, com token `Bearer`, pode destravar (senão `403`; sem login `401`).
- Retirada só após PIX confirmado (`PAID_READY_FOR_PICKUP`). Reabrir em `IN_USE` só nos 2 min de vistoria.
- Devolução só com a locação `IN_USE`, sempre na porta de origem (senão `409`).
- Um `DOOR_CLOSED_EVENT` só conta se a porta estava destravada.
- As rotas do admin seguem abertas (a SPEC não define login de admin; o painel roda no PC do apresentador).
  Toda ação do admin fica registrada em `door_events`.

## Como testar

```bash
npm test            # todos os testes (Dev 2 + Dev 3)
npm run test:dev3   # só os testes do Dev 3
npm run dev         # depois abra http://localhost:3000/api/health
```

## Observação para o Dev 1 (Frontend)

O `api.ts` envia `Content-Type: application/json` mesmo em POSTs sem corpo. O servidor agora aceita
isso (corpo vazio vira `{}`), então os botões "Destravar", "Devolver" e "Master Unlock" funcionam sem
mudança no frontend.
