# Dictation is offered where one writes, and from the first launch

- **Date:** 2027-01-01
- **Status:** accepted

## Context

A user asked to say a message to an agent instead of typing it (story 62). A first microphone started macOS's own dictation: nothing on Linux, nor where the user keeps it off. It was taken out before any release had it, for one that runs on a model Chauffeur downloads ([dictation-on-this-computer](dictation-on-this-computer.md)): about 700 MB before the first word. So the microphone has something to ask before it can hear, and the sound is Chauffeur's to record.

## Decision

Decided with Justin 2027-01-01: dictation goes through Parakeet rather than macOS's own model, and the first launch offers to download it. In the app, that gives:

- **The microphone asks first.** Without the model, a press opens a small bubble: what it brings, that the voice stays on this computer, the real size, Download and Not now. The download goes on whatever is closed; the microphone and its bubble say how far it is, or what stopped it and what to do.
- **The first launch offers it** in its last step, in one line under the message, which delays and blocks nothing. "Getting started" offers it to who did not take it. Turned down, neither offers it again.
- **Once ready, a press records.** How long and how loud it is shows, with Done and a cross. Done writes what was said where the caret is, as if typed, and never sends it; one goes on writing meanwhile. Esc gives up, and nothing is written.
- **It hears only while the user sees that it does, and can end it.** The window hidden, minimized or entirely covered, a dialog over the message, the system's file picker, a list that hides the whole of what says so, another view in its place: the microphone closes, and what was said until then is written in that message. On macOS, another app in front of a window still in sight does not stop it. On Linux, writing in another window does: the system tells neither that a window is covered nor, under Wayland, that it is minimized, and macOS's own dictation stops there too.
- **A shortcut does the same** (asked by Justin 2027-01-01): ⌘D, Ctrl+D outside macOS, said in the tooltips and changed in Settings › Appearance & keyboard as the others are. Pressed, it opens the microphone; pressed again, it writes, as Done does. Held, it records for as long, and writes once let go. The recording starts at the press, without waiting to know which of the two it is: let go after more than half a second, one is done; sooner, the microphone stays open. Let go before the microphone is open, nothing is written, and nothing is said of it. After that, what was said is written however short it is, and nothing is said of a sound of less than half a second that holds no word. A second press as soon as that is a double click's, and ends nothing. Esc gives up. Without the model, it opens the microphone's bubble. It is for the message the caret is in if it has a microphone, else for the message in sight, and for nothing behind an open window. While what was said in that message is being written, it does nothing. In a terminal outside macOS, Ctrl+D stays the shell's.
- **What one says shows as it is understood** (asked by a user who had tried it, 2027-01-01; how the computer keeps up is in [dictation-preview](dictation-preview.md)). In a chat, in grey where the caret is, in the flow of the message, which grows with it; after a selection, which is dimmed since the words will take its place. A plain text field cannot mix them with its text: while it is empty, they show where they will be written, in place of its example and laid out as its text will be; once it holds some, right over the microphone, two lines at most. What is typed or erased meanwhile takes them from one to the other, whole, and moves nothing else. Their end is always in sight. The example a message shows goes meanwhile. They are not text yet: not sent, not selected, not kept in the draft, not taken back by ⌘Z. Done leaves them where they are until what is written replaces them, without a flicker. Esc takes them away. The first error, or an answer later than five seconds, ends it for this dictation, and nobody is told.
- **What goes wrong says what to do**: a microphone the system refuses, none at all, nothing heard.
- **Settings › This Mac has the same row**: download, progress, remove with the room it frees, and the credit the model's licence asks for ("Parakeet, by NVIDIA (CC BY 4.0)"). Nowhere else is the model named.
- **Chauffeur does not start macOS's dictation.** Who prefers it has its key.

## Consequences

- One state serves the three places (`app/src/state/dictation.ts`), and their words are in one file (`app/src/lib/dictation.ts`), on the row of search by meaning ([search-by-meaning-in-one-click](search-by-meaning-in-one-click.md)).
- The desktop shell records, not the page (`app/src-tauri/src/recording.rs`): the system's default microphone, one recording at a time, opened by a press and by nothing else. The sound is made one channel, 16 kHz and 16 bits (`sound.rs`), stays in memory, and goes to the daemon alone. A browser records nothing, so it shows no microphone.
- The microphone closes once the user is done, out of their sight, unplugged, and after five minutes in any case: what was said until then is written. It closes too when the window closes or its page is loaded again, and what was said is then lost.
- Both sides see to it that nothing hears out of sight: the page, and the shell, since a page out of sight may be put to sleep.
- The page looks ten times a second whether what says that it hears can be seen and pressed, whatever hides it (`app/src/lib/withinReach.ts`), rather than whether a given dialog or view is open. It sees through what covers the page while a pane is resized or moved, which is one component (`DragCover`). The system's file picker, which a page does not see, closes the microphone as it opens. A question asked beside a chat is the app's, never the system's, which stops the page: the microphone would go on behind it.
- The shell asks the system whether its window is on screen or, on Linux, whether it is the one in use. Only its main thread can tell: once it has not answered for three seconds, the microphone closes too, since no press would end it then. On Linux it also follows the page's own process, whose end leaves a blank window.
- A microphone that gets ready starts under the lock a user gives it up with: given up while a headset took its second to answer, it never starts.
- The words are written in the field they were said for, and no other. With the keyboard in it, they are typed there; else its text changes without taking the keyboard from where the user is, and ⌘Z in a plain field does not know of them.
- What is written always comes from the whole sound, and nothing of what was shown meanwhile goes into it. Neither is logged. A screen reader is told nothing of it, which would be read again every second.
- The page asks for it once a second at most and never twice at a time (`app/src/lib/livePreview.ts`), first without a sound as the microphone is pressed, which gets the model ready. The shell gives the sound from where what is settled ends, and goes on recording.
- In a chat it is a widget of the editor, outside its text. A plain text field shows it over itself while it is empty, its scrollbar included, so that no line breaks elsewhere once written; with text in it, it gives it the room, a line at a time (`app/src/components/chat/SpokenField.tsx`). Nothing around it moves.
- In a chat the microphone's bar spreads over the pickers beside it: the buttons would wrap, and the words move as one is done. Only a composer under 420 px whose agent works has no room for that: its buttons wrap as the microphone is pressed, and come back once the words are written.
- macOS says nothing of a letter let go while ⌘ is held: letting go of any of the shortcut's keys ends it. So does another window that takes the keyboard, however soon, since nobody would see them let go; a microphone that was only pressed goes on there, as before. Either ends the dictation these keys were pressed for, and no other: given up with Esc, it may have been followed by one started with the mouse. The repeats of a key held do nothing: they are kept from macOS, which would ring at each, and from the message, where they would be typed once ⌘ is let go a moment before D.
- ⌘D was reserved to the terminal's end of input ([0022](0022-shortcuts-and-navigation.md)). It is dictation's by default, and still goes to no other shortcut. The Files editor keeps its own, which selects the next occurrence: the app takes these keys after the editors.
- macOS gives silence, not an error, to an app it does not let hear: the shell asks it first, which asks the user the first time.
- On Linux the shell needs ALSA: its library in the package, its headers to build.

Chosen while building:

- **↵ is done speaking** (⌘↵ in "New workspace"), rather than send, and Send waits for the words: a message sent without them would lack what was just said.
- **The words go where the caret was when the user was done**, before what is typed meanwhile, with a space where they would stick to a word. ⌘Z takes them back, and them alone.
- **Leaving the chat while speaking ends it the same way**: the words wait in that chat's draft, where the caret was, or at its end if it changed since. A microphone pressed elsewhere ends the first one the same way. A message that goes with its field ("New workspace" closed) takes what was said in it along.
- **The caret stays where what is typed goes**: before the grey words while one speaks, after them once one is done. An empty plain field, which cannot show it after words it does not hold, keeps it before them.
- **Words already shown stay when no more can come**: taken away, they would seem lost.
- **What could not be written is kept**, in memory, with Try again and "Forget it": said again, it would not be the same. What was understood of it stays in sight meanwhile.
- **Esc is the dictation's while the keyboard is in its message**, before the dialog it is in and the agent at work. A menu opened over it, a terminal or another chat keeps its own, and a view one moves is let go of with it.
- In the first launch, what is said takes the place of the example, until the user wrote something of their own. Each start has its own message, which gets what was said for it.
- ↵ held to end a dictation sends nothing once the words are there: that takes another press.
- That it was turned down is remembered by the app, on this computer. The microphone still offers it when pressed, and so do the settings.
- Not done: the choice of a microphone (the system's is used), and dictating outside a message.
