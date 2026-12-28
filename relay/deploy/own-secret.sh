# shellcheck shell=bash disable=SC2154
# Sourced by the deploy scripts. A secret is one relay's, so that a machine taken over gives nothing
# of another's: `own_secret <secret> <service account>` fails when another machine reads it already.
# The names of another relay may still be in the shell a deployment starts from.
own_secret() {
  local readers
  readers=$(gcloud secrets get-iam-policy "$1" --project="$project_id" --flatten='bindings[].members' --format='value(bindings.members)') || return 1
  if grep -q '^serviceAccount:' <<<"$readers" && ! grep -qxF "serviceAccount:$2" <<<"$readers"; then
    echo "Another machine reads the secret $1. Give this relay its own, with RELAY_ADMIN_SECRET or RELAY_VOICE_SECRET." >&2
    return 1
  fi
}
