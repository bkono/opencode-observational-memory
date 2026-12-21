import { Plugin } from "@opencode/plugin/tui";
import type { PanelInput } from "@opencode/plugin/tui/context";
import {
  type Accessor,
  createEffect,
  createMemo,
  createSignal,
  on,
  onCleanup,
  Show,
} from "solid-js";
import { OM_RPC, type StatusSource } from "../rpc.ts";
import { formatReport, type OmStatus, parseOmArgs } from "../status.ts";
import { type SessionTarget, sameSessionTarget } from "./target.ts";

const OBSERVATIONS_PANEL = `${OM_RPC.id}.observations`;
type Observations = NonNullable<Awaited<ReturnType<StatusSource["observations"]>>>;
type Located<Value> = { readonly target: SessionTarget; readonly value: Value };

function sessionTarget(
  context: Plugin.Context,
  sessionID: string | undefined,
): SessionTarget | undefined {
  if (!sessionID) return;
  const session = context.data.session.get(sessionID);
  if (session && !session.parentID) return { sessionID, directory: session.location.directory };
}

export function createOmStatus(context: Plugin.Context, sessionID: Accessor<string | undefined>) {
  const active = createMemo(() => sessionTarget(context, sessionID()), undefined, {
    equals: sameSessionTarget,
  });
  const [status, setStatus] = createSignal<Located<OmStatus>>();
  const rpc = context.client.rpc(OM_RPC);
  let turn = 0;
  async function load(target: SessionTarget) {
    const current = ++turn;
    const value = await rpc
      .status({ sessionID: target.sessionID }, { location: { directory: target.directory } })
      .catch(() => null);
    if (current === turn && sameSessionTarget(active(), target))
      setStatus(value ? { target, value } : undefined);
  }
  onCleanup(() => turn++);
  onCleanup(
    rpc.events.on("changed", (event) => {
      const target = { sessionID: event.data.sessionID, directory: event.location.directory };
      if (!sameSessionTarget(active(), target)) return;
      turn++;
      setStatus(event.data.status ? { target, value: event.data.status } : undefined);
    }),
  );
  onCleanup(
    context.data.on("server.connected", () => {
      const target = active();
      if (target) void load(target);
    }),
  );
  createEffect(
    on(active, (target) => {
      setStatus(undefined);
      if (target) void load(target);
    }),
  );
  return () => {
    const current = status();
    if (current && sameSessionTarget(current.target, active())) return current.value;
  };
}

function OmFooter(props: { context: Plugin.Context; sessionID?: string }) {
  const status = createOmStatus(props.context, () => props.sessionID);
  return (
    <Show when={status()}>
      {(current: Accessor<OmStatus>) => (
        <text
          fg={
            current().paused || current().lastFailure || current().lastFallback
              ? props.context.theme.text.feedback.warning.base
              : props.context.theme.text.muted
          }
          flexShrink={1}
          minWidth={0}
          wrapMode="none"
          truncate
        >
          {current().line}
        </text>
      )}
    </Show>
  );
}

function ObservationsPanel(props: {
  context: Plugin.Context;
  panel: PanelInput;
  observations: Observations;
}) {
  props.context.keymap.layer(() => ({
    commands: [{ bind: "escape", title: "Close observations", run: props.panel.close }],
  }));
  return (
    <box width="100%" height="100%" padding={1} flexDirection="column" gap={1}>
      <box flexDirection="row" justifyContent="space-between" gap={1}>
        <text fg={props.context.theme.text.base}>
          Active observations · {props.observations.tokens} tokens
        </text>
        <Show when={props.panel.focused}>
          <text fg={props.context.theme.text.muted}>esc close</text>
        </Show>
      </box>
      <scrollbox flexGrow={1} minHeight={0} focused={props.panel.focused}>
        <text fg={props.context.theme.text.muted}>
          {props.observations.text || "(no active observations yet)"}
        </text>
      </scrollbox>
    </box>
  );
}

export default Plugin.define({
  id: OM_RPC.id,
  setup(context) {
    const [observations, setObservations] = createSignal<Located<Observations>>();
    let commandTurn = 0;
    function activeTarget() {
      const route = context.ui.router.current();
      return route.type === "session" ? sessionTarget(context, route.sessionID) : undefined;
    }
    context.ui.slot({
      append: "prompt.footer.status",
      render: (input) => <OmFooter context={context} sessionID={input.sessionID} />,
    });
    context.ui.slot({
      append: "session.panel",
      render: (panel) => (
        <Show
          when={
            panel.name === OBSERVATIONS_PANEL &&
            observations()?.target.sessionID === panel.sessionID &&
            observations()
          }
        >
          {(current: Accessor<Located<Observations>>) => (
            <ObservationsPanel context={context} panel={panel} observations={current().value} />
          )}
        </Show>
      ),
    });
    context.keymap.layer(() => ({
      mode: "global",
      commands: [
        {
          id: `${OM_RPC.id}.status`,
          title: "Show observational memory",
          description: "Use /om observations to read active memory",
          group: "Session",
          palette: true,
          slash: { name: "om", arguments: true },
          async run(input) {
            const target = activeTarget();
            if (!target) return;
            const current = ++commandTurn;
            const { sessionID, directory } = target;
            const rpc = context.client.rpc(OM_RPC);
            const options = { location: { directory } };
            const stillActive = () =>
              current === commandTurn && sameSessionTarget(activeTarget(), target);
            if (parseOmArgs(input) === "observations") {
              const value = await rpc.observations({ sessionID }, options).catch(() => null);
              if (!value || !stillActive()) return;
              setObservations({ target, value });
              const panel = context.ui.panel.current();
              if (panel?.name !== OBSERVATIONS_PANEL || panel.sessionID !== sessionID)
                context.ui.panel.open(OBSERVATIONS_PANEL);
              return;
            }
            const status = await rpc.status({ sessionID }, options).catch(() => null);
            if (!status || !stillActive()) return;
            const [title = "", ...lines] = formatReport(status).split("\n");
            await context.ui.dialog.alert({ title, message: lines.join("\n") });
          },
        },
      ],
    }));
    return () => {
      commandTurn++;
    };
  },
});
