# ADR-001 — Fila de E-mail com Redis

---

## Contexto

No Projeto 3, o `OrderService` chamava diretamente o `NotificationService` dentro do fluxo de criação de pedidos, da seguinte forma:

```
POST /orders → OrderService.placeOrder → NotificationService.orderConfirmed → (aguarda SMTP) → resposta HTTP
```

Esse design apresentava quatro problemas arquiteturais concretos:

1. **Tempo de resposta dependente de serviço externo:** A API aguardava a conclusão do envio do e-mail (que depende de um servidor SMTP externo, como o Ethereal) antes de retornar a resposta ao cliente. Se o servidor de e-mail estivesse lento, o cliente perceberia essa lentidão diretamente.

2. **Falhas no SMTP propagadas para a criação do pedido:** Se o envio do e-mail falhasse (timeout, servidor indisponível, credenciais expiradas), a requisição de criação do pedido retornaria erro — mesmo que o pedido já tivesse sido persistido com sucesso no PostgreSQL. O cliente poderia tentar novamente e criar pedidos duplicados.

3. **Acoplamento entre domínios distintos:** A criação de um pedido (domínio de negócio central) estava diretamente acoplada ao envio de notificações (preocupação secundária de comunicação). Qualquer mudança na estratégia de notificação exigiria modificar o `OrderService`.

4. **Impossibilidade de escalar o envio de e-mails independentemente:** Como o envio de e-mail estava embutido na requisição HTTP, não havia forma de processar notificações em paralelo, escalar horizontalmente os remetentes ou controlar a taxa de envio sem afetar a API principal.

---

## Decisão

Decidimos introduzir uma **fila assíncrona baseada em Redis** entre o `OrderService` e o `NotificationService`, utilizando os comandos `LPUSH` e `BRPOP` do Redis.

### Estrutura adotada

```
POST /orders
  → OrderService.placeOrder
      → persiste pedido no PostgreSQL
      → RedisOrderQueue.publish (LPUSH orders:queue)
      → retorna resposta HTTP imediatamente

worker.ts (processo independente)
  → BRPOP orders:queue (bloqueia aguardando)
  → NotificationService.orderConfirmed
  → envia e-mail via SMTP
```

### Componentes criados e suas responsabilidades

| Componente | Responsabilidade |
|---|---|
| `IOrderQueue` | Contrato de publicação — abstrai qualquer implementação de fila |
| `RedisOrderQueue` | Implementação concreta com Redis; isolada na camada de infraestrutura |
| `OrderService` | Lógica de negócio; depende apenas de `IOrderQueue`, sem conhecer Redis |
| `worker.ts` | Processo independente; consome a fila e delega ao `NotificationService` |
| `container.ts` | Composição: registra `RedisOrderQueue` como implementação de `IOrderQueue` |

### Por que `LPUSH`/`BRPOP` em vez de Publish/Subscribe?

Essa é a decisão técnica central do ADR e merece explicação detalhada.

**Redis Pub/Sub** funciona como um sistema de mensagens em tempo real: quando uma mensagem é publicada em um canal, ela é entregue a todos os assinantes que estão conectados *naquele momento*. Se não houver nenhum assinante ativo, a mensagem é descartada permanentemente. Pub/Sub não mantém fila; mensagens publicadas sem consumidores são perdidas.

**Lista Redis com `LPUSH`/`BRPOP`** funciona como uma fila durável:
- `LPUSH` insere o pedido na cabeça da lista — operação atômica, O(1).
- `BRPOP` remove e retorna o elemento da cauda da lista de forma bloqueante. Se a lista estiver vazia, o cliente aguarda até que um elemento seja inserido (ou até o timeout, se configurado). Se múltiplos workers chamam `BRPOP` simultaneamente, o Redis garante que **apenas um** receberá cada elemento, pois a remoção da lista é atômica.

Para este cenário, a lista é a escolha correta porque:

1. **Pedidos devem aguardar o worker:** Se o worker estiver parado por qualquer motivo (reinicialização, deploy, falha), os pedidos publicados com `LPUSH` permanecem na lista do Redis. Quando o worker reiniciar, ele encontrará os pedidos pendentes e os processará. Com Pub/Sub, esses pedidos seriam perdidos irreversivelmente.

2. **Distribuição natural entre workers concorrentes:** Ao executar dois ou mais workers, cada um chamando `BRPOP`, o Redis distribui os pedidos entre eles de forma que cada pedido é retirado por exatamente um worker. Pub/Sub entregaria a mesma mensagem a todos os assinantes simultaneamente, fazendo com que o e-mail fosse enviado múltiplas vezes.

3. **Simplicidade operacional:** A lista Redis não exige configuração de canais ou gerenciamento de assinaturas. Um `LPUSH` e um `BRPOP` são suficientes.

### Injeção de dependências e baixo acoplamento

O `OrderService` declara dependência de `IOrderQueue` (interface), não de `RedisOrderQueue` (implementação concreta). O container de DI (Inversify) é o único lugar que conhece qual implementação concreta está registrada. Isso significa que:

- É possível substituir o Redis por qualquer outra fila (RabbitMQ, SQS, BullMQ) sem alterar o `OrderService`.
- É possível usar `ConsoleOrderQueue` em testes sem infra.
- O código de serviço de negócio permanece livre de qualquer importação de infraestrutura.

---

## Consequências

### Positivas

- **Resposta HTTP imediata:** A API responde ao cliente assim que o pedido é persistido no banco de dados. O cliente não aguarda o SMTP.
- **Isolamento entre criação e notificação:** Uma falha no envio de e-mail não afeta o pedido já criado. Os dois domínios evoluem independentemente.
- **Acúmulo de pedidos durante indisponibilidade do worker:** Se o worker estiver parado, os pedidos se acumulam na lista Redis e são processados quando o worker retomar.
- **Escalabilidade horizontal de workers:** É possível executar dois, três ou N workers simultaneamente. O Redis garante que cada pedido será retirado da fila por apenas um worker.
- **Separação de responsabilidades:** `OrderService` cuida de pedidos; `worker.ts` cuida de notificações. Cada componente tem coesão alta e acoplamento baixo.
- **Testabilidade:** `IOrderQueue` pode ser facilmente substituída por um spy/stub em testes unitários do `OrderService`.

### Negativas

- **Maior complexidade operacional:** O sistema agora possui três processos para gerenciar (`banco`, `api`, `worker`) além do Redis, em vez de dois. Monitoramento e orquestração ficam mais complexos.
- **Redis como dependência de infraestrutura:** Se o Redis ficar indisponível, a publicação de pedidos falhará. É necessário garantir disponibilidade e possivelmente persistência do Redis (configuração `appendonly yes`).
- **Necessidade de monitorar o worker:** Se o worker parar e ninguém perceber, os e-mails não serão enviados. É necessário monitoramento de processos e alertas.
- **Mensagens podem permanecer pendentes indefinidamente:** Se o worker tiver um bug que impeça o processamento de um pedido específico, esse pedido ficará na fila sem ser tratado.
- **Garantia de entrega exatamente uma vez não é absoluta:** A operação `BRPOP` remove o elemento da lista de forma atômica. No entanto, se o worker retirar um pedido da fila e falhar *antes* de enviar o e-mail (crash entre `BRPOP` e `sendMail`), o pedido será perdido sem o e-mail ter sido enviado. Essa é uma limitação inerente ao modelo `at-most-once` oferecido por listas Redis simples. Para garantia `at-least-once` seria necessário o padrão de fila confiável com lista de processamento (`RPOPLPUSH` / `LMOVE` + requeue em caso de falha), o que introduz complexidade adicional fora do escopo deste projeto. No cenário normal de funcionamento sem falhas, cada pedido é processado exatamente uma vez.
