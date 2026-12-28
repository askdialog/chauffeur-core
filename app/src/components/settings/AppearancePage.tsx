// Settings › Appearance & keyboard: fonts, colours and keys, applied as they are saved.

import type { AppearanceUpdate } from "@chauffeur/protocol";
import { DEFAULT_CODE_SIZE, DEFAULT_MONO, DEFAULT_SANS, DEFAULT_TERMINAL_SIZE, fontStack, MONO_SUGGESTIONS, SANS_SUGGESTIONS } from "@/lib/fonts";
import { forgeWords } from "@/lib/forge";
import { interfaceHint } from "@/lib/palette";
import { settingOf } from "@/lib/settings";
import { useForge } from "@/state/gitlab";
import { Choice, OpenPanel, Row, Switch, TextControl, useSettings } from "./Row";
import { ShortcutsPanel } from "./Shortcuts";

const SIZES = [10, 11, 12, 13, 14, 15, 16, 18, 20];
const pixels = (size: number) => `${size} px`;

function useAppearance() {
  const { now, update } = useSettings();
  return { appearance: now.settings.appearance, change: (appearance: AppearanceUpdate) => void update({ appearance }) };
}

function CodeSize() {
  const { appearance, change } = useAppearance();
  return (
    <Row id="font-code-size">
      <Choice id="font-code-size" title={settingOf("font-code-size").title} value={appearance.code_size || DEFAULT_CODE_SIZE} choices={SIZES} text={pixels} width={120}
        onChange={(size) => change({ code_size: size === DEFAULT_CODE_SIZE ? 0 : size })} />
    </Row>
  );
}

function KeyboardShortcuts() {
  const { binding_errors } = useSettings().now.settings.keyboard;
  return (
    <Row id="shortcuts-list" hint={binding_errors.length > 0 ? <span className="text-attention">Some keys of the settings file cannot be used.</span> : undefined}>
      <OpenPanel id="shortcuts-list">See all</OpenPanel>
    </Row>
  );
}

const OWN = "The app's own";

function CodeFont() {
  const { appearance: { code_font }, change } = useAppearance();
  return (
    <Row id="font-code">
      <TextControl id="font-code" value={code_font} placeholder={OWN} suggestions={MONO_SUGGESTIONS}
        style={{ fontFamily: fontStack(code_font, DEFAULT_MONO) }} onSave={(font) => change({ code_font: font })} />
    </Row>
  );
}

function AppFont() {
  const { appearance: { interface_font }, change } = useAppearance();
  return (
    <Row id="font-interface">
      <TextControl id="font-interface" value={interface_font} placeholder={OWN} suggestions={SANS_SUGGESTIONS}
        style={{ fontFamily: fontStack(interface_font, DEFAULT_SANS) }} onSave={(font) => change({ interface_font: font })} />
    </Row>
  );
}

function TerminalFont() {
  const { appearance: { terminal_font, terminal_size }, change } = useAppearance();
  return (
    <Row id="font-terminal">
      <TextControl id="font-terminal" value={terminal_font} placeholder={OWN} suggestions={MONO_SUGGESTIONS}
        style={{ fontFamily: fontStack(terminal_font, DEFAULT_MONO) }} onSave={(font) => change({ terminal_font: font })} />
      <Choice id="font-terminal-size" title="Terminal size" value={terminal_size || DEFAULT_TERMINAL_SIZE} choices={SIZES} text={pixels} width={120}
        onChange={(size) => change({ terminal_size: size === DEFAULT_TERMINAL_SIZE ? 0 : size })} />
    </Row>
  );
}

function TerminalColours() {
  const { appearance: { terminal_theme, palette, palette_error }, change } = useAppearance();
  return (
    <Row id="terminal-theme" below={(palette || palette_error) && (
      <>
        {palette && (
          <div className="flex items-center gap-2 rounded-md border border-line px-2.5 py-1.5 font-mono text-[12px]" style={{ background: palette.background, color: palette.foreground }} data-testid="palette-preview">
            <span className="shrink-0">$ ls</span>
            <span className="flex flex-wrap gap-1">
              {palette.ansi.map((colour, i) => (
                <span key={i} title={`color${i} ${colour}`} className="h-3.5 w-3.5 rounded-sm" style={{ background: colour }} />
              ))}
            </span>
          </div>
        )}
        {palette_error && <p role="alert" className="text-[12px] text-danger selectable">{palette_error}</p>}
      </>
    )}>
      <TextControl id="terminal-theme" value={terminal_theme} placeholder={OWN} onSave={(path) => change({ terminal_theme: path })} />
    </Row>
  );
}

function ColoursInTheApp() {
  const { appearance: { terminal_theme, palette, theme_interface }, change } = useAppearance();
  return (
    <Row id="theme-interface" hint={interfaceHint(terminal_theme, palette)}>
      <Switch id="theme-interface" on={theme_interface} disabled={!terminal_theme} onChange={(on) => change({ theme_interface: on })} />
    </Row>
  );
}

function PrStatus() {
  const { appearance: { sidebar_pr_status }, change } = useAppearance();
  const { shorts } = forgeWords(useForge());
  return (
    <Row id="sidebar-pr-status" hint={`A mark beside each workspace, for its ${shorts}.`}>
      <Switch id="sidebar-pr-status" on={sidebar_pr_status} onChange={(on) => change({ sidebar_pr_status: on })} />
    </Row>
  );
}

function VimMode() {
  const { now, update } = useSettings();
  return (
    <Row id="vim-mode">
      <Switch id="vim-mode" on={now.settings.keyboard.vim_mode} onChange={(vim_mode) => void update({ keyboard: { vim_mode } })} />
    </Row>
  );
}

export const appearanceRows = {
  "font-code-size": CodeSize,
  "shortcuts-list": KeyboardShortcuts,
  "font-code": CodeFont,
  "font-interface": AppFont,
  "font-terminal": TerminalFont,
  "terminal-theme": TerminalColours,
  "theme-interface": ColoursInTheApp,
  "sidebar-pr-status": PrStatus,
  "vim-mode": VimMode,
};

export const appearancePanels = { "shortcuts-list": ShortcutsPanel };
