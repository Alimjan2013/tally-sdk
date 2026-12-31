/** What Cloudflare calls on a Worker (a request, an email, a cron) handed to tally's front, which knows nothing of Cloudflare. */

import type { Front } from "../server";

export interface Handlers<E> {
  front(env: E): Front;
  /** Every ledger there is, for the daily look at whether each still wakes by itself. */
  ledgers(env: E): Promise<string[]>;
  /** Where mail that isn't a receipt goes: an address you verified in Email Routing. Without one it is refused. */
  forwardTo?(env: E): string | undefined;
}

export function workerHandlers<E>(o: Handlers<E>) {
  // Settings and bindings stay the same for as long as this copy of the Worker runs.
  const fronts = new WeakMap<object, Front>();
  const front = (env: E): Front => {
    let f = fronts.get(env as object);
    if (!f) fronts.set(env as object, (f = o.front(env)));
    return f;
  };
  return {
    fetch: (req: Request, env: E): Promise<Response> => front(env).fetch(req),

    async email(message: ForwardableEmailMessage, env: E): Promise<void> {
      const done = await front(env).mail({ from: message.from, to: message.to, raw: await new Response(message.raw).arrayBuffer() });
      if ("forward" in done) {
        const to = o.forwardTo?.(env);
        if (to) await message.forward(to);
        else message.setReject("This address only takes receipts from people who use tally with this email.");
        return;
      }
      const { EmailMessage } = await import("cloudflare:email");
      // The receipt is saved by now: an answer that can't be sent must not make the sender's mail server try again.
      await message.reply(new EmailMessage(message.to, message.from, done.reply)).catch((e) => console.error("reply not sent", e));
    },

    /** One cron a day is enough: ledgers wake themselves, this finds the ones that stopped. */
    async scheduled(_: ScheduledController, env: E): Promise<void> {
      const { failed } = await front(env).watch(await o.ledgers(env));
      // Seen as a failed cron in the dashboard, where someone can be told of it.
      if (failed.length) throw new Error(`These ledgers didn't answer: ${failed.join(", ")}`);
    },
  };
}
