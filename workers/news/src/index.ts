import { handleApi } from './api';
import { runIngest } from './ingest';
import { isRetentionTick, runRetention } from './retention';
import type { Env } from './types';

export default {
  async scheduled(event: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    ctx.waitUntil(
      (async () => {
        // Retention first: it must still run when ingest fails or uses up the
        // run's subrequest budget, or a full database could never recover.
        if (isRetentionTick(event.scheduledTime)) await runRetention(env, new Date(event.scheduledTime));
        await runIngest(env);
      })(),
    );
  },
  async fetch(request: Request, env: Env): Promise<Response> {
    return handleApi(request, env);
  },
} satisfies ExportedHandler<Env>;
