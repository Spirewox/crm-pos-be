import { Injectable, OnApplicationBootstrap } from '@nestjs/common';
import { InjectConnection } from '@nestjs/mongoose';
import { Connection } from 'mongoose';
import { paymentLog, paymentReadiness } from './payment-trace';

/** Logs the payment set-up once at start, including the reservation rollout marker. */
@Injectable()
export class PaymentReadinessLog implements OnApplicationBootstrap {
  constructor(@InjectConnection() private readonly db: Connection) {}

  async onApplicationBootstrap() {
    const readiness = paymentReadiness();
    let marker: { ready?: boolean; unresolved?: number } | null = null;
    try {
      marker = await this.db.db!.collection('pos_payment_rollout').findOne({ _id: 'reservations-v1' as any }) as any;
    } catch {
      // Logging must never stop the API from starting.
    }
    const rollout = { marker_found: Boolean(marker), ready: marker?.ready === true, unresolved: marker?.unresolved ?? null };
    const problems = [
      !readiness.reservations_enabled && 'POS_PAYMENT_RESERVATIONS_ENABLED is not true: every new checkout is refused',
      !rollout.ready && 'reservations-v1 rollout marker is not ready: every new checkout is refused (run src/scripts/payment-reservations.ts --apply)',
    ].filter(Boolean);
    paymentLog(problems.length ? 'warn' : 'info', 'pos_payment_readiness', {
      ...readiness, rollout,
      problems, database: this.db.db?.databaseName,
    });
  }
}
