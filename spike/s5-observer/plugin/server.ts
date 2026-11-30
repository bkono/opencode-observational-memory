// S5 spike plugin (throwaway): serves observer calls through ctx.session.generate so a script can
// compare a true system prompt against the folded generate.text path. Jobs are files:
//   $OM_S5_JOBS/<id>.req.json  {sessionID, system, prompt, model, history}
//   $OM_S5_JOBS/<id>.res.json  {ok, text, ms, error}
// The `generate` hook is logged so the probe can see what reached the request (system, messages).
import { appendFileSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";

const JOBS = process.env.OM_S5_JOBS ?? "/tmp/om-s5-jobs";

// biome-ignore lint/suspicious/noExplicitAny: spike reads untyped hook payloads
type Any = any;

export default {
  id: "om-spike.s5",
  setup: async (ctx: Any) => {
    await ctx.session.hook("generate", (event: Any) => {
      appendFileSync(
        path.join(JOBS, "generate-hook.jsonl"),
        `${JSON.stringify({
          at: Date.now(),
          sessionID: event.sessionID,
          model: event.model,
          system: event.system.map((p: Any) => p.text.slice(0, 200)),
          systemChars: event.system.map((p: Any) => p.text.length),
          messages: event.messages.map((m: Any) => ({
            role: m.role,
            chars: JSON.stringify(m.content).length,
          })),
          tools: Object.keys(event.tools ?? {}),
        })}\n`,
      );
    });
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
        renameSync(path.join(JOBS, file), path.join(JOBS, `${id}.taken.json`));
        const started = Date.now();
        Promise.resolve()
          .then(() => ctx.session.generate(req))
          .then(
            (res: Any) => ({
              ok: true,
              text: res?.text ?? res?.data?.text,
              tokens: res?.tokens ?? res?.data?.tokens,
            }),
            (error: Any) => ({ ok: false, error: String(error?.message ?? error) }),
          )
          .then((result: Any) => {
            writeFileSync(
              path.join(JOBS, `${id}.res.json`),
              JSON.stringify({ ...result, ms: Date.now() - started }),
            );
            busy.delete(id);
          });
      }
    }, 200);
    return () => clearInterval(timer);
  },
};
