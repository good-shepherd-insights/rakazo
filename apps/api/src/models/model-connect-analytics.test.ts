import type { Actor } from "@rakazo/contracts";
import { MODEL_KEY_REJECTED_ERROR } from "@rakazo/contracts";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { RouterDeps } from "../router.js";
import {
  modelConnectErrorKind,
  modelConnectProperties,
  startModelConnect,
} from "./model-connect-analytics.js";

const modelSetup = vi.hoisted(() => vi.fn());
vi.mock("../routes/shared.js", () => ({ modelSetup }));

const actor = { userId: "user-1", spaceId: "space-1" } as Actor;

describe("model connect analytics", () => {
  beforeEach(() => modelSetup.mockReset());

  it("sends registry provider ids and never an unknown provider", () => {
    expect(modelConnectProperties("openai", "api_key")).toEqual({
      method: "api_key",
      provider: "openai",
    });
    expect(modelConnectProperties("https://private.example.test", "api_key")).toEqual({
      method: "api_key",
    });
    expect(modelConnectProperties(undefined, "api_key")).toEqual({ method: "api_key" });
  });

  it("reduces failures to a coarse kind", () => {
    expect(modelConnectErrorKind(new Error(MODEL_KEY_REJECTED_ERROR))).toBe("auth");
    expect(modelConnectErrorKind(new Error('429: {"error":{"message":"rate limit"}}'))).toBe(
      "rate",
    );
    expect(modelConnectErrorKind(new Error("Could not verify the API key. Try again."))).toBe(
      "other",
    );
    expect(modelConnectErrorKind("not an error")).toBe("other");
  });

  function measuredDeps(starts = 0) {
    const capture = vi.fn();
    let count = starts;
    const update = vi.fn(async () => ({ modelConnectStarts: ++count }));
    const deps = {
      analytics: { capture, setPersonProperties: vi.fn(), flush: async () => undefined },
      prisma: { user: { update } },
    } as unknown as RouterDeps;
    return { deps, capture, update };
  }

  it("numbers each try and carries the app on its events", async () => {
    const { deps, capture } = measuredDeps(1);
    modelSetup.mockResolvedValue({ needsModel: true });

    const started = await startModelConnect(deps, actor, "api_key", "openai", {
      surface: "android",
      appVersion: "1.0.17+ee3d3f95",
    });
    started.record("openai", { name: "model_connected" });

    const tried = { method: "api_key", provider: "openai", surface: "android", attempt: 2 };
    expect(capture.mock.calls).toEqual([
      ["user-1", { name: "model_connect_started", ...tried, appVersion: "1.0.17+ee3d3f95" }],
      ["user-1", { name: "model_connected", ...tried }],
    ]);
  });

  it("neither counts nor measures a try by someone who already has a model, or when that is unknown", async () => {
    const { deps, capture, update } = measuredDeps();
    modelSetup.mockResolvedValueOnce({ needsModel: false });
    modelSetup.mockRejectedValueOnce(new Error("db unavailable"));

    for (let i = 0; i < 2; i++) {
      const started = await startModelConnect(deps, actor, "api_key", "openai", {
        surface: "web",
      });
      started.record("openai", { name: "model_connected" });
    }

    expect(update).not.toHaveBeenCalled();
    expect(capture).not.toHaveBeenCalled();
  });

  it("leaves out a try it could not number, so none starts without an outcome", async () => {
    const { deps, capture, update } = measuredDeps();
    modelSetup.mockResolvedValue({ needsModel: true });
    update.mockRejectedValueOnce(new Error("db unavailable"));

    const started = await startModelConnect(deps, actor, "api_key", "openai", {
      surface: "web",
    });
    started.record("openai", { name: "model_connected" });

    expect(capture).not.toHaveBeenCalled();
  });

  it("reduces a failed try to its kind and keeps the key out", async () => {
    const { deps, capture } = measuredDeps();
    modelSetup.mockResolvedValue({ needsModel: true });

    const started = await startModelConnect(deps, actor, "api_key", "openai", {});
    started.record("openai", {
      name: "model_connect_failed",
      error: new Error(`${MODEL_KEY_REJECTED_ERROR} sk-private`),
    });

    expect(capture.mock.calls[1]?.[1]).toEqual({
      name: "model_connect_failed",
      method: "api_key",
      provider: "openai",
      attempt: 1,
      errorKind: "other",
    });
    expect(JSON.stringify(capture.mock.calls)).not.toContain("sk-private");
  });
});
