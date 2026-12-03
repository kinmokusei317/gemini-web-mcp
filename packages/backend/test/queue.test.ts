import { describe, expect, it } from "vitest";
import { QueueCancelledError, SerialQueue } from "../src/queue.js";

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

describe("SerialQueue", () => {
  it("runs concurrent tasks in strict FIFO order without overlap", async () => {
    const queue = new SerialQueue();
    const events: string[] = [];

    const p1 = queue.enqueue("t1", async () => {
      events.push("start:t1");
      await sleep(30);
      events.push("end:t1");
      return 1;
    });

    const p2 = queue.enqueue("t2", async () => {
      events.push("start:t2");
      await sleep(10);
      events.push("end:t2");
      return 2;
    });

    const p3 = queue.enqueue("t3", async () => {
      events.push("start:t3");
      events.push("end:t3");
      return 3;
    });

    expect(await Promise.all([p1, p2, p3])).toEqual([1, 2, 3]);
    expect(events).toEqual([
      "start:t1",
      "end:t1",
      "start:t2",
      "end:t2",
      "start:t3",
      "end:t3"
    ]);
    expect(queue.getState()).toEqual({ activeId: null, pendingCount: 0 });
  });

  it("isolates task failures so later tasks continue", async () => {
    const queue = new SerialQueue();

    const failing = queue.enqueue("fail", async () => {
      throw new Error("boom");
    });

    const succeeding = queue.enqueue("ok", async () => "recovered");

    await expect(failing).rejects.toThrow("boom");
    await expect(succeeding).resolves.toBe("recovered");
  });

  it("supports cancelling active and waiting tasks", async () => {
    const queue = new SerialQueue();
    let activeAborted = false;

    const first = queue.enqueue("active", (signal) => {
      return new Promise<string>((_resolve, reject) => {
        signal.addEventListener("abort", () => {
          activeAborted = true;
          reject(new QueueCancelledError("stopped active"));
        });
      });
    });

    const second = queue.enqueue("waiting", async () => "should-not-run");
    const third = queue.enqueue("third", async () => "still-runs");

    expect(queue.getState().pendingCount).toBe(2);
    expect(queue.cancel("waiting", "dropped waiting")).toBe(true);
    expect(queue.cancel("active", "dropped active")).toBe(true);

    await expect(second).rejects.toThrow("dropped waiting");
    await expect(first).rejects.toThrow("stopped active");
    expect(activeAborted).toBe(true);
    await expect(third).resolves.toBe("still-runs");
  });
});
