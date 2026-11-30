import type { ReactNode } from "react";
import type { Reference } from "../../api/document.gen";
import type { CommentRange } from "../../api/types";
import type { Block, RangeMark } from "../../lib/document";
import { usePublishedChange } from "../../lib/useChangeStream";
import DocBlock from "../diff/DocBlock";
import ChangeCard from "./ChangeCard";
import FileReference from "./FileReference";
import UploadReference from "./UploadReference";

function ReferenceView({
  id,
  reference,
}: {
  id: number;
  reference: Reference;
}) {
  const change = usePublishedChange(
    "change" in reference ? reference.change : null,
  );
  if (reference.type === "upload")
    return <UploadReference upload={reference} />;
  if (reference.type === "change")
    return (
      <ChangeCard
        number={reference.change}
        revision={change?.revisions.at(-1)}
      />
    );
  if (change === undefined)
    return <div className="skeleton" aria-busy style={{ height: 120 }} />;
  return <FileReference change={change} reference={reference} block={id} />;
}

/** One block of a document. A block that is a reference renders the part
 * of the change that it shows, or its upload. Every other block renders
 * as Markdown. `references` contains the references of the text of the
 * block, by line (`referencesByLine`). `id` identifies the block on the
 * page. `change` is the class suffix of a block that a diff adds or
 * removes. `marks` are ranges of the source to mark in the text, and
 * `marked` is the range that the open comment is on. `children` are the
 * controls of the block. */
export default function DocumentBlock({
  block,
  references,
  id,
  change = "",
  marks,
  marked,
  children,
}: {
  block: Block;
  references: ReadonlyMap<number, Reference>;
  id: number;
  change?: string;
  marks?: readonly RangeMark[];
  marked?: CommentRange;
  children?: ReactNode;
}) {
  const reference = references.get(block.lines[0] - 1);
  return (
    <div
      className={`document-block${reference ? "" : " rendered-markdown"}${change}`}
    >
      {children}
      {reference ? (
        <ReferenceView id={id} reference={reference} />
      ) : (
        <DocBlock block={block} side="new" marks={marks} marked={marked} />
      )}
    </div>
  );
}
