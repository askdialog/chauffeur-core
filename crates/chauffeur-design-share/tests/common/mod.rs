use std::sync::Mutex;
use std::time::Duration;

pub async fn wait_for_mail<T>(sent: &Mutex<Vec<T>>, count: usize) {
    tokio::time::timeout(Duration::from_secs(3), async {
        while sent.lock().unwrap().len() < count {
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    })
    .await
    .expect("sign-in mail");
}
