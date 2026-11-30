// S5 spike Effect plugin (throwaway): same job-file protocol as ../plugin, but calls the host's
// session.generate through the Effect API, which passes history/system/model through to core (F27).
import { appendFileSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { Effect } from "effect";

const JOBS = process.env.OM_S5_JOBS ?? "/tmp/om-s5-jobs";

// biome-ignore lint/suspicious/noExplicitAny: spike reads untyped host APIs
type Any = any;

export default {
  id: "om-spike.s5e",
  effect: (ctx: Any) =>
    Effect.gen(function* () {
      const services = yield* Effect.context<never>();
      const run = <A>(effect: Effect.Effect<A, unknown, never>) =>
        Effect.runPromiseWith(services)(effect);
      // Built-in hooks (optimize, identity) rewrite system[0] on generate requests. This hook runs
      // after them (config-loaded plugins register last), recognizes our own calls by a nonce in the
      // prompt, and restores the intended system prompt.
      const systems = new Map<string, string>();
      yield* ctx.session.hook("generate", (event: Any) =>
        Effect.sync(() => {
          const last = JSON.stringify(event.messages.at(-1)?.content ?? "");
          const nonce = /om-observer-nonce:([a-z0-9-]+)/.exec(last)?.[1];
          const restored = nonce ? systems.get(nonce) : undefined;
          const builtIn = event.system.map((p: Any) => p.text.length);
          if (restored !== undefined) event.system = [{ type: "text", text: restored }];
          appendFileSync(
            path.join(JOBS, "generate-hook.jsonl"),
            `${JSON.stringify({
              at: Date.now(),
              sessionID: event.sessionID,
              model: event.model,
              restored: restored !== undefined,
              builtInSystemChars: builtIn,
              systemChars: event.system.map((p: Any) => p.text.length),
              system0: event.system[0]?.text.slice(0, 120),
              messages: event.messages.map((m: Any) => ({
                role: m.role,
                chars: JSON.stringify(m.content).length,
              })),
              tools: Object.keys(event.tools ?? {}),
            })}\n`,
          );
        }),
      );
      const busy = new Set<string>();
      const timer = setInterval(() => {
        let files: string[] = [];
        try {
          files = readdirSync(JOBS).filter((f) => f.endsWith(".req.json"));
        } catch {
          return;
        }
        for (const file of files) {
          const id = file.replace(/\.req\.json$/, "");
          if (busy.has(id)) continue;
          busy.add(id);
          const req = JSON.parse(readFileSync(path.join(JOBS, file), "utf8"));
          if (req.system !== undefined && req.restoreSystem) {
            systems.set(id, req.system);
            req.prompt = `${req.prompt}\n\n<!-- om-observer-nonce:${id} -->`;
          }
          delete req.restoreSystem;
          renameSync(path.join(JOBS, file), path.join(JOBS, `${id}.taken.json`));
          const started = Date.now();
          run(ctx.session.generate(req) as Effect.Effect<Any, unknown, never>)
            .then(
              (res: Any) => ({ ok: true, text: res?.text, tokens: res?.tokens }),
              (error: Any) => ({ ok: false, error: String(error?.message ?? error) }),
            )
            .then((result: Any) => {
              writeFileSync(
                path.join(JOBS, `${id}.res.json`),
                JSON.stringify({ ...result, ms: Date.now() - started }),
              );
              busy.delete(id);
              systems.delete(id);
            });
        }
      }, 200);
      yield* Effect.addFinalizer(() => Effect.sync(() => clearInterval(timer)));
    }),
};
