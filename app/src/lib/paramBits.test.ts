import { describe, expect, it } from "vitest";
import { writeBit } from "./paramBits";

describe("writeBit", () => {
  /** A vehicle that answers when told to; the app knows its value only then. */
  function slow(start: number) {
    let shown = start;
    const sent: number[] = [];
    const answers: ((ok: boolean) => void)[] = [];
    const write = (v: number) => {
      sent.push(v);
      return new Promise<number | undefined>((r) => answers.push((ok) => (ok && (shown = v), r(ok ? v : undefined))));
    };
    const settle = () => new Promise((r) => setTimeout(r));
    return { sent, answers, settle, set: (key: string, bit: number, on: boolean) => writeBit(key, bit, on, () => shown, write) };
  }

  it("keeps the first bit when a second is set before the vehicle answered", async () => {
    const v = slow(4);
    void v.set("1:FENCE_TYPE", 0, true);
    const second = v.set("1:FENCE_TYPE", 1, true);
    await v.settle();
    expect(v.sent).toEqual([5]);
    v.answers[0](true);
    await v.settle();
    expect(v.sent).toEqual([5, 7]);
    v.answers[1](true);
    expect(await second).toBe(7);
  });

  it("starts from the vehicle's value when the first write failed, and never waits for another vehicle", async () => {
    const v = slow(4);
    void v.set("1:FENCE_TYPE", 0, true);
    void v.set("1:FENCE_TYPE", 1, true);
    void v.set("2:FENCE_TYPE", 3, true);
    await v.settle();
    expect(v.sent).toEqual([5, 12]);
    v.answers[0](false);
    await v.settle();
    expect(v.sent).toEqual([5, 12, 6]);
  });
});
