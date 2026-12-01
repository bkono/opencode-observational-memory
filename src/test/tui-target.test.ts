import { expect, it } from "vitest";
import { sameSessionTarget } from "../tui/target.ts";

const target = { sessionID: "ses_active", directory: "/project" };

it("B60: a moved session cannot accept a reply or event from its previous directory", () => {
  expect(sameSessionTarget(target, { ...target, directory: "/previous" })).toBe(false);
});

it("B60/B62: only the active session at the same directory matches", () => {
  expect(sameSessionTarget(target, { ...target })).toBe(true);
  expect(sameSessionTarget(target, { ...target, sessionID: "ses_other" })).toBe(false);
  expect(sameSessionTarget(undefined, target)).toBe(false);
  expect(sameSessionTarget(undefined, undefined)).toBe(true);
});
