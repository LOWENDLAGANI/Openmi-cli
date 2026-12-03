use openmi_core::catalog::CatalogError;
use openmi_core::fetch_credit_status;

use crate::auth::{require_signed_in, AuthError};
use crate::browser;
use crate::exit_codes::CliError;

pub async fn execute(api_url: Option<String>, no_browser: bool) -> Result<(), CliError> {
    let (valid, base_url) = require_signed_in(api_url.as_deref()).await?;

    let endpoint = format!("{base_url}/functions/v1/credits");
    let status = match fetch_credit_status(&endpoint, &valid.access_token).await {
        Ok(s) => s,
        Err(CatalogError::Unauthorized) => return Err(CliError::Auth(AuthError::Revoked)),
        Err(err) => return Err(CliError::Other(err.into())),
    };

    let upgrade_url = status.effective_upgrade_url().to_string();
    if !no_browser && browser::open_url(&upgrade_url) {
        println!("Opened upgrade page in your browser:");
        println!("  {upgrade_url}");
    } else {
        println!("Open this URL in your browser to upgrade your Openmi pass:");
        println!("  {upgrade_url}");
    }
    Ok(())
}
