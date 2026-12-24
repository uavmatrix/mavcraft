// One core stream behind each camera view. A view that goes away (another
// page opened, its panel or card minimized, the main and a side view swapped)
// used to end the stream, and a recording ended with it. While a camera is
// recording, its stream is now kept running with no view, so the recording
// goes on in the same file, and the next view of that camera takes it over.
import { core, videoStart } from "./core";
import { useResumed } from "./resumed";
import { useApp } from "./store";
import { coreStreamLimit, recordingFailed, recordingSaved, shownStreams, streamEnding, streamId, streamStarted } from "./video";
import { SOURCES, STATS, TOO_MANY } from "./videoSink";

/** The core's side of a stream, apart so it can be tested alone. */
export interface StreamIo {
  start: (url: string, onMessage: (buf: ArrayBuffer) => void, audio: boolean) => Promise<number>;
  stop: (id: number) => Promise<string | null>;
  audio: (id: number, on: boolean) => Promise<unknown>;
}

const coreIo: StreamIo = {
  start: (url, onMessage, audio) => videoStart(url, onMessage, useApp.getState().settings.videoSource[url], coreStreamLimit(), audio),
  stop: (id) => core.videoStop(id),
  audio: (id, on) => core.videoAudio(id, on),
};

interface Feed {
  url: string;
  io: StreamIo;
  started: Promise<number>;
  id?: number;
  /** Who gets its messages now. */
  to: (buf: ArrayBuffer) => void;
  /** The latest config, playback status and list of senders: a view that takes over needs them first. */
  config?: ArrayBuffer;
  status?: ArrayBuffer;
  sources?: ArrayBuffer;
  ended?: boolean;
  /** Started again with no view: its recording is about to go on. */
  restoring?: boolean;
}

export interface OpenStream {
  /** Resolves to the core's id for the stream. */
  started: Promise<number>;
  /** The view is going away. `forGood`: end the stream even while it records (it has to start over). */
  close: (forGood?: boolean) => void;
}

/** Streams that go on recording with no view, by URL. */
const kept = new Map<string, Feed>();

/** Whether `url` is recording with no view of it on screen. */
export const keptRecording = (url: string) => kept.has(url);

const td = new TextDecoder();
const statusOf = (buf: ArrayBuffer): { code: string; detail?: string | null } => JSON.parse(td.decode(new Uint8Array(buf, 1)));

function begin(url: string, audio: boolean, io: StreamIo): Feed {
  const feed: Feed = { url, io, started: Promise.resolve(0), to: () => {} };
  feed.started = io.start(
    url,
    (buf) => {
      const kind = new Uint8Array(buf, 0, 1)[0];
      if (kind === 0) feed.config = buf;
      else if (kind === 2) {
        const { code, detail } = statusOf(buf);
        // The file can't be written: the same for a view, an off-screen stream and no view at all.
        if (code.startsWith("video.record")) return recordingFailed(url, detail);
        if (code === SOURCES) feed.sources = buf;
        else if (code !== STATS && !code.startsWith("audio.")) feed.status = buf;
      }
      feed.to(buf);
    },
    audio,
  );
  feed.started
    .then((id) => {
      feed.id = id;
      if (!feed.ended) streamStarted(url, id);
    })
    .catch(() => {});
  return feed;
}

/** End a stream, and its recording with it. */
function end(feed: Feed) {
  feed.ended = true;
  feed.to = () => {};
  streamEnding(feed.url, feed.id);
  // At once when its id is known, so a view taking over the same port gets it sooner.
  void (feed.id !== undefined ? feed.io.stop(feed.id) : feed.started.then((id) => feed.io.stop(id))).then(recordingSaved).catch(() => {});
}

/** Whether a stream should go on with no view: it records, and is still one of this window's cameras. */
function wanted({ url, restoring }: Feed): boolean {
  const s = useApp.getState();
  return (restoring || !!s.recording[url]) && shownStreams().includes(url) && !s.detached.includes(url);
}

function keep(feed: Feed) {
  const { url } = feed;
  kept.set(url, feed);
  if (feed.id !== undefined) void feed.io.audio(feed.id, false).catch(() => {});
  feed.to = (buf) => {
    if (new Uint8Array(buf, 0, 1)[0] !== 2 || statusOf(buf).code !== TOO_MANY) return;
    // The core has stopped it, which closed the file.
    kept.delete(url);
    feed.ended = true;
    const path = useApp.getState().recording[url]?.path ?? null;
    streamEnding(url, feed.id);
    recordingSaved(path);
  };
}

/** End the streams kept for a recording that is over. */
function check() {
  for (const [url, feed] of [...kept]) {
    if (useApp.getState().recording[url]) feed.restoring = false;
    if (wanted(feed)) continue;
    kept.delete(url);
    end(feed);
  }
}

let checking = false;
useApp.subscribe((s, p) => {
  if (!kept.size || checking || (s.recording === p.recording && s.settings === p.settings && s.detached === p.detached)) return;
  // A moment later: a camera that changes places is in neither for an instant.
  checking = true;
  queueMicrotask(() => {
    checking = false;
    check();
  });
});

/** How long a stream started again may take to record again. */
const RESTORE_MS = 5000;

// iPhone and iPad: back from the background their sockets are gone, so they
// start over like the views do, and record into a new file.
useResumed.subscribe(() => {
  for (const old of [...kept.values()]) {
    end(old);
    const feed = begin(old.url, false, old.io);
    feed.restoring = true;
    keep(feed);
    setTimeout(() => {
      feed.restoring = false;
      check();
    }, RESTORE_MS);
  }
});

/** Open `url` for a view: the stream it left recording, else a new one.
 *  `onMessage` gets the core's messages until `close`. */
export function openStream(url: string, onMessage: (buf: ArrayBuffer) => void, audio = false, io: StreamIo = coreIo): OpenStream {
  const old = kept.get(url);
  kept.delete(url);
  const feed = old ?? begin(url, audio, io);
  let open = true;
  feed.to = onMessage;
  if (old) {
    old.restoring = false;
    for (const buf of [old.config, old.status, old.sources]) if (buf) onMessage(buf);
    if (audio && old.id !== undefined) void io.audio(old.id, true).catch(() => {});
  }
  return {
    started: feed.started,
    close(forGood = false) {
      if (!open) return;
      open = false;
      if (!forGood && feed.id !== undefined && streamId(url) === feed.id && wanted(feed)) keep(feed);
      else end(feed);
    },
  };
}
