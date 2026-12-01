import { describe, expect, it, vi } from "vitest";
import { chainFrom, ModelChain, watchModels } from "../models.ts";

type Deps = ConstructorParameters<typeof ModelChain>[0];
type Listed = Awaited<ReturnType<Deps["list"]>>;
const terra = { providerID: "openai", id: "gpt-6.1-terra", variants: [{ id: "medium" }] };
const luna = { providerID: "openai", id: "gpt-6-luna", variants: [{ id: "medium" }] };
const haiku = { providerID: "claude-agent", id: "haiku", variants: [] };
const terraRef = "openai/gpt-6.1-terra#medium";
const lunaRef = "openai/gpt-6-luna#medium";
const sleep = vi.fn<NonNullable<Deps["sleep"]>>();
const identity = (text: string) => text;

async function fixture(generate: Deps["generate"], options: Partial<Deps> = {}) {
  sleep.mockReset().mockResolvedValue(undefined);
  const chain = new ModelChain({
    chain: chainFrom(undefined),
    list: async () => [terra, luna],
    sleep,
    generate,
    ...options,
  });
  await chain.refresh();
  return chain;
}

describe("OM model chain", () => {
  it("B41/B65: tries the first listed override, dedupes, skips missing variants, and never adds Zen", async () => {
    const generate = vi.fn<Deps["generate"]>().mockResolvedValue({ text: "ok" });
    const override = { providerID: "local", id: "observer", variants: [] };
    const chain = await fixture(generate, {
      chain: chainFrom(["bad", "local/observer", terraRef, "local/observer#default", "local/no"]),
      list: async () => [
        { ...terra, variants: [] },
        luna,
        override,
        { providerID: "opencode", id: "paid", variants: [] },
      ],
    });
    expect(chain.status()).toMatchObject({
      chain: [
        "local/observer",
        terraRef,
        "local/no",
        lunaRef,
        "openai/gpt-5.6-luna",
        "claude-agent/haiku",
      ],
      available: ["local/observer", lunaRef],
    });
    expect(await chain.run("prompt", identity, new AbortController().signal)).toEqual({
      value: "ok",
      model: "local/observer",
      attempts: [],
    });
    expect(generate).toHaveBeenCalledTimes(1);
  });

  it("B41/B45: model.updated refreshes cached availability after connection and removal", async () => {
    let listed: Listed = [];
    const generate = vi.fn<Deps["generate"]>().mockResolvedValue({ text: "ok" });
    const chain = await fixture(generate, { list: async () => listed });
    expect(chain.available()).toBe(false);
    expect(chain.status().reason).toBeDefined();
    const owner = new AbortController();
    await expect(chain.run("prompt", identity, owner.signal)).rejects.toMatchObject({
      attempts: [],
    });
    expect(generate).not.toHaveBeenCalled();
    const event = {
      async *subscribe(options) {
        expect(options).toEqual({ types: ["model.updated"], signal: owner.signal });
        listed = [terra];
        yield;
        expect(chain.status().available).toEqual([terraRef]);
        listed = [];
        yield;
      },
    } satisfies Parameters<typeof watchModels>[0];
    await watchModels(event, chain, owner.signal);
    expect(chain.available()).toBe(false);
    expect(chain.status().available).toEqual([]);
  });

  it("B47: sends medium as an OpenAI variant and omits the variant for Haiku", async () => {
    const generate = vi
      .fn<Deps["generate"]>()
      .mockRejectedValueOnce(new Error("first model failed"))
      .mockResolvedValueOnce({ text: "ok" });
    const chain = await fixture(generate, { list: async () => [terra, haiku] });
    await chain.run("prompt", identity, new AbortController().signal);
    expect(generate.mock.calls.map(([{ model }]) => model)).toEqual([
      { providerID: "openai", id: "gpt-6.1-terra", variant: "medium" },
      { providerID: "claude-agent", id: "haiku" },
    ]);
  });

  it.each([
    { _tag: "Generate.ModelNotFoundError" },
    { _tag: "Generate.ProviderRequestError", reason: "rate_limit", status: 429 },
    { _tag: "Generate.ProviderRequestError", reason: "overloaded", status: 503 },
    { _tag: "Generate.ProviderRequestError", reason: "provider", status: 500 },
    undefined,
  ])("B43: retries transient failure %j at 1s and 4s before failover", async (error) => {
    const generate = vi.fn<Deps["generate"]>(async ({ model }) => {
      if (model.id === luna.id) return { text: "next" };
      if (error) throw { ...error, message: "failed" };
      return { text: "  " };
    });
    const chain = await fixture(generate);
    const served = await chain.run("prompt", identity, new AbortController().signal);
    expect(served).toMatchObject({ model: lunaRef, value: "next" });
    expect(
      served.attempts.map(({ model, kind, tag, reason, status }) => ({
        model,
        kind,
        tag,
        reason,
        status,
      })),
    ).toEqual(
      Array.from({ length: 3 }, () => ({
        model: terraRef,
        kind: "transient",
        tag: error?._tag,
        reason: error?.reason,
        status: error?.status,
      })),
    );
    expect(sleep.mock.calls.map(([ms]) => ms)).toEqual([1_000, 4_000]);
    expect(generate).toHaveBeenCalledTimes(4);
  });

  it.each([
    { _tag: "Generate.ProviderRequestError", reason: "authentication" },
    { _tag: "Generate.ProviderRequestError", reason: "invalid_request" },
    { _tag: "Generate.ProviderRequestError", reason: "content_filter" },
    { _tag: "Generate.InvalidRequestError" },
    { _tag: "Generate.UnsupportedModelError" },
    { _tag: "Generate.UnavailableError" },
    { _tag: "SchemaError" },
    new Error("untagged failure"),
    new DOMException("untagged abort from host", "AbortError"),
  ])("B43: fails over immediately on a permanent error %j", async (error) => {
    const generate = vi
      .fn<Deps["generate"]>()
      .mockRejectedValueOnce(error)
      .mockResolvedValueOnce({ text: "ok" });
    const chain = await fixture(generate);
    expect(await chain.run("prompt", identity, new AbortController().signal)).toMatchObject({
      model: lunaRef,
      attempts: [{ model: terraRef, kind: "permanent" }],
    });
    expect(sleep).not.toHaveBeenCalled();
    expect(generate).toHaveBeenCalledTimes(2);
  });

  it("B43: ModelNotFoundError on a cold host retries successfully without dropping the model", async () => {
    const generate = vi
      .fn<Deps["generate"]>()
      .mockRejectedValueOnce({ _tag: "Generate.ModelNotFoundError" })
      .mockResolvedValueOnce({ text: "ok" });
    const chain = await fixture(generate);
    expect(await chain.run("prompt", identity, new AbortController().signal)).toMatchObject({
      model: terraRef,
      attempts: [{ model: terraRef, kind: "transient", tag: "Generate.ModelNotFoundError" }],
    });
    expect(chain.status().available).toContain(terraRef);
    expect(sleep.mock.calls.map(([ms]) => ms)).toEqual([1_000]);
  });

  it("B43: unparseable output skips directly to the next candidate", async () => {
    const generate = vi
      .fn<Deps["generate"]>()
      .mockResolvedValueOnce({ text: "unusable" })
      .mockResolvedValueOnce({ text: "ok" });
    const chain = await fixture(generate);
    expect(
      await chain.run(
        "prompt",
        (text) => (text === "ok" ? text : undefined),
        new AbortController().signal,
      ),
    ).toMatchObject({ model: lunaRef, attempts: [{ model: terraRef, kind: "unusable" }] });
    expect(sleep).not.toHaveBeenCalled();
  });

  it("B42/B43: each attempt gets a 120s deadline and timeout fails over without retry", async () => {
    const first = new AbortController();
    const second = new AbortController();
    const timeout = vi.fn().mockReturnValueOnce(first.signal).mockReturnValueOnce(second.signal);
    const generate = vi
      .fn<Deps["generate"]>()
      .mockImplementationOnce(async (_, { signal }) => {
        first.abort();
        expect(signal.aborted).toBe(true);
        throw new Error("All fibers interrupted without error");
      })
      .mockImplementationOnce(async (_, { signal }) => {
        expect(signal.aborted).toBe(false);
        return { text: "ok" };
      });
    const chain = await fixture(generate, { timeout });
    expect(await chain.run("prompt", identity, new AbortController().signal)).toMatchObject({
      model: lunaRef,
      attempts: [{ model: terraRef, kind: "timeout" }],
    });
    expect(timeout.mock.calls).toEqual([[120_000], [120_000]]);
    expect(sleep).not.toHaveBeenCalled();
  });

  it.each(["generate", "sleep"])(
    "B42: owner abort reaches %s and stops without a chain failure",
    async (stage) => {
      const owner = new AbortController();
      const reason = new Error("session disposed");
      const generate = vi.fn<Deps["generate"]>(async (_, { signal }) => {
        if (stage === "generate") {
          owner.abort(reason);
          expect(signal.reason).toBe(reason);
        }
        throw { _tag: "Generate.ModelNotFoundError" };
      });
      const chain = await fixture(generate);
      sleep.mockImplementationOnce(async (_, signal) => {
        owner.abort(reason);
        expect(signal.reason).toBe(reason);
        throw new Error("aborted");
      });
      await expect(chain.run("prompt", identity, owner.signal)).rejects.toBe(reason);
      expect(generate).toHaveBeenCalledTimes(1);
      expect(sleep).toHaveBeenCalledTimes(stage === "generate" ? 0 : 1);
    },
  );

  it("B46: chain exhaustion preserves every attempt for the status consumer", async () => {
    const generate = vi.fn<Deps["generate"]>().mockRejectedValue({
      _tag: "Generate.ProviderRequestError",
      reason: "authentication",
      status: 401,
    });
    const chain = await fixture(generate);
    await expect(chain.run("prompt", identity, new AbortController().signal)).rejects.toMatchObject(
      {
        attempts: [terraRef, lunaRef].map((model) =>
          expect.objectContaining({
            model,
            kind: "permanent",
            tag: "Generate.ProviderRequestError",
            reason: "authentication",
            status: 401,
          }),
        ),
      },
    );
  });
});
