import { injectable } from 'inversify';
import { createClient } from 'redis';
import { Order } from '../domain/Order';
import { IOrderQueue } from './IOrderQueue';
import logger from '../lib/logger';

const QUEUE_KEY = 'orders:queue';

@injectable()
export class RedisOrderQueue implements IOrderQueue {
  private client = createClient({ url: process.env.REDIS_URL });
  private connected = false;

  private async connect(): Promise<void> {
    if (!this.connected) {
      await this.client.connect();
      this.connected = true;
    }
  }

  async publish(order: Order): Promise<void> {
    try {
      await this.connect();
      await this.client.lPush(QUEUE_KEY, JSON.stringify(order));
      logger.info(`Pedido #${order.id} publicado na fila`);
    } catch (error: any) {
      logger.error(`Erro ao publicar pedido #${order.id} na fila: ${error.message}`);
      throw error;
    }
  }
}
