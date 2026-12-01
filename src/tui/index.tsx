import { Plugin } from "@opencode/plugin/tui";
import type { PanelInput } from "@opencode/plugin/tui/context";
import {
  type Accessor,
  createEffect,
  createResource,
  createSignal,
  on,
  onCleanup,
  Show,
} from "solid-js";
import { OM_RPC } from "../rpc.ts";
import { formatReport, type OmStatus, parseOmArgs } from "../status.ts";

const OBSERVATIONS_PANEL = `${OM_RPC.id}.observations`;

function rpcOptions(context: Plugin.Context, sessionID: string) {
  const directory = context.data.session.get(sessionID)?.location.directory;
  return directory ? { location: { directory } } : undefined;
}

export function createOmStatus(context: Plugin.Context, sessionID: Accessor<string | undefined>) {
  const activeSession = () => {
    const id = sessionID();
    return id && !context.data.session.get(id)?.parentID ? id : undefined;
  };
  const [status, setStatus] = createSignal<OmStatus>();
  const rpc = context.client.rpc(OM_RPC);
  let turn = 0;
  function load(id: string) {
    const current = ++turn;
    void rpc.status({ sessionID: id }, rpcOptions(context, id)).then(
      (next) => {
        if (current === turn && activeSession() === id) setStatus(next ?? undefined);
      },
      () => {
        if (current === turn && activeSession() === id) setStatus(undefined);
      },
    );
  }
  onCleanup(() => turn++);
  onCleanup(
    rpc.events.on("changed", (event) => {
      if (event.data.sessionID !== activeSession()) return;
      turn++;
      setStatus(event.data.status);
    }),
  );
  onCleanup(
    context.data.on("server.connected", () => {
      const id = activeSession();
      if (id) load(id);
    }),
  );
  createEffect(
    on(activeSession, (id) => {
      setStatus(undefined);
      if (id) load(id);
    }),
  );
  return () => {
    const current = status();
    return current?.sessionID === activeSession() ? current : undefined;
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

function ObservationsPanel(props: { context: Plugin.Context; panel: PanelInput }) {
  props.context.keymap.layer(() => ({
    commands: [{ bind: "escape", title: "Close observations", run: props.panel.close }],
  }));
  const [observations] = createResource(
    () => props.panel.sessionID,
    (sessionID) =>
      props.context.client
        .rpc(OM_RPC)
        .observations({ sessionID }, rpcOptions(props.context, sessionID))
        .catch(() => null),
  );
  return (
    <Show when={observations()}>
      {(current: Accessor<NonNullable<ReturnType<typeof observations>>>) => (
        <box width="100%" height="100%" padding={1} flexDirection="column" gap={1}>
          <box flexDirection="row" justifyContent="space-between" gap={1}>
            <text fg={props.context.theme.text.base}>
              Active observations · {current().tokens} tokens
            </text>
            <Show when={props.panel.focused}>
              <text fg={props.context.theme.text.muted}>esc close</text>
            </Show>
          </box>
          <scrollbox flexGrow={1} minHeight={0} focused={props.panel.focused}>
            <text fg={props.context.theme.text.muted}>
              {current().text || "(no active observations yet)"}
            </text>
          </scrollbox>
        </box>
      )}
    </Show>
  );
}

export default Plugin.define({
  id: OM_RPC.id,
  setup(context) {
    context.ui.slot({
      append: "prompt.footer.status",
      render: (input) => <OmFooter context={context} sessionID={input.sessionID} />,
    });
    context.ui.slot({
      append: "session.panel",
      render: (panel) => (
        <Show when={panel.name === OBSERVATIONS_PANEL}>
          <ObservationsPanel context={context} panel={panel} />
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
            const route = context.ui.router.current();
            if (route.type !== "session" || context.data.session.get(route.sessionID)?.parentID)
              return;
            if (parseOmArgs(input) === "observations") {
              context.ui.panel.open(OBSERVATIONS_PANEL);
              return;
            }
            const { sessionID } = route;
            const status = await context.client
              .rpc(OM_RPC)
              .status({ sessionID }, rpcOptions(context, sessionID))
              .catch(() => null);
            const current = context.ui.router.current();
            if (!status || current.type !== "session" || current.sessionID !== sessionID) return;
            const [title = "", ...lines] = formatReport(status).split("\n");
            await context.ui.dialog.alert({ title, message: lines.join("\n") });
          },
        },
      ],
    }));
  },
});
