import type { ReactNode } from "react";
import { Dialog, DialogContent, DialogTitle } from "./ui/dialog";

/**
 * A modal dialog: a centered card with `title` in its head, `children` in
 * its body, and `actions` in a row at its bottom. The first control of
 * the card has the focus when the modal opens.
 *
 * Opening is mounting, so the caller renders the modal only while it is
 * open. Escape and a press on the backdrop call `onDismiss`. The modal
 * stays open unless the caller then removes it.
 */
export default function Modal({
  title,
  aside,
  className,
  onDismiss,
  actions,
  children,
}: {
  /** The heading of the card, and the accessible name of the dialog. */
  title: string;
  /** Shows at the right of the head. */
  aside?: ReactNode;
  /** Sets the width of the card. */
  className: string;
  onDismiss: () => void;
  actions: ReactNode;
  children: ReactNode;
}) {
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onDismiss();
      }}
    >
      <DialogContent className={className}>
        <div className="modal-head">
          <DialogTitle>{title}</DialogTitle>
          {aside}
        </div>
        <div className="modal-body">{children}</div>
        <div className="modal-actions">{actions}</div>
      </DialogContent>
    </Dialog>
  );
}
