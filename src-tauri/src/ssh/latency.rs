use super::AppState;
use std::sync::Arc;
use std::time::{Duration, Instant};
use tauri::State;

// Measure the current SSH transport, including server processing time. Do not
// open a second connection or put any characters into the user's terminal.
#[tauri::command]
pub async fn ssh_latency(
    state: State<'_, AppState>,
    tab_id: String,
) -> Result<Option<u64>, String> {
    let conn = state.connections.lock().await.get(&tab_id).cloned();
    let Some(conn) = conn else { return Ok(None) };
    let handle = conn.handle.lock().await.clone();
    if handle.is_closed() {
        return Ok(None);
    }

    let start = Instant::now();
    let reply = tokio::time::timeout(Duration::from_secs(5), handle.send_ping()).await;
    let millis = start.elapsed().as_millis() as u64;
    if !matches!(reply, Ok(Ok(()))) || handle.is_closed() {
        return Ok(None);
    }
    // Discard a late response if either the tab or its underlying transport changed.
    let current = state.connections.lock().await.get(&tab_id).cloned();
    if !current.is_some_and(|c| Arc::ptr_eq(&conn, &c))
        || !Arc::ptr_eq(&handle, &*conn.handle.lock().await)
    {
        return Ok(None);
    }
    Ok(Some(millis))
}
