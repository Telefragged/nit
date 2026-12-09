import { useCallback, useEffect, useRef, useState } from "react";
import { getDocumentSnapshot, postDocumentUpdate } from "../api/client";
import type { Run, ThreadId, Version } from "../api/document.gen";
import type { CommentRange, Line, Thread } from "../api/types";
import type { LineOrRange } from "./comments";
import { followDocument } from "../api/documentStream";
import { errorMessage } from "./utils";
import { DocumentReplica } from "./wasm";

const MAX_POST_DELAY_MS = 1000;

interface Live {
  replica: DocumentReplica;
  synced: Version;
  posts: Promise<void>;
  pendingPost?: ReturnType<typeof setTimeout>;
}

/** A thread of a document, as the replica returns it: its anchor is the
 * range of its text in the source, or its line when the text is gone. */
export type DocumentThread = Thread<ThreadId, LineOrRange>;

/** The reviewer's replica of a document, with what it shows. */
export interface LiveDocument {
  /** The Markdown text of the replica, absent until the snapshot loads. */
  text: string | undefined;
  version: Version | undefined;
  /** The versions of the document, the oldest first. */
  runs: readonly Run[];
  /** The open threads of the document, in the order of their ranges. */
  threads: readonly DocumentThread[];
  /** The failure of the load, or null. */
  error: unknown;
  /** Why the last edit did not reach the server, or null. */
  failure: string | null;
  /** Changes the text of the replica to `text`, as one splice. The
   * edit goes to the server in the next post, at most one second
   * later. */
  edit: (text: string) => void;
  /** The open threads on the text at a version of the replica. */
  threadsAt: (version: Version) => readonly DocumentThread[];
  /** Starts a thread with the comment `body` on a range of the source
   * of the text, or of the text at `version`. The edit goes to the
   * server as an edit of the text does. Returns the id of the thread. */
  comment: (
    range: CommentRange,
    body: string,
    version?: Version,
  ) => ThreadId | undefined;
  /** Adds the comment `body` to a thread, marks it as resolved or as
   * open again, or both. The edit goes to the server as an edit of the
   * text does. */
  reply: (thread: ThreadId, body: string, resolved?: boolean) => void;
  /** Posts the edits that wait for the next post. Resolves after the
   * post of every edit so far. */
  posted: () => Promise<void>;
  /** Every line of the texts at two versions of the replica, as the
   * lines of a diff from `from` to `to`. */
  lines: (from: Version, to: Version) => Line[];
}

const keepIdentityWhenJsonEqual = <T>(old: T | undefined, next: T): T =>
  old !== undefined && JSON.stringify(old) === JSON.stringify(next)
    ? old
    : next;

const NO_RUNS: readonly Run[] = [];
const NO_THREADS: readonly DocumentThread[] = [];

/** The reviewer's replica of document `number`, live.
 *
 * The hook loads the snapshot into a replica and merges each update of
 * the document stream. It posts the edits of the replica one time per
 * second, and when the page unmounts or closes. The WebAssembly module
 * must be ready (FoldReady). */
export function useDocument(number: number): LiveDocument {
  const live = useRef<Live | null>(null);
  const [shown, setShown] = useState<{
    number: number;
    text: string;
    version: Version;
    runs: Run[];
    threads: DocumentThread[];
  }>();
  const [failed, setFailed] = useState<{ number: number; error: unknown }>();
  const [failure, setFailure] = useState<string | null>(null);

  const show = useCallback(
    (replica: DocumentReplica) => {
      setShown((shown) => {
        const was = shown?.number === number ? shown : undefined;
        return {
          number,
          text: replica.text(),
          version: replica.version(),
          runs: keepIdentityWhenJsonEqual(was?.runs, replica.runs() as Run[]),
          threads: keepIdentityWhenJsonEqual(
            was?.threads,
            replica.open_threads() as DocumentThread[],
          ),
        };
      });
    },
    [number],
  );

  const post = useCallback(
    (keepalive = false) => {
      const doc = live.current;
      if (doc?.pendingPost === undefined) return;
      clearTimeout(doc.pendingPost);
      doc.pendingPost = undefined;
      const version = doc.replica.version();
      const update = doc.replica.updates_since(doc.synced);
      // The page that closes runs no later task, so its post starts here.
      const sent = keepalive
        ? postDocumentUpdate(number, update, true)
        : doc.posts.then(() => postDocumentUpdate(number, update));
      doc.posts = sent.then(
        () => {
          doc.synced = version;
          setFailure(null);
        },
        (error: unknown) => {
          setFailure(errorMessage(error));
        },
      );
    },
    [number],
  );

  useEffect(() => {
    let stop: (() => void) | undefined;
    let closed = false;
    const postBeforeClose = () => {
      post(true);
    };
    window.addEventListener("pagehide", postBeforeClose);
    getDocumentSnapshot(number)
      .then((snapshot) => {
        if (closed) return;
        const replica = new DocumentReplica(snapshot);
        const doc: Live = {
          replica,
          synced: replica.version(),
          posts: Promise.resolve(),
        };
        live.current = doc;
        show(replica);
        stop = followDocument(
          number,
          () => replica.version(),
          (update) => {
            const before = replica.version();
            replica.merge(update);
            if (replica.version() !== before) show(replica);
          },
        );
      })
      .catch((error: unknown) => {
        if (!closed) setFailed({ number, error });
      });
    return () => {
      closed = true;
      window.removeEventListener("pagehide", postBeforeClose);
      stop?.();
      post();
      live.current?.replica.free();
      live.current = null;
    };
  }, [number, show, post]);

  const write = useCallback(
    (edit: (replica: DocumentReplica) => void) => {
      const doc = live.current;
      if (!doc) return;
      const before = doc.replica.version();
      edit(doc.replica);
      if (doc.replica.version() === before) return;
      show(doc.replica);
      doc.pendingPost ??= setTimeout(post, MAX_POST_DELAY_MS);
    },
    [show, post],
  );

  const edit = useCallback(
    (text: string) => {
      write((replica) => {
        replica.set_text(text);
      });
    },
    [write],
  );
  const comment = useCallback(
    (range: CommentRange, body: string, version?: Version) => {
      let thread: ThreadId | undefined;
      write((replica) => {
        thread = replica.comment(range, body, version);
      });
      return thread;
    },
    [write],
  );
  const reply = useCallback(
    (thread: ThreadId, body: string, resolved?: boolean) => {
      write((replica) => {
        replica.reply(thread, body, resolved);
      });
    },
    [write],
  );

  const loaded = shown?.number === number ? shown.version : undefined;
  const threadsAt = useCallback(
    (version: Version) =>
      loaded === undefined
        ? NO_THREADS
        : ((live.current?.replica.open_threads(version) as
            DocumentThread[] | undefined) ?? NO_THREADS),
    [loaded],
  );

  const posted = useCallback(() => {
    post();
    return live.current?.posts ?? Promise.resolve();
  }, [post]);

  const lines = useCallback(
    (from: Version, to: Version) =>
      (live.current?.replica.lines_between(from, to) ?? []) as Line[],
    [],
  );

  const current = shown?.number === number ? shown : undefined;
  return {
    text: current?.text,
    version: current?.version,
    runs: current?.runs ?? NO_RUNS,
    threads: current?.threads ?? NO_THREADS,
    error: failed?.number === number ? failed.error : null,
    failure,
    edit,
    threadsAt,
    comment,
    reply,
    posted,
    lines,
  };
}
