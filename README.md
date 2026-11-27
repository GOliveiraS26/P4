# E-commerce — Projeto 4

## Como rodar

```bash
cp .env.example .env
docker compose up --build
```

Sobe quatro containers: `banco` (PostgreSQL), `redis`, `api` (porta 3000) e `worker`.

A API sobe em `http://localhost:3000`. Teste com:

```bash
curl -X POST http://localhost:3000/orders \
  -H "Content-Type: application/json" \
  -d '{
    "customer": "cliente@ethereal.email",
    "items": [{ "productId": 1, "quantity": 1 }],
    "paymentMethod": "pix"
  }'
```

A resposta chega imediatamente. O e-mail é enviado pelo worker em segundo plano:

```bash
docker compose logs worker
```

## Fila e worker

Ver os pedidos aguardando na fila:

```bash
docker exec <container-redis> redis-cli LLEN orders:queue
```

Parar o worker (pedidos ficam na fila):

```bash
docker compose stop worker
```

Quando o worker volta, drena a fila automaticamente:

```bash
docker compose start worker
```

Rodar dois workers em paralelo (cada pedido é processado por apenas um deles):

```bash
docker compose up -d --scale worker=2
```

Derrubar tudo e limpar volumes:

```bash
docker compose down -v
```

## Estrutura

```
src/
├── container/     # o único lugar com classes concretas
├── domain/        # produtos, pedido e erros de negócio
├── repositories/  # interfaces e implementações (Prisma e memória)
├── providers/     # e-mail (Ethereal e console)
├── payments/      # formas de pagamento
├── queues/        # interface IOrderQueue e implementação RedisOrderQueue
├── services/      # regras de negócio
├── controllers/   # só HTTP
├── app.ts         # rotas
└── worker.ts      # consumidor da fila
docs/
└── adr-001-fila-de-email.md
```
