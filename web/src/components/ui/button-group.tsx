import type { ComponentProps } from "react";
import { cn } from "@/lib/utils";

/** A row of buttons that share their borders. A group of groups has a
 * gap between its groups. */
export function ButtonGroup({ className, ...props }: ComponentProps<"div">) {
  return (
    <div
      role="group"
      data-slot="button-group"
      className={cn(
        "flex w-fit items-stretch *:focus-visible:relative *:focus-visible:z-10 has-[>[data-slot=button-group]]:gap-2 *:data-[slot=button]:rounded-r-none [&>[data-slot=button]:not(:has(~[data-slot]))]:rounded-r-md! [&>[data-slot=button]~[data-slot=button]]:rounded-l-none [&>[data-slot=button]~[data-slot=button]]:border-l-0",
        className,
      )}
      {...props}
    />
  );
}
