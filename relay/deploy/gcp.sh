#!/usr/bin/env bash
# Explicit deployment command. Creates billable resources; never run from tests.
set -euo pipefail
umask 077

# The GCP project and region to deploy to, and the names of its artifacts bucket and admin secret
# (defaults derived from the project and the machine).
project_id=${GCP_PROJECT:?Set GCP_PROJECT to the GCP project to deploy to}
region=${GCP_REGION:?Set GCP_REGION, e.g. europe-west1}
zone=${GCP_ZONE:-$region-a}
# A project can hold several relays, each on its own machine: this one's name is its address's and
# its account's too, so that deploying it touches no other.
instance=${GCP_INSTANCE:-chauffeur-relay}
machine_type=${GCP_MACHINE_TYPE:-e2-small}
relay_domain=${1:-}
if [[ ! "$instance" =~ ^[a-z][a-z0-9-]{4,28}[a-z0-9]$ ]]; then
  echo 'GCP_INSTANCE names the machine: 6 to 30 lowercase letters, digits and hyphens.' >&2
  exit 1
fi
if [[ "$relay_domain" != --ip && ! "$relay_domain" =~ ^[a-z0-9][a-z0-9.-]+\.[a-z]{2,}$ ]]; then
  echo 'Usage: bash deploy/gcp.sh (--ip | relay.your-domain.example)' >&2
  exit 1
fi
for program in gcloud openssl tar shasum bun; do
  command -v "$program" >/dev/null || { echo "Missing $program" >&2; exit 1; }
done
if [[ $(gcloud billing projects describe "$project_id" --format='value(billingEnabled)') != True ]]; then
  echo "Enable billing on $project_id before deploying." >&2
  exit 1
fi
script_dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
source "$script_dir/own-secret.sh"
bucket=${RELAY_ARTIFACTS_BUCKET:-${project_id}-relay-artifacts}
secret_id=${RELAY_ADMIN_SECRET:-$instance-admin}
# The Secret Manager name of this relay's own dictation key; without it, phones have no dictation.
voice_secret=${RELAY_VOICE_SECRET:-}
service_account="$instance@${project_id}.iam.gserviceaccount.com"

# Everything that would refuse this deployment comes before anything is made or changed.
if gcloud compute instances describe "$instance" --zone="$zone" --project="$project_id" >/dev/null 2>&1; then
  echo "The machine $instance already exists: nothing was changed. Upgrade it with a reviewed rollout, or name another with GCP_INSTANCE." >&2
  exit 1
fi
if gcloud secrets describe "$secret_id" --project="$project_id" >/dev/null 2>&1; then
  own_secret "$secret_id" "$service_account"
fi
if [[ -n "$voice_secret" ]]; then
  gcloud secrets describe "$voice_secret" --project="$project_id" >/dev/null 2>&1 || {
    echo "The secret $voice_secret (RELAY_VOICE_SECRET) does not exist in $project_id." >&2; exit 1;
  }
  own_secret "$voice_secret" "$service_account"
fi

artifact_tmp=$(mktemp -d)
trap 'rm -rf "$artifact_tmp"' EXIT
# What the relay admits and its limits, from this environment to the machine's first start.
for name in MOBILE_ACCESS MOBILE_GOOGLE_CLIENT_ID MOBILE_GOOGLE_WORKSPACE MOBILE_INVITED_EMAILS MOBILE_REQUIRE_GOOGLE \
  RELAY_MAX_ROOMS RELAY_MAX_CONNECTIONS RELAY_PUSHES_PER_MINUTE \
  RELAY_ACCOUNT_VOICE_PER_MINUTE RELAY_ACCOUNT_VOICE_PER_DAY RELAY_VOICE_PER_DAY MISTRAL_SESSION_SECONDS; do
  [[ -z "${!name:-}" ]] || printf '%s=%s\n' "$name" "${!name}"
done > "$artifact_tmp/settings"

# No node_modules, repository code, keys, config or attachments in this archive.
bash "$script_dir/package.sh" "$artifact_tmp/relay.tar.gz"
artifact_sha=$(shasum -a 256 "$artifact_tmp/relay.tar.gz" | cut -d ' ' -f 1)
artifact_uri="gs://$bucket/relay-$artifact_sha.tar.gz"

gcloud services enable compute.googleapis.com secretmanager.googleapis.com storage.googleapis.com iap.googleapis.com fcm.googleapis.com --project="$project_id" --quiet
if ! gcloud iam service-accounts describe "$service_account" --project="$project_id" >/dev/null 2>&1; then
  gcloud iam service-accounts create "$instance" --display-name='Chauffeur relay' --project="$project_id"
fi
if ! gcloud secrets describe "$secret_id" --project="$project_id" >/dev/null 2>&1; then
  gcloud secrets create "$secret_id" --replication-policy=user-managed --locations="$region" --project="$project_id"
  openssl rand -hex 32 | gcloud secrets versions add "$secret_id" --data-file=- --project="$project_id"
fi
if ! gcloud iam roles describe chauffeurPushSender --project="$project_id" >/dev/null 2>&1; then
  gcloud iam roles create chauffeurPushSender --project="$project_id" --title='Chauffeur push sender' --permissions=cloudmessaging.messages.create --stage=GA --quiet
fi
gcloud projects add-iam-policy-binding "$project_id" --member="serviceAccount:$service_account" --role="projects/$project_id/roles/chauffeurPushSender" --condition=None --quiet >/dev/null
for secret in "$secret_id" ${voice_secret:+"$voice_secret"}; do
  gcloud secrets add-iam-policy-binding "$secret" --member="serviceAccount:$service_account" --role=roles/secretmanager.secretAccessor --project="$project_id" --quiet
done
if ! gcloud storage buckets describe "gs://$bucket" --project="$project_id" >/dev/null 2>&1; then
  gcloud storage buckets create "gs://$bucket" --location="$region" --uniform-bucket-level-access --public-access-prevention --project="$project_id"
fi
gcloud storage buckets add-iam-policy-binding "gs://$bucket" --member="serviceAccount:$service_account" --role=roles/storage.objectViewer --project="$project_id" --quiet
gcloud storage cp "$artifact_tmp/relay.tar.gz" "$artifact_uri" --project="$project_id" --quiet

if ! gcloud compute networks describe chauffeur-relay --project="$project_id" >/dev/null 2>&1; then
  gcloud compute networks create chauffeur-relay --subnet-mode=custom --project="$project_id"
fi
if ! gcloud compute networks subnets describe chauffeur-relay --region="$region" --project="$project_id" >/dev/null 2>&1; then
  gcloud compute networks subnets create chauffeur-relay --network=chauffeur-relay --range=10.80.0.0/24 --region="$region" --project="$project_id"
fi
if ! gcloud compute firewall-rules describe chauffeur-relay-web --project="$project_id" >/dev/null 2>&1; then
  gcloud compute firewall-rules create chauffeur-relay-web --network=chauffeur-relay --allow=tcp:80,tcp:443 --source-ranges=0.0.0.0/0 --target-tags=chauffeur-relay --project="$project_id"
fi
if ! gcloud compute firewall-rules describe chauffeur-relay-iap --project="$project_id" >/dev/null 2>&1; then
  gcloud compute firewall-rules create chauffeur-relay-iap --network=chauffeur-relay --allow=tcp:22 --source-ranges=35.235.240.0/20 --target-tags=chauffeur-relay --project="$project_id"
fi
if ! gcloud compute addresses describe "$instance" --region="$region" --project="$project_id" >/dev/null 2>&1; then
  gcloud compute addresses create "$instance" --region="$region" --project="$project_id"
fi
address=$(gcloud compute addresses describe "$instance" --region="$region" --project="$project_id" --format='value(address)')
if [[ "$relay_domain" == --ip ]]; then
  relay_domain=$address
fi
gcloud compute instances create "$instance" --zone="$zone" --project="$project_id" \
  --machine-type="$machine_type" --network=chauffeur-relay --subnet=chauffeur-relay \
  --address="$address" --tags=chauffeur-relay --service-account="$service_account" --scopes=cloud-platform \
  --image-family=debian-12 --image-project=debian-cloud --boot-disk-size=20GB --boot-disk-type=pd-balanced \
  --shielded-secure-boot --shielded-vtpm --shielded-integrity-monitoring \
  --metadata="enable-oslogin=TRUE,block-project-ssh-keys=TRUE,chauffeur-relay-domain=$relay_domain,chauffeur-relay-secret=$secret_id,chauffeur-relay-artifact=$artifact_uri,chauffeur-relay-sha256=$artifact_sha,chauffeur-voice-secret=$voice_secret,chauffeur-relay-memory=${RELAY_MEMORY:-},chauffeur-relay-cpus=${RELAY_CPUS:-}" \
  --metadata-from-file="startup-script=$script_dir/startup.sh,chauffeur-relay-settings=$artifact_tmp/settings"
if [[ "$relay_domain" != "$address" ]]; then
  printf 'DNS: create an A record for %s pointing to %s\n' "$relay_domain" "$address"
fi
printf 'Then verify https://%s/health before using wss://%s\n' "$relay_domain" "$relay_domain"
