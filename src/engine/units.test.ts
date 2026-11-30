import { describe, expect, it } from "vitest";
import { assistant, chunk, read, user, withState } from "../test/engine-fixtures.ts";
import {
  applyActivation,
  computeStatus,
  omittedUnitIds,
  protectedRequestId,
  selectSafePrefix,
} from "./index.ts";

const ids = (units: { id: string }[]) => units.map((unit) => unit.id);

describe("B9: coverage is by message id", () => {
  it("a unit identical in shape to an observed one is still pending", () => {
    const units = read(
      user("u1", 500),
      assistant("a1", 500),
      user("u2", 500),
      assistant("a2", 500),
    );
    const status = computeStatus(units, withState({ observed: ["u1", "a1"] }));
    expect(ids([...status.unobserved])).toEqual(["u2", "a2"]);
    expect(status.pendingTokens).toBe(1_000);
  });

  it("an observed id counts as observed wherever it appears", () => {
    const state = withState({ observed: ["a1"] });
    const forward = computeStatus(read(user("u1", 100), assistant("a1", 100)), state);
    const moved = computeStatus(read(assistant("a1", 100), user("u1", 100)), state);
    expect(ids([...forward.unobserved])).toEqual(["u1"]);
    expect(ids([...moved.unobserved])).toEqual(["u1"]);
  });
});

describe("B13: the safe prefix never splits a tool exchange", () => {
  it("stops before a unit whose call has no result yet", () => {
    const units = read(
      user("u1"),
      assistant("a1", 10, { toolCallIds: ["c1", "c2"], toolResultIds: ["c1", "c2"] }),
      assistant("a2", 10, { toolCallIds: ["c3"], toolResultIds: [] }),
    );
    expect(ids(selectSafePrefix(units))).toEqual(["u1", "a1"]);
  });

  it("stops while any call of a unit is unanswered", () => {
    const units = read(
      user("u1"),
      assistant("a1", 10, { toolCallIds: ["c1", "c2"], toolResultIds: ["c1"] }),
    );
    expect(ids(selectSafePrefix(units))).toEqual(["u1"]);
  });

  it("regression 2: calls on an aborted or errored response never hold the prefix", () => {
    const failed = assistant("a1", 10, { toolCallIds: ["dead"], toolResultIds: [], failed: true });
    expect(ids(selectSafePrefix(read(user("u1"), failed)))).toEqual(["u1", "a1"]);
  });

  it("regression 2b: an orphaned call stops holding the prefix once the conversation moves on", () => {
    const orphan = assistant("a1", 10, { toolCallIds: ["orphan"], toolResultIds: [] });
    expect(ids(selectSafePrefix(read(user("u1"), orphan, user("u2"))))).toEqual(["u1", "a1", "u2"]);
    expect(ids(selectSafePrefix(read(user("u1"), orphan, assistant("a2"))))).toEqual([
      "u1",
      "a1",
      "a2",
    ]);
  });
});

describe("B14: the read rule", () => {
  it("a unit is read once an assistant unit follows it", () => {
    const units = read(
      user("u1"),
      assistant("a1", 10, { tool: true }),
      assistant("a2"),
      user("u2"),
    );
    expect(units.map((unit) => [unit.id, unit.read])).toEqual([
      ["u1", true],
      ["a1", true],
      ["a2", true],
      ["u2", false],
    ]);
  });

  it("assistant output with no tool results is read on its own", () => {
    expect(read(user("u1"), assistant("a1")).map((unit) => unit.read)).toEqual([true, true]);
  });

  it("tool results stay unread until a later assistant unit exists", () => {
    const units = read(user("u1"), assistant("a1", 10, { tool: true }));
    expect(units.map((unit) => unit.read)).toEqual([true, false]);
  });
});

describe("B33: the latest request stays raw", () => {
  it("the protected request is the newest user unit", () => {
    expect(protectedRequestId(read(user("u1"), assistant("a1"), user("u2"), assistant("a2")))).toBe(
      "u2",
    );
    expect(protectedRequestId(read(assistant("a1")))).toBeUndefined();
  });

  it("an observed request stays raw, and its omission waits for the next activation after a newer request", () => {
    const run1 = read(user("u1", 5_000), assistant("a1", 5_000), assistant("a2", 5_000));
    const c1 = chunk("c1", ["u1", "a1"], 10_000);
    const c2 = chunk("c2", ["a2"], 5_000);
    let state = applyActivation(withState({ buffered: [c1, c2] }), [c1], run1);
    expect(state.observedUnitIds.has("u1")).toBe(true);
    expect([...omittedUnitIds(state)]).toEqual(["a1"]);

    // A new request: u1 is no longer protected, but omitting it now would change the prefix
    // without an activation, so it stays until the next one.
    const run2 = read(...run1, user("u2", 100));
    expect(protectedRequestId(run2)).toBe("u2");
    expect(omittedUnitIds(state).has("u1")).toBe(false);

    state = applyActivation(state, [c2], run2);
    expect(omittedUnitIds(state)).toEqual(new Set(["u1", "a1", "a2"]));
  });
});
