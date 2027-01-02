# Going back to an earlier image of the share service

Every command below runs **on your computer**, in one terminal, in this order. `on_vm` runs its own on the relay's VM. Shares stay closed until step 7, about ten minutes. The phones' relay, on the same VM, keeps running: never stop Caddy, which serves both.

You need what a deployment needs: `gcloud`, signed in, with SSH access to the VM.

**Before each deployment**, `deploy/gcp.sh` prints the image in service until now. Keep that line: step 2 asks for it.

## 1. Set up the terminal

Put your project and your region in the first line.

```sh
GCP_PROJECT=your-project GCP_REGION=your-region
zone=${GCP_ZONE:-$GCP_REGION-a}
vm() { gcloud compute instances "$1" chauffeur-relay --zone="$zone" --project="$GCP_PROJECT" "${@:2}"; }
on_vm() { gcloud compute ssh chauffeur-relay --zone="$zone" --project="$GCP_PROJECT" --tunnel-through-iap --command="$1"; }
failing=$(vm describe --format='value(metadata.items.chauffeur-share-image)')
echo "$failing"
```

It prints the image in service, `…/design-share@sha256:…`. Otherwise run `gcloud auth login`, then this step again. Nothing has changed yet.

## 2. Name the image to go back to

Put the line you kept between the quotes.

```sh
earlier="…/design-share@sha256:…"
```

Nothing was kept? This lists the last five, newest first, each after the time and the commit it was built from. Yours usually comes just after the failing one.

```sh
gcloud artifacts docker images list "${failing%@*}" --include-tags --sort-by=~createTime --format='value(tags.list(), format("{0}@{1}", package, version))'
```

Check the name:

```sh
[[ "$earlier" == "${failing%@*}@sha256:"* && "$earlier" != "$failing" ]] && echo "The name is right"
```

It prints `The name is right`. A tag (`design-share:2027…`) never works: the VM only takes `@sha256:`.

## 3. Stop the service and copy its disk

```sh
on_vm 'sudo systemctl stop chauffeur-design-share'
gcloud compute snapshots create "share-$(date +%Y%m%d-%H%M)" --source-disk=chauffeur-relay --source-disk-zone="$zone" --project="$GCP_PROJECT"
```

Shared pages now answer an error 502. The copy is there in case the data itself turns out damaged.

## 4. Start the earlier image, for you alone

```sh
me=$(curl -4 -fsS https://checkip.amazonaws.com)
vm add-metadata --metadata="chauffeur-share-image=$earlier,chauffeur-share-only-from=$me"
on_vm 'sudo google_metadata_script_runner startup'
```

The last lines say `Chauffeur relay startup complete.` From any address but yours, shared pages now read "Shared pages are closed for a few minutes". `Nothing was changed` means a wrong name: go back to step 2.

## 5. Change the sessions' key, only if this image needs it

An image older than server-side sign-out would open again the sessions people signed out of.

```sh
on_vm 'sudo docker exec chauffeur-design-share grep -c revoked_sessions /usr/local/bin/chauffeur-design-share; sudo sqlite3 /var/lib/chauffeur-design-share/shares.sqlite "SELECT count(*) FROM revoked_sessions"'
```

It prints two numbers. Go to step 6, unless the first is `0` and the second is not (`no such table` counts as `0`). In that case only, still on your computer, as the VM may read the key but not write it:

```sh
openssl rand -hex 32 | gcloud secrets versions add chauffeur-share-session-key --data-file=- --project="$GCP_PROJECT"
on_vm 'sudo google_metadata_script_runner startup'
```

Everyone signs in again, once. This key stays from now on.

## 6. Check, before anyone else gets in

In your browser, at the usual address:

1. Open a design you were signed in to. It opens. After a new key, it asks you to sign in instead.
2. Sign out, then sign in with Google. The design and its screens show.
3. On a phone, off your Wi-Fi, open the same link. It must read "Shared pages are closed for a few minutes".

Your computer reads that too? Your address changed: run step 4 again. Anything else is wrong? Run `earlier=$failing`, then step 4: you are back where you started, still closed to others.

## 7. Let everyone in

```sh
vm remove-metadata --keys=chauffeur-share-only-from
on_vm 'sudo google_metadata_script_runner startup'
```

The last lines say `Chauffeur relay startup complete.`, and the phone of step 6 opens the design.

## Later

After a new key, "Stop these emails" no longer works in e-mails already sent. If someone asks to hear no more, put their address here:

```sh
on_vm "sudo sqlite3 /var/lib/chauffeur-design-share/shares.sqlite \"INSERT OR IGNORE INTO blocked_addresses (email, at) VALUES ('person@example.org', unixepoch() * 1000)\""
```

Keep the `revoked_sessions` table: later images read it. Delete the disk's copy once the next deployment has gone well.
