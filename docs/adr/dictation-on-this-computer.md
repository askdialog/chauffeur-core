# Dictation runs on this computer, with Parakeet

- **Date:** 2027-01-01
- **Status:** accepted

## Context

Chauffeur's first microphone on the desktop started macOS's own dictation (#422). It was taken out before a release (#427), so that dictation comes with a model of its own, the same on macOS and Linux. The phone keeps its own, through Voxtral ([mobile-voxtral-dictation](mobile-voxtral-dictation.md)).

## Decision

Decided by Justin 2027-01-01: Chauffeur's dictation uses Parakeet, which he prefers to the Mac's native model, and the first launch offers to download it.

## Consequences

- **Parakeet TDT 0.6B v3** (NVIDIA, 25 languages) writes down what the user says on their own computer, a Mac with an Apple chip or Linux. The sound goes to a process there and nowhere else. Neither the sound, the text nor the words it is listened to with are kept, logged, or told in an error.
- **Nothing is downloaded before a click**, as for [search by meaning](search-by-meaning-in-one-click.md): 702 MB on a Mac, 713 on Linux (715 on arm64), and as much on the disk. The daemon does it, goes on after a restart and once the internet is back, holds the size and the SHA-256 of every file, and puts them in place in one move. Removing it gives all of it back.
- The four calls (`dictation.status`, `download`, `remove`, `transcribe`) are the user's on this computer: never an agent's, never relayed to another machine, never offered to the phone.
- A dictation lasts ten minutes at most, and the refusal says so. `NOT_FOUND` from `dictation.transcribe` means that the model is not there, and nothing else does: the app goes by the code.
- The model is under CC BY 4.0: "Parakeet, by NVIDIA (CC BY 4.0)" is to be read where dictation is turned on. [THIRD_PARTY_NOTICES.md](../../THIRD_PARTY_NOTICES.md) has the rest.

Chosen while building, by measures (real people reading, and synthetic voices reading what a developer says):

- **What runs it** is the ready-made program of sherpa-onnx 2.0.4, with the 8-bit conversion of the model its authors publish. The model is pinned by its revision on Hugging Face: on GitHub, its authors replace the same archive when they fix it. The revision before this one lost whole sentences. Of the program's archive, two files are kept, 33 MB of 105. It starts with nothing to set on macOS 15, 26 and 27, and on a bare Ubuntu 22.04 or Debian 12.
- **One process per dictation**, rather than one that stays: loading the model takes 0.7 s, and its 1.3 GB (2 GB for a minute of sound) are held only meanwhile. Nothing is left to watch or to stop. Several at once were tried for a long dictation: three save a quarter of the time, for more than twice the memory.
- **A first trap: the plain search loses whole sentences, silently.** 21 words in a row of a dictation of three minutes, and the start of what follows a pause. The wide search (`modified_beam_search`) lost none in 84 dictations, long or with pauses. `session.disable_prepacking`, which loads faster, makes it two to five times slower: never together.
- **A second trap: words favoured too hard are written in silences.** The model hears "rebase" as "repas" and "pull request" as "poule request", so it is leaned towards 30 words of the trade and the names of the user's repos, 30 at most. At weight 2, 81 % of the technical words come out right rather than 67 %, everyday sentences are untouched, and nothing is made up. At 4, silences read "issue issue issue", and real voices have three times as many wrong words. So: weight 2, and no setting. The daemon splits these words into the model's pieces itself, for the 2.0.4 does it wrong. It still hears "la CI" as "la scie" one time out of three: that one is put right in the text, and no other is, for nobody speaks to an agent of a saw.
- **A long dictation is cut where nobody speaks**, in even pieces of about 15 seconds, 20 at most, and a process is given 80 seconds of them, each counted as the longest. Whole, dictations came back with two to four times as many wrong words (2.6 to 2.9 %, rather than 0.6 to 1.3 %), and three minutes took up to 4 GB. Even, because a process spends on each of its pieces what the longest one asks: 43 seconds took 12.9 s of processor in pieces of 20, 16 and 7 seconds, 9.4 s in three of 14. Where nobody stops speaking, a cut falls between two words.
- **Of each piece, the model is given what lies between its first voice and its last one**, and 0.3 s on both sides; of a silence, nothing. Left in a silence of 3 to 60 seconds, a short word ("oui", "non", "stop") is lost on the model three times out of ten; and the first guard against silences, which went by the loud parts of a whole piece, dropped four out of ten before that: someone who thinks for ten seconds, then says "yes", lost it without being told. Of 812 such dictations (real people in the silence of their own microphones, and voices, half of them 20 dB lower), 655 now come back right rather than 340, and 26 empty rather than 409.
- **A voice is what stays out of the background for a tenth of a second**, by a third of what the loudest moment does (4 to 8 dB), heard between 250 and 4,000 Hz, where neither the rumble of a room nor the hiss of a microphone hides it. Of 191 sounds in which nobody speaks, 9 come back with a word nobody said; 29 do without any guard. The click of a key is no voice: 19 silences with one came back with a word, of 270, rather than 76.
- **A pause between two voices is left as it is.** Made short, it took with it a word said alone after a sentence (43 right of 120, rather than 69). Cut there, a sentence its author hesitates in had a quarter more wrong words. And with the short sounds alone set apart, a key pressed after a sentence came back as "Yeah." half of the time.
- **Someone waits for it, so it goes before the builds of agents.** On macOS the process is given the role of the app in front (priority 47; a compiler has 31), and its threads sleep while they wait for one another instead of turning in circles. While a build took every core of an M5 Pro, 13 seconds of voice took 21.6 s without either, 9.3 s with the role, 5.2 s with both. At rest, sleeping costs 0.1 s, and a long dictation asks a third less of the processor. macOS lets a parent lower the quality of service of a process, never raise it, and a negative `nice` is an administrator's.
- **Four threads at most, one per real core**: eight take twice the processor of four, and longer.
- **The least rights the system gives.** The program is downloaded, and signed by no known publisher: it gets no environment and nothing of what the daemon has open. On macOS, `sandbox-exec` leaves it its folder and the system's libraries to read, no network and nothing to write. On Linux it has the user's rights, and imports no network function.
- **The sound and the words are passed by number**: the program refuses a pipe and wants a file, so each is a file erased before it starts. Nothing of them is left, were the daemon to crash.
- **A pinned version is the name of a folder.** A newer Chauffeur that pins another one goes on with the folder in place until the user has downloaded the new one, then deletes it. `dictation.status` says `ready` meanwhile, with the bytes of the new one: nothing is downloaded for it without a click. A download that had not ended is another matter: the user said yes and never got what they asked for, so a newer Chauffeur that pins another version starts on that one by itself, without a second click.

From the call to the text, loading included:

| Voice | M5 Pro, at rest | M5 Pro, a build on every core | M1, 3 cores (CI) | x86_64, 2 cores (CI) | arm64, 4 cores (CI) |
|---|---|---|---|---|---|
| 4 to 6 s | 0.9 s | | 2.3 to 2.6 s | 1.7 to 3.0 s | 2.3 s |
| 13 s | 1.2 to 1.3 s | 5.1 to 5.5 s | 2.5 to 3.5 s | 2.1 to 3.8 s | 3.0 s |
| 43 s | 2.7 to 4.4 s | | | | |
| 1 minute | 5.9 to 6.4 s | | 8 to 10.5 s | 5.6 to 10.5 s | 6.7 s |
| 3 minutes (4 on the M5) | 20 s | | 26 to 34 s | 16 to 31 s | 23 s |

The CI's figures are from before the even pieces and the last two settings of macOS. Wrong words, real people reading: 3.9 % in French and 4.4 % in English; with pauses between sentences, 5.0 % and 6.4 %.

Left as it is:

- A sentence that changes language halfway can come out garbled when one voice says both ("Regardly ticket, the user says…").
- On Linux, the threads still turn while they wait: how long a dictation takes there during a build was not measured.
- Two fixes made after the 2.0.4 are worth another look when the version is raised: [#4278](https://github.com/k2-fsa/sherpa-onnx/pull/4278) (favoured words in silences) and [#4647](https://github.com/k2-fsa/sherpa-onnx/pull/4647) (their splitting).
