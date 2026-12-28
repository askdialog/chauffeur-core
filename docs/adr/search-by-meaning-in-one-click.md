# Search by meaning is turned on in one click

- **Date:** 2026-12-28
- **Status:** accepted

## Context

⌘K finds what was said without its words, once a small model runs on the machine ([local-hybrid-search](local-hybrid-search.md)). From nothing, that took four clicks on three screens, two downloads, and knowing what Ollama and an embedding model are. Hardly anyone got there.

## Decision

Asked by Justin 2026-12-27, decided with him 2026-12-28: a single button turns it on, for someone who knows nothing of local models.

- **One row at the bottom of ⌘K**, for as long as it is not ready: what it brings, with an example, the real size of what is missing, that it stays on this computer, and **Turn on**. The same row shows how far it is, then goes.
- **One click does everything, in order**: turn the setting on if it was off, install Ollama if there is none, start it, download the model, read the history. In everyday words ("Downloading, 45%", "Reading your history, 12,000 of 60,000 messages"): neither Ollama nor the model is named, unless the user's own Ollama is what fails.
- **The daemon does it, not the app.** Closing ⌘K or the app stops nothing, and a restarted daemon goes on. Words are found meanwhile, and what is already read is found by meaning.
- **A failure says what to do**, and Try again takes up at the step that failed: what is there is not downloaded again. The room on the disk is checked before anything is downloaded.
- On battery, at most one batch per pass goes to an already running Ollama. The row says when the rest waits for the charger.
- **Settings › This Mac has the same row**, with Turn off, which offers to give the room back. Someone who turned it off is not offered it again in ⌘K.

## Consequences

- `search.turn_on` and `search.turn_off {free}` are the user's calls, never an agent's. `search.status` says where it is: the step, the bytes of both downloads counted as one, the messages read, what is left to download, what it keeps on the disk once off, and why it stopped. Clients read it again while they show it, as they do for the other downloads.
- The store keeps what the user said yes to, from the click to the first time the whole history is read (`search.turning_on`: the model, and whether all of it came). Search by meaning is on by default, so the setting alone never told who wanted it: nothing is downloaded before a click, and nothing but that after it.

Chosen while building:

- **What the connection stopped goes on by itself** once the internet is back, within a minute, besides Try again: the lid closed during the download, or a daemon started at login before the Wi-Fi. "The internet" is the site Ollama's releases come from, asked for anything. Every other failure waits for the user.
- **The room asked for** is three times Ollama's archive (it is unpacked beside itself), the model, and 500 MB that stay free. When `OLLAMA_MODELS` names another disk, each must have room for its own. A disk that fills up while the history is read is said the same way.
- **A download cut short goes on from where it stopped**: Ollama does it for the model, and the daemon now does it for Ollama's archive, whose checksum is read on the whole file. Either one that gives nothing new for 30 seconds is cut: it used to wait for ever. A chat's model downloaded from Settings › Agents & models still waits, for nothing would take it up again.
- **An Ollama the user installed** is started, and used, and it is the one asked whether it has the model: the service of a Linux machine keeps its models under its own account. If it does not start, or is too old for the model, the row names it, for only they can open or update it.
- **Turning it off keeps its files**, so that turning it on again takes seconds. "Free up 861 MB" deletes what was read and what turning it on downloaded, finished or not, and nothing else: Ollama's folder is also that of the user's own models and downloads, so the store keeps the list (`search.downloaded`). A partial download identifies only its unfinished files. A model the user finishes elsewhere is theirs. Chauffeur's own Ollama goes only once no other model needs it. What was there before, or came with an earlier version of Chauffeur, is deleted from Settings › Agents & models.
- **A model deleted while the history is read**, or another one chosen meanwhile, is not downloaded without another click, after a restart either: the row offers it, as the first time.
- **A small cross beside Turn on**: with the switch gone from the settings, nothing let someone say no. It turns search by meaning off, and says where it is turned on.
- **Reading 60,000 messages takes more than an hour**: what is written meanwhile is indexed every ten requests, rather than once at the end, and turning it off stops the reading.
- Once the history is read, a line comes back only when more than 100 messages wait: a new message is read within seconds. ⌘K asks a search that found nothing again as more is read, and any other once, at the end.
- Settings › This Mac folds the model under Advanced, as "Search model". The rest of the choice is unchanged: another model reads everything again.
- Left as it is: a newer pinned version of Ollama counts as missing, as it does for local chats. The row then offers it again (181 MB), and nothing is read again.
