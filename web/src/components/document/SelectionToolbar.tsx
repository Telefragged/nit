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
import { Button } from "../ui/button";
import { ButtonGroup } from "../ui/button-group";
import { Kbd } from "../ui/kbd";
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "../ui/tooltip";

const GAP_ABOVE_TEXT = 6;

/** A tooltip opens after the pointer rests on a button for this time, in
 * milliseconds. The tooltip of the next button then opens at once. */
const TOOLTIP_DELAY = 500;

interface Tool {
  label: string;
  shortcut: string;
  icon: LucideIcon;
  /** The mark or node of the schema that the tool toggles. */
  name: string;
  run: (editor: Editor) => void;
}

const TOOLS: Tool[] = [
  {
    label: "Bold",
    shortcut: "Ctrl+B",
    icon: Bold,
    name: "bold",
    run: (editor) => editor.chain().focus().toggleBold().run(),
  },
  {
    label: "Italic",
    shortcut: "Ctrl+I",
    icon: Italic,
    name: "italic",
    run: (editor) => editor.chain().focus().toggleItalic().run(),
  },
  {
    label: "Strikethrough",
    shortcut: "Ctrl+Shift+S",
    icon: Strikethrough,
    name: "strike",
    run: (editor) => editor.chain().focus().toggleStrike().run(),
  },
  {
    label: "Inline code",
    shortcut: "Ctrl+E",
    icon: Code,
    name: "code",
    run: (editor) => editor.chain().focus().toggleCode().run(),
  },
  {
    label: "Bullet list",
    shortcut: "Ctrl+Shift+8",
    icon: List,
    name: "bulletList",
    run: (editor) => editor.chain().focus().toggleBulletList().run(),
  },
  {
    label: "Numbered list",
    shortcut: "Ctrl+Shift+7",
    icon: ListOrdered,
    name: "orderedList",
    run: (editor) => editor.chain().focus().toggleOrderedList().run(),
  },
  {
    label: "Check list",
    shortcut: "Ctrl+Shift+9",
    icon: ListTodo,
    name: "taskList",
    run: (editor) => editor.chain().focus().toggleTaskList().run(),
  },
];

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
            className={`size-7${pressed ? " bg-muted text-foreground" : ""}`}
            aria-label={label}
            aria-pressed={pressed}
            onMouseDown={(e) => {
              e.preventDefault();
            }}
            onClick={(e) => {
              // A listener of the document takes a click as a press
              // outside the floating comment that this click opens.
              e.nativeEvent.stopPropagation();
              onPress();
            }}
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
 * selection while the editor has the focus, and fades in and out. Its
 * buttons toggle the marks and the lists of the selection. The Link
 * button, and Ctrl+K, show a field for the address of a link in place of
 * the buttons: Enter sets the link, or removes it when the field is
 * empty, and Escape leaves the text as it is. The last button calls
 * `onComment`. */
export default function SelectionToolbar({
  editor,
  onComment,
}: {
  editor: Editor;
  onComment: () => void;
}) {
  const [shown, setShown] = useState<{ leaving: boolean } | null>(null);
  const [link, setLink] = useState<string | null>(null);
  const origin = useRef<HTMLDivElement>(null);
  const bar = useRef<HTMLDivElement>(null);
  const state = useEditorState({
    editor,
    selector: ({ editor }) => ({
      from: editor.state.selection.from,
      to: editor.state.selection.to,
      active: TOOLS.filter(({ name }) => editor.isActive(name)).map(
        ({ name }) => name,
      ),
      link: editor.isActive("link"),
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
        selects
          ? shown && !shown.leaving
            ? shown
            : { leaving: false }
          : shown && !shown.leaving
            ? { leaving: true }
            : shown,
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
    // In the capture phase, so that the selection that this press makes
    // does not show the toolbar before the release.
    dom.addEventListener("mousedown", onDown, true);
    dom.addEventListener("keydown", onKey);
    document.addEventListener("mouseup", onUp);
    editor.on("selectionUpdate", update);
    editor.on("focus", update);
    editor.on("blur", onBlur);
    return () => {
      dom.removeEventListener("mousedown", onDown, true);
      dom.removeEventListener("keydown", onKey);
      document.removeEventListener("mouseup", onUp);
      editor.off("selectionUpdate", update);
      editor.off("focus", update);
      editor.off("blur", onBlur);
    };
  }, [editor]);

  useLayoutEffect(() => {
    if (!shown || shown.leaving || !origin.current || !bar.current) return;
    const from = origin.current.getBoundingClientRect();
    const { from: head, to: tail } = editor.state.selection;
    const start = editor.view.coordsAtPos(head);
    const end = editor.view.coordsAtPos(tail, -1);
    const top = Math.min(start.top, end.top) - from.top;
    const middle =
      (Math.min(start.left, end.left) + Math.max(start.right, end.right)) / 2;
    const left = middle - from.left - bar.current.offsetWidth / 2;
    const rightmost = from.width - bar.current.offsetWidth;
    bar.current.style.top = `${top - bar.current.offsetHeight - GAP_ABOVE_TEXT}px`;
    bar.current.style.left = `${Math.max(0, Math.min(left, rightmost))}px`;
  });

  const setAddress = (address: string) => {
    const chain = editor.chain().focus().extendMarkRange("link");
    if (address.trim()) chain.setLink({ href: address.trim() }).run();
    else chain.unsetLink().run();
    setLink(null);
  };

  return (
    <div className="selection-toolbar-origin" ref={origin}>
      {shown ? (
        <div
          className={`selection-toolbar${shown.leaving ? " leaving" : ""}`}
          ref={bar}
          onAnimationEnd={({ target, currentTarget }) => {
            if (shown.leaving && target === currentTarget) setShown(null);
          }}
        >
          {link === null ? (
            <TooltipProvider delay={TOOLTIP_DELAY}>
              <ButtonGroup>
                <ButtonGroup>
                  {TOOLS.slice(0, 4).map((tool) => (
                    <ToolButton
                      key={tool.name}
                      {...tool}
                      pressed={state.active.includes(tool.name)}
                      onPress={() => {
                        tool.run(editor);
                      }}
                    />
                  ))}
                  <ToolButton
                    label="Link"
                    shortcut="Ctrl+K"
                    icon={Link}
                    pressed={state.link}
                    onPress={() => {
                      setLink(String(editor.getAttributes("link").href ?? ""));
                    }}
                  />
                </ButtonGroup>
                <ButtonGroup>
                  {TOOLS.slice(4).map((tool) => (
                    <ToolButton
                      key={tool.name}
                      {...tool}
                      pressed={state.active.includes(tool.name)}
                      onPress={() => {
                        tool.run(editor);
                      }}
                    />
                  ))}
                </ButtonGroup>
                <ButtonGroup>
                  <ToolButton
                    label="Comment"
                    shortcut="Ctrl+Alt+M"
                    icon={MessageSquarePlus}
                    onPress={onComment}
                  />
                </ButtonGroup>
              </ButtonGroup>
            </TooltipProvider>
          ) : (
            <input
              className="link-address"
              aria-label="Address of the link"
              placeholder="https://…"
              defaultValue={link}
              // The field opens from a press of the reviewer.
              // eslint-disable-next-line jsx-a11y/no-autofocus
              autoFocus
              onKeyDown={(e) => {
                if (e.key === "Enter") setAddress(e.currentTarget.value);
                if (e.key === "Escape") {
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
