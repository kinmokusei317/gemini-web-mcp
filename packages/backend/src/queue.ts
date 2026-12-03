export class QueueCancelledError extends Error {
  readonly code = "CANCELLED" as const;

  constructor(message = "The queued task was cancelled.") {
    super(message);
    this.name = "QueueCancelledError";
  }
}

interface PendingTask {
  id: string;
  controller: AbortController;
  task: (signal: AbortSignal) => Promise<unknown>;
  resolve: (value: unknown) => void;
  reject: (err: unknown) => void;
}

/**
 * Execute async tasks one at a time in FIFO order.
 */
export class SerialQueue {
  private activeTask: { id: string; controller: AbortController } | null = null;
  private readonly pending: PendingTask[] = [];
  private draining = false;

  /**
   * Add a task to the queue and wait for its completion.
   */
  enqueue<T>(id: string, task: (signal: AbortSignal) => Promise<T>): Promise<T> {
    const controller = new AbortController();
    return new Promise<T>((resolve, reject) => {
      this.pending.push({
        id,
        controller,
        task: task as (signal: AbortSignal) => Promise<unknown>,
        resolve: resolve as (value: unknown) => void,
        reject
      });
      void this.drain();
    });
  }

  /**
   * Cancel the active task or a queued task by ID.
   */
  cancel(id: string, reason = "Task cancelled by caller."): boolean {
    if (this.activeTask?.id === id) {
      this.activeTask.controller.abort(new QueueCancelledError(reason));
      return true;
    }

    const index = this.pending.findIndex((item) => item.id === id);
    if (index === -1) {
      return false;
    }

    const [removed] = this.pending.splice(index, 1);
    if (removed) {
      removed.controller.abort(new QueueCancelledError(reason));
      removed.reject(new QueueCancelledError(reason));
      return true;
    }

    return false;
  }

  /**
   * Cancel the active task and every queued task.
   */
  cancelAll(reason = "All queued tasks were cancelled."): void {
    if (this.activeTask) {
      this.activeTask.controller.abort(new QueueCancelledError(reason));
    }

    while (this.pending.length > 0) {
      const item = this.pending.shift();
      if (item) {
        item.controller.abort(new QueueCancelledError(reason));
        item.reject(new QueueCancelledError(reason));
      }
    }
  }

  /**
   * Return the active task ID and the count of waiting tasks.
   */
  getState(): { activeId: string | null; pendingCount: number } {
    return {
      activeId: this.activeTask?.id ?? null,
      pendingCount: this.pending.length
    };
  }

  private async drain(): Promise<void> {
    if (this.draining) {
      return;
    }

    this.draining = true;
    try {
      while (this.pending.length > 0) {
        const next = this.pending.shift();
        if (!next) {
          continue;
        }

        if (next.controller.signal.aborted) {
          next.reject(
            next.controller.signal.reason instanceof Error
              ? next.controller.signal.reason
              : new QueueCancelledError()
          );
          continue;
        }

        this.activeTask = { id: next.id, controller: next.controller };
        try {
          const result = await next.task(next.controller.signal);
          next.resolve(result);
        } catch (err) {
          next.reject(err);
        } finally {
          this.activeTask = null;
        }
      }
    } finally {
      this.draining = false;
    }
  }
}
