use reqwest::{header::HeaderValue, redirect::Policy, Client, Method, Url};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::path::PathBuf;
use std::sync::Mutex;
use std::time::Duration;
use tauri::{AppHandle, Manager};

const CONFIG_FILE: &str = "explain-openai-compatible.json";
const MAX_RESPONSE: usize = 1024 * 1024;
static CONFIG_WRITE: Mutex<()> = Mutex::new(());

/// Device-local configuration. The credential is never returned through IPC or written to settings.json.
#[derive(Serialize, Deserialize)]
struct Config {
    base_url: String,
    model: String,
    key: Option<String>,
}

impl Default for Config {
    fn default() -> Self {
        Self { base_url: "https://api.deepseek.com".into(), model: "deepseek-flash".into(), key: None }
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PublicConfig {
    base_url: String,
    model: String,
    has_key: bool,
}

impl Config {
    fn public(&self) -> PublicConfig {
        PublicConfig { base_url: self.base_url.clone(), model: self.model.clone(), has_key: self.key.is_some() }
    }
}

fn config_path(app: &AppHandle) -> Result<PathBuf, String> {
    app.path().app_local_data_dir().map(|directory| directory.join(CONFIG_FILE)).map_err(|e| e.to_string())
}

fn load(app: &AppHandle) -> Result<Config, String> {
    match std::fs::read(config_path(app)?) {
        Ok(bytes) => serde_json::from_slice(&bytes).map_err(|_| "The local API configuration is invalid.".into()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(Config::default()),
        Err(_) => Err("Could not read the local API configuration.".into()),
    }
}

fn save(app: &AppHandle, config: &Config) -> Result<(), String> {
    let bytes = serde_json::to_vec(config).map_err(|_| "Could not encode the local API configuration.")?;
    crate::account::write_private(&config_path(app)?, Some(&bytes))
        .map_err(|_| "Could not save the local API configuration.".into())
}

fn base_url(raw: &str) -> Result<Url, String> {
    let url = crate::validate_url_basics(raw.trim())?;
    let loopback = matches!(url.host_str(), Some("localhost" | "127.0.0.1" | "[::1]"));
    if url.scheme() != "https" && !loopback {
        return Err("Use HTTPS for the API, or HTTP on localhost.".into());
    }
    if url.fragment().is_some() {
        return Err("Remove the fragment from the Base URL.".into());
    }
    Ok(url)
}

fn update(previous: Config, base: &str, model: &str, key: Option<String>) -> Result<Config, String> {
    let base_url = base_url(base)?.as_str().trim_end_matches('/').to_owned();
    let model = model.trim();
    if model.is_empty() || model.len() > 256 || model.chars().any(char::is_control) {
        return Err("Enter a valid model identifier.".into());
    }
    let key = match key {
        Some(key) => {
            let key = key.trim();
            if key.is_empty() || key.len() > 4096 || !key.bytes().all(|b| b.is_ascii_graphic()) {
                return Err("Enter a valid API key.".into());
            }
            Some(key.to_owned())
        }
        None if base_url == previous.base_url => previous.key,
        None if previous.key.is_none() => None,
        None => return Err("Enter the API key for the new Base URL, or remove the saved key first.".into()),
    };
    Ok(Config { base_url, model: model.to_owned(), key })
}

fn status_error(status: reqwest::StatusCode) -> String {
    let detail = match status.as_u16() {
        301..=399 => "Use the final API Base URL. Redirects are disabled to protect the key.",
        401 | 403 => "The API rejected the key or access to this endpoint.",
        402 => "The API reports insufficient balance.",
        404 => "The endpoint or selected model was not found. Check the Base URL and model.",
        429 => "The API rate limit or quota was reached.",
        _ => "The API could not complete the request.",
    };
    format!("{detail} (HTTP {})", status.as_u16())
}

async fn request(config: &Config, method: Method, endpoint: &[&str], body: Option<Value>) -> Result<Value, String> {
    let mut url = base_url(&config.base_url)?;
    url.path_segments_mut().map_err(|_| "Invalid API Base URL.")?.pop_if_empty().extend(endpoint);
    let key = config.key.as_deref().ok_or("Add an API key in Explain settings.")?;
    let mut auth = HeaderValue::from_str(&format!("Bearer {key}")).map_err(|_| "Invalid API key.")?;
    auth.set_sensitive(true);
    let client = Client::builder()
        .redirect(Policy::none())
        .connect_timeout(Duration::from_secs(10))
        .timeout(Duration::from_secs(120))
        .build()
        .map_err(|_| "Could not initialize the API client.")?;
    let mut request = client.request(method, url).header(reqwest::header::AUTHORIZATION, auth);
    if let Some(body) = body {
        request = request.json(&body);
    }
    // Neither provider response bodies (which can echo secrets) nor reqwest's URL-bearing errors
    // belong in application logs or the settings UI.
    let mut response = request.send().await.map_err(|_| "Could not reach the API (connection, TLS or timeout).")?;
    if !response.status().is_success() {
        return Err(status_error(response.status()));
    }
    let mut bytes = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(|_| "The API response was interrupted or timed out.")? {
        if bytes.len() + chunk.len() > MAX_RESPONSE {
            return Err("The API response is too large.".into());
        }
        bytes.extend_from_slice(&chunk);
    }
    serde_json::from_slice(&bytes).map_err(|_| "The API returned an invalid JSON response.".into())
}

async fn check(config: &Config) -> Result<(), String> {
    let result = request(config, Method::GET, &["models"], None).await?;
    let models = result.get("data").and_then(Value::as_array).ok_or("The API did not return a model list.")?;
    if models.iter().any(|model| model.get("id").and_then(Value::as_str) == Some(config.model.as_str())) {
        Ok(())
    } else {
        Err("Connected, but the selected model is not listed by the API.".into())
    }
}

async fn completion(config: &Config, prompt: String) -> Result<String, String> {
    let body = json!({
        "model": config.model,
        "messages": [{ "role": "user", "content": prompt }],
        "stream": false
    });
    let result = request(config, Method::POST, &["chat", "completions"], Some(body)).await?;
    result
        .pointer("/choices/0/message/content")
        .and_then(Value::as_str)
        .filter(|text| !text.trim().is_empty())
        .map(str::to_owned)
        .ok_or_else(|| "The API returned no explanation text.".into())
}

pub async fn explain(app: &AppHandle, prompt: String) -> Result<String, String> {
    completion(&load(app)?, prompt).await
}

#[tauri::command]
pub fn explain_api_config(app: AppHandle) -> Result<PublicConfig, String> {
    Ok(load(&app)?.public())
}

#[tauri::command]
pub fn explain_api_save(
    app: AppHandle,
    base_url: String,
    model: String,
    key: Option<String>,
) -> Result<PublicConfig, String> {
    let _guard = CONFIG_WRITE.lock().map_err(|_| "The API configuration is unavailable.")?;
    let config = update(load(&app)?, &base_url, &model, key)?;
    save(&app, &config)?;
    Ok(config.public())
}

#[tauri::command]
pub fn explain_api_remove_key(app: AppHandle) -> Result<PublicConfig, String> {
    let _guard = CONFIG_WRITE.lock().map_err(|_| "The API configuration is unavailable.")?;
    let mut config = load(&app)?;
    config.key = None;
    save(&app, &config)?;
    Ok(config.public())
}

#[tauri::command]
pub async fn explain_api_check(
    app: AppHandle,
    base_url: String,
    model: String,
    key: Option<String>,
) -> Result<(), String> {
    let config = update(load(&app)?, &base_url, &model, key)?;
    check(&config).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    #[test]
    fn saved_key_is_bound_to_the_normalized_base_url() {
        let config =
            update(Config::default(), "https://api.deepseek.com/v1/", "model", Some("test-key".into())).unwrap();
        let same = update(config, "https://api.deepseek.com/v1", "other/model", None).unwrap();
        assert_eq!(same.key.as_deref(), Some("test-key"));
        assert!(!serde_json::to_string(&same.public()).unwrap().contains("test-key"));
        assert!(update(same, "https://another.example/v1", "model", None).is_err());
        assert!(base_url("http://api.deepseek.com/v1").is_err());
        assert!(base_url("https://example.com/v1?key=test-key").is_err());
        assert!(base_url("https://example.com/v1#extra").is_err());
    }

    async fn serve_once(path: &'static str, reply: &'static str) -> (Config, tokio::task::JoinHandle<String>) {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}/v1", listener.local_addr().unwrap());
        let job = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            let mut request = Vec::new();
            let mut chunk = [0; 4096];
            loop {
                let read = socket.read(&mut chunk).await.unwrap();
                assert_ne!(read, 0);
                request.extend_from_slice(&chunk[..read]);
                if let Some(end) = request.windows(4).position(|bytes| bytes == b"\r\n\r\n") {
                    let headers = String::from_utf8_lossy(&request[..end]).to_ascii_lowercase();
                    let length = headers
                        .lines()
                        .find_map(|line| line.strip_prefix("content-length: "))
                        .map_or(0, |length| length.parse::<usize>().unwrap());
                    if request.len() >= end + 4 + length {
                        assert!(headers.lines().next().unwrap().ends_with(&format!(" {path} http/1.1")));
                        assert!(headers.lines().any(|line| line == "authorization: bearer test-key"));
                        break;
                    }
                }
            }
            socket.write_all(reply.as_bytes()).await.unwrap();
            String::from_utf8(request).unwrap()
        });
        (update(Config::default(), &url, "model", Some("test-key".into())).unwrap(), job)
    }

    #[tokio::test]
    async fn checks_models_and_uses_the_rendered_prompt_for_explanations() {
        let (config, job) =
            serve_once("/v1/models", "HTTP/1.1 200 OK\r\nConnection: close\r\n\r\n{\"data\":[{\"id\":\"model\"}]}")
                .await;
        check(&config).await.unwrap();
        assert!(job.await.unwrap().starts_with("GET "));
        let (config, job) = serve_once(
            "/v1/chat/completions",
            "HTTP/1.1 200 OK\r\nConnection: close\r\n\r\n{\"choices\":[{\"message\":{\"content\":\"Ответ\"}}]}",
        )
        .await;
        assert_eq!(completion(&config, "previous lines and target sentence".into()).await.unwrap(), "Ответ");
        let request = job.await.unwrap();
        assert!(request.starts_with("POST "));
        assert!(request.contains("previous lines and target sentence"));
    }

    #[tokio::test]
    async fn rejects_redirects_without_contacting_the_target() {
        let (config, job) = serve_once(
            "/v1/models",
            "HTTP/1.1 302 Found\r\nLocation: http://127.0.0.1:1/trap\r\nContent-Length: 0\r\n\r\n",
        )
        .await;
        assert!(check(&config).await.unwrap_err().contains("HTTP 302"));
        job.await.unwrap();
    }
}
