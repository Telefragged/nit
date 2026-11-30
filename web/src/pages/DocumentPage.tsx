import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useMemo, useState } from "react";
import { useParams } from "react-router-dom";
import { getDocument, sendDocument, uploadAttachment } from "../api/client";
import type { Version } from "../api/document.gen";
import DocumentDiff from "../components/document/DocumentDiff";
import DocumentEditor, {
  type DocumentComments,
} from "../components/document/DocumentEditor";
import DocumentHistory from "../components/document/DocumentHistory";
import SendBar from "../components/document/SendBar";
import VersionList from "../components/document/VersionList";
import { type BlockLink, DocumentLinkContext } from "../lib/documentLink";
import {
  extendedRange,
  oneVersion,
  rangeLabel,
  rangeParams,
  type VersionRange,
  versionRange,
} from "../lib/documentVersions";
import { referencesByLine, uploadMarkdown } from "../lib/reference";
import { pathKind, sideText } from "../lib/rendered";
import { useLiveChanges } from "../lib/useChangeStream";
import { useDocument } from "../lib/useDocument";
import { useDocumentTitle } from "../lib/useDocumentTitle";
import { useUrlParams } from "../lib/useUrlParams";
import { ErrorPanel } from "./NotFound";

/** A document: its text, live, as rich text that reviewers edit in
 * place. Edits of authors, and of reviewers in other tabs, show as they
 * arrive. Each edit on this page goes to the server at once. Authors
 * learn of the edits when a reviewer sends the document.
 *
 * A button of the bar opens the history of the document: its versions,
 * in a popover. A press on a version shows the text at that version,
 * without controls, and a press with Shift shows the diff from the
 * version on screen. The `version` and `against` parameters of the
 * address contain the range. The Live button of the popover shows the
 * live document again. */
export default function DocumentPage() {
  const number = Number(useParams().number);
  const stored = useQuery({
    queryKey: ["document", number],
    queryFn: () => getDocument(number),
  });
  const summary = stored.data;
  const live = useDocument(number);
  const {
    text,
    version,
    runs,
    threads,
    error,
    edit,
    threadsAt,
    comment,
    reply,
    posted,
    lines,
  } = live;
  const [params, updateParams] = useUrlParams();
  const range = useMemo(
    () => versionRange(runs, params.get("version"), params.get("against")),
    [runs, params],
  );
  const from = range ? runs[range.from]?.version : undefined;
  const to = range ? runs[range.to]?.version : undefined;
  const diff = useMemo(
    () =>
      from !== undefined && to !== undefined && from !== to
        ? lines(from, to)
        : null,
    [from, to, lines],
  );
  const shownVersion = from === to ? to : undefined;
  const oldText = useMemo(
    () =>
      shownVersion === undefined
        ? null
        : sideText(lines(shownVersion, shownVersion), "new"),
    [shownVersion, lines],
  );
  const old = useMemo(
    () =>
      shownVersion === undefined || oldText === null
        ? null
        : { text: oldText, threads: threadsAt(shownVersion) },
    [shownVersion, oldText, threadsAt],
  );
  const shown = useMemo(
    () => old ?? (text === undefined ? null : { text, threads }),
    [old, text, threads],
  );
  const [linked, setLinked] = useState<BlockLink | null>(null);
  const link = useMemo(() => ({ linked, onLink: setLinked }), [linked]);
  const showRange = useCallback(
    (next: VersionRange | null) => {
      updateParams(rangeParams(runs, next));
    },
    [runs, updateParams],
  );
  const queryClient = useQueryClient();
  const send = useMutation({
    mutationFn: async (version: Version) => {
      await posted();
      return sendDocument(number, version);
    },
    onSuccess: (sent) => {
      queryClient.setQueryData(["document", number], sent);
    },
  });
  const comments: DocumentComments | null = useMemo(
    () =>
      shown && {
        threads: shown.threads,
        comment: (range, body) => comment(range, body, shownVersion),
        reply,
      },
    [shown, comment, reply, shownVersion],
  );
  const onEdit = useCallback(
    (text: string) => {
      edit(() => text);
    },
    [edit],
  );
  const upload = useMutation({
    mutationFn: async (file: File) => {
      const { hash } = await uploadAttachment(file);
      return uploadMarkdown(hash, file.name, pathKind(file.name) === "image");
    },
  });
  const references = useMemo(
    () => referencesByLine(shown?.text ?? ""),
    [shown?.text],
  );
  const changes = useMemo(
    () =>
      [
        ...new Set(
          [...references.values()].flatMap((reference) =>
            "change" in reference ? [reference.change] : [],
          ),
        ),
      ].sort((a, b) => a - b),
    [references],
  );
  useLiveChanges(changes);
  useDocumentTitle(summary?.title ?? null);

  const failure = stored.error ?? error;
  if (failure !== null) {
    return (
      <main className="page" aria-busy={false}>
        <ErrorPanel error={failure} />
      </main>
    );
  }
  return (
    <>
      <main
        className="page document-page"
        aria-busy={summary === undefined || text === undefined}
      >
        <div className="subject-line">
          <h1>{summary?.title}</h1>
        </div>
        <DocumentLinkContext.Provider value={link}>
          {diff ? (
            <DocumentDiff lines={diff} />
          ) : shown && comments ? (
            <>
              <DocumentEditor
                text={shown.text}
                references={references}
                comments={comments}
                onEdit={old ? undefined : onEdit}
                onUpload={old ? undefined : upload.mutateAsync}
              />
            </>
          ) : (
            <div className="skeleton" style={{ height: 260 }} />
          )}
        </DocumentLinkContext.Provider>
      </main>
      {summary && version !== undefined ? (
        <SendBar
          sent={summary.sent === version}
          sending={send.isPending}
          failure={send.error?.message ?? upload.error?.message ?? live.failure}
          onSend={() => {
            send.mutate(version);
          }}
          history={
            <DocumentHistory
              shown={range && rangeLabel(range)}
              onLive={() => {
                showRange(null);
              }}
            >
              <VersionList
                runs={runs}
                sent={summary.sent}
                selected={range}
                onSelect={(index, extend) => {
                  showRange(
                    extend ? extendedRange(range, index) : oneVersion(index),
                  );
                }}
              />
            </DocumentHistory>
          }
          live={range === null}
        />
      ) : null}
    </>
  );
}
