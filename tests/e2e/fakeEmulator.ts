import type { Page } from "@playwright/test";

/**
 * Stand-in for the BasiliskII worker, so specs can cover everything around
 * a boot (Build & Run, reboots, the Console pane, pausing) without the disk
 * image, the ROM or a 30-second start-up. Everything on the main thread is
 * the real code; only the worker and the files it needs are faked.
 *
 * Boot N logs one Console line, "hello from boot N".
 */
export type FakeBoot = "ready" | "error" | "crash";

declare global {
  interface Window {
    /** What each boot does, in order; the last entry repeats. */
    cvmFakeBoots: FakeBoot[];
    cvmFakeWorkers: Array<{ terminated: boolean; disks: string[]; input: SharedArrayBuffer }>;
  }
}

export async function installFakeEmulator(
  page: Page,
  boots: FakeBoot[] = ["ready"],
): Promise<void> {
  await page.route("**/system755-vibe.dsk.json", (route) =>
    route.fulfill({
      json: { name: "system755-vibe", totalSize: 0, chunks: [], chunkSize: 262144 },
    }),
  );
  await page.route("**/emulator/BasiliskII.js", (route) => route.fulfill({ body: "" }));
  await page.addInitScript((plan: FakeBoot[]) => {
    localStorage.setItem("cvm-welcome-seen", "1");
    localStorage.setItem("cvm.buildExplainerSeen", "1");
    window.cvmFakeBoots = plan;
    window.cvmFakeWorkers = [];

    class FakeEmulatorWorker extends EventTarget {
      #state = {
        terminated: false,
        disks: [] as string[],
        input: new SharedArrayBuffer(400),
      };
      #number = window.cvmFakeWorkers.push(this.#state);

      #reply(data: unknown): void {
        setTimeout(() => {
          if (!this.#state.terminated) {
            this.dispatchEvent(new MessageEvent("message", { data }));
          }
        });
      }

      postMessage(message: { type: string; diskSpecs?: { name: string }[] }) {
        if (message.type === "start") {
          this.#state.disks = message.diskSpecs!.map((d) => d.name);
          const outcome =
            window.cvmFakeBoots[this.#number - 1] ?? window.cvmFakeBoots.at(-1);
          if (outcome === "error") {
            this.#reply({ type: "emulator_error", error: "fake ROM failure" });
          } else if (outcome === "crash") {
            setTimeout(() =>
              this.dispatchEvent(new ErrorEvent("error", { message: "fake crash" })),
            );
          } else {
            const screenWidth = 640;
            const screenHeight = 480;
            this.#reply({
              type: "emulator_handles",
              videoBuffer: new SharedArrayBuffer(screenWidth * screenHeight * 4),
              videoModeBuffer: new SharedArrayBuffer(40),
              inputBuffer: this.#state.input,
              inputBufferSize: 100,
              videoBufferSize: screenWidth * screenHeight * 4,
              screenWidth,
              screenHeight,
            });
            this.#reply({ type: "emulator_ready" });
            this.#reply({
              type: "console_data",
              bytes: new TextEncoder().encode(`hello from boot ${this.#number}\n`),
              reset: false,
            });
          }
        }
      }

      terminate(): void {
        this.#state.terminated = true;
      }
    }

    const RealWorker = window.Worker;
    window.Worker = new Proxy(RealWorker, {
      construct(target, args: [string | URL, WorkerOptions?]) {
        return args[1]?.name === "basilisk-worker"
          ? (new FakeEmulatorWorker() as unknown as Worker)
          : new target(...args);
      },
    });
  }, boots);
}

export async function buildAndRun(page: Page): Promise<void> {
  // The buttons are in the page before their handlers are attached; the
  // file tabs appear in the same step as the handlers.
  await page.locator("#cvm-pg-tabbar [role='tab']").first().waitFor();
  await page.locator("#cvm-pg-buildrun").click();
}
