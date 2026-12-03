use std::path::Path;
use std::process::Command;

fn openmi_cmd(creds_file: &Path) -> Command {
    let mut cmd = Command::new(env!("CARGO_BIN_EXE_openmi"));
    cmd.env("OPENMI_CREDENTIALS_FILE", creds_file)
        .env("OPENMI_NO_AUTO_UPDATE", "1");
    cmd
}

#[test]
fn refuses_to_open_when_not_signed_in() {
    let tmp = tempfile::tempdir().unwrap();
    let missing_creds = tmp.path().join("missing-credentials.json");

    let gated_invocations: &[&[&str]] = &[
        &[],
        &["tui"],
        &["tui", "--api-url", "http://127.0.0.1:9999"],
        &["run", "hello"],
        &["run", "hello", "--api-url", "http://127.0.0.1:9999"],
        &["-p", "hello"],
        &["models"],
        &["mcp", "list"],
        &["credits"],
        &["whoami"],
        &["upgrade"],
    ];

    for args in gated_invocations {
        let out = openmi_cmd(&missing_creds)
            .args(*args)
            .output()
            .expect("failed to spawn openmi");
        assert_eq!(
            out.status.code(),
            Some(3),
            "expected EXIT_AUTH (3) for `openmi {}`, got {:?} (stdout={}, stderr={})",
            args.join(" "),
            out.status.code(),
            String::from_utf8_lossy(&out.stdout),
            String::from_utf8_lossy(&out.stderr),
        );
        let stderr = String::from_utf8_lossy(&out.stderr);
        assert!(
            stderr.contains("openmi login"),
            "expected stderr to mention `openmi login` for `openmi {}`, got: {stderr}",
            args.join(" "),
        );
    }
}

#[test]
fn refuses_to_open_with_blank_access_token() {
    let tmp = tempfile::tempdir().unwrap();
    let blank_creds = tmp.path().join("blank-credentials.json");
    std::fs::write(
        &blank_creds,
        r#"{"access_token":"   ","refresh_token":"","expires_at":0}"#,
    )
    .unwrap();

    let out = openmi_cmd(&blank_creds)
        .output()
        .expect("failed to spawn openmi");
    assert_eq!(out.status.code(), Some(3));
    let stderr = String::from_utf8_lossy(&out.stderr);
    assert!(stderr.contains("openmi login"), "stderr was: {stderr}");
}

#[test]
fn allows_help_version_logout_and_smoke_test_without_login() {
    let tmp = tempfile::tempdir().unwrap();
    let missing_creds = tmp.path().join("missing-credentials.json");

    for args in &[
        &["--help"][..],
        &["--version"][..],
        &["logout"][..],
        &["smoke-test"][..],
    ] {
        let out = openmi_cmd(&missing_creds)
            .args(*args)
            .output()
            .expect("failed to spawn openmi");
        assert_eq!(
            out.status.code(),
            Some(0),
            "expected EXIT_OK (0) for `openmi {}`, got {:?} (stderr={})",
            args.join(" "),
            out.status.code(),
            String::from_utf8_lossy(&out.stderr),
        );
    }
}
