import { describe, expect, it } from "vitest";
import type { Anchor, Writer } from "../types";

import { changeDetail, replayProjection } from "../fold";
import { changes, threads } from "./data";
import { synthLog } from "./synth";

// The synth log is the mock's single source of truth: folding it (via the real
// wasm, as both the projection and the REST read do) must reproduce the change
// records it was synthesized from — otherwise the two would disagree.
describe("synthLog fidelity", () => {
  const sortById = <T extends { id: number }>(xs: T[]) =>
    [...xs].sort((a, b) => a.id - b.id);

  for (const change of changes) {
    it(`folds back to change ${change.id}'s published state`, () => {
      const recThreads = threads.filter((t) => t.change_number === change.id);
      const log = synthLog(change, recThreads);
      const folded = changeDetail(
        replayProjection({
          id: change.id,
          repo_id: change.repo_id,
          change_id: change.change_id,
          entries: log,
        }),
      );

      expect(folded.revisions.map((r) => r.commit_sha)).toEqual(
        change.revisions.map((r) => r.commit_sha),
      );
      expect(
        log.flatMap((e) =>
          e.kind === "review" ? [[e.position, e.payload.verdict]] : [],
        ),
      ).toEqual(sortById(change.reviews).map((r) => [r.id, r.verdict]));

      const shape = (
        t: { id: number; anchor: Anchor; resolved: boolean },
        comments: [string, Writer][],
      ) => ({ id: t.id, anchor: t.anchor, resolved: t.resolved, comments });
      expect(
        sortById(folded.threads).map((t) =>
          shape(
            t,
            t.comments.map((c) => [c.body, c.writer]),
          ),
        ),
      ).toEqual(
        sortById(recThreads).map((t) =>
          shape(
            t,
            t.comments.map((c) => [
              c.body,
              c.review_id === null ? "author" : "reviewer",
            ]),
          ),
        ),
      );
    });
  }
});
