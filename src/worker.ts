import 'reflect-metadata';
import 'dotenv/config';
import { createClient } from 'redis';
import { container } from './container/container';
import { NotificationService } from './services/NotificationService';
import { Order } from './domain/Order';
import logger from './lib/logger';

const QUEUE_KEY = 'orders:queue';

async function run(): Promise<void> {
  const notification = container.get(NotificationService);

  const client = createClient({ url: process.env.REDIS_URL });

  client.on('error', (err) => {
    logger.error(`Worker Redis error: ${err.message}`);
  });

  await client.connect();
  logger.info('Worker conectado ao Redis. Aguardando pedidos...');

  while (true) {
    try {
      const result = await client.brPop(QUEUE_KEY, 0);

      if (!result) continue;

      const order: Order = JSON.parse(result.element);
      logger.info(`Worker processando pedido #${order.id}`);

      try {
        const emailPreview = await notification.orderConfirmed(order);
        logger.info(`Email enviado para o pedido #${order.id}: ${emailPreview}`);
      } catch (mailError: any) {
        logger.error(`Falha ao enviar e-mail para pedido #${order.id}: ${mailError.message}`);
      }
    } catch (error: any) {
      if (error.message?.includes('Connection is closed') || error.name === 'AbortError') {
        logger.warn('Worker: conexão Redis encerrada. Encerrando...');
        break;
      }
      logger.error(`Worker: erro ao processar mensagem da fila: ${error.message}`);
    }
  }
}

run().catch((err) => {
  logger.error(`Worker falhou ao iniciar: ${err.message}`);
  process.exit(1);
});
