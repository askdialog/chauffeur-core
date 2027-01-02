# Rolling back the share service

Before switching images, stop incoming traffic and back up the data directory, including SQLite's journal and the shared files. Check the current database while writes are stopped.

```sql
SELECT EXISTS (SELECT 1 FROM revoked_sessions);
```

If this returns 1 and the target image predates session revocation, rotate `SHARE_SESSION_KEY` **in the same rollout as the image change**. Generate a fresh 32-byte random key encoded as 64 lowercase hexadecimal characters in the secret manager. Change the version read by the startup script before restarting the container. Never log the value or put it in a command line. Keep the new key for subsequent upgrades. Leave the revocation table intact.

Rotation signs everyone out. Check that an old session is refused, that a new sign-in works, and that an invited reader can open an existing link before reopening traffic. If the key cannot be rotated, keep the current image until a compatible fallback is available.
