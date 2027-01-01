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
- macOS gives silence, not an error, to an app it does not let hear: the shell asks it first, which asks the user the first time.
- On Linux the shell needs ALSA: its library in the package, its headers to build.

Chosen while building:

- **↵ is done speaking** (⌘↵ in "New workspace"), rather than send, and Send waits for the words: a message sent without them would lack what was just said.
- **The words go where the caret was when the user was done**, before what is typed meanwhile, with a space where they would stick to a word. ⌘Z takes them back, and them alone.
- **Leaving the chat while speaking ends it the same way**: the words wait in that chat's draft, where the caret was, or at its end if it changed since. A microphone pressed elsewhere ends the first one the same way. A message that goes with its field ("New workspace" closed) takes what was said in it along.
- **What could not be written is kept**, in memory, with Try again and "Forget it": said again, it would not be the same.
- **Esc is the dictation's while the keyboard is in its message**, before the dialog it is in and the agent at work. A menu opened over it, a terminal or another chat keeps its own, and a view one moves is let go of with it.
- In the first launch, what is said takes the place of the example, until the user wrote something of their own. Each start has its own message, which gets what was said for it.
- ↵ held to end a dictation sends nothing once the words are there: that takes another press.
- That it was turned down is remembered by the app, on this computer. The microphone still offers it when pressed, and so do the settings.
- Not done: the choice of a microphone (the system's is used), a shortcut to start speaking, and dictating outside a message.
