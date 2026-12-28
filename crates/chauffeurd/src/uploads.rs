//! Temporary files on the sending machine. A retry must see the same bytes until expiry.

use std::collections::HashMap;
use std::fs::{self, DirBuilder, OpenOptions};
use std::io::{Read, Write};
use std::os::unix::fs::{DirBuilderExt, OpenOptionsExt};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use base64::{Engine, engine::general_purpose::STANDARD};
use chauffeur_protocol::client::{AttachmentUploadParams, AttachmentUploadResult, ClientCall};
use uuid::Uuid;

use crate::{Error, Result, attachments};

const LIFETIME: Duration = Duration::from_secs(3600);
const MAX_TOTAL: u64 = 1 << 30;
const MAX_PIECE: usize = 384 << 10;

pub(crate) struct Uploads {
    folder: PathBuf,
    files: Mutex<HashMap<Uuid, Upload>>,
}

struct Upload {
    size: u64,
    received: u64,
    last: Instant,
}

fn identifier(value: &str) -> Result<Uuid> {
    Uuid::parse_str(value)
        .map_err(|_| Error::BadRequest("Choose a UUID for the file upload".into()))
}

impl Uploads {
    pub fn open(home: &Path) -> std::io::Result<Self> {
        let folder = home.join("attachment-uploads");
        if folder.try_exists()? {
            if !folder.symlink_metadata()?.is_dir() {
                return Err(std::io::Error::other(
                    "The upload folder must be a directory",
                ));
            }
            crate::paths::private_dir(&folder)?;
            for entry in folder.read_dir()? {
                let entry = entry?;
                if Uuid::parse_str(&entry.file_name().to_string_lossy()).is_ok() {
                    fs::remove_file(entry.path())?;
                }
            }
        } else {
            DirBuilder::new().mode(0o700).create(&folder)?;
        }
        Ok(Self {
            folder,
            files: Mutex::default(),
        })
    }

    fn current(&self) -> std::sync::MutexGuard<'_, HashMap<Uuid, Upload>> {
        let mut files = self.files.lock().unwrap();
        files.retain(|id, file| {
            if file.last.elapsed() < LIFETIME {
                return true;
            }
            if let Err(error) = fs::remove_file(self.folder.join(id.to_string()))
                && error.kind() != std::io::ErrorKind::NotFound
            {
                tracing::warn!(%error, "could not remove an expired upload");
                return true;
            }
            false
        });
        files
    }

    pub fn receive(&self, piece: AttachmentUploadParams) -> Result<AttachmentUploadResult> {
        let id = identifier(&piece.upload)?;
        if piece.size > attachments::MAX_BYTES as u64 {
            return Err(Error::BadRequest("Choose a file of 20 MB or less".into()));
        }
        if piece.data.len() > MAX_PIECE / 3 * 4 {
            return Err(Error::BadRequest("Send at most 384 KiB at a time".into()));
        }
        let bytes = STANDARD
            .decode(piece.data)
            .map_err(|_| Error::BadRequest("Send the file as base64".into()))?;
        let mut files = self.current();
        if let Some(file) = files.get(&id)
            && file.size != piece.size
        {
            return Err(Error::BadRequest(
                "The file size changed, please attach it again".into(),
            ));
        }
        let received = files.get(&id).map_or(0, |file| file.received);
        if piece.offset != received || (files.contains_key(&id) && received == piece.size) {
            return Ok(AttachmentUploadResult { received });
        }
        if received + bytes.len() as u64 > piece.size || (bytes.is_empty() && piece.size != 0) {
            return Err(Error::BadRequest(
                "The piece does not fit the file, please attach it again".into(),
            ));
        }
        let path = self.folder.join(id.to_string());
        if !files.contains_key(&id) {
            // Reserve the whole file, and at least one disk block even for an empty file.
            let reserved: u64 = files.values().map(|file| file.size.max(4096)).sum();
            if reserved + piece.size.max(4096) > MAX_TOTAL {
                return Err(Error::Unavailable(
                    "Temporary file storage is full, try again in an hour".into(),
                ));
            }
            OpenOptions::new()
                .write(true)
                .create_new(true)
                .mode(0o600)
                .open(&path)?;
            files.insert(
                id,
                Upload {
                    size: piece.size,
                    received: 0,
                    last: Instant::now(),
                },
            );
        }
        let file = files.get_mut(&id).expect("the upload is open");
        let mut output = OpenOptions::new()
            .append(true)
            .custom_flags(libc::O_NOFOLLOW)
            .open(path)?;
        // A failed write may have left part of the last piece on disk.
        output.set_len(received)?;
        output.write_all(&bytes)?;
        file.received += bytes.len() as u64;
        file.last = Instant::now();
        Ok(AttachmentUploadResult {
            received: file.received,
        })
    }

    pub fn resolve(&self, call: &mut ClientCall) -> Result<()> {
        let images = match call {
            ClientCall::WorkspaceCreate(p) => &mut p.images,
            ClientCall::ChatCreate(p) => &mut p.images,
            ClientCall::ChatSend(p) | ClientCall::ChatSendConfirmed(p) => &mut p.images,
            _ => return Ok(()),
        };
        let Some(images) = images else { return Ok(()) };
        if images.len() > attachments::MAX_ATTACHMENTS {
            return Err(Error::BadRequest(
                "Attach at most 20 files to a message".into(),
            ));
        }
        for image in images {
            let Some(upload) = image.upload.take() else {
                continue;
            };
            if image.data.is_some() || image.path.is_some() {
                return Err(Error::BadRequest(
                    "Send the upload identifier alone, without data or a path".into(),
                ));
            }
            let id = identifier(&upload)?;
            let files = self.current();
            let missing = || {
                Error::BadRequest(
                    "The uploaded file is no longer available, please attach it again".into(),
                )
            };
            let file = files
                .get(&id)
                .filter(|file| file.last.elapsed() < LIFETIME)
                .ok_or_else(missing)?;
            if file.received != file.size {
                return Err(Error::BadRequest(
                    "The file is still uploading, wait for it to finish".into(),
                ));
            }
            let input = crate::cloud_workspace_snapshot::open_file(&self.folder, &id.to_string())
                .ok()
                .flatten()
                .ok_or_else(missing)?;
            let mut bytes = Vec::with_capacity(file.size as usize);
            input.take(file.size + 1).read_to_end(&mut bytes)?;
            if bytes.len() as u64 != file.size {
                return Err(missing());
            }
            drop(files);
            image.data = Some(STANDARD.encode(bytes));
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::os::unix::fs::PermissionsExt;

    fn piece(id: Uuid, offset: u64, bytes: &[u8]) -> AttachmentUploadParams {
        AttachmentUploadParams {
            upload: id.to_string(),
            size: 6,
            offset,
            data: STANDARD.encode(bytes),
        }
    }

    fn send(id: Uuid) -> ClientCall {
        serde_json::from_value(json!({"method":"chat.send_confirmed","params":{
            "chat":"chat","text":"","images":[{"upload":id}]
        }}))
        .unwrap()
    }

    #[test]
    fn retries_and_gaps_report_the_next_byte_and_every_message_uses_the_same_data() {
        let home = tempfile::tempdir().unwrap();
        let uploads = Uploads::open(home.path()).unwrap();
        let id = Uuid::now_v7();
        for (offset, bytes, next) in [(0, b"ab", 2), (0, b"xx", 2), (4, b"ef", 2), (2, b"cd", 4)] {
            assert_eq!(
                uploads.receive(piece(id, offset, bytes)).unwrap().received,
                next
            );
        }
        assert!(uploads.resolve(&mut send(id)).is_err());
        assert_eq!(uploads.receive(piece(id, 4, b"ef")).unwrap().received, 6);
        for (method, params) in [
            ("chat.send", json!({"chat":"c","text":""})),
            ("chat.send_confirmed", json!({"chat":"c","text":""})),
            ("workspace.create", json!({})),
            ("chat.create", json!({"workspace":"w"})),
        ] {
            let mut request = json!({"method":method,"params":params});
            request["params"]["images"] = json!([{"upload":id}]);
            let mut call = serde_json::from_value(request).unwrap();
            uploads.resolve(&mut call).unwrap();
            assert_eq!(
                serde_json::to_value(call).unwrap()["params"]["images"],
                json!([{"data":STANDARD.encode(b"abcdef")}])
            );
        }
        uploads.files.lock().unwrap().get_mut(&id).unwrap().last -= LIFETIME;
        assert!(uploads.resolve(&mut send(id)).is_err());
        assert!(!uploads.folder.join(id.to_string()).exists());
    }

    #[test]
    fn the_first_piece_reserves_space_and_fixes_the_size_until_restart() {
        let home = tempfile::tempdir().unwrap();
        let uploads = Uploads::open(home.path()).unwrap();
        let id = Uuid::now_v7();
        let first = piece(id, 0, b"a");
        for size in [0, attachments::MAX_BYTES as u64 + 1] {
            assert!(
                uploads
                    .receive(AttachmentUploadParams {
                        size,
                        ..first.clone()
                    })
                    .is_err()
            );
        }
        assert!(
            uploads
                .receive(piece(id, 0, &vec![0; MAX_PIECE + 1]))
                .is_err()
        );
        uploads.receive(first.clone()).unwrap();
        let mode = |path: &Path| path.metadata().unwrap().permissions().mode() & 0o777;
        assert_eq!(mode(&uploads.folder), 0o700);
        assert_eq!(mode(&uploads.folder.join(id.to_string())), 0o600);
        assert!(
            uploads
                .receive(AttachmentUploadParams {
                    size: 7,
                    ..first.clone()
                })
                .is_err()
        );
        for _ in 0..51 {
            uploads
                .receive(AttachmentUploadParams {
                    size: 20 << 20,
                    ..piece(Uuid::now_v7(), 0, b"a")
                })
                .unwrap();
        }
        assert!(
            uploads
                .receive(AttachmentUploadParams {
                    size: 4 << 20,
                    ..piece(Uuid::now_v7(), 0, b"a")
                })
                .is_err()
        );
        let fresh = Uploads::open(home.path()).unwrap();
        assert!(fresh.folder.read_dir().unwrap().next().is_none());
    }
}
