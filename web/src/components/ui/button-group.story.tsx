import { Bold, Italic, Strikethrough } from "lucide-react";
import { Button } from "./button";
import { ButtonGroup } from "./button-group";

/** Three icon buttons, the second pressed. */
export function Icons() {
  return (
    <ButtonGroup>
      <Button size="icon" className="size-7" aria-label="Bold">
        <Bold size={14} aria-hidden />
      </Button>
      <Button
        size="icon"
        className="size-7 bg-muted"
        aria-label="Italic"
        aria-pressed
      >
        <Italic size={14} aria-hidden />
      </Button>
      <Button size="icon" className="size-7" aria-label="Strikethrough">
        <Strikethrough size={14} aria-hidden />
      </Button>
    </ButtonGroup>
  );
}
