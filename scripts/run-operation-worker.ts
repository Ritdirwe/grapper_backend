import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { AppModule } from '../src/app.module';
import { FinancialOperationsService } from '../src/contexts/billing/payment/application/services/financial-operations.service';

/**
 * Supervised finance-operation worker (Task 16 binding).
 * Run separately from HTTP replicas: `pnpm worker:operations`.
 * Exits immediately (code 0) when FINANCIAL_EXECUTION_ENABLED is not true.
 * Claims are single-winner via the kernel lease protocol; unknowns are
 * never blindly redispatched.
 */
async function main() {
  const context = await NestFactory.createApplicationContext(AppModule, { logger: ['error', 'warn', 'log'] });
  const finance = context.get(FinancialOperationsService);
  if (!finance.executionEnabled()) {
    console.log('[finance-worker] FINANCIAL_EXECUTION_ENABLED is not true; worker exiting without dispatching.');
    await context.close();
    return;
  }
  const pollMs = Math.max(500, parseInt(process.env.WORKER_POLL_MS || '3000', 10) || 3000);
  let stopping = false;
  const stop = () => { stopping = true; };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);

  console.log(`[finance-worker] polling every ${pollMs}ms`);
  while (!stopping) {
    try {
      const worked = await finance.executeNext();
      if (!worked) {
        await new Promise((resolve) => setTimeout(resolve, pollMs));
      }
    } catch (error) {
      console.error('[finance-worker] iteration failed:', error instanceof Error ? error.message : error);
      await new Promise((resolve) => setTimeout(resolve, pollMs));
    }
  }
  await context.close();
}

main().catch((error) => {
  console.error('[finance-worker] fatal:', error);
  process.exitCode = 1;
});
