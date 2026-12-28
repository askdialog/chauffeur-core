# Files from the phone

- **Date:** 2026-12-28
- **Status:** accepted

## Context

A user asked to send files and photos from a phone. A phone message fits in 1 MiB,
but a single attachment may reach 20 MiB.

## Decision

An approved phone uploads pieces of up to 384 KiB before base64 encoding. The Mac
answers with the next byte it needs, so a dropped reply does not duplicate a piece.
It keeps the files locally until the message names them. This works before a workspace
exists and lets the Mac send the same bytes to a workspace running elsewhere.

The phone may name uploads in a confirmed send or a workspace's first message,
even without text. It cannot supply a Mac path or inline bytes in either message.
It can read attached images in 256 KiB pieces, including tool screenshots and
archived images. The daemon checks the bytes and refuses links and other files.

## Consequences

The Mac reserves up to 1 GiB and clears uploads on restart or after an hour without
a new piece. Sending does not consume an upload: a retry with the same message
identifier must have the same contents. The existing limit on a call to a remote
workspace still applies. The mobile relay sees only encrypted messages.
