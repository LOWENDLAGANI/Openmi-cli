use anyhow::Result;

use crate::auth::device_flow::{resolve_api_base_url, DeviceAuthClient};
use crate::auth::{default_token_store, TokenSet, TokenStore};
use crate::browser;

pub async fn execute(
    token: Option<String>,
    refresh_token: Option<String>,
    api_url: Option<String>,
    no_browser: bool,
) -> Result<()> {
    let store = default_token_store()?;
    let existing = store.load()?;
    let base_url = resolve_api_base_url(api_url.as_deref(), existing.as_ref());

    // Fallback paste-token login for headless or offline environments.
    if let Some(access_token) = token {
        let expires_at = decode_jwt_exp(&access_token).unwrap_or(0);
        let tokens = TokenSet {
            access_token,
            refresh_token: refresh_token.unwrap_or_default(),
            expires_at,
            user_id: None,
            email: None,
            api_base_url: Some(base_url.clone()),
        };
        store.save(&tokens)?;
        println!(
            "Saved token to {} (mode 0600 on Unix).",
            store.path().display()
        );
        return Ok(());
    }

    let client = DeviceAuthClient::new(&base_url)?;
    let start = client.start_device_flow().await?;

    if !no_browser && browser::open_url(&start.verify_url) {
        println!("Opened your browser to sign in to Openmi:");
        println!("  {}", start.verify_url);
        println!("(If it didn't open automatically, visit the URL above.)");
    } else {
        println!("To sign in to Openmi, open this URL in any browser:");
        println!("  {}", start.verify_url);
    }
    println!();
    println!("Confirm this one-time code:");
    println!("  {}", start.user_code);
    println!();
    println!("Waiting for approval...");

    let tokens = client.poll_until_approved(&start).await?;
    store.save(&tokens)?;

    match tokens.email.as_deref() {
        Some(email) => println!("Logged in as {email}."),
        None => println!("Logged in successfully."),
    }
    Ok(())
}

/// Extract the numeric `exp` claim from a JWT access token without verifying its signature.
fn decode_jwt_exp(token: &str) -> Option<u64> {
    let payload_b64 = token.split('.').nth(1)?;
    let decoded = base64url_decode(payload_b64)?;
    let json: serde_json::Value = serde_json::from_slice(&decoded).ok()?;
    json.get("exp")?.as_u64()
}

fn base64url_decode(input: &str) -> Option<Vec<u8>> {
    let mut out = Vec::with_capacity(input.len() * 3 / 4);
    let mut buf: u32 = 0;
    let mut bits: u8 = 0;
    for b in input.bytes() {
        if b == b'=' {
            break;
        }
        let val = match b {
            b'A'..=b'Z' => b - b'A',
            b'a'..=b'z' => b - b'a' + 26,
            b'0'..=b'9' => b - b'0' + 52,
            b'-' | b'+' => 62,
            b'_' | b'/' => 63,
            _ => return None,
        };
        buf = (buf << 6) | u32::from(val);
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            out.push(((buf >> bits) & 0xff) as u8);
        }
    }
    Some(out)
}

#[cfg(test)]
mod tests {
    use super::decode_jwt_exp;

    #[test]
    fn decodes_jwt_exp_claim() {
        // header: {"alg":"HS256"}, payload: {"exp":1893456000}
        let jwt = "eyJhbGciOiJIUzI1NiJ9.eyJleHAiOjE4OTM0NTYwMDB9.sig";
        assert_eq!(decode_jwt_exp(jwt), Some(1_893_456_000));
        assert_eq!(decode_jwt_exp("not-a-jwt"), None);
    }
}
