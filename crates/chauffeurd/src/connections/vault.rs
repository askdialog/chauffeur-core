//! security -i splits input at 4096 bytes. Publish a generation only once
//! Secrets has verified every part, keeping the previous one until then.
use super::oauth::Grant;
use crate::secrets::{SecretName, Secrets};
use anyhow::{Result, ensure};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD as B64};
use serde::{Deserialize, Serialize};

const PART: usize = 3000;
const LIMIT: usize = 32;

#[derive(Serialize, Deserialize)]
struct Record {
    generation: uuid::Uuid,
    count: usize,
}

fn name(key: &str) -> SecretName<'_> {
    SecretName {
        service: key,
        file: key,
        label: "Chauffeur agent connection",
    }
}

impl Record {
    fn part(&self, key: &str, n: usize) -> String {
        format!("{key}.{}.{n}", self.generation)
    }

    fn remove(&self, secrets: &Secrets, key: &str) -> Result<()> {
        for n in 0..self.count {
            secrets.delete(&name(&self.part(key, n)))?;
        }
        Ok(())
    }
}

fn record(secrets: &Secrets, key: &str) -> Result<Option<Record>> {
    let Some(value) = secrets.read(&name(key)) else {
        return Ok(None);
    };
    let record: Record = serde_json::from_slice(&B64.decode(value)?)?;
    ensure!((1..=LIMIT).contains(&record.count));
    Ok(Some(record))
}

pub(super) fn load(secrets: &Secrets, key: &str) -> Result<Option<Grant>> {
    let Some(entry) = record(secrets, key)? else {
        return Ok(None);
    };
    let mut encoded = String::new();
    for n in 0..entry.count {
        let part = secrets
            .read(&name(&entry.part(key, n)))
            .ok_or_else(|| anyhow::anyhow!("Missing connection credential"))?;
        encoded.push_str(&part);
    }
    Ok(Some(serde_json::from_slice(&B64.decode(encoded)?)?))
}

pub(super) fn save(secrets: &Secrets, key: &str, grant: &Grant) -> Result<()> {
    let previous = record(secrets, key)?;
    let encoded = B64.encode(serde_json::to_vec(grant)?);
    let next = Record {
        generation: uuid::Uuid::new_v4(),
        count: encoded.len().div_ceil(PART),
    };
    ensure!(next.count <= LIMIT);
    for (n, part) in encoded.as_bytes().chunks(PART).enumerate() {
        if let Err(error) = secrets.store(&name(&next.part(key, n)), std::str::from_utf8(part)?) {
            let _ = next.remove(secrets, key);
            return Err(error);
        }
    }
    secrets.store(&name(key), &B64.encode(serde_json::to_vec(&next)?))?;
    if let Some(old) = previous {
        old.remove(secrets, key)?;
    }
    Ok(())
}

pub(super) fn clear(secrets: &Secrets, key: &str) -> Result<()> {
    if let Some(old) = record(secrets, key)? {
        old.remove(secrets, key)?;
    }
    secrets.delete(&name(key))
}
