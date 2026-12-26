import assert from "node:assert/strict";
import { createSocket } from "node:dgram";
import { describe, it } from "node:test";

import { udpSender } from "../../src/observability/node.js";
import { combineExporters, noopExporter, noopMetrics } from "../../src/observability/noop.js";
import { createStatsdExporter, formatStatsdLines } from "../../src/observability/statsd.js";
import type { AcceptedSample, MetricDefinition } from "../../src/observability/types.js";
import { RecordingSender } from "./fakes.js";
import { TEST_DEFINITIONS, testRegistry } from "./support.js";

function definition(name: string): MetricDefinition {
  const found = TEST_DEFINITIONS.find((entry) => entry.name === name);
  assert.ok(found);
  return found;
}

function sample(
  name: string,
  op: AcceptedSample["op"],
  value: number,
  labels: Record<string, string> = {},
): AcceptedSample {
  return { definition: definition(name), op, value, labels };
}

describe("formatStatsdLines", () => {
  it("writes DogStatsD counters, gauges and histograms with tags", () => {
    const labels = { kind: "run.fixer", outcome: "done" };
    assert.deepEqual(
      formatStatsdLines(sample("hail_things_total", "inc", 2, labels), "dogstatsd"),
      ["hail_things_total:2|c|#kind:run.fixer,outcome:done"],
    );
    assert.deepEqual(
      formatStatsdLines(sample("hail_depth", "set", 7, { kind: "push" }), "dogstatsd"),
      ["hail_depth:7|g|#kind:push"],
    );
    assert.deepEqual(
      formatStatsdLines(sample("hail_wait_seconds", "observe", 1.5, { kind: "push" }), "dogstatsd"),
      ["hail_wait_seconds:1.5|h|#kind:push"],
    );
  });

  it("leaves out empty tags and neutralises characters that would break a tag", () => {
    assert.deepEqual(
      formatStatsdLines(
        sample("hail_things_total", "inc", 1, { kind: "", outcome: "a,b|c#d" }),
        "dogstatsd",
      ),
      ["hail_things_total:1|c|#outcome:a_b_c_d"],
    );
    assert.deepEqual(formatStatsdLines(sample("hail_plain_total", "inc", 1), "dogstatsd"), [
      "hail_plain_total:1|c",
    ]);
  });

  it("writes plain StatsD with label values as name segments and seconds as millisecond timers", () => {
    assert.deepEqual(
      formatStatsdLines(
        sample("hail_things_total", "inc", 1, { kind: "run.fixer", outcome: "" }),
        "statsd",
      ),
      ["hail_things_total.run_fixer.none:1|c"],
    );
    assert.deepEqual(
      formatStatsdLines(sample("hail_wait_seconds", "observe", 1.5, { kind: "push" }), "statsd"),
      ["hail_wait_seconds.push:1500|ms"],
    );
  });

  it("resets a gauge before a negative value, which the protocol would read as a change", () => {
    assert.deepEqual(
      formatStatsdLines(sample("hail_depth", "set", -3, { kind: "push" }), "statsd"),
      ["hail_depth.push:0|g", "hail_depth.push:-3|g"],
    );
  });

  it("puts the configured prefix in place of the leading name", () => {
    const [line] = formatStatsdLines(sample("hail_plain_total", "inc", 1), "statsd", "bots.$&");
    assert.equal(line, "bots.$&_plain_total:1|c");
  });

  it("never writes exponent notation", () => {
    const [line] = formatStatsdLines(sample("hail_plain_total", "inc", 0.0000001234), "dogstatsd");
    assert.equal(line, "hail_plain_total:0|c");
  });
});

describe("createStatsdExporter", () => {
  it("sends what the registry accepted, packed into one datagram on flush", async () => {
    const sender = new RecordingSender();
    const exporter = createStatsdExporter({ sender, dialect: "dogstatsd" });
    const { registry } = testRegistry({ onSample: exporter.onSample });
    registry.inc("hail_things_total", { kind: "push", outcome: "done", pr: "7" });
    registry.inc("hail_missing_total");
    registry.replace("hail_depth", [{ labels: { kind: "push" }, value: 4 }]);
    assert.deepEqual(sender.packets, []);
    await exporter.flush();
    assert.deepEqual(sender.packets, [
      "hail_things_total:1|c|#kind:push,outcome:done\nhail_depth:4|g|#kind:push",
    ]);
    await exporter.flush();
    assert.equal(sender.packets.length, 1);
  });

  it("never exceeds the datagram size", async () => {
    const sender = new RecordingSender();
    const exporter = createStatsdExporter({ sender, dialect: "dogstatsd", maxPacketBytes: 64 });
    for (let i = 0; i < 10; i += 1) exporter.onSample(sample("hail_plain_total", "inc", 1));
    await exporter.flush();
    assert.equal(sender.packets.join("\n").split("\n").length, 10);
    assert.ok(sender.packets.length > 1);
    for (const packet of sender.packets) assert.ok(Buffer.byteLength(packet) <= 64, packet);
  });

  it("ignores a sender that throws", async () => {
    const exporter = createStatsdExporter({
      dialect: "statsd",
      sender: {
        send: () => {
          throw new Error("socket closed");
        },
        close: () => Promise.resolve(),
      },
    });
    exporter.onSample(sample("hail_plain_total", "inc", 1));
    await exporter.flush();
  });
});

describe("udpSender", () => {
  it("delivers what was sent right before the close", async () => {
    const receiver = createSocket("udp4");
    try {
      const port = await new Promise<number>((resolve) => {
        receiver.bind(0, "127.0.0.1", () => {
          resolve(receiver.address().port);
        });
      });
      const received = new Promise<string>((resolve) => {
        receiver.once("message", (message) => {
          resolve(message.toString("utf8"));
        });
      });
      const sender = udpSender("localhost", port);
      sender.send(Buffer.from("last"));
      await sender.close();
      assert.equal(await received, "last");
    } finally {
      receiver.close();
    }
  });

  it("delivers a datagram on the loopback interface and closes cleanly", async () => {
    const receiver = createSocket("udp4");
    try {
      const port = await new Promise<number>((resolve, reject) => {
        receiver.once("error", reject);
        receiver.bind(0, "127.0.0.1", () => {
          resolve(receiver.address().port);
        });
      });
      const received = new Promise<string>((resolve) => {
        receiver.once("message", (message) => {
          resolve(message.toString("utf8"));
        });
      });
      const sender = udpSender("127.0.0.1", port);
      sender.send(Buffer.from("hail_plain_total:1|c"));
      assert.equal(await received, "hail_plain_total:1|c");
      await sender.close();
      await sender.close();
      sender.send(Buffer.from("ignored after close"));
    } finally {
      await new Promise<void>((resolve) => {
        receiver.close(() => {
          resolve();
        });
      });
    }
  });
});

describe("the none backend", () => {
  it("records nothing and flushes nothing", async () => {
    noopMetrics.inc("hail_plain_total");
    noopMetrics.set("hail_depth", 1);
    noopMetrics.observe("hail_wait_seconds", 1);
    noopMetrics.replace("hail_depth", []);
    await noopExporter.flush();
  });

  it("combines exporters so one failure does not stop the others", async () => {
    let flushed = 0;
    await combineExporters([
      { flush: () => Promise.reject(new Error("down")) },
      {
        flush: () => {
          flushed += 1;
          return Promise.resolve();
        },
      },
    ]).flush();
    assert.equal(flushed, 1);
  });
});
