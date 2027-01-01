// The composer of a chat that does not exist yet: the "New workspace" dialog's own (attach, model,
// permission mode or read-only, `/` skills of the given repos, paste or drop images), for an
// extension that creates the workspace or exploration with the first message (the Linear Map,
// docs/adr/linear-map-extension.md). Enter sends, Shift+Enter breaks the line; once the chat
// exists, the extension shows Core's ChatPanel instead.

import type { ImageInput, PermissionMode } from "@chauffeur/protocol";
import { ArrowUp } from "lucide-react";
import { useId, useRef, useState } from "react";
import { placeIn } from "@/lib/caret";
import { fieldPress } from "@/lib/fieldPress";
import { toImageInputs } from "@/lib/images";
import { effectiveLoadout, initialChoice, type ModelChoice } from "@/lib/models";
import { DEFAULT_PERMISSION_MODE } from "@/lib/permissions";
import { useApp } from "@/state/app";
import { finishDictating, useDictating } from "@/state/dictation";
import { ModelPicker } from "../ModelPicker";
import { PermissionPicker } from "../PermissionPicker";
import { cx, Kbd, proseFieldProps, ReadOnlyMode } from "../ui";
import { DictateButton } from "./DictateButton";
import { AttachButton, DropOverlay, ImageStrip, useImageAttachments } from "./ImageAttachments";
import { useSlashMenu } from "./useSlashMenu";

export type DraftMessage = {
  text: string;
  images: ImageInput[];
  choice: ModelChoice;
  /** None in a read-only composer: an exploration's chats can only read. */
  mode: PermissionMode | null;
};

export function DraftComposer({
  onSubmit,
  placeholder = "What should the agent do?",
  readOnly = false,
  repos = [],
  initial,
  busy = false,
  autoFocus = true,
  className,
}: {
  /** Resolves once the chat exists; rejecting keeps the draft for another try. */
  onSubmit: (message: DraftMessage) => Promise<void>;
  placeholder?: string;
  /** The chat will only read (an exploration): no permission mode to pick. */
  readOnly?: boolean;
  /** The repos whose `/` skills the menu offers, as the first chat will see them. */
  repos?: string[];
  /** The model to start from; the user's default otherwise. */
  initial?: ModelChoice | null;
  busy?: boolean;
  autoFocus?: boolean;
  className?: string;
}) {
  const models = useApp((s) => s.models);
  const loadout = useApp((s) => s.loadout);
  const preferred = useApp((s) => s.chatDefault);
  const [picked, setPicked] = useState<ModelChoice | null>(initial ?? null);
  const choice = picked ?? initialChoice(effectiveLoadout(loadout, models), preferred);
  const [mode, setMode] = useState<PermissionMode>(DEFAULT_PERMISSION_MODE);
  const [text, setText] = useState("");
  const [sending, setSending] = useState(false);
  const ref = useRef<HTMLTextAreaElement>(null);
  const attachments = useImageAttachments(() => ref.current?.focus());
  const slash = useSlashMenu(text, { repos, agent: choice.agent }, (command) => {
    setText(`/${command.name} `);
    ref.current?.focus();
  });
  const field = useId();
  const dictating = useDictating(field);
  const empty = !text.trim() && attachments.images.length === 0;
  const disabled = busy || sending || attachments.reading > 0 || dictating;

  const submit = async () => {
    if (dictating) return finishDictating(field);
    if (empty || disabled) return;
    setSending(true);
    try {
      await onSubmit({ text: text.trim(), images: toImageInputs(attachments.images) ?? [], choice, mode: readOnly ? null : mode });
      setText("");
      attachments.clear();
    } catch {
      // The caller says why; the draft stays for another try.
    } finally {
      setSending(false);
    }
  };

  return (
    <div
      {...attachments.dropTarget}
      onMouseDown={fieldPress(() => ref.current?.focus())}
      className={cx(
        "@container relative cursor-text rounded-lg border border-line-strong bg-bg focus-within:border-accent/55 focus-within:ring-[3px] focus-within:ring-accent/10",
        className,
      )}
      data-keep-clear
      data-testid="draft-composer"
    >
      {attachments.dropping && <DropOverlay />}
      {slash.menu}
      <ImageStrip images={attachments.images} reading={attachments.reading} onRemove={attachments.remove} className="px-3 pt-2.5" />
      <textarea
        {...proseFieldProps}
        ref={ref}
        autoFocus={autoFocus}
        value={text}
        onChange={(event) => setText(event.target.value)}
        onKeyDown={(event) => {
          // The `/` menu takes its keys (Enter picks a skill) before Enter sends.
          if (slash.onKeyDown(event.nativeEvent)) return;
          if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
            event.preventDefault();
            // A held ↵ sends once: its repeats would send what one just said, before it is read.
            if (!event.repeat) void submit();
          }
        }}
        onPaste={attachments.onPaste}
        rows={3}
        placeholder={placeholder}
        disabled={sending}
        className="block min-h-[76px] w-full resize-none bg-transparent px-3 pt-[11px] pb-1.5 text-[13.5px] leading-normal text-fg placeholder:text-faint focus:outline-none"
      />
      {/* In a narrow side panel, the keyboard hint goes first, then the end of the model's name, and nothing wraps: what one says takes the pickers' room. */}
      <div className="flex min-w-0 items-center gap-1 px-1.5 pb-1.5">
        <div className={cx("flex min-w-0 items-center gap-1 [&>[data-testid=model-picker]]:min-w-0 [&_svg]:shrink-0", dictating && "@max-[500px]:hidden")}>
          <AttachButton onFiles={(files) => void attachments.addFiles(files)} disabled={sending} />
          <ModelPicker value={choice} onChange={setPicked} shortcuts />
          {readOnly ? <ReadOnlyMode /> : <PermissionPicker value={mode} onChange={setMode} />}
        </div>
        <span className="ml-auto hidden truncate pr-1 text-[11px] whitespace-nowrap text-faint @[480px]:inline">
          <Kbd>/</Kbd> skills · <Kbd>↵</Kbd> send
        </span>
        <span className="ml-auto @[480px]:hidden" />
        <DictateButton field={{ id: field, focus: () => ref.current?.focus(), place: () => placeIn(ref.current!) }} disabled={sending} />
        <button
          type="button"
          onClick={() => void submit()}
          disabled={empty || disabled}
          aria-label="Send"
          className="grid h-7 w-7 shrink-0 place-items-center rounded-md bg-accent-strong text-white disabled:opacity-40"
          data-testid="draft-send"
        >
          <ArrowUp size={14} />
        </button>
      </div>
    </div>
  );
}
