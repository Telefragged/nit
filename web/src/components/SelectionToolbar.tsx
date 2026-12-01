import { TextSelection } from "@tiptap/pm/state";
import { type Editor, useEditorState } from "@tiptap/react";
import {
  Bold,
  Code,
  Italic,
  Link,
  List,
  ListOrdered,
  ListTodo,
  type LucideIcon,
  MessageSquarePlus,
  Strikethrough,
} from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { placeWithin } from "../lib/place";
import { Button } from "./ui/button";
import { ButtonGroup } from "./ui/button-group";
import { Kbd } from "./ui/kbd";
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "./ui/tooltip";

const GAP = 6;

const TOOLTIP_DELAY_MS = 500;

interface Toggle {
  label: string;
  shortcut: string;
  icon: LucideIcon;
  schemaName: string;
  command:
    | "toggleBold"
    | "toggleItalic"
    | "toggleStrike"
    | "toggleCode"
    | "toggleBulletList"
    | "toggleOrderedList"
    | "toggleTaskList";
}

const MARKS: Toggle[] = [
  {
    label: "Bold",
    shortcut: "Ctrl+B",
    icon: Bold,
    schemaName: "bold",
    command: "toggleBold",
  },
  {
    label: "Italic",
    shortcut: "Ctrl+I",
    icon: Italic,
    schemaName: "italic",
    command: "toggleItalic",
  },
  {
    label: "Strikethrough",
    shortcut: "Ctrl+Shift+S",
    icon: Strikethrough,
    schemaName: "strike",
    command: "toggleStrike",
  },
  {
    label: "Inline code",
    shortcut: "Ctrl+E",
    icon: Code,
    schemaName: "code",
    command: "toggleCode",
  },
];

const LISTS: Toggle[] = [
  {
    label: "Bullet list",
    shortcut: "Ctrl+Shift+8",
    icon: List,
    schemaName: "bulletList",
    command: "toggleBulletList",
  },
  {
    label: "Numbered list",
    shortcut: "Ctrl+Shift+7",
    icon: ListOrdered,
    schemaName: "orderedList",
    command: "toggleOrderedList",
  },
  {
    label: "Check list",
    shortcut: "Ctrl+Shift+9",
    icon: ListTodo,
    schemaName: "taskList",
    command: "toggleTaskList",
  },
];

const SCHEMA_NAMES = [...MARKS, ...LISTS]
  .map(({ schemaName }) => schemaName)
  .concat("link");
const NONE: string[] = [];

function ToolButton({
  label,
  shortcut,
  icon: Icon,
  pressed,
  onPress,
}: {
  label: string;
  shortcut: string;
  icon: LucideIcon;
  pressed?: boolean;
  onPress: () => void;
}) {
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Button
            variant="ghost"
            size="icon"
            className="size-7 aria-pressed:bg-muted aria-pressed:text-foreground"
            aria-label={label}
            aria-pressed={pressed}
            onMouseDown={(e) => {
              e.preventDefault();
            }}
            onClick={onPress}
          />
        }
      >
        <Icon size={14} aria-hidden />
      </TooltipTrigger>
      <TooltipContent>
        {label}
        <Kbd>{shortcut}</Kbd>
      </TooltipContent>
    </Tooltip>
  );
}

/** The toolbar of the selected text of `editor`. It floats above the
 * selection while the editor has the focus, or below it when the window
 * has no room above, and fades in and out. Its
 * buttons toggle the marks and the lists of the selection. The Link
 * button, and Ctrl+K, show a field for the address of a link in place of
 * the buttons: Enter sets the link, or removes it when the field is
 * empty, and Escape leaves the text as it is. With `onComment`, the last
 * button calls it. */
export default function SelectionToolbar({
  editor,
  onComment,
}: {
  editor: Editor;
  onComment?: () => void;
}) {
  const [shown, setShown] = useState<{ leaving: boolean } | null>(null);
  const [link, setLink] = useState<string | null>(null);
  const origin = useRef<HTMLDivElement>(null);
  const bar = useRef<HTMLDivElement>(null);
  const { from, to, active } = useEditorState({
    editor,
    selector: ({ editor }) => ({
      from: editor.state.selection.from,
      to: editor.state.selection.to,
      active: editor.state.selection.empty
        ? NONE
        : SCHEMA_NAMES.filter((name) => editor.isActive(name)),
    }),
  });

  useEffect(() => {
    let dragging = false;
    const update = () => {
      const inBar = bar.current?.contains(document.activeElement) ?? false;
      const selects =
        editor.state.selection instanceof TextSelection &&
        !editor.state.selection.empty &&
        editor.isEditable &&
        !dragging &&
        (editor.isFocused || inBar);
      setShown((shown) =>
        selects === (shown !== null && !shown.leaving)
          ? shown
          : { leaving: !selects },
      );
      if (!selects) setLink(null);
    };
    const onDown = () => {
      dragging = true;
      update();
    };
    const onUp = () => {
      dragging = false;
      update();
    };
    const onBlur = ({ event }: { event: FocusEvent }) => {
      if (
        !(event.relatedTarget instanceof Node) ||
        !bar.current?.contains(event.relatedTarget)
      )
        update();
    };
    const onKey = (event: KeyboardEvent) => {
      if (!(event.ctrlKey || event.metaKey) || event.key.toLowerCase() !== "k")
        return;
      event.preventDefault();
      if (!editor.state.selection.empty)
        setLink(String(editor.getAttributes("link").href ?? ""));
    };
    const dom = editor.view.dom;
    dom.addEventListener("pointerdown", onDown);
    dom.addEventListener("keydown", onKey);
    document.addEventListener("pointerup", onUp);
    editor.on("selectionUpdate", update);
    editor.on("focus", update);
    editor.on("blur", onBlur);
    return () => {
      dom.removeEventListener("pointerdown", onDown);
      dom.removeEventListener("keydown", onKey);
      document.removeEventListener("pointerup", onUp);
      editor.off("selectionUpdate", update);
      editor.off("focus", update);
      editor.off("blur", onBlur);
    };
  }, [editor]);

  useLayoutEffect(() => {
    if (!shown || shown.leaving || !origin.current || !bar.current) return;
    const start = editor.view.coordsAtPos(from);
    const end = editor.view.coordsAtPos(to, -1);
    const middle =
      (Math.min(start.left, end.left) + Math.max(start.right, end.right)) / 2;
    const above = Math.min(start.top, end.top) - bar.current.offsetHeight - GAP;
    const below = Math.max(start.bottom, end.bottom) + GAP;
    placeWithin(
      origin.current,
      bar.current,
      middle - bar.current.offsetWidth / 2,
      above < 0 ? below : above,
    );
  }, [editor, shown, link, from, to]);

  const setAddress = (address: string) => {
    const chain = editor.chain().focus().extendMarkRange("link");
    if (address.trim()) chain.setLink({ href: address.trim() }).run();
    else chain.unsetLink().run();
    setLink(null);
  };
  const toggles = (tools: Toggle[]) =>
    tools.map(({ schemaName, command, ...tool }) => (
      <ToolButton
        key={schemaName}
        {...tool}
        pressed={active.includes(schemaName)}
        onPress={() => {
          editor.chain().focus()[command]().run();
        }}
      />
    ));

  return (
    <div className="floating-origin" ref={origin}>
      {shown ? (
        <div
          className={`selection-toolbar floating${shown.leaving ? " leaving" : ""}`}
          ref={bar}
          onAnimationEnd={({ target, currentTarget }) => {
            if (shown.leaving && target === currentTarget) setShown(null);
          }}
        >
          {link === null ? (
            <TooltipProvider delay={TOOLTIP_DELAY_MS}>
              <ButtonGroup>
                <ButtonGroup>
                  {toggles(MARKS)}
                  <ToolButton
                    label="Link"
                    shortcut="Ctrl+K"
                    icon={Link}
                    pressed={active.includes("link")}
                    onPress={() => {
                      setLink(String(editor.getAttributes("link").href ?? ""));
                    }}
                  />
                </ButtonGroup>
                <ButtonGroup>{toggles(LISTS)}</ButtonGroup>
                {onComment ? (
                  <ButtonGroup>
                    <ToolButton
                      label="Comment"
                      shortcut="Ctrl+Alt+M"
                      icon={MessageSquarePlus}
                      onPress={onComment}
                    />
                  </ButtonGroup>
                ) : null}
              </ButtonGroup>
            </TooltipProvider>
          ) : (
            <input
              className="link-address"
              aria-label="Address of the link"
              placeholder="https://…"
              defaultValue={link}
              ref={(field) => {
                field?.focus();
              }}
              onKeyDown={(e) => {
                if (e.key === "Enter") setAddress(e.currentTarget.value);
                if (e.key === "Escape") {
                  e.stopPropagation();
                  setLink(null);
                  editor.commands.focus();
                }
              }}
              onBlur={() => {
                setLink(null);
              }}
            />
          )}
        </div>
      ) : null}
    </div>
  );
}
