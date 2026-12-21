import type { RpcDomain, RpcHandlers, RpcRegistration } from "@opencode/plugin/promise/rpc";
import type { Rpc } from "@opencode/plugin/rpc";
import { z } from "zod";
import { formatFooter, type OmStatus, statusSchema } from "./status.ts";

const sessionInput = z.object({ sessionID: z.string() });
const observationsSchema = z.object({ text: z.string(), tokens: z.number() });

export const OM_RPC = {
  id: "solvedbydev.observational-memory",
  methods: {
    status: {
      input: sessionInput,
      output: statusSchema.nullable(),
      errors: { wrong_location: z.object({ directory: z.string() }) },
    },
    observations: { input: sessionInput, output: observationsSchema.nullable() },
  },
  events: {
    changed: { schema: sessionInput.extend({ status: statusSchema.nullable() }) },
  },
} as const satisfies Rpc.PortableDefinition;

type SessionScope =
  | { readonly kind: "primary" }
  | { readonly kind: "subagent" }
  | { readonly kind: "wrong_location"; readonly directory: string };

export interface StatusSource {
  scope(sessionID: string): Promise<SessionScope>;
  status(sessionID: string): Promise<Omit<OmStatus, "line"> | null>;
  observations(sessionID: string): Promise<z.infer<typeof observationsSchema> | null>;
}

interface StatusRpc {
  register(
    definition: typeof OM_RPC,
    handlers: RpcHandlers<typeof OM_RPC>,
  ): Promise<RpcRegistration<typeof OM_RPC>>;
}

export interface StatusPublisher {
  changed(sessionID: string): void;
  dispose(): Promise<void>;
}

const CHANGE_DELAY_MS = 250;

const STATUS_ONLY_RPC = {
  id: OM_RPC.id,
  methods: { status: OM_RPC.methods.status },
  events: {},
} as const satisfies Rpc.PortableDefinition;

async function snapshot(source: StatusSource, sessionID: string): Promise<OmStatus | null> {
  const facts = await source.status(sessionID);
  return facts && { ...facts, line: formatFooter(facts) };
}

function statusHandler(source: StatusSource): RpcHandlers<typeof STATUS_ONLY_RPC>["status"] {
  return async ({ sessionID }, ctx) => {
    const scope = await source.scope(sessionID);
    switch (scope.kind) {
      case "primary":
        return snapshot(source, sessionID);
      case "subagent":
        return null;
      case "wrong_location":
        return ctx.error("wrong_location", "Session belongs to another location", {
          directory: scope.directory,
        });
    }
  };
}

export function attachStatusOnlyRpc(rpc: Pick<RpcDomain, "register">, source: StatusSource) {
  return rpc.register(STATUS_ONLY_RPC, { status: statusHandler(source) });
}

export async function attachStatusRpc(
  rpc: StatusRpc,
  source: StatusSource,
): Promise<StatusPublisher> {
  const registration = await rpc.register(OM_RPC, {
    status: statusHandler(source),
    async observations({ sessionID }) {
      return (await source.scope(sessionID)).kind === "primary"
        ? source.observations(sessionID)
        : null;
    },
  });

  const pending = new Map<string, ReturnType<typeof setTimeout>>();
  let disposal: Promise<void> | undefined;

  return {
    changed(sessionID) {
      if (disposal) return;
      clearTimeout(pending.get(sessionID));
      const current = () => pending.get(sessionID) === timer;
      const publish = async () => {
        if ((await source.scope(sessionID)).kind !== "primary" || !current()) return;
        const status = await snapshot(source, sessionID);
        if (current()) await registration.events.emit("changed", { sessionID, status });
      };
      const timer = setTimeout(() => {
        void publish()
          .catch(() => {
            if (current())
              process.stderr.write(`[opencode-om] status publish failed: ${sessionID}\n`);
          })
          .finally(() => {
            if (current()) pending.delete(sessionID);
          });
      }, CHANGE_DELAY_MS);
      pending.set(sessionID, timer);
    },
    dispose() {
      if (disposal) return disposal;
      for (const timer of pending.values()) clearTimeout(timer);
      pending.clear();
      disposal = registration.dispose();
      return disposal;
    },
  };
}
