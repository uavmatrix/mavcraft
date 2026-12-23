// Bits of one parameter that each have their own switch.
import { withBit } from "./paramDocs";

/** The write under way per vehicle and parameter: the value it stores, or undefined when it doesn't get there. */
const under = new Map<string, Promise<number | undefined>>();

/**
 * Set or clear one bit. A second switch pressed before the first is stored waits for it and starts
 * from that value: both would otherwise start from the same old one, and the last undo the other.
 * `write` returns what the vehicle stored.
 */
export function writeBit(
  key: string,
  bit: number,
  on: boolean,
  current: () => number | undefined,
  write: (value: number) => Promise<number | undefined>,
): Promise<number | undefined> {
  const job = (under.get(key) ?? Promise.resolve(undefined)).then((stored) => {
    const from = stored ?? current();
    return from === undefined ? undefined : write(withBit(from, bit, on));
  });
  under.set(key, job);
  const done = () => under.get(key) === job && under.delete(key);
  job.then(done, done);
  return job;
}
