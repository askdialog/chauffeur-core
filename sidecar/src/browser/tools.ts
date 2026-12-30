// Chauffeur's browser tools (docs/adr/shared-browser-for-agents.md), the same for every agent:
// their names, descriptions and inputs. They run in the browser host (host.ts), each on the calling
// chat's own browser context; none reaches another chat's context or the browser as a whole. Claude
// gets them from the in-process `chauffeur` MCP server, Codex as dynamic tools; both show as
// `mcp__chauffeur__browser_*`. Names and inputs follow Playwright MCP's, which agents know.

import { z } from "zod";
import type { JsonValue } from "../protocol.ts";

/** What a browser tool answers: MCP content, images as base64. */
export type BrowserContent = { type: "text"; text: string } | { type: "image"; mimeType: string; data: string };

export interface BrowserResult {
  content: BrowserContent[];
  isError?: boolean;
}

const TARGET = z.string().describe("The element's ref from the page snapshot (e.g. e12).");
const ELEMENT = z
  .string()
  .optional()
  .describe("A short description of the element, for the user who reads the chat (e.g. 'Sign in button').");

const OWN =
  "Runs in Chauffeur's browser: the user's Google Chrome, without a window, with a browser context of this chat's " +
  "own (its cookies, storage and tabs are seen by no other chat; its logins are kept for its next sessions).";

/** Every tool, its description and its input, by name without the `mcp__chauffeur__` prefix. */
export const BROWSER_TOOLS = {
  browser_navigate: {
    description:
      `Open a URL in this chat's current tab and return the page's accessibility snapshot. ${OWN} Prefer Chauffeur's ` +
      "browser_* tools to any other browser or Playwright tool for browsing, testing a web app or checking a page.",
    input: {
      url: z
        .string()
        .describe(
          "The URL to open: http or https, a local address such as localhost:3000 included. Never a local file's (file://), " +
            "but one of a design chat's own folder.",
        ),
    },
    readOnly: false,
  },
  browser_navigate_back: {
    description: "Go back to the previous page of this chat's current tab, and return its snapshot.",
    input: {},
    readOnly: false,
  },
  browser_snapshot: {
    description:
      "Capture the whole accessibility snapshot of this chat's current page: its elements with their refs, which the " +
      "other browser tools take as `target`. Better than a screenshot for acting on the page. After an action, the " +
      "tools give only what changed since the snapshot you last saw when that is shorter; this one always gives the whole.",
    input: {},
    readOnly: true,
  },
  browser_click: {
    description: "Click an element of the current page, then return the page's snapshot.",
    input: {
      target: TARGET,
      element: ELEMENT,
      doubleClick: z.boolean().optional().describe("Double-click instead of a single click."),
      button: z.enum(["left", "right", "middle"]).optional().describe("The mouse button, left by default."),
      modifiers: z
        .array(z.enum(["Alt", "Control", "ControlOrMeta", "Meta", "Shift"]))
        .optional()
        .describe("Keys held during the click."),
    },
    readOnly: false,
  },
  browser_type: {
    description: "Type text into an editable element (it replaces what the field holds), then return the page's snapshot.",
    input: {
      target: TARGET,
      element: ELEMENT,
      text: z.string().describe("The text to type."),
      submit: z.boolean().optional().describe("Press Enter afterwards."),
      slowly: z.boolean().optional().describe("Type one character at a time, for pages that react to each key."),
    },
    readOnly: false,
  },
  browser_fill_form: {
    description: "Fill several fields of a form at once, then return the page's snapshot.",
    input: {
      fields: z
        .array(
          z.object({
            target: TARGET,
            name: z.string().optional().describe("The field's name, for the user who reads the chat."),
            type: z.enum(["textbox", "checkbox", "radio", "combobox", "slider"]).describe("The kind of field."),
            value: z
              .string()
              .describe("Its value: the text; `true` or `false` for a checkbox or a radio; the option's label for a combobox."),
          }),
        )
        .min(1)
        .describe("The fields to fill."),
    },
    readOnly: false,
  },
  browser_press_key: {
    description: "Press a key or a combination on the current page (e.g. Enter, ArrowDown, Control+a), then return the page's snapshot.",
    input: { key: z.string().describe("The key, as Playwright names it: a character, or Enter, Escape, ArrowLeft, Control+a…") },
    readOnly: false,
  },
  browser_select_option: {
    description: "Select one or more options of a dropdown (a `select` element), then return the page's snapshot.",
    input: {
      target: TARGET,
      element: ELEMENT,
      values: z.array(z.string()).min(1).describe("The options' values or labels."),
    },
    readOnly: false,
  },
  browser_hover: {
    description: "Hover the mouse over an element, then return the page's snapshot.",
    input: { target: TARGET, element: ELEMENT },
    readOnly: false,
  },
  browser_wait_for: {
    description: "Wait for a text to appear or disappear on the current page, or for a number of seconds, then return the page's snapshot.",
    input: {
      time: z.number().optional().describe("Seconds to wait, at most 30."),
      text: z.string().optional().describe("Wait until this text is visible."),
      textGone: z.string().optional().describe("Wait until this text is no longer visible."),
    },
    readOnly: true,
  },
  browser_take_screenshot: {
    description:
      "Take a screenshot of the current page, or of one element. Use it to see what the page looks like; to act on " +
      "the page, use browser_snapshot.",
    input: {
      type: z.enum(["png", "jpeg"]).optional().describe("The image format, png by default."),
      fullPage: z.boolean().optional().describe("The whole scrollable page rather than the visible part."),
      target: TARGET.optional().describe("An element's ref, to capture that element only."),
      element: ELEMENT,
      scale: z.enum(["css", "device"]).optional().describe("One pixel per CSS pixel (default), or per device pixel."),
      devicePixelRatio: z
        .union([z.literal(1), z.literal(2)])
        .optional()
        .describe(
          "2 draws this capture at a Retina display's scale, as the user's Chrome shows the page (sharper text and images, " +
            "a four times larger image); 1, the default, as the browser runs. Use 2 only when the capture needs it.",
        ),
    },
    readOnly: true,
  },
  browser_evaluate: {
    description:
      "Run a JavaScript function in the current page (or on one of its elements) and return its result as JSON. It " +
      "runs as the page's own scripts do, with the page's reach only.",
    input: {
      function: z.string().describe("The function's source: `() => document.title`, or `(element) => element.textContent` with a target."),
      target: TARGET.optional().describe("An element's ref: the function gets that element."),
      element: ELEMENT,
    },
    readOnly: false,
  },
  browser_console_messages: {
    description: "The console messages of this chat's pages, the latest 200, oldest first.",
    input: {
      level: z
        .enum(["error", "warning", "info", "debug"])
        .optional()
        .describe("The lowest level to return: error, warning, info (default) or debug."),
    },
    readOnly: true,
  },
  browser_network_requests: {
    description:
      "The network requests of this chat's pages, the latest 200, oldest first, each with its number and status " +
      "(browser_network_request gives one's detail). Images, stylesheets, fonts and scripts that loaded are left out " +
      "unless `includeStatic` is set.",
    input: { includeStatic: z.boolean().optional().describe("Also list the static resources that loaded.") },
    readOnly: true,
  },
  browser_network_request: {
    description:
      "The detail of one network request of browser_network_requests, by its number: its headers both ways, the data " +
      "it sent, its timing, and its response body when the browser still has it (text, cut at 20,000 characters).",
    input: { id: z.number().int().min(1).describe("The request's number, as browser_network_requests lists it (#12).") },
    readOnly: true,
  },
  browser_drag: {
    description: "Drag an element and drop it onto another, then return the page's snapshot.",
    input: {
      startTarget: TARGET.describe("The ref of the element to drag."),
      startElement: ELEMENT,
      endTarget: TARGET.describe("The ref of the element to drop it onto."),
      endElement: ELEMENT,
    },
    readOnly: false,
  },
  browser_drop: {
    description:
      "Drop local files onto an element, as a user dragging them from their desktop would (a drop zone), then return the " +
      "page's snapshot. For a file input, click it and use browser_file_upload instead.",
    input: {
      target: TARGET,
      element: ELEMENT,
      paths: z.array(z.string()).min(1).describe("Absolute paths of the files to drop."),
    },
    readOnly: false,
  },
  browser_resize: {
    description: "Resize this chat's current tab to a viewport of this size, in CSS pixels (a phone's, a tablet's…).",
    input: {
      width: z.number().int().min(200).max(4000).describe("The viewport's width."),
      height: z.number().int().min(200).max(4000).describe("The viewport's height."),
    },
    readOnly: false,
  },
  browser_emulate_media: {
    description:
      "Emulate CSS media features in the current tab: a color scheme, print media, reduced motion, forced colors or " +
      "contrast. By default the page follows the user's system as their Chrome does; `null` for a feature returns to it.",
    input: {
      media: z.enum(["screen", "print"]).nullable().optional().describe("The media type."),
      colorScheme: z.enum(["light", "dark", "no-preference"]).nullable().optional().describe("prefers-color-scheme."),
      reducedMotion: z.enum(["reduce", "no-preference"]).nullable().optional().describe("prefers-reduced-motion."),
      forcedColors: z.enum(["active", "none"]).nullable().optional().describe("forced-colors."),
      contrast: z.enum(["more", "no-preference"]).nullable().optional().describe("prefers-contrast."),
    },
    readOnly: false,
  },
  browser_find: {
    description:
      "Find elements of the current page by their role and accessible name, or by their text, and return each match's " +
      "part of the snapshot with its refs: quicker than reading a whole snapshot of a long page.",
    input: {
      role: z.string().optional().describe("An ARIA role: button, link, textbox, heading, checkbox…"),
      name: z.string().optional().describe("With `role`: the accessible name to match."),
      text: z.string().optional().describe("Without `role`: the text to match."),
      exact: z.boolean().optional().describe("Match the name or the text exactly, case included."),
    },
    readOnly: true,
  },
  browser_pdf_save: {
    description:
      "Save the current page as a PDF in this chat's own folder, and return its path. Files the page downloads are saved " +
      "there too, their paths given with the next snapshot. The folder is emptied when this chat's browser closes.",
    input: { filename: z.string().optional().describe("The file's name, the page's title by default.") },
    readOnly: false,
  },
  browser_tabs: {
    description: "List, open, select or close the tabs of this chat (other chats' tabs are never seen).",
    input: {
      action: z.enum(["list", "new", "select", "close"]).describe("What to do."),
      index: z.number().int().min(0).optional().describe("The tab's index, for select and close (close: the current one by default)."),
      url: z.string().optional().describe("For new: a URL to open in the new tab, as browser_navigate takes it."),
    },
    readOnly: false,
  },
  browser_file_upload: {
    description:
      "Choose the files of the file chooser a click opened (the snapshot says when one is open). Without `paths`, the " +
      "chooser is cancelled.",
    input: { paths: z.array(z.string()).optional().describe("Absolute paths of the files to upload.") },
    readOnly: false,
  },
  browser_handle_dialog: {
    description: "Accept or dismiss the dialog (alert, confirm, prompt) the page opened (the snapshot says when one is open).",
    input: {
      accept: z.boolean().describe("Accept (OK) or dismiss (Cancel)."),
      promptText: z.string().optional().describe("The text to answer a prompt with."),
    },
    readOnly: false,
  },
  browser_close: {
    description:
      "Close this chat's browser: its tabs, cookies and storage are gone, its saved logins forgotten, and its memory is " +
      "given back. The next browser tool starts afresh, logged out.",
    input: {},
    readOnly: false,
  },
} as const satisfies Record<string, { description: string; input: z.ZodRawShape; readOnly: boolean }>;

export type BrowserToolName = keyof typeof BROWSER_TOOLS;

export const BROWSER_TOOL_NAMES = Object.keys(BROWSER_TOOLS) as BrowserToolName[];

export function isBrowserTool(name: string): name is BrowserToolName {
  return Object.hasOwn(BROWSER_TOOLS, name);
}

/** A tool's input as a JSON schema, for Codex's dynamic tools. */
export function browserToolSchema(name: BrowserToolName): JsonValue {
  const { $schema: _, ...schema } = z.toJSONSchema(z.object(BROWSER_TOOLS[name].input));
  // zod types its JSON Schema with optional fields, which JsonValue's index signature refuses: the
  // value is plain JSON all the same.
  return schema as JsonValue;
}

/** What a session needs to call the browser tools: the host, scoped to the chat. */
export type BrowserCall = (tool: BrowserToolName, args: unknown, signal?: AbortSignal) => Promise<BrowserResult>;

const FILE_TOOLS = new Set<string>(["browser_file_upload", "browser_drop"] satisfies BrowserToolName[]);

/**
 * Whether a browser tool gives the page local files. It can send any of them to a site, so the chat
 * does not allow it itself: it goes through the session's permission rules, as other sensitive tools do.
 */
export function givesFiles(tool: string): boolean {
  return FILE_TOOLS.has(tool);
}

/** What the user is asked for a tool that gives the page local files: which ones. */
export function uploadTitle(tool: string, args: unknown): string {
  const paths = (args as { paths?: unknown } | null)?.paths;
  const files = Array.isArray(paths) ? paths.filter((p): p is string => typeof p === "string") : [];
  if (tool === "browser_drop") return `Drop ${files.join(", ") || "files"} on the page?`;
  return files.length > 0 ? `Upload ${files.join(", ")} to the page?` : "Cancel the page's file chooser?";
}

/** The answer when the user did not allow it. */
export const UPLOAD_REFUSED = "The user did not allow this upload: no file was sent. Go on without it, or ask the user.";

/** A tool's answer when it could not run at all. */
export function browserError(text: string): BrowserResult {
  return { content: [{ type: "text", text }], isError: true };
}
