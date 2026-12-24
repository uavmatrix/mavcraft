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
        const { code } = statusOf(buf);
        if (code === SOURCES) feed.sources = buf;
        else if (code !== STATS && !code.startsWith("video.record") && !code.startsWith("audio.")) feed.status = buf;
      }
      feed.to(buf);
    },
    audio,
  );
  feed.started.then((id) => (feed.id = id)).catch(() => {});
  return feed;
}

/** End a stream, and its recording with it. */
function end(feed: Feed) {
  feed.to = () => {};
  streamEnding(feed.url, feed.id);
  // At once when its id is known, so a view taking over the same port gets it sooner.
  void (feed.id !== undefined ? feed.io.stop(feed.id) : feed.started.then((id) => feed.io.stop(id))).then(recordingSaved).catch(() => {});
}

/** Whether `url` should go on with no view: it records, and is still one of this window's cameras. */
function wanted(url: string): boolean {
  const s = useApp.getState();
  return !!s.recording[url] && shownStreams().includes(url) && !s.detached.includes(url);
}

function keep(feed: Feed) {
  const { url } = feed;
  kept.set(url, feed);
  if (feed.id !== undefined) void feed.io.audio(feed.id, false).catch(() => {});
  feed.to = (buf) => {
    if (new Uint8Array(buf, 0, 1)[0] !== 2) return;
    const st = statusOf(buf);
    // Clears the recording, and the stream ends with it.
    if (st.code.startsWith("video.record")) recordingFailed(url, st.detail);
    else if (st.code === TOO_MANY) {
      // The core has stopped it, which closed the file.
      kept.delete(url);
      const path = useApp.getState().recording[url]?.path ?? null;
      streamEnding(url, feed.id);
      recordingSaved(path);
    }
  };
}

// iPhone and iPad: back from the background their sockets are gone.
useResumed.subscribe(() => {
  for (const feed of kept.values()) end(feed);
  kept.clear();
});

let checking = false;
useApp.subscribe((s, p) => {
  if (!kept.size || checking || (s.recording === p.recording && s.settings === p.settings && s.detached === p.detached)) return;
  // A moment later: a camera that changes places is in neither for an instant.
  checking = true;
  queueMicrotask(() => {
    checking = false;
    for (const [url, feed] of [...kept]) {
      if (wanted(url)) continue;
      kept.delete(url);
      end(feed);
    }
  });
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
    for (const buf of [old.config, old.status, old.sources]) if (buf) onMessage(buf);
    if (audio && old.id !== undefined) void io.audio(old.id, true).catch(() => {});
  } else {
    feed.started.then((id) => open && streamStarted(url, id)).catch(() => {});
  }
  return {
    started: feed.started,
    close(forGood = false) {
      if (!open) return;
      open = false;
      if (!forGood && feed.id !== undefined && streamId(url) === feed.id && wanted(url)) keep(feed);
      else end(feed);
    },
  };
}
