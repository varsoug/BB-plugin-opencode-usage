import assert from "node:assert/strict";
import { afterEach, before, describe, it } from "node:test";
import { JSDOM } from "jsdom";
import { act } from "@testing-library/react";
import type { ComponentType } from "react";
import type { ExperimentalSidebarFooterDisclosureProps } from "@get-bb/plugin-sdk/app";

const dom = new JSDOM("<!doctype html><html><body></body></html>", {
  url: "http://localhost/",
});

for (const key of [
  "window",
  "document",
  "navigator",
  "HTMLElement",
  "Element",
  "Node",
  "Event",
  "MouseEvent",
  "MutationObserver",
  "getComputedStyle",
  "localStorage",
  "CustomEvent",
  "DocumentFragment",
  "HTMLInputElement",
  "HTMLButtonElement",
  "HTMLSpanElement",
  "SVGElement",
  "requestAnimationFrame",
  "cancelAnimationFrame",
]) {
  if (key in dom.window) {
    Object.defineProperty(globalThis, key, {
      value: (dom.window as unknown as Record<string, unknown>)[key],
      configurable: true,
      writable: true,
    });
  }
}
(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

type DisclosureRegistration = {
  id: string;
  label: string;
  icon: string;
  kind: string;
  component: ComponentType<ExperimentalSidebarFooterDisclosureProps>;
};

type LoadedApp = {
  experimentalSidebarFooterItems: unknown[];
};

type RpcCall = { method: string; input: unknown };

type RenderedSlot = {
  inspection: { rpcCalls: RpcCall[] };
  lifecycle: { unmount(): void };
};

type RenderOptions = {
  rpc: Record<string, (input: unknown) => unknown>;
  experimental_rpcContract: unknown;
};

type Harness = {
  loadPluginApp(source: () => Promise<unknown>): Promise<LoadedApp>;
  renderSlot(
    registration: { component: DisclosureRegistration["component"] },
    props: ExperimentalSidebarFooterDisclosureProps,
    options: RenderOptions,
  ): RenderedSlot;
};

let harness: Harness;
let rpcContract: unknown;

const nativeSetInterval = dom.window.setInterval.bind(dom.window);
const nativeClearInterval = dom.window.clearInterval.bind(dom.window);
let intervalCallbacks: Array<{ callback: () => void; ms: number }>;

function fakeSetInterval(callback: () => void, ms = 0): number {
  intervalCallbacks.push({ callback, ms });
  return intervalCallbacks.length;
}

function fakeClearInterval(id: number): void {
  const index = id - 1;
  if (index >= 0 && index < intervalCallbacks.length) {
    intervalCallbacks[index] = { callback: () => {}, ms: -1 };
  }
}

function flush(): Promise<void> {
  return act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

async function waitForText(text: string, timeoutMs = 1000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (document.body.textContent?.includes(text)) return;
    await flush();
  }
  assert.fail(
    `Text ${JSON.stringify(text)} did not appear within ${timeoutMs}ms`,
  );
}

function makeResult(
  models: Array<Record<string, unknown>>,
  overrides: Record<string, unknown> = {},
) {
  return { models, checking: false, ...overrides };
}

function limitedModel() {
  return {
    id: "limited-1",
    name: "Limited model",
    status: "limited",
    remaining: 0,
    limit: 100,
    resetAt: Date.now() + 60_000,
    checkedAt: Date.now(),
    nextAt: Date.now() + 60_000,
    detail: "rate limited",
  };
}

function availableModel() {
  return {
    id: "available-1",
    name: "Available model",
    status: "available",
    remaining: 10,
    limit: 100,
    checkedAt: Date.now(),
    nextAt: Date.now() + 60_000,
  };
}

function localModel(id: string, name: string, local24h: number) {
  return {
    id,
    name,
    status: "available",
    source: "local",
    local24h,
    checkedAt: Date.now(),
    nextAt: Date.now() + 60_000,
  };
}

function timedLimitedModel(id: string, name: string, nextAt: number) {
  return {
    id,
    name,
    status: "limited",
    source: "probe",
    remaining: 0,
    limit: 50,
    checkedAt: Date.now(),
    nextAt,
    resetAt: nextAt,
  };
}

function rowText(name: string): string {
  const rows = Array.from(document.querySelectorAll("li"));
  const row = rows.find((candidate) => candidate.textContent?.includes(name));
  assert.ok(row, `model row ${JSON.stringify(name)} must be rendered`);
  return row.textContent ?? "";
}

before(async () => {
  const sdk = await import("@get-bb/plugin-sdk/testing/app");
  harness = sdk as unknown as Harness;
  ({ rpcContract } = (await import("../server.ts")) as {
    rpcContract: unknown;
  });
});

afterEach(() => {
  dom.window.setInterval = nativeSetInterval;
  dom.window.clearInterval = nativeClearInterval;
  document.body.innerHTML = "";
});

describe("app.tsx sidebar footer usage disclosure", () => {
  async function loadRegistration(): Promise<DisclosureRegistration> {
    const app = await harness.loadPluginApp(() => import("../app.tsx"));
    const items = app.experimentalSidebarFooterItems;
    assert.equal(items.length, 1, "expected exactly one sidebar footer item");
    const [item] = items as DisclosureRegistration[];
    assert.equal(item.id, "opencode-usage");
    assert.equal(item.kind, "disclosure");
    assert.equal(item.label, "OpenCode Usage");
    assert.equal(item.icon, "opencode-usage/opencode");
    assert.equal(
      typeof item.component,
      "function",
      "disclosure must provide a component",
    );
    return item;
  }

  it("registers a single OpenCode usage footer disclosure", async () => {
    assert.ok(await loadRegistration());
  });

  it("calls usage on open and renders limited/available models without calling refresh", async () => {
    const registration = await loadRegistration();
    const result = makeResult([limitedModel(), availableModel()]);
    let usageCalls = 0;
    let refreshCalls = 0;
    const slot = harness.renderSlot(
      registration,
      { dismiss() {} },
      {
        rpc: {
          usage: () => {
            usageCalls++;
            return result;
          },
          refresh: () => {
            refreshCalls++;
            return result;
          },
        },
        experimental_rpcContract: rpcContract,
      },
    );

    try {
      await flush();
      assert.equal(usageCalls, 1, "open must call usage exactly once");
      assert.equal(refreshCalls, 0, "open must not call refresh");
      assert.deepEqual(slot.inspection.rpcCalls, [
        { method: "usage", input: null },
      ]);

      const text = document.body.textContent ?? "";
      assert.match(text, /OpenCode Usage/);
      assert.doesNotMatch(text, /OpenCode Zen/);
      assert.match(text, /Limited model/);
      assert.match(text, /Limited/);
      assert.match(text, /Available model/);
      assert.match(text, /Available/);
      assert.match(text, /1 of 2 free models available/);

      assert.ok(
        document.querySelector('button[aria-label="Close"]'),
        "close button must be present",
      );
    } finally {
      slot.lifecycle.unmount();
      await flush();
    }
  });

  it("polls usage while open without calling refresh", async () => {
    const registration = await loadRegistration();
    intervalCallbacks = [];
    dom.window.setInterval = fakeSetInterval as typeof dom.window.setInterval;
    dom.window.clearInterval =
      fakeClearInterval as typeof dom.window.clearInterval;
    let usageCalls = 0;
    const result = makeResult([limitedModel(), availableModel()]);
    const slot = harness.renderSlot(
      registration,
      { dismiss() {} },
      {
        rpc: {
          usage: () => {
            usageCalls++;
            return result;
          },
          refresh: () => {
            assert.fail("refresh must not be called by polling");
          },
        },
        experimental_rpcContract: rpcContract,
      },
    );

    try {
      await flush();
      assert.equal(usageCalls, 1, "open must call usage once");
      const polls = intervalCallbacks.filter(({ ms }) => ms > 0 && ms !== 1000);
      assert.ok(polls.length >= 1, "component must install a polling interval");
      const poll = polls[polls.length - 1].callback;

      await act(async () => {
        poll();
        await Promise.resolve();
        await Promise.resolve();
      });
      assert.equal(usageCalls, 2, "poll must call usage again");
      assert.deepEqual(slot.inspection.rpcCalls, [
        { method: "usage", input: null },
        { method: "usage", input: null },
      ]);
    } finally {
      slot.lifecycle.unmount();
      await flush();
    }
  });

  it("shows local activity with source labels, sorted statuses and the earliest retry", async () => {
    const registration = await loadRegistration();
    const now = Date.now();
    const result = makeResult([
      timedLimitedModel("late", "Late limited", now + 180_000),
      {
        id: "unknown-1",
        name: "Unknown model",
        status: "unknown",
        checkedAt: now,
        nextAt: now + 60_000,
      },
      {
        ...localModel("local-1", "Local model", 42),
        localRequests24h: 84,
      },
      timedLimitedModel("early", "Early limited", now + 30_000),
    ]);
    const slot = harness.renderSlot(
      registration,
      { dismiss() {} },
      {
        rpc: {
          usage: () => result,
          refresh: () => result,
        },
        experimental_rpcContract: rpcContract,
      },
    );

    try {
      await flush();
      await waitForText("Local model");

      const localText = rowText("Local model");
      assert.match(localText, /OpenCode/);
      assert.match(localText, /24h · 42 replies/);
      assert.match(localText, /24h · 84 requests/);
      const localRow = Array.from(document.querySelectorAll("li")).find(
        (row) => row.textContent?.includes("Local model"),
      );
      assert.ok(localRow);
      const localActivity = Array.from(localRow.querySelectorAll("span")).find(
        (span) => span.textContent?.includes("24h · 42 replies"),
      );
      assert.equal(
        localActivity?.getAttribute("title"),
        "Local OpenCode assistant messages in the last 24 hours. Activity count, not a quota.",
      );
      const localRequests = Array.from(localRow.querySelectorAll("span")).find(
        (span) => span.textContent?.includes("24h · 84 requests"),
      );
      assert.equal(
        localRequests?.getAttribute("title"),
        "Local OpenCode generation steps in the last 24 hours, including compaction. Lower-bound activity, not a quota.",
      );
      assert.doesNotMatch(localText, /rate limited/);
      assert.match(rowText("Early limited"), /Probe/);
      assert.match(rowText("Late limited"), /Probe/);

      assert.deepEqual(
        Array.from(document.querySelectorAll("li")).map(
          (row) => row.querySelector("span[title]")?.getAttribute("title") ?? "",
        ),
        [
          "Local model · local-1 · OpenCode",
          "Early limited · early · Probe",
          "Late limited · late · Probe",
          "Unknown model · unknown-1 · Probe",
        ],
      );
      assert.match(
        document.body.textContent ?? "",
        /Retry\s+\d{1,2}:\d{2}:\d{2}/,
      );
    } finally {
      slot.lifecycle.unmount();
      await flush();
    }
  });

  it("shows the confirmed local limit taxonomy", async () => {
    const registration = await loadRegistration();
    const result = makeResult([
      {
        ...localModel("free", "Free limited", 0),
        status: "limited",
        limitKind: "free",
      },
      {
        ...localModel("rate", "Rate limited", 0),
        status: "limited",
        limitKind: "rate",
      },
      {
        ...localModel("unknown", "Legacy limited", 0),
        status: "limited",
        limitKind: "unknown",
      },
    ]);
    const slot = harness.renderSlot(
      registration,
      { dismiss() {} },
      {
        rpc: { usage: () => result, refresh: () => result },
        experimental_rpcContract: rpcContract,
      },
    );
    try {
      await flush();
      await waitForText("Free limited");
      assert.match(rowText("Free limited"), /Free limit/);
      assert.match(rowText("Rate limited"), /Rate limit/);
      assert.match(rowText("Legacy limited"), /Rate limit unconfirmed/);
    } finally {
      slot.lifecycle.unmount();
      await flush();
    }
  });

  it("uses server refreshAt for cooldown across reopen", async () => {
    const registration = await loadRegistration();
    const now = Date.now();
    const result = makeResult([localModel("local-1", "Local model", 42)], {
      refreshAt: now + 30_000,
    });
    const slot = harness.renderSlot(
      registration,
      { dismiss() {} },
      {
        rpc: { usage: () => result, refresh: () => result },
        experimental_rpcContract: rpcContract,
      },
    );
    try {
      await flush();
      await waitForText("Local model");
      const refreshButton = document.querySelector(
        "button[aria-label^='Retry in']",
      );
      assert.ok(refreshButton, "server refresh cooldown must disable refresh");
      assert.ok(
        refreshButton instanceof dom.window.HTMLButtonElement &&
          refreshButton.disabled,
        "server refresh cooldown must disable refresh",
      );
    } finally {
      slot.lifecycle.unmount();
      await flush();
    }
  });

  it("does not drop a refresh click while a usage poll is in flight", async () => {
    const registration = await loadRegistration();
    const initial = makeResult([limitedModel(), availableModel()]);
    const refreshed = makeResult([availableModel()]);
    let resolveUsage!: (value: ReturnType<typeof makeResult>) => void;
    const pending = new Promise<ReturnType<typeof makeResult>>((resolve) => {
      resolveUsage = resolve;
    });
    let usageCalls = 0;
    let refreshCalls = 0;
    const slot = harness.renderSlot(
      registration,
      { dismiss() {} },
      {
        rpc: {
          usage: () => {
            usageCalls++;
            return usageCalls === 1 ? pending : initial;
          },
          refresh: () => {
            refreshCalls++;
            return refreshed;
          },
        },
        experimental_rpcContract: rpcContract,
      },
    );

    try {
      await flush();
      assert.equal(usageCalls, 1);
      const refreshButton = document.querySelector(
        'button[aria-label="Refresh"]',
      );
      assert.ok(refreshButton, "refresh button must be present");

      await act(async () => {
        refreshButton!.dispatchEvent(
          new dom.window.MouseEvent("click", { bubbles: true }),
        );
        await Promise.resolve();
        await Promise.resolve();
      });
      assert.equal(refreshCalls, 0, "refresh must wait for the in-flight call");

      await act(async () => {
        resolveUsage(initial);
        await pending;
        await Promise.resolve();
        await Promise.resolve();
      });
      assert.equal(
        refreshCalls,
        1,
        "refresh must still run after the in-flight usage call",
      );
      assert.match(document.body.textContent ?? "", /Available model/);
      assert.doesNotMatch(document.body.textContent ?? "", /Limited model/);
    } finally {
      slot.lifecycle.unmount();
      await flush();
    }
  });

  it("calls refresh when the refresh button is clicked", async () => {
    const registration = await loadRegistration();
    const initial = makeResult([limitedModel(), availableModel()]);
    const refreshed = makeResult([availableModel()], { checking: false });
    let usageCalls = 0;
    let refreshCalls = 0;
    const slot = harness.renderSlot(
      registration,
      { dismiss() {} },
      {
        rpc: {
          usage: () => {
            usageCalls++;
            return initial;
          },
          refresh: () => {
            refreshCalls++;
            return refreshed;
          },
        },
        experimental_rpcContract: rpcContract,
      },
    );

    try {
      await flush();
      await waitForText("Limited model");
      const refreshButton = document.querySelector(
        'button[aria-label="Refresh"]',
      );
      assert.ok(refreshButton, "refresh button must be present");

      await act(async () => {
        refreshButton!.dispatchEvent(
          new dom.window.MouseEvent("click", { bubbles: true }),
        );
        await Promise.resolve();
        await Promise.resolve();
      });

      assert.equal(
        usageCalls,
        1,
        "refresh click must not call usage when no poll fires",
      );
      assert.equal(
        refreshCalls,
        1,
        "refresh click must call refresh exactly once",
      );
      assert.deepEqual(slot.inspection.rpcCalls, [
        { method: "usage", input: null },
        { method: "refresh", input: null },
      ]);
      const text = document.body.textContent ?? "";
      assert.match(text, /Available model/);
      assert.doesNotMatch(text, /Limited model/);
    } finally {
      slot.lifecycle.unmount();
      await flush();
    }
  });
});
