# Rolling back the share service

An image from before sign-out ended sessions on the server does not read the `revoked_sessions` table: a session signed out since opens again under it. The sessions' key then changes with the image, so that every earlier session ends.

1. Stop incoming traffic and back up the data directory, SQLite's journal and the shared files included.
2. With writes stopped, ask the database whether anyone signed out:

   ```sql
   SELECT EXISTS (SELECT 1 FROM revoked_sessions);
   ```

   `0`, or an image that reads the table: keep the key and go to step 4.
3. Add a new `SHARE_SESSION_KEY` to Secret Manager, never shown nor written in a command. The startup script reads the latest version.

   ```
   openssl rand -hex 32 | gcloud secrets versions add chauffeur-share-session-key --data-file=- --project=<project>
   ```

4. Name the earlier image in the VM's `chauffeur-share-image` metadata and run its startup script again: the image and the key change together. Keep the new key and the table for later upgrades.
5. Before traffic comes back, check that an earlier session is refused, that a new sign-in works, and that an invited reader opens an existing link.

A new key signs everyone out once. It also ends the links "Stop these emails" of the e-mails already sent, which the same key signs: whoever opens one reads that it is not Chauffeur's. Later e-mails carry working links. Someone who asks to hear no more from an earlier e-mail is added by hand:

```sql
INSERT OR IGNORE INTO blocked_addresses (email, at) VALUES ('person@example.org', unixepoch() * 1000);
```

If the key cannot change, keep the current image until an earlier one that reads the table is ready.
